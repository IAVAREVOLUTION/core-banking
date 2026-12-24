/**
 * devengoNormativo — Reconocimiento de intereses ordinarios bajo el Método de
 * Interés Efectivo (NIF C-20 / NIIF 9, Criterio B-6 CNBV) y tratamiento del IVA
 * (LIVA art. 18-A para interés real).
 *
 * Cálculo puro: no lee ni escribe en la base de datos. Lo usan la Edge Function
 * `devengo-normativo` (Deno) y las pruebas de Vitest; por eso no importa nada.
 *
 * ── Reglas que implementa ───────────────────────────────────────────────────
 * 1. El IVA (de comisión y de intereses) NO entra al Costo Amortizado ni a la TIE.
 *    Monto neto desembolsado = Principal − Comisiones iniciales (sin IVA) + Costos directos.
 *    Flujos futuros = capital + interés contractual (sin IVA, sin seguros).
 * 2. TIE: tasa que iguala el monto neto con los flujos. Por periodo:
 *      XIRR           → TIE_Periodo = (1 + TIE)^(días exactos / 365) − 1
 *      ACT/360, ACT/365, 30/360 → TIE_Periodo = TIE × fracción de año del periodo
 * 3. Devengo diario lineal dentro del periodo de pago (D = días exactos del periodo):
 *      Interés_Efectivo_Día  = Interés_Efectivo_Periodo / D
 *      Interés_Nominal_Día   = Interés_Nominal_Periodo / D
 *      Amortización_Comisión = Efectivo − Nominal
 *    El periodo va de fecha de pago a fecha de pago (ej. 13 → 13); el fin de mes
 *    calendario no reinicia la base. Para no perder centavos, el día n devenga
 *    redondeo(total·n/D) − redondeo(total·(n−1)/D): la suma del periodo es exacta.
 * 4. IVA de intereses según régimen del producto:
 *      INTERES_REAL    → IVA sobre Max(0, Nominal − Saldo·(UDI_fin/UDI_ini − 1))
 *      INTERES_NOMINAL → IVA sobre el interés nominal
 *      EXENTO          → sin IVA (ej. crédito a la vivienda, LIVA art. 15-I)
 *    El IVA devengado va a la bolsa "devengado no cobrado"; pasa a "trasladado
 *    cobrado" sólo cuando se cobra.
 * 5. Etapa 3: el devengo sale de balance y resultados y va a Cuentas de Orden;
 *    la amortización de la comisión se congela.
 * 6. Prepago total: se reconoce de golpe el saldo pendiente de la comisión diferida.
 */

// ─── Tipos ──────────────────────────────────────────────────────────────────

export type ConvencionDias = 'ACT/360' | 'ACT/365' | '30/360' | 'XIRR';
export type RegimenIvaInteres = 'INTERES_REAL' | 'INTERES_NOMINAL' | 'EXENTO';
export type Etapa = 1 | 2 | 3;
export type DestinoDevengo = 'BALANCE' | 'CUENTAS_ORDEN';

/** Tasas de IVA vigentes: general y región fronteriza (estímulo fiscal). */
export const TASA_IVA_GENERAL = 0.16;
export const TASA_IVA_FRONTERIZA = 0.08;

export interface FilaCalendario {
  numero: number;
  /** ISO aaaa-mm-dd */
  fechaPago: string;
  capital: number;
  /** Interés ordinario contractual del periodo, SIN IVA. Si falta, se calcula con la tasa nominal. */
  interes?: number | null;
}

export interface DatosCredito {
  fechaDesembolso: string;
  principal: number;
  /** Comisión por apertura y demás comisiones iniciales, SIN IVA. */
  comisionApertura: number;
  /** Costos directos incrementales de originación (NIF C-20). */
  costosDirectos?: number;
  /** Tasa nominal anual en decimal (0.24 = 24 %). */
  tasaNominalAnual: number;
  convencion: ConvencionDias;
  calendario: FilaCalendario[];
}

export interface PeriodoEfectivo {
  numero: number;
  fechaInicio: string;
  fechaFin: string;
  /** Días exactos del periodo: el divisor D del devengo diario. */
  dias: number;
  saldoInsolutoInicio: number;
  costoAmortizadoInicio: number;
  tiePeriodo: number;
  interesEfectivo: number;
  interesNominal: number;
  amortizacionComision: number;
  capital: number;
  /** Flujo contractual del periodo sin IVA: capital + interés nominal. */
  flujo: number;
  costoAmortizadoFin: number;
}

export interface PlanEfectivo {
  tieAnual: number;
  convencion: ConvencionDias;
  montoNetoDesembolsado: number;
  /** Comisiones − costos directos: lo que se difiere y se amortiza vía TIE. */
  comisionDiferidaNeta: number;
  periodos: PeriodoEfectivo[];
  /** Costo amortizado al final del último periodo; debe ser 0 (o centavos si el calendario no cuadra). */
  residualCostoAmortizado: number;
}

export class DevengoError extends Error {
  override name = 'DevengoError';
}

// ─── Redondeo y fechas ──────────────────────────────────────────────────────

/** Centavos exactos. */
export const r2 = (n: number): number => Math.round((Number(n) || 0) * 100) / 100;

const MS_DIA = 86_400_000;

function utc(iso: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
  if (!m) throw new DevengoError(`Fecha inválida: "${iso}" (se espera aaaa-mm-dd)`);
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

export function diasEntre(desde: string, hasta: string): number {
  return Math.round((utc(hasta) - utc(desde)) / MS_DIA);
}

export function sumarDias(iso: string, n: number): string {
  return new Date(utc(iso) + n * MS_DIA).toISOString().slice(0, 10);
}

/** 30/360 (bond basis): día 31 cuenta como 30. */
export function dias30360(desde: string, hasta: string): number {
  const [y1, m1, d1x] = desde.slice(0, 10).split('-').map(Number);
  const [y2, m2, d2x] = hasta.slice(0, 10).split('-').map(Number);
  const d1 = Math.min(d1x, 30);
  const d2 = d1 === 30 ? Math.min(d2x, 30) : d2x;
  return (y2 - y1) * 360 + (m2 - m1) * 30 + (d2 - d1);
}

export function fraccionAnio(desde: string, hasta: string, conv: ConvencionDias): number {
  switch (conv) {
    case 'ACT/360': return diasEntre(desde, hasta) / 360;
    case '30/360': return dias30360(desde, hasta) / 360;
    case 'ACT/365':
    case 'XIRR': return diasEntre(desde, hasta) / 365;
  }
}

/** Tasa efectiva de un periodo dada la TIE anual. */
export function tiePeriodo(tieAnual: number, desde: string, hasta: string, conv: ConvencionDias): number {
  if (conv === 'XIRR') return Math.pow(1 + tieAnual, diasEntre(desde, hasta) / 365) - 1;
  return tieAnual * fraccionAnio(desde, hasta, conv);
}

// ─── Calendario normalizado ─────────────────────────────────────────────────

interface PeriodoBase {
  numero: number;
  fechaInicio: string;
  fechaFin: string;
  saldoInsolutoInicio: number;
  capital: number;
  interesNominal: number;
}

function normalizarCalendario(d: DatosCredito): PeriodoBase[] {
  if (!(d.principal > 0)) throw new DevengoError('El principal debe ser mayor a cero.');
  if (!d.calendario?.length) throw new DevengoError('El crédito no tiene calendario de amortización.');

  const filas = [...d.calendario].sort((a, b) => a.fechaPago.localeCompare(b.fechaPago));
  const out: PeriodoBase[] = [];
  let inicio = d.fechaDesembolso.slice(0, 10);
  let saldo = d.principal;

  for (const f of filas) {
    const fin = f.fechaPago.slice(0, 10);
    if (diasEntre(inicio, fin) <= 0) {
      throw new DevengoError(`El pago ${f.numero} (${fin}) no es posterior a ${inicio}.`);
    }
    const convNominal: ConvencionDias = d.convencion === 'XIRR' ? 'ACT/365' : d.convencion;
    const interes = f.interes == null || !Number.isFinite(Number(f.interes))
      ? r2(saldo * d.tasaNominalAnual * fraccionAnio(inicio, fin, convNominal))
      : r2(Number(f.interes));
    out.push({
      numero: f.numero,
      fechaInicio: inicio,
      fechaFin: fin,
      saldoInsolutoInicio: r2(saldo),
      capital: r2(f.capital),
      interesNominal: interes,
    });
    saldo = r2(saldo - f.capital);
    inicio = fin;
  }

  if (Math.abs(saldo) > 1) {
    throw new DevengoError(
      `El capital del calendario no cubre el principal: quedan ${saldo.toFixed(2)} sin amortizar.`,
    );
  }
  return out;
}

export function montoNetoDesembolsado(d: DatosCredito): number {
  return r2(d.principal - (d.comisionApertura || 0) + (d.costosDirectos || 0));
}

// ─── TIE ────────────────────────────────────────────────────────────────────

/**
 * Valor presente de los flujos sin IVA a la tasa anual `r`, descontando periodo
 * a periodo con la misma convención con que después se reconocen.
 */
function valorPresente(periodos: PeriodoBase[], r: number, conv: ConvencionDias): number {
  let factor = 1;
  let vp = 0;
  for (const p of periodos) {
    factor /= 1 + tiePeriodo(r, p.fechaInicio, p.fechaFin, conv);
    vp += (p.capital + p.interesNominal) * factor;
  }
  return vp;
}

/** TIE anual por bisección: robusta y monótona (VP decrece con la tasa). */
export function calcularTIE(d: DatosCredito): number {
  const periodos = normalizarCalendario(d);
  const objetivo = montoNetoDesembolsado(d);
  if (!(objetivo > 0)) throw new DevengoError('El monto neto desembolsado debe ser mayor a cero.');

  const f = (r: number) => valorPresente(periodos, r, d.convencion) - objetivo;
  // Cota inferior que mantiene 1 + TIE_Periodo > 0 en todos los periodos.
  const maxFrac = Math.max(...periodos.map(p => fraccionAnio(p.fechaInicio, p.fechaFin, d.convencion)), 1);
  let lo = -0.9 / maxFrac;
  let hi = 1;
  while (f(hi) > 0) {
    hi *= 2;
    if (hi > 1e6) throw new DevengoError('No se encontró una TIE: los flujos no alcanzan a cubrir el monto neto.');
  }
  if (f(lo) < 0) throw new DevengoError('No se encontró una TIE: el monto neto excede los flujos aun con tasa negativa.');

  for (let i = 0; i < 300 && hi - lo > 1e-15; i++) {
    const mid = (lo + hi) / 2;
    if (f(mid) > 0) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}

// ─── Plan de interés efectivo (tabla de costo amortizado) ──────────────────

export function construirPlanEfectivo(d: DatosCredito): PlanEfectivo {
  const base = normalizarCalendario(d);
  const tieAnual = calcularTIE(d);
  const neto = montoNetoDesembolsado(d);
  const diferida = r2((d.comisionApertura || 0) - (d.costosDirectos || 0));

  const periodos: PeriodoEfectivo[] = [];
  let ca = neto;
  let amortAcum = 0;

  base.forEach((p, i) => {
    const tie = tiePeriodo(tieAnual, p.fechaInicio, p.fechaFin, d.convencion);
    const ultimo = i === base.length - 1;
    // El último periodo absorbe el redondeo: la comisión se amortiza completa.
    const amort = ultimo ? r2(diferida - amortAcum) : r2(ca * tie - p.interesNominal);
    const efectivo = r2(p.interesNominal + amort);
    const caFin = r2(ca + amort - p.capital);
    periodos.push({
      numero: p.numero,
      fechaInicio: p.fechaInicio,
      fechaFin: p.fechaFin,
      dias: diasEntre(p.fechaInicio, p.fechaFin),
      saldoInsolutoInicio: p.saldoInsolutoInicio,
      costoAmortizadoInicio: r2(ca),
      tiePeriodo: tie,
      interesEfectivo: efectivo,
      interesNominal: p.interesNominal,
      amortizacionComision: amort,
      capital: p.capital,
      flujo: r2(p.capital + p.interesNominal),
      costoAmortizadoFin: caFin,
    });
    amortAcum = r2(amortAcum + amort);
    ca = caFin;
  });

  return {
    tieAnual,
    convencion: d.convencion,
    montoNetoDesembolsado: neto,
    comisionDiferidaNeta: diferida,
    periodos,
    residualCostoAmortizado: r2(ca),
  };
}

// ─── UDI ────────────────────────────────────────────────────────────────────

export type BuscadorUdi = (fechaIso: string) => number;

/**
 * UDI simulada (MOCK) para desarrollo y pruebas: 8.600000 al 01/01/2026 y 4 %
 * de inflación anual capitalizada por día. NO usar en producción: Banxico
 * publica el valor oficial diario (serie SP68257).
 */
export const UDI_MOCK_ANCLA = { fecha: '2026-01-01', valor: 8.6, inflacionAnual: 0.04 };

export function udiMock(fechaIso: string): number {
  const t = diasEntre(UDI_MOCK_ANCLA.fecha, fechaIso) / 365;
  return Math.round(UDI_MOCK_ANCLA.valor * Math.pow(1 + UDI_MOCK_ANCLA.inflacionAnual, t) * 1e6) / 1e6;
}

/**
 * Buscador sobre valores publicados. Para una fecha sin publicar usa el último
 * valor anterior; si no hay ninguno anterior, lanza error (nunca inventa).
 */
export function crearBuscadorUdi(valores: { fecha: string; valor: number }[]): BuscadorUdi {
  const ord = [...valores]
    .map(v => ({ fecha: String(v.fecha).slice(0, 10), valor: Number(v.valor) }))
    .filter(v => v.valor > 0)
    .sort((a, b) => a.fecha.localeCompare(b.fecha));
  const exacto = new Map(ord.map(v => [v.fecha, v.valor]));
  return (fecha: string) => {
    const f = fecha.slice(0, 10);
    const v = exacto.get(f);
    if (v) return v;
    let lo = 0, hi = ord.length - 1, res = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (ord[mid].fecha <= f) { res = mid; lo = mid + 1; } else hi = mid - 1;
    }
    if (res < 0) throw new DevengoError(`No hay valor de UDI publicado al ${f}.`);
    return ord[res].valor;
  };
}

// ─── IVA ────────────────────────────────────────────────────────────────────

/** IVA de la comisión por apertura: se causa y cobra en la originación. */
export function ivaComisionApertura(comision: number, tasaIva: number): number {
  return r2(comision * tasaIva);
}

export function ajusteInflacionario(saldo: number, udiInicio: number, udiFin: number): number {
  if (!(udiInicio > 0)) throw new DevengoError('UDI inicial inválida.');
  return saldo * (udiFin / udiInicio - 1);
}

/** IVA de un interés nominal ya devengado, según el régimen del producto. */
export function ivaSobreInteres(params: {
  regimen: RegimenIvaInteres;
  tasaIva: number;
  interesNominal: number;
  saldoInsoluto?: number;
  udiInicio?: number;
  udiFin?: number;
}): { base: number; iva: number; ajusteInflacion: number } {
  const { regimen, tasaIva, interesNominal } = params;
  if (regimen === 'EXENTO') return { base: 0, iva: 0, ajusteInflacion: 0 };
  if (regimen === 'INTERES_NOMINAL') {
    return { base: r2(interesNominal), iva: r2(interesNominal * tasaIva), ajusteInflacion: 0 };
  }
  const ajuste = ajusteInflacionario(params.saldoInsoluto || 0, params.udiInicio || 0, params.udiFin || 0);
  const base = Math.max(0, interesNominal - ajuste);
  return { base: r2(base), iva: r2(base * tasaIva), ajusteInflacion: r2(ajuste) };
}

// ─── Etapas ─────────────────────────────────────────────────────────────────

export interface ParametrosEtapas {
  /** Días de atraso a partir de los cuales el crédito pasa a Etapa 2. */
  diasEtapa2: number;
  /** Días de atraso a partir de los cuales pasa a Etapa 3 (cartera vencida). */
  diasEtapa3: number;
}
export const ETAPAS_DEFAULT: ParametrosEtapas = { diasEtapa2: 31, diasEtapa3: 90 };

/**
 * Un crédito en Etapa 3 no regresa sólo porque baje la mora: requiere pago
 * sostenido (Criterio B-6). Mientras no se acredite, sigue en Etapa 3.
 */
export function determinarEtapa(
  diasMora: number,
  etapaAnterior: Etapa = 1,
  opts: { pagoSostenido?: boolean; params?: ParametrosEtapas } = {},
): Etapa {
  const p = opts.params || ETAPAS_DEFAULT;
  if (diasMora >= p.diasEtapa3) return 3;
  if (etapaAnterior === 3 && !opts.pagoSostenido) return 3;
  if (diasMora >= p.diasEtapa2) return 2;
  return 1;
}

// ─── Devengo diario ─────────────────────────────────────────────────────────

export interface ContextoDevengo {
  etapa: Etapa;
  regimenIva: RegimenIvaInteres;
  tasaIva: number;
  /** Obligatorio si el régimen es INTERES_REAL. */
  udi?: BuscadorUdi;
}

export interface DevengoDia {
  fecha: string;
  numeroPeriodo: number;
  /** n: día dentro del periodo (1..D). */
  diaPeriodo: number;
  diasPeriodo: number;
  etapa: Etapa;
  destino: DestinoDevengo;
  interesEfectivo: number;
  interesNominal: number;
  /** 0 en Etapa 3: la amortización se congela. */
  amortizacionComision: number;
  ivaInteres: number;
  /** Acumulados del periodo al cierre de este día (trazabilidad). */
  interesNominalAcumPeriodo: number;
  ajusteInflacionAcumPeriodo: number;
  udiInicioPeriodo: number | null;
  udiDia: number | null;
}

/** El periodo que devenga en `fecha`: fechaInicio < fecha ≤ fechaFin. */
export function periodoDeFecha(plan: PlanEfectivo, fecha: string): PeriodoEfectivo | null {
  const f = fecha.slice(0, 10);
  return plan.periodos.find(p => p.fechaInicio < f && f <= p.fechaFin) || null;
}

/** Monto acumulado al día n de D, redondeado: el devengo del día es la diferencia. */
const acumulado = (total: number, n: number, D: number) => (n <= 0 ? 0 : r2((total * n) / D));

function ivaAcumulado(p: PeriodoEfectivo, n: number, ctx: ContextoDevengo) {
  if (n <= 0) return { iva: 0, ajuste: 0, udiIni: null as number | null, udiDia: null as number | null };
  const nominal = acumulado(p.interesNominal, n, p.dias);
  if (ctx.regimenIva !== 'INTERES_REAL') {
    return { iva: ivaSobreInteres({ regimen: ctx.regimenIva, tasaIva: ctx.tasaIva, interesNominal: nominal }).iva, ajuste: 0, udiIni: null, udiDia: null };
  }
  if (!ctx.udi) throw new DevengoError('El régimen INTERES_REAL requiere valores de UDI.');
  const udiIni = ctx.udi(p.fechaInicio);
  const udiDia = ctx.udi(sumarDias(p.fechaInicio, n));
  const r = ivaSobreInteres({
    regimen: 'INTERES_REAL', tasaIva: ctx.tasaIva, interesNominal: nominal,
    saldoInsoluto: p.saldoInsolutoInicio, udiInicio: udiIni, udiFin: udiDia,
  });
  return { iva: r.iva, ajuste: r.ajusteInflacion, udiIni, udiDia };
}

/**
 * Devengo de un día. El IVA del día es la diferencia del IVA acumulado del
 * periodo: con interés real, el ajuste inflacionario cambia cada día y así el
 * total del periodo siempre es Max(0, Nominal − Ajuste) × tasa, sin arrastre.
 * Si en un día la UDI sube más que el interés devengado, el IVA del día sale
 * negativo: es la corrección del acumulado, no un error.
 */
export function devengoDelDia(plan: PlanEfectivo, fecha: string, ctx: ContextoDevengo): DevengoDia | null {
  const p = periodoDeFecha(plan, fecha);
  if (!p) return null;
  const n = diasEntre(p.fechaInicio, fecha);
  const D = p.dias;

  const nominal = r2(acumulado(p.interesNominal, n, D) - acumulado(p.interesNominal, n - 1, D));
  const amortBalance = r2(acumulado(p.amortizacionComision, n, D) - acumulado(p.amortizacionComision, n - 1, D));
  const ivaHoy = ivaAcumulado(p, n, ctx);
  const ivaAyer = ivaAcumulado(p, n - 1, ctx);

  const enOrden = ctx.etapa === 3;
  const amort = enOrden ? 0 : amortBalance;

  return {
    fecha: fecha.slice(0, 10),
    numeroPeriodo: p.numero,
    diaPeriodo: n,
    diasPeriodo: D,
    etapa: ctx.etapa,
    destino: enOrden ? 'CUENTAS_ORDEN' : 'BALANCE',
    interesEfectivo: r2(nominal + amort),
    interesNominal: nominal,
    amortizacionComision: amort,
    ivaInteres: r2(ivaHoy.iva - ivaAyer.iva),
    interesNominalAcumPeriodo: acumulado(p.interesNominal, n, D),
    ajusteInflacionAcumPeriodo: ivaHoy.ajuste,
    udiInicioPeriodo: ivaHoy.udiIni,
    udiDia: ivaHoy.udiDia,
  };
}

/** Devengo de cada día en (desde, hasta]: sirve para ponerse al corriente si faltó un cierre. */
export function devengoRango(plan: PlanEfectivo, desdeExclusivo: string, hasta: string, ctx: ContextoDevengo): DevengoDia[] {
  const out: DevengoDia[] = [];
  const n = diasEntre(desdeExclusivo, hasta);
  for (let i = 1; i <= n; i++) {
    const d = devengoDelDia(plan, sumarDias(desdeExclusivo, i), ctx);
    if (d) out.push(d);
  }
  return out;
}

// ─── Bolsas de IVA ──────────────────────────────────────────────────────────

export interface BolsaIva {
  /** IVA devengado en balance que el cliente aún no paga. */
  devengadoNoCobrado: number;
  /** IVA efectivamente cobrado: ya es pasivo fiscal por enterar. */
  trasladadoCobrado: number;
  /** IVA de intereses devengados en Etapa 3: sólo Cuentas de Orden. */
  cuentasOrden: number;
}

export const bolsaVacia = (): BolsaIva => ({ devengadoNoCobrado: 0, trasladadoCobrado: 0, cuentasOrden: 0 });

export function registrarDevengoIva(bolsa: BolsaIva, monto: number, destino: DestinoDevengo): BolsaIva {
  return destino === 'BALANCE'
    ? { ...bolsa, devengadoNoCobrado: r2(bolsa.devengadoNoCobrado + monto) }
    : { ...bolsa, cuentasOrden: r2(bolsa.cuentasOrden + monto) };
}

/**
 * Cobro de IVA de intereses: sale primero de lo devengado en balance, luego de
 * Cuentas de Orden. Lo cobrado de más (facturado antes de devengarse) también
 * se traslada y se informa aparte para conciliarlo.
 */
export function aplicarCobroIva(bolsa: BolsaIva, montoCobrado: number): {
  bolsa: BolsaIva; deDevengado: number; deCuentasOrden: number; sinDevengoPrevio: number;
} {
  const monto = r2(Math.max(0, montoCobrado));
  const deDevengado = r2(Math.min(monto, Math.max(0, bolsa.devengadoNoCobrado)));
  const deCuentasOrden = r2(Math.min(monto - deDevengado, Math.max(0, bolsa.cuentasOrden)));
  const sinDevengoPrevio = r2(monto - deDevengado - deCuentasOrden);
  return {
    bolsa: {
      devengadoNoCobrado: r2(bolsa.devengadoNoCobrado - deDevengado),
      cuentasOrden: r2(bolsa.cuentasOrden - deCuentasOrden),
      trasladadoCobrado: r2(bolsa.trasladadoCobrado + monto),
    },
    deDevengado,
    deCuentasOrden,
    sinDevengoPrevio,
  };
}

/**
 * Cobro de interés en Etapa 3: sale primero de lo que está en balance
 * (congelado al traspaso) y luego de cuentas de orden. `excedente` > 0 indica
 * que se cobra más de lo devengado.
 */
export function repartirCobroInteres(saldos: { balance: number; cuentasOrden: number }, montoCobrado: number): {
  deBalance: number; deCuentasOrden: number; excedente: number;
} {
  const monto = r2(Math.max(0, montoCobrado));
  const deBalance = r2(Math.min(monto, Math.max(0, saldos.balance)));
  const deCuentasOrden = r2(Math.min(monto - deBalance, Math.max(0, saldos.cuentasOrden)));
  return { deBalance, deCuentasOrden, excedente: r2(monto - deBalance - deCuentasOrden) };
}

// ─── Prepago ────────────────────────────────────────────────────────────────

/**
 * Prepago total: el saldo pendiente de la comisión diferida (sin IVA) se
 * reconoce al 100 % en resultados. Incluye lo congelado durante Etapa 3.
 * Negativo si los costos directos superaron la comisión: es gasto.
 */
export function aceleracionPorPrepago(plan: PlanEfectivo, amortizadaAcumulada: number): number {
  return r2(plan.comisionDiferidaNeta - amortizadaAcumulada);
}
