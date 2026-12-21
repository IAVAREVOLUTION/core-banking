/**
 * Puente Cartera → devengo normativo: avisa a /pago-cartera de un pago ya
 * aplicado en Cartera, con sus conceptos (CAPITAL, INTERES, IVA_INT…).
 *
 * Nunca lanza: el pago de Cartera ya quedó aplicado, y lo que no se cobre en el
 * devengo queda PENDIENTE allá (se reintenta tras cada cierre diario o desde
 * Operaciones de crédito). Créditos no originados en el devengo se ignoran.
 */
import { llamar } from '@/app/components/cierre-diario/devengoApi';
import { toast } from '@/app/lib/notificaciones';

export type OrigenPagoCartera = 'APLICACION_PAGOS' | 'COBRANZA';

export interface ResultadoDevengo {
  estatus: 'APLICADO' | 'PENDIENTE' | 'OMITIDO' | 'NO_ORIGINADO' | 'ERROR';
  motivo?: string | null;
  fecha_valor?: string;
  ya_registrado?: boolean;
}

const num = (v: unknown) => parseFloat(String(v ?? 0).replace(/[^0-9.-]/g, '')) || 0;

const r2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Lo pendiente de cada línea de un aviso (Cobranza): monto de la línea menos lo
 * ya pagado en J_PAGOS (sin cancelados). Recibe lo leído del servidor al
 * momento de pagar, no lo que la pantalla tenga cargado.
 *
 * Los pagos ligados a una línea se descuentan de esa línea. Los abonos al aviso
 * sin línea se descuentan como los aplica Cartera: línea por línea en el orden
 * de prelación, que es el orden en que se insertaron (id ascendente).
 */
export function conceptosPendientesAviso(
  avisoId: string | number,
  detalle: { id: string | number; cve_subproducto?: string; subtotal?: unknown; monto?: unknown }[],
  pagos: { factura_id?: unknown; detalle_linea_id?: unknown; monto?: unknown; estatus?: unknown }[],
): { cve: string; monto: number }[] {
  const pagado = new Map<string, number>();
  let sinLinea = 0;
  for (const p of pagos ?? []) {
    if (String(p?.factura_id ?? '') !== String(avisoId) || String(p?.estatus ?? '') === 'Cancelado') continue;
    if (p?.detalle_linea_id == null || p.detalle_linea_id === '') { sinLinea += num(p.monto); continue; }
    const k = String(p.detalle_linea_id);
    pagado.set(k, (pagado.get(k) ?? 0) + num(p.monto));
  }
  const lineas = (detalle ?? []).map((l, i) => ({
    i, id: l.id,
    cve: String(l.cve_subproducto || ''),
    monto: r2(Math.max(0, (num(l.subtotal) || num(l.monto)) - (pagado.get(String(l.id)) ?? 0))),
  }));
  // Orden de prelación = orden de inserción: por id numérico si todos lo son, si no el recibido.
  const numericos = lineas.every(l => Number.isFinite(Number(l.id)));
  const enPrelacion = [...lineas].sort((a, b) => (numericos ? Number(a.id) - Number(b.id) : a.i - b.i));
  let resto = r2(sinLinea);
  for (const l of enPrelacion) {
    if (resto <= 0) break;
    const abono = Math.min(resto, l.monto);
    l.monto = r2(l.monto - abono);
    resto = r2(resto - abono);
  }
  return lineas.map(({ cve, monto }) => ({ cve, monto }));
}

export async function notificarPagoDevengo(p: {
  creditoId: string;
  referencia: string;
  origen: OrigenPagoCartera;
  fechaPago?: string;
  conceptos: { cve: string; monto: number }[];
}): Promise<ResultadoDevengo> {
  try {
    return await llamar<ResultadoDevengo>('/pago-cartera', {
      credito_id: p.creditoId, referencia: p.referencia, origen: p.origen,
      fecha_pago: p.fechaPago, conceptos: p.conceptos,
    });
  } catch (e: any) {
    return { estatus: 'ERROR', motivo: e?.message ?? String(e) };
  }
}

/** Aviso al usuario de lo que pasó en el devengo (nada si el crédito no está originado ahí). */
export function avisarResultadoDevengo(r: ResultadoDevengo) {
  if (r.estatus === 'APLICADO') {
    toast.success('Pago cobrado también en el devengo normativo', {
      description: r.fecha_valor ? `Fecha valor ${r.fecha_valor}` : undefined,
    });
  } else if (r.estatus === 'PENDIENTE') {
    toast.warning('El pago quedó pendiente en el devengo normativo', {
      description: `${r.motivo ?? ''} Se reintenta después del cierre diario o desde Operaciones de crédito.`.trim(),
      duration: 12000,
    });
  } else if (r.estatus === 'ERROR') {
    toast.warning('No se pudo avisar el pago al devengo normativo', {
      description: `${r.motivo ?? ''} Revise Operaciones de crédito en el Cierre Diario.`.trim(),
      duration: 12000,
    });
  }
}
