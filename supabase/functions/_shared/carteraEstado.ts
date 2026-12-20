/**
 * CarteraEstadoService — ciclo normativo de deterioro y rehabilitación de
 * cartera (CNBV B-6 / NIIF 9), parametrizado por producto.
 *
 *   NORMAL ──(EOD: cuota vencida + gracia)──▶ CON_EXIGIBLE            (Etapa 1)
 *   Etapa 1 ──(EOD: mora ≥ umbral_dias_etapa2)──▶ Etapa 2            (riesgo significativo)
 *   Etapa 2 ──(pago: queda al corriente, no reestructurado)──▶ Etapa 1
 *   Etapa 1/2 ──(EOD: criterio del producto)──▶ VENCIDA               (Etapa 3)
 *     periódico: días de mora / cuotas vencidas; bullet: mora de principal o de intereses
 *   VENCIDA ──(pago: se pone al corriente)──▶ OBSERVACION_PAGO_SOSTENIDO (Etapa 3)
 *   OBSERVACION ──(pago parcial / atraso > tolerancia)──▶ VENCIDA, contador 0
 *   OBSERVACION ──(N pagos sostenidos)──▶ NORMAL                      (Etapa 1)
 *   Reestructura en Etapa 2/3 ──▶ misma etapa, OBSERVACION, contador 0 (sólo sale con N pagos)
 *
 * Funciones puras: reciben el estado y devuelven el nuevo estado más los
 * eventos de dominio. Persistir y contabilizar (EVT_CR_TRASP_E2, EVT_CR_TRASP_E3,
 * EVT_CR_REGRESO_E2_E1, EVT_CR_REHAB_E1) es tarea del llamador. Sin imports: lo
 * usan la Edge Function, la pantalla del Taller de Productos y las pruebas.
 */

// ─── Parámetros del producto (DTO de J_PRODUCTOS.data.carteraNormativa) ─────

export type CriterioTraspasoEtapa3 = 'DIAS_MORA' | 'CUOTAS_VENCIDAS' | 'AMBOS';
export const CRITERIOS_TRASPASO: CriterioTraspasoEtapa3[] = ['DIAS_MORA', 'CUOTAS_VENCIDAS', 'AMBOS'];

/**
 * Estructura de pagos del producto (B-6):
 *  - PERIODICO_CAP_INT: capital e intereses periódicos (criterio_traspaso_etapa3).
 *  - PAGO_UNICO_CAP_INT_PERIODICO: capital al vencimiento, intereses periódicos.
 *  - BULLET_PAGO_UNICO: capital e intereses en un solo pago al vencimiento.
 * Los dos de pago único evalúan por separado la mora de principal y de intereses.
 */
export type EsquemaAmortizacion = 'PERIODICO_CAP_INT' | 'PAGO_UNICO_CAP_INT_PERIODICO' | 'BULLET_PAGO_UNICO';
export const ESQUEMAS_AMORTIZACION: EsquemaAmortizacion[] = ['PERIODICO_CAP_INT', 'PAGO_UNICO_CAP_INT_PERIODICO', 'BULLET_PAGO_UNICO'];
export const esPagoUnico = (e: EsquemaAmortizacion) => e !== 'PERIODICO_CAP_INT';

export interface ParametrosCarteraProducto {
  esquema_amortizacion: EsquemaAmortizacion;
  dias_gracia_exigible: number;
  umbral_dias_etapa2: number;
  criterio_traspaso_etapa3: CriterioTraspasoEtapa3;
  umbral_dias_etapa3: number;
  umbral_cuotas_etapa3: number;
  umbral_dias_etapa3_principal: number;
  umbral_dias_etapa3_intereses: number;
  num_pagos_sostenidos_requeridos: number;
  tolerancia_dias_pago_sostenido: number;
}

/**
 * Umbrales de Etapa 3 de principal e intereses según el esquema (B-6): pago
 * único de principal e intereses, 30 / 30; principal al vencimiento con
 * intereses periódicos, 30 / 90; periódicos, 90 / 90.
 */
export function umbralesEtapa3PorEsquema(e: EsquemaAmortizacion): { principal: number; intereses: number } {
  if (e === 'BULLET_PAGO_UNICO') return { principal: 30, intereses: 30 };
  if (e === 'PAGO_UNICO_CAP_INT_PERIODICO') return { principal: 30, intereses: 90 };
  return { principal: 90, intereses: 90 };
}

export const PARAMETROS_CARTERA_DEFAULT: ParametrosCarteraProducto = {
  esquema_amortizacion: 'PERIODICO_CAP_INT',
  dias_gracia_exigible: 0,
  umbral_dias_etapa2: 30,
  criterio_traspaso_etapa3: 'DIAS_MORA',
  umbral_dias_etapa3: 90,
  umbral_cuotas_etapa3: 3,
  umbral_dias_etapa3_principal: 90,
  umbral_dias_etapa3_intereses: 90,
  num_pagos_sostenidos_requeridos: 3,
  tolerancia_dias_pago_sostenido: 0,
};

type CampoTexto = 'criterio_traspaso_etapa3' | 'esquema_amortizacion';
export type CampoEnteroCartera = Exclude<keyof ParametrosCarteraProducto, CampoTexto>;

/** Mínimo de cada parámetro entero. */
const MINIMOS: Record<CampoEnteroCartera, number> = {
  dias_gracia_exigible: 0,
  umbral_dias_etapa2: 1,
  umbral_dias_etapa3: 1,
  umbral_cuotas_etapa3: 1,
  umbral_dias_etapa3_principal: 1,
  umbral_dias_etapa3_intereses: 1,
  num_pagos_sostenidos_requeridos: 1,
  tolerancia_dias_pago_sostenido: 0,
};

/** Errores de captura por campo (vacío = válido). */
export function validarParametrosCartera(p: Partial<Record<keyof ParametrosCarteraProducto, unknown>>): Partial<Record<keyof ParametrosCarteraProducto, string>> {
  const errores: Partial<Record<keyof ParametrosCarteraProducto, string>> = {};
  for (const [k, min] of Object.entries(MINIMOS) as [CampoEnteroCartera, number][]) {
    const v = p[k];
    if (v === undefined || v === null || v === '') continue;   // se toma el default
    const num = Number(v);
    if (!Number.isInteger(num)) errores[k] = 'Debe ser un número entero';
    else if (num < min) errores[k] = `Mínimo ${min}`;
  }
  const c = p.criterio_traspaso_etapa3;
  if (c !== undefined && c !== null && c !== '' && !CRITERIOS_TRASPASO.includes(c as CriterioTraspasoEtapa3)) {
    errores.criterio_traspaso_etapa3 = `Debe ser ${CRITERIOS_TRASPASO.join(', ')}`;
  }
  const e = p.esquema_amortizacion;
  if (e !== undefined && e !== null && e !== '' && !ESQUEMAS_AMORTIZACION.includes(e as EsquemaAmortizacion)) {
    errores.esquema_amortizacion = `Debe ser ${ESQUEMAS_AMORTIZACION.join(', ')}`;
  }
  // Etapa 2 es antes que Etapa 3: un umbral mayor nunca se alcanzaría.
  const e2 = Number(p.umbral_dias_etapa2), e3 = Number(p.umbral_dias_etapa3);
  if (!errores.umbral_dias_etapa2 && !vacio(p.umbral_dias_etapa2) && !vacio(p.umbral_dias_etapa3) && e2 >= e3) {
    errores.umbral_dias_etapa2 = `Debe ser menor al umbral de Etapa 3 (${e3})`;
  }
  return errores;
}

const vacio = (v: unknown) => v === undefined || v === null || v === '';

/**
 * Lee los parámetros guardados en el producto y completa los faltantes con los
 * defaults (los umbrales de principal e intereses, según el esquema). Lanza si
 * un valor capturado es inválido (no se adivina).
 */
export function normalizarParametrosCartera(raw: unknown): ParametrosCarteraProducto {
  const p = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const errores = validarParametrosCartera(p);
  const campos = Object.keys(errores);
  if (campos.length) {
    throw new CarteraEstadoError(`Parámetros de cartera inválidos: ${campos.map(k => `${k} (${errores[k as keyof typeof errores]})`).join(', ')}`);
  }
  const out = { ...PARAMETROS_CARTERA_DEFAULT };
  if (!vacio(p.esquema_amortizacion)) out.esquema_amortizacion = p.esquema_amortizacion as EsquemaAmortizacion;
  const porEsquema = umbralesEtapa3PorEsquema(out.esquema_amortizacion);
  out.umbral_dias_etapa3_principal = porEsquema.principal;
  out.umbral_dias_etapa3_intereses = porEsquema.intereses;
  for (const k of Object.keys(MINIMOS) as CampoEnteroCartera[]) if (!vacio(p[k])) out[k] = Number(p[k]);
  if (!vacio(p.criterio_traspaso_etapa3)) out.criterio_traspaso_etapa3 = p.criterio_traspaso_etapa3 as CriterioTraspasoEtapa3;
  return out;
}

export class CarteraEstadoError extends Error {
  override name = 'CarteraEstadoError';
}

// ─── Estado del crédito y sus cuotas ────────────────────────────────────────

export type EtapaRiesgo = 'ETAPA_1' | 'ETAPA_2' | 'ETAPA_3';
export type SubEstatusCartera = 'NORMAL' | 'CON_EXIGIBLE' | 'VENCIDA' | 'OBSERVACION_PAGO_SOSTENIDO';
export type EstatusCuota = 'PENDIENTE' | 'EXIGIBLE' | 'PAGADA_PARCIAL' | 'PAGADA';

/** Una fila de J_CREDITO_AMORTIZACIONES. */
export interface CuotaCartera {
  numero: number;
  fecha_vencimiento: string;            // aaaa-mm-dd
  capital: number;
  interes: number;
  iva: number;
  monto_pagado: number;
  estatus_cuota: EstatusCuota;
  dias_atraso_cuota: number;
  contada_para_pago_sostenido: boolean;
  fecha_liquidacion?: string | null;
}

/** Columnas de cartera del maestro del crédito (J_CREDITO_DEVENGO_PARAM). */
export interface EstadoCartera {
  etapa_riesgo: EtapaRiesgo;
  sub_estatus_cartera: SubEstatusCartera;
  dias_mora_maximo: number;
  contador_pago_sostenido: number;
  /** Reestructurado (B-6): en Etapa 2/3 sólo regresa a Etapa 1 con pago sostenido. */
  es_reestructurado?: boolean;
  cuotas: CuotaCartera[];
}

export type EventoCartera =
  | { tipo: 'CUOTA_EXIGIBLE'; numero: number }
  | { tipo: 'CAMBIO_ETAPA'; de: EtapaRiesgo; a: EtapaRiesgo }
  | { tipo: 'TRASPASO_ETAPA2'; dias_mora: number; umbral: number }
  | {
    tipo: 'TRASPASO_ETAPA3'; criterio: CriterioDeterioro; dias_mora: number; cuotas_vencidas: number;
    dias_mora_principal: number; dias_mora_intereses: number;
  }
  | { tipo: 'REGRESO_ETAPA1'; motivo: 'AL_CORRIENTE' | 'PAGO_SOSTENIDO' }
  | { tipo: 'REESTRUCTURA'; etapa: EtapaRiesgo; cuotas_nuevas: number; cuotas_sustituidas: number }
  | { tipo: 'INICIO_OBSERVACION' }
  | { tipo: 'PAGO_SOSTENIDO_CONTADO'; numero: number; contador: number; requeridos: number }
  | { tipo: 'PAGO_SOSTENIDO_REINICIADO'; motivo: 'PAGO_PARCIAL' | 'PAGO_TARDIO' | 'ATRASO'; numero: number; dias_atraso: number }
  | { tipo: 'REHABILITACION' };

/** Lo que detonó la Etapa 3: el criterio del producto periódico, o la mora de principal / intereses (pago único). */
export type CriterioDeterioro = CriterioTraspasoEtapa3 | 'MORA_PRINCIPAL' | 'MORA_INTERESES';

export interface ResultadoTransicion { estado: EstadoCartera; eventos: EventoCartera[] }

// ─── Utilidades ─────────────────────────────────────────────────────────────

const r2 = (x: number) => Math.round((x + Number.EPSILON) * 100) / 100;
const dia = (iso: string) => Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10));
const diasEntre = (desde: string, hasta: string) => Math.round((dia(hasta) - dia(desde)) / 86_400_000);
const sumarDias = (iso: string, n: number) => new Date(dia(iso) + n * 86_400_000).toISOString().slice(0, 10);
const esIso = (v: unknown) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);

/** Capital + interés + IVA de la cuota: el 100 % exigible. */
export const montoCuota = (c: CuotaCartera) => r2(c.capital + c.interes + c.iva);
export const saldoCuota = (c: CuotaCartera) => r2(Math.max(0, montoCuota(c) - c.monto_pagado));
const pagada = (c: CuotaCartera) => c.estatus_cuota === 'PAGADA';

/**
 * Lo que falta por pagar de la cuota, por componente. Lo pagado se aplica
 * primero al IVA, luego al interés y al final al capital (accesorios primero).
 */
export function pendienteCuota(c: CuotaCartera): { iva: number; interes: number; capital: number; total: number } {
  let pagado = Math.max(0, c.monto_pagado);
  const tomar = (monto: number) => { const x = Math.min(pagado, monto); pagado = r2(pagado - x); return r2(monto - x); };
  const iva = tomar(c.iva), interes = tomar(c.interes), capital = tomar(c.capital);
  return { iva, interes, capital, total: r2(iva + interes + capital) };
}

/** Cuota vencida e impagada a la fecha (ya pasó la gracia). */
const exigibleA = (c: CuotaCartera, fecha: string, gracia: number) =>
  !pagada(c) && fecha > sumarDias(c.fecha_vencimiento, gracia);

/** Mayor racha de cuotas exigibles consecutivas (por número de cuota): una pagada en medio la corta. */
function cuotasVencidasConsecutivas(cuotas: CuotaCartera[], esExigible: (c: CuotaCartera) => boolean): number {
  let max = 0, racha = 0;
  for (const c of [...cuotas].sort((a, b) => a.numero - b.numero)) {
    racha = esExigible(c) ? racha + 1 : 0;
    max = Math.max(max, racha);
  }
  return max;
}

/**
 * ¿Se cumple el criterio de Etapa 3 del producto?
 * AMBOS = lo que ocurra primero (días de mora O cuotas vencidas), como B-6
 * para créditos con pagos periódicos.
 */
export function cumpleCriterioEtapa3(p: ParametrosCarteraProducto, diasMora: number, cuotasVencidas: number): boolean {
  const porDias = diasMora >= p.umbral_dias_etapa3;
  const porCuotas = cuotasVencidas >= p.umbral_cuotas_etapa3;
  if (p.criterio_traspaso_etapa3 === 'DIAS_MORA') return porDias;
  if (p.criterio_traspaso_etapa3 === 'CUOTAS_VENCIDAS') return porCuotas;
  return porDias || porCuotas;
}

/** Mayor atraso de las cuotas exigibles con capital pendiente y con intereses (o su IVA) pendientes. */
export function moraPorComponente(cuotas: CuotaCartera[], esExigible: (c: CuotaCartera) => boolean): { principal: number; intereses: number } {
  let principal = 0, intereses = 0;
  for (const c of cuotas) {
    if (!esExigible(c)) continue;
    const pend = pendienteCuota(c);
    if (pend.capital > 0) principal = Math.max(principal, c.dias_atraso_cuota);
    if (pend.interes + pend.iva > 0) intereses = Math.max(intereses, c.dias_atraso_cuota);
  }
  return { principal, intereses };
}

/**
 * Criterio que detona la Etapa 3, o null. Periódico: el del producto
 * (días de mora, cuotas vencidas o ambos). Pago único / bullet: la mora de
 * principal y la de intereses contra su propio umbral; cualquiera basta.
 */
export function criterioEtapa3(
  p: ParametrosCarteraProducto,
  m: { diasMora: number; cuotasVencidas: number; moraPrincipal: number; moraIntereses: number },
): CriterioDeterioro | null {
  if (esPagoUnico(p.esquema_amortizacion)) {
    if (m.moraPrincipal >= p.umbral_dias_etapa3_principal) return 'MORA_PRINCIPAL';
    if (m.moraIntereses >= p.umbral_dias_etapa3_intereses) return 'MORA_INTERESES';
    return null;
  }
  return cumpleCriterioEtapa3(p, m.diasMora, m.cuotasVencidas) ? p.criterio_traspaso_etapa3 : null;
}

/** En observación de pago sostenido: Etapa 3 siempre; Etapa 2 sólo si es reestructurado. */
const requierePagoSostenido = (e: EstadoCartera) =>
  e.etapa_riesgo === 'ETAPA_3' || (e.etapa_riesgo === 'ETAPA_2' && e.es_reestructurado === true);

/** Sub-estatus de atraso de cada etapa: VENCIDA es exclusivo de Etapa 3. */
const subAtraso = (e: EstadoCartera): SubEstatusCartera => (e.etapa_riesgo === 'ETAPA_3' ? 'VENCIDA' : 'CON_EXIGIBLE');

function clonar(e: EstadoCartera): EstadoCartera {
  return { ...e, cuotas: e.cuotas.map(c => ({ ...c })).sort((a, b) => a.numero - b.numero) };
}

function validarEstado(e: EstadoCartera) {
  for (const c of e.cuotas) {
    if (!esIso(c.fecha_vencimiento)) throw new CarteraEstadoError(`Cuota ${c.numero}: fecha_vencimiento inválida`);
  }
}

// ─── Servicio ───────────────────────────────────────────────────────────────

export const CarteraEstadoService = {
  /**
   * Cierre de Día (COB / EOD) a `fechaOperativa`:
   *  - cuotas vencidas + gracia → EXIGIBLE, días de atraso = fecha − vencimiento
   *  - Etapa 1/2: criterio de Etapa 3 del producto → Etapa 3 / VENCIDA, contador 0
   *  - Etapa 1: mora ≥ umbral_dias_etapa2 → Etapa 2 (el regreso a Etapa 1 es en línea, al pagar)
   *  - En observación: una cuota con atraso > tolerancia reinicia el contador
   */
  cierreDiario(actual: EstadoCartera, fechaOperativa: string, p: ParametrosCarteraProducto): ResultadoTransicion {
    if (!esIso(fechaOperativa)) throw new CarteraEstadoError('fechaOperativa debe ser aaaa-mm-dd');
    validarEstado(actual);
    const e = clonar(actual);
    const eventos: EventoCartera[] = [];

    // Días de atraso: se calculan contra la fecha (equivale a +1 por día y
    // recupera días si un cierre no corrió).
    for (const c of e.cuotas) {
      if (pagada(c)) { c.dias_atraso_cuota = 0; continue; }
      c.dias_atraso_cuota = Math.max(0, diasEntre(c.fecha_vencimiento, fechaOperativa));
      // Una sola vez por cuota: PENDIENTE o abonada en parte antes de vencer → EXIGIBLE.
      if (exigibleA(c, fechaOperativa, p.dias_gracia_exigible) && (c.estatus_cuota === 'PENDIENTE' || c.estatus_cuota === 'PAGADA_PARCIAL')) {
        c.estatus_cuota = 'EXIGIBLE';
        eventos.push({ tipo: 'CUOTA_EXIGIBLE', numero: c.numero });
      }
    }
    const esExigible = (c: CuotaCartera) => exigibleA(c, fechaOperativa, p.dias_gracia_exigible);
    const exigibles = e.cuotas.filter(esExigible);
    e.dias_mora_maximo = exigibles.reduce((m, c) => Math.max(m, c.dias_atraso_cuota), 0);
    const consecutivas = cuotasVencidasConsecutivas(e.cuotas, esExigible);
    const mora = moraPorComponente(e.cuotas, esExigible);

    // Observación (Etapa 3, o Etapa 2 reestructurado): un atraso mayor a la tolerancia reinicia el conteo.
    const observacionRota = () => {
      if (e.sub_estatus_cartera !== 'OBSERVACION_PAGO_SOSTENIDO') return false;
      const tarde = e.cuotas.find(c => !pagada(c) && c.dias_atraso_cuota > p.tolerancia_dias_pago_sostenido);
      if (!tarde) return false;
      e.contador_pago_sostenido = 0;
      e.sub_estatus_cartera = subAtraso(e);
      eventos.push({ tipo: 'PAGO_SOSTENIDO_REINICIADO', motivo: 'ATRASO', numero: tarde.numero, dias_atraso: tarde.dias_atraso_cuota });
      return true;
    };

    if (e.etapa_riesgo === 'ETAPA_3') {
      observacionRota();
      return { estado: e, eventos };
    }

    const criterio = criterioEtapa3(p, {
      diasMora: e.dias_mora_maximo, cuotasVencidas: consecutivas, moraPrincipal: mora.principal, moraIntereses: mora.intereses,
    });
    if (criterio) {
      eventos.push({ tipo: 'CAMBIO_ETAPA', de: e.etapa_riesgo, a: 'ETAPA_3' });
      eventos.push({
        tipo: 'TRASPASO_ETAPA3', criterio, dias_mora: e.dias_mora_maximo, cuotas_vencidas: consecutivas,
        dias_mora_principal: mora.principal, dias_mora_intereses: mora.intereses,
      });
      e.etapa_riesgo = 'ETAPA_3';
      e.sub_estatus_cartera = 'VENCIDA';
      e.contador_pago_sostenido = 0;
      return { estado: e, eventos };
    }

    if (e.etapa_riesgo === 'ETAPA_1' && e.dias_mora_maximo >= p.umbral_dias_etapa2) {
      eventos.push({ tipo: 'CAMBIO_ETAPA', de: 'ETAPA_1', a: 'ETAPA_2' });
      eventos.push({ tipo: 'TRASPASO_ETAPA2', dias_mora: e.dias_mora_maximo, umbral: p.umbral_dias_etapa2 });
      e.etapa_riesgo = 'ETAPA_2';
    }
    if (e.sub_estatus_cartera === 'OBSERVACION_PAGO_SOSTENIDO' && requierePagoSostenido(e)) {
      observacionRota();
    } else {
      e.sub_estatus_cartera = exigibles.length ? 'CON_EXIGIBLE' : 'NORMAL';
    }
    return { estado: e, eventos };
  },

  /**
   * Pago en línea (Módulo de Pagos). Aplica `monto` a las cuotas de la más
   * antigua a la más nueva (también adelanta cuotas futuras) y evalúa:
   *  - Etapa 2 (no reestructurado) que queda al corriente → Etapa 1 (REGRESO_ETAPA1)
   *  - VENCIDA (o Etapa 2 reestructurado con atraso) y queda al corriente → OBSERVACION_PAGO_SOSTENIDO
   *  - OBSERVACION: cuenta UN pago sostenido por exhibición si liquida al 100 %
   *    la cuota en curso a tiempo (vencimiento + tolerancia) y no estaba contada;
   *    un pago parcial o tardío reinicia el contador y sale de observación
   *  - contador = requeridos → Etapa 1 / NORMAL (REHABILITACION desde Etapa 3,
   *    REGRESO_ETAPA1 desde Etapa 2)
   */
  aplicarPago(
    actual: EstadoCartera, pago: { fecha: string; monto: number }, p: ParametrosCarteraProducto,
  ): ResultadoTransicion & { remanente: number } {
    if (!esIso(pago.fecha)) throw new CarteraEstadoError('La fecha del pago debe ser aaaa-mm-dd');
    if (!(pago.monto > 0)) throw new CarteraEstadoError('El monto del pago debe ser mayor a cero');
    validarEstado(actual);
    const e = clonar(actual);
    const eventos: EventoCartera[] = [];
    const subInicial = e.sub_estatus_cartera;
    const enCurso = e.cuotas.find(c => !pagada(c));   // la cuota que este pago debe cubrir

    // Aplicación por antigüedad.
    let resto = r2(pago.monto);
    const liquidadas: CuotaCartera[] = [];
    for (const c of e.cuotas) {
      if (resto <= 0) break;
      if (pagada(c)) continue;
      const abono = Math.min(resto, saldoCuota(c));
      c.monto_pagado = r2(c.monto_pagado + abono);
      resto = r2(resto - abono);
      if (saldoCuota(c) === 0) {
        c.estatus_cuota = 'PAGADA';
        c.dias_atraso_cuota = 0;
        c.fecha_liquidacion = pago.fecha;
        liquidadas.push(c);
      } else if (c.estatus_cuota !== 'EXIGIBLE') {
        c.estatus_cuota = 'PAGADA_PARCIAL';   // una cuota exigible abonada en parte sigue exigible
      }
    }

    const vencidasPendientes = e.cuotas.filter(c => !pagada(c) && c.fecha_vencimiento < pago.fecha);
    const alCorriente = vencidasPendientes.length === 0;
    e.dias_mora_maximo = vencidasPendientes.reduce((m, c) => Math.max(m, diasEntre(c.fecha_vencimiento, pago.fecha)), 0);

    if (!requierePagoSostenido(e)) {
      // Etapa 2 sin reestructura: al ponerse al corriente regresa a Etapa 1 en línea.
      if (e.etapa_riesgo === 'ETAPA_2' && alCorriente) {
        eventos.push({ tipo: 'CAMBIO_ETAPA', de: 'ETAPA_2', a: 'ETAPA_1' });
        eventos.push({ tipo: 'REGRESO_ETAPA1', motivo: 'AL_CORRIENTE' });
        e.etapa_riesgo = 'ETAPA_1';
      }
      e.sub_estatus_cartera = alCorriente ? 'NORMAL' : 'CON_EXIGIBLE';
      return { estado: e, eventos, remanente: resto };
    }

    if (subInicial !== 'OBSERVACION_PAGO_SOSTENIDO') {
      // Las cuotas que se ponen al día no cuentan como pago sostenido.
      for (const c of liquidadas) c.contada_para_pago_sostenido = true;
      if (alCorriente) {
        e.sub_estatus_cartera = 'OBSERVACION_PAGO_SOSTENIDO';
        e.contador_pago_sostenido = 0;
        eventos.push({ tipo: 'INICIO_OBSERVACION' });
      } else {
        e.sub_estatus_cartera = subAtraso(e);
      }
      return { estado: e, eventos, remanente: resto };
    }

    // OBSERVACION_PAGO_SOSTENIDO
    const reiniciar = (motivo: 'PAGO_PARCIAL' | 'PAGO_TARDIO', c: CuotaCartera) => {
      e.contador_pago_sostenido = 0;
      e.sub_estatus_cartera = subAtraso(e);
      eventos.push({ tipo: 'PAGO_SOSTENIDO_REINICIADO', motivo, numero: c.numero, dias_atraso: Math.max(0, diasEntre(c.fecha_vencimiento, pago.fecha)) });
    };
    if (enCurso) {
      const limite = sumarDias(enCurso.fecha_vencimiento, p.tolerancia_dias_pago_sostenido);
      if (pago.fecha > limite) {
        reiniciar('PAGO_TARDIO', enCurso);
      } else if (!pagada(enCurso)) {
        reiniciar('PAGO_PARCIAL', enCurso);
      } else if (!enCurso.contada_para_pago_sostenido) {
        e.contador_pago_sostenido += 1;
        eventos.push({ tipo: 'PAGO_SOSTENIDO_CONTADO', numero: enCurso.numero, contador: e.contador_pago_sostenido, requeridos: p.num_pagos_sostenidos_requeridos });
      }
    }
    // Todo lo liquidado en esta exhibición queda marcado: adelantar 3 cuotas cuenta 1.
    for (const c of liquidadas) c.contada_para_pago_sostenido = true;

    if (e.sub_estatus_cartera === 'OBSERVACION_PAGO_SOSTENIDO' && e.contador_pago_sostenido >= p.num_pagos_sostenidos_requeridos) {
      const de = e.etapa_riesgo;
      eventos.push({ tipo: 'CAMBIO_ETAPA', de, a: 'ETAPA_1' });
      eventos.push(de === 'ETAPA_3' ? { tipo: 'REHABILITACION' } : { tipo: 'REGRESO_ETAPA1', motivo: 'PAGO_SOSTENIDO' });
      e.etapa_riesgo = 'ETAPA_1';
      e.sub_estatus_cartera = 'NORMAL';
    }
    return { estado: e, eventos, remanente: resto };
  },

  /**
   * Reestructura (B-6): las cuotas no liquidadas se sustituyen por el nuevo
   * calendario (numeradas a continuación de las existentes). El crédito queda
   * marcado como reestructurado y conserva su etapa; en Etapa 2 o 3 nace en
   * OBSERVACION_PAGO_SOSTENIDO con contador 0, y sólo regresa a Etapa 1 al
   * completar los pagos sostenidos del nuevo calendario.
   */
  reestructurar(
    actual: EstadoCartera,
    nuevoCalendario: { fecha_vencimiento: string; capital: number; interes: number; iva: number }[],
    fecha: string,
  ): ResultadoTransicion {
    if (!esIso(fecha)) throw new CarteraEstadoError('La fecha de la reestructura debe ser aaaa-mm-dd');
    if (!nuevoCalendario.length) throw new CarteraEstadoError('El nuevo calendario no tiene cuotas');
    validarEstado(actual);
    let anterior = fecha;
    for (const [i, c] of [...nuevoCalendario].entries()) {
      if (!esIso(c.fecha_vencimiento)) throw new CarteraEstadoError(`Cuota nueva ${i + 1}: fecha_vencimiento inválida`);
      if (c.fecha_vencimiento <= anterior) throw new CarteraEstadoError(`Cuota nueva ${i + 1}: debe vencer después de ${anterior}`);
      if (c.capital < 0 || c.interes < 0 || c.iva < 0) throw new CarteraEstadoError(`Cuota nueva ${i + 1}: montos negativos`);
      anterior = c.fecha_vencimiento;
    }
    const e = clonar(actual);
    const sustituidas = e.cuotas.filter(c => !pagada(c)).length;
    const conservadas = e.cuotas.filter(pagada);
    const base = e.cuotas.reduce((m, c) => Math.max(m, c.numero), 0);
    e.cuotas = [
      ...conservadas,
      ...nuevoCalendario.map((c, i): CuotaCartera => ({
        numero: base + i + 1, fecha_vencimiento: c.fecha_vencimiento,
        capital: r2(c.capital), interes: r2(c.interes), iva: r2(c.iva), monto_pagado: 0,
        estatus_cuota: 'PENDIENTE', dias_atraso_cuota: 0, contada_para_pago_sostenido: false, fecha_liquidacion: null,
      })),
    ];
    e.es_reestructurado = true;
    e.dias_mora_maximo = 0;
    const eventos: EventoCartera[] = [
      { tipo: 'REESTRUCTURA', etapa: e.etapa_riesgo, cuotas_nuevas: nuevoCalendario.length, cuotas_sustituidas: sustituidas },
    ];
    if (e.etapa_riesgo === 'ETAPA_1') {
      e.sub_estatus_cartera = 'NORMAL';
    } else {
      e.sub_estatus_cartera = 'OBSERVACION_PAGO_SOSTENIDO';
      e.contador_pago_sostenido = 0;
      eventos.push({ tipo: 'INICIO_OBSERVACION' });
    }
    return { estado: e, eventos };
  },
};

/** Etapa numérica de J_CREDITO_DEVENGO_PARAM.etapa ↔ enumeración. */
export const etapaDeNumero = (n: number): EtapaRiesgo => (n >= 3 ? 'ETAPA_3' : n === 2 ? 'ETAPA_2' : 'ETAPA_1');
export const numeroDeEtapa = (e: EtapaRiesgo): 1 | 2 | 3 => (e === 'ETAPA_3' ? 3 : e === 'ETAPA_2' ? 2 : 1);
