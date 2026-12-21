/**
 * originacionCuenta — arma la propuesta de originación en el módulo de devengo
 * a partir de lo que la solicitud guardó en J_CUENTAS_CORP_CLIENTES.data.
 *
 * Puro (sin base de datos): lo usan la Edge Function `devengo-normativo`
 * (GET /originacion/propuesta/:id, una cuenta a la vez) y las pruebas.
 *
 * De dónde sale cada dato:
 *   calendario      simulacion.resultado_simulacion (fechas dd/mm/aaaa)
 *   tasa, base      terminos_condiciones._raw (tasa en %, tipoCalculo 360/365)
 *   principal       Σ capital del calendario (se compara contra monto_aut)
 *   desembolso      fecha_disper; si no, fechaInicio; si no es anterior al
 *                   primer pago, un periodo antes del primer pago
 *   tipo de cartera header.tipo_persona: Física → CONSUMO, Moral → COMERCIAL
 *   comisión        comisiones[] cuyo tipo o descripción dice "apertura"
 * Todo es una propuesta: la pantalla la muestra y el usuario la confirma.
 */

export type TipoCartera = 'CONSUMO' | 'COMERCIAL' | 'COMERCIAL_GOBIERNO' | 'VIVIENDA';
export type Convencion = 'ACT/360' | 'ACT/365' | '30/360';

export interface PropuestaOriginacion {
  credito_id: string;
  producto_id: string | null;
  principal: number;
  tasa_nominal_anual: number;
  convencion: Convencion;
  fecha_desembolso: string;
  tipo_cartera: TipoCartera;
  comision_apertura: number;
  moneda: string;
  calendario: { numero: number; fechaPago: string; capital: number; interes: number | null }[];
}

export interface ResultadoPropuesta {
  /** null si faltan datos indispensables (ver errores). */
  propuesta: PropuestaOriginacion | null;
  errores: string[];
  advertencias: string[];
  /** Datos de la solicitud para identificarla en pantalla. */
  solicitud: { no_sol: string | null; cliente: string | null; tipo_persona: string | null; periodicidad: string | null };
}

const r2 = (x: number) => Math.round((x + Number.EPSILON) * 100) / 100;

/** "$1,234.50" / "1234.5" / 1234.5 → 1234.5 (NaN → 0). */
export function numero(v: unknown): number {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  const x = Number(String(v ?? '').replace(/[$,\s]/g, ''));
  return Number.isFinite(x) ? x : 0;
}

/** "30/05/2026" o "2026-05-30" (también con hora) → "2026-05-30"; otro formato → null. */
export function fechaIso(v: unknown): string | null {
  const s = String(v ?? '').trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return null;
}

const dia = (iso: string) => Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10));
const diasEntre = (a: string, b: string) => Math.round((dia(b) - dia(a)) / 86_400_000);
const sumarDias = (iso: string, n: number) => new Date(dia(iso) + n * 86_400_000).toISOString().slice(0, 10);
const sinAcentos = (s: unknown) => String(s ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

/** Mismo día `k` meses antes (o el último día de ese mes). */
function mesesAntes(iso: string, k = 1): string {
  const y = +iso.slice(0, 4), m = +iso.slice(5, 7) - 1 - k, d = +iso.slice(8, 10);
  const ultimo = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(d, ultimo))).toISOString().slice(0, 10);
}

/** Meses por periodo según la periodicidad de la solicitud (null si no se reconoce). */
export function mesesPorPeriodo(periodicidad: unknown): number | null {
  const p = sinAcentos(periodicidad);
  if (!p) return null;
  if (p.startsWith('mensual')) return 1;
  if (p.startsWith('bimestral')) return 2;
  if (p.startsWith('trimestral')) return 3;
  if (p.startsWith('cuatrimestral')) return 4;
  if (p.startsWith('semestral')) return 6;
  if (p.startsWith('anual')) return 12;
  return null;
}

/**
 * `data` de una cuenta puede venir como objeto, como texto JSON (incluso
 * codificado varias veces) o como objeto de llaves numéricas (un carácter por
 * llave). Siempre se decodifica UNA fila, nunca en SQL.
 */
export function decodificarJson(raw: unknown): Record<string, any> {
  let x: any = raw;
  for (let i = 0; i < 10; i++) {
    if (typeof x === 'string') {
      try { x = JSON.parse(x); } catch { break; }
    } else if (x && typeof x === 'object' && !Array.isArray(x) && '0' in x && '1' in x) {
      x = Object.keys(x).filter(k => /^\d+$/.test(k)).sort((a, b) => +a - +b).map(k => x[k]).join('');
    } else break;
  }
  return x && typeof x === 'object' && !Array.isArray(x) ? x : {};
}


/** Primer valor definido entre varias rutas. */
function primero(...vs: unknown[]) {
  return vs.find(v => v !== undefined && v !== null && v !== '');
}

export function propuestaOriginacion(
  rawData: unknown,
  cuenta: { id: string; producto_id?: string | null; monto_aut?: unknown; fecha_disper?: unknown; fecha_inicio?: unknown },
): ResultadoPropuesta {
  const errores: string[] = [];
  const advertencias: string[] = [];
  const d = decodificarJson(rawData);
  const sol = d.solicitud && typeof d.solicitud === 'object' ? d.solicitud : d;
  const header = sol.header ?? {};
  const terminos = sol.terminos_condiciones ?? {};
  const raw = terminos._raw ?? {};
  const params = terminos.parametros_simulacion ?? {};
  const sim = sol.simulacion ?? d.simulacion ?? d.default?.simulacion ?? {};

  const solicitud = {
    no_sol: header.no_sol ?? null,
    cliente: [header.nombre_persona, header.apellido_paterno_persona, header.apellido_materno_persona]
      .map(x => String(x ?? '').trim()).filter(Boolean).join(' ') || header.razon_social || null,
    tipo_persona: header.tipo_persona ?? null,
    periodicidad: primero(raw.frecuencia, params.periodicidad) as string ?? null,
  };

  // ── Calendario ──
  const filas: any[] = Array.isArray(sim.resultado_simulacion) ? sim.resultado_simulacion
    : Array.isArray(d.resultado_simulacion) ? d.resultado_simulacion : [];
  const calendario = filas.map((f, i) => ({
    numero: Number(f.no_pago ?? f.numero_pago ?? f.numero ?? i + 1),
    fechaPago: fechaIso(f.fecha_pago ?? f.fecha),
    capital: r2(numero(f.pago_capital ?? f.capital)),
    interes: f.pago_interes ?? f.interes,
  }));
  if (!calendario.length) errores.push('La solicitud no tiene tabla de amortización (simulacion.resultado_simulacion).');
  const sinFecha = calendario.filter(c => !c.fechaPago).map(c => c.numero);
  if (sinFecha.length) errores.push(`Pagos sin fecha válida: ${sinFecha.join(', ')}.`);
  for (let i = 1; i < calendario.length; i++) {
    const a = calendario[i - 1].fechaPago, b = calendario[i].fechaPago;
    if (a && b && b <= a) { errores.push(`El pago ${calendario[i].numero} (${b}) no es posterior al anterior (${a}).`); break; }
  }

  // ── Principal ──
  const sumaCapital = r2(calendario.reduce((s, c) => s + c.capital, 0));
  const montoAut = numero(cuenta.monto_aut);
  const principal = sumaCapital;
  if (!(principal > 0)) errores.push('El capital del calendario suma cero.');
  if (montoAut > 0 && Math.abs(montoAut - sumaCapital) > 1) {
    advertencias.push(`El capital del calendario (${sumaCapital.toFixed(2)}) difiere del monto autorizado (${montoAut.toFixed(2)}); se usa el del calendario.`);
  }

  // ── Tasa y base ──
  let tasa = numero(primero(raw.tasa, params.tasa_interes, terminos.tasa));
  if (tasa > 1) tasa = tasa / 100;   // capturada en porcentaje
  if (!(tasa > 0)) errores.push('La solicitud no tiene tasa de interés.');
  const base = String(primero(raw.tipoCalculo, sim.tipo_tabla, '360'));
  const convencion: Convencion = base.includes('30/360') ? '30/360' : base.includes('365') ? 'ACT/365' : 'ACT/360';
  if (String(raw.tipoTasa ?? 'Fija').toLowerCase() !== 'fija') {
    advertencias.push(`Tasa ${raw.tipoTasa}: el devengo usa la tasa capturada (${(tasa * 100).toFixed(4)} %) como fija.`);
  }

  // ── Fecha de desembolso ──
  const primerPago = calendario[0]?.fechaPago ?? null;
  let desembolso = fechaIso(cuenta.fecha_disper) ?? fechaIso(raw.fechaInicio) ?? fechaIso(cuenta.fecha_inicio);
  if (primerPago && (!desembolso || desembolso >= primerPago)) {
    const segundo = calendario[1]?.fechaPago;
    // Un periodo antes: por la periodicidad de la solicitud; si no se reconoce, por el
    // intervalo entre los dos primeros pagos (28-31 días = un mes); sin segundo pago, un mes.
    const meses = mesesPorPeriodo(solicitud.periodicidad);
    const intervalo = segundo && segundo > primerPago ? diasEntre(primerPago, segundo) : 0;
    const propuesto = meses ? mesesAntes(primerPago, meses)
      : intervalo === 0 || (intervalo >= 28 && intervalo <= 31) ? mesesAntes(primerPago, 1) : sumarDias(primerPago, -intervalo);
    advertencias.push(desembolso
      ? `La fecha de inicio (${desembolso}) no es anterior al primer pago (${primerPago}): se propone ${propuesto} (un periodo antes). Confírmela.`
      : `Sin fecha de dispersión: se propone ${propuesto} (un periodo antes del primer pago). Confírmela.`);
    desembolso = propuesto;
  }
  if (!desembolso) errores.push('No se pudo determinar la fecha de desembolso.');
  // El interés del primer pago de la solicitud delata el plazo real del primer periodo.
  const int1 = numero(calendario[0]?.interes);
  if (desembolso && primerPago && int1 > 0 && principal > 0 && tasa > 0) {
    const anio = convencion === 'ACT/365' ? 365 : 360;
    const diasImplicitos = Math.round((int1 / (principal * tasa)) * anio);
    const dias = diasEntre(desembolso, primerPago);
    if (Math.abs(diasImplicitos - dias) > 3) {
      advertencias.push(`El interés del primer pago (${int1.toFixed(2)}) corresponde a unos ${diasImplicitos} días, pero del desembolso (${desembolso}) al primer pago hay ${dias}: revise la fecha de desembolso.`);
    }
  }

  // ── Tipo de cartera ──
  const persona = sinAcentos(header.tipo_persona);
  let tipoCartera: TipoCartera = 'COMERCIAL';
  if (persona.startsWith('fisica')) tipoCartera = 'CONSUMO';
  else if (!persona.startsWith('moral')) advertencias.push('Sin tipo de persona: se propone cartera COMERCIAL.');

  // ── Comisión por apertura (sin IVA) ──
  const comisiones: any[] = Array.isArray(sol.comisiones) ? sol.comisiones : Array.isArray(d.comisiones) ? d.comisiones : [];
  const deApertura = comisiones.filter(c => sinAcentos(`${c?.tipoComision ?? c?.tipo_comision ?? ''} ${c?.descripcion ?? ''}`).includes('apertura'));
  const comision = r2(deApertura.reduce((s, c) => s + numero(c?.montoCalculado ?? c?.monto ?? c?.monto_calculado), 0));
  if (comisiones.length > deApertura.length) {
    advertencias.push(`${comisiones.length - deApertura.length} comisiones que no son de apertura no se difieren (se cobran aparte).`);
  }

  const propuesta: PropuestaOriginacion | null = errores.length ? null : {
    credito_id: cuenta.id,
    producto_id: cuenta.producto_id ?? header.producto_id ?? null,
    principal,
    tasa_nominal_anual: tasa,
    convencion,
    fecha_desembolso: desembolso!,
    tipo_cartera: tipoCartera,
    comision_apertura: comision,
    moneda: String(raw.moneda ?? 'MXN').toUpperCase(),
    calendario: calendario.map(c => ({
      numero: c.numero, fechaPago: c.fechaPago!, capital: c.capital,
      interes: c.interes === undefined || c.interes === null || c.interes === '' ? null : r2(numero(c.interes)),
    })),
  };
  return { propuesta, errores, advertencias, solicitud };
}
