import { describe, it, expect } from 'vitest';
import {
  aplicarCobroIva, bolsaVacia, construirPlanEfectivo, crearBuscadorUdi, devengoRango, diasEntre,
  ivaComisionApertura, r2, sumarDias, udiMock,
  type BolsaIva, type DatosCredito, type Etapa, type FilaCalendario, type RegimenIvaInteres,
} from '../../../supabase/functions/_shared/devengoNormativo';
import {
  agruparRenglones, construirPoliza, COMPONENTES, CTA, CUENTAS, EVENTOS, movimientosDevengo,
  movimientosOriginacion, movimientosPago, movimientosTraspasoE3, payloadPoliza, plantillaMotorContable,
  type Movimiento, type RenglonAuxiliar,
} from '../../../supabase/functions/_shared/polizasDevengo';
import {
  conciliar, CUENTAS_CONCILIACION, EVENTOS_EOD, folioEod, resumirCierre, type SaldoCuentaGL,
} from '../../../supabase/functions/_shared/cierreDiario';
import {
  desgloseExigible, fechaLarga, ordenarPartidas, partesDescripcion, progresoPagoSostenido, semaforo, sumasIguales, textoCriterioE3,
  type PartidaVista,
} from './cierreDiarioVista';

const motor = plantillaMotorContable({
  eventos: EVENTOS.map((e, i) => ({ id: `ev-${i}`, codigo: e.codigo, evento: e.evento })),
  componentes: COMPONENTES.map((c, i) => ({ id: `co-${i}`, codigo: c.codigo, nombre: c.nombre })),
  cuentas: CUENTAS.map((c, i) => ({ id: `cu-${i}`, cuenta_gl: c.cuenta_gl, nombre: c.nombre })),
});

function datos(principal: number, comision: number, costos = 0): DatosCredito {
  const calendario: FilaCalendario[] = [];
  let saldo = principal, anterior = '2026-01-13';
  for (let i = 1; i <= 6; i++) {
    const fecha = `2026-${String(i + 1).padStart(2, '0')}-13`;
    calendario.push({ numero: i, fechaPago: fecha, capital: principal / 6, interes: r2(saldo * 0.24 * diasEntre(anterior, fecha) / 360) });
    saldo -= principal / 6;
    anterior = fecha;
  }
  return { fechaDesembolso: '2026-01-13', principal, comisionApertura: comision, costosDirectos: costos, tasaNominalAnual: 0.24, convencion: 'ACT/360', calendario };
}

/** Réplica en memoria de lo que hacen /originar, /eod/ejecutar y /pago-ordinario. */
function simulador() {
  const udis = Array.from({ length: 400 }, (_, i) => { const f = sumarDias('2025-12-01', i); return { fecha: f, valor: udiMock(f) }; });
  const udi = crearBuscadorUdi(udis);
  const creditos: {
    id: string; plan: ReturnType<typeof construirPlanEfectivo>; regimen: RegimenIvaInteres; etapa: Etapa;
    saldoCapital: number; interesDev: number; diferida: number; amortAcum: number; bolsa: BolsaIva; ultima: string;
  }[] = [];
  const gl = new Map<string, SaldoCuentaGL>();
  let pendientes: RenglonAuxiliar[] = [];

  const aux = (id: string, fecha: string, etapa: number, movs: Movimiento[]) =>
    pendientes.push(...movs.map(m => ({ credito_id: id, fecha_operativa: fecha, producto_id: 'p1', moneda: 'MXN', etapa, evento_codigo: m.evento, componente_codigo: m.componente, monto: m.monto })));

  /** Contabiliza lo pendiente; devuelve las pólizas (encabezados). */
  const contabilizar = () => {
    const polizas = agruparRenglones(pendientes).map(g => {
      const p = construirPoliza(g, motor);
      expect(p.ok, p.error).toBe(true);
      const { encabezado, detalle } = payloadPoliza(g, p);
      for (const d of detalle) {
        const s = gl.get(d.gl_account) ?? { gl_account: d.gl_account, debe: 0, haber: 0 };
        s.debe = r2(s.debe + d.debit_amount); s.haber = r2(s.haber + d.credit_amount);
        gl.set(d.gl_account, s);
      }
      return encabezado;
    });
    pendientes = [];
    return polizas;
  };

  const conciliacion = () => conciliar({
    interesDevengado: creditos.reduce((s, c) => s + c.interesDev, 0),
    comisionDiferida: creditos.reduce((s, c) => s + c.diferida - c.amortAcum, 0),
    ivaPorTrasladar: creditos.reduce((s, c) => s + c.bolsa.devengadoNoCobrado, 0),
  }, [...gl.values()]);

  return {
    gl, creditos, conciliacion,
    originar(id: string, d: DatosCredito, regimen: RegimenIvaInteres) {
      const plan = construirPlanEfectivo(d);
      creditos.push({ id, plan, regimen, etapa: 1, saldoCapital: d.principal, interesDev: 0, diferida: plan.comisionDiferidaNeta, amortAcum: 0, bolsa: bolsaVacia(), ultima: d.fechaDesembolso });
      aux(id, d.fechaDesembolso, 1, movimientosOriginacion({ principal: d.principal, comision: d.comisionApertura, ivaComision: ivaComisionApertura(d.comisionApertura, 0.16), costosDirectos: d.costosDirectos }));
      contabilizar();
    },
    /** Un EOD: devengo de todos los créditos + pólizas + candado. */
    eod(fecha: string, etapaDe: (id: string) => Etapa = () => 1) {
      const res = creditos.map(c => {
        const etapa = etapaDe(c.id) < c.etapa ? c.etapa : etapaDe(c.id);
        const etapaPrev = c.etapa;
        if (etapaPrev < 3 && etapa === 3) {
          aux(c.id, fecha, 3, movimientosTraspasoE3({ capital: c.saldoCapital, interesDevengado: c.interesDev, ivaDevengado: c.bolsa.devengadoNoCobrado, comisionPendiente: r2(c.diferida - c.amortAcum) }));
        }
        const dias = devengoRango(c.plan, c.ultima, fecha, { etapa, regimenIva: c.regimen, tasaIva: 0.16, udi });
        let nominal = 0, orden = 0, amort = 0, iva = 0, ivaOrden = 0;
        for (const d of dias) {
          aux(c.id, d.fecha, d.etapa, movimientosDevengo(d));
          if (d.destino === 'BALANCE') { nominal += d.interesNominal; amort += d.amortizacionComision; iva += d.ivaInteres; }
          else { orden += d.interesNominal; ivaOrden += d.ivaInteres; }
        }
        c.interesDev = r2(c.interesDev + nominal); c.amortAcum = r2(c.amortAcum + amort);
        c.bolsa = { ...c.bolsa, devengadoNoCobrado: r2(c.bolsa.devengadoNoCobrado + iva), cuentasOrden: r2(c.bolsa.cuentasOrden + ivaOrden) };
        c.etapa = etapa; c.ultima = fecha;
        return { credito_id: c.id, dias: dias.length, etapa_anterior: etapaPrev, etapa, dias_mora: etapa === 3 ? 90 : 0, interes_nominal: r2(nominal), interes_cuentas_orden: r2(orden), amortizacion_comision: r2(amort), iva_balance: r2(iva), iva_cuentas_orden: r2(ivaOrden) };
      });
      return { resumen: resumirCierre(res), polizas: contabilizar(), conciliacion: conciliacion() };
    },
    pagarDevengado(id: string, fecha: string, capital: number) {
      const c = creditos.find(x => x.id === id)!;
      const interes = c.interesDev, iva = c.bolsa.devengadoNoCobrado;
      c.bolsa = aplicarCobroIva(c.bolsa, iva).bolsa;
      c.saldoCapital = r2(c.saldoCapital - capital); c.interesDev = 0;
      aux(id, fecha, c.etapa, movimientosPago({ capital, interes, ivaInteres: iva }));
      contabilizar();
    },
    dejarPendiente(id: string, fecha: string, movs: Movimiento[]) { aux(id, fecha, 1, movs); },
  };
}

describe('candado de conciliación (simulación de 75 cierres)', () => {
  it('cuadra al centavo cada día con devengo, pago, traspaso a Etapa 3 y cuentas de orden', () => {
    const s = simulador();
    s.originar('A', datos(120_000, 2_400), 'INTERES_NOMINAL');
    s.originar('B', datos(60_000, 1_200, 300), 'INTERES_REAL');
    s.originar('C', datos(30_000, 0), 'INTERES_NOMINAL');

    let fecha = '2026-01-13';
    let vistoE3 = false;
    for (let i = 0; i < 75; i++) {
      fecha = sumarDias(fecha, 1);
      const r = s.eod(fecha, id => (id === 'C' && fecha >= '2026-03-01' ? 3 : 1));
      expect(r.conciliacion.cuadra, `${fecha}: ${JSON.stringify(r.conciliacion.rubros)}`).toBe(true);
      expect(r.conciliacion.diferenciaTotal).toBe(0);
      for (const p of r.polizas) expect(p.total_debit).toBe(p.total_credit);
      expect(new Set(r.polizas.map(p => p.event_code)).size).toBeLessThanOrEqual(EVENTOS_EOD.length);
      if (fecha === '2026-03-01') {
        expect(r.resumen.traspasosE3.map(t => t.credito_id)).toEqual(['C']);
        expect(r.polizas.map(p => p.event_code)).toContain('EVT_CR_TRASP_E3');
        vistoE3 = true;
      }
      if (fecha === '2026-02-13') s.pagarDevengado('A', fecha, 20_000);
    }
    expect(vistoE3).toBe(true);
    // Etapa 3: el interés de C ya no entra a balance, sí a cuentas de orden.
    expect(s.gl.get(CTA.CO_INTERESES_E3)!.debe).toBeGreaterThan(0);
    // IVA por trasladar en el mayor = bolsas del auxiliar.
    const ivaGl = s.gl.get(CTA.IVA_POR_TRASLADAR)!;
    expect(r2(ivaGl.haber - ivaGl.debe)).toBe(r2(s.creditos.reduce((t, c) => t + c.bolsa.devengadoNoCobrado, 0)));
  });

  it('se rompe si un movimiento del auxiliar no llega a contabilidad', () => {
    const s = simulador();
    s.originar('A', datos(120_000, 2_400), 'INTERES_NOMINAL');
    s.eod('2026-01-14');
    // El auxiliar avanza (saldo) pero la póliza no se genera.
    s.creditos[0].interesDev = r2(s.creditos[0].interesDev + 12.34);
    const c = s.conciliacion();
    expect(c.cuadra).toBe(false);
    expect(c.rubros.find(r => r.rubro.startsWith('Intereses'))!.diferencia).toBe(12.34);
    expect(c.diferenciaTotal).toBe(12.34);
    expect(semaforo(c)).toBe('ROJO');
  });
});

describe('conciliar()', () => {
  it('respeta la naturaleza de cada cuenta', () => {
    const c = conciliar({ interesDevengado: 100, comisionDiferida: 50, ivaPorTrasladar: 16, carteraExigible: 1_250, estimacionPreventiva: 300 }, [
      { gl_account: CTA.INT_DEV_E1, debe: 80, haber: 0 },
      { gl_account: CTA.INT_DEV_E3, debe: 20, haber: 0 },
      { gl_account: CTA.COMISION_ANTICIPADA_E1, debe: 10, haber: 60 },
      { gl_account: CTA.IVA_POR_TRASLADAR, debe: 0, haber: 16 },
      { gl_account: CTA.DEUDORES_IVA_E1, debe: 16, haber: 0 },
      { gl_account: CTA.CARTERA_EXIGIBLE_E1, debe: 1_500, haber: 250 },
      { gl_account: CTA.ESTIMACION_PREVENTIVA, debe: 100, haber: 400 },
      { gl_account: CTA.BANCOS, debe: 999, haber: 0 },   // fuera del candado
    ]);
    expect(c.cuadra).toBe(true);
    expect(c.rubros.map(r => r.contabilidad)).toEqual([100, 50, 16, 16, 1_250, 300]);
    expect(CUENTAS_CONCILIACION).not.toContain(CTA.BANCOS);
  });

  it('sin carteraExigible (créditos anteriores) el rubro cuenta como cero', () => {
    const c = conciliar({ interesDevengado: 0, comisionDiferida: 0, ivaPorTrasladar: 0 }, [{ gl_account: CTA.CARTERA_EXIGIBLE_E1, debe: 10, haber: 0 }]);
    expect(c.cuadra).toBe(false);
    expect(c.rubros.find(r => r.rubro === 'Cartera vigente exigible')!.diferencia).toBe(-10);
  });

  it('sin saldos también cuadra (base vacía)', () => {
    expect(conciliar({ interesDevengado: 0, comisionDiferida: 0, ivaPorTrasladar: 0 }, []).cuadra).toBe(true);
  });
});

describe('resumirCierre() y folios', () => {
  it('suma los créditos cerrados hoy y detecta traspasos a Etapa 2 y 3 (también de un bullet que ya no devenga)', () => {
    const r = resumirCierre([
      { credito_id: 'a', dias: 1, etapa_anterior: 1, etapa: 1, interes_nominal: 10.005, amortizacion_comision: 1, iva_balance: 1.6 },
      { credito_id: 'e', dias: 1, etapa_anterior: 1, etapa: 2, dias_mora: 30, etiquetas: ['REESTRUCTURADO'] },
      { credito_id: 'b', dias: 1, etapa_anterior: 2, etapa: 3, dias_mora: 91, interes_cuentas_orden: 5, iva_cuentas_orden: 0.8,
        criterio_e3: { criterio: 'CUOTAS_VENCIDAS', cuotas_vencidas: 3 },
        exigibles: [{ numero: 3, monto: 1_160, capital: 1_000, interes: 0, dias_atraso: 1 }] },
      { credito_id: 'c', dias: 0 },
      // Bullet vencido: ya no devenga (dias 0) pero hoy cae a Etapa 3 → cuenta y alerta.
      { credito_id: 'f', dias: 0, etapa_anterior: 2, etapa: 3, dias_mora: 30,
        criterio_e3: { criterio: 'DIAS_MORA', dias_mora_principal: 30, dias_mora_intereses: 30 } },
      { credito_id: 'd', dias: 1, exigibles: [
        { numero: 1, monto: 500, capital: 400, interes: 50, dias_atraso: 1, pendiente: { capital: 400, interes: 50, iva: 50 } },
        { numero: 2, monto: 2_000.005, capital: 1_800, interes: 100, dias_atraso: 1 },
      ] },
    ]);
    expect(r.creditosProcesados).toBe(5);
    expect(r.interesNominal).toBe(10.01);
    expect(r.ivaDevengado).toBe(1.6);
    expect(r.ivaCuentasOrden).toBe(0.8);
    expect(r.traspasosE3).toEqual([{
      credito_id: 'b', dias_mora: 91, etapa_anterior: 2, criterio: 'CUOTAS_VENCIDAS', cuotas_vencidas: 3,
      dias_mora_principal: null, dias_mora_intereses: null, etiquetas: [],
    }, {
      credito_id: 'f', dias_mora: 30, etapa_anterior: 2, criterio: 'DIAS_MORA', cuotas_vencidas: null,
      dias_mora_principal: 30, dias_mora_intereses: 30, etiquetas: [],
    }]);
    expect(r.traspasosE2).toEqual([{ credito_id: 'e', dias_mora: 30, etiquetas: ['REESTRUCTURADO'] }]);
    // Cuotas que pasaron a exigible: total por cuota y por contrato, detalle del mayor monto al menor.
    expect(r.exigibles).toMatchObject({ cuotas: 3, contratos: 2, monto: 3_660.01 });
    expect(r.exigibles.detalle.map(d => `${d.credito_id}-${d.numero}`)).toEqual(['d-2', 'b-3', 'd-1']);
    // Desglose de lo que paga el cliente (sin `pendiente`: el resto del monto es IVA) y lo que reclasifica la póliza.
    expect(r.exigibles.desglose).toEqual({ capital: 3_200, interes: 150, iva: 310.01 });
    expect(r.exigibles.reclasificado).toEqual({ capital: 3_200, interes: 150, total: 3_350 });
  });

  it('folio EOD-aaaammdd-nnn', () => {
    expect(folioEod('2026-12-17', 7)).toBe('EOD-20261217-007');
  });
});

describe('vista', () => {
  const partidas: PartidaVista[] = [
    { journal_id: 'j', gl_account: '5101-01', descripcion: 'CRÉDITO | CR_INT_NOMINAL_DEV | Ingresos por Intereses', cargo: 0, abono: 10 },
    { journal_id: 'j', gl_account: '2302-01', descripcion: 'CRÉDITO | CR_IVA_INT_DEV | IVA Devengado por Trasladar', cargo: 0, abono: 1.6 },
    { journal_id: 'j', gl_account: '1301-02', descripcion: 'DÉBITO | CR_INT_NOMINAL_DEV | Intereses Devengados', cargo: 10, abono: 0 },
    { journal_id: 'j', gl_account: '1301-03', descripcion: 'DÉBITO | CR_IVA_INT_DEV | Deudores por IVA', cargo: 1.6, abono: 0 },
  ];
  it('ordena por componente con el cargo primero y verifica sumas iguales', () => {
    expect(ordenarPartidas(partidas).map(p => p.gl_account)).toEqual(['1301-02', '5101-01', '1301-03', '2302-01']);
    expect(sumasIguales(partidas)).toEqual({ cargos: 11.6, abonos: 11.6, cuadra: true });
    expect(sumasIguales(partidas.slice(1)).cuadra).toBe(false);
  });
  it('separa componente y cuenta de la descripción', () => {
    expect(partesDescripcion(partidas[1].descripcion)).toEqual({ componente: 'CR_IVA_INT_DEV', cuenta: 'IVA Devengado por Trasladar' });
    expect(partesDescripcion(null)).toEqual({ componente: '', cuenta: '' });
  });
  it('semáforo y fecha', () => {
    expect(semaforo(null)).toBe('SIN_DATOS');
    expect(semaforo({ cuadra: true, diferenciaTotal: 0, rubros: [] })).toBe('VERDE');
    expect(fechaLarga('2026-12-17')).toMatch(/17 de diciembre de 2026/);
  });
});

describe('vista del ciclo de cartera', () => {
  it('progreso del pago sostenido', () => {
    expect(progresoPagoSostenido(2, 3)).toEqual({ texto: '2 / 3 pagos', porcentaje: 67, faltan: 1 });
    expect(progresoPagoSostenido(0, 1)).toEqual({ texto: '0 / 1 pago', porcentaje: 0, faltan: 1 });
    expect(progresoPagoSostenido(1, null)).toEqual({ texto: '1 pagos', porcentaje: 0, faltan: null });
  });

  it('criterio del traspaso a Etapa 3 en palabras', () => {
    expect(textoCriterioE3({ criterio: 'CUOTAS_VENCIDAS', dias_mora: 62, cuotas_vencidas: 3 })).toBe('Umbral de cuotas · 3 cuotas vencidas');
    expect(textoCriterioE3({ criterio: 'DIAS_MORA', dias_mora: 90, cuotas_vencidas: 3 })).toBe('Umbral de días · 90 días de mora');
    expect(textoCriterioE3({ criterio: 'AMBOS', dias_mora: 31, cuotas_vencidas: 1 })).toBe('Lo que ocurra primero · 31 días de mora, 1 cuota vencida');
    expect(textoCriterioE3({ dias_mora: 91 })).toBe('91 días de mora');
  });
});

describe('desgloseExigible()', () => {
  const cuota = { credito_id: 'c2', no_cuenta: 'UAT-C2-COMPER12', numero: 2, monto: 9_032.26, capital: 7_963.73, interes: 921.15, dias_atraso: 1 };
  it('cierre sin desglose guardado: el IVA es el resto del monto (UAT Caso 2, 14-mar)', () => {
    expect(desgloseExigible({ cuotas: 1, contratos: 1, monto: 9_032.26, detalle: [cuota] })).toEqual({
      desglose: { capital: 7_963.73, interes: 921.15, iva: 147.38 },
      reclasificado: { capital: 7_963.73, interes: 921.15, total: 8_884.88 },
    });
  });
  it('usa el guardado; sin dato confiable (Etapa 3 o detalle truncado) → null', () => {
    const guardado = { desglose: { capital: 1, interes: 2, iva: 3 }, reclasificado: { capital: 1, interes: 2, total: 3 } };
    expect(desgloseExigible({ cuotas: 1, contratos: 1, monto: 6, detalle: [cuota], ...guardado })).toEqual(guardado);
    expect(desgloseExigible({ cuotas: 1, contratos: 1, monto: 9_032.26, detalle: [{ ...cuota, capital: 0, interes: 0 }] })).toBeNull();
    expect(desgloseExigible({ cuotas: 2, contratos: 1, monto: 9_032.26, detalle: [cuota] })).toBeNull();
    expect(desgloseExigible(null)).toBeNull();
  });
});
