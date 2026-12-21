/**
 * Estimaciones preventivas para riesgos crediticios (CNBV B-6 / NIIF 9), nivel
 * simplificado: Reserva = PI(etapa) × SP × EI.
 *
 *   EI (exposición al incumplimiento) = saldo de capital + interés devengado no cobrado en balance.
 *   PI (probabilidad de incumplimiento) = parámetro del producto por etapa; Etapa 3 = 100 %.
 *   SP (severidad de la pérdida) = parámetro del producto.
 *   En Etapa 3 el interés devengado no cobrado se reserva al 100 % (no por PI × SP).
 *
 * Los porcentajes de PI y SP son VALORES DE EJEMPLO configurables por producto
 * (J_PRODUCTOS.data.carteraNormativa): no salen de una metodología calibrada.
 * Sin acceso a base: lo usan la Edge Function, el Taller de Productos y las pruebas.
 */

export interface ParametrosReserva {
  /** Probabilidad de incumplimiento por etapa, en % (0-100). */
  pi_etapa1: number;
  pi_etapa2: number;
  pi_etapa3: number;
  /** Severidad de la pérdida, en % (0-100). */
  severidad: number;
}

export const PARAMETROS_RESERVA_DEFAULT: ParametrosReserva = {
  pi_etapa1: 2,
  pi_etapa2: 15,
  pi_etapa3: 100,
  severidad: 45,
};

export const CAMPOS_RESERVA = ['pi_etapa1', 'pi_etapa2', 'pi_etapa3', 'severidad'] as const;
export type CampoReserva = typeof CAMPOS_RESERVA[number];

const vacio = (v: unknown) => v === undefined || v === null || v === '';
const r2 = (x: number) => Math.round((x + Number.EPSILON) * 100) / 100;

/** Errores de captura por campo (vacío = toma el default). */
export function validarParametrosReserva(p: Partial<Record<CampoReserva, unknown>>): Partial<Record<CampoReserva, string>> {
  const errores: Partial<Record<CampoReserva, string>> = {};
  for (const k of CAMPOS_RESERVA) {
    const v = p[k];
    if (vacio(v)) continue;
    const num = Number(v);
    if (!Number.isFinite(num)) errores[k] = 'Debe ser un número';
    else if (num < 0 || num > 100) errores[k] = 'Entre 0 y 100 %';
  }
  if (!errores.pi_etapa1 && !errores.pi_etapa2 && !vacio(p.pi_etapa1) && !vacio(p.pi_etapa2)
    && Number(p.pi_etapa1) > Number(p.pi_etapa2)) {
    errores.pi_etapa2 = 'No puede ser menor que la PI de Etapa 1';
  }
  return errores;
}

/** Completa con los defaults. Lanza si un valor capturado es inválido. */
export function normalizarParametrosReserva(raw: unknown): ParametrosReserva {
  const p = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const errores = validarParametrosReserva(p);
  const campos = Object.keys(errores);
  if (campos.length) {
    throw new Error(`Parámetros de reservas inválidos: ${campos.map(k => `${k} (${errores[k as CampoReserva]})`).join(', ')}`);
  }
  const out = { ...PARAMETROS_RESERVA_DEFAULT };
  for (const k of CAMPOS_RESERVA) if (!vacio(p[k])) out[k] = Number(p[k]);
  return out;
}

export interface ExposicionCredito {
  etapa: number;
  /** Saldo insoluto de capital (incluye lo exigible). */
  capital: number;
  /** Interés devengado no cobrado en balance (no el de cuentas de orden). */
  interesDevengado: number;
  /** false si el crédito ya no está ACTIVO: la reserva se libera completa. */
  activo?: boolean;
}

export interface CalculoReserva {
  etapa: number;
  pi: number;          // %
  severidad: number;   // %
  ei: number;
  reservaCapital: number;
  reservaInteres: number;
  reserva: number;
}

export function piDeEtapa(etapa: number, p: ParametrosReserva): number {
  return etapa >= 3 ? p.pi_etapa3 : etapa === 2 ? p.pi_etapa2 : p.pi_etapa1;
}

/** Reserva requerida de un crédito al cierre. */
export function calcularReserva(x: ExposicionCredito, p: ParametrosReserva): CalculoReserva {
  const pi = piDeEtapa(x.etapa, p);
  const capital = x.activo === false ? 0 : Math.max(0, x.capital);
  const interes = x.activo === false ? 0 : Math.max(0, x.interesDevengado);
  const factor = (pi / 100) * (p.severidad / 100);
  const reservaCapital = r2(capital * factor);
  // Etapa 3: el interés devengado no cobrado se estima al 100 %.
  const reservaInteres = r2(x.etapa >= 3 ? interes : interes * factor);
  return {
    etapa: x.etapa, pi, severidad: p.severidad, ei: r2(capital + interes),
    reservaCapital, reservaInteres, reserva: r2(reservaCapital + reservaInteres),
  };
}

/**
 * Ajuste a registrar: positivo = constitución (cargo a resultados, abono a la
 * estimación); negativo = liberación (al revés).
 */
export function ajusteReserva(constituida: number, requerida: number): number {
  return r2(requerida - constituida);
}
