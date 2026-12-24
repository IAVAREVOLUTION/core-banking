/**
 * Simulador de Cierre Diario (EOD) — helpers de presentación, sin React.
 * El backend está en supabase/functions/devengo-normativo (rutas /eod/*).
 */

export interface RubroConciliacionVista {
  rubro: string;
  cuentas: string[];
  auxiliar: number;
  contabilidad: number;
  diferencia: number;
}
export interface ConciliacionVista { cuadra: boolean; diferenciaTotal: number; rubros: RubroConciliacionVista[] }

export interface PartidaVista {
  journal_id: string;
  gl_account: string;
  descripcion: string | null;
  cargo: number;
  abono: number;
}
export interface PolizaVista {
  id: string;
  folio: string | null;
  fecha: string;
  event_code: string;
  etapa: string | null;
  currency: string;
  total_debit: number;
  total_credit: number;
  partidas: PartidaVista[];
}

/** Cuentas de IVA (Deudores por IVA, IVA por trasladar, trasladado cobrado, cuentas de orden). */
export const CUENTAS_IVA = new Set(['1301-03', '1302-03', '1303-03', '2302-01', '2302-02', '7101-02']);
export const CUENTA_IVA_POR_TRASLADAR = '2302-01';

/** "DÉBITO | CR_IVA_INT_DEV | IVA Devengado por Trasladar" → partes. */
export function partesDescripcion(desc: string | null | undefined): { componente: string; cuenta: string } {
  const p = String(desc ?? '').split('|').map(s => s.trim());
  return p.length >= 3 ? { componente: p[1], cuenta: p.slice(2).join(' | ') } : { componente: '', cuenta: p.join(' ') };
}

/** Partidas en el orden en que se armó la póliza: por componente, cargo antes que abono. */
export function ordenarPartidas(ps: PartidaVista[]): PartidaVista[] {
  return [...ps].sort((a, b) => {
    const ca = partesDescripcion(a.descripcion).componente, cb = partesDescripcion(b.descripcion).componente;
    if (ca !== cb) return ca.localeCompare(cb);
    return (b.cargo > 0 ? 1 : 0) - (a.cargo > 0 ? 1 : 0);
  });
}

const r2 = (x: number) => Math.round((x + Number.EPSILON) * 100) / 100;

/** Sumas iguales: cargos = abonos al centavo. */
export function sumasIguales(ps: PartidaVista[]): { cargos: number; abonos: number; cuadra: boolean } {
  const cargos = r2(ps.reduce((s, p) => s + Number(p.cargo || 0), 0));
  const abonos = r2(ps.reduce((s, p) => s + Number(p.abono || 0), 0));
  return { cargos, abonos, cuadra: cargos === abonos };
}

export type Semaforo = 'VERDE' | 'ROJO' | 'SIN_DATOS';
export function semaforo(c: ConciliacionVista | null | undefined): Semaforo {
  if (!c || !Array.isArray(c.rubros)) return 'SIN_DATOS';
  return c.cuadra && c.rubros.every(r => r.diferencia === 0) ? 'VERDE' : 'ROJO';
}

const MXN = new Intl.NumberFormat('es-MX', { style: 'currency', currency: 'MXN', minimumFractionDigits: 2 });
export const moneda = (v: number | null | undefined) => MXN.format(Number(v || 0));

/** "2026-12-17" → "jueves, 17 de diciembre de 2026" (sin desfase de zona horaria). */
export function fechaLarga(iso: string | null | undefined): string {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return '—';
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('es-MX', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
}

// ─── Ciclo de cartera (Panel Operativo) ─────────────────────────────────────

export interface CuotaExigibleVista {
  credito_id: string; no_cuenta: string | null; numero: number; monto: number;
  capital: number; interes: number; dias_atraso: number;
}
export interface ExigiblesVista {
  cuotas: number; contratos: number; monto: number; detalle: CuotaExigibleVista[];
  /** Cierres anteriores al desglose no lo traen. */
  desglose?: { capital: number; interes: number; iva: number };
  reclasificado?: { capital: number; interes: number; total: number };
}

/**
 * Desglose de lo exigible: el guardado en el cierre o, en cierres anteriores, el que se deduce del
 * detalle (el IVA es el resto del monto). Sin dato confiable (detalle truncado, o una cuota de Etapa 3
 * que no se reclasifica) → null.
 */
export function desgloseExigible(e: ExigiblesVista | null | undefined):
  { desglose: { capital: number; interes: number; iva: number }; reclasificado: { capital: number; interes: number; total: number } } | null {
  if (!e || e.cuotas === 0) return null;
  if (e.desglose && e.reclasificado) return { desglose: e.desglose, reclasificado: e.reclasificado };
  if (e.detalle.length !== e.cuotas || e.detalle.some(d => d.capital + d.interes <= 0)) return null;
  const r2 = (v: number) => Math.round((v + Number.EPSILON) * 100) / 100;
  const capital = r2(e.detalle.reduce((s, d) => s + d.capital, 0));
  const interes = r2(e.detalle.reduce((s, d) => s + d.interes, 0));
  return {
    desglose: { capital, interes, iva: r2(e.monto - capital - interes) },
    reclasificado: { capital, interes, total: r2(capital + interes) },
  };
}

/** BULLET: producto de pago único; REESTRUCTURADO: sólo sale de Etapa 2/3 con pago sostenido. */
export type EtiquetaVista = 'BULLET' | 'REESTRUCTURADO';

export interface ObservacionVista {
  credito_id: string; no_cuenta: string | null; fecha_etapa3: string | null;
  contador: number; requeridos: number | null;
  /** Etapa actual (2 si es un reestructurado en Etapa 2). */
  etapa?: number; etiquetas?: EtiquetaVista[];
}

/** Créditos que hoy migraron de Etapa 1 a Etapa 2. */
export interface TraspasoE2Vista { credito_id: string; no_cuenta: string | null; dias_mora: number; etiquetas?: EtiquetaVista[] }

/** Regresos a Etapa 1: rehabilitación desde Etapa 3 o normalización desde Etapa 2. */
export interface RehabilitacionVista {
  credito_id: string; no_cuenta: string | null; fecha: string;
  etapa_anterior?: string | null; evento?: string | null;
}

/** "ETAPA_3" / 3 → 3 (null si no se reconoce). */
export function numeroEtapa(v: string | number | null | undefined): number | null {
  const m = String(v ?? '').match(/[123]/);
  return m ? Number(m[0]) : null;
}
export interface ReinicioVista { credito_id: string; no_cuenta: string | null; numero_cuota: number | null }

/** Avance del pago sostenido: "2 / 3 pagos", porcentaje para la barra (0–100) y cuántos faltan. */
export function progresoPagoSostenido(contador: number, requeridos: number | null): { texto: string; porcentaje: number; faltan: number | null } {
  const c = Math.max(0, Number(contador) || 0);
  if (!requeridos || requeridos <= 0) return { texto: `${c} pagos`, porcentaje: 0, faltan: null };
  return {
    texto: `${c} / ${requeridos} ${requeridos === 1 ? 'pago' : 'pagos'}`,
    porcentaje: Math.min(100, Math.round((c / requeridos) * 100)),
    faltan: Math.max(0, requeridos - c),
  };
}

/** Criterio del producto que disparó el traspaso a Etapa 3, en palabras. */
export function textoCriterioE3(a: {
  criterio?: string | null; dias_mora: number; cuotas_vencidas?: number | null;
  dias_mora_principal?: number | null; dias_mora_intereses?: number | null;
}): string {
  const plural = (n: number) => `${n} ${n === 1 ? 'día' : 'días'}`;
  const dias = `${plural(a.dias_mora)} de mora`;
  if (a.criterio === 'MORA_PRINCIPAL') return `Pago único · ${plural(a.dias_mora_principal ?? a.dias_mora)} de mora en principal`;
  if (a.criterio === 'MORA_INTERESES') return `Pago único · ${plural(a.dias_mora_intereses ?? a.dias_mora)} de mora en intereses`;
  const cuotas = a.cuotas_vencidas != null ? `${a.cuotas_vencidas} ${a.cuotas_vencidas === 1 ? 'cuota vencida' : 'cuotas vencidas'}` : null;
  if (a.criterio === 'CUOTAS_VENCIDAS' && cuotas) return `Umbral de cuotas · ${cuotas}`;
  if (a.criterio === 'DIAS_MORA') return `Umbral de días · ${dias}`;
  if (a.criterio === 'AMBOS') return `Lo que ocurra primero · ${dias}${cuotas ? `, ${cuotas}` : ''}`;
  return dias;   // créditos sin tabla de amortización: regla de días de mora de los avisos
}
