/**
 * Escenarios de precarga para pruebas y demo (CNBV B-6 / NIF C-20, Banca de Desarrollo).
 *
 *   demo      Fecha operativa 2026-01-31. Cuatro créditos "en punto de disparo": con UN
 *             cierre (el del 31) el #1 corta mes, el #2 cruza al día 90 y el #3 (bullet)
 *             al día 30 → Etapa 3; con UN pago el #4 (Etapa 3, 2 / 3) se rehabilita.
 *   uat       Fecha operativa 2026-01-13. Créditos recién originados para recorrer el
 *             Guion UAT (casos 1 a 3) cierre por cierre.
 *   gobierno  Fecha operativa 2026-01-13. INFRA-2026-001 originado, INFRA-2026-002 en
 *             el día 89 y MUN-BULLET-003 en el día 29.
 *
 * Sólo definiciones y fechas (sin base): las usan POST /seed/demo-gobierno de la Edge
 * Function y las pruebas, para que ambas precarguen exactamente lo mismo.
 */
import type { FilaCalendario } from './devengoNormativo.ts';

// ─── Productos ──────────────────────────────────────────────────────────────

export interface ProductoSeed {
  clave: string;
  id: string;
  nombre: string;
  descripcion: string;
  sublinea: string;
  /** J_PRODUCTOS.data.carteraNormativa (devengo + criterio B-6 + reservas de ejemplo). */
  carteraNormativa: Record<string, string | number>;
  /** Subpestañas del Taller (Periodos, Matriz tasa fija, Amortizaciones), coherentes con los créditos del escenario. */
  taller: TallerSeed;
}

/** Periodo del catálogo K_PERIODS (src/app/data/mockData.ts). */
export interface PeriodoSeed { periodoId: number; descripcion: string; dias: number }

/** Renglón de la Matriz tasa fija: plazo en periodos, tasas en % anual (texto, como las guarda la UI). */
export interface RangoTasaFijaSeed {
  periodo: string;
  plazo: [min: number, max: number, def: number];
  monto: [min: number, max: number, def: number];
  tasa: [min: number, max: number, def: number];
}

export interface TallerSeed {
  periodos: PeriodoSeed[];
  matrizTasaFija: RangoTasaFijaSeed[];
  /** id del método de AMORTIZACIONES_CATALOGO marcado como predeterminado. */
  amortizacion: number;
}

/** Catálogo de la pestaña Amortizaciones (mismo que AMORTIZACIONES_DATA de ProductoForm). */
export const AMORTIZACIONES_CATALOGO = [
  { id: 1, metodo: 'Francés (Cuota Fija)', descripcion: 'Cuota constante con amortización creciente e intereses decrecientes', pagoAnticipado: true, tipoCalculo: 'Saldo Insoluto' },
  { id: 2, metodo: 'Alemán (Amortización Fija)', descripcion: 'Amortización constante con cuota decreciente', pagoAnticipado: true, tipoCalculo: 'Saldo Insoluto' },
  { id: 3, metodo: 'Americano (Bullet)', descripcion: 'Solo intereses durante el plazo, capital al vencimiento', pagoAnticipado: false, tipoCalculo: 'Monto Original' },
  { id: 4, metodo: 'Flat (Interés Global)', descripcion: 'Intereses calculados sobre monto original durante todo el plazo', pagoAnticipado: false, tipoCalculo: 'Monto Original' },
  { id: 5, metodo: 'Libre (Pagos Variables)', descripcion: 'Pagos variables acordados según flujo del acreditado', pagoAnticipado: true, tipoCalculo: 'Saldo Insoluto' },
] as const;
export const AMORT_FRANCES = 1, AMORT_ALEMAN = 2, AMORT_BULLET = 3;

const MENSUAL: PeriodoSeed = { periodoId: 5, descripcion: 'Mensual', dias: 30 };
const TRIMESTRAL: PeriodoSeed = { periodoId: 7, descripcion: 'Trimestral', dias: 90 };

const B6_PERIODICO = {
  esquema_amortizacion: 'PERIODICO_CAP_INT', dias_gracia_exigible: 0, umbral_dias_etapa2: 30,
  criterio_traspaso_etapa3: 'DIAS_MORA', umbral_dias_etapa3: 90, umbral_cuotas_etapa3: 3,
  umbral_dias_etapa3_principal: 90, umbral_dias_etapa3_intereses: 90,
  num_pagos_sostenidos_requeridos: 3, tolerancia_dias_pago_sostenido: 0,
};
const RESERVAS_EJEMPLO = { pi_etapa1: 2, pi_etapa2: 15, pi_etapa3: 100, severidad: 45 };

export const PRODUCTOS_SEED: ProductoSeed[] = [
  {
    clave: 'GOB_INFRA_LP', id: 'b6000000-0000-4000-8000-000000000001',
    nombre: 'Crédito Infraestructura Largo Plazo', sublinea: 'Crédito Gubernamental',
    descripcion: 'Crédito comercial a Estados, Municipios, Organismos Descentralizados y Proyectos APP para infraestructura.',
    carteraNormativa: {
      tipo_cartera: 'COMERCIAL_GOBIERNO', tipo_base_iva: 'INTERES_NOMINAL', convencion_dias: 'ACT/360', periodos_gracia_capital: 0,
      ...B6_PERIODICO, ...RESERVAS_EJEMPLO,
    },
    taller: {
      periodos: [MENSUAL, TRIMESTRAL],
      matrizTasaFija: [
        { periodo: 'Mensual', plazo: [12, 240, 60], monto: [1_000_000, 1_000_000_000, 10_000_000], tasa: [9, 15, 11.5] },
        { periodo: 'Trimestral', plazo: [4, 80, 20], monto: [1_000_000, 1_000_000_000, 10_000_000], tasa: [9, 15, 11.5] },
      ],
      amortizacion: AMORT_ALEMAN,
    },
  },
  {
    clave: 'GOB_CP_BULLET', id: 'b6000000-0000-4000-8000-000000000002',
    nombre: 'Financiamiento Corto Plazo Bullet Municipal', sublinea: 'Crédito Gubernamental',
    descripcion: 'Financiamiento de corto plazo a Municipios con pago único de capital e intereses al vencimiento.',
    carteraNormativa: {
      tipo_cartera: 'COMERCIAL_GOBIERNO', tipo_base_iva: 'INTERES_NOMINAL', convencion_dias: 'ACT/360', periodos_gracia_capital: 0,
      ...B6_PERIODICO, esquema_amortizacion: 'BULLET_PAGO_UNICO', umbral_dias_etapa2: 15, umbral_dias_etapa3: 30,
      umbral_cuotas_etapa3: 1, umbral_dias_etapa3_principal: 30, umbral_dias_etapa3_intereses: 30,
      ...RESERVAS_EJEMPLO,
    },
    taller: {
      periodos: [MENSUAL],
      matrizTasaFija: [{ periodo: 'Mensual', plazo: [1, 12, 6], monto: [500_000, 100_000_000, 3_000_000], tasa: [9, 15, 11.5] }],
      amortizacion: AMORT_BULLET,
    },
  },
  {
    clave: 'CRED_COM_PER', id: 'b6000000-0000-4000-8000-000000000003',
    nombre: 'Crédito Comercial Periódico', sublinea: 'Crédito Comercial',
    descripcion: 'Guion UAT — Producto A: capital e intereses periódicos, base 30/360, IVA sobre interés nominal.',
    carteraNormativa: {
      tipo_cartera: 'COMERCIAL', tipo_base_iva: 'INTERES_NOMINAL', convencion_dias: '30/360', periodos_gracia_capital: 0,
      ...B6_PERIODICO, ...RESERVAS_EJEMPLO,
    },
    taller: {
      periodos: [MENSUAL],
      matrizTasaFija: [{ periodo: 'Mensual', plazo: [3, 36, 12], monto: [50_000, 5_000_000, 100_000], tasa: [10, 18, 12] }],
      amortizacion: AMORT_FRANCES,
    },
  },
  {
    clave: 'CRED_INFRA_BULLET', id: 'b6000000-0000-4000-8000-000000000004',
    nombre: 'Crédito Estructurado Bullet', sublinea: 'Crédito Comercial',
    descripcion: 'Guion UAT — Producto B: pago único de capital e intereses, Actual/360, Etapa 3 a los 30 días.',
    carteraNormativa: {
      tipo_cartera: 'COMERCIAL', tipo_base_iva: 'INTERES_NOMINAL', convencion_dias: 'ACT/360', periodos_gracia_capital: 0,
      // Bullet: deciden los umbrales de principal e intereses (30); el de días periódico no aplica.
      ...B6_PERIODICO, esquema_amortizacion: 'BULLET_PAGO_UNICO', umbral_cuotas_etapa3: 1,
      umbral_dias_etapa3_principal: 30, umbral_dias_etapa3_intereses: 30,
      ...RESERVAS_EJEMPLO,
    },
    taller: {
      periodos: [MENSUAL],
      matrizTasaFija: [{ periodo: 'Mensual', plazo: [1, 12, 1], monto: [100_000, 50_000_000, 500_000], tasa: [10, 18, 12] }],
      amortizacion: AMORT_BULLET,
    },
  },
];

export const ID_CLIENTE_SEED = 'b6000000-0000-4000-8000-000000000010';

// ─── Créditos ───────────────────────────────────────────────────────────────

/** Pago aplicado al cierre de `fecha` (después del cierre de ese día): las cuotas indicadas al 100 %. */
export interface PagoSeed { fecha: string; cuotas: number[] }

export interface CreditoSeed {
  clave: string;
  id: string;
  producto: string;
  descripcion: string;
  fechaDesembolso: string;
  principal: number;
  tasaNominalAnual: number;
  comisionApertura: number;
  calendario: FilaCalendario[];
  pagos?: PagoSeed[];
  /** Estado al último día cerrado (fecha del escenario − 1), sin pagos posteriores. */
  esperado: { etapa: 1 | 2 | 3; mora: number; subEstatus?: string; contador?: number };
}

export interface EscenarioSeed {
  id: 'demo' | 'uat' | 'gobierno';
  titulo: string;
  /** Fecha operativa que deja la precarga: el próximo cierre es el de este día. */
  fecha: string;
  creditos: CreditoSeed[];
}

const r2 = (x: number) => Math.round((x + Number.EPSILON) * 100) / 100;

/** Mismo día del mes `k` meses después (o el último día del mes si no existe). */
export function sumarMesesIso(iso: string, k: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const total = y * 12 + (m - 1) + k;
  const yy = Math.floor(total / 12), mm = total % 12;
  const ultimo = new Date(Date.UTC(yy, mm + 1, 0)).getUTCDate();
  return `${yy}-${String(mm + 1).padStart(2, '0')}-${String(Math.min(d, ultimo)).padStart(2, '0')}`;
}

export const sumarDiasIso = (iso: string, n: number) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

/**
 * Calendario mensual de capital igual, con `gracia` periodos iniciales sólo de
 * intereses (gracia de capital). El interés lo calcula el plan con la convención.
 */
export function calendarioMensual(principal: number, cuotas: number, primera: string, gracia = 0): FilaCalendario[] {
  const conCapital = cuotas - gracia;
  const cuota = Math.floor((principal / conCapital) * 100) / 100;
  return Array.from({ length: cuotas }, (_, i) => {
    const j = i - gracia;   // índice entre las cuotas con capital
    const capital = j < 0 ? 0 : j === conCapital - 1 ? r2(principal - cuota * (conCapital - 1)) : cuota;
    return { numero: i + 1, fechaPago: sumarMesesIso(primera, i), capital };
  });
}

/** Cuota fija (francés) al `tasaMensual`: el capital de cada cuota, como el Guion UAT. */
export function calendarioCuotaFija(principal: number, meses: number, tasaMensual: number, primera: string): FilaCalendario[] {
  const cuota = r2(principal * tasaMensual / (1 - (1 + tasaMensual) ** -meses));
  let saldo = principal;
  return Array.from({ length: meses }, (_, i) => {
    const interes = r2(saldo * tasaMensual);
    const capital = i === meses - 1 ? saldo : r2(cuota - interes);
    saldo = r2(saldo - capital);
    return { numero: i + 1, fechaPago: sumarMesesIso(primera, i), capital };
  });
}

const ids = (n: number) => `b6000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

export const ESCENARIOS: EscenarioSeed[] = [
  {
    id: 'demo',
    titulo: 'Demo BANOBRAS: cuatro créditos en punto de disparo (cierre del 31-ene-2026)',
    fecha: '2026-01-31',
    creditos: [
      {
        clave: 'INFRA-2026-001', id: ids(101), producto: 'GOB_INFRA_LP',
        descripcion: '#1 Etapa 1, corte día 13: el cierre del 31 muestra el devengo con TIE, el IVA por trasladar y el corte de mes.',
        fechaDesembolso: '2026-01-13', principal: 10_000_000, tasaNominalAnual: 0.115, comisionApertura: 150_000,
        calendario: calendarioMensual(10_000_000, 60, '2026-02-13'),
        esperado: { etapa: 1, mora: 0 },
      },
      {
        clave: 'INFRA-2025-002', id: ids(201), producto: 'GOB_INFRA_LP',
        descripcion: '#2 Comercial periódico en el día 89 de mora (cuotas del 2-nov, 2-dic y 2-ene sin pagar): el cierre del 31 lo lleva al 90.',
        fechaDesembolso: '2025-10-02', principal: 5_000_000, tasaNominalAnual: 0.115, comisionApertura: 75_000,
        calendario: calendarioMensual(5_000_000, 60, '2025-11-02'),
        esperado: { etapa: 2, mora: 89 },
      },
      {
        clave: 'MUN-BULLET-003', id: ids(202), producto: 'GOB_CP_BULLET',
        descripcion: '#3 Bullet municipal vencido el 1-ene-2026, día 29 de mora: el cierre del 31 lo lleva al 30.',
        fechaDesembolso: '2025-07-05', principal: 3_000_000, tasaNominalAnual: 0.115, comisionApertura: 45_000,
        calendario: [{ numero: 1, fechaPago: '2026-01-01', capital: 3_000_000 }],
        esperado: { etapa: 2, mora: 29 },
      },
      {
        clave: 'APP-2025-004', id: ids(203), producto: 'GOB_INFRA_LP',
        descripcion: '#4 Etapa 3 en observación con 2 / 3 pagos sostenidos: el pago de la cuota del 31-ene lo rehabilita.',
        fechaDesembolso: '2024-12-31', principal: 8_000_000, tasaNominalAnual: 0.115, comisionApertura: 120_000,
        calendario: calendarioMensual(8_000_000, 24, '2025-01-31'),
        pagos: [
          // Puntual de enero a mayo; deja de pagar desde junio → Etapa 3 el 28-sep (día 90).
          ...[1, 2, 3, 4, 5].map(k => ({ fecha: sumarMesesIso('2025-01-31', k - 1), cuotas: [k] })),
          // Se pone al corriente (junio a octubre) → observación 0 / 3; noviembre y diciembre puntuales → 2 / 3.
          { fecha: '2025-11-20', cuotas: [6, 7, 8, 9, 10] },
          { fecha: '2025-11-30', cuotas: [11] },
          { fecha: '2025-12-31', cuotas: [12] },
        ],
        esperado: { etapa: 3, mora: 0, subEstatus: 'OBSERVACION_PAGO_SOSTENIDO', contador: 2 },
      },
    ],
  },
  {
    id: 'uat',
    titulo: 'Guion UAT: créditos recién originados el 13-ene-2026',
    fecha: '2026-01-13',
    creditos: [
      {
        clave: 'UAT-C1-COMPER', id: ids(301), producto: 'CRED_COM_PER',
        descripcion: 'Caso 1: $100,000 a 3 meses, 12 %, 30/360, comisión 2 %; cortes 13-feb, 13-mar y 13-abr.',
        fechaDesembolso: '2026-01-13', principal: 100_000, tasaNominalAnual: 0.12, comisionApertura: 2_000,
        calendario: calendarioCuotaFija(100_000, 3, 0.01, '2026-02-13'),
        esperado: { etapa: 1, mora: 0 },
      },
      {
        clave: 'UAT-C2-COMPER12', id: ids(302), producto: 'CRED_COM_PER',
        descripcion: 'Caso 2: mismas condiciones a 12 meses (con 3 meses no quedan cuotas para el pago sostenido).',
        fechaDesembolso: '2026-01-13', principal: 100_000, tasaNominalAnual: 0.12, comisionApertura: 2_000,
        calendario: calendarioCuotaFija(100_000, 12, 0.01, '2026-02-13'),
        esperado: { etapa: 1, mora: 0 },
      },
      {
        clave: 'UAT-C3-BULLET', id: ids(303), producto: 'CRED_INFRA_BULLET',
        descripcion: 'Caso 3: $500,000 bullet a 1 mes (vence 13-feb), 12 %, Actual/360.',
        fechaDesembolso: '2026-01-13', principal: 500_000, tasaNominalAnual: 0.12, comisionApertura: 0,
        calendario: [{ numero: 1, fechaPago: '2026-02-13', capital: 500_000 }],
        esperado: { etapa: 1, mora: 0 },
      },
    ],
  },
  {
    id: 'gobierno',
    titulo: 'Cartera gubernamental al 13-ene-2026',
    fecha: '2026-01-13',
    creditos: [
      {
        clave: 'INFRA-2026-001', id: ids(101), producto: 'GOB_INFRA_LP',
        descripcion: 'Originado hoy: devengo diario con TIE y corte cruzado al cierre del 31 de enero.',
        fechaDesembolso: '2026-01-13', principal: 10_000_000, tasaNominalAnual: 0.115, comisionApertura: 150_000,
        calendario: calendarioMensual(10_000_000, 60, '2026-02-13'),
        esperado: { etapa: 1, mora: 0 },
      },
      {
        clave: 'INFRA-2026-002', id: ids(102), producto: 'GOB_INFRA_LP',
        descripcion: 'Día 89 de mora (cuotas del 15-oct, 15-nov y 15-dic sin pagar): el cierre del 13 lo lleva al día 90.',
        fechaDesembolso: '2025-09-15', principal: 5_000_000, tasaNominalAnual: 0.115, comisionApertura: 75_000,
        calendario: calendarioMensual(5_000_000, 60, '2025-10-15'),
        esperado: { etapa: 2, mora: 89 },
      },
      {
        clave: 'MUN-BULLET-003', id: ids(103), producto: 'GOB_CP_BULLET',
        descripcion: 'Bullet vencido el 14-dic-2025, día 29 de mora: el cierre del 13 lo lleva al día 30.',
        fechaDesembolso: '2025-06-17', principal: 3_000_000, tasaNominalAnual: 0.115, comisionApertura: 45_000,
        calendario: [{ numero: 1, fechaPago: '2025-12-14', capital: 3_000_000 }],
        esperado: { etapa: 2, mora: 29 },
      },
    ],
  },
];

export const escenario = (id: string) => ESCENARIOS.find(e => e.id === id);

const tasaTexto = (x: number) => x.toFixed(2);

/** Prelación de cargos de los productos de prueba (pestaña Prelación del Taller). */
const PRELACION_SEED = [
  { id: 1, productId: 1, ordenAplicacion: '1', productosCargos: 'Interés' },
  { id: 2, productId: 1, ordenAplicacion: '2', productosCargos: 'IVA Interés' },
  { id: 3, productId: 1, ordenAplicacion: '3', productosCargos: 'Capital' },
];

/**
 * Nodos de J_PRODUCTOS.data de las subpestañas Default, Periodos, Matriz tasa fija y
 * Amortizaciones, en el formato que guarda ProductoForm (Motor Contable y Cartera
 * normativa los escribe la precarga aparte).
 */
export function datosTallerProducto(p: ProductoSeed) {
  const baseCalculo = String(p.carteraNormativa.convencion_dias) === 'ACT/365' ? '365' : '360';
  return {
    nombre: p.nombre, nombreProducto: p.nombre, claveProducto: p.clave, descripcion: p.descripcion,
    lineaProducto: 'Crédito', sublinea: p.sublinea, sucursal: 'Ciudad de México', estatus: 'Activo',
    // Prelación de cargos del pago (pestaña Prelación): interés, IVA del interés y capital.
    // El Taller la lee de `prelacion` y la guarda en `prelacionCargos`: se llenan las dos.
    prelacion: PRELACION_SEED,
    prelacionCargos: PRELACION_SEED,
    default: {
      clave: p.clave, nombre: p.nombre, descripcion: p.descripcion, lineaProducto: 'Crédito', sublinea: p.sublinea,
      sucursal: 'Ciudad de México', estatus: 'Activo', moneda: 'MXN', cat: null, baseCalculo, tipoTasa: 'Fija',
      aplicaInteresMoratorio: false, descuentoNomina: false, usuarioRegistro: 'seedDemoGobierno', puestoTrabajo: '',
    },
    periodos: p.taller.periodos.map((x, i) => ({ id: i + 1, ...x })),
    matrizTasaFija: p.taller.matrizTasaFija.map((m, i) => ({
      id: i + 1, productId: 1, periodo: m.periodo,
      plazoMinimo: m.plazo[0], plazoMaximo: m.plazo[1], plazoDefault: m.plazo[2],
      montoMinimo: m.monto[0], montoMaximo: m.monto[1], montoDefault: m.monto[2],
      tasaMinima: tasaTexto(m.tasa[0]), tasaMaxima: tasaTexto(m.tasa[1]), tasaDefault: tasaTexto(m.tasa[2]),
    })),
    amortizaciones: AMORTIZACIONES_CATALOGO.map(a => ({ ...a, predeterminado: a.id === p.taller.amortizacion })),
  };
}

/** Plazo del crédito en meses: número de cuotas, o meses hasta el vencimiento si es pago único. */
export function plazoMeses(c: CreditoSeed): number {
  if (c.calendario.length > 1) return c.calendario.length;
  const [y0, m0, d0] = c.fechaDesembolso.split('-').map(Number);
  const [y1, m1, d1] = c.calendario[0].fechaPago.split('-').map(Number);
  return Math.max(1, (y1 - y0) * 12 + (m1 - m0) + (d1 > d0 ? 1 : 0));
}
export const productoSeed = (clave: string) => PRODUCTOS_SEED.find(p => p.clave === clave)!;

/**
 * Fechas de "puesta al día" de un crédito hasta `hasta` (inclusive): cada
 * vencimiento, el día en que la cuota se vuelve exigible, los días en que alcanza
 * los umbrales de Etapa 2 y 3 (`umbrales`, en días de mora), cada fecha de pago y
 * cada fin de mes. Cerrar en esas
 * fechas deja la misma etapa, mora y contabilidad que cerrar día por día, con
 * muchas menos transacciones (el devengo de cada tramo se registra día por día).
 */
export function fechasPuestaAlDia(c: CreditoSeed, hasta: string, umbrales: number[]): string[] {
  const f = new Set<string>([hasta]);
  for (const q of c.calendario) {
    for (const d of [0, 1, ...umbrales]) f.add(sumarDiasIso(q.fechaPago, d));
  }
  for (const p of c.pagos ?? []) f.add(p.fecha);
  for (let m = c.fechaDesembolso.slice(0, 7) + '-01'; m <= hasta; m = sumarMesesIso(m, 1)) {
    f.add(sumarDiasIso(sumarMesesIso(m, 1), -1));
  }
  return [...f].filter(x => x > c.fechaDesembolso && x <= hasta).sort();
}

/** Umbrales en días de mora que cambian la etapa (para fechasPuestaAlDia). */
export const umbralesDe = (pc: { umbral_dias_etapa2: number; umbral_dias_etapa3: number; umbral_dias_etapa3_principal: number; umbral_dias_etapa3_intereses: number }) =>
  [...new Set([pc.umbral_dias_etapa2, pc.umbral_dias_etapa3, pc.umbral_dias_etapa3_principal, pc.umbral_dias_etapa3_intereses])];
