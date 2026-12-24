/**
 * carteraSync — mantiene Cartera Banca de Desarrollo al día con el devengo normativo.
 *
 * El devengo (J_CREDITO_AMORTIZACIONES, J_CREDITO_DEVENGO_PARAM) es la fuente; Cartera
 * se pone al día después de cada cierre diario, reversión, pago, prepago y reestructura:
 *
 *   Avisos de Vencimiento → J_FACTURAS + J_FACTURAS_DETALLE (sub_tipo 'Amortizacion')
 *   Amortizaciones        → su estatus sale de los avisos (fecha de compromiso = vencimiento)
 *   Aplicación de Pagos   → J_PAGOS por línea del aviso (pagos hechos en el devengo)
 *   Movimientos           → data.movimientos del crédito y de la cuenta EJE
 *
 * Reglas a la fecha valor del crédito V (su último día devengado), las mismas de la precarga:
 *   el aviso se emite cuando V llega al vencimiento (la cuota se vuelve exigible) y la
 *   amortización queda Facturada. Estatus del aviso (estatusAviso):
 *     pagado al 100 %, sea cual sea la fecha      → Pagada   (amortización Pagada)
 *     vencido (vencimiento < V) sin pagar al 100 % → Vencida
 *     pagado en parte, aún sin vencer              → Parcial
 *     emitido sin pagos (vencimiento = V)          → Exigible (amortización Facturada)
 * Una cuota pagada o abonada antes de vencer también tiene su aviso (emitido al pagarse).
 * Lo pagado sale de las líneas del aviso (pagos de Cartera) o del devengo, lo que sea mayor.
 * Los estatus anteriores (Pagado, Vencido, Pendiente) se leen igual y se migran al sincronizar.
 * Los avisos propios (AV-…) sin pagos se borran si dejan de corresponder (reversión del
 * cierre); los ajenos (creados en Cartera) se cancelan si su cuota ya no existe
 * (reestructura) o si el crédito ya se liquidó.
 *
 * Cálculo puro: lo usan la Edge Function y las pruebas.
 */
import { PRELACION_AVISO, sumarDias, type CuotaDevengo, type LineaAviso } from './carteraSeed.ts';

export type Concepto = LineaAviso['cve'];
export type EstatusAviso = 'Exigible' | 'Parcial' | 'Vencida' | 'Pagada' | 'Cancelado';

/** Pagada también acepta el estatus anterior (Pagado). */
export const esAvisoPagado = (e: string | null | undefined) => e === 'Pagada' || e === 'Pagado';
export const esAvisoCancelado = (e: string | null | undefined) => /^cancel/i.test(String(e ?? ''));

/**
 * Estatus de un aviso de vencimiento a la fecha valor del crédito: Pagada (100 %, en
 * cualquier fecha) · Vencida (vencido sin pagar al 100 %) · Parcial (abonado, sin vencer)
 * · Exigible (emitido, sin pagos).
 */
export function estatusAviso(x: { total: number; pagado: number; vencimiento: string | null; fechaValor: string; pagada?: boolean }): Exclude<EstatusAviso, 'Cancelado'> {
  if (x.pagada || (x.total > 0 && x.pagado >= x.total - 0.005)) return 'Pagada';
  if (x.vencimiento && x.vencimiento < x.fechaValor) return 'Vencida';
  return x.pagado > 0.005 ? 'Parcial' : 'Exigible';
}

export interface LineaExistente { id: number; cve: string; monto: number; pagado: number }
export interface FacturaExistente {
  id: number;
  documento: string;
  fecha_compromiso: string | null;
  estatus: string;
  sub_tipo: string;
  lineas: LineaExistente[];
}

export interface AvisoNuevo {
  numero: number;
  documento: string;
  fechaEmision: string;
  fechaCompromiso: string;
  estatus: Exclude<EstatusAviso, 'Cancelado'>;
  total: number;
  lineas: { cve: Concepto; desc: string; monto: number; orden: number }[];
}

export interface PlanSincronizacion {
  crear: AvisoNuevo[];
  estatus: { id: number; estatus: EstatusAviso }[];
  borrar: number[];
  /** Avisos sin pagos cuyo importe cambió en el devengo (p. ej. IVA recalculado al cierre). */
  montos: { id: number; total: number; lineas: { id: number; monto: number }[] }[];
}

const r2 = (x: number) => Math.round((x + Number.EPSILON) * 100) / 100;
const pad = (n: number) => String(n).padStart(2, '0');
const maxIso = (a: string, b: string) => (a > b ? a : b);
const pagos = (f: FacturaExistente) => r2(f.lineas.reduce((s, l) => s + l.pagado, 0));
export const esAvisoPropio = (f: Pick<FacturaExistente, 'documento'>) => /^AV-/.test(f.documento);

export function montosCuota(q: CuotaDevengo): Record<Concepto, number> {
  return { CAPITAL: r2(q.capital), INTERES: r2(q.interes), IVA_INT: r2(q.iva) };
}

/** Líneas del aviso de una cuota en el orden de prelación (sin conceptos en cero). */
export function lineasCuota(q: CuotaDevengo) {
  const m = montosCuota(q);
  return PRELACION_AVISO
    .map((p, i) => ({ cve: p.cve, desc: p.desc, monto: m[p.cve], orden: i + 1 }))
    .filter(l => l.monto > 0);
}

export function planSincronizacion(a: {
  clave: string;
  fechaDesembolso: string;
  /** Fecha operativa: la siguiente por cerrar. */
  fecha: string;
  /** Fecha valor del crédito (último día devengado). Si falta: el día anterior a `fecha`. */
  fechaValor?: string;
  /** false: crédito liquidado o prepagado (no se emiten avisos nuevos). */
  activo: boolean;
  cuotas: CuotaDevengo[];
  facturas: FacturaExistente[];
}): PlanSincronizacion {
  const plan: PlanSincronizacion = { crear: [], estatus: [], borrar: [], montos: [] };
  const fechaValor = a.fechaValor ?? sumarDias(a.fecha, -1);
  const vigentes = a.facturas
    .filter(f => f.sub_tipo === 'Amortizacion' && f.estatus !== 'Cancelado')
    .sort((x, y) => x.id - y.id);
  const porFecha = new Map<string, FacturaExistente>();
  for (const f of vigentes) if (f.fecha_compromiso && !porFecha.has(f.fecha_compromiso)) porFecha.set(f.fecha_compromiso, f);
  const cambiar = (f: FacturaExistente, e: EstatusAviso) => { if (f.estatus !== e) plan.estatus.push({ id: f.id, estatus: e }); };

  const usadas = new Set<number>();
  for (const q of [...a.cuotas].sort((x, y) => x.numero - y.numero)) {
    const pagada = q.estatus_cuota === 'PAGADA';
    const abonada = q.monto_pagado > 0;
    const emision = maxIso(q.fecha_vencimiento, a.fechaDesembolso);
    const emitido = pagada || abonada || q.fecha_vencimiento <= fechaValor;
    const f = porFecha.get(q.fecha_vencimiento);
    const totalCuota = r2(q.capital + q.interes + q.iva);
    const objetivo = estatusAviso({
      total: f ? r2(f.lineas.reduce((s, l) => s + l.monto, 0)) || totalCuota : totalCuota,
      pagado: Math.max(q.monto_pagado, f ? pagos(f) : 0),
      vencimiento: q.fecha_vencimiento, fechaValor,
      // Pagada en el devengo, o en Cartera aunque el devengo aún no la cobre.
      pagada: pagada || (!!f && esAvisoPagado(f.estatus) && pagos(f) > 0),
    });

    if (!f) {
      if (!emitido || (!a.activo && !pagada && !abonada)) continue;
      const lineas = lineasCuota(q);
      plan.crear.push({
        numero: q.numero, documento: `AV-${a.clave}-${pad(q.numero)}`, fechaEmision: emision,
        fechaCompromiso: q.fecha_vencimiento, estatus: objetivo, total: r2(lineas.reduce((s, l) => s + l.monto, 0)), lineas,
      });
      continue;
    }
    usadas.add(f.id);
    const conPagos = pagos(f) > 0;
    if (!emitido && esAvisoPropio(f) && !conPagos) { plan.borrar.push(f.id); continue; }
    if (!a.activo && objetivo !== 'Pagada') { cambiar(f, 'Cancelado'); continue; }
    cambiar(f, objetivo);

    // Importe al día mientras el aviso no tenga pagos (sólo las líneas de crédito).
    if (!conPagos) {
      const m = montosCuota(q);
      const lineas = f.lineas
        .filter(l => l.cve in m && r2(l.monto) !== m[l.cve as Concepto])
        .map(l => ({ id: l.id, monto: m[l.cve as Concepto] }));
      if (lineas.length) {
        const total = r2(f.lineas.reduce((s, l) => s + (lineas.find(x => x.id === l.id)?.monto ?? l.monto), 0));
        plan.montos.push({ id: f.id, total, lineas });
      }
    }
  }

  // Aviso de liquidación con el estatus anterior (Pagado) → Pagada.
  for (const f of a.facturas) if (f.sub_tipo === 'Liquidacion' && f.estatus === 'Pagado') cambiar(f, 'Pagada');

  // Avisos cuya cuota ya no existe (reestructura) o duplicados de la misma fecha.
  for (const f of vigentes) {
    if (usadas.has(f.id) || esAvisoPagado(f.estatus)) continue;
    if (esAvisoPropio(f) && pagos(f) === 0) plan.borrar.push(f.id);
    else cambiar(f, 'Cancelado');
  }
  return plan;
}

/** Lo que cobró el devengo de una cuota, por concepto: pendiente antes − pendiente después. */
export function cobradoPorConcepto(antes: { iva: number; interes: number; capital: number }, despues: { iva: number; interes: number; capital: number }): Record<Concepto, number> {
  return {
    IVA_INT: r2(Math.max(0, antes.iva - despues.iva)),
    INTERES: r2(Math.max(0, antes.interes - despues.interes)),
    CAPITAL: r2(Math.max(0, antes.capital - despues.capital)),
  };
}

/**
 * Reparte importes por concepto entre líneas de avisos con saldo, en el orden recibido
 * (cuota más antigua primero, prelación dentro del aviso). Devuelve lo aplicado a cada
 * línea y lo que sobró de cada concepto.
 */
export function repartirEnLineas(
  lineas: { facturaId: number; lineaId: number; cve: string; pendiente: number }[],
  montos: Partial<Record<Concepto, number>>,
): { aplicado: { facturaId: number; lineaId: number; cve: Concepto; monto: number }[]; resto: Record<Concepto, number> } {
  const resto: Record<Concepto, number> = { CAPITAL: r2(montos.CAPITAL ?? 0), INTERES: r2(montos.INTERES ?? 0), IVA_INT: r2(montos.IVA_INT ?? 0) };
  const aplicado: { facturaId: number; lineaId: number; cve: Concepto; monto: number }[] = [];
  for (const l of lineas) {
    if (!(l.cve in resto)) continue;
    const cve = l.cve as Concepto;
    const monto = r2(Math.min(l.pendiente, resto[cve]));
    if (monto <= 0) continue;
    aplicado.push({ facturaId: l.facturaId, lineaId: l.lineaId, cve, monto });
    resto[cve] = r2(resto[cve] - monto);
  }
  return { aplicado, resto };
}

/** ¿El cierre de `fecha` es fin de mes? (corte de estado de cuenta) */
export function esFinDeMes(fecha: string): boolean {
  return sumarDias(fecha, 1).slice(8, 10) === '01';
}
