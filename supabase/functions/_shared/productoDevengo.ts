/**
 * Parámetros fiscales y de devengo del producto (J_PRODUCTOS.data.carteraNormativa).
 *
 * Enfoque: cartera comercial y gubernamental (Estados, Municipios, Organismos
 * Descentralizados, APP). Por omisión:
 *   - IVA sobre el INTERÉS NOMINAL (IVA del día = interés nominal del día × 16 %);
 *     el interés real con UDIS queda como opción secundaria.
 *   - Convención Actual/360 (días naturales del periodo / 360), para el interés
 *     nominal y para el prorrateo diario del método de interés efectivo (TIE).
 * Sin acceso a base: lo usan la Edge Function, el Taller de Productos y las pruebas.
 */

export const TIPOS_CARTERA = ['COMERCIAL', 'COMERCIAL_GOBIERNO', 'CONSUMO', 'VIVIENDA'] as const;
export type TipoCarteraProducto = typeof TIPOS_CARTERA[number];

export const BASES_IVA = ['INTERES_NOMINAL', 'INTERES_REAL', 'EXENTO'] as const;
export type BaseIva = typeof BASES_IVA[number];

export const CONVENCIONES_PRODUCTO = ['ACT/360', 'ACT/365', '30/360'] as const;
export type ConvencionProducto = typeof CONVENCIONES_PRODUCTO[number];

export interface ParametrosDevengoProducto {
  tipo_cartera: TipoCarteraProducto;
  tipo_base_iva: BaseIva;
  convencion_dias: ConvencionProducto;
  /** Periodos iniciales sólo de intereses (gracia de capital) al generar el calendario. */
  periodos_gracia_capital: number;
}

export const PARAMETROS_DEVENGO_DEFAULT: ParametrosDevengoProducto = {
  tipo_cartera: 'COMERCIAL',
  tipo_base_iva: 'INTERES_NOMINAL',
  convencion_dias: 'ACT/360',
  periodos_gracia_capital: 0,
};

export type CampoDevengo = keyof ParametrosDevengoProducto;
export const CAMPOS_DEVENGO: CampoDevengo[] = ['tipo_cartera', 'tipo_base_iva', 'convencion_dias', 'periodos_gracia_capital'];

const vacio = (v: unknown) => v === undefined || v === null || v === '';

/** Base de IVA por omisión: vivienda exenta (LIVA 15-I); todo lo demás sobre interés nominal. */
export function baseIvaPorDefecto(tipo: TipoCarteraProducto): BaseIva {
  return tipo === 'VIVIENDA' ? 'EXENTO' : 'INTERES_NOMINAL';
}

export function validarParametrosDevengo(p: Partial<Record<CampoDevengo, unknown>>): Partial<Record<CampoDevengo, string>> {
  const e: Partial<Record<CampoDevengo, string>> = {};
  const enLista = (k: CampoDevengo, lista: readonly string[]) => {
    if (!vacio(p[k]) && !lista.includes(String(p[k]))) e[k] = `Debe ser ${lista.join(', ')}`;
  };
  enLista('tipo_cartera', TIPOS_CARTERA);
  enLista('tipo_base_iva', BASES_IVA);
  enLista('convencion_dias', CONVENCIONES_PRODUCTO);
  if (!vacio(p.periodos_gracia_capital)) {
    const n = Number(p.periodos_gracia_capital);
    if (!Number.isInteger(n) || n < 0) e.periodos_gracia_capital = 'Entero mayor o igual a 0';
  }
  return e;
}

/** Completa con los defaults (la base de IVA según el tipo de cartera). Lanza si un valor es inválido. */
export function normalizarParametrosDevengo(raw: unknown): ParametrosDevengoProducto {
  const p = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const errores = validarParametrosDevengo(p);
  const campos = Object.keys(errores);
  if (campos.length) {
    throw new Error(`Parámetros de devengo inválidos: ${campos.map(k => `${k} (${errores[k as CampoDevengo]})`).join(', ')}`);
  }
  const tipo = (vacio(p.tipo_cartera) ? PARAMETROS_DEVENGO_DEFAULT.tipo_cartera : p.tipo_cartera) as TipoCarteraProducto;
  return {
    tipo_cartera: tipo,
    tipo_base_iva: (vacio(p.tipo_base_iva) ? baseIvaPorDefecto(tipo) : p.tipo_base_iva) as BaseIva,
    convencion_dias: (vacio(p.convencion_dias) ? PARAMETROS_DEVENGO_DEFAULT.convencion_dias : p.convencion_dias) as ConvencionProducto,
    periodos_gracia_capital: vacio(p.periodos_gracia_capital) ? 0 : Number(p.periodos_gracia_capital),
  };
}
