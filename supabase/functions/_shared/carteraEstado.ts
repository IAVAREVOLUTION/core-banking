/**
 * CarteraEstadoService — ciclo normativo de deterioro y rehabilitación de
 * cartera (CNBV B-6 / NIIF 9), parametrizado por producto.
 *
 *   NORMAL ──(EOD: cuota vencida + gracia)──▶ CON_EXIGIBLE            (Etapa 1)
 *   CON_EXIGIBLE ──(EOD: criterio del producto)──▶ VENCIDA            (Etapa 3)
 *   VENCIDA ──(pago: se pone al corriente)──▶ OBSERVACION_PAGO_SOSTENIDO (Etapa 3)
 *   OBSERVACION ──(pago parcial / atraso > tolerancia)──▶ VENCIDA, contador 0
 *   OBSERVACION ──(N pagos sostenidos)──▶ NORMAL                      (Etapa 1)
 *
 * Funciones puras: reciben el estado y devuelven el nuevo estado más los
 * eventos de dominio. Persistir y contabilizar (EVT_CR_TRASP_E3,
 * EVT_CR_REHAB_E1) es tarea del llamador. Sin imports: lo usan la Edge
 * Function, la pantalla del Taller de Productos y las pruebas.
 */

// ─── Parámetros del producto (DTO de J_PRODUCTOS.data.carteraNormativa) ─────

export type CriterioTraspasoEtapa3 = 'DIAS_MORA' | 'CUOTAS_VENCIDAS' | 'AMBOS';
export const CRITERIOS_TRASPASO: CriterioTraspasoEtapa3[] = ['DIAS_MORA', 'CUOTAS_VENCIDAS', 'AMBOS'];

export interface ParametrosCarteraProducto {
  dias_gracia_exigible: number;
  criterio_traspaso_etapa3: CriterioTraspasoEtapa3;
  umbral_dias_etapa3: number;
  umbral_cuotas_etapa3: number;
  num_pagos_sostenidos_requeridos: number;
  tolerancia_dias_pago_sostenido: number;
}

export const PARAMETROS_CARTERA_DEFAULT: ParametrosCarteraProducto = {
  dias_gracia_exigible: 0,
  criterio_traspaso_etapa3: 'DIAS_MORA',
  umbral_dias_etapa3: 90,
  umbral_cuotas_etapa3: 3,
  num_pagos_sostenidos_requeridos: 3,
  tolerancia_dias_pago_sostenido: 0,
};

/** Mínimo de cada parámetro entero. */
const MINIMOS: Record<Exclude<keyof ParametrosCarteraProducto, 'criterio_traspaso_etapa3'>, number> = {
  dias_gracia_exigible: 0,
  umbral_dias_etapa3: 1,
  umbral_cuotas_etapa3: 1,
  num_pagos_sostenidos_requeridos: 1,
  tolerancia_dias_pago_sostenido: 0,
};

/** Errores de captura por campo (vacío = válido). */
export function validarParametrosCartera(p: Partial<Record<keyof ParametrosCarteraProducto, unknown>>): Partial<Record<keyof ParametrosCarteraProducto, string>> {
  const errores: Partial<Record<keyof ParametrosCarteraProducto, string>> = {};
  for (const [k, min] of Object.entries(MINIMOS) as [keyof typeof MINIMOS, number][]) {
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
  return errores;
}

/**
 * Lee los parámetros guardados en el producto y completa los faltantes con los
 * defaults. Lanza si un valor capturado es inválido (no se adivina).
 */
export function normalizarParametrosCartera(raw: unknown): ParametrosCarteraProducto {
  const p = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const errores = validarParametrosCartera(p);
  const campos = Object.keys(errores);
  if (campos.length) {
    throw new CarteraEstadoError(`Parámetros de cartera inválidos: ${campos.map(k => `${k} (${errores[k as keyof typeof errores]})`).join(', ')}`);
  }
  const vacio = (v: unknown) => v === undefined || v === null || v === '';
  const out = { ...PARAMETROS_CARTERA_DEFAULT };
  for (const k of Object.keys(MINIMOS) as (keyof typeof MINIMOS)[]) if (!vacio(p[k])) out[k] = Number(p[k]);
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
  cuotas: CuotaCartera[];
}

export type EventoCartera =
  | { tipo: 'CUOTA_EXIGIBLE'; numero: number }
  | { tipo: 'CAMBIO_ETAPA'; de: EtapaRiesgo; a: EtapaRiesgo }
  | { tipo: 'TRASPASO_ETAPA3'; criterio: CriterioTraspasoEtapa3; dias_mora: number; cuotas_vencidas: number }
  | { tipo: 'INICIO_OBSERVACION' }
  | { tipo: 'PAGO_SOSTENIDO_CONTADO'; numero: number; contador: number; requeridos: number }
  | { tipo: 'PAGO_SOSTENIDO_REINICIADO'; motivo: 'PAGO_PARCIAL' | 'PAGO_TARDIO' | 'ATRASO'; numero: number; dias_atraso: number }
  | { tipo: 'REHABILITACION' };

export interface ResultadoTransicion { estado: EstadoCartera; eventos: EventoCartera[] }

/** Umbral de días de Etapa 2 (riesgo significativo). No es parámetro de este paso. */
export const DIAS_ETAPA2_DEFAULT = 31;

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
   *  - Etapa 1/2: criterio del producto → Etapa 3 / VENCIDA, contador 0
   *  - Etapa 1 ↔ 2 por días de mora (DIAS_ETAPA2_DEFAULT)
   *  - En observación: una cuota con atraso > tolerancia reinicia el contador
   */
  cierreDiario(
    actual: EstadoCartera, fechaOperativa: string, p: ParametrosCarteraProducto,
    opciones: { diasEtapa2?: number } = {},
  ): ResultadoTransicion {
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

    if (e.etapa_riesgo === 'ETAPA_3') {
      if (e.sub_estatus_cartera === 'OBSERVACION_PAGO_SOSTENIDO') {
        const tarde = e.cuotas.find(c => !pagada(c) && c.dias_atraso_cuota > p.tolerancia_dias_pago_sostenido);
        if (tarde) {
          e.contador_pago_sostenido = 0;
          e.sub_estatus_cartera = 'VENCIDA';
          eventos.push({ tipo: 'PAGO_SOSTENIDO_REINICIADO', motivo: 'ATRASO', numero: tarde.numero, dias_atraso: tarde.dias_atraso_cuota });
        }
      }
      return { estado: e, eventos };
    }

    if (cumpleCriterioEtapa3(p, e.dias_mora_maximo, consecutivas)) {
      eventos.push({ tipo: 'CAMBIO_ETAPA', de: e.etapa_riesgo, a: 'ETAPA_3' });
      eventos.push({ tipo: 'TRASPASO_ETAPA3', criterio: p.criterio_traspaso_etapa3, dias_mora: e.dias_mora_maximo, cuotas_vencidas: consecutivas });
      e.etapa_riesgo = 'ETAPA_3';
      e.sub_estatus_cartera = 'VENCIDA';
      e.contador_pago_sostenido = 0;
      return { estado: e, eventos };
    }

    const etapa: EtapaRiesgo = e.dias_mora_maximo >= (opciones.diasEtapa2 ?? DIAS_ETAPA2_DEFAULT) ? 'ETAPA_2' : 'ETAPA_1';
    if (etapa !== e.etapa_riesgo) {
      eventos.push({ tipo: 'CAMBIO_ETAPA', de: e.etapa_riesgo, a: etapa });
      e.etapa_riesgo = etapa;
    }
    e.sub_estatus_cartera = exigibles.length ? 'CON_EXIGIBLE' : 'NORMAL';
    return { estado: e, eventos };
  },

  /**
   * Pago en línea (Módulo de Pagos). Aplica `monto` a las cuotas de la más
   * antigua a la más nueva (también adelanta cuotas futuras) y evalúa:
   *  - VENCIDA y queda al corriente → OBSERVACION_PAGO_SOSTENIDO
   *  - OBSERVACION: cuenta UN pago sostenido por exhibición si liquida al 100 %
   *    la cuota en curso a tiempo (vencimiento + tolerancia) y no estaba contada;
   *    un pago parcial o tardío reinicia el contador y regresa a VENCIDA
   *  - contador = requeridos → Etapa 1 / NORMAL (REHABILITACION)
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

    if (e.etapa_riesgo !== 'ETAPA_3') {
      e.sub_estatus_cartera = alCorriente ? 'NORMAL' : 'CON_EXIGIBLE';
      return { estado: e, eventos, remanente: resto };
    }

    if (subInicial === 'VENCIDA') {
      // Las cuotas que se ponen al día no cuentan como pago sostenido.
      for (const c of liquidadas) c.contada_para_pago_sostenido = true;
      if (alCorriente) {
        e.sub_estatus_cartera = 'OBSERVACION_PAGO_SOSTENIDO';
        e.contador_pago_sostenido = 0;
        eventos.push({ tipo: 'INICIO_OBSERVACION' });
      }
      return { estado: e, eventos, remanente: resto };
    }

    // OBSERVACION_PAGO_SOSTENIDO
    const reiniciar = (motivo: 'PAGO_PARCIAL' | 'PAGO_TARDIO', c: CuotaCartera) => {
      e.contador_pago_sostenido = 0;
      e.sub_estatus_cartera = 'VENCIDA';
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
      eventos.push({ tipo: 'CAMBIO_ETAPA', de: 'ETAPA_3', a: 'ETAPA_1' });
      eventos.push({ tipo: 'REHABILITACION' });
      e.etapa_riesgo = 'ETAPA_1';
      e.sub_estatus_cartera = 'NORMAL';
    }
    return { estado: e, eventos, remanente: resto };
  },
};

/** Etapa numérica de J_CREDITO_DEVENGO_PARAM.etapa ↔ enumeración. */
export const etapaDeNumero = (n: number): EtapaRiesgo => (n >= 3 ? 'ETAPA_3' : n === 2 ? 'ETAPA_2' : 'ETAPA_1');
export const numeroDeEtapa = (e: EtapaRiesgo): 1 | 2 | 3 => (e === 'ETAPA_3' ? 3 : e === 'ETAPA_2' ? 2 : 1);
