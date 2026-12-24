/**
 * polizasDevengo — Eventos contables del crédito y adaptador al Motor Contable.
 *
 * Cálculo puro (sin base de datos), compartido por la Edge Function
 * `devengo-normativo` y las pruebas de Vitest.
 *
 * ── Cómo encaja con el Motor Contable existente ─────────────────────────────
 * Cada fila de `J_PRODUCTOS.data.motorContable` es UN par contable:
 *   { evento:{id,codigo,evento}, componente:{id,codigo,nombre},
 *     debito:{id,cuenta_gl,nombre}, credito:{id,cuenta_gl,nombre} }
 * Por eso cada asiento de varias patas se descompone en pares que cuadran
 * solos. Ejemplo, EVT_CR_ORIG: el abono neto a Bancos (Principal − Comisión −
 * IVA) sale de sumar tres pares:
 *   Cartera E1 / Bancos (principal) + Bancos / Comisiones anticipadas (comisión)
 *   + Bancos / IVA trasladado cobrado (IVA comisión).
 *
 * ── Dos niveles ─────────────────────────────────────────────────────────────
 * Auxiliar (J_AUXILIAR_CONTABLE): un renglón por crédito, día, evento y componente.
 * Mayor (J_GL_JOURNAL_*): una póliza por Fecha operativa + Producto + Moneda +
 * Etapa + Evento, con el monto de cada componente sumado.
 *
 * ── Etapa 2 ──────────────────────────────────────────────────────────────────
 * La plantilla de los eventos ordinarios (devengo, exigible, cobro, prepago,
 * traspaso a Etapa 3) se configura UNA vez con cuentas de Etapa 1. Cuando el
 * grupo es de Etapa 2, `construirPoliza` sustituye cada cuenta de Etapa 1 por
 * su par de Etapa 2 (CUENTA_ETAPA2): el devengo sigue en balance y resultados
 * (B-6), pero los saldos se reportan en Etapa 2 (R04, reservas).
 * EVT_CR_TRASP_E2 y EVT_CR_REGRESO_E2_E1 nombran ambas etapas y no se sustituyen.
 *
 * Los códigos de cuenta son una propuesta: ajústelos al catálogo institucional
 * antes de sembrar. El resto del sistema sólo depende de los códigos de evento
 * y componente.
 */

// ─── Catálogo de cuentas ────────────────────────────────────────────────────

export interface CuentaSeed { cuenta_gl: string; nombre: string }

export const CTA = {
  BANCOS: '1101-01',
  CARTERA_E1: '1301-01',
  INT_DEV_E1: '1301-02',
  DEUDORES_IVA_E1: '1301-03',
  CARTERA_EXIGIBLE_E1: '1301-04',
  CARTERA_E2: '1302-01',
  INT_DEV_E2: '1302-02',
  DEUDORES_IVA_E2: '1302-03',
  CARTERA_EXIGIBLE_E2: '1302-04',
  CARTERA_E3: '1303-01',
  INT_DEV_E3: '1303-02',
  DEUDORES_IVA_E3: '1303-03',
  IVA_POR_TRASLADAR: '2302-01',
  IVA_TRASLADADO_COBRADO: '2302-02',
  COMISION_ANTICIPADA_E1: '2901-01',
  COMISION_ANTICIPADA_E2: '2901-02',
  COMISION_ANTICIPADA_E3: '2901-03',
  INGRESO_INTERESES: '5101-01',
  INGRESO_ACELERACION: '5101-02',
  CO_INTERESES_E3: '7101-01',
  CO_IVA_E3: '7101-02',
  CO_CONTRACUENTA_E3: '7199-01',
  ESTIMACION_PREVENTIVA: '1399-01',
  GASTO_ESTIMACION: '5401-01',
} as const;

export const CUENTAS: CuentaSeed[] = [
  { cuenta_gl: CTA.BANCOS, nombre: 'Bancos / Captación (Cuenta Cliente)' },
  { cuenta_gl: CTA.CARTERA_E1, nombre: 'Cartera de Crédito Vigente por Vencer Etapa 1' },
  { cuenta_gl: CTA.INT_DEV_E1, nombre: 'Intereses Devengados no Cobrados Etapa 1' },
  { cuenta_gl: CTA.DEUDORES_IVA_E1, nombre: 'Deudores por IVA Devengado de Intereses Etapa 1' },
  { cuenta_gl: CTA.CARTERA_EXIGIBLE_E1, nombre: 'Cartera de Crédito Vigente Exigible Etapa 1' },
  { cuenta_gl: CTA.CARTERA_E2, nombre: 'Cartera de Crédito Vigente por Vencer Etapa 2' },
  { cuenta_gl: CTA.INT_DEV_E2, nombre: 'Intereses Devengados no Cobrados Etapa 2' },
  { cuenta_gl: CTA.DEUDORES_IVA_E2, nombre: 'Deudores por IVA Devengado de Intereses Etapa 2' },
  { cuenta_gl: CTA.CARTERA_EXIGIBLE_E2, nombre: 'Cartera de Crédito Vigente Exigible Etapa 2' },
  { cuenta_gl: CTA.CARTERA_E3, nombre: 'Cartera de Crédito Etapa 3' },
  { cuenta_gl: CTA.INT_DEV_E3, nombre: 'Intereses Devengados no Cobrados Etapa 3' },
  { cuenta_gl: CTA.DEUDORES_IVA_E3, nombre: 'Deudores por IVA Devengado de Intereses Etapa 3' },
  { cuenta_gl: CTA.IVA_POR_TRASLADAR, nombre: 'IVA Devengado por Trasladar (Pendiente de Cobro)' },
  { cuenta_gl: CTA.IVA_TRASLADADO_COBRADO, nombre: 'IVA Trasladado Cobrado (Exigible SAT)' },
  { cuenta_gl: CTA.COMISION_ANTICIPADA_E1, nombre: 'Comisiones Cobradas por Anticipado Etapa 1' },
  { cuenta_gl: CTA.COMISION_ANTICIPADA_E2, nombre: 'Comisiones Cobradas por Anticipado Etapa 2' },
  { cuenta_gl: CTA.COMISION_ANTICIPADA_E3, nombre: 'Comisiones Cobradas por Anticipado Etapa 3' },
  { cuenta_gl: CTA.INGRESO_INTERESES, nombre: 'Ingresos por Intereses de Cartera' },
  { cuenta_gl: CTA.INGRESO_ACELERACION, nombre: 'Ingresos por Intereses - Aceleración de Comisiones' },
  { cuenta_gl: CTA.CO_INTERESES_E3, nombre: 'Cuentas de Orden - Intereses Devengados Cartera Etapa 3' },
  { cuenta_gl: CTA.CO_IVA_E3, nombre: 'Cuentas de Orden - IVA de Intereses Cartera Etapa 3' },
  { cuenta_gl: CTA.CO_CONTRACUENTA_E3, nombre: 'Cuentas de Orden - Contracuenta Intereses e IVA Etapa 3' },
  { cuenta_gl: CTA.ESTIMACION_PREVENTIVA, nombre: 'Estimación Preventiva para Riesgos Crediticios (Complementaria de Cartera)' },
  { cuenta_gl: CTA.GASTO_ESTIMACION, nombre: 'Estimación Preventiva para Riesgos Crediticios (Resultados)' },
];

// ─── Eventos ────────────────────────────────────────────────────────────────

export const EVT = {
  ORIG: 'EVT_CR_ORIG',
  DEV_EOD: 'EVT_CR_DEV_EOD',
  PAGO_ORD: 'EVT_CR_PAGO_ORD',
  PREPAGO: 'EVT_CR_PREPAGO',
  TRASP_E3: 'EVT_CR_TRASP_E3',
  DEV_E3_ORD: 'EVT_CR_DEV_E3_ORD',
  REHAB_E1: 'EVT_CR_REHAB_E1',
  PAGO_E3: 'EVT_CR_PAGO_E3',
  EXIGIBLE: 'EVT_CR_EXIGIBLE',
  PREPAGO_E3: 'EVT_CR_PREPAGO_E3',
  TRASP_E2: 'EVT_CR_TRASP_E2',
  REGRESO_E2_E1: 'EVT_CR_REGRESO_E2_E1',
  RESERVA: 'EVT_CR_RESERVA',
} as const;
export type CodigoEvento = typeof EVT[keyof typeof EVT];

export interface EventoSeed { codigo: CodigoEvento; evento: string; disparador: 'EN_LINEA' | 'BATCH_EOD' }

export const EVENTOS: EventoSeed[] = [
  { codigo: EVT.ORIG, evento: 'Originación y Desembolso de Crédito', disparador: 'EN_LINEA' },
  { codigo: EVT.DEV_EOD, evento: 'Devengo Diario Ordinario de Intereses', disparador: 'BATCH_EOD' },
  { codigo: EVT.PAGO_ORD, evento: 'Cobro de Cuota Ordinaria', disparador: 'EN_LINEA' },
  { codigo: EVT.PREPAGO, evento: 'Liquidación Total Anticipada', disparador: 'EN_LINEA' },
  { codigo: EVT.TRASP_E3, evento: 'Traspaso a Etapa 3 (Cartera Vencida)', disparador: 'BATCH_EOD' },
  { codigo: EVT.DEV_E3_ORD, evento: 'Devengo en Etapa 3 - Cuentas de Orden', disparador: 'BATCH_EOD' },
  { codigo: EVT.REHAB_E1, evento: 'Rehabilitación de Etapa 3 a Etapa 1 (Pago Sostenido)', disparador: 'EN_LINEA' },
  { codigo: EVT.PAGO_E3, evento: 'Cobro de Crédito en Etapa 3', disparador: 'EN_LINEA' },
  { codigo: EVT.EXIGIBLE, evento: 'Traspaso de Cuota a Cartera Vigente Exigible', disparador: 'BATCH_EOD' },
  { codigo: EVT.PREPAGO_E3, evento: 'Liquidación Total en Etapa 3', disparador: 'EN_LINEA' },
  { codigo: EVT.TRASP_E2, evento: 'Traspaso de Etapa 1 a Etapa 2 (Incremento Significativo de Riesgo)', disparador: 'BATCH_EOD' },
  { codigo: EVT.REGRESO_E2_E1, evento: 'Normalización de Etapa 2 a Etapa 1', disparador: 'EN_LINEA' },
  { codigo: EVT.RESERVA, evento: 'Constitución / Liberación de Estimaciones Preventivas', disparador: 'BATCH_EOD' },
];

// ─── Componentes ────────────────────────────────────────────────────────────

export const CMP = {
  CAPITAL_DESEMBOLSO: 'CR_CAPITAL_DESEMBOLSO',
  COMISION_APERTURA: 'CR_COMISION_APERTURA',
  IVA_COMISION_APERTURA: 'CR_IVA_COMISION_APERTURA',
  COSTOS_DIRECTOS: 'CR_COSTOS_DIRECTOS',
  INT_NOMINAL_DEV: 'CR_INT_NOMINAL_DEV',
  AMORT_COMISION: 'CR_AMORT_COMISION',
  IVA_INT_DEV: 'CR_IVA_INT_DEV',
  CAPITAL_COBRO: 'CR_CAPITAL_COBRO',
  INT_COBRO: 'CR_INT_COBRO',
  IVA_INT_COBRO: 'CR_IVA_INT_COBRO',
  IVA_RECLASIF_COBRO: 'CR_IVA_RECLASIF_COBRO',
  ACELERACION_COMISION: 'CR_ACELERACION_COMISION',
  TRASP_CAPITAL: 'CR_TRASP_CAPITAL',
  TRASP_INT_DEV: 'CR_TRASP_INT_DEV',
  TRASP_IVA_DEV: 'CR_TRASP_IVA_DEV',
  TRASP_COMISION: 'CR_TRASP_COMISION',
  INT_CTA_ORDEN: 'CR_INT_CTA_ORDEN',
  IVA_CTA_ORDEN: 'CR_IVA_CTA_ORDEN',
  REHAB_CAPITAL: 'CR_REHAB_CAPITAL',
  REHAB_INT_DEV: 'CR_REHAB_INT_DEV',
  REHAB_IVA_DEV: 'CR_REHAB_IVA_DEV',
  REHAB_COMISION: 'CR_REHAB_COMISION',
  INT_CTA_ORDEN_COBRO: 'CR_INT_CTA_ORDEN_COBRO',
  IVA_CTA_ORDEN_COBRO: 'CR_IVA_CTA_ORDEN_COBRO',
  INT_CTA_ORDEN_CANCEL: 'CR_INT_CTA_ORDEN_CANCEL',
  IVA_CTA_ORDEN_CANCEL: 'CR_IVA_CTA_ORDEN_CANCEL',
  REHAB_INT_CTA_ORDEN: 'CR_REHAB_INT_CTA_ORDEN',
  REHAB_IVA_CTA_ORDEN: 'CR_REHAB_IVA_CTA_ORDEN',
  EXIG_CAPITAL: 'CR_EXIG_CAPITAL',
  EXIG_INTERES: 'CR_EXIG_INTERES',
  CAPITAL_EXIG_COBRO: 'CR_CAPITAL_EXIG_COBRO',
  INT_EXIG_COBRO: 'CR_INT_EXIG_COBRO',
  TRASP_CAPITAL_EXIG: 'CR_TRASP_CAPITAL_EXIG',
  TRASP_INT_EXIG: 'CR_TRASP_INT_EXIG',
  E2_CAPITAL: 'CR_E2_CAPITAL',
  E2_CAPITAL_EXIG: 'CR_E2_CAPITAL_EXIG',
  E2_INT_DEV: 'CR_E2_INT_DEV',
  E2_INT_EXIG: 'CR_E2_INT_EXIG',
  E2_IVA_DEV: 'CR_E2_IVA_DEV',
  E2_COMISION: 'CR_E2_COMISION',
  RESERVA: 'CR_RESERVA',
} as const;
export type CodigoComponente = typeof CMP[keyof typeof CMP];

export const COMPONENTES: { codigo: CodigoComponente; nombre: string }[] = [
  { codigo: CMP.CAPITAL_DESEMBOLSO, nombre: 'Crédito - Capital desembolsado' },
  { codigo: CMP.COMISION_APERTURA, nombre: 'Crédito - Comisión por apertura (sin IVA)' },
  { codigo: CMP.IVA_COMISION_APERTURA, nombre: 'Crédito - IVA de comisión por apertura' },
  { codigo: CMP.COSTOS_DIRECTOS, nombre: 'Crédito - Costos directos de originación' },
  { codigo: CMP.INT_NOMINAL_DEV, nombre: 'Crédito - Interés nominal devengado' },
  { codigo: CMP.AMORT_COMISION, nombre: 'Crédito - Amortización de comisión (TIE)' },
  { codigo: CMP.IVA_INT_DEV, nombre: 'Crédito - IVA de interés devengado' },
  { codigo: CMP.CAPITAL_COBRO, nombre: 'Crédito - Capital cobrado' },
  { codigo: CMP.INT_COBRO, nombre: 'Crédito - Interés nominal cobrado' },
  { codigo: CMP.IVA_INT_COBRO, nombre: 'Crédito - IVA de interés cobrado' },
  { codigo: CMP.IVA_RECLASIF_COBRO, nombre: 'Crédito - Reclasificación IVA por trasladar a trasladado' },
  { codigo: CMP.ACELERACION_COMISION, nombre: 'Crédito - Aceleración de comisión por prepago' },
  { codigo: CMP.TRASP_CAPITAL, nombre: 'Crédito - Traspaso a Etapa 3: capital' },
  { codigo: CMP.TRASP_INT_DEV, nombre: 'Crédito - Traspaso a Etapa 3: interés devengado' },
  { codigo: CMP.TRASP_IVA_DEV, nombre: 'Crédito - Traspaso a Etapa 3: IVA devengado' },
  { codigo: CMP.TRASP_COMISION, nombre: 'Crédito - Traspaso a Etapa 3: comisión diferida' },
  { codigo: CMP.INT_CTA_ORDEN, nombre: 'Crédito - Interés Etapa 3 en cuentas de orden' },
  { codigo: CMP.IVA_CTA_ORDEN, nombre: 'Crédito - IVA Etapa 3 en cuentas de orden' },
  { codigo: CMP.REHAB_CAPITAL, nombre: 'Crédito - Rehabilitación a Etapa 1: capital' },
  { codigo: CMP.REHAB_INT_DEV, nombre: 'Crédito - Rehabilitación a Etapa 1: interés devengado' },
  { codigo: CMP.REHAB_IVA_DEV, nombre: 'Crédito - Rehabilitación a Etapa 1: IVA devengado' },
  { codigo: CMP.REHAB_COMISION, nombre: 'Crédito - Rehabilitación a Etapa 1: comisión diferida' },
  { codigo: CMP.INT_CTA_ORDEN_COBRO, nombre: 'Crédito - Interés de cuentas de orden cobrado' },
  { codigo: CMP.IVA_CTA_ORDEN_COBRO, nombre: 'Crédito - IVA de cuentas de orden cobrado' },
  { codigo: CMP.INT_CTA_ORDEN_CANCEL, nombre: 'Crédito - Cancelación de interés en cuentas de orden' },
  { codigo: CMP.IVA_CTA_ORDEN_CANCEL, nombre: 'Crédito - Cancelación de IVA en cuentas de orden' },
  { codigo: CMP.REHAB_INT_CTA_ORDEN, nombre: 'Crédito - Rehabilitación: interés de cuentas de orden a balance' },
  { codigo: CMP.REHAB_IVA_CTA_ORDEN, nombre: 'Crédito - Rehabilitación: IVA de cuentas de orden a balance' },
  { codigo: CMP.EXIG_CAPITAL, nombre: 'Crédito - Capital de cuota exigible' },
  { codigo: CMP.EXIG_INTERES, nombre: 'Crédito - Interés devengado de cuota exigible' },
  { codigo: CMP.CAPITAL_EXIG_COBRO, nombre: 'Crédito - Capital exigible cobrado' },
  { codigo: CMP.INT_EXIG_COBRO, nombre: 'Crédito - Interés exigible cobrado' },
  { codigo: CMP.TRASP_CAPITAL_EXIG, nombre: 'Crédito - Traspaso a Etapa 3: capital exigible' },
  { codigo: CMP.TRASP_INT_EXIG, nombre: 'Crédito - Traspaso a Etapa 3: interés exigible' },
  { codigo: CMP.E2_CAPITAL, nombre: 'Crédito - Reclasificación Etapa 1 / Etapa 2: capital por vencer' },
  { codigo: CMP.E2_CAPITAL_EXIG, nombre: 'Crédito - Reclasificación Etapa 1 / Etapa 2: capital exigible' },
  { codigo: CMP.E2_INT_DEV, nombre: 'Crédito - Reclasificación Etapa 1 / Etapa 2: interés devengado' },
  { codigo: CMP.E2_INT_EXIG, nombre: 'Crédito - Reclasificación Etapa 1 / Etapa 2: interés exigible' },
  { codigo: CMP.E2_IVA_DEV, nombre: 'Crédito - Reclasificación Etapa 1 / Etapa 2: IVA devengado' },
  { codigo: CMP.E2_COMISION, nombre: 'Crédito - Reclasificación Etapa 1 / Etapa 2: comisión diferida' },
  { codigo: CMP.RESERVA, nombre: 'Crédito - Estimación preventiva (positivo constituye, negativo libera)' },
];

// ─── Plantilla: evento + componente → cargo / abono ─────────────────────────

export interface FilaPlantilla { evento: CodigoEvento; componente: CodigoComponente; debito: string; credito: string }

const f = (evento: CodigoEvento, componente: CodigoComponente, debito: string, credito: string): FilaPlantilla =>
  ({ evento, componente, debito, credito });

export const PLANTILLA: FilaPlantilla[] = [
  // 1. Originación: Bancos neto = Principal − Comisión − IVA comisión (+ costos pagados a terceros).
  f(EVT.ORIG, CMP.CAPITAL_DESEMBOLSO, CTA.CARTERA_E1, CTA.BANCOS),
  f(EVT.ORIG, CMP.COMISION_APERTURA, CTA.BANCOS, CTA.COMISION_ANTICIPADA_E1),
  f(EVT.ORIG, CMP.IVA_COMISION_APERTURA, CTA.BANCOS, CTA.IVA_TRASLADADO_COBRADO),
  f(EVT.ORIG, CMP.COSTOS_DIRECTOS, CTA.COMISION_ANTICIPADA_E1, CTA.BANCOS),
  // 2. Devengo diario (Etapas 1 y 2). Ingresos = nominal + amortización = interés efectivo.
  f(EVT.DEV_EOD, CMP.INT_NOMINAL_DEV, CTA.INT_DEV_E1, CTA.INGRESO_INTERESES),
  f(EVT.DEV_EOD, CMP.AMORT_COMISION, CTA.COMISION_ANTICIPADA_E1, CTA.INGRESO_INTERESES),
  f(EVT.DEV_EOD, CMP.IVA_INT_DEV, CTA.DEUDORES_IVA_E1, CTA.IVA_POR_TRASLADAR),
  // 3. Cobro ordinario: efectivo + reclasificación fiscal del IVA.
  f(EVT.PAGO_ORD, CMP.CAPITAL_COBRO, CTA.BANCOS, CTA.CARTERA_E1),
  f(EVT.PAGO_ORD, CMP.INT_COBRO, CTA.BANCOS, CTA.INT_DEV_E1),
  f(EVT.PAGO_ORD, CMP.IVA_INT_COBRO, CTA.BANCOS, CTA.DEUDORES_IVA_E1),
  f(EVT.PAGO_ORD, CMP.IVA_RECLASIF_COBRO, CTA.IVA_POR_TRASLADAR, CTA.IVA_TRASLADADO_COBRADO),
  f(EVT.PAGO_ORD, CMP.CAPITAL_EXIG_COBRO, CTA.BANCOS, CTA.CARTERA_EXIGIBLE_E1),
  f(EVT.PAGO_ORD, CMP.INT_EXIG_COBRO, CTA.BANCOS, CTA.CARTERA_EXIGIBLE_E1),
  // 4. Prepago total: capital, aceleración y, además, el interés e IVA devengados a la fecha.
  f(EVT.PREPAGO, CMP.CAPITAL_COBRO, CTA.BANCOS, CTA.CARTERA_E1),
  f(EVT.PREPAGO, CMP.ACELERACION_COMISION, CTA.COMISION_ANTICIPADA_E1, CTA.INGRESO_ACELERACION),
  f(EVT.PREPAGO, CMP.INT_COBRO, CTA.BANCOS, CTA.INT_DEV_E1),
  f(EVT.PREPAGO, CMP.IVA_INT_COBRO, CTA.BANCOS, CTA.DEUDORES_IVA_E1),
  f(EVT.PREPAGO, CMP.IVA_RECLASIF_COBRO, CTA.IVA_POR_TRASLADAR, CTA.IVA_TRASLADADO_COBRADO),
  f(EVT.PREPAGO, CMP.CAPITAL_EXIG_COBRO, CTA.BANCOS, CTA.CARTERA_EXIGIBLE_E1),
  f(EVT.PREPAGO, CMP.INT_EXIG_COBRO, CTA.BANCOS, CTA.CARTERA_EXIGIBLE_E1),
  // 5. Traspaso a Etapa 3: reclasifica saldos de Etapa 1 a Etapa 3.
  f(EVT.TRASP_E3, CMP.TRASP_CAPITAL, CTA.CARTERA_E3, CTA.CARTERA_E1),
  f(EVT.TRASP_E3, CMP.TRASP_INT_DEV, CTA.INT_DEV_E3, CTA.INT_DEV_E1),
  f(EVT.TRASP_E3, CMP.TRASP_IVA_DEV, CTA.DEUDORES_IVA_E3, CTA.DEUDORES_IVA_E1),
  f(EVT.TRASP_E3, CMP.TRASP_COMISION, CTA.COMISION_ANTICIPADA_E1, CTA.COMISION_ANTICIPADA_E3),
  f(EVT.TRASP_E3, CMP.TRASP_CAPITAL_EXIG, CTA.CARTERA_E3, CTA.CARTERA_EXIGIBLE_E1),
  f(EVT.TRASP_E3, CMP.TRASP_INT_EXIG, CTA.INT_DEV_E3, CTA.CARTERA_EXIGIBLE_E1),
  // 5c. Cuota exigible (vencida + gracia): sólo su capital e interés devengado
  //     pasan a Cartera Vigente Exigible; el capital por vencer no se mueve.
  f(EVT.EXIGIBLE, CMP.EXIG_CAPITAL, CTA.CARTERA_EXIGIBLE_E1, CTA.CARTERA_E1),
  f(EVT.EXIGIBLE, CMP.EXIG_INTERES, CTA.CARTERA_EXIGIBLE_E1, CTA.INT_DEV_E1),
  // 5b. Devengo en Etapa 3: sólo cuentas de orden (deudora contra acreedora).
  f(EVT.DEV_E3_ORD, CMP.INT_CTA_ORDEN, CTA.CO_INTERESES_E3, CTA.CO_CONTRACUENTA_E3),
  f(EVT.DEV_E3_ORD, CMP.IVA_CTA_ORDEN, CTA.CO_IVA_E3, CTA.CO_CONTRACUENTA_E3),
  // 6. Rehabilitación por pago sostenido: inverso del traspaso, de Etapa 3 a Etapa 1.
  f(EVT.REHAB_E1, CMP.REHAB_CAPITAL, CTA.CARTERA_E1, CTA.CARTERA_E3),
  f(EVT.REHAB_E1, CMP.REHAB_INT_DEV, CTA.INT_DEV_E1, CTA.INT_DEV_E3),
  f(EVT.REHAB_E1, CMP.REHAB_IVA_DEV, CTA.DEUDORES_IVA_E1, CTA.DEUDORES_IVA_E3),
  f(EVT.REHAB_E1, CMP.REHAB_COMISION, CTA.COMISION_ANTICIPADA_E3, CTA.COMISION_ANTICIPADA_E1),
  //    Lo devengado en cuentas de orden y aún no cobrado (periodo en curso) se
  //    reconoce en balance al rehabilitar, y se cancela de cuentas de orden.
  f(EVT.REHAB_E1, CMP.REHAB_INT_CTA_ORDEN, CTA.INT_DEV_E1, CTA.INGRESO_INTERESES),
  f(EVT.REHAB_E1, CMP.INT_CTA_ORDEN_CANCEL, CTA.CO_CONTRACUENTA_E3, CTA.CO_INTERESES_E3),
  f(EVT.REHAB_E1, CMP.REHAB_IVA_CTA_ORDEN, CTA.DEUDORES_IVA_E1, CTA.IVA_POR_TRASLADAR),
  f(EVT.REHAB_E1, CMP.IVA_CTA_ORDEN_CANCEL, CTA.CO_CONTRACUENTA_E3, CTA.CO_IVA_E3),
  // 7. Cobro en Etapa 3: lo que está en balance abona cuentas de Etapa 3; lo que
  //    está en cuentas de orden se reconoce al cobrarse (B-6) y se cancela de orden.
  f(EVT.PAGO_E3, CMP.CAPITAL_COBRO, CTA.BANCOS, CTA.CARTERA_E3),
  f(EVT.PAGO_E3, CMP.INT_COBRO, CTA.BANCOS, CTA.INT_DEV_E3),
  f(EVT.PAGO_E3, CMP.IVA_INT_COBRO, CTA.BANCOS, CTA.DEUDORES_IVA_E3),
  f(EVT.PAGO_E3, CMP.IVA_RECLASIF_COBRO, CTA.IVA_POR_TRASLADAR, CTA.IVA_TRASLADADO_COBRADO),
  f(EVT.PAGO_E3, CMP.INT_CTA_ORDEN_COBRO, CTA.BANCOS, CTA.INGRESO_INTERESES),
  f(EVT.PAGO_E3, CMP.INT_CTA_ORDEN_CANCEL, CTA.CO_CONTRACUENTA_E3, CTA.CO_INTERESES_E3),
  f(EVT.PAGO_E3, CMP.IVA_CTA_ORDEN_COBRO, CTA.BANCOS, CTA.IVA_TRASLADADO_COBRADO),
  f(EVT.PAGO_E3, CMP.IVA_CTA_ORDEN_CANCEL, CTA.CO_CONTRACUENTA_E3, CTA.CO_IVA_E3),
  // 8. Liquidación total en Etapa 3: como el cobro de Etapa 3 y, además, la
  //    comisión congelada se reconoce completa en resultados.
  f(EVT.PREPAGO_E3, CMP.CAPITAL_COBRO, CTA.BANCOS, CTA.CARTERA_E3),
  f(EVT.PREPAGO_E3, CMP.ACELERACION_COMISION, CTA.COMISION_ANTICIPADA_E3, CTA.INGRESO_ACELERACION),
  f(EVT.PREPAGO_E3, CMP.INT_COBRO, CTA.BANCOS, CTA.INT_DEV_E3),
  f(EVT.PREPAGO_E3, CMP.IVA_INT_COBRO, CTA.BANCOS, CTA.DEUDORES_IVA_E3),
  f(EVT.PREPAGO_E3, CMP.IVA_RECLASIF_COBRO, CTA.IVA_POR_TRASLADAR, CTA.IVA_TRASLADADO_COBRADO),
  f(EVT.PREPAGO_E3, CMP.INT_CTA_ORDEN_COBRO, CTA.BANCOS, CTA.INGRESO_INTERESES),
  f(EVT.PREPAGO_E3, CMP.INT_CTA_ORDEN_CANCEL, CTA.CO_CONTRACUENTA_E3, CTA.CO_INTERESES_E3),
  f(EVT.PREPAGO_E3, CMP.IVA_CTA_ORDEN_COBRO, CTA.BANCOS, CTA.IVA_TRASLADADO_COBRADO),
  f(EVT.PREPAGO_E3, CMP.IVA_CTA_ORDEN_CANCEL, CTA.CO_CONTRACUENTA_E3, CTA.CO_IVA_E3),
  // 9. Traspaso a Etapa 2 (B-6): reclasifica los saldos de Etapa 1 a Etapa 2. El
  //    devengo y la amortización siguen en balance y resultados.
  f(EVT.TRASP_E2, CMP.E2_CAPITAL, CTA.CARTERA_E2, CTA.CARTERA_E1),
  f(EVT.TRASP_E2, CMP.E2_CAPITAL_EXIG, CTA.CARTERA_EXIGIBLE_E2, CTA.CARTERA_EXIGIBLE_E1),
  f(EVT.TRASP_E2, CMP.E2_INT_DEV, CTA.INT_DEV_E2, CTA.INT_DEV_E1),
  f(EVT.TRASP_E2, CMP.E2_INT_EXIG, CTA.CARTERA_EXIGIBLE_E2, CTA.CARTERA_EXIGIBLE_E1),
  f(EVT.TRASP_E2, CMP.E2_IVA_DEV, CTA.DEUDORES_IVA_E2, CTA.DEUDORES_IVA_E1),
  f(EVT.TRASP_E2, CMP.E2_COMISION, CTA.COMISION_ANTICIPADA_E1, CTA.COMISION_ANTICIPADA_E2),
  // 10. Normalización a Etapa 1 (al corriente, o pago sostenido si es reestructurado): inverso del 9.
  f(EVT.REGRESO_E2_E1, CMP.E2_CAPITAL, CTA.CARTERA_E1, CTA.CARTERA_E2),
  f(EVT.REGRESO_E2_E1, CMP.E2_CAPITAL_EXIG, CTA.CARTERA_EXIGIBLE_E1, CTA.CARTERA_EXIGIBLE_E2),
  f(EVT.REGRESO_E2_E1, CMP.E2_INT_DEV, CTA.INT_DEV_E1, CTA.INT_DEV_E2),
  f(EVT.REGRESO_E2_E1, CMP.E2_INT_EXIG, CTA.CARTERA_EXIGIBLE_E1, CTA.CARTERA_EXIGIBLE_E2),
  f(EVT.REGRESO_E2_E1, CMP.E2_IVA_DEV, CTA.DEUDORES_IVA_E1, CTA.DEUDORES_IVA_E2),
  f(EVT.REGRESO_E2_E1, CMP.E2_COMISION, CTA.COMISION_ANTICIPADA_E2, CTA.COMISION_ANTICIPADA_E1),
  // 11. Estimaciones preventivas (B-6): el monto es el ajuste del día con signo;
  //     positivo constituye (cargo a resultados), negativo libera (asiento inverso).
  f(EVT.RESERVA, CMP.RESERVA, CTA.GASTO_ESTIMACION, CTA.ESTIMACION_PREVENTIVA),
];

/** Par de Etapa 2 de cada cuenta de Etapa 1 (ver encabezado: sustitución en grupos de Etapa 2). */
export const CUENTA_ETAPA2: Record<string, string> = {
  [CTA.CARTERA_E1]: CTA.CARTERA_E2,
  [CTA.INT_DEV_E1]: CTA.INT_DEV_E2,
  [CTA.DEUDORES_IVA_E1]: CTA.DEUDORES_IVA_E2,
  [CTA.CARTERA_EXIGIBLE_E1]: CTA.CARTERA_EXIGIBLE_E2,
  [CTA.COMISION_ANTICIPADA_E1]: CTA.COMISION_ANTICIPADA_E2,
};

/** Eventos cuyas cuentas de Etapa 1 se sustituyen por las de Etapa 2 si el grupo es de Etapa 2. */
export const EVENTOS_POR_ETAPA: string[] = [EVT.DEV_EOD, EVT.EXIGIBLE, EVT.PAGO_ORD, EVT.PREPAGO, EVT.TRASP_E3];

// ─── Plantilla → filas del Motor Contable del producto ─────────────────────

const norm = (v: unknown) =>
  String(v ?? '').trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

export interface CatalogosContables {
  eventos: { id: string; codigo: string; evento: string }[];
  componentes: { id: string; codigo: string; nombre: string }[];
  cuentas: { id: string; cuenta_gl: string; nombre: string }[];
}

export interface FilaMotorContable {
  evento: { id: string; codigo: string; evento: string };
  componente: { id: string; codigo: string; nombre: string };
  debito: { id: string; cuenta_gl: string; nombre: string };
  credito: { id: string; cuenta_gl: string; nombre: string };
}

/**
 * Filas del Motor Contable con los ids reales del catálogo, en el mismo formato
 * que guarda MotorContableTab. Falla si falta algo en el catálogo: sembrar primero.
 */
export function plantillaMotorContable(cat: CatalogosContables, plantilla: FilaPlantilla[] = PLANTILLA): FilaMotorContable[] {
  const ev = new Map(cat.eventos.map(e => [norm(e.codigo), e]));
  const co = new Map(cat.componentes.map(c => [norm(c.codigo), c]));
  const cu = new Map(cat.cuentas.map(c => [norm(c.cuenta_gl), c]));
  const faltan = new Set<string>();
  const filas: FilaMotorContable[] = [];
  for (const p of plantilla) {
    const e = ev.get(norm(p.evento)), c = co.get(norm(p.componente));
    const d = cu.get(norm(p.debito)), k = cu.get(norm(p.credito));
    if (!e) faltan.add(`evento ${p.evento}`);
    if (!c) faltan.add(`componente ${p.componente}`);
    if (!d) faltan.add(`cuenta ${p.debito}`);
    if (!k) faltan.add(`cuenta ${p.credito}`);
    if (e && c && d && k) {
      filas.push({
        evento: { id: e.id, codigo: e.codigo, evento: e.evento },
        componente: { id: c.id, codigo: c.codigo, nombre: c.nombre },
        debito: { id: d.id, cuenta_gl: d.cuenta_gl, nombre: d.nombre },
        credito: { id: k.id, cuenta_gl: k.cuenta_gl, nombre: k.nombre },
      });
    }
  }
  if (faltan.size) throw new Error(`Falta en los catálogos contables: ${[...faltan].join(', ')}. Ejecute el seed primero.`);
  return filas;
}

const claveFila = (r: any) => `${norm(r?.evento?.codigo ?? r?.evento)}|${norm(r?.componente?.codigo ?? r?.componente)}`;

/** Sustituye las filas de los mismos evento+componente y conserva el resto del Motor Contable. */
export function fusionarMotorContable(actual: any[] | null | undefined, nuevas: FilaMotorContable[]): any[] {
  const claves = new Set(nuevas.map(claveFila));
  return [...(Array.isArray(actual) ? actual : []).filter(r => !claves.has(claveFila(r))), ...nuevas];
}

// ─── Evento de negocio → renglones del auxiliar ─────────────────────────────

export interface Movimiento { evento: CodigoEvento; componente: CodigoComponente; monto: number }

const movs = (evento: CodigoEvento, l: [CodigoComponente, number][]): Movimiento[] =>
  l.map(([componente, monto]) => ({ evento, componente, monto: r2(monto) })).filter(m => m.monto !== 0);

/** EVT_CR_ORIG. El IVA de la comisión se cobra al desembolsar: nace como trasladado cobrado. */
export function movimientosOriginacion(x: { principal: number; comision: number; ivaComision: number; costosDirectos?: number }): Movimiento[] {
  return movs(EVT.ORIG, [
    [CMP.CAPITAL_DESEMBOLSO, x.principal],
    [CMP.COMISION_APERTURA, x.comision],
    [CMP.IVA_COMISION_APERTURA, x.ivaComision],
    [CMP.COSTOS_DIRECTOS, x.costosDirectos || 0],
  ]);
}

/** EVT_CR_DEV_EOD en balance; EVT_CR_DEV_E3_ORD en cuentas de orden (sin amortización: congelada). */
export function movimientosDevengo(d: { destino: 'BALANCE' | 'CUENTAS_ORDEN'; interesNominal: number; amortizacionComision: number; ivaInteres: number }): Movimiento[] {
  return d.destino === 'BALANCE'
    ? movs(EVT.DEV_EOD, [[CMP.INT_NOMINAL_DEV, d.interesNominal], [CMP.AMORT_COMISION, d.amortizacionComision], [CMP.IVA_INT_DEV, d.ivaInteres]])
    : movs(EVT.DEV_E3_ORD, [[CMP.INT_CTA_ORDEN, d.interesNominal], [CMP.IVA_CTA_ORDEN, d.ivaInteres]]);
}

/**
 * Parte exigible de un monto: `total` incluye `exigible`. Lo exigible se cobra
 * (o se traspasa) contra Cartera Vigente Exigible; el resto contra su cuenta original.
 */
const separar = (total: number, exigible = 0): [number, number] => [r2(total - exigible), r2(exigible)];

/**
 * EVT_CR_PAGO_ORD: cobro en efectivo y reclasificación del IVA cobrado.
 * `capitalExigible` / `interesExigible`: la parte de capital / interés que sale
 * de Cartera Vigente Exigible (incluida en `capital` / `interes`).
 */
export function movimientosPago(x: { capital: number; interes: number; ivaInteres: number; capitalExigible?: number; interesExigible?: number }): Movimiento[] {
  const [capital, capitalExig] = separar(x.capital, x.capitalExigible);
  const [interes, interesExig] = separar(x.interes, x.interesExigible);
  return movs(EVT.PAGO_ORD, [
    [CMP.CAPITAL_COBRO, capital],
    [CMP.CAPITAL_EXIG_COBRO, capitalExig],
    [CMP.INT_COBRO, interes],
    [CMP.INT_EXIG_COBRO, interesExig],
    [CMP.IVA_INT_COBRO, x.ivaInteres],
    [CMP.IVA_RECLASIF_COBRO, x.ivaInteres],
  ]);
}

/** EVT_CR_PREPAGO: liquida capital, interés e IVA devengados (también lo exigible) y acelera la comisión. */
export function movimientosPrepago(x: { capital: number; interes: number; ivaInteres: number; aceleracion: number; capitalExigible?: number; interesExigible?: number }): Movimiento[] {
  const [capital, capitalExig] = separar(x.capital, x.capitalExigible);
  const [interes, interesExig] = separar(x.interes, x.interesExigible);
  return movs(EVT.PREPAGO, [
    [CMP.CAPITAL_COBRO, capital],
    [CMP.CAPITAL_EXIG_COBRO, capitalExig],
    [CMP.ACELERACION_COMISION, x.aceleracion],
    [CMP.INT_COBRO, interes],
    [CMP.INT_EXIG_COBRO, interesExig],
    [CMP.IVA_INT_COBRO, x.ivaInteres],
    [CMP.IVA_RECLASIF_COBRO, x.ivaInteres],
  ]);
}

/**
 * EVT_CR_PREPAGO_E3: liquidación total de un crédito en Etapa 3. Liquida lo que
 * está en balance (cuentas de Etapa 3), reconoce lo de cuentas de orden al
 * cobrarse y acelera la comisión congelada.
 */
export function movimientosPrepagoE3(x: {
  capital: number; interesBalance: number; interesOrden: number; ivaBalance: number; ivaOrden: number; aceleracion: number;
}): Movimiento[] {
  return movs(EVT.PREPAGO_E3, [
    [CMP.CAPITAL_COBRO, x.capital],
    [CMP.ACELERACION_COMISION, x.aceleracion],
    [CMP.INT_COBRO, x.interesBalance],
    [CMP.IVA_INT_COBRO, x.ivaBalance],
    [CMP.IVA_RECLASIF_COBRO, x.ivaBalance],
    [CMP.INT_CTA_ORDEN_COBRO, x.interesOrden],
    [CMP.INT_CTA_ORDEN_CANCEL, x.interesOrden],
    [CMP.IVA_CTA_ORDEN_COBRO, x.ivaOrden],
    [CMP.IVA_CTA_ORDEN_CANCEL, x.ivaOrden],
  ]);
}

/** EVT_CR_EXIGIBLE: capital e interés devengado de las cuotas que hoy se volvieron exigibles. */
export function movimientosExigible(x: { capital: number; interes: number }): Movimiento[] {
  return movs(EVT.EXIGIBLE, [
    [CMP.EXIG_CAPITAL, x.capital],
    [CMP.EXIG_INTERES, x.interes],
  ]);
}

/**
 * EVT_CR_TRASP_E3: el 100 % de los saldos de Etapa 1 al momento del traspaso.
 * `capital` e `interesDevengado` son totales; la parte exigible sale de
 * Cartera Vigente Exigible y el resto de sus cuentas por vencer.
 */
export function movimientosTraspasoE3(x: {
  capital: number; interesDevengado: number; ivaDevengado: number; comisionPendiente: number;
  capitalExigible?: number; interesExigible?: number;
}): Movimiento[] {
  const [capital, capitalExig] = separar(x.capital, x.capitalExigible);
  const [interes, interesExig] = separar(x.interesDevengado, x.interesExigible);
  return movs(EVT.TRASP_E3, [
    [CMP.TRASP_CAPITAL, capital],
    [CMP.TRASP_CAPITAL_EXIG, capitalExig],
    [CMP.TRASP_INT_DEV, interes],
    [CMP.TRASP_INT_EXIG, interesExig],
    [CMP.TRASP_IVA_DEV, x.ivaDevengado],
    [CMP.TRASP_COMISION, x.comisionPendiente],
  ]);
}

/**
 * EVT_CR_TRASP_E2 / EVT_CR_REGRESO_E2_E1: el 100 % de los saldos de una etapa a
 * la otra. `capital` e `interesDevengado` son totales; la parte exigible va
 * entre las cuentas de Cartera Vigente Exigible de cada etapa.
 */
export function movimientosCambioEtapa2(evento: typeof EVT.TRASP_E2 | typeof EVT.REGRESO_E2_E1, x: {
  capital: number; interesDevengado: number; ivaDevengado: number; comisionPendiente: number;
  capitalExigible?: number; interesExigible?: number;
}): Movimiento[] {
  const [capital, capitalExig] = separar(x.capital, x.capitalExigible);
  const [interes, interesExig] = separar(x.interesDevengado, x.interesExigible);
  return movs(evento, [
    [CMP.E2_CAPITAL, capital],
    [CMP.E2_CAPITAL_EXIG, capitalExig],
    [CMP.E2_INT_DEV, interes],
    [CMP.E2_INT_EXIG, interesExig],
    [CMP.E2_IVA_DEV, x.ivaDevengado],
    [CMP.E2_COMISION, x.comisionPendiente],
  ]);
}

/** EVT_CR_RESERVA: ajuste de la estimación preventiva (positivo constituye, negativo libera). */
export function movimientosReserva(ajuste: number): Movimiento[] {
  return movs(EVT.RESERVA, [[CMP.RESERVA, ajuste]]);
}

/**
 * EVT_CR_REHAB_E1: saldos de Etapa 3 que regresan a Etapa 1 al rehabilitarse.
 * `interesOrden` / `ivaOrden`: lo devengado en cuentas de orden aún no cobrado,
 * que pasa a balance (y se cancela de orden).
 */
export function movimientosRehabilitacion(x: {
  capital: number; interesDevengado: number; ivaDevengado: number; comisionPendiente: number;
  interesOrden?: number; ivaOrden?: number;
}): Movimiento[] {
  return movs(EVT.REHAB_E1, [
    [CMP.REHAB_CAPITAL, x.capital],
    [CMP.REHAB_INT_DEV, x.interesDevengado],
    [CMP.REHAB_IVA_DEV, x.ivaDevengado],
    [CMP.REHAB_COMISION, x.comisionPendiente],
    [CMP.REHAB_INT_CTA_ORDEN, x.interesOrden || 0],
    [CMP.INT_CTA_ORDEN_CANCEL, x.interesOrden || 0],
    [CMP.REHAB_IVA_CTA_ORDEN, x.ivaOrden || 0],
    [CMP.IVA_CTA_ORDEN_CANCEL, x.ivaOrden || 0],
  ]);
}

/**
 * EVT_CR_PAGO_E3: cobro de un crédito en Etapa 3. El interés y el IVA salen
 * primero de lo que está en balance (congelado al traspaso) y luego de cuentas
 * de orden, que se reconoce en resultados / IVA trasladado al cobrarse.
 */
export function movimientosPagoE3(x: {
  capital: number; interesBalance: number; interesOrden: number; ivaBalance: number; ivaOrden: number;
}): Movimiento[] {
  return movs(EVT.PAGO_E3, [
    [CMP.CAPITAL_COBRO, x.capital],
    [CMP.INT_COBRO, x.interesBalance],
    [CMP.IVA_INT_COBRO, x.ivaBalance],
    [CMP.IVA_RECLASIF_COBRO, x.ivaBalance],
    [CMP.INT_CTA_ORDEN_COBRO, x.interesOrden],
    [CMP.INT_CTA_ORDEN_CANCEL, x.interesOrden],
    [CMP.IVA_CTA_ORDEN_COBRO, x.ivaOrden],
    [CMP.IVA_CTA_ORDEN_CANCEL, x.ivaOrden],
  ]);
}

// ─── Auxiliar → grupos de póliza ────────────────────────────────────────────

/** Un renglón del auxiliar (J_AUXILIAR_CONTABLE). */
export interface RenglonAuxiliar {
  credito_id: string;
  fecha_operativa: string;
  producto_id: string;
  moneda: string;
  etapa: number;
  evento_codigo: string;
  componente_codigo: string;
  monto: number;
}

export interface GrupoPoliza {
  fechaOperativa: string;
  productoId: string;
  moneda: string;
  etapa: number;
  evento: string;
  /** Monto neto por componente (suma de todos los créditos del grupo). */
  componentes: { codigo: string; monto: number }[];
  creditos: string[];
}

const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

/** Agrupa por Fecha operativa + Producto + Moneda + Etapa + Evento y suma por componente. */
export function agruparRenglones(renglones: RenglonAuxiliar[]): GrupoPoliza[] {
  const grupos = new Map<string, { g: GrupoPoliza; montos: Map<string, number>; creditos: Set<string> }>();
  for (const r of renglones) {
    const fecha = String(r.fecha_operativa).slice(0, 10);
    const k = [fecha, r.producto_id, r.moneda, r.etapa, r.evento_codigo].join('|');
    let x = grupos.get(k);
    if (!x) {
      x = {
        g: { fechaOperativa: fecha, productoId: r.producto_id, moneda: r.moneda, etapa: Number(r.etapa), evento: r.evento_codigo, componentes: [], creditos: [] },
        montos: new Map(), creditos: new Set(),
      };
      grupos.set(k, x);
    }
    x.montos.set(r.componente_codigo, (x.montos.get(r.componente_codigo) || 0) + Number(r.monto || 0));
    x.creditos.add(String(r.credito_id));
  }
  return [...grupos.values()].map(({ g, montos, creditos }) => ({
    ...g,
    componentes: [...montos.entries()].map(([codigo, monto]) => ({ codigo, monto: r2(monto) })).sort((a, b) => a.codigo.localeCompare(b.codigo)),
    creditos: [...creditos].sort(),
  }));
}

// ─── Grupo → póliza (encabezado + detalle) ──────────────────────────────────

/** Mismo formato que `data.Detalle` de PolizaContableForm (importes como texto). */
export interface PartidaPoliza {
  cuenta_contable_id: string;
  cuenta_contable_gl: string;
  cuenta_contable_nombre: string;
  debito: string;
  credito: string;
  componente_id: string;
  componente_codigo: string;
  componente_nombre: string;
}

export interface PolizaArmada {
  ok: boolean;
  error?: string;
  partidas: PartidaPoliza[];
  totalDebito: number;
  totalCredito: number;
  sinConfiguracion: string[];
}

/**
 * Cruza un grupo con el Motor Contable del producto. Igualdad exacta de
 * códigos (nunca `includes`: códigos con prefijo común mezclarían guías).
 * Un monto negativo invierte el par: el cargo va al abono y viceversa
 * (ej. amortización negativa cuando los costos directos superan la comisión).
 */
export function construirPoliza(
  grupo: GrupoPoliza, motorContable: any[] | null | undefined,
  cuentasCatalogo: { id: string; cuenta_gl: string; nombre: string }[] = [],
): PolizaArmada {
  const filas = (Array.isArray(motorContable) ? motorContable : [])
    .filter(r => norm(r?.evento?.codigo ?? r?.evento) === norm(grupo.evento));
  const partidas: PartidaPoliza[] = [];
  const sinConfiguracion: string[] = [];
  const sinCuentaEtapa2 = new Set<string>();
  let totalDebito = 0, totalCredito = 0;

  // Grupo de Etapa 2: cada cuenta de Etapa 1 se sustituye por su par de Etapa 2 del catálogo.
  const sustituir = Number(grupo.etapa) === 2 && EVENTOS_POR_ETAPA.includes(grupo.evento);
  const enEtapa = (cuenta: any) => {
    const par = sustituir ? CUENTA_ETAPA2[String(cuenta?.cuenta_gl ?? '').trim()] : undefined;
    if (!par) return cuenta;
    const c = cuentasCatalogo.find(x => norm(x.cuenta_gl) === norm(par));
    if (!c) { sinCuentaEtapa2.add(par); return cuenta; }
    return c;
  };

  for (const c of grupo.componentes) {
    const monto = r2(c.monto);
    if (monto === 0) continue;
    const fila = filas.find(r => norm(r?.componente?.codigo) === norm(c.codigo) || norm(r?.componente?.nombre) === norm(c.codigo));
    if (!fila) { sinConfiguracion.push(c.codigo); continue; }

    const [debito, credito] = [enEtapa(fila.debito), enEtapa(fila.credito)];
    const [cargo, abono] = monto > 0 ? [debito, credito] : [credito, debito];
    const importe = Math.abs(monto).toFixed(2);
    const comp = {
      componente_id: String(fila.componente?.id || ''),
      componente_codigo: String(fila.componente?.codigo || c.codigo),
      componente_nombre: String(fila.componente?.nombre || ''),
    };
    partidas.push(
      { cuenta_contable_id: String(cargo?.id || ''), cuenta_contable_gl: String(cargo?.cuenta_gl || ''), cuenta_contable_nombre: String(cargo?.nombre || ''), debito: importe, credito: '', ...comp },
      { cuenta_contable_id: String(abono?.id || ''), cuenta_contable_gl: String(abono?.cuenta_gl || ''), cuenta_contable_nombre: String(abono?.nombre || ''), debito: '', credito: importe, ...comp },
    );
    totalDebito = r2(totalDebito + Math.abs(monto));
    totalCredito = r2(totalCredito + Math.abs(monto));
  }

  const vacias = partidas.filter(p => !p.cuenta_contable_gl).map(p => p.componente_codigo);
  let error: string | undefined;
  if (sinCuentaEtapa2.size) {
    error = `Faltan en el catálogo contable las cuentas de Etapa 2: ${[...sinCuentaEtapa2].join(', ')}. Ejecute el seed.`;
  } else if (sinConfiguracion.length) {
    error = `Sin configuración en el Motor Contable del producto para ${grupo.evento}: ${sinConfiguracion.join(', ')}.`;
  } else if (vacias.length) {
    error = `Filas del Motor Contable sin cuenta GL: ${[...new Set(vacias)].join(', ')}.`;
  } else if (totalDebito !== totalCredito) {
    error = `La póliza no cuadra: débito ${totalDebito} vs crédito ${totalCredito}.`;
  } else if (!partidas.length) {
    error = 'El grupo no tiene montos distintos de cero.';
  }
  return { ok: !error, error, partidas, totalDebito, totalCredito, sinConfiguracion };
}

export interface PayloadPoliza {
  encabezado: {
    journal_date: string;
    producto_id: string;
    event_code: string;
    /** El crédito si la póliza es de uno solo (eventos en línea); null si es sumarizada. */
    account_id: string | null;
    currency: string;
    total_debit: number;
    total_credit: number;
    status: 'Creado';
    data: Record<string, unknown>;
  };
  detalle: {
    gl_account: string;
    debit_amount: number;
    credit_amount: number;
    currency: string;
    account_id: string | null;
    product_id: string;
    descripcion: string;
  }[];
}

/** Payload listo para J_GL_JOURNAL_ENCABEZADO + J_GL_JOURNAL_DETALLE. */
export function payloadPoliza(grupo: GrupoPoliza, poliza: PolizaArmada): PayloadPoliza {
  if (!poliza.ok) throw new Error(poliza.error || 'Póliza inválida');
  const unico = grupo.creditos.length === 1 ? grupo.creditos[0] : null;
  return {
    encabezado: {
      journal_date: grupo.fechaOperativa,
      producto_id: grupo.productoId,
      event_code: grupo.evento,
      account_id: unico,
      currency: grupo.moneda,
      total_debit: poliza.totalDebito,
      total_credit: poliza.totalCredito,
      status: 'Creado',
      data: {
        origen: 'devengo-normativo',
        evento: EVENTOS.find(e => e.codigo === grupo.evento)?.evento || grupo.evento,
        agrupacion: { fecha_operativa: grupo.fechaOperativa, producto_id: grupo.productoId, moneda: grupo.moneda, etapa: grupo.etapa },
        creditos: grupo.creditos.length,
        componentes: grupo.componentes,
        Detalle: poliza.partidas,
      },
    },
    detalle: poliza.partidas.map(p => ({
      gl_account: p.cuenta_contable_gl,
      debit_amount: Number(p.debito || 0),
      credit_amount: Number(p.credito || 0),
      currency: grupo.moneda,
      account_id: unico,
      product_id: grupo.productoId,
      descripcion: `${p.debito ? 'DÉBITO' : 'CRÉDITO'} | ${p.componente_codigo} | ${p.cuenta_contable_nombre}`,
    })),
  };
}
