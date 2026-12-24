/**
 * pagoCartera.ts — Traduce un pago aplicado en Cartera (Aplicación de Pagos o
 * Cobranza) a los componentes que cobra el devengo normativo.
 *
 * Los avisos usan claves fijas en J_FACTURAS_DETALLE (CAPITAL, INTERES,
 * IVA_INT, MORATORIO, IVA_MORA, COMISION, IVA_COM, SEGURO, IVA_SEG). El
 * devengo sólo lleva capital, interés ordinario e IVA del interés; el resto se
 * informa como "otros" y no se contabiliza aquí.
 */

export interface ConceptoPago { cve: string; monto: number }

export interface ComponentesPago {
  capital: number;
  interes: number;
  iva: number;
  otros: ConceptoPago[];
}

const r2 = (x: number) => Math.round((x + Number.EPSILON) * 100) / 100;
const CLAVES = ['MORATORIO', 'IVA_MORA', 'COMISION', 'IVA_COM', 'INTERES', 'IVA_INT', 'SEGURO', 'IVA_SEG', 'CAPITAL'];

/** Clave del aviso, o nombre del Taller ("Iva Interés", "Interés Ordinario") → clave. Igual que prelacionCargos.claveConcepto. */
export function claveAviso(nombre: unknown): string {
  const crudo = String(nombre ?? '').trim().toUpperCase();
  if (CLAVES.includes(crudo)) return crudo;
  const n = String(nombre ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
  if (!n) return '';
  const iva = /\biva\b/.test(n);
  if (n.includes('capital')) return 'CAPITAL';
  if (n.includes('seguro')) return iva ? 'IVA_SEG' : 'SEGURO';
  if (n.includes('moratorio')) return iva ? 'IVA_MORA' : 'MORATORIO';
  if (n.includes('comision')) return iva ? 'IVA_COM' : 'COMISION';
  if (n.includes('interes')) return iva ? 'IVA_INT' : 'INTERES';
  if (iva) return 'IVA_INT';
  return n.toUpperCase().replace(/[^A-Z0-9]+/g, '_').slice(0, 30);
}

/** Suma los conceptos pagados por componente del devengo. Montos ≤ 0 se ignoran. */
export function componentesDePago(conceptos: { cve: unknown; monto: unknown }[]): ComponentesPago {
  const out: ComponentesPago = { capital: 0, interes: 0, iva: 0, otros: [] };
  const otros = new Map<string, number>();
  for (const c of conceptos ?? []) {
    const monto = Number(c?.monto);
    if (!Number.isFinite(monto) || monto <= 0) continue;
    const cve = claveAviso(c?.cve);
    if (cve === 'CAPITAL') out.capital += monto;
    else if (cve === 'INTERES') out.interes += monto;
    else if (cve === 'IVA_INT') out.iva += monto;
    else otros.set(cve || 'SIN_CLAVE', (otros.get(cve || 'SIN_CLAVE') ?? 0) + monto);
  }
  out.capital = r2(out.capital); out.interes = r2(out.interes); out.iva = r2(out.iva);
  out.otros = [...otros].map(([cve, monto]) => ({ cve, monto: r2(monto) }));
  return out;
}
