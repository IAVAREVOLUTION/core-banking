/**
 * Ciclo completo de deterioro y rehabilitación, replicando en memoria lo que
 * hacen /eod/ejecutar (cerrarCredito) y /pago-ordinario en la Edge Function:
 * CarteraEstadoService decide la etapa, el devengo va a balance o a cuentas de
 * orden, el cobro en Etapa 3 usa EVT_CR_PAGO_E3 y la rehabilitación
 * EVT_CR_REHAB_E1. El candado de conciliación debe cuadrar todos los días.
 */
import { describe, it, expect } from 'vitest';
import {
  aceleracionPorPrepago, aplicarCobroIva, bolsaVacia, construirPlanEfectivo, devengoRango, diasEntre, ivaComisionApertura, r2, repartirCobroInteres, sumarDias,
  type BolsaIva, type DatosCredito, type FilaCalendario,
} from '../../../supabase/functions/_shared/devengoNormativo';
import {
  agruparRenglones, COMPONENTES, construirPoliza, CTA, CUENTAS, EVENTOS, EVT, movimientosDevengo, movimientosExigible, movimientosOriginacion, movimientosPago, movimientosPrepagoE3,
  movimientosPagoE3, movimientosRehabilitacion, movimientosTraspasoE3, payloadPoliza, plantillaMotorContable,
  type Movimiento, type RenglonAuxiliar,
} from '../../../supabase/functions/_shared/polizasDevengo';
import { conciliar, type SaldoCuentaGL } from '../../../supabase/functions/_shared/cierreDiario';
import {
  CarteraEstadoService, normalizarParametrosCartera, numeroDeEtapa, pendienteCuota,
  type EstadoCartera, type EventoCartera, type ParametrosCarteraProducto,
} from '../../../supabase/functions/_shared/carteraEstado';

const motor = plantillaMotorContable({
  eventos: EVENTOS.map((e, i) => ({ id: `ev-${i}`, codigo: e.codigo, evento: e.evento })),
  componentes: COMPONENTES.map((c, i) => ({ id: `co-${i}`, codigo: c.codigo, nombre: c.nombre })),
  cuentas: CUENTAS.map((c, i) => ({ id: `cu-${i}`, cuenta_gl: c.cuenta_gl, nombre: c.nombre })),
});

function datos(): DatosCredito {
  const principal = 60_000;
  const calendario: FilaCalendario[] = [];
  let saldo = principal, anterior = '2026-01-13';
  for (let i = 1; i <= 6; i++) {
    const fecha = `2026-${String(i + 1).padStart(2, '0')}-13`;
    calendario.push({ numero: i, fechaPago: fecha, capital: principal / 6, interes: r2(saldo * 0.24 * diasEntre(anterior, fecha) / 360) });
    saldo -= principal / 6;
    anterior = fecha;
  }
  return { fechaDesembolso: '2026-01-13', principal, comisionApertura: 1_200, costosDirectos: 0, tasaNominalAnual: 0.24, convencion: 'ACT/360', calendario };
}

/** Un crédito con su auxiliar, su mayor y su estado de cartera. */
function credito(pc: ParametrosCarteraProducto) {
  const d = datos();
  const plan = construirPlanEfectivo(d);
  const c = {
    etapa: 1, saldoCapital: d.principal, interesDev: 0, interesOrden: 0, capExig: 0, intExig: 0,
    diferida: plan.comisionDiferidaNeta, amortAcum: 0, bolsa: bolsaVacia() as BolsaIva, ultima: d.fechaDesembolso,
  };
  // /originar: tabla de amortización desde el plan; IVA estimado, se fija al cerrar el periodo.
  let estado: EstadoCartera = {
    etapa_riesgo: 'ETAPA_1', sub_estatus_cartera: 'NORMAL', dias_mora_maximo: 0, contador_pago_sostenido: 0,
    cuotas: plan.periodos.map(p => ({
      numero: p.numero, fecha_vencimiento: p.fechaFin, capital: r2(p.capital), interes: r2(p.interesNominal),
      iva: r2(p.interesNominal * 0.16), monto_pagado: 0, estatus_cuota: 'PENDIENTE' as const,
      dias_atraso_cuota: 0, contada_para_pago_sostenido: false, fecha_liquidacion: null,
    })),
  };
  const ivaPeriodo = new Map<number, number>();
  const eventos: { fecha: string; e: EventoCartera }[] = [];
  const gl = new Map<string, SaldoCuentaGL>();
  let pendientes: RenglonAuxiliar[] = [];

  const aux = (fecha: string, etapa: number, movs: Movimiento[]) =>
    pendientes.push(...movs.map(m => ({ credito_id: 'A', fecha_operativa: fecha, producto_id: 'p1', moneda: 'MXN', etapa, evento_codigo: m.evento, componente_codigo: m.componente, monto: m.monto })));
  const polizas: string[] = [];
  const contabilizar = () => {
    for (const g of agruparRenglones(pendientes)) {
      const p = construirPoliza(g, motor);
      expect(p.ok, p.error).toBe(true);
      const { encabezado, detalle } = payloadPoliza(g, p);
      expect(encabezado.total_debit).toBe(encabezado.total_credit);
      polizas.push(`${g.fechaOperativa} ${g.evento}`);
      for (const x of detalle) {
        const s = gl.get(x.gl_account) ?? { gl_account: x.gl_account, debe: 0, haber: 0 };
        s.debe = r2(s.debe + x.debit_amount); s.haber = r2(s.haber + x.credit_amount);
        gl.set(x.gl_account, s);
      }
    }
    pendientes = [];
    return conciliar({
      interesDevengado: r2(c.interesDev - c.intExig), comisionDiferida: r2(c.diferida - c.amortAcum),
      ivaPorTrasladar: c.bolsa.devengadoNoCobrado, carteraExigible: r2(c.capExig + c.intExig),
    }, [...gl.values()]);
  };
  const saldoGl = (cta: string) => { const s = gl.get(cta); return s ? r2(s.debe - s.haber) : 0; };

  aux(d.fechaDesembolso, 1, movimientosOriginacion({ principal: d.principal, comision: d.comisionApertura, ivaComision: ivaComisionApertura(d.comisionApertura, 0.16) }));
  contabilizar();

  return {
    c, gl, eventos, polizas, saldoGl,
    get estado() { return estado; },
    /** /eod/ejecutar para un crédito (cerrarCredito): devengo → exigibles → Etapa 3. */
    eod(fecha: string) {
      const desde = c.ultima;
      // 1. Devengo con la etapa vigente.
      for (const d of devengoRango(plan, desde, fecha, { etapa: c.etapa as 1 | 2 | 3, regimenIva: 'INTERES_NOMINAL', tasaIva: 0.16 })) {
        aux(d.fecha, d.etapa, movimientosDevengo(d));
        ivaPeriodo.set(d.numeroPeriodo, r2((ivaPeriodo.get(d.numeroPeriodo) ?? 0) + d.ivaInteres));
        if (d.destino === 'BALANCE') {
          c.interesDev = r2(c.interesDev + d.interesNominal);
          c.amortAcum = r2(c.amortAcum + d.amortizacionComision);
          c.bolsa = { ...c.bolsa, devengadoNoCobrado: r2(c.bolsa.devengadoNoCobrado + d.ivaInteres) };
        } else {
          c.interesOrden = r2(c.interesOrden + d.interesNominal);
          c.bolsa = { ...c.bolsa, cuentasOrden: r2(c.bolsa.cuentasOrden + d.ivaInteres) };
        }
      }
      const t = CarteraEstadoService.cierreDiario(estado, fecha, pc, { diasEtapa2: 31 });
      const etapa = numeroDeEtapa(t.estado.etapa_riesgo);
      // IVA de la cuota = IVA devengado del periodo al cerrarlo.
      for (const p of plan.periodos.filter(p => p.fechaFin > desde && p.fechaFin <= fecha)) {
        const cuota = t.estado.cuotas.find(q => q.numero === p.numero)!;
        if (cuota.estatus_cuota !== 'PAGADA') cuota.iva = ivaPeriodo.get(p.numero) ?? 0;
      }
      // 2. EVT_CR_EXIGIBLE (sólo Etapas 1-2).
      if (c.etapa < 3) {
        let cap = 0, int = 0;
        for (const e of t.eventos) {
          if (e.tipo !== 'CUOTA_EXIGIBLE') continue;
          const pend = pendienteCuota(t.estado.cuotas.find(q => q.numero === e.numero)!);
          const ca = r2(Math.max(0, Math.min(pend.capital, c.saldoCapital - c.capExig - cap)));
          const ia = r2(Math.max(0, Math.min(pend.interes, c.interesDev - c.intExig - int)));
          cap = r2(cap + ca); int = r2(int + ia);
        }
        aux(fecha, c.etapa, movimientosExigible({ capital: cap, interes: int }));
        c.capExig = r2(c.capExig + cap); c.intExig = r2(c.intExig + int);
      }
      // 3. EVT_CR_TRASP_E3 con los saldos ya devengados y reclasificados.
      if (c.etapa < 3 && etapa === 3) {
        aux(fecha, 3, movimientosTraspasoE3({
          capital: c.saldoCapital, capitalExigible: c.capExig, interesDevengado: c.interesDev, interesExigible: c.intExig,
          ivaDevengado: c.bolsa.devengadoNoCobrado, comisionPendiente: r2(c.diferida - c.amortAcum),
        }));
        c.capExig = 0; c.intExig = 0;
      }
      estado = t.estado; c.etapa = etapa; c.ultima = fecha;
      eventos.push(...t.eventos.map(e => ({ fecha, e })));
      return contabilizar();
    },
    /** /prepago en Etapa 3: liquida balance, cuentas de orden y la comisión congelada. */
    prepagarE3(fecha: string) {
      expect(c.etapa).toBe(3);
      const aceleracion = aceleracionPorPrepago(plan, c.amortAcum);
      const cobro = aplicarCobroIva(c.bolsa, r2(c.bolsa.devengadoNoCobrado + c.bolsa.cuentasOrden));
      aux(fecha, 3, movimientosPrepagoE3({
        capital: c.saldoCapital, interesBalance: c.interesDev, interesOrden: c.interesOrden, aceleracion,
        ivaBalance: cobro.deDevengado, ivaOrden: cobro.deCuentasOrden,
      }));
      c.bolsa = cobro.bolsa; c.saldoCapital = 0; c.interesDev = 0; c.interesOrden = 0; c.amortAcum = c.diferida;
      return contabilizar();
    },
    /** /pago-ordinario: liquida al 100 % las cuotas indicadas (o `fraccion` de la primera). */
    pagar(fecha: string, numeros: number[], fraccion = 1) {
      const cuotas = estado.cuotas.filter(q => numeros.includes(q.numero));
      const parte = (k: 'capital' | 'interes' | 'iva') => r2(cuotas.reduce((s, q) => s + q[k], 0) * fraccion);
      const capital = parte('capital'), interes = parte('interes'), iva = parte('iva');
      const etapa = c.etapa;
      let interesBalance = interes, interesOrden = 0;
      const capitalExigible = etapa === 3 ? 0 : r2(Math.min(capital, c.capExig));
      const interesExigible = etapa === 3 ? 0 : r2(Math.min(interes, c.intExig));
      if (etapa === 3) {
        const rep = repartirCobroInteres({ balance: c.interesDev, cuentasOrden: c.interesOrden }, interes);
        expect(rep.excedente, `${fecha}: interés cobrado > devengado`).toBe(0);
        interesBalance = rep.deBalance; interesOrden = rep.deCuentasOrden;
      }
      const ivaDisponible = etapa === 3 ? r2(c.bolsa.devengadoNoCobrado + c.bolsa.cuentasOrden) : c.bolsa.devengadoNoCobrado;
      expect(iva, `${fecha}: IVA cobrado > devengado`).toBeLessThanOrEqual(ivaDisponible);
      const cobro = aplicarCobroIva(c.bolsa, iva);
      c.bolsa = cobro.bolsa;
      c.saldoCapital = r2(c.saldoCapital - capital);
      c.interesDev = r2(c.interesDev - interesBalance);
      c.interesOrden = r2(c.interesOrden - interesOrden);
      c.capExig = r2(c.capExig - capitalExigible); c.intExig = r2(c.intExig - interesExigible);
      aux(fecha, etapa, etapa === 3
        ? movimientosPagoE3({ capital, interesBalance, interesOrden, ivaBalance: cobro.deDevengado, ivaOrden: cobro.deCuentasOrden })
        : movimientosPago({ capital, interes, ivaInteres: iva, capitalExigible, interesExigible }));

      const t = CarteraEstadoService.aplicarPago(estado, { fecha, monto: r2(capital + interes + iva) }, pc);
      estado = t.estado;
      eventos.push(...t.eventos.map(e => ({ fecha, e })));
      if (t.eventos.some(e => e.tipo === 'REHABILITACION')) {
        aux(fecha, 1, movimientosRehabilitacion({
          capital: c.saldoCapital, interesDevengado: c.interesDev, ivaDevengado: c.bolsa.devengadoNoCobrado,
          comisionPendiente: r2(c.diferida - c.amortAcum), interesOrden: c.interesOrden, ivaOrden: c.bolsa.cuentasOrden,
        }));
        c.interesDev = r2(c.interesDev + c.interesOrden); c.interesOrden = 0;
        c.bolsa = { ...c.bolsa, devengadoNoCobrado: r2(c.bolsa.devengadoNoCobrado + c.bolsa.cuentasOrden), cuentasOrden: 0 };
        c.etapa = 1;
      }
      return { transicion: t, conciliacion: contabilizar() };
    },
  };
}

/** Corre EODs de `desde` a `hasta` (inclusive); `pagos` se aplican después del EOD de su fecha. */
function correr(cr: ReturnType<typeof credito>, desde: string, hasta: string, pagos: Record<string, () => void> = {}) {
  for (let f = desde; f <= hasta; f = sumarDias(f, 1)) {
    const conc = cr.eod(f);
    expect(conc.cuadra, `${f}: ${JSON.stringify(conc.rubros)}`).toBe(true);
    pagos[f]?.();
  }
}

const tipos = (cr: ReturnType<typeof credito>) => cr.eventos.map(x => `${x.fecha} ${x.e.tipo}`);

describe('ciclo de cartera de punta a punta (EOD + pagos + pólizas)', () => {
  const pc = normalizarParametrosCartera({ criterio_traspaso_etapa3: 'CUOTAS_VENCIDAS', umbral_cuotas_etapa3: 2, num_pagos_sostenidos_requeridos: 2 });

  it('Etapa 1 → Etapa 3 → observación → rehabilitación, cuadrando todos los días', () => {
    const cr = credito(pc);
    let rehab: ReturnType<typeof cr.pagar> | null = null;
    correr(cr, '2026-01-14', '2026-06-30', {
      '2026-03-20': () => {
        // Se pone al corriente en Etapa 3: cobro con EVT_CR_PAGO_E3, entra a observación.
        const r = cr.pagar('2026-03-20', [1, 2]);
        expect(r.conciliacion.cuadra).toBe(true);
        expect(r.transicion.estado.sub_estatus_cartera).toBe('OBSERVACION_PAGO_SOSTENIDO');
        expect(r.transicion.estado.contador_pago_sostenido).toBe(0);
      },
      '2026-04-13': () => {
        const r = cr.pagar('2026-04-13', [3]);
        expect(r.transicion.estado.contador_pago_sostenido).toBe(1);
        expect(r.transicion.estado.etapa_riesgo).toBe('ETAPA_3');
      },
      '2026-05-13': () => { rehab = cr.pagar('2026-05-13', [4]); },
      '2026-06-13': () => { cr.pagar('2026-06-13', [5]); },
    });

    expect(tipos(cr)).toEqual([
      '2026-02-14 CUOTA_EXIGIBLE',
      '2026-03-14 CUOTA_EXIGIBLE',
      '2026-03-14 CAMBIO_ETAPA',
      '2026-03-14 TRASPASO_ETAPA3',
      '2026-03-20 INICIO_OBSERVACION',
      '2026-04-13 PAGO_SOSTENIDO_CONTADO',
      '2026-05-13 PAGO_SOSTENIDO_CONTADO',
      '2026-05-13 CAMBIO_ETAPA',
      '2026-05-13 REHABILITACION',
    ]);
    expect(rehab!.conciliacion.cuadra).toBe(true);
    expect(cr.estado.etapa_riesgo).toBe('ETAPA_1');
    expect(cr.estado.sub_estatus_cartera).toBe('NORMAL');

    // Pólizas: traspaso en el EOD, cobro de Etapa 3 en línea, rehabilitación en línea y
    // después del rehabilitar el cobro vuelve a EVT_CR_PAGO_ORD.
    expect(cr.polizas).toContain(`2026-02-14 ${EVT.EXIGIBLE}`);
    expect(cr.polizas).toContain(`2026-03-14 ${EVT.EXIGIBLE}`);   // la 2ª cuota se vuelve exigible y el mismo día cae a Etapa 3
    expect(cr.polizas).toContain(`2026-03-14 ${EVT.TRASP_E3}`);
    expect(cr.polizas).toContain(`2026-03-20 ${EVT.PAGO_E3}`);
    expect(cr.polizas).toContain(`2026-05-13 ${EVT.REHAB_E1}`);
    expect(cr.polizas).toContain(`2026-06-13 ${EVT.PAGO_ORD}`);
    expect(cr.polizas.filter(p => p.endsWith(EVT.DEV_E3_ORD)).every(p => p.slice(0, 10) >= '2026-03-14' && p.slice(0, 10) <= '2026-05-13')).toBe(true);
    expect(cr.polizas).toContain(`2026-05-14 ${EVT.DEV_EOD}`);

    // Tras rehabilitar: Etapa 3 y cuentas de orden en cero; todo regresa a Etapa 1.
    for (const cta of [CTA.CARTERA_EXIGIBLE_E1, CTA.CARTERA_E3, CTA.INT_DEV_E3, CTA.DEUDORES_IVA_E3, CTA.COMISION_ANTICIPADA_E3, CTA.CO_INTERESES_E3, CTA.CO_IVA_E3, CTA.CO_CONTRACUENTA_E3]) {
      expect(cr.saldoGl(cta), cta).toBe(0);
    }
    expect(cr.saldoGl(CTA.CARTERA_E1)).toBe(cr.c.saldoCapital);
    expect(cr.c.saldoCapital).toBe(10_000);   // 60 000 − 5 cuotas de 10 000
    expect(cr.c.interesOrden).toBe(0);
    expect(cr.c.bolsa.cuentasOrden).toBe(0);
    // El interés de Etapa 3 se reconoció en resultados al cobrarse.
    expect(-cr.saldoGl(CTA.INGRESO_INTERESES)).toBeGreaterThan(0);
  });

  it('un pago parcial en observación reinicia el contador; el crédito sigue en Etapa 3 y cuadra', () => {
    const cr = credito(pc);
    correr(cr, '2026-01-14', '2026-05-20', {
      '2026-03-20': () => { cr.pagar('2026-03-20', [1, 2]); },
      '2026-04-13': () => { cr.pagar('2026-04-13', [3]); },
      '2026-05-13': () => {
        const r = cr.pagar('2026-05-13', [4], 0.5);
        expect(r.conciliacion.cuadra).toBe(true);
        expect(r.transicion.eventos).toContainEqual(expect.objectContaining({ tipo: 'PAGO_SOSTENIDO_REINICIADO', motivo: 'PAGO_PARCIAL' }));
      },
    });
    expect(cr.estado.etapa_riesgo).toBe('ETAPA_3');
    expect(cr.estado.sub_estatus_cartera).toBe('VENCIDA');
    expect(cr.estado.contador_pago_sostenido).toBe(0);
    expect(cr.polizas.some(p => p.endsWith(EVT.REHAB_E1))).toBe(false);
    // Sigue devengando en cuentas de orden.
    expect(cr.polizas).toContain(`2026-05-20 ${EVT.DEV_E3_ORD}`);
  });

  it('el IVA de la cuota queda igual al IVA devengado del periodo', () => {
    const cr = credito(pc);
    correr(cr, '2026-01-14', '2026-02-13');
    const cuota1 = cr.estado.cuotas[0];
    expect(cuota1.iva).toBe(cr.c.bolsa.devengadoNoCobrado);
    // Cobrar el 100 % de la cuota el día de su vencimiento no excede lo devengado.
    const r = cr.pagar('2026-02-13', [1]);
    expect(r.conciliacion.cuadra).toBe(true);
    expect(cr.estado.cuotas[0].estatus_cuota).toBe('PAGADA');
    expect(cr.estado.sub_estatus_cartera).toBe('NORMAL');
  });
});

describe('EVT_CR_PREPAGO_E3', () => {
  it('liquidar en Etapa 3 deja en cero cartera, intereses, IVA, comisión y cuentas de orden', () => {
    const cr = credito(normalizarParametrosCartera({ criterio_traspaso_etapa3: 'CUOTAS_VENCIDAS', umbral_cuotas_etapa3: 2 }));
    correr(cr, '2026-01-14', '2026-04-02');
    expect(cr.estado.etapa_riesgo).toBe('ETAPA_3');
    expect(cr.c.interesOrden).toBeGreaterThan(0);
    const conc = cr.prepagarE3('2026-04-02');
    expect(conc.cuadra).toBe(true);
    for (const cta of [CTA.CARTERA_E1, CTA.CARTERA_EXIGIBLE_E1, CTA.CARTERA_E3, CTA.INT_DEV_E1, CTA.INT_DEV_E3,
      CTA.DEUDORES_IVA_E1, CTA.DEUDORES_IVA_E3, CTA.IVA_POR_TRASLADAR, CTA.COMISION_ANTICIPADA_E1, CTA.COMISION_ANTICIPADA_E3,
      CTA.CO_INTERESES_E3, CTA.CO_IVA_E3, CTA.CO_CONTRACUENTA_E3]) {
      expect(cr.saldoGl(cta), cta).toBe(0);
    }
    expect(cr.polizas).toContain(`2026-04-02 ${EVT.PREPAGO_E3}`);
  });
});

describe('EVT_CR_EXIGIBLE en Etapa 1', () => {
  it('con gracia: la cuota pasa a exigible al día siguiente de la gracia y el pago tardío la saca de 1301-04', () => {
    const pc = normalizarParametrosCartera({ dias_gracia_exigible: 3 });
    const cr = credito(pc);
    correr(cr, '2026-01-14', '2026-02-16');
    expect(cr.estado.cuotas[0].estatus_cuota).toBe('PENDIENTE');   // 13 + 3 días de gracia
    expect(cr.saldoGl(CTA.CARTERA_EXIGIBLE_E1)).toBe(0);

    correr(cr, '2026-02-17', '2026-02-19');
    const cuota = cr.estado.cuotas[0];
    expect(cuota.estatus_cuota).toBe('EXIGIBLE');
    expect(cuota.dias_atraso_cuota).toBe(6);
    expect(cr.polizas).toContain(`2026-02-17 ${EVT.EXIGIBLE}`);
    expect(cr.polizas.filter(p => p.endsWith(EVT.EXIGIBLE))).toHaveLength(1);   // una sola vez por cuota
    // Sólo la cuota: capital + interés; el capital por vencer se queda en 1301-01.
    expect(cr.saldoGl(CTA.CARTERA_EXIGIBLE_E1)).toBe(r2(cuota.capital + cuota.interes));
    expect(cr.saldoGl(CTA.CARTERA_E1)).toBe(r2(60_000 - cuota.capital));
    expect(cr.estado.sub_estatus_cartera).toBe('CON_EXIGIBLE');

    const r = cr.pagar('2026-02-20', [1]);
    expect(r.conciliacion.cuadra).toBe(true);
    expect(cr.saldoGl(CTA.CARTERA_EXIGIBLE_E1)).toBe(0);
    expect(cr.estado.sub_estatus_cartera).toBe('NORMAL');
    expect(cr.estado.etapa_riesgo).toBe('ETAPA_1');
  });

  it('abono parcial antes de vencer: se vuelve exigible por su saldo, una sola vez', () => {
    const cr = credito(normalizarParametrosCartera({}));
    correr(cr, '2026-01-14', '2026-02-13');
    cr.pagar('2026-02-13', [1], 0.5);
    expect(cr.estado.cuotas[0].estatus_cuota).toBe('PAGADA_PARCIAL');
    correr(cr, '2026-02-14', '2026-02-14');
    expect(cr.estado.cuotas[0].estatus_cuota).toBe('EXIGIBLE');
    const pendiente = pendienteCuota(cr.estado.cuotas[0]);
    expect(cr.saldoGl(CTA.CARTERA_EXIGIBLE_E1)).toBe(r2(pendiente.capital + pendiente.interes));
    // Otro abono parcial: sigue exigible y el siguiente EOD no la reclasifica de nuevo.
    cr.pagar('2026-02-15', [1], 0.2);
    expect(cr.estado.cuotas[0].estatus_cuota).toBe('EXIGIBLE');
    correr(cr, '2026-02-15', '2026-02-20');
    expect(cr.polizas.filter(p => p.endsWith(EVT.EXIGIBLE))).toHaveLength(1);
  });
});

describe('repartirCobroInteres', () => {
  it('primero balance, luego cuentas de orden; informa el excedente', () => {
    expect(repartirCobroInteres({ balance: 100, cuentasOrden: 50 }, 120)).toEqual({ deBalance: 100, deCuentasOrden: 20, excedente: 0 });
    expect(repartirCobroInteres({ balance: 100, cuentasOrden: 50 }, 160)).toEqual({ deBalance: 100, deCuentasOrden: 50, excedente: 10 });
    expect(repartirCobroInteres({ balance: 0, cuentasOrden: 50 }, 30)).toEqual({ deBalance: 0, deCuentasOrden: 30, excedente: 0 });
  });
});
