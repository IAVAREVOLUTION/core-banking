/**
 * estadoCuentaCredito — Estado de Cuenta de un crédito de Cartera
 * (Cartera Banca de Desarrollo y Cartera Crédito Individual).
 *
 * Toma los datos del crédito tal como están a la fecha de corte elegida y los
 * inyecta en la plantilla tipo 'estado-cuenta':
 *   - Montos totales por concepto → tabla de amortización (calendario completo)
 *                                   + moratorios / otros cargos de los avisos.
 *   - Lo pagado por concepto      → J_PAGOS por línea de aviso (J_FACTURAS_DETALLE).
 *   - Detalle                     → un renglón por Aviso de Vencimiento.
 *
 * Plantilla: la del producto (subpestaña Plantillas, tipo "Estado de Cuenta",
 * Activa); sin ella, la plantilla base de docs/Producto_Credito.
 * El PDF se sube a Storage; la carpeta del crédito es el historial.
 */
import { supabase } from '@/app/lib/supabaseClient';
import { projectId, publicAnonKey } from '/utils/supabase/info';
import { decodificarArchivoData, htmlToPdfBlobUrl } from '@/app/hooks/generarDocumentosFase4';
import { repararDataSolicitud } from './repararDataSolicitud';
import { claveConcepto } from './prelacionCargos';
import type { PlantillaInstitucional } from '@/app/types/product';
import plantillaBase from '../../../docs/Producto_Credito/EstadoCuenta_plantilla.html?raw';
import logoUrl from '@/assets/7b6cb23c00b7817818c638af3eae0a416e1e9f57.png';

const API_BASE = `https://${projectId}.supabase.co/functions/v1/make-server-7e2d13d9`;
const HDR = { 'Content-Type': 'application/json', Authorization: `Bearer ${publicAnonKey}` };
const BUCKET = 'make-7e2d13d9-expedientes-electronicos-prospectos';
const LOGO_PLANTILLA = '/src/assets/7b6cb23c00b7817818c638af3eae0a416e1e9f57.png';

export class EstadoCuentaError extends Error {}

// ─── Helpers ────────────────────────────────────────────────────────────────

const num = (v: unknown): number => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  const n = parseFloat(String(v ?? '').replace(/[^0-9.-]/g, ''));
  return Number.isFinite(n) ? n : 0;
};
const r2 = (n: number) => Math.round(n * 100) / 100;

/** ISO (aaaa-mm-dd) desde ISO con hora o dd/mm/aaaa. '' si no hay fecha. */
export function isoFecha(v: unknown): string {
  const s = String(v ?? '').trim();
  if (!s) return '';
  const m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return s.slice(0, 10);
}
const dmy = (iso: string) => {
  const p = iso.split('-');
  return p.length === 3 ? `${p[2]}/${p[1]}/${p[0]}` : (iso || '—');
};
const dias = (desde: string, hasta: string) =>
  Math.round((Date.parse(hasta) - Date.parse(desde)) / 86_400_000);

export const fmtMonto = (n: number) =>
  n.toLocaleString('es-MX', { style: 'currency', currency: 'MXN', minimumFractionDigits: 2 });

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Busca la primera llave que cumpla el patrón en un objeto anidado. */
function buscarValor(obj: any, patron: RegExp, prof = 0): string {
  if (!obj || typeof obj !== 'object' || prof > 5) return '';
  for (const [k, v] of Object.entries(obj)) {
    if (patron.test(k) && (typeof v === 'string' || typeof v === 'number') && String(v).trim()) return String(v).trim();
  }
  for (const v of Object.values(obj)) {
    const r = buscarValor(v, patron, prof + 1);
    if (r) return r;
  }
  return '';
}

type Grupo = 'capital' | 'interes_iva' | 'moratorios' | 'otros';

/** Clave de concepto del aviso → renglón del resumen. */
export function grupoDeConcepto(cve: string): Grupo {
  const c = claveConcepto(cve);
  if (c === 'CAPITAL') return 'capital';
  if (c === 'INTERES' || c === 'IVA_INT') return 'interes_iva';
  if (c === 'MORATORIO' || c === 'IVA_MORA') return 'moratorios';
  return 'otros';
}

// ─── Entradas del cálculo ───────────────────────────────────────────────────

export interface AmortizacionEC {
  fecha_pago: string;
  pago_capital: number;
  pago_interes: number;
  iva_interes: number;
  pago_seguro: number;
  iva_seguro: number;
  pago_total: number;
  estatus: string;
}

export interface AvisoEC {
  id: string;
  no_docto: string;
  fecha: string;             // emisión
  fecha_compromiso: string;  // vencimiento
  monto_transaccion: number;
  estatus: string;
  tipo?: string;
  detalle: { id: string; cve: string; monto: number }[];
}

export interface PagoEC {
  factura_id: string | null;
  detalle_linea_id: string | null;
  fecha_pago: string;
  monto: number;
  estatus: string;
}

export interface FilaAvisoEC {
  no: number;
  folio: string;
  fechaVencimiento: string;   // ISO
  fechaUltimoPago: string;    // ISO o ''
  porPagar: number;
  pagado: number;
  saldo: number;
  estatus: 'Pagado' | 'Parcial' | 'Vencido' | 'Por vencer';
}

export interface ConceptoEC { total: number; pagado: number; saldo: number }

export interface CalculoEstadoCuenta {
  fechaCorte: string;
  conceptos: Record<Grupo, ConceptoEC>;
  credito: ConceptoEC;
  avisos: FilaAvisoEC[];
  fechaUltimoPago: string;
  proximo: { fecha: string; monto: number } | null;
  diasAtraso: number;
  avisosCubiertos: number;
  avisosTotales: number;
}

const cancelado = (e: string) => /cancel/i.test(e || '');

/**
 * Cálculo puro del estado de cuenta a la fecha de corte.
 * Sólo cuenta avisos emitidos y pagos hechos hasta esa fecha.
 */
export function calcularEstadoCuenta(
  fechaCorte: string,
  amortizaciones: AmortizacionEC[],
  avisosTodos: AvisoEC[],
  pagosTodos: PagoEC[],
): CalculoEstadoCuenta {
  const corte = isoFecha(fechaCorte);

  const avisos = avisosTodos
    .filter(a => !cancelado(a.estatus) && String(a.tipo || 'Por Cobrar') !== 'Por Pagar')
    .filter(a => { const f = isoFecha(a.fecha) || isoFecha(a.fecha_compromiso); return !f || f <= corte; })
    .sort((a, b) => (isoFecha(a.fecha_compromiso) || isoFecha(a.fecha)).localeCompare(isoFecha(b.fecha_compromiso) || isoFecha(b.fecha)));
  const idsAvisos = new Set(avisos.map(a => a.id));

  const pagos = pagosTodos.filter(p =>
    p.factura_id && idsAvisos.has(String(p.factura_id)) && !cancelado(p.estatus) &&
    isoFecha(p.fecha_pago) && isoFecha(p.fecha_pago) <= corte,
  );

  // Concepto de cada línea de aviso.
  const grupoLinea = new Map<string, Grupo>();
  for (const a of avisos) for (const d of a.detalle) grupoLinea.set(String(d.id), grupoDeConcepto(d.cve));

  const vacio = (): ConceptoEC => ({ total: 0, pagado: 0, saldo: 0 });
  const conceptos: Record<Grupo, ConceptoEC> = { capital: vacio(), interes_iva: vacio(), moratorios: vacio(), otros: vacio() };

  // Totales: calendario completo de amortización (capital, interés e IVA, seguro)…
  for (const am of amortizaciones) {
    if (cancelado(am.estatus)) continue;
    conceptos.capital.total += am.pago_capital;
    conceptos.interes_iva.total += am.pago_interes + am.iva_interes;
    conceptos.otros.total += am.pago_seguro + am.iva_seguro;
  }
  // …más lo que sólo nace en los avisos (moratorios, comisiones).
  for (const a of avisos) for (const d of a.detalle) {
    const g = grupoLinea.get(String(d.id))!;
    if (g === 'moratorios') conceptos.moratorios.total += d.monto;
    else if (g === 'otros' && !/SEG/.test(claveConcepto(d.cve))) conceptos.otros.total += d.monto;
  }
  // Sin calendario: los avisos son la única fuente del total.
  if (amortizaciones.length === 0) {
    for (const a of avisos) for (const d of a.detalle) {
      const g = grupoLinea.get(String(d.id))!;
      if (g === 'capital' || g === 'interes_iva' || /SEG/.test(claveConcepto(d.cve))) conceptos[g].total += d.monto;
    }
  }

  // Pagado por concepto. Pagos sin línea de aviso no se pueden repartir: van a "otros".
  for (const p of pagos) {
    const g = p.detalle_linea_id ? grupoLinea.get(String(p.detalle_linea_id)) : undefined;
    conceptos[g || 'otros'].pagado += p.monto;
  }

  for (const c of Object.values(conceptos)) {
    c.total = r2(c.total); c.pagado = r2(c.pagado);
    c.saldo = r2(Math.max(c.total - c.pagado, 0));
  }
  const credito: ConceptoEC = { total: 0, pagado: 0, saldo: 0 };
  for (const c of Object.values(conceptos)) { credito.total += c.total; credito.pagado += c.pagado; credito.saldo += c.saldo; }
  credito.total = r2(credito.total); credito.pagado = r2(credito.pagado); credito.saldo = r2(credito.saldo);

  // Detalle por aviso.
  const filas: FilaAvisoEC[] = avisos.map((a, i) => {
    const deAviso = pagos.filter(p => String(p.factura_id) === a.id);
    const porPagar = r2(a.detalle.length ? a.detalle.reduce((s, d) => s + d.monto, 0) : a.monto_transaccion);
    const pagado = r2(deAviso.reduce((s, p) => s + p.monto, 0));
    const saldo = r2(Math.max(porPagar - pagado, 0));
    const venc = isoFecha(a.fecha_compromiso) || isoFecha(a.fecha);
    const ultimo = deAviso.map(p => isoFecha(p.fecha_pago)).sort().pop() || '';
    const estatus: FilaAvisoEC['estatus'] =
      saldo <= 0.005 ? 'Pagado' : pagado > 0 ? 'Parcial' : venc && venc < corte ? 'Vencido' : 'Por vencer';
    return { no: i + 1, folio: a.no_docto, fechaVencimiento: venc, fechaUltimoPago: ultimo, porPagar, pagado, saldo, estatus };
  });

  const vencidos = filas.filter(f => f.saldo > 0.005 && f.fechaVencimiento && f.fechaVencimiento < corte);
  const diasAtraso = vencidos.length ? Math.max(...vencidos.map(f => dias(f.fechaVencimiento, corte))) : 0;

  const fechaUltimoPago = pagos.map(p => isoFecha(p.fecha_pago)).sort().pop() || '';

  // Próximo vencimiento: aviso pendiente por vencer; si no hay, la siguiente amortización.
  const avisoProx = filas.find(f => f.saldo > 0.005 && f.fechaVencimiento >= corte);
  const amortProx = amortizaciones
    .filter(a => !cancelado(a.estatus) && !/pagad|factur/i.test(a.estatus) && isoFecha(a.fecha_pago) > corte)
    .sort((a, b) => isoFecha(a.fecha_pago).localeCompare(isoFecha(b.fecha_pago)))[0];
  const proximo = avisoProx
    ? { fecha: avisoProx.fechaVencimiento, monto: avisoProx.saldo }
    : amortProx ? { fecha: isoFecha(amortProx.fecha_pago), monto: r2(amortProx.pago_total) } : null;

  return {
    fechaCorte: corte,
    conceptos,
    credito,
    avisos: filas,
    fechaUltimoPago,
    proximo,
    diasAtraso,
    avisosCubiertos: filas.filter(f => f.estatus === 'Pagado').length,
    avisosTotales: amortizaciones.filter(a => !cancelado(a.estatus)).length || filas.length,
  };
}

// ─── Lectura de datos ───────────────────────────────────────────────────────

async function getJson(path: string): Promise<any> {
  const res = await fetch(`${API_BASE}${path}`, { headers: HDR });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new EstadoCuentaError(json?.error || `HTTP ${res.status} en ${path}`);
  return json;
}

async function leerDatosCredito(solicitudId: string) {
  const [jAm, jAv, jPg] = await Promise.all([
    getJson(`/cartera/amortizaciones/${solicitudId}`),
    getJson(`/cartera/avisos/${solicitudId}`),
    getJson(`/cartera/pagos/${solicitudId}`),
  ]);
  const amortizaciones: AmortizacionEC[] = (jAm.data || []).map((r: any) => ({
    fecha_pago: r.fecha_pago, estatus: String(r.estatus || ''),
    pago_capital: num(r.pago_capital), pago_interes: num(r.pago_interes), iva_interes: num(r.iva_interes),
    pago_seguro: num(r.pago_seguro), iva_seguro: num(r.iva_seguro), pago_total: num(r.pago_total),
  }));
  const avisosRaw: any[] = jAv.data || [];
  const avisos: AvisoEC[] = [];
  for (const a of avisosRaw) {
    let detalle: AvisoEC['detalle'] = [];
    try {
      const jDet = await getJson(`/cartera/facturas/${a.id}/detalle`);
      detalle = (jDet.detalle || []).map((l: any) => ({ id: String(l.id), cve: String(l.cve_subproducto || ''), monto: num(l.monto) }));
    } catch { /* aviso sin desglose: cuenta por su total */ }
    avisos.push({
      id: String(a.id), no_docto: a.no_docto || '', fecha: a.fecha, fecha_compromiso: a.fecha_compromiso,
      monto_transaccion: num(a.monto_transaccion), estatus: String(a.estatus || ''), tipo: a.tipo, detalle,
    });
  }
  const pagos: PagoEC[] = (jPg.data || []).map((p: any) => ({
    factura_id: p.factura_id != null ? String(p.factura_id) : null,
    detalle_linea_id: p.detalle_linea_id != null ? String(p.detalle_linea_id) : null,
    fecha_pago: p.fecha_pago, monto: num(p.monto), estatus: String(p.estatus || ''),
  }));
  return { amortizaciones, avisos, pagos };
}

async function leerProducto(productoId?: string): Promise<any> {
  if (!productoId) return {};
  try {
    const json = await getJson(`/productos/${productoId}`);
    const fila = json?.data ?? json;
    return repararDataSolicitud(fila?.data ?? fila) || {};
  } catch { return {}; }
}

async function leerCliente(clienteId?: string): Promise<any> {
  if (!clienteId) return {};
  try {
    const json = await getJson(`/clientes/${clienteId}`);
    return repararDataSolicitud(json?.data?.data) || {};
  } catch { return {}; }
}

/** Plantilla activa tipo 'estado-cuenta' del producto, o la base del sistema. */
export function resolverPlantilla(plantillas: PlantillaInstitucional[] | undefined): { html: string; nombre: string } {
  const p = (Array.isArray(plantillas) ? plantillas : [])
    .find(x => x.tipoPlantilla === 'estado-cuenta' && x.estatus === 'Activo' && x.archivoData);
  if (p) return { html: decodificarArchivoData(p.archivoData!), nombre: `${p.nombre} v${p.version || '1.0'}` };
  return { html: plantillaBase, nombre: 'Plantilla base del sistema' };
}

// ─── Placeholders ───────────────────────────────────────────────────────────

const CLASE_ESTATUS: Record<FilaAvisoEC['estatus'], string> = {
  Pagado: 'st-pagado', Parcial: 'st-parcial', Vencido: 'st-vencido', 'Por vencer': 'st-porvencer',
};

export interface CreditoEC {
  id: string;
  noSol: string;
  noCuenta?: string;
  cliente: string;
  clienteId?: string;
  productoId?: string;
  productoNombre: string;
  tasa?: string;
  plazo?: string;
  frecuencia?: string;
  moneda?: string;
  fechaSol?: string;
}

export function construirDatos(
  credito: CreditoEC,
  calc: CalculoEstadoCuenta,
  extra: { cliente: any; producto: any; amortizaciones: AmortizacionEC[] },
): Record<string, string> {
  const m = fmtMonto;
  const c = calc.conceptos;
  const filasHtml = calc.avisos.map(f => `<tr>
      <td class="center">${f.no}</td>
      <td class="center">${dmy(f.fechaVencimiento)}</td>
      <td class="center">${f.fechaUltimoPago ? dmy(f.fechaUltimoPago) : '—'}</td>
      <td class="num">${m(f.porPagar)}</td>
      <td class="num">${m(f.pagado)}</td>
      <td class="num saldo">${m(f.saldo)}</td>
      <td class="center"><span class="st ${CLASE_ESTATUS[f.estatus]}">${f.estatus}</span></td>
    </tr>`).join('') || '<tr><td colspan="7" class="center">Sin avisos de vencimiento a la fecha de corte</td></tr>';

  const fechasAm = extra.amortizaciones.filter(a => !cancelado(a.estatus)).map(a => isoFecha(a.fecha_pago)).filter(Boolean).sort();
  const pct = calc.credito.total > 0 ? Math.min(100, (calc.credito.pagado / calc.credito.total) * 100) : 0;
  const estatusClase = calc.credito.saldo <= 0.005 ? 'liquidado' : calc.diasAtraso > 0 ? 'atraso' : 'vigente';
  const [yy, mm] = calc.fechaCorte.split('-');
  const ahora = new Date();
  const tasaMora = buscarValor(extra.producto, /moratori/i);
  const tasaNum = (v: string) => v.replace(/%/g, '').trim() || '—';

  const datos: Record<string, string> = {
    empresa_nombre: 'Institución Financiera',
    empresa_razon_social: '',
    empresa_domicilio: '',
    producto_nombre: credito.productoNombre || '',
    fecha_estado_cuenta: dmy(calc.fechaCorte),
    periodo_inicio: `01/${mm}/${yy}`,
    periodo_fin: dmy(calc.fechaCorte),
    fecha_ultimo_pago: calc.fechaUltimoPago ? dmy(calc.fechaUltimoPago) : '—',
    folio_credito: credito.noCuenta || credito.noSol,
    cliente_nombre: credito.cliente,
    cliente_rfc: buscarValor(extra.cliente, /^rfc$/i) || '—',
    cliente_numero: buscarValor(extra.cliente, /^(numero_?cliente|no_?cliente|clave_?cliente|claveCliente)$/i) || '—',
    cliente_domicilio: buscarValor(extra.cliente, /^(domicilio|direccion|calle)$/i) || '—',
    fecha_disposicion: credito.fechaSol ? dmy(isoFecha(credito.fechaSol)) : '—',
    fecha_vencimiento: fechasAm.length ? dmy(fechasAm[fechasAm.length - 1]) : '—',
    plazo: credito.plazo ? `${credito.plazo} meses` : '—',
    periodicidad: credito.frecuencia || '—',
    tasa_interes: tasaNum(credito.tasa || ''),
    tasa_moratoria: tasaNum(tasaMora),
    credito_total: m(calc.credito.total),
    credito_pagado: m(calc.credito.pagado),
    credito_saldo: m(calc.credito.saldo),
    avisos_pagados: String(calc.avisosCubiertos),
    avisos_totales: String(calc.avisosTotales),
    proximo_monto: calc.proximo ? m(calc.proximo.monto) : '—',
    proximo_fecha: calc.proximo ? dmy(calc.proximo.fecha) : 'Sin vencimientos pendientes',
    estatus_credito: estatusClase === 'liquidado' ? 'Liquidado' : estatusClase === 'atraso' ? 'Con atraso' : 'Vigente',
    estatus_credito_clase: estatusClase,
    dias_atraso: String(calc.diasAtraso),
    porcentaje_pagado: pct.toFixed(1),
    moneda: credito.moneda || 'MXN',
    avisos_total_por_pagar: m(calc.avisos.reduce((s, f) => s + f.porPagar, 0)),
    avisos_total_pagado: m(calc.avisos.reduce((s, f) => s + f.pagado, 0)),
    avisos_total_saldo: m(calc.avisos.reduce((s, f) => s + f.saldo, 0)),
    une_telefono: buscarValor(extra.producto, /une.*tel|telefono.*une/i) || '—',
    une_correo: buscarValor(extra.producto, /une.*(correo|email)|(correo|email).*une/i) || '—',
    fecha_generacion: `${ahora.toLocaleDateString('es-MX')} ${ahora.toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit' })}`,
    detalle_avisos: filasHtml,
  };
  for (const g of ['capital', 'interes_iva', 'moratorios', 'otros'] as Grupo[]) {
    datos[`${g}_total`] = m(c[g].total);
    datos[`${g}_pagado`] = m(c[g].pagado);
    datos[`${g}_saldo`] = m(c[g].saldo);
  }
  return datos;
}

/** Sustituye {{clave}}; las claves no reconocidas quedan vacías. Escapa texto salvo el HTML del detalle. */
export function aplicarPlantilla(html: string, datos: Record<string, string>): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k: string) =>
      k in datos ? (k === 'detalle_avisos' ? datos[k] : esc(datos[k])) : '')
    .split(LOGO_PLANTILLA).join(logoUrl);
}

// ─── Historial (Storage) ────────────────────────────────────────────────────

export interface EstadoCuentaHistorial {
  nombre: string;
  storagePath: string;
  fechaCorte: string;   // ISO
  generadoEl: string;   // ISO
  tamanoKB: number;
  enStorage: boolean;
  url?: string;         // sólo los locales (blob)
}

const carpeta = (solicitudId: string) => `cartera/${solicitudId}/estados-cuenta`;

/** EstadoCuenta_<folio>_<aaaammdd corte>_<aaaammddhhmmss generado>.pdf */
function parsearNombre(nombre: string): { fechaCorte: string; generadoEl: string } {
  const m = nombre.match(/_(\d{8})_(\d{14})\.pdf$/);
  if (!m) return { fechaCorte: '', generadoEl: '' };
  const c = m[1], g = m[2];
  return {
    fechaCorte: `${c.slice(0, 4)}-${c.slice(4, 6)}-${c.slice(6, 8)}`,
    generadoEl: `${g.slice(0, 4)}-${g.slice(4, 6)}-${g.slice(6, 8)}T${g.slice(8, 10)}:${g.slice(10, 12)}:${g.slice(12, 14)}`,
  };
}

export async function listarHistorial(solicitudId: string): Promise<EstadoCuentaHistorial[]> {
  const { data, error } = await supabase.storage.from(BUCKET).list(carpeta(solicitudId), {
    limit: 200, sortBy: { column: 'name', order: 'desc' },
  });
  if (error) throw new EstadoCuentaError(error.message);
  return (data || [])
    .filter(f => f.name.toLowerCase().endsWith('.pdf'))
    .map(f => ({
      nombre: f.name,
      storagePath: `${carpeta(solicitudId)}/${f.name}`,
      ...parsearNombre(f.name),
      tamanoKB: Math.round(Number((f.metadata as any)?.size || 0) / 1024),
      enStorage: true,
    }))
    .sort((a, b) => b.generadoEl.localeCompare(a.generadoEl));
}

/** Borra el historial de estados de cuenta del crédito (precarga de escenarios). Devuelve cuántos borró. */
export async function borrarHistorial(solicitudId: string): Promise<number> {
  const items = await listarHistorial(solicitudId);
  if (!items.length) return 0;
  const { error } = await supabase.storage.from(BUCKET).remove(items.map(i => i.storagePath));
  if (error) throw new EstadoCuentaError(error.message);
  return items.length;
}

export async function urlHistorial(item: EstadoCuentaHistorial): Promise<string> {
  if (item.url) return item.url;
  const { data, error } = await supabase.storage.from(BUCKET).createSignedUrl(item.storagePath, 3600);
  if (error || !data?.signedUrl) throw new EstadoCuentaError(error?.message || 'No se pudo abrir el PDF.');
  return data.signedUrl;
}

function dataUriToFile(dataUri: string, filename: string): File {
  const b64 = dataUri.split(',')[1] || '';
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new File([bytes], filename, { type: 'application/pdf' });
}

// ─── Generación ─────────────────────────────────────────────────────────────

export interface ResultadoEstadoCuenta {
  item: EstadoCuentaHistorial;
  plantilla: string;
  error?: string;   // el PDF se generó pero no se pudo guardar en Storage
}

export async function generarEstadoCuenta(credito: CreditoEC, fechaCorte: string): Promise<ResultadoEstadoCuenta> {
  const corte = isoFecha(fechaCorte);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(corte)) throw new EstadoCuentaError('Seleccione una fecha de estado de cuenta válida.');

  const [datosCredito, producto, cliente] = await Promise.all([
    leerDatosCredito(credito.id),
    leerProducto(credito.productoId),
    leerCliente(credito.clienteId),
  ]);
  const calc = calcularEstadoCuenta(corte, datosCredito.amortizaciones, datosCredito.avisos, datosCredito.pagos);
  const plantilla = resolverPlantilla(producto.plantillas);
  const html = aplicarPlantilla(plantilla.html, construirDatos(credito, calc, { cliente, producto, amortizaciones: datosCredito.amortizaciones }));

  const dataUri = await htmlToPdfBlobUrl(html, 'datauri');
  const ahora = new Date();
  const p2 = (n: number) => String(n).padStart(2, '0');
  const sello = `${ahora.getFullYear()}${p2(ahora.getMonth() + 1)}${p2(ahora.getDate())}${p2(ahora.getHours())}${p2(ahora.getMinutes())}${p2(ahora.getSeconds())}`;
  const folio = String(credito.noCuenta || credito.noSol || 'CREDITO').replace(/[^a-zA-Z0-9-]/g, '_');
  const nombre = `EstadoCuenta_${folio}_${corte.replace(/-/g, '')}_${sello}.pdf`;
  const file = dataUriToFile(dataUri, nombre);
  const storagePath = `${carpeta(credito.id)}/${nombre}`;
  const base = { nombre, storagePath, ...parsearNombre(nombre), tamanoKB: Math.round(file.size / 1024) };

  const { error } = await supabase.storage.from(BUCKET)
    .upload(storagePath, file, { cacheControl: '3600', upsert: false, contentType: 'application/pdf' });
  if (error) {
    return {
      item: { ...base, enStorage: false, url: URL.createObjectURL(file) },
      plantilla: plantilla.nombre,
      error: `El PDF se generó pero no se guardó en el servidor (${error.message}). Descárguelo antes de salir.`,
    };
  }
  return { item: { ...base, enStorage: true }, plantilla: plantilla.nombre };
}
