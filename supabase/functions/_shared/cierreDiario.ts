/**
 * Cierre Diario (EOD) — reglas puras: candado de conciliación, resumen del
 * cierre y folios. Sin acceso a base: lo usan la Edge Function y las pruebas.
 */
import { CTA, EVT } from './polizasDevengo.ts';

const r2 = (x: number) => Math.round((x + Number.EPSILON) * 100) / 100;

// ─── Candado de conciliación ────────────────────────────────────────────────

/** Saldos del auxiliar de cartera (J_CREDITO_DEVENGO_PARAM + J_BOLSA_IVA). */
export interface SaldosAuxiliar {
  interesDevengado: number;     // Σ (interes_devengado_no_cobrado − interes_exigible): lo no exigible aún
  comisionDiferida: number;     // Σ (comision_diferida_neta − comision_amortizada_acum)
  ivaPorTrasladar: number;      // Σ bolsa INTERES.iva_devengado_no_cobrado
  carteraExigible?: number;     // Σ (capital_exigible + interes_exigible)
  estimacionPreventiva?: number; // Σ reserva_constituida
}

/** Movimientos del mayor por cuenta (sólo pólizas generadas desde el auxiliar). */
export interface SaldoCuentaGL { gl_account: string; debe: number; haber: number }

export type Naturaleza = 'DEUDORA' | 'ACREEDORA';

export interface RubroConciliacion {
  rubro: string;
  cuentas: string[];
  naturaleza: Naturaleza;
  auxiliar: number;
  contabilidad: number;
  diferencia: number;
}

export interface Conciliacion { cuadra: boolean; diferenciaTotal: number; rubros: RubroConciliacion[] }

const RUBROS: { rubro: string; cuentas: string[]; naturaleza: Naturaleza; aux: keyof SaldosAuxiliar }[] = [
  { rubro: 'Intereses devengados no cobrados', cuentas: [CTA.INT_DEV_E1, CTA.INT_DEV_E2, CTA.INT_DEV_E3], naturaleza: 'DEUDORA', aux: 'interesDevengado' },
  { rubro: 'Comisiones cobradas por anticipado (diferidas)', cuentas: [CTA.COMISION_ANTICIPADA_E1, CTA.COMISION_ANTICIPADA_E2, CTA.COMISION_ANTICIPADA_E3], naturaleza: 'ACREEDORA', aux: 'comisionDiferida' },
  { rubro: 'IVA devengado por trasladar', cuentas: [CTA.IVA_POR_TRASLADAR], naturaleza: 'ACREEDORA', aux: 'ivaPorTrasladar' },
  // Contrapartida del IVA por trasladar: también debe cuadrar con la bolsa.
  { rubro: 'Deudores por IVA devengado', cuentas: [CTA.DEUDORES_IVA_E1, CTA.DEUDORES_IVA_E2, CTA.DEUDORES_IVA_E3], naturaleza: 'DEUDORA', aux: 'ivaPorTrasladar' },
  // EVT_CR_EXIGIBLE saca capital e interés de sus cuentas: lo exigible se concilia aparte.
  { rubro: 'Cartera vigente exigible', cuentas: [CTA.CARTERA_EXIGIBLE_E1, CTA.CARTERA_EXIGIBLE_E2], naturaleza: 'DEUDORA', aux: 'carteraExigible' },
  // EVT_CR_RESERVA: la estimación complementaria debe igualar la suma de reservas constituidas.
  { rubro: 'Estimación preventiva para riesgos crediticios', cuentas: [CTA.ESTIMACION_PREVENTIVA], naturaleza: 'ACREEDORA', aux: 'estimacionPreventiva' },
];

/** Cuentas cuyo saldo consulta el candado. */
export const CUENTAS_CONCILIACION: string[] = [...new Set(RUBROS.flatMap(r => r.cuentas))];

/** Compara al centavo el auxiliar contra el mayor. Cuadra sólo con diferencia $0.00 en cada rubro. */
export function conciliar(aux: SaldosAuxiliar, gl: SaldoCuentaGL[]): Conciliacion {
  const rubros = RUBROS.map(r => {
    const movs = gl.filter(g => r.cuentas.includes(g.gl_account));
    const debe = movs.reduce((s, g) => s + Number(g.debe || 0), 0);
    const haber = movs.reduce((s, g) => s + Number(g.haber || 0), 0);
    const contabilidad = r2(r.naturaleza === 'DEUDORA' ? debe - haber : haber - debe);
    const auxiliar = r2(aux[r.aux] ?? 0);
    return { rubro: r.rubro, cuentas: r.cuentas, naturaleza: r.naturaleza, auxiliar, contabilidad, diferencia: r2(auxiliar - contabilidad) };
  });
  const diferenciaTotal = r2(rubros.reduce((s, r) => s + Math.abs(r.diferencia), 0));
  return { cuadra: rubros.every(r => r.diferencia === 0), diferenciaTotal, rubros };
}

// ─── Resumen del cierre ─────────────────────────────────────────────────────

/** Lo que devuelve el cierre de un crédito. */
export interface ResultadoCredito {
  credito_id: string;
  dias: number;
  etapa_anterior?: number;
  etapa?: number;
  dias_mora?: number;
  interes_nominal?: number;          // en balance
  interes_cuentas_orden?: number;
  amortizacion_comision?: number;
  iva_balance?: number;
  iva_cuentas_orden?: number;
  /** Cuotas que hoy pasaron a exigible (saldo pendiente de cada una). */
  exigibles?: CuotaExigible[];
  /** Criterio del producto que disparó el traspaso a Etapa 3. */
  criterio_e3?: { criterio: string; cuotas_vencidas: number; dias_mora_principal?: number; dias_mora_intereses?: number };
  /** Etiquetas del crédito para el panel: BULLET (pago único) y REESTRUCTURADO. */
  etiquetas?: EtiquetaCredito[];
}

export type EtiquetaCredito = 'BULLET' | 'REESTRUCTURADO';

/**
 * Cuota que pasó hoy a exigible. `monto` y `pendiente`: lo que debe el cliente (capital + interés + IVA);
 * `capital`/`interes`: lo que EVT_CR_EXIGIBLE reclasifica (el IVA ya está en su cuenta por cobrar desde el devengo).
 */
export interface CuotaExigible {
  numero: number; monto: number; capital: number; interes: number; dias_atraso: number;
  pendiente?: DesgloseExigible;
}

export interface DesgloseExigible { capital: number; interes: number; iva: number }

export interface ResumenCierre {
  creditosProcesados: number;
  interesNominal: number;
  interesCuentasOrden: number;
  amortizacionComision: number;
  ivaDevengado: number;
  ivaCuentasOrden: number;
  traspasosE3: {
    credito_id: string; dias_mora: number; etapa_anterior: number; criterio: string | null; cuotas_vencidas: number | null;
    dias_mora_principal: number | null; dias_mora_intereses: number | null; etiquetas: EtiquetaCredito[];
  }[];
  /** Créditos que hoy migraron de Etapa 1 a Etapa 2. */
  traspasosE2: { credito_id: string; dias_mora: number; etiquetas: EtiquetaCredito[] }[];
  exigibles: ResumenExigibles;
}

/** Cuotas que pasaron hoy a exigible. `capital`/`interes`: lo reclasificado con EVT_CR_EXIGIBLE. */
export interface ResumenExigibles {
  cuotas: number;
  contratos: number;
  monto: number;
  /** `monto` por concepto (lo que paga el cliente). */
  desglose: DesgloseExigible;
  /** Lo que reclasifica la póliza EVT_CR_EXIGIBLE (capital + interés; sin IVA). */
  reclasificado: { capital: number; interes: number; total: number };
  detalle: ({ credito_id: string } & CuotaExigible)[];
}

/** Máximo de cuotas exigibles que se guardan en el detalle del cierre. */
export const MAX_DETALLE_EXIGIBLES = 50;

export function resumirCierre(res: ResultadoCredito[]): ResumenCierre {
  // Cerrado hoy: devengó o se evaluó su etapa. Un bullet ya vencido no devenga
  // (su plan terminó) pero sí cambia de etapa: debe contar y alertar.
  const procesados = res.filter(r => r.dias > 0 || r.etapa !== undefined);
  const suma = (k: keyof ResultadoCredito) => r2(procesados.reduce((s, r) => s + Number(r[k] || 0), 0));
  return {
    creditosProcesados: procesados.length,
    interesNominal: suma('interes_nominal'),
    interesCuentasOrden: suma('interes_cuentas_orden'),
    amortizacionComision: suma('amortizacion_comision'),
    ivaDevengado: suma('iva_balance'),
    ivaCuentasOrden: suma('iva_cuentas_orden'),
    traspasosE3: procesados
      .filter(r => (r.etapa_anterior ?? 1) < 3 && r.etapa === 3)
      .map(r => ({
        credito_id: r.credito_id, dias_mora: r.dias_mora ?? 0, etapa_anterior: r.etapa_anterior ?? 1,
        criterio: r.criterio_e3?.criterio ?? null, cuotas_vencidas: r.criterio_e3?.cuotas_vencidas ?? null,
        dias_mora_principal: r.criterio_e3?.dias_mora_principal ?? null, dias_mora_intereses: r.criterio_e3?.dias_mora_intereses ?? null,
        etiquetas: r.etiquetas ?? [],
      })),
    traspasosE2: procesados
      .filter(r => (r.etapa_anterior ?? 1) === 1 && r.etapa === 2)
      .map(r => ({ credito_id: r.credito_id, dias_mora: r.dias_mora ?? 0, etiquetas: r.etiquetas ?? [] })),
    exigibles: resumirExigibles(res),
  };
}

function resumirExigibles(res: ResultadoCredito[]): ResumenExigibles {
  const detalle = res.flatMap(r => (r.exigibles ?? []).map(e => ({ credito_id: r.credito_id, ...e })));
  const suma = (f: (d: CuotaExigible) => number) => r2(detalle.reduce((s, d) => s + f(d), 0));
  const capital = suma(d => d.capital), interes = suma(d => d.interes);
  return {
    cuotas: detalle.length,
    contratos: new Set(detalle.map(d => d.credito_id)).size,
    monto: suma(d => d.monto),
    desglose: {
      capital: suma(d => d.pendiente?.capital ?? d.capital),
      interes: suma(d => d.pendiente?.interes ?? d.interes),
      iva: suma(d => d.pendiente?.iva ?? r2(d.monto - d.capital - d.interes)),
    },
    reclasificado: { capital, interes, total: r2(capital + interes) },
    detalle: [...detalle].sort((a, b) => b.monto - a.monto).slice(0, MAX_DETALLE_EXIGIBLES),
  };
}

/** Eventos que dispara el EOD (los demás son en línea). */
export const EVENTOS_EOD: string[] = [EVT.DEV_EOD, EVT.EXIGIBLE, EVT.TRASP_E2, EVT.TRASP_E3, EVT.DEV_E3_ORD];

/** Folio de la póliza n (1..) del cierre: EOD-20261217-001. */
export const folioEod = (fecha: string, n: number) => `EOD-${fecha.split('-').join('')}-${String(n).padStart(3, '0')}`;
