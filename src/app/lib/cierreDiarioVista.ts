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
export const CUENTAS_IVA = new Set(['1301-03', '1303-03', '2302-01', '2302-02', '7101-02']);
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
export interface ExigiblesVista { cuotas: number; contratos: number; monto: number; detalle: CuotaExigibleVista[] }

export interface ObservacionVista {
  credito_id: string; no_cuenta: string | null; fecha_etapa3: string | null;
  contador: number; requeridos: number | null;
}

export interface RehabilitacionVista { credito_id: string; no_cuenta: string | null; fecha: string }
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
export function textoCriterioE3(a: { criterio?: string | null; dias_mora: number; cuotas_vencidas?: number | null }): string {
  const dias = `${a.dias_mora} ${a.dias_mora === 1 ? 'día' : 'días'} de mora`;
  const cuotas = a.cuotas_vencidas != null ? `${a.cuotas_vencidas} ${a.cuotas_vencidas === 1 ? 'cuota vencida' : 'cuotas vencidas'}` : null;
  if (a.criterio === 'CUOTAS_VENCIDAS' && cuotas) return `Umbral de cuotas · ${cuotas}`;
  if (a.criterio === 'DIAS_MORA') return `Umbral de días · ${dias}`;
  if (a.criterio === 'AMBOS') return `Lo que ocurra primero · ${dias}${cuotas ? `, ${cuotas}` : ''}`;
  return dias;   // créditos sin tabla de amortización: regla de días de mora de los avisos
}
