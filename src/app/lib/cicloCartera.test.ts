/**
 * Ciclo completo de deterioro y rehabilitación, replicando en memoria lo que
 * hacen /eod/ejecutar (cerrarCredito) y /pago-ordinario en la Edge Function:
 * CarteraEstadoService decide la etapa, el devengo va a balance o a cuentas de
 * orden, el cobro en Etapa 3 usa EVT_CR_PAGO_E3 y la rehabilitación
 * EVT_CR_REHAB_E1; Etapa 2 con EVT_CR_TRASP_E2 / EVT_CR_REGRESO_E2_E1 y la
 * reestructura como /reestructurar. El candado de conciliación debe cuadrar todos los días.
 */
import { describe, it, expect } from 'vitest';
import {
  aceleracionPorPrepago, aplicarCobroIva, bolsaVacia, construirPlanEfectivo, devengoRango, diasEntre, ivaComisionApertura, r2, repartirCobroInteres, sumarDias,
  type BolsaIva, type DatosCredito, type FilaCalendario,
} from '../../../supabase/functions/_shared/devengoNormativo';
import {
  agruparRenglones, COMPONENTES, construirPoliza, CTA, CUENTAS, EVENTOS, EVT, movimientosCambioEtapa2, movimientosDevengo, movimientosExigible, movimientosOriginacion, movimientosPago, movimientosPrepagoE3,
  movimientosPagoE3, movimientosRehabilitacion, movimientosReserva, movimientosTraspasoE3, payloadPoliza, plantillaMotorContable,
  type Movimiento, type RenglonAuxiliar,
} from '../../../supabase/functions/_shared/polizasDevengo';
import { conciliar, type SaldoCuentaGL } from '../../../supabase/functions/_shared/cierreDiario';
import {
  CarteraEstadoService, normalizarParametrosCartera, numeroDeEtapa, pendienteCuota,
  type EstadoCartera, type EventoCartera, type ParametrosCarteraProducto,
} from '../../../supabase/functions/_shared/carteraEstado';
import { calcularReserva, PARAMETROS_RESERVA_DEFAULT } from '../../../supabase/functions/_shared/reservas';
import {
  escenario, ESCENARIOS, fechasPuestaAlDia, productoSeed, umbralesDe, type CreditoSeed,
} from '../../../supabase/functions/_shared/demoGobierno';
import { normalizarParametrosDevengo } from '../../../supabase/functions/_shared/productoDevengo';
import { propuestaOriginacion } from '../../../supabase/functions/_shared/originacionCuenta';
import { calendarioCapitalIgual, sumarMeses } from '@/app/components/cierre-diario/CarteraDevengo';

const catalogoCuentas = CUENTAS.map((c, i) => ({ id: `cu-${i}`, cuenta_gl: c.cuenta_gl, nombre: c.nombre }));
const motor = plantillaMotorContable({
  eventos: EVENTOS.map((e, i) => ({ id: `ev-${i}`, codigo: e.codigo, evento: e.evento })),
  componentes: COMPONENTES.map((c, i) => ({ id: `co-${i}`, codigo: c.codigo, nombre: c.nombre })),
  cuentas: catalogoCuentas,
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
function credito(pc: ParametrosCarteraProducto, d: DatosCredito = datos()) {
  let plan = construirPlanEfectivo(d);
  const c = {
    etapa: 1, saldoCapital: d.principal, interesDev: 0, interesOrden: 0, capExig: 0, intExig: 0,
    diferida: plan.comisionDiferidaNeta, amortAcum: 0, bolsa: bolsaVacia() as BolsaIva, ultima: d.fechaDesembolso,
    reserva: 0,   // J_CREDITO_DEVENGO_PARAM.reserva_constituida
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
  const ivaArrastre = new Map<number, number>();   // J_CREDITO_AMORTIZACIONES.iva_arrastre
  const eventos: { fecha: string; e: EventoCartera }[] = [];
  const gl = new Map<string, SaldoCuentaGL>();
  let pendientes: RenglonAuxiliar[] = [];

  const aux = (fecha: string, etapa: number, movs: Movimiento[]) =>
    pendientes.push(...movs.map(m => ({ credito_id: 'A', fecha_operativa: fecha, producto_id: 'p1', moneda: 'MXN', etapa, evento_codigo: m.evento, componente_codigo: m.componente, monto: m.monto })));
  const polizas: string[] = [];
  // ajustarReserva: con la etapa y los saldos ya actualizados, antes de contabilizar.
  const reservar = (fecha: string) => {
    const r = calcularReserva({ etapa: c.etapa, capital: c.saldoCapital, interesDevengado: c.interesDev }, PARAMETROS_RESERVA_DEFAULT);
    aux(fecha, c.etapa, movimientosReserva(r2(r.reserva - c.reserva)));
    c.reserva = r.reserva;
  };
  const contabilizar = (fecha?: string) => {
    if (fecha) reservar(fecha);
    for (const g of agruparRenglones(pendientes)) {
      const p = construirPoliza(g, motor, catalogoCuentas);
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
      estimacionPreventiva: c.reserva,
    }, [...gl.values()]);
  };
  const saldoGl = (cta: string) => { const s = gl.get(cta); return s ? r2(s.debe - s.haber) : 0; };

  aux(d.fechaDesembolso, 1, movimientosOriginacion({ principal: d.principal, comision: d.comisionApertura, ivaComision: ivaComisionApertura(d.comisionApertura, 0.16) }));
  contabilizar(d.fechaDesembolso);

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
      const t = CarteraEstadoService.cierreDiario(estado, fecha, pc);
      const etapa = numeroDeEtapa(t.estado.etapa_riesgo);
      // IVA de la cuota = IVA devengado del periodo al cerrarlo.
      for (const p of plan.periodos.filter(p => p.fechaFin > desde && p.fechaFin <= fecha)) {
        const cuota = t.estado.cuotas.find(q => q.numero === p.numero)!;
        if (cuota.estatus_cuota !== 'PAGADA') cuota.iva = r2((ivaPeriodo.get(p.numero) ?? 0) + (ivaArrastre.get(p.numero) ?? 0));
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
      // 3. EVT_CR_TRASP_E3 con los saldos ya devengados y reclasificados (etapa de origen).
      if (c.etapa < 3 && etapa === 3) {
        aux(fecha, c.etapa, movimientosTraspasoE3({
          capital: c.saldoCapital, capitalExigible: c.capExig, interesDevengado: c.interesDev, interesExigible: c.intExig,
          ivaDevengado: c.bolsa.devengadoNoCobrado, comisionPendiente: r2(c.diferida - c.amortAcum),
        }));
        c.capExig = 0; c.intExig = 0;
      }
      // 4. EVT_CR_TRASP_E2: Etapa 1 → 2.
      if (c.etapa === 1 && etapa === 2) {
        aux(fecha, 1, movimientosCambioEtapa2(EVT.TRASP_E2, {
          capital: c.saldoCapital, capitalExigible: c.capExig, interesDevengado: c.interesDev, interesExigible: c.intExig,
          ivaDevengado: c.bolsa.devengadoNoCobrado, comisionPendiente: r2(c.diferida - c.amortAcum),
        }));
      }
      estado = t.estado; c.etapa = etapa; c.ultima = fecha;
      eventos.push(...t.eventos.map(e => ({ fecha, e })));
      return contabilizar(fecha);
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
      return contabilizar(fecha);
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
        expect(rep.excedente, `${fecha}: interés cobrado > devengado`).toBeLessThanOrEqual(0);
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
      if (t.eventos.some(e => e.tipo === 'REGRESO_ETAPA1')) {
        aux(fecha, 2, movimientosCambioEtapa2(EVT.REGRESO_E2_E1, {
          capital: c.saldoCapital, capitalExigible: c.capExig, interesDevengado: c.interesDev, interesExigible: c.intExig,
          ivaDevengado: c.bolsa.devengadoNoCobrado, comisionPendiente: r2(c.diferida - c.amortAcum),
        }));
        c.etapa = 1;
      }
      if (t.eventos.some(e => e.tipo === 'REHABILITACION')) {
        aux(fecha, 1, movimientosRehabilitacion({
          capital: c.saldoCapital, interesDevengado: c.interesDev, ivaDevengado: c.bolsa.devengadoNoCobrado,
          comisionPendiente: r2(c.diferida - c.amortAcum), interesOrden: c.interesOrden, ivaOrden: c.bolsa.cuentasOrden,
        }));
        c.interesDev = r2(c.interesDev + c.interesOrden); c.interesOrden = 0;
        c.bolsa = { ...c.bolsa, devengadoNoCobrado: r2(c.bolsa.devengadoNoCobrado + c.bolsa.cuentasOrden), cuentasOrden: 0 };
        c.etapa = 1;
      }
      return { transicion: t, conciliacion: contabilizar(fecha) };
    },
    /** /reestructurar: nuevo calendario sobre el saldo; lo devengado no cobrado va a la primera cuota. */
    reestructurar(fecha: string, calendario: { fechaPago: string; capital: number }[]) {
      expect(c.ultima).toBe(fecha);
      const base = Math.max(...estado.cuotas.map(q => q.numero), ...plan.periodos.map(p => p.numero));
      const pendiente = r2(c.diferida - c.amortAcum);
      const nuevo = construirPlanEfectivo({
        fechaDesembolso: fecha, principal: c.saldoCapital, comisionApertura: Math.max(pendiente, 0),
        costosDirectos: Math.max(-pendiente, 0), tasaNominalAnual: d.tasaNominalAnual, convencion: d.convencion,
        calendario: calendario.map((f, i) => ({ numero: base + i + 1, fechaPago: f.fechaPago, capital: f.capital })),
      });
      const intArr = r2(c.interesDev + c.interesOrden);
      const ivaArr = r2(c.bolsa.devengadoNoCobrado + c.bolsa.cuentasOrden);
      const t = CarteraEstadoService.reestructurar(estado, nuevo.periodos.map((p, i) => ({
        fecha_vencimiento: p.fechaFin, capital: r2(p.capital),
        interes: r2(p.interesNominal + (i === 0 ? intArr : 0)), iva: r2(p.interesNominal * 0.16 + (i === 0 ? ivaArr : 0)),
      })), fecha);
      if (c.etapa < 3) aux(fecha, c.etapa, movimientosExigible({ capital: -c.capExig, interes: -c.intExig }));
      c.capExig = 0; c.intExig = 0;
      ivaArrastre.set(base + 1, ivaArr);
      // El plan conserva la comisión diferida total del crédito (leerPlan la toma del maestro).
      plan = { ...nuevo, comisionDiferidaNeta: c.diferida };
      estado = t.estado;
      eventos.push(...t.eventos.map(e => ({ fecha, e })));
      return { transicion: t, conciliacion: contabilizar(fecha) };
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
    const reservas: Record<string, { etapa: number; reserva: number; capital: number; interes: number }> = {};
    const foto = (k: string) => { reservas[k] = { etapa: cr.c.etapa, reserva: cr.c.reserva, capital: cr.c.saldoCapital, interes: cr.c.interesDev }; };
    correr(cr, '2026-01-14', '2026-06-30', {
      '2026-03-13': () => foto('e1'),
      '2026-03-14': () => foto('e3'),
      '2026-05-14': () => foto('rehab'),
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

    // Estimaciones preventivas (valores de ejemplo: PI 2 % / 100 %, SP 45 %):
    // Etapa 1 → 0.9 % de la exposición; al caer a Etapa 3 se constituye 45 % del
    // capital + 100 % del interés; al rehabilitarse se libera. El mayor 1399-01 = auxiliar cada día.
    const { e1, e3, rehab: re } = reservas;
    expect(e1.etapa).toBe(1);
    expect(e1.reserva).toBe(r2(r2(e1.capital * 0.009) + r2(e1.interes * 0.009)));
    expect(e3.etapa).toBe(3);
    expect(e3.reserva).toBe(r2(r2(e3.capital * 0.45) + e3.interes));
    expect(re.etapa).toBe(1);
    expect(re.reserva).toBeLessThan(e3.reserva / 10);
    expect(cr.polizas).toContain(`2026-03-14 ${EVT.RESERVA}`);
    expect(-cr.saldoGl(CTA.ESTIMACION_PREVENTIVA)).toBe(cr.c.reserva);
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

const CUENTAS_E1 = [CTA.CARTERA_E1, CTA.INT_DEV_E1, CTA.DEUDORES_IVA_E1, CTA.CARTERA_EXIGIBLE_E1, CTA.COMISION_ANTICIPADA_E1];
const CUENTAS_E2 = [CTA.CARTERA_E2, CTA.INT_DEV_E2, CTA.DEUDORES_IVA_E2, CTA.CARTERA_EXIGIBLE_E2, CTA.COMISION_ANTICIPADA_E2];
const CUENTAS_E3 = [CTA.CARTERA_E3, CTA.INT_DEV_E3, CTA.DEUDORES_IVA_E3, CTA.COMISION_ANTICIPADA_E3];
const enCero = (cr: ReturnType<typeof credito>, ctas: string[]) => ctas.filter(c => cr.saldoGl(c) !== 0);

describe('(a) Etapa 1 → Etapa 2 (día 30) → Etapa 3 (día 90) con pólizas', () => {
  const pc = normalizarParametrosCartera({});   // periódico, DIAS_MORA 90, Etapa 2 a los 30 días

  it('reclasifica a cuentas de Etapa 2, sigue devengando en balance y después pasa a Etapa 3; cuadra todos los días', () => {
    const cr = credito(pc);
    correr(cr, '2026-01-14', '2026-03-14');
    expect(cr.estado.etapa_riesgo).toBe('ETAPA_1');

    correr(cr, '2026-03-15', '2026-03-15');
    expect(cr.estado.etapa_riesgo).toBe('ETAPA_2');
    expect(cr.polizas).toContain(`2026-03-15 ${EVT.TRASP_E2}`);
    // El 100 % de los saldos de Etapa 1 pasó a Etapa 2.
    expect(enCero(cr, CUENTAS_E1)).toEqual([]);
    expect(cr.saldoGl(CTA.CARTERA_E2) + cr.saldoGl(CTA.CARTERA_EXIGIBLE_E2)).toBeGreaterThan(50_000);
    expect(cr.saldoGl(CTA.INT_DEV_E2)).toBeGreaterThan(0);
    expect(-cr.saldoGl(CTA.COMISION_ANTICIPADA_E2)).toBeGreaterThan(0);

    // En Etapa 2 el devengo NO se suspende: sigue en balance y resultados, en cuentas de Etapa 2.
    const ingresos = -cr.saldoGl(CTA.INGRESO_INTERESES);
    const intE2 = cr.saldoGl(CTA.INT_DEV_E2);
    correr(cr, '2026-03-16', '2026-04-20');
    expect(-cr.saldoGl(CTA.INGRESO_INTERESES)).toBeGreaterThan(ingresos);
    expect(cr.saldoGl(CTA.INT_DEV_E2)).toBeGreaterThan(intE2);
    expect(cr.saldoGl(CTA.CO_INTERESES_E3)).toBe(0);
    expect(enCero(cr, CUENTAS_E1)).toEqual([]);
    // La cuota 3 se volvió exigible ya en Etapa 2: Cartera Vigente Exigible Etapa 2.
    expect(cr.polizas).toContain(`2026-04-14 ${EVT.EXIGIBLE}`);
    expect(cr.saldoGl(CTA.CARTERA_EXIGIBLE_E2)).toBe(r2(cr.c.capExig + cr.c.intExig));

    correr(cr, '2026-04-21', '2026-05-14');
    expect(cr.estado.etapa_riesgo).toBe('ETAPA_3');
    expect(cr.eventos.find(x => x.e.tipo === 'TRASPASO_ETAPA3')?.fecha).toBe('2026-05-14');   // día 90
    // El traspaso a Etapa 3 sale de las cuentas de Etapa 2.
    expect(enCero(cr, [...CUENTAS_E1, ...CUENTAS_E2])).toEqual([]);
    expect(cr.saldoGl(CTA.CARTERA_E3)).toBe(60_000);
    correr(cr, '2026-05-15', '2026-05-20');
    expect(cr.polizas).toContain(`2026-05-20 ${EVT.DEV_E3_ORD}`);
  });

  it('Etapa 2 → Etapa 1 en línea al ponerse al corriente (EVT_CR_REGRESO_E2_E1)', () => {
    const cr = credito(pc);
    correr(cr, '2026-01-14', '2026-03-20');
    expect(cr.estado.etapa_riesgo).toBe('ETAPA_2');
    const r = cr.pagar('2026-03-20', [1, 2]);
    expect(r.conciliacion.cuadra).toBe(true);
    expect(r.transicion.eventos).toContainEqual({ tipo: 'REGRESO_ETAPA1', motivo: 'AL_CORRIENTE' });
    expect(cr.polizas).toContain(`2026-03-20 ${EVT.PAGO_ORD}`);
    expect(cr.polizas).toContain(`2026-03-20 ${EVT.REGRESO_E2_E1}`);
    expect(enCero(cr, CUENTAS_E2)).toEqual([]);
    expect(cr.saldoGl(CTA.CARTERA_E1)).toBe(40_000);
    // El devengo regresa a cuentas de Etapa 1.
    correr(cr, '2026-03-21', '2026-03-25');
    expect(enCero(cr, CUENTAS_E2)).toEqual([]);
    expect(cr.saldoGl(CTA.INT_DEV_E1)).toBeGreaterThan(0);
  });
});

describe('(b) bullet: deterioro directo a Etapa 3 al día 30', () => {
  it('un solo pago al vencimiento: Etapa 3 el día 30, sin pasar por Etapa 2; cuadra todos los días', () => {
    const d = datos();
    d.calendario = [{ numero: 1, fechaPago: '2026-04-13', capital: d.principal, interes: null }];
    const cr = credito(normalizarParametrosCartera({ esquema_amortizacion: 'BULLET_PAGO_UNICO' }), d);
    correr(cr, '2026-01-14', '2026-05-12');
    expect(cr.estado.etapa_riesgo).toBe('ETAPA_1');           // día 29
    correr(cr, '2026-05-13', '2026-05-20');
    expect(cr.estado.etapa_riesgo).toBe('ETAPA_3');
    expect(cr.eventos.find(x => x.e.tipo === 'TRASPASO_ETAPA3')).toMatchObject({
      fecha: '2026-05-13', e: expect.objectContaining({ criterio: 'MORA_PRINCIPAL', dias_mora_principal: 30 }),
    });
    expect(cr.polizas.some(p => p.endsWith(EVT.TRASP_E2))).toBe(false);
    expect(cr.saldoGl(CTA.CARTERA_E3)).toBe(60_000);
    expect(enCero(cr, [...CUENTAS_E1, ...CUENTAS_E2])).toEqual([]);
  });
});

describe('(c) reestructura en Etapa 3: retención hasta 3 pagos sostenidos', () => {
  it('nace reestructurado en Etapa 3 y en observación; sólo el 3er pago puntual lo rehabilita; cuadra todos los días', () => {
    const cr = credito(normalizarParametrosCartera({}));
    correr(cr, '2026-01-14', '2026-05-20');
    expect(cr.estado.etapa_riesgo).toBe('ETAPA_3');
    expect(cr.c.interesOrden).toBeGreaterThan(0);

    const nuevas = ['2026-06-20', '2026-07-20', '2026-08-20', '2026-09-20', '2026-10-20', '2026-11-20']
      .map(f => ({ fechaPago: f, capital: 10_000 }));
    const r = cr.reestructurar('2026-05-20', nuevas);
    expect(r.conciliacion.cuadra).toBe(true);
    expect(cr.estado).toMatchObject({
      etapa_riesgo: 'ETAPA_3', sub_estatus_cartera: 'OBSERVACION_PAGO_SOSTENIDO', contador_pago_sostenido: 0, es_reestructurado: true,
    });
    const [n1, n2, n3] = cr.estado.cuotas.filter(q => q.estatus_cuota !== 'PAGADA').map(q => q.numero);

    let rehab: ReturnType<typeof cr.pagar> | null = null;
    correr(cr, '2026-05-21', '2026-08-25', {
      '2026-06-20': () => {
        const p = cr.pagar('2026-06-20', [n1]);   // incluye lo devengado antes de reestructurar
        expect(p.transicion.estado).toMatchObject({ etapa_riesgo: 'ETAPA_3', contador_pago_sostenido: 1 });
      },
      '2026-07-20': () => {
        const p = cr.pagar('2026-07-20', [n2]);
        expect(p.transicion.estado).toMatchObject({ etapa_riesgo: 'ETAPA_3', contador_pago_sostenido: 2 });
      },
      '2026-08-20': () => { rehab = cr.pagar('2026-08-20', [n3]); },
    });
    expect(rehab!.conciliacion.cuadra).toBe(true);
    expect(rehab!.transicion.eventos.map(e => e.tipo)).toEqual(['PAGO_SOSTENIDO_CONTADO', 'CAMBIO_ETAPA', 'REHABILITACION']);
    expect(cr.polizas).toContain(`2026-08-20 ${EVT.REHAB_E1}`);
    expect(cr.estado).toMatchObject({ etapa_riesgo: 'ETAPA_1', sub_estatus_cartera: 'NORMAL' });
    expect(enCero(cr, [...CUENTAS_E3, CTA.CO_INTERESES_E3, CTA.CO_IVA_E3, CTA.CO_CONTRACUENTA_E3])).toEqual([]);
    expect(cr.saldoGl(CTA.CARTERA_E1)).toBe(30_000);
  });

  it('reestructura en Etapa 2 con cuotas exigibles: lo exigible regresa a por vencer y sigue en Etapa 2', () => {
    const cr = credito(normalizarParametrosCartera({}));
    correr(cr, '2026-01-14', '2026-03-20');
    expect(cr.saldoGl(CTA.CARTERA_EXIGIBLE_E2)).toBeGreaterThan(0);
    const r = cr.reestructurar('2026-03-20', ['2026-04-20', '2026-05-20', '2026-06-20'].map(f => ({ fechaPago: f, capital: 20_000 })));
    expect(r.conciliacion.cuadra).toBe(true);
    expect(cr.saldoGl(CTA.CARTERA_EXIGIBLE_E2)).toBe(0);
    expect(cr.saldoGl(CTA.CARTERA_E2)).toBe(60_000);
    expect(cr.estado).toMatchObject({ etapa_riesgo: 'ETAPA_2', sub_estatus_cartera: 'OBSERVACION_PAGO_SOSTENIDO' });
    // Al corriente con el nuevo calendario no basta: sigue en Etapa 2 hasta el pago sostenido.
    const [n1] = cr.estado.cuotas.filter(q => q.estatus_cuota !== 'PAGADA').map(q => q.numero);
    correr(cr, '2026-03-21', '2026-04-20', { '2026-04-20': () => { cr.pagar('2026-04-20', [n1]); } });
    expect(cr.estado).toMatchObject({ etapa_riesgo: 'ETAPA_2', contador_pago_sostenido: 1 });
    expect(cr.polizas.some(p => p.endsWith(EVT.REGRESO_E2_E1))).toBe(false);
  });
});

describe('repartirCobroInteres', () => {
  it('primero balance, luego cuentas de orden; informa el excedente', () => {
    expect(repartirCobroInteres({ balance: 100, cuentasOrden: 50 }, 120)).toEqual({ deBalance: 100, deCuentasOrden: 20, excedente: 0 });
    expect(repartirCobroInteres({ balance: 100, cuentasOrden: 50 }, 160)).toEqual({ deBalance: 100, deCuentasOrden: 50, excedente: 10 });
    expect(repartirCobroInteres({ balance: 0, cuentasOrden: 50 }, 30)).toEqual({ deBalance: 0, deCuentasOrden: 30, excedente: 0 });
  });
});

// ═══ De la solicitud real a la operación ════════════════════════════════════
// Mismo camino que la pantalla: GET /originacion/propuesta → POST /originar →
// EOD diario → "Pagar exigible" / "Reestructurar" de Operaciones de crédito.

/** Solicitud con la forma de J_CUENTAS_CORP_CLIENTES.data, guardada como texto JSON doble (como en producción). */
function cuentaReal() {
  const filas = datos().calendario.map(f => ({
    no_pago: f.numero, fecha_pago: f.fechaPago.split('-').reverse().join('/'),
    pago_capital: f.capital, pago_interes: f.interes, iva_interes: r2(Number(f.interes) * 0.16),
  }));
  const data = {
    solicitud: {
      header: { no_sol: 'BAN-PRUEBA-000001', tipo_persona: 'Moral', razon_social: 'Prueba SA', producto_id: 'p1' },
      terminos_condiciones: {
        parametros_simulacion: { tasa_interes: '24.0000', periodicidad: 'Mensual' },
        _raw: { tasa: '24.0000', frecuencia: 'Mensual', fechaInicio: '13/02/2026', tipoCalculo: '360', moneda: 'MXN' },
      },
      simulacion: { tipo_tabla: '360', resultado_simulacion: filas },
      comisiones: [{ tipoComision: 'Comisión por Apertura', montoCalculado: 1_200 }],
    },
  };
  return { data: JSON.stringify(JSON.stringify(data)), cuenta: { id: 'A', producto_id: 'p1', monto_aut: '$60,000.00', fecha_disper: null } };
}

/** Lo que GET /creditos marca como exigible a la fecha valor (cuotas vencidas sin pagar). */
const exigibleUi = (cr: ReturnType<typeof credito>, fecha: string) =>
  cr.estado.cuotas.filter(q => q.estatus_cuota !== 'PAGADA' && q.fecha_vencimiento <= fecha).map(q => q.numero);

describe('solicitud real → originación → EOD → operaciones', () => {
  const pc = normalizarParametrosCartera({});
  const { data, cuenta } = cuentaReal();
  const r = propuestaOriginacion(data, cuenta);
  const p = r.propuesta!;
  const datosOriginacion = (): DatosCredito => ({
    fechaDesembolso: p.fecha_desembolso, principal: p.principal, comisionApertura: p.comision_apertura, costosDirectos: 0,
    tasaNominalAnual: p.tasa_nominal_anual, convencion: p.convencion, calendario: p.calendario,
  });

  it('la propuesta sale completa de la solicitud', () => {
    expect(r.errores).toEqual([]);
    expect(p).toMatchObject({
      principal: 60_000, tasa_nominal_anual: 0.24, convencion: 'ACT/360', tipo_cartera: 'COMERCIAL',
      comision_apertura: 1_200, fecha_desembolso: '2026-01-13',   // un periodo antes del primer pago
    });
    expect(p.calendario).toHaveLength(6);
  });

  it('pagando lo exigible en cada vencimiento se liquida en Etapa 1 y cuadra todos los días', () => {
    const cr = credito(pc, datosOriginacion());
    expect(cr.polizas).toContain(`2026-01-13 ${EVT.ORIG}`);
    const pagos: Record<string, () => void> = {};
    for (const f of p.calendario) {
      pagos[f.fechaPago] = () => {
        const exig = exigibleUi(cr, f.fechaPago);
        expect(exig).toEqual([f.numero]);
        expect(cr.pagar(f.fechaPago, exig).conciliacion.cuadra).toBe(true);
      };
    }
    correr(cr, '2026-01-14', '2026-07-13', pagos);
    expect(cr.estado.cuotas.every(q => q.estatus_cuota === 'PAGADA')).toBe(true);
    expect(cr.estado.etapa_riesgo).toBe('ETAPA_1');
    expect(cr.c.saldoCapital).toBe(0);
    expect(enCero(cr, [CTA.CARTERA_E1, CTA.CARTERA_EXIGIBLE_E1, ...CUENTAS_E2, ...CUENTAS_E3])).toEqual([]);
    expect(cr.eventos.some(x => x.e.tipo === 'TRASPASO_ETAPA2' || x.e.tipo === 'TRASPASO_ETAPA3')).toBe(false);
  });

  it('sin pagos cae a Etapa 2; reestructura con el calendario de la pantalla y regresa a Etapa 1 por pago sostenido', () => {
    const cr = credito(pc, datosOriginacion());
    correr(cr, '2026-01-14', '2026-03-20');
    expect(cr.estado.etapa_riesgo).toBe('ETAPA_2');

    const nuevo = calendarioCapitalIgual(cr.c.saldoCapital, 4, sumarMeses('2026-03-20', 1));
    expect(r2(nuevo.reduce((s, f) => s + f.capital, 0))).toBe(cr.c.saldoCapital);
    expect(cr.reestructurar('2026-03-20', nuevo.map(f => ({ fechaPago: f.fecha_vencimiento, capital: f.capital }))).conciliacion.cuadra).toBe(true);
    expect(cr.estado).toMatchObject({ etapa_riesgo: 'ETAPA_2', es_reestructurado: true });

    const pagos: Record<string, () => void> = {};
    for (const f of nuevo) pagos[f.fecha_vencimiento] = () => { cr.pagar(f.fecha_vencimiento, exigibleUi(cr, f.fecha_vencimiento)); };
    correr(cr, '2026-03-21', nuevo[3].fecha_vencimiento, pagos);

    expect(cr.eventos).toContainEqual(expect.objectContaining({ e: { tipo: 'REGRESO_ETAPA1', motivo: 'PAGO_SOSTENIDO' } }));
    expect(cr.polizas.some(x => x.endsWith(EVT.REGRESO_E2_E1))).toBe(true);
    expect(cr.estado.etapa_riesgo).toBe('ETAPA_1');
    expect(cr.c.saldoCapital).toBe(0);
    expect(enCero(cr, [CTA.CARTERA_E1, CTA.CARTERA_EXIGIBLE_E1, ...CUENTAS_E2, ...CUENTAS_E3])).toEqual([]);
  });
});

/**
 * Guion integral de pruebas QA / UAT para BANOBRAS (Prompts 1 a 6), con sus
 * cifras. Corre en memoria el mismo motor que la Edge Function.
 */
describe('Guion UAT BANOBRAS', () => {
  const periodico = normalizarParametrosCartera({});   // CRED_COM_PER: gracia 0, E2 30, E3 90, 3 pagos sostenidos
  /** Crédito comercial a 12 % (1 % mensual), 30/360, comisión 2 %, cuotas fijas el día 13. */
  const comercial = (meses: number): DatosCredito => {
    const cuota = r2(100_000 * 0.01 / (1 - 1.01 ** -meses));
    const calendario: FilaCalendario[] = [];
    let saldo = 100_000;
    for (let i = 1; i <= meses; i++) {
      const interes = r2(saldo * 0.01);
      const capital = i === meses ? saldo : r2(cuota - interes);
      calendario.push({ numero: i, fechaPago: sumarMeses('2026-01-13', i), capital });
      saldo = r2(saldo - capital);
    }
    return { fechaDesembolso: '2026-01-13', principal: 100_000, comisionApertura: 2_000, costosDirectos: 0, tasaNominalAnual: 0.12, convencion: '30/360', calendario };
  };

  it('Caso 1: originación, devengo con corte de mes y cobro de la cuota 1', () => {
    const d = comercial(3);
    expect(d.calendario.map(f => f.capital)).toEqual([33_002.21, 33_332.23, 33_665.56]);
    const plan = construirPlanEfectivo(d);

    // 1.1 Originación: costo amortizado 98,000, TIE mensual ≈ 2.0306 %, neto al cliente 97,680.
    expect(plan.montoNetoDesembolsado).toBe(98_000);
    expect(plan.periodos[0].tiePeriodo).toBeCloseTo(0.020306, 6);
    const cr = credito(periodico, d);
    expect(cr.saldoGl(CTA.CARTERA_E1)).toBe(100_000);
    expect(cr.saldoGl(CTA.COMISION_ANTICIPADA_E1)).toBe(-2_000);
    expect(cr.saldoGl(CTA.IVA_TRASLADADO_COBRADO)).toBe(-320);
    expect(cr.saldoGl(CTA.BANCOS)).toBe(-97_680);
    // Originación + reserva inicial de Etapa 1 (2 % × 45 % × 100,000 = 900, valores de ejemplo).
    expect(cr.polizas).toEqual([`2026-01-13 ${EVT.ORIG}`, `2026-01-13 ${EVT.RESERVA}`]);
    expect(cr.saldoGl(CTA.ESTIMACION_PREVENTIVA)).toBe(-900);

    // 1.2 Devengo diario hasta el 31 de enero: el fin de mes no reinicia el periodo 13 → 13.
    correr(cr, '2026-01-14', '2026-01-31');
    expect(cr.polizas.filter(p => p.endsWith(EVT.DEV_EOD))).toHaveLength(18);
    expect(cr.c.interesDev).toBe(r2(1_000 * 18 / 31));
    expect(cr.estado.cuotas[0].estatus_cuota).toBe('PENDIENTE');
    // Periodo 1: interés 1,000, IVA 160, amortización 989.99 = efectivo 1,989.99 (98,000 × TIE).
    expect(plan.periodos[0]).toMatchObject({ interesNominal: 1_000, amortizacionComision: 989.99, interesEfectivo: 1_989.99 });

    // 1.3 Cierres al 13 de febrero y cobro de la cuota 1: 34,002.21 + 160 de IVA.
    correr(cr, '2026-02-01', '2026-02-13');
    expect(cr.c.interesDev).toBe(1_000);
    expect(cr.c.bolsa.devengadoNoCobrado).toBe(160);
    expect(cr.estado.cuotas[0]).toMatchObject({ capital: 33_002.21, interes: 1_000, iva: 160 });
    const bancos = cr.saldoGl(CTA.BANCOS);
    const r = cr.pagar('2026-02-13', [1]);
    expect(r.conciliacion.cuadra).toBe(true);
    expect(cr.polizas).toContain(`2026-02-13 ${EVT.PAGO_ORD}`);
    expect(cr.polizas[cr.polizas.length - 1]).toBe(`2026-02-13 ${EVT.RESERVA}`);   // el pago libera reserva
    expect(r2(cr.saldoGl(CTA.BANCOS) - bancos)).toBe(34_162.21);
    expect(cr.saldoGl(CTA.INT_DEV_E1)).toBe(0);                     // bolsa de intereses en cero
    expect(cr.saldoGl(CTA.CARTERA_E1)).toBe(66_997.79);             // abono de 33,002.21 a capital
    expect(cr.saldoGl(CTA.IVA_POR_TRASLADAR)).toBe(0);              // 160 de IVA reclasificado...
    expect(cr.saldoGl(CTA.IVA_TRASLADADO_COBRADO)).toBe(-480);      // ...a cobrado (320 de la comisión + 160)
  });

  it('Caso 2: exigible → Etapa 2 (día 30) → Etapa 3 (día 90) → pago sostenido y rehabilitación', () => {
    // Mismo producto y condiciones, a 12 meses: con 3 meses no quedan cuotas futuras para el pago sostenido.
    const cr = credito(periodico, comercial(12));
    correr(cr, '2026-01-14', '2026-02-13', { '2026-02-13': () => { cr.pagar('2026-02-13', [1]); } });

    // 2.1 La cuota 2 vence el 13 de marzo y el 14 es exigible; sigue devengando en resultados.
    correr(cr, '2026-02-14', '2026-03-14');
    expect(cr.estado.cuotas[1]).toMatchObject({ estatus_cuota: 'EXIGIBLE', dias_atraso_cuota: 1 });
    expect(cr.polizas).toContain(`2026-03-14 ${EVT.EXIGIBLE}`);
    expect(cr.polizas).toContain(`2026-03-14 ${EVT.DEV_EOD}`);
    expect(cr.estado.etapa_riesgo).toBe('ETAPA_1');

    // 2.2 Día 30 de mora: 12 de abril.
    correr(cr, '2026-03-15', '2026-04-11');
    expect(cr.estado.etapa_riesgo).toBe('ETAPA_1');
    correr(cr, '2026-04-12', '2026-04-12');
    expect(cr.estado.etapa_riesgo).toBe('ETAPA_2');
    expect(cr.polizas).toContain(`2026-04-12 ${EVT.TRASP_E2}`);
    const ingresosE2 = -cr.saldoGl(CTA.INGRESO_INTERESES);
    correr(cr, '2026-04-13', '2026-04-13');
    expect(cr.polizas).toContain(`2026-04-13 ${EVT.DEV_EOD}`);   // el devengo sigue activo en Etapa 2
    expect(-cr.saldoGl(CTA.INGRESO_INTERESES)).toBeGreaterThan(ingresosE2);

    // 2.3 Día 90 de mora: 11 de junio.
    correr(cr, '2026-04-14', '2026-06-10');
    expect(cr.estado.etapa_riesgo).toBe('ETAPA_2');
    correr(cr, '2026-06-11', '2026-06-11');
    expect(cr.estado).toMatchObject({ etapa_riesgo: 'ETAPA_3', sub_estatus_cartera: 'VENCIDA', contador_pago_sostenido: 0 });
    expect(cr.polizas).toContain(`2026-06-11 ${EVT.TRASP_E3}`);
    for (const cta of [CTA.CARTERA_E2, CTA.CARTERA_EXIGIBLE_E2, CTA.INT_DEV_E2, CTA.DEUDORES_IVA_E2, CTA.COMISION_ANTICIPADA_E2]) expect(cr.saldoGl(cta), cta).toBe(0);
    expect(cr.saldoGl(CTA.CARTERA_E3)).toBe(cr.c.saldoCapital);       // 100 % del capital insoluto
    expect(cr.saldoGl(CTA.INT_DEV_E3)).toBeGreaterThan(0);            // intereses devengados
    expect(cr.saldoGl(CTA.COMISION_ANTICIPADA_E3)).toBeLessThan(0);   // comisión diferida pendiente
    // Día 91: sin efecto en resultados; el devengo va sólo a cuentas de orden.
    const ingresos = -cr.saldoGl(CTA.INGRESO_INTERESES);
    correr(cr, '2026-06-12', '2026-06-12');
    expect(cr.polizas).toContain(`2026-06-12 ${EVT.DEV_E3_ORD}`);
    expect(cr.polizas).not.toContain(`2026-06-12 ${EVT.DEV_EOD}`);
    expect(-cr.saldoGl(CTA.INGRESO_INTERESES)).toBe(ingresos);
    expect(cr.saldoGl(CTA.CO_INTERESES_E3)).toBeGreaterThan(0);

    // 2.4 A: se pone al corriente (cuotas 2, 3 y 4 vencidas): sigue en Etapa 3, en observación 0 / 3.
    let r = cr.pagar('2026-06-12', [2, 3, 4]);
    expect(r.conciliacion.cuadra).toBe(true);
    expect(cr.estado).toMatchObject({ etapa_riesgo: 'ETAPA_3', sub_estatus_cartera: 'OBSERVACION_PAGO_SOSTENIDO', contador_pago_sostenido: 0 });
    // B: dos cuotas puntuales → 1 / 3 y 2 / 3.
    correr(cr, '2026-06-13', '2026-07-13', {
      '2026-06-13': () => { cr.pagar('2026-06-13', [5]); expect(cr.estado.contador_pago_sostenido).toBe(1); },
      '2026-07-13': () => { cr.pagar('2026-07-13', [6]); expect(cr.estado.contador_pago_sostenido).toBe(2); },
    });
    expect(cr.estado.etapa_riesgo).toBe('ETAPA_3');
    // C: el 3er pago es del 90 %: el contador vuelve a 0 y el crédito a VENCIDA.
    correr(cr, '2026-07-14', '2026-08-13');
    r = cr.pagar('2026-08-13', [7], 0.9);
    expect(r.conciliacion.cuadra).toBe(true);
    expect(r.transicion.eventos).toContainEqual(expect.objectContaining({ tipo: 'PAGO_SOSTENIDO_REINICIADO', motivo: 'PAGO_PARCIAL' }));
    expect(cr.estado).toMatchObject({ etapa_riesgo: 'ETAPA_3', sub_estatus_cartera: 'VENCIDA', contador_pago_sostenido: 0 });
    // D: regulariza el 10 % y paga 3 cuotas completas en fechas distintas → Etapa 1 con EVT_CR_REHAB_E1.
    let rehab: ReturnType<typeof cr.pagar> | null = null;
    correr(cr, '2026-08-14', '2026-11-14', {
      '2026-08-20': () => { cr.pagar('2026-08-20', [7], 0.1); expect(cr.estado.sub_estatus_cartera).toBe('OBSERVACION_PAGO_SOSTENIDO'); },
      '2026-09-13': () => { cr.pagar('2026-09-13', [8]); },
      '2026-10-13': () => { cr.pagar('2026-10-13', [9]); expect(cr.estado.etapa_riesgo).toBe('ETAPA_3'); },
      '2026-11-13': () => { rehab = cr.pagar('2026-11-13', [10]); },
    });
    expect(rehab!.conciliacion.cuadra).toBe(true);
    expect(rehab!.transicion.eventos.map(e => e.tipo)).toEqual(['PAGO_SOSTENIDO_CONTADO', 'CAMBIO_ETAPA', 'REHABILITACION']);
    expect(cr.polizas).toContain(`2026-11-13 ${EVT.REHAB_E1}`);
    expect(cr.estado).toMatchObject({ etapa_riesgo: 'ETAPA_1', sub_estatus_cartera: 'NORMAL' });
    // La amortización de la comisión, congelada en Etapa 3, se reactiva con el devengo del día siguiente.
    const amort = cr.c.amortAcum;
    expect(cr.polizas).toContain(`2026-11-14 ${EVT.DEV_EOD}`);
    expect(cr.c.amortAcum).toBeGreaterThanOrEqual(amort);
    correr(cr, '2026-11-15', '2026-11-20');
    expect(cr.c.amortAcum).toBeGreaterThan(amort);
  });

  it('Caso 3: bullet a Etapa 3 al día 30 y reestructura que conserva la Etapa 3', () => {
    const d: DatosCredito = {
      fechaDesembolso: '2026-01-13', principal: 500_000, comisionApertura: 0, costosDirectos: 0, tasaNominalAnual: 0.12, convencion: 'ACT/360',
      calendario: [{ numero: 1, fechaPago: '2026-02-13', capital: 500_000 }],
    };
    const cr = credito(normalizarParametrosCartera({ esquema_amortizacion: 'BULLET_PAGO_UNICO' }), d);
    // 3.1 Vence el 13 de febrero; el día 30 de mora es el 15 de marzo.
    correr(cr, '2026-01-14', '2026-03-14');
    expect(cr.estado.etapa_riesgo).toBe('ETAPA_1');
    correr(cr, '2026-03-15', '2026-03-15');
    expect(cr.estado.etapa_riesgo).toBe('ETAPA_3');
    expect(cr.polizas).toContain(`2026-03-15 ${EVT.TRASP_E3}`);
    expect(cr.polizas.some(p => p.endsWith(EVT.TRASP_E2))).toBe(false);   // no pasa por Etapa 2
    expect(cr.saldoGl(CTA.CARTERA_E3)).toBe(500_000);

    // 3.2 Reestructura a 6 pagos mensuales: nace reestructurado, sigue en Etapa 3 y en observación 0 / 3.
    const r = cr.reestructurar('2026-03-15', calendarioCapitalIgual(500_000, 6, '2026-04-15').map(f => ({ fechaPago: f.fecha_vencimiento, capital: f.capital })));
    expect(r.conciliacion.cuadra).toBe(true);
    expect(cr.estado).toMatchObject({
      es_reestructurado: true, etapa_riesgo: 'ETAPA_3', sub_estatus_cartera: 'OBSERVACION_PAGO_SOSTENIDO', contador_pago_sostenido: 0,
    });
    expect(cr.polizas.some(p => p.endsWith(EVT.REHAB_E1))).toBe(false);
    // Un pago puntual no lo reclasifica: sigue en Etapa 3 con 1 / 3.
    const [n1] = cr.estado.cuotas.filter(q => q.estatus_cuota !== 'PAGADA').map(q => q.numero);
    correr(cr, '2026-03-16', '2026-04-15', { '2026-04-15': () => { cr.pagar('2026-04-15', [n1]); } });
    expect(cr.estado).toMatchObject({ etapa_riesgo: 'ETAPA_3', contador_pago_sostenido: 1 });
  });
});

describe('Escenarios de precarga (POST /seed/demo-gobierno)', () => {
  const preparar = (c: CreditoSeed) => {
    const prod = productoSeed(c.producto);
    const pd = normalizarParametrosDevengo(prod.carteraNormativa);
    const pc = normalizarParametrosCartera(prod.carteraNormativa);
    const d: DatosCredito = {
      fechaDesembolso: c.fechaDesembolso, principal: c.principal, comisionApertura: c.comisionApertura, costosDirectos: 0,
      tasaNominalAnual: c.tasaNominalAnual, convencion: pd.convencion_dias, calendario: c.calendario,
    };
    return { pd, pc, d };
  };
  /** Lo mismo que hace el endpoint: cierres en las fechas clave y los pagos después del cierre de su día. */
  const precargar = (c: CreditoSeed, hasta: string) => {
    const { pc, d } = preparar(c);
    const cr = credito(pc, d);
    for (const f of fechasPuestaAlDia(c, hasta, umbralesDe(pc))) {
      expect(cr.eod(f).cuadra, `${c.clave} ${f}`).toBe(true);
      for (const p of (c.pagos ?? []).filter(x => x.fecha === f)) expect(cr.pagar(f, p.cuotas).conciliacion.cuadra).toBe(true);
    }
    return cr;
  };
  const de = (esc: string, clave: string) => escenario(esc)!.creditos.find(c => c.clave === clave)!;

  for (const esc of ESCENARIOS) {
    const ayer = sumarDias(esc.fecha, -1);
    it(`${esc.id}: cada crédito queda en el estado esperado y la puesta al día = cerrar día por día`, () => {
      for (const c of esc.creditos) {
        const porPasos = precargar(c, ayer);
        expect(porPasos.estado, c.clave).toMatchObject({
          etapa_riesgo: `ETAPA_${c.esperado.etapa}`, dias_mora_maximo: c.esperado.mora,
          ...(c.esperado.subEstatus ? { sub_estatus_cartera: c.esperado.subEstatus } : {}),
          ...(c.esperado.contador != null ? { contador_pago_sostenido: c.esperado.contador } : {}),
        });
        if (c.fechaDesembolso >= ayer) continue;
        const { pc, d } = preparar(c);
        const diario = credito(pc, d);
        correr(diario, sumarDias(c.fechaDesembolso, 1), ayer, Object.fromEntries((c.pagos ?? []).map(p => [p.fecha, () => { diario.pagar(p.fecha, p.cuotas); }])));
        expect(porPasos.c, c.clave).toEqual(diario.c);
        expect(porPasos.estado).toEqual(diario.estado);
        for (const cta of Object.values(CTA)) expect(porPasos.saldoGl(cta), `${c.clave} ${cta}`).toBe(diario.saldoGl(cta));
      }
    }, 60_000);   // compara contra más de un año de cierres diarios
  }

  it('productos: gobierno con IVA sobre interés nominal y Actual/360; Producto A del guion en 30/360', () => {
    for (const clave of ['GOB_INFRA_LP', 'GOB_CP_BULLET']) {
      expect(normalizarParametrosDevengo(productoSeed(clave).carteraNormativa)).toMatchObject({ tipo_cartera: 'COMERCIAL_GOBIERNO', tipo_base_iva: 'INTERES_NOMINAL', convencion_dias: 'ACT/360' });
    }
    expect(normalizarParametrosDevengo(productoSeed('CRED_COM_PER').carteraNormativa).convencion_dias).toBe('30/360');
    expect(normalizarParametrosCartera(productoSeed('GOB_CP_BULLET').carteraNormativa)).toMatchObject({ esquema_amortizacion: 'BULLET_PAGO_UNICO', umbral_dias_etapa2: 15, umbral_dias_etapa3_principal: 30 });
    expect(normalizarParametrosCartera(productoSeed('CRED_INFRA_BULLET').carteraNormativa)).toMatchObject({ umbral_dias_etapa3_principal: 30, umbral_dias_etapa3_intereses: 30 });
  });

  it('demo: un cierre (31-ene) → #1 corta mes, #2 día 90 y #3 día 30 a Etapa 3; un pago → #4 rehabilitado', () => {
    const fecha = escenario('demo')!.fecha;
    const ayer = sumarDias(fecha, -1);
    const c1 = precargar(de('demo', 'INFRA-2026-001'), ayer);
    const antes = c1.c.interesDev;
    correr(c1, fecha, fecha);
    expect(c1.c.interesDev).toBeGreaterThan(antes);
    expect(c1.polizas).toContain(`${fecha} ${EVT.DEV_EOD}`);
    expect(Math.abs(c1.c.interesDev - 10_000_000 * 0.115 * 18 / 360)).toBeLessThan(0.1);   // 14 al 31 de enero
    expect(Math.abs(c1.c.bolsa.devengadoNoCobrado - c1.c.interesDev * 0.16)).toBeLessThan(0.1);

    for (const [clave, mora] of [['INFRA-2025-002', 90], ['MUN-BULLET-003', 30]] as const) {
      const cr = precargar(de('demo', clave), ayer);
      correr(cr, fecha, fecha);
      expect(cr.estado, clave).toMatchObject({ etapa_riesgo: 'ETAPA_3', dias_mora_maximo: mora, sub_estatus_cartera: 'VENCIDA' });
      expect(cr.polizas).toContain(`${fecha} ${EVT.TRASP_E3}`);
    }

    const c4 = precargar(de('demo', 'APP-2025-004'), ayer);
    correr(c4, fecha, fecha);
    expect(c4.estado.contador_pago_sostenido).toBe(2);
    expect(c4.polizas).toContain(`${fecha} ${EVT.DEV_E3_ORD}`);   // en Etapa 3 el devengo va a cuentas de orden
    const r = c4.pagar(fecha, [13]);
    expect(r.conciliacion.cuadra).toBe(true);
    expect(c4.estado).toMatchObject({ etapa_riesgo: 'ETAPA_1', sub_estatus_cartera: 'NORMAL' });
    expect(c4.polizas).toContain(`${fecha} ${EVT.REHAB_E1}`);
  });

  it('gobierno: INFRA-2026-002 rehabilita con 3 pagos sostenidos tras caer a Etapa 3', () => {
    const esc = escenario('gobierno')!;
    const cr = precargar(de('gobierno', 'INFRA-2026-002'), sumarDias(esc.fecha, -1));
    correr(cr, esc.fecha, '2026-04-15', {
      '2026-01-20': () => { expect(cr.pagar('2026-01-20', [1, 2, 3, 4]).transicion.estado.sub_estatus_cartera).toBe('OBSERVACION_PAGO_SOSTENIDO'); },
      '2026-02-15': () => { cr.pagar('2026-02-15', [5]); },
      '2026-03-15': () => { cr.pagar('2026-03-15', [6]); },
      '2026-04-15': () => { cr.pagar('2026-04-15', [7]); },
    });
    expect(cr.estado.etapa_riesgo).toBe('ETAPA_1');
    expect(cr.polizas.filter(p => p.endsWith(EVT.REHAB_E1))).toHaveLength(1);
  });

  it('uat: los créditos del guion coinciden con los datos de entrada (cuota 1 del caso 1 = 33,002.21)', () => {
    expect(de('uat', 'UAT-C1-COMPER').calendario.map(f => f.capital)).toEqual([33_002.21, 33_332.23, 33_665.56]);
    expect(de('uat', 'UAT-C2-COMPER12').calendario).toHaveLength(12);
  });
});
