/**
 * carteraSeed — historial de Cartera Banca de Desarrollo y de la cuenta EJE del
 * cliente para los créditos de la precarga (POST /devengo-normativo/seed/demo-gobierno).
 *
 * Fuente: las cuotas del devengo (J_CREDITO_AMORTIZACIONES) ya puestas al día a la
 * fecha del sistema. Con ellas se arma, en el formato que leen las pestañas:
 *   - Amortizaciones      → data.solicitud.simulacion.resultado_simulacion
 *   - Avisos de Vencim.   → J_FACTURAS + J_FACTURAS_DETALLE (CAPITAL, INTERES, IVA_INT)
 *   - Aplicación de Pagos → J_PAGOS por línea del aviso (cuotas pagadas)
 *   - Movimientos         → data.movimientos de la cuenta del crédito y de la cuenta EJE
 *   - Estado de Cuenta    → cortes mensuales que genera la pantalla al terminar
 *
 * Estatus a la fecha del sistema F (la que se va a cerrar):
 * (la fecha valor de los créditos es el día anterior, V = F − 1):
 *   cuota pagada                                → aviso Pagada, líneas pagadas, pago aplicado
 *   vencida sin pagar (vencimiento < V)         → aviso Vencida
 *   vence justo en V (se emite ese día)         → aviso Exigible (amortización Facturada)
 *   futura                                      → sin aviso (amortización Pendiente)
 *
 * Cálculo puro: lo usan la Edge Function y las pruebas.
 */

export interface CuotaDevengo {
  numero: number;
  fecha_vencimiento: string;
  capital: number;
  interes: number;
  iva: number;
  monto_pagado: number;
  estatus_cuota: string;
  fecha_liquidacion: string | null;
}

export interface CreditoCartera {
  clave: string;
  principal: number;
  comision: number;
  ivaComision: number;
  fechaDesembolso: string;
  cuotas: CuotaDevengo[];
}

export interface LineaAviso { cve: 'CAPITAL' | 'INTERES' | 'IVA_INT'; desc: string; monto: number; orden: number }

export interface AvisoCartera {
  numero: number;
  documento: string;
  fechaEmision: string;
  fechaCompromiso: string;
  estatus: 'Pagada' | 'Vencida' | 'Exigible';
  total: number;
  lineas: LineaAviso[];
  /** Sólo si está pagado: fecha y referencia del pago aplicado. */
  pago: { fecha: string; referencia: string } | null;
}

export interface MovimientoCuenta {
  id: string;
  fechaHora: string;
  fechaOperacion: string;
  fechaRegistro: string;
  tipo: 'Cargo' | 'Abono';
  concepto: string;
  referencia: string;
  monto: number;
  usuario: string;
  estatus: 'Aplicado';
  saldoInicial: number;
  saldoFinal: number;
  origenCreacion: 'Precarga';
}

/** Días antes del vencimiento en que se emite el aviso. */
/** Prelación de las líneas del aviso (la misma que se carga en el Taller). */
export const PRELACION_AVISO: { cve: LineaAviso['cve']; desc: string }[] = [
  { cve: 'INTERES', desc: 'Interés' },
  { cve: 'IVA_INT', desc: 'IVA Interés' },
  { cve: 'CAPITAL', desc: 'Capital' },
];

const r2 = (x: number) => Math.round((x + Number.EPSILON) * 100) / 100;
const pad = (n: number) => String(n).padStart(2, '0');

export function sumarDias(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

const maxIso = (a: string, b: string) => (a > b ? a : b);

/** Plan de Cartera de un crédito a la fecha del sistema `fecha`. */
export function planCartera(c: CreditoCartera, fecha: string) {
  const fechaValor = sumarDias(fecha, -1);
  const cuotas = [...c.cuotas].sort((a, b) => a.numero - b.numero);
  let saldo = c.principal;
  const simulacion = cuotas.map(q => {
    saldo = r2(saldo - q.capital);
    return {
      no_pago: q.numero,
      fecha_pago: q.fecha_vencimiento,
      saldo_insoluto: Math.max(0, saldo),
      pago_capital: r2(q.capital),
      pago_interes: r2(q.interes),
      iva_interes: r2(q.iva),
      pago_seguro: 0,
      iva_seguro: 0,
      pago_periodo: r2(q.capital + q.interes),
      pago_total: r2(q.capital + q.interes + q.iva),
    };
  });

  const avisos: AvisoCartera[] = [];
  for (const q of cuotas) {
    const pagada = q.estatus_cuota === 'PAGADA';
    const emision = maxIso(q.fecha_vencimiento, c.fechaDesembolso); // se emite al vencer
    if (!pagada && q.fecha_vencimiento > fechaValor) continue;     // aviso aún no emitido
    const montos: Record<LineaAviso['cve'], number> = { CAPITAL: r2(q.capital), INTERES: r2(q.interes), IVA_INT: r2(q.iva) };
    const lineas = PRELACION_AVISO
      .map((p, i) => ({ cve: p.cve, desc: p.desc, monto: montos[p.cve], orden: i + 1 }))
      .filter(l => l.monto > 0);
    avisos.push({
      numero: q.numero,
      documento: `AV-${c.clave}-${pad(q.numero)}`,
      fechaEmision: emision,
      fechaCompromiso: q.fecha_vencimiento,
      estatus: pagada ? 'Pagada' : q.fecha_vencimiento < fechaValor ? 'Vencida' : 'Exigible',
      total: r2(lineas.reduce((s, l) => s + l.monto, 0)),
      lineas,
      pago: pagada ? { fecha: q.fecha_liquidacion || q.fecha_vencimiento, referencia: `PAG-${c.clave}-${pad(q.numero)}` } : null,
    });
  }

  // Movimientos de la cuenta del crédito: disposición y cada pago (el saldo es el capital insoluto).
  const eventos: { fecha: string; tipo: 'Cargo' | 'Abono'; concepto: string; referencia: string; monto: number; capital: number }[] = [
    { fecha: c.fechaDesembolso, tipo: 'Cargo' as const, concepto: 'Disposición del crédito', referencia: `DISP-${c.clave}`, monto: c.principal, capital: -c.principal },
    ...avisos.filter(a => a.pago).map(a => ({
      fecha: a.pago!.fecha, tipo: 'Abono' as const, concepto: `Pago de Crédito — cuota ${a.numero}`,
      referencia: a.pago!.referencia, monto: a.total, capital: a.lineas.find(l => l.cve === 'CAPITAL')?.monto ?? 0,
    })),
  ].sort((a, b) => a.fecha.localeCompare(b.fecha));
  let saldoCuenta = 0;
  const movimientos = eventos.map((e, i) => {
    const ini = saldoCuenta;
    saldoCuenta = r2(saldoCuenta - e.capital);
    return movimiento(`${c.clave}-${i + 1}`, e.fecha, i, e.tipo, e.concepto, e.referencia, e.monto, ini, saldoCuenta);
  });

  return {
    simulacion,
    avisos,
    movimientos,
    saldoCapital: saldoCuenta,
    fechaFin: cuotas.length ? cuotas[cuotas.length - 1].fecha_vencimiento : c.fechaDesembolso,
    resumen: {
      avisos: avisos.length,
      pagados: avisos.filter(a => a.estatus === 'Pagada').length,
      vencidos: avisos.filter(a => a.estatus === 'Vencida').length,
      exigibles: avisos.filter(a => a.estatus === 'Exigible').length,
    },
  };
}

function movimiento(id: string, fecha: string, orden: number, tipo: 'Cargo' | 'Abono', concepto: string, referencia: string,
  monto: number, saldoInicial: number, saldoFinal: number): MovimientoCuenta {
  // Hora fija del día + orden: varios movimientos del mismo día conservan su secuencia.
  const fechaHora = `${fecha}T12:${pad(Math.floor(orden / 60) % 60)}:${pad(orden % 60)}.000Z`;
  return {
    id: `pre-${id}`, fechaHora, fechaOperacion: fecha, fechaRegistro: fechaHora, tipo, concepto, referencia,
    monto: r2(monto), usuario: 'Precarga de escenario', estatus: 'Aplicado', saldoInicial: r2(saldoInicial), saldoFinal: r2(saldoFinal),
    origenCreacion: 'Precarga',
  };
}

/**
 * Movimientos de la cuenta EJE del cliente: depósito inicial, la disposición neta de
 * cada crédito (principal − comisión − IVA de la comisión) y, por cada pago, el abono
 * del pago y el cargo "Pago de Crédito <crédito>".
 */
export function movimientosEje(creditos: CreditoCartera[], fecha: string, depositoInicial: number) {
  const planes = creditos.map(c => ({ c, plan: planCartera(c, fecha) }));
  const primera = creditos.map(c => c.fechaDesembolso).sort()[0] ?? fecha;
  const eventos = [
    { fecha: sumarDias(primera, -1), tipo: 'Abono' as const, concepto: 'Depósito inicial — Tesorería', referencia: 'DEP-INICIAL', monto: depositoInicial },
    ...planes.map(({ c }) => ({
      fecha: c.fechaDesembolso, tipo: 'Abono' as const, concepto: `Disposición del crédito ${c.clave} (neta de comisión e IVA)`,
      referencia: `DISP-${c.clave}`, monto: r2(c.principal - c.comision - c.ivaComision),
    })),
    // Cada pago: entra a la cuenta (Abono) y se aplica al crédito (Cargo "Pago de Crédito <crédito>"),
    // el mismo par que registran Aplicación de Pagos y Pagar exigible.
    ...planes.flatMap(({ c, plan }) => plan.avisos.filter(a => a.pago).flatMap(a => [
      { fecha: a.pago!.fecha, tipo: 'Abono' as const, concepto: `Pago referenciado — crédito ${c.clave}`, referencia: a.pago!.referencia, monto: a.total },
      { fecha: a.pago!.fecha, tipo: 'Cargo' as const, concepto: `Pago de Crédito ${c.clave} — cuota ${a.numero}`, referencia: a.pago!.referencia, monto: a.total },
    ])),
  ].sort((a, b) => a.fecha.localeCompare(b.fecha)); // estable: cada abono queda antes de su cargo
  let saldo = 0;
  const movimientos = eventos.map((e, i) => {
    const ini = saldo;
    saldo = r2(e.tipo === 'Abono' ? saldo + e.monto : saldo - e.monto);
    return movimiento(`EJE-${i + 1}`, e.fecha, i, e.tipo, e.concepto, e.referencia, e.monto, ini, saldo);
  });
  return { movimientos, saldo };
}

/** Lo que falta por pagar a la fecha: avisos vencidos y por vencer (para dimensionar la cuenta EJE). */
export function exigibleAvisos(creditos: CreditoCartera[], fecha: string): number {
  return r2(creditos.reduce((s, c) => s + planCartera(c, fecha).avisos
    .filter(a => a.estatus !== 'Pagada').reduce((t, a) => t + a.total, 0), 0));
}

/** Cortes de estado de cuenta: fin de cada mes desde la disposición y el día anterior a la fecha del sistema. */
export function cortesEstadoCuenta(fechaDesembolso: string, fecha: string): string[] {
  const ayer = sumarDias(fecha, -1);
  const cortes: string[] = [];
  let [y, m] = fechaDesembolso.split('-').map(Number);
  for (;;) {
    const fin = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
    if (fin > ayer) break;
    if (fin >= fechaDesembolso) cortes.push(fin);
    m += 1; if (m > 12) { m = 1; y += 1; }
  }
  if (ayer >= fechaDesembolso && !cortes.includes(ayer)) cortes.push(ayer);
  return cortes;
}
