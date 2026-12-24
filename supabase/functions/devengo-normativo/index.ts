/**
 * devengo-normativo — Edge Function del devengo de intereses por Método de
 * Interés Efectivo, control del IVA y su contabilización en el Motor Contable.
 *
 * Cálculo: _shared/devengoNormativo.ts · Eventos y pólizas: _shared/polizasDevengo.ts
 *
 * Función separada de make-server-7e2d13d9 a propósito: no comparte su arranque
 * (bootstrap de RPCs) ni su riesgo de despliegue.
 *
 * Dos niveles contables:
 *   Auxiliar  J_AUXILIAR_CONTABLE: renglón por crédito + fecha + evento + componente.
 *   Mayor     J_GL_JOURNAL_ENCABEZADO/DETALLE: una póliza por
 *             Fecha operativa + Producto + Moneda + Etapa + Evento.
 *
 * Rutas (prefijo /devengo-normativo):
 *   POST /originar                         EVT_CR_ORIG (en línea)
 *   POST /cierre-diario                    EVT_CR_DEV_EOD / EVT_CR_DEV_E3_ORD, EVT_CR_EXIGIBLE, EVT_CR_TRASP_E2, EVT_CR_TRASP_E3 (batch)
 *   POST /pago-ordinario                   EVT_CR_PAGO_ORD, o EVT_CR_PAGO_E3 en Etapa 3 (en línea);
 *                                          EVT_CR_REHAB_E1 al completar el pago sostenido;
 *                                          EVT_CR_REGRESO_E2_E1 si un crédito en Etapa 2 queda al corriente
 *   POST /reestructurar                    nuevo calendario (B-6: conserva la etapa y entra en observación)
 *   POST /prepago                          EVT_CR_PREPAGO, o EVT_CR_PREPAGO_E3 en Etapa 3 (en línea)
 *   POST /polizas/contabilizar             reintenta los renglones del auxiliar sin póliza
 *   POST /motor-contable/aplicar-plantilla escribe la plantilla en el Motor Contable de un producto
 *   GET  /plan/:id                         parámetros, plan, bolsas y acumulados
 *   GET  /originacion/candidatos           cuentas de productos con la plantilla aplicada (sin leer data)
 *   GET  /originacion/propuesta/:id        propuesta de originación desde la solicitud (una cuenta)
 *   GET  /creditos                         cartera del módulo: etapa, observación y exigible a la fecha valor
 *   POST /udis · POST /udis/mock           valores de UDI
 *
 * Simulador de Cierre Diario (EOD) — una sola transacción por cierre:
 *   GET  /eod/estado                       fecha operativa, UDI, último cierre, pólizas y conciliación
 *   POST /eod/fecha-operativa              inicializa o mueve la fecha operativa
 *   POST /eod/ejecutar                     valida → devenga → exigibles → Etapa 3 → contabiliza → concilia → fecha + 1
 *   POST /eod/revertir                     deshace el último cierre (operativo y contable)
 *
 * Ciclo de deterioro y rehabilitación (_shared/carteraEstado.ts): con tabla de
 * amortización (J_CREDITO_AMORTIZACIONES, se llena al originar) la etapa la
 * decide CarteraEstadoService con los parámetros del producto
 * (J_PRODUCTOS.data.carteraNormativa). Créditos sin esa tabla (originados antes)
 * siguen con la regla de días de mora de los avisos (J_FACTURAS).
 */
import { Hono } from "npm:hono";
import { cors } from "npm:hono/cors";
import postgres from "npm:postgres@3.4.5";
import {
  aceleracionPorPrepago, aplicarCobroIva, construirPlanEfectivo, crearBuscadorUdi, determinarEtapa,
  devengoRango, diasEntre, ivaComisionApertura, r2, repartirCobroInteres, sumarDias, udiMock, TASA_IVA_GENERAL,
  type BolsaIva, type ConvencionDias, type DatosCredito, type DevengoDia, type Etapa, type FilaCalendario,
  type PlanEfectivo, type RegimenIvaInteres,
} from "../_shared/devengoNormativo.ts";
import {
  agruparRenglones, COMPONENTES, construirPoliza, CUENTA_ETAPA2, CUENTAS, EVENTOS, EVT, fusionarMotorContable, movimientosCambioEtapa2,
  movimientosDevengo, movimientosOriginacion, movimientosExigible, movimientosPago, movimientosPagoE3, movimientosPrepago, movimientosPrepagoE3, movimientosRehabilitacion, movimientosReserva, movimientosTraspasoE3,
  payloadPoliza, plantillaMotorContable,
  type Movimiento, type RenglonAuxiliar,
} from "../_shared/polizasDevengo.ts";
import {
  conciliar, CUENTAS_CONCILIACION, folioEod, resumirCierre, type Conciliacion, type CuotaExigible, type EtiquetaCredito,
  type ResultadoCredito,
} from "../_shared/cierreDiario.ts";
import {
  CarteraEstadoService, esPagoUnico, etapaDeNumero, normalizarParametrosCartera, numeroDeEtapa, pendienteCuota,
  type CuotaCartera, type EstadoCartera, type EventoCartera, type ParametrosCarteraProducto,
  type ResultadoTransicion, type SubEstatusCartera,
} from "../_shared/carteraEstado.ts";
import { propuestaOriginacion } from "../_shared/originacionCuenta.ts";
import { componentesDePago } from "../_shared/pagoCartera.ts";
import {
  datosTallerProducto, escenario as escenarioSeed, ESCENARIOS, fechasPuestaAlDia, ID_CLIENTE_SEED, plazoMeses, PRODUCTOS_SEED,
  productoSeed, umbralesDe, type EscenarioSeed,
} from "../_shared/demoGobierno.ts";
import {
  cortesEstadoCuenta, exigibleAvisos, movimientosEje, planCartera, PRELACION_AVISO, type CreditoCartera, type CuotaDevengo,
} from "../_shared/carteraSeed.ts";
import {
  cobradoPorConcepto, esFinDeMes, estatusAviso, planSincronizacion, repartirEnLineas, type Concepto, type FacturaExistente,
} from "../_shared/carteraSync.ts";
import { normalizarParametrosDevengo, type ParametrosDevengoProducto } from "../_shared/productoDevengo.ts";
import { ajusteReserva, calcularReserva, normalizarParametrosReserva, type CalculoReserva, type ParametrosReserva } from "../_shared/reservas.ts";

const P = "/devengo-normativo";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, {
  prepare: false, max: 1, idle_timeout: 10, connect_timeout: 15, max_lifetime: 60,
});

const app = new Hono();
app.use("*", cors({
  origin: "*",
  allowHeaders: ["Content-Type", "Authorization", "apikey", "x-client-info"],
  allowMethods: ["GET", "POST", "OPTIONS"],
}));

const n = (v: unknown) => Number(v ?? 0) || 0;
const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v ?? "")).slice(0, 10);
const esIso = (v: unknown) => /^\d{4}-\d{2}-\d{2}$/.test(String(v ?? ""));
const hoy = () => new Date().toISOString().slice(0, 10);
/** Montos que J_CALEN_PAGOS_AMORTIZA guarda como texto ("$1,234.50"). */
const montoTexto = (v: unknown) => n(String(v ?? "").replace(/[$,\s]/g, ""));
const falla = (mensaje: string, status: number) => Object.assign(new Error(mensaje), { status });

const CONVENCIONES: ConvencionDias[] = ["ACT/360", "ACT/365", "30/360", "XIRR"];
/**
 * Tipos de cartera admitidos y su base de IVA de referencia. La base que se usa
 * sale del producto (tipo_base_iva, por omisión INTERES_NOMINAL); el interés real
 * con UDIS (LIVA 18-A) sólo si el producto lo elige.
 */
const REGIMEN_POR_CARTERA: Record<string, RegimenIvaInteres> = {
  COMERCIAL: "INTERES_NOMINAL",
  COMERCIAL_GOBIERNO: "INTERES_NOMINAL",   // Estados, Municipios, Organismos Descentralizados, APP
  CONSUMO: "INTERES_NOMINAL",
  VIVIENDA: "EXENTO",                      // LIVA 15-I
};

const ERRORES_DOMINIO = ["DevengoError", "CarteraEstadoError"];
const errorJson = (c: any, e: any) =>
  c.json({ error: e?.message ?? String(e), ...(e?.detalle ?? {}) }, ERRORES_DOMINIO.includes(e?.name) ? 422 : (e?.status || 500));

// ─── Lecturas ───────────────────────────────────────────────────────────────

async function leerPlan(tx: any, creditoId: string, param: any): Promise<PlanEfectivo> {
  const filas = await tx`
    SELECT * FROM "EFINANCIANET_DB"."J_CREDITO_PLAN_EFECTIVO"
    WHERE credito_id = ${creditoId}::uuid ORDER BY numero_periodo`;
  return {
    tieAnual: n(param.tie_anual),
    convencion: param.convencion_dias,
    montoNetoDesembolsado: n(param.monto_neto_desembolsado),
    comisionDiferidaNeta: n(param.comision_diferida_neta),
    residualCostoAmortizado: filas.length ? n(filas[filas.length - 1].costo_amortizado_fin) : 0,
    periodos: filas.map((f: any) => ({
      numero: f.numero_periodo,
      fechaInicio: iso(f.fecha_inicio),
      fechaFin: iso(f.fecha_fin),
      dias: f.dias,
      saldoInsolutoInicio: n(f.saldo_insoluto_inicio),
      costoAmortizadoInicio: n(f.costo_amortizado_inicio),
      tiePeriodo: n(f.tie_periodo),
      interesEfectivo: n(f.interes_efectivo),
      interesNominal: n(f.interes_nominal),
      amortizacionComision: n(f.amortizacion_comision),
      capital: n(f.capital),
      flujo: n(f.flujo),
      costoAmortizadoFin: n(f.costo_amortizado_fin),
    })),
  };
}

async function leerBolsaInteres(tx: any, creditoId: string, bloquear = false): Promise<BolsaIva> {
  const [b] = bloquear
    ? await tx`SELECT * FROM "EFINANCIANET_DB"."J_BOLSA_IVA" WHERE credito_id = ${creditoId}::uuid AND concepto = 'INTERES' FOR UPDATE`
    : await tx`SELECT * FROM "EFINANCIANET_DB"."J_BOLSA_IVA" WHERE credito_id = ${creditoId}::uuid AND concepto = 'INTERES'`;
  if (!b) throw falla("El crédito no está originado en el módulo de devengo.", 404);
  return { devengadoNoCobrado: n(b.iva_devengado_no_cobrado), trasladadoCobrado: n(b.iva_trasladado_cobrado), cuentasOrden: n(b.iva_cuentas_orden) };
}

async function guardarBolsaInteres(tx: any, creditoId: string, b: BolsaIva) {
  await tx`
    UPDATE "EFINANCIANET_DB"."J_BOLSA_IVA"
    SET iva_devengado_no_cobrado = ${b.devengadoNoCobrado}, iva_trasladado_cobrado = ${b.trasladadoCobrado},
        iva_cuentas_orden = ${b.cuentasOrden}, updated_at = now()
    WHERE credito_id = ${creditoId}::uuid AND concepto = 'INTERES'`;
}

/**
 * `data` de J_PRODUCTOS puede venir como objeto, como texto JSON (incluso
 * codificado varias veces) o como objeto de llaves numéricas. Se lee UNA fila.
 */
function decodificarData(raw: unknown): Record<string, any> {
  let x: any = raw;
  if (x && typeof x === "object" && !Array.isArray(x) && "0" in x && "1" in x) x = Object.values(x).join("");
  for (let i = 0; i < 10 && typeof x === "string"; i++) {
    try { x = JSON.parse(x); } catch { break; }
  }
  return x && typeof x === "object" && !Array.isArray(x) ? x : {};
}

/** `db` es `sql` o la transacción en curso (con max:1, dentro de una transacción sólo sirve `tx`). */
async function motorContableProducto(db: any, productoId: string, cache: Map<string, any[]>): Promise<any[]> {
  if (cache.has(productoId)) return cache.get(productoId)!;
  const [p] = await db`SELECT data FROM "EFINANCIANET_DB"."J_PRODUCTOS" WHERE id = ${productoId}::uuid`;
  const motor = decodificarData(p?.data).motorContable;
  const r = Array.isArray(motor) ? motor : [];
  cache.set(productoId, r);
  return r;
}

/** Cuentas de Etapa 2 del catálogo (id y nombre) para sustituir las de Etapa 1 en pólizas de Etapa 2. */
async function cuentasEtapa2(db: any): Promise<{ id: string; cuenta_gl: string; nombre: string }[]> {
  return await db`
    SELECT id::text, cuenta_gl, nombre FROM "EFINANCIANET_DB"."J_CATALOGO_CATALOGOS_CONTABLES"
    WHERE upper(cuenta_gl) IN ${db(Object.values(CUENTA_ETAPA2).map(c => c.toUpperCase()))}`;
}

/** Etiquetas del panel: BULLET (producto de pago único) y REESTRUCTURADO. */
function etiquetasCredito(param: any, pc: ParametrosCarteraProducto | null): EtiquetaCredito[] {
  const r: EtiquetaCredito[] = [];
  if (pc && esPagoUnico(pc.esquema_amortizacion)) r.push("BULLET");
  if (param?.es_reestructurado === true) r.push("REESTRUCTURADO");
  return r;
}

// ─── Estado de cartera (CarteraEstadoService) ───────────────────────────────

/** Parámetros de cartera del producto (J_PRODUCTOS.data.carteraNormativa). Lee UNA fila por producto. */
async function parametrosCartera(
  db: any, productoId: string, cache: Map<string, ParametrosCarteraProducto>,
): Promise<ParametrosCarteraProducto> {
  if (cache.has(productoId)) return cache.get(productoId)!;
  const [p] = await db`SELECT data FROM "EFINANCIANET_DB"."J_PRODUCTOS" WHERE id = ${productoId}::uuid`;
  let r: ParametrosCarteraProducto;
  try {
    r = normalizarParametrosCartera(decodificarData(p?.data).carteraNormativa);
  } catch (e: any) {
    throw falla(`Producto ${productoId}: ${e?.message ?? e}. Corríjalo en el Taller de Productos.`, 422);
  }
  cache.set(productoId, r);
  return r;
}

/** Tipo de cartera, base de IVA y convención del producto (carteraNormativa). Una fila por producto. */
async function parametrosDevengo(db: any, productoId: string): Promise<ParametrosDevengoProducto> {
  const [p] = await db`SELECT data FROM "EFINANCIANET_DB"."J_PRODUCTOS" WHERE id = ${productoId}::uuid`;
  try {
    return normalizarParametrosDevengo(decodificarData(p?.data).carteraNormativa);
  } catch (e: any) {
    throw falla(`Producto ${productoId}: ${e?.message ?? e}. Corríjalo en el Taller de Productos.`, 422);
  }
}

/** PI por etapa y severidad del producto (valores de ejemplo en carteraNormativa). Lee UNA fila por producto. */
async function parametrosReserva(
  db: any, productoId: string, cache: Map<string, ParametrosReserva>,
): Promise<ParametrosReserva> {
  if (cache.has(productoId)) return cache.get(productoId)!;
  const [p] = await db`SELECT data FROM "EFINANCIANET_DB"."J_PRODUCTOS" WHERE id = ${productoId}::uuid`;
  let r: ParametrosReserva;
  try {
    r = normalizarParametrosReserva(decodificarData(p?.data).carteraNormativa);
  } catch (e: any) {
    throw falla(`Producto ${productoId}: ${e?.message ?? e}. Corríjalo en el Taller de Productos.`, 422);
  }
  cache.set(productoId, r);
  return r;
}

interface AjusteReserva extends CalculoReserva { constituida_antes: number; ajuste: number }

/**
 * Recalcula la estimación preventiva del crédito con sus saldos YA actualizados
 * (etapa, capital, interés en balance) y registra la diferencia contra la
 * constituida como EVT_CR_RESERVA (positivo constituye, negativo libera).
 * Se llama al final del cierre de cada crédito y de cada operación en línea.
 */
async function ajustarReserva(
  tx: any, creditoId: string, fecha: string, cierreId: string | null = null,
  cache: Map<string, ParametrosReserva> = new Map(),
): Promise<AjusteReserva> {
  const [p] = await tx`
    SELECT * FROM "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM" WHERE credito_id = ${creditoId}::uuid`;
  const pr = await parametrosReserva(tx, String(p.producto_id), cache);
  const calc = calcularReserva({
    etapa: Number(p.etapa), capital: n(p.saldo_capital), interesDevengado: n(p.interes_devengado_no_cobrado),
    activo: p.estatus === "ACTIVO",
  }, pr);
  const antes = n(p.reserva_constituida);
  const ajuste = ajusteReserva(antes, calc.reserva);
  if (ajuste !== 0) {
    await registrarAuxiliar(tx, p, fecha, Number(p.etapa), movimientosReserva(ajuste),
      `RESERVA E${p.etapa} PI=${calc.pi}% SP=${calc.severidad}% EI=${calc.ei}`, cierreId);
    await tx`
      UPDATE "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM"
      SET reserva_constituida = ${calc.reserva}, updated_at = now() WHERE credito_id = ${creditoId}::uuid`;
  }
  return { ...calc, constituida_antes: antes, ajuste };
}

/** Estado de cartera del crédito; null si no tiene tabla de amortización (originado antes de este módulo). */
async function leerEstadoCartera(db: any, param: any): Promise<EstadoCartera | null> {
  const filas = await db`
    SELECT numero, fecha_vencimiento::text AS fecha_vencimiento,
           capital::float8 AS capital, interes::float8 AS interes, iva::float8 AS iva,
           monto_pagado::float8 AS monto_pagado, estatus_cuota, dias_atraso_cuota,
           contada_para_pago_sostenido, fecha_liquidacion::text AS fecha_liquidacion
    FROM "EFINANCIANET_DB"."J_CREDITO_AMORTIZACIONES"
    WHERE credito_id = ${String(param.credito_id)}::uuid ORDER BY numero`;
  if (!filas.length) return null;
  return {
    etapa_riesgo: etapaDeNumero(Number(param.etapa)),
    sub_estatus_cartera: (param.sub_estatus_cartera ?? "NORMAL") as SubEstatusCartera,
    dias_mora_maximo: Number(param.dias_mora_maximo || 0),
    contador_pago_sostenido: Number(param.contador_pago_sostenido || 0),
    es_reestructurado: param.es_reestructurado === true,
    cuotas: filas.map((f: any): CuotaCartera => ({
      numero: Number(f.numero),
      fecha_vencimiento: f.fecha_vencimiento,
      capital: n(f.capital), interes: n(f.interes), iva: n(f.iva), monto_pagado: n(f.monto_pagado),
      estatus_cuota: f.estatus_cuota,
      dias_atraso_cuota: Number(f.dias_atraso_cuota || 0),
      contada_para_pago_sostenido: f.contada_para_pago_sostenido === true,
      fecha_liquidacion: f.fecha_liquidacion ?? null,
    })),
  };
}

const CAMPOS_CUOTA = ["monto_pagado", "estatus_cuota", "dias_atraso_cuota", "contada_para_pago_sostenido", "fecha_liquidacion", "iva"] as const;

/**
 * Persiste el resultado de una transición: cuotas que cambiaron, columnas de
 * cartera del maestro y bitácora. La etapa la escribe el llamador (el EOD junto
 * con el devengo; el pago junto con la póliza de rehabilitación).
 */
async function guardarEstadoCartera(
  tx: any, creditoId: string, antes: EstadoCartera, despues: EstadoCartera, eventos: EventoCartera[],
  ctx: { fecha: string; origen: "EOD" | "PAGO" | "REESTRUCTURA"; cierreId?: string | null },
) {
  const previas = new Map(antes.cuotas.map(c => [c.numero, c]));
  const cambios = despues.cuotas
    .filter(c => {
      const a = previas.get(c.numero);
      return !a || CAMPOS_CUOTA.some(k => (a[k] ?? null) !== (c[k] ?? null));
    })
    .map(c => ({
      numero: c.numero, monto_pagado: c.monto_pagado, estatus_cuota: c.estatus_cuota,
      dias_atraso_cuota: c.dias_atraso_cuota, contada_para_pago_sostenido: c.contada_para_pago_sostenido,
      fecha_liquidacion: c.fecha_liquidacion ?? null, iva: c.iva,
    }));
  if (cambios.length) {
    // Un solo UPDATE para todas las cuotas; el json se arma aquí, no se lee de una columna.
    await tx`
      UPDATE "EFINANCIANET_DB"."J_CREDITO_AMORTIZACIONES" a
      SET monto_pagado = c.monto_pagado, estatus_cuota = c.estatus_cuota, dias_atraso_cuota = c.dias_atraso_cuota,
          contada_para_pago_sostenido = c.contada_para_pago_sostenido, fecha_liquidacion = c.fecha_liquidacion,
          iva = c.iva, updated_at = now()
      FROM jsonb_to_recordset(${tx.json(cambios)}::jsonb) AS c(
        numero int, monto_pagado numeric, estatus_cuota text, dias_atraso_cuota int,
        contada_para_pago_sostenido boolean, fecha_liquidacion date, iva numeric)
      WHERE a.credito_id = ${creditoId}::uuid AND a.numero = c.numero`;
  }
  await tx`
    UPDATE "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM"
    SET sub_estatus_cartera = ${despues.sub_estatus_cartera}, dias_mora_maximo = ${despues.dias_mora_maximo},
        contador_pago_sostenido = ${despues.contador_pago_sostenido},
        es_reestructurado = ${despues.es_reestructurado === true}, updated_at = now()
    WHERE credito_id = ${creditoId}::uuid`;
  if (eventos.length) {
    await tx`
      INSERT INTO "EFINANCIANET_DB"."J_CREDITO_ESTADO_BITACORA" ${tx(eventos.map(e => ({
        credito_id: creditoId, fecha_operativa: ctx.fecha, origen: ctx.origen, evento: e.tipo,
        etapa_anterior: antes.etapa_riesgo, etapa_nueva: despues.etapa_riesgo,
        sub_estatus_anterior: antes.sub_estatus_cartera, sub_estatus_nuevo: despues.sub_estatus_cartera,
        contador_pago_sostenido: despues.contador_pago_sostenido,
        numero_cuota: "numero" in e ? e.numero : null,
        detalle: JSON.stringify(e),
        eod_cierre_id: ctx.cierreId ?? null,
      })))}`;
  }
}

// ─── Auxiliar y pólizas ─────────────────────────────────────────────────────

async function registrarAuxiliar(
  tx: any, param: any, fecha: string, etapa: number, movs: Movimiento[], referencia: string | null,
  cierreId: string | null = null,
) {
  if (!movs.length) return;
  await tx`
    INSERT INTO "EFINANCIANET_DB"."J_AUXILIAR_CONTABLE" ${tx(movs.map(m => ({
      credito_id: param.credito_id, fecha_operativa: fecha, producto_id: param.producto_id, moneda: param.moneda,
      etapa, evento_codigo: m.evento, componente_codigo: m.componente, monto: m.monto, referencia,
      eod_cierre_id: cierreId,
    })))}`;
}

interface GrupoPendiente { fecha_operativa: unknown; producto_id: string; moneda: string; etapa: number; evento_codigo: string }

/**
 * Convierte en UNA póliza los renglones sin póliza de un grupo, dentro de `tx`.
 * Lanza 422 si no cuadra o el producto no tiene la guía (el llamador decide
 * si eso revierte sólo el grupo o todo el cierre).
 */
async function contabilizarGrupo(
  tx: any, g: GrupoPendiente, motor: any[],
  filtro: { creditoId?: string | null; cierreId?: string | null },
  extra: Record<string, unknown> = {},
) {
  const fecha = iso(g.fecha_operativa);
  const credito = filtro.creditoId ?? null;
  const cierre = filtro.cierreId ?? null;
  const journalId = crypto.randomUUID();
  // Marcar y leer en un solo paso: dos procesos simultáneos no toman el mismo renglón.
  const filas: RenglonAuxiliar[] = await tx`
    UPDATE "EFINANCIANET_DB"."J_AUXILIAR_CONTABLE" SET journal_id = ${journalId}::uuid
    WHERE journal_id IS NULL
      AND fecha_operativa = ${fecha}::date AND producto_id = ${g.producto_id}::uuid
      AND moneda = ${g.moneda} AND etapa = ${g.etapa} AND evento_codigo = ${g.evento_codigo}
      AND (${credito}::uuid IS NULL OR credito_id = ${credito}::uuid)
      AND (${cierre}::uuid IS NULL OR eod_cierre_id = ${cierre}::uuid)
    RETURNING credito_id::text, fecha_operativa::text, producto_id::text, moneda, etapa,
              evento_codigo, componente_codigo, monto::float8 AS monto`;
  if (!filas.length) return null;

  const [grupo] = agruparRenglones(filas);
  const poliza = construirPoliza(grupo, motor, Number(g.etapa) === 2 ? await cuentasEtapa2(tx) : []);
  if (!poliza.ok) {
    throw falla(`${g.evento_codigo} · ${fecha} · etapa ${g.etapa}: ${poliza.error}`, 422);
  }
  const { encabezado: e, detalle } = payloadPoliza(grupo, poliza);

  await tx`
    INSERT INTO "EFINANCIANET_DB"."J_GL_JOURNAL_ENCABEZADO"
      (id, journal_date, producto_id, event_code, account_id, currency, total_debit, total_credit, status, created_at, data)
    VALUES (${journalId}::uuid, ${e.journal_date}::date, ${e.producto_id}::uuid, ${e.event_code},
            ${e.account_id}::uuid, ${e.currency}, ${e.total_debit}, ${e.total_credit}, ${e.status}, now(),
            ${tx.json({ ...e.data, ...extra })})`;
  await tx`
    INSERT INTO "EFINANCIANET_DB"."J_GL_JOURNAL_DETALLE" ${tx(detalle.map(d => ({ journal_id: journalId, ...d })))}`;
  return { journal_id: journalId, creditos: grupo.creditos.length, total: poliza.totalDebito, partidas: detalle.length };
}

/**
 * Convierte en pólizas los renglones del auxiliar sin journal_id, una por
 * Fecha + Producto + Moneda + Etapa + Evento. Cada póliza es atómica: si no
 * cuadra o el producto no tiene la guía, sus renglones quedan pendientes.
 *
 * Con `creditoId` (eventos en línea) sólo toma los renglones de ese crédito, así
 * la póliza en línea es de un solo crédito y lleva su account_id.
 */
async function contabilizarPendientes(f: { hasta?: string; creditoId?: string; maxGrupos?: number }) {
  const credito = f.creditoId ?? null;
  const hasta = f.hasta ?? null;
  const grupos = await sql`
    SELECT DISTINCT fecha_operativa, producto_id, moneda, etapa, evento_codigo
    FROM "EFINANCIANET_DB"."J_AUXILIAR_CONTABLE"
    WHERE journal_id IS NULL
      AND (${hasta}::date IS NULL OR fecha_operativa <= ${hasta}::date)
      AND (${credito}::uuid IS NULL OR credito_id = ${credito}::uuid)
    ORDER BY fecha_operativa, producto_id, moneda, etapa, evento_codigo`;

  const cache = new Map<string, any[]>();
  const polizas: any[] = [];
  const errores: any[] = [];

  const lote = f.maxGrupos ? grupos.slice(0, f.maxGrupos) : grupos;
  for (const g of lote) {
    const clave = { fecha_operativa: iso(g.fecha_operativa), producto_id: g.producto_id, moneda: g.moneda, etapa: g.etapa, evento: g.evento_codigo };
    try {
      const motor = await motorContableProducto(sql, String(g.producto_id), cache);
      // Cada póliza en su propia transacción: si una falla, las demás siguen.
      const res = await sql.begin((tx: any) => contabilizarGrupo(tx, g as GrupoPendiente, motor, { creditoId: credito }));
      if (res) polizas.push({ ...clave, ...res });
    } catch (e: any) {
      errores.push({ ...clave, error: e?.message ?? String(e) });
    }
  }
  return { polizas, errores, restantes: grupos.length - lote.length };
}

interface OriginacionEnTx {
  creditoId: string; productoId: string; datos: DatosCredito; tipoCartera: string;
  regimen: RegimenIvaInteres; tasaIva: number; moneda: string; diasEtapa2?: number; diasEtapa3?: number;
}

/**
 * Originación dentro de `tx` (EVT_CR_ORIG): maestro, plan efectivo, tabla de
 * amortización, bolsas de IVA, auxiliar y reserva inicial. No contabiliza: el
 * llamador corre contabilizarPendientes después del COMMIT. La usan /originar y
 * la precarga de la demo de gobierno.
 */
async function originarEnTx(tx: any, o: OriginacionEnTx) {
  const { creditoId, productoId, datos, tipoCartera, regimen, tasaIva, moneda } = o;
  const convencion = datos.convencion;
  const b = { dias_etapa2: o.diasEtapa2, dias_etapa3: o.diasEtapa3 };
  const plan = construirPlanEfectivo(datos);
  const ivaComision = ivaComisionApertura(datos.comisionApertura, tasaIva);
  const [previo] = await tx`
    SELECT 1 FROM "EFINANCIANET_DB"."J_AUXILIAR_CONTABLE" WHERE credito_id = ${creditoId}::uuid LIMIT 1`;
  if (previo) throw falla("El crédito ya tiene movimientos contables: no se puede volver a originar.", 409);

  await tx`DELETE FROM "EFINANCIANET_DB"."J_BOLSA_IVA_MOV" WHERE credito_id = ${creditoId}::uuid`;
  await tx`DELETE FROM "EFINANCIANET_DB"."J_BOLSA_IVA" WHERE credito_id = ${creditoId}::uuid`;
  await tx`DELETE FROM "EFINANCIANET_DB"."J_CREDITO_PLAN_EFECTIVO" WHERE credito_id = ${creditoId}::uuid`;
  await tx`DELETE FROM "EFINANCIANET_DB"."J_CREDITO_ESTADO_BITACORA" WHERE credito_id = ${creditoId}::uuid`;
  // Borra también sus cuotas (J_CREDITO_AMORTIZACIONES, ON DELETE CASCADE).
  await tx`DELETE FROM "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM" WHERE credito_id = ${creditoId}::uuid`;

  const [param] = await tx`
    INSERT INTO "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM"
      (credito_id, tipo_cartera, producto_id, moneda, fecha_desembolso, principal, comision_apertura,
       iva_comision_apertura, costos_directos, tasa_nominal_anual, convencion_dias, regimen_iva, tasa_iva,
       tie_anual, monto_neto_desembolsado, comision_diferida_neta, saldo_capital, dias_etapa2, dias_etapa3)
    VALUES (${creditoId}::uuid, ${tipoCartera}, ${productoId}::uuid, ${moneda}, ${datos.fechaDesembolso}::date,
       ${datos.principal}, ${datos.comisionApertura}, ${ivaComision}, ${datos.costosDirectos},
       ${datos.tasaNominalAnual}, ${convencion}, ${regimen}, ${tasaIva}, ${plan.tieAnual},
       ${plan.montoNetoDesembolsado}, ${plan.comisionDiferidaNeta}, ${datos.principal},
       ${n(b.dias_etapa2) || 31}, ${n(b.dias_etapa3) || 90})
    RETURNING credito_id, producto_id, moneda`;

  await tx`
    INSERT INTO "EFINANCIANET_DB"."J_CREDITO_PLAN_EFECTIVO" ${tx(plan.periodos.map(p => ({
      credito_id: creditoId, numero_periodo: p.numero, fecha_inicio: p.fechaInicio, fecha_fin: p.fechaFin,
      dias: p.dias, saldo_insoluto_inicio: p.saldoInsolutoInicio, costo_amortizado_inicio: p.costoAmortizadoInicio,
      tie_periodo: p.tiePeriodo, interes_efectivo: p.interesEfectivo, interes_nominal: p.interesNominal,
      amortizacion_comision: p.amortizacionComision, capital: p.capital, flujo: p.flujo,
      costo_amortizado_fin: p.costoAmortizadoFin,
    })))}`;

  // Tabla de amortización con estado por cuota (ciclo de deterioro y rehabilitación).
  // IVA de la cuota: estimado sobre el interés nominal; exento → 0. El EOD lo
  // fija al cerrar el periodo con el IVA devengado (sobre interés real depende de la UDI).
  const ivaCuota = (interes: number) => (regimen === "INTERES_NOMINAL" ? r2(interes * tasaIva) : 0);
  await tx`
    INSERT INTO "EFINANCIANET_DB"."J_CREDITO_AMORTIZACIONES" ${tx(plan.periodos.map(p => ({
      credito_id: creditoId, numero: p.numero, fecha_vencimiento: p.fechaFin,
      capital: r2(p.capital), interes: r2(p.interesNominal), iva: ivaCuota(p.interesNominal),
    })))}`;

  // IVA de la comisión: se causa y se cobra al originar → directo a trasladado cobrado.
  await tx`
    INSERT INTO "EFINANCIANET_DB"."J_BOLSA_IVA" (credito_id, concepto, iva_trasladado_cobrado)
    VALUES (${creditoId}::uuid, 'COMISION_APERTURA', ${ivaComision}), (${creditoId}::uuid, 'INTERES', 0)`;
  if (ivaComision > 0) {
    await tx`
      INSERT INTO "EFINANCIANET_DB"."J_BOLSA_IVA_MOV" (credito_id, concepto, fecha, tipo, monto)
      VALUES (${creditoId}::uuid, 'COMISION_APERTURA', ${datos.fechaDesembolso}::date, 'ORIGINACION', ${ivaComision})`;
  }

  await registrarAuxiliar(tx, param, datos.fechaDesembolso, 1, movimientosOriginacion({
    principal: datos.principal, comision: datos.comisionApertura, ivaComision, costosDirectos: datos.costosDirectos,
  }), "ORIGINACION");
  await ajustarReserva(tx, creditoId, datos.fechaDesembolso);
  
  return { plan, ivaComision };
}

// ─── POST /originar — EVT_CR_ORIG ───────────────────────────────────────────

app.post(`${P}/originar`, async (c) => {
  try {
    const b = await c.req.json();
    const creditoId = String(b.credito_id || "");
    if (!creditoId) return c.json({ error: "credito_id es requerido" }, 400);
    if (!esIso(b.fecha_desembolso)) return c.json({ error: "fecha_desembolso (aaaa-mm-dd) es requerida" }, 400);

    // Sólo la columna física: no se lee el jsonb de la cuenta.
    const [cuenta] = await sql`
      SELECT producto_id FROM "EFINANCIANET_DB"."J_CUENTAS_CORP_CLIENTES" WHERE id = ${creditoId}::uuid`;
    if (!cuenta) return c.json({ error: "El crédito no existe en J_CUENTAS_CORP_CLIENTES" }, 404);
    const productoId = b.producto_id || cuenta.producto_id;
    if (!productoId) return c.json({ error: "El crédito no tiene producto: no se puede contabilizar" }, 422);

    // Defaults del producto (Taller → Cartera normativa): IVA sobre interés nominal y Actual/360.
    // Lo que venga en el cuerpo (el contrato) prevalece.
    const pd = await parametrosDevengo(sql, String(productoId));
    const tipoCartera = String(b.tipo_cartera || pd.tipo_cartera).toUpperCase();
    const convencion = String(b.convencion || pd.convencion_dias).toUpperCase() as ConvencionDias;
    if (!REGIMEN_POR_CARTERA[tipoCartera]) return c.json({ error: `tipo_cartera debe ser ${Object.keys(REGIMEN_POR_CARTERA).join(", ")}` }, 400);
    if (!CONVENCIONES.includes(convencion)) return c.json({ error: `convencion debe ser una de ${CONVENCIONES.join(", ")}` }, 400);
    const regimen: RegimenIvaInteres = b.regimen_iva || pd.tipo_base_iva;
    const tasaIva = b.tasa_iva != null ? n(b.tasa_iva) : TASA_IVA_GENERAL;
    const moneda = String(b.moneda || "MXN").toUpperCase();

    let calendario: FilaCalendario[] = Array.isArray(b.calendario) ? b.calendario : [];
    if (!calendario.length) {
      const filas = await sql`
        SELECT numero_pago, fecha::date AS fecha, capital::text AS capital, interes::text AS interes
        FROM "EFINANCIANET_DB"."J_CALEN_PAGOS_AMORTIZA"
        WHERE cotizacion_id = ${creditoId}::uuid ORDER BY numero_pago`;
      calendario = filas.map((f: any) => ({
        numero: Number(f.numero_pago), fechaPago: iso(f.fecha),
        capital: montoTexto(f.capital), interes: montoTexto(f.interes),
      }));
    }
    if (!calendario.length) return c.json({ error: "El crédito no tiene calendario en J_CALEN_PAGOS_AMORTIZA ni en el cuerpo." }, 422);

    const datos: DatosCredito = {
      fechaDesembolso: b.fecha_desembolso,
      principal: n(b.principal),
      comisionApertura: n(b.comision_apertura),
      costosDirectos: n(b.costos_directos),
      tasaNominalAnual: n(b.tasa_nominal_anual),
      convencion,
      calendario,
    };
    const { plan, ivaComision } = await sql.begin(async (tx: any) => {
      const r = await originarEnTx(tx, {
        creditoId, productoId, datos, tipoCartera, regimen, tasaIva, moneda,
        diasEtapa2: n(b.dias_etapa2), diasEtapa3: n(b.dias_etapa3),
      });
      await enCartera(tx, (sp: any) => sincronizarCartera(sp, creditoId));
      return r;
    });

    const contable = await contabilizarPendientes({ creditoId });
    return c.json({
      ok: true,
      credito_id: creditoId,
      tie_anual: plan.tieAnual,
      monto_neto_desembolsado: plan.montoNetoDesembolsado,
      comision_diferida_neta: plan.comisionDiferidaNeta,
      iva_comision_apertura: ivaComision,
      abono_bancos: r2(datos.principal - datos.comisionApertura - ivaComision - (datos.costosDirectos || 0)),
      regimen_iva: regimen,
      periodos: plan.periodos.length,
      residual_costo_amortizado: plan.residualCostoAmortizado,
      contable,
    }, 201);
  } catch (e: any) {
    return errorJson(c, e);
  }
});

// ─── Originación desde la solicitud y cartera del módulo ───────────────────

/**
 * Productos que pueden originar en el módulo: los que tienen EVT_CR_ORIG en su
 * Motor Contable (plantilla aplicada). J_PRODUCTOS son pocas filas y su `data`
 * es objeto: el filtro en SQL no decodifica texto.
 */
async function productosDevengo(db: any): Promise<{ id: string; nombre: string | null; type: string }[]> {
  return await db`
    SELECT id::text, type, COALESCE(data->>'nombre', data->>'name', data->>'tipoProducto') AS nombre
    FROM "EFINANCIANET_DB"."J_PRODUCTOS"
    WHERE jsonb_typeof(data) = 'object'
      AND jsonb_path_exists(data, '$.motorContable[*].evento.codigo ? (@ == "EVT_CR_ORIG")')
    ORDER BY 3`;
}

/** Cuentas de esos productos (sólo columnas físicas, sin leer `data`) y si ya están originadas. */
app.get(`${P}/originacion/candidatos`, async (c) => {
  try {
    const productos = await productosDevengo(sql);
    const ids = productos.map(p => p.id);
    const filtro = c.req.query("producto_id") || null;
    const cuentas = ids.length ? await sql`
      SELECT c.id::text AS credito_id, c.no_cuenta, c.no_sol, c.producto_id::text AS producto_id,
             c.monto_aut::text AS monto_aut, c.estatus_cuen, c.estatus_cart, c.fecha_disper::text AS fecha_disper,
             (p.credito_id IS NOT NULL) AS originado, p.estatus AS estatus_devengo
      FROM "EFINANCIANET_DB"."J_CUENTAS_CORP_CLIENTES" c
      LEFT JOIN "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM" p ON p.credito_id = c.id
      WHERE c.producto_id IN ${sql(ids)}
        AND (${filtro}::uuid IS NULL OR c.producto_id = ${filtro}::uuid)
      ORDER BY (p.credito_id IS NOT NULL), c.estatus_cuen NULLS LAST, c.no_cuenta
      LIMIT 500` : [];
    return c.json({
      productos,
      cuentas: cuentas.map((x: any) => ({ ...x, monto_aut: montoTexto(x.monto_aut) })),
    });
  } catch (e: any) {
    return errorJson(c, e);
  }
});

/** Propuesta de originación de UNA cuenta, leída de su solicitud (ver _shared/originacionCuenta.ts). */
app.get(`${P}/originacion/propuesta/:id`, async (c) => {
  try {
    const id = c.req.param("id");
    const [cta] = await sql`
      SELECT id::text, producto_id::text, monto_aut::text AS monto_aut, fecha_disper::text AS fecha_disper,
             fecha_inicio::text AS fecha_inicio, data
      FROM "EFINANCIANET_DB"."J_CUENTAS_CORP_CLIENTES" WHERE id = ${id}::uuid`;
    if (!cta) return c.json({ error: "La cuenta no existe" }, 404);
    const [ya] = await sql`SELECT estatus FROM "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM" WHERE credito_id = ${id}::uuid`;
    const r = propuestaOriginacion(cta.data, cta);
    return c.json({ ...r, ya_originado: !!ya, estatus_devengo: ya?.estatus ?? null });
  } catch (e: any) {
    return errorJson(c, e);
  }
});

/**
 * Créditos del módulo con su estado de cartera y lo exigible a su fecha valor
 * (último día devengado: los pagos se aplican a esa fecha). `exigible`: lo
 * pendiente de las cuotas vencidas a esa fecha, por componente, listo para
 * POST /pago-ordinario.
 */
app.get(`${P}/creditos`, async (c) => {
  try {
    const params = await sql`
      SELECT p.credito_id::text AS credito_id, p.producto_id::text AS producto_id, p.estatus, p.etapa,
             p.sub_estatus_cartera, p.contador_pago_sostenido, p.dias_mora_maximo, p.es_reestructurado,
             p.saldo_capital::float8 AS saldo_capital, p.tipo_cartera, p.regimen_iva, p.moneda,
             p.tasa_nominal_anual::float8 AS tasa_nominal_anual,
             COALESCE(p.ultima_fecha_devengo, p.fecha_desembolso)::text AS fecha_valor,
             p.fecha_desembolso::text AS fecha_desembolso, c.no_cuenta
      FROM "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM" p
      LEFT JOIN "EFINANCIANET_DB"."J_CUENTAS_CORP_CLIENTES" c ON c.id = p.credito_id
      ORDER BY (p.estatus = 'ACTIVO') DESC, p.etapa DESC, c.no_cuenta
      LIMIT 300`;
    const ids = params.map((p: any) => p.credito_id);
    const cuotas = ids.length ? await sql`
      SELECT credito_id::text AS credito_id, numero, fecha_vencimiento::text AS fecha_vencimiento,
             capital::float8 AS capital, interes::float8 AS interes, iva::float8 AS iva,
             monto_pagado::float8 AS monto_pagado, estatus_cuota, dias_atraso_cuota, contada_para_pago_sostenido
      FROM "EFINANCIANET_DB"."J_CREDITO_AMORTIZACIONES"
      WHERE credito_id IN ${sql(ids)} AND estatus_cuota <> 'PAGADA'
      ORDER BY credito_id, numero` : [];
    const productos = new Map((await productosDevengo(sql)).map(p => [p.id, p.nombre]));
    const cache = new Map<string, ParametrosCarteraProducto>();

    const out: any[] = [];
    for (const p of params) {
      let pc: ParametrosCarteraProducto | null = null;
      try { pc = await parametrosCartera(sql, String(p.producto_id), cache); } catch { pc = null; }
      const pend = cuotas.filter((q: any) => q.credito_id === p.credito_id)
        .map((q: any) => ({ ...q, pendiente: pendienteCuota(q as CuotaCartera) }));
      const vencidas = pend.filter((q: any) => q.fecha_vencimiento <= p.fecha_valor);
      const suma = (k: "capital" | "interes" | "iva") => r2(vencidas.reduce((s: number, q: any) => s + q.pendiente[k], 0));
      const siguiente = pend.find((q: any) => q.fecha_vencimiento > p.fecha_valor) ?? null;
      out.push({
        ...p,
        producto: productos.get(String(p.producto_id)) ?? null,
        etiquetas: etiquetasCredito(p, pc),
        requeridos: pc?.num_pagos_sostenidos_requeridos ?? null,
        cuotas_pendientes: pend.length,
        exigible: {
          cuotas: vencidas.map((q: any) => q.numero),
          capital: suma("capital"), interes: suma("interes"), iva: suma("iva"),
          total: r2(suma("capital") + suma("interes") + suma("iva")),
        },
        siguiente: siguiente ? {
          numero: siguiente.numero, fecha_vencimiento: siguiente.fecha_vencimiento, total: siguiente.pendiente.total,
        } : null,
      });
    }
    return c.json({ creditos: out });
  } catch (e: any) {
    return errorJson(c, e);
  }
});

// ─── POST /cierre-diario ────────────────────────────────────────────────────

/** Días de atraso del aviso más antiguo sin pagar al corte. */
async function diasMora(db: any, creditoId: string, fecha: string): Promise<number> {
  const [r] = await db`
    SELECT COALESCE(MAX(${fecha}::date - fecha_compromiso::date), 0)::int AS dias
    FROM "EFINANCIANET_DB"."J_FACTURAS"
    WHERE solicitud_id = ${creditoId}::uuid
      AND sub_tipo = 'Amortizacion'
      AND COALESCE(tipo, 'Por Cobrar') <> 'Por Pagar'
      AND estatus NOT IN ('Pagado', 'Pagada') AND estatus NOT ILIKE 'cancel%'
      AND fecha_compromiso::date < ${fecha}::date`;
  return Math.max(0, Number(r?.dias || 0));
}

/**
 * Cierre de un crédito a `fecha` dentro de `tx` (no abre transacción propia:
 * el EOD mete todos los créditos en una sola). Orden:
 *   1. Devengo diario con la etapa vigente (balance en Etapas 1-2; cuentas de
 *      orden en Etapa 3 vía EVT_CR_DEV_E3_ORD).
 *   2. Cuotas exigibles (vencimiento + días de gracia del producto): estatus,
 *      días de atraso y EVT_CR_EXIGIBLE; reinicio del pago sostenido si aplica.
 *   3. Deterioro: criterio del producto → Etapa 3 y EVT_CR_TRASP_E3 sobre los
 *      saldos ya devengados y reclasificados hoy.
 * `cierreId` marca lo generado por un cierre EOD para poder revertirlo.
 * `productos` guarda los parámetros de cartera ya leídos en esta corrida.
 */
async function cerrarCredito(
  tx: any, param: any, fecha: string, permitirUdiMock: boolean, cierreId: string | null = null,
  productos: Map<string, ParametrosCarteraProducto> = new Map(),
  reservas: Map<string, ParametrosReserva> = new Map(),
): Promise<ResultadoCredito & { traspaso_e3?: Movimiento[]; cambio_e2?: Movimiento[]; eventos_cartera?: string[]; reserva?: AjusteReserva }> {
  const creditoId = String(param.credito_id);

  // Bloquea el crédito: dos cierres simultáneos no pueden devengar dos veces.
  const [actual] = await tx`
    SELECT * FROM "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM"
    WHERE credito_id = ${creditoId}::uuid FOR UPDATE`;
  const ultima = actual?.ultima_fecha_devengo ? iso(actual.ultima_fecha_devengo) : null;
  if (!actual || ultima !== (param.ultima_fecha_devengo ? iso(param.ultima_fecha_devengo) : null)) {
    throw new Error("Otro cierre avanzó este crédito mientras se calculaba; vuelva a ejecutar.");
  }
  const desde = ultima ?? iso(actual.fecha_desembolso);
  if (desde >= fecha) return { credito_id: creditoId, dias: 0 };

  const plan = await leerPlan(tx, creditoId, actual);
  const etapaPrev = Number(actual.etapa) as Etapa;

  // ── 1. Devengo diario ──────────────────────────────────────────────────────
  let udi;
  if (actual.regimen_iva === "INTERES_REAL") {
    const inicio = plan.periodos.find(p => p.fechaFin > desde)?.fechaInicio || desde;
    const valores = await tx`
      SELECT fecha, valor FROM "EFINANCIANET_DB"."J_UDIS"
      WHERE fecha BETWEEN (${inicio}::date - 10) AND ${fecha}::date
        AND (fuente <> 'MOCK' OR ${permitirUdiMock}::boolean)`;
    udi = crearBuscadorUdi(valores.map((v: any) => ({ fecha: iso(v.fecha), valor: n(v.valor) })));
  }

  // Con la etapa vigente al iniciar el cierre: el día en que cae a Etapa 3 se
  // devenga en balance y el traspaso lo reclasifica junto con el resto.
  const dias: DevengoDia[] = devengoRango(plan, desde, fecha, {
    etapa: etapaPrev, regimenIva: actual.regimen_iva, tasaIva: n(actual.tasa_iva), udi,
  });

  const suma = (pred: (d: DevengoDia) => boolean, k: keyof DevengoDia) =>
    r2(dias.filter(pred).reduce((s, d) => s + Number(d[k] || 0), 0));
  const enBalance = (d: DevengoDia) => d.destino === "BALANCE";
  const enOrden = (d: DevengoDia) => d.destino === "CUENTAS_ORDEN";

  if (dias.length) {
    await tx`
      INSERT INTO "EFINANCIANET_DB"."J_DEVENGO_DIARIO" ${tx(dias.map(d => ({
        credito_id: creditoId, fecha: d.fecha, tipo: "DIARIO",
        numero_periodo: d.numeroPeriodo, dia_periodo: d.diaPeriodo, dias_periodo: d.diasPeriodo,
        etapa: d.etapa, destino: d.destino,
        interes_efectivo: d.interesEfectivo, interes_nominal: d.interesNominal,
        amortizacion_comision: d.amortizacionComision, iva_interes: d.ivaInteres,
        interes_nominal_acum_periodo: d.interesNominalAcumPeriodo,
        ajuste_inflacion_acum_periodo: d.ajusteInflacionAcumPeriodo,
        udi_inicio_periodo: d.udiInicioPeriodo, udi_dia: d.udiDia,
        eod_cierre_id: cierreId,
      })))}`;
    // Auxiliar: cada día con su propia fecha operativa (EVT_CR_DEV_EOD o EVT_CR_DEV_E3_ORD).
    for (const d of dias) {
      await registrarAuxiliar(tx, actual, d.fecha, d.etapa, movimientosDevengo(d), `DEVENGO ${d.fecha}`, cierreId);
    }
  }

  const ivaBalance = suma(enBalance, "ivaInteres");
  const ivaOrden = suma(enOrden, "ivaInteres");
  const bolsaAntes = await leerBolsaInteres(tx, creditoId, true);
  const bolsa: BolsaIva = {
    ...bolsaAntes,
    devengadoNoCobrado: r2(bolsaAntes.devengadoNoCobrado + ivaBalance),
    cuentasOrden: r2(bolsaAntes.cuentasOrden + ivaOrden),
  };
  await guardarBolsaInteres(tx, creditoId, bolsa);
  const movsBolsa = [
    { tipo: "DEVENGO", monto: ivaBalance },
    { tipo: "CUENTAS_ORDEN", monto: ivaOrden },
  ].filter(m => m.monto !== 0);
  if (movsBolsa.length) {
    await tx`INSERT INTO "EFINANCIANET_DB"."J_BOLSA_IVA_MOV" ${tx(movsBolsa.map(m => ({
      credito_id: creditoId, concepto: "INTERES", fecha, tipo: m.tipo, monto: m.monto, eod_cierre_id: cierreId,
    })))}`;
  }

  // Saldos del auxiliar ya con el devengo de hoy.
  const capital = n(actual.saldo_capital);
  const interesDevengado = r2(n(actual.interes_devengado_no_cobrado) + suma(enBalance, "interesNominal"));
  const comisionPendiente = r2(n(actual.comision_diferida_neta) - n(actual.comision_amortizada_acum) - suma(enBalance, "amortizacionComision"));
  let capitalExigible = n(actual.capital_exigible);
  let interesExigible = n(actual.interes_exigible);

  // ── 2. Cuotas exigibles y 3. deterioro (CarteraEstadoService) ──────────────
  // Sin tabla de amortización (créditos anteriores): días de mora de los avisos.
  const cartera = await leerEstadoCartera(tx, actual);
  let transicion: ResultadoTransicion | null = null;
  let mora: number;
  let etapa: Etapa;
  let pc: ParametrosCarteraProducto | null = null;
  if (cartera) {
    pc = await parametrosCartera(tx, String(actual.producto_id), productos);
    transicion = CarteraEstadoService.cierreDiario(cartera, fecha, pc);
    mora = transicion.estado.dias_mora_maximo;
    etapa = numeroDeEtapa(transicion.estado.etapa_riesgo);

    // IVA de la cuota = IVA devengado del periodo, fijado al cerrarlo. Sobre interés
    // real sólo se conoce entonces (UDI); sobre nominal corrige el redondeo diario.
    // Así cobrar el 100 % de la cuota nunca excede el IVA devengado.
    const cerrados = plan.periodos.filter(p => p.fechaFin > desde && p.fechaFin <= fecha).map(p => p.numero);
    if (actual.regimen_iva !== "EXENTO" && cerrados.length) {
      // Más el IVA que una reestructura arrastró a la primera cuota nueva.
      const ivas = await tx`
        SELECT d.numero_periodo, (SUM(d.iva_interes) + COALESCE(MAX(a.iva_arrastre), 0))::float8 AS iva
        FROM "EFINANCIANET_DB"."J_DEVENGO_DIARIO" d
        LEFT JOIN "EFINANCIANET_DB"."J_CREDITO_AMORTIZACIONES" a
          ON a.credito_id = d.credito_id AND a.numero = d.numero_periodo
        WHERE d.credito_id = ${creditoId}::uuid AND d.tipo = 'DIARIO' AND d.numero_periodo IN ${tx(cerrados)}
        GROUP BY d.numero_periodo`;
      for (const v of ivas) {
        const cuota = transicion.estado.cuotas.find(c => c.numero === Number(v.numero_periodo));
        if (cuota && cuota.estatus_cuota !== "PAGADA") cuota.iva = r2(n(v.iva));
      }
    }
  } else {
    mora = await diasMora(tx, creditoId, fecha);
    etapa = determinarEtapa(mora, etapaPrev, {
      params: { diasEtapa2: Number(actual.dias_etapa2), diasEtapa3: Number(actual.dias_etapa3) },
    });
  }

  // EVT_CR_EXIGIBLE: sólo la cuota (capital + interés devengado). En Etapa 3 ya
  // todo está en cuentas de Etapa 3: cambia el estatus, no hay reclasificación.
  const exigibles: CuotaExigible[] = [];
  for (const ev of transicion?.eventos ?? []) {
    if (ev.tipo !== "CUOTA_EXIGIBLE") continue;
    const cuota = transicion!.estado.cuotas.find(c => c.numero === ev.numero)!;
    const pend = pendienteCuota(cuota);
    let cap = 0, int = 0;
    if (etapaPrev < 3) {
      // Tope: lo que el auxiliar tiene por vencer (nunca reclasifica de más).
      cap = r2(Math.max(0, Math.min(pend.capital, capital - capitalExigible)));
      int = r2(Math.max(0, Math.min(pend.interes, interesDevengado - interesExigible)));
      capitalExigible = r2(capitalExigible + cap);
      interesExigible = r2(interesExigible + int);
    }
    exigibles.push({
      numero: cuota.numero, monto: pend.total, capital: cap, interes: int, dias_atraso: cuota.dias_atraso_cuota,
      pendiente: { capital: pend.capital, interes: pend.interes, iva: pend.iva },
    });
  }
  const movsExigible = movimientosExigible({
    capital: r2(exigibles.reduce((t, e) => t + e.capital, 0)),
    interes: r2(exigibles.reduce((t, e) => t + e.interes, 0)),
  });
  if (movsExigible.length) {
    await registrarAuxiliar(tx, actual, fecha, etapaPrev, movsExigible,
      `EXIGIBLE cuotas ${exigibles.filter(e => e.capital || e.interes).map(e => e.numero).join(",")}`, cierreId);
  }

  // EVT_CR_TRASP_E3: el 100 % de los saldos de Etapa 1/2 (por vencer y exigibles) a Etapa 3.
  // El renglón lleva la etapa de ORIGEN: desde Etapa 2 la póliza abona las cuentas de Etapa 2.
  let traspaso: Movimiento[] = [];
  const criterio = transicion?.eventos.find(e => e.tipo === "TRASPASO_ETAPA3");
  if (etapaPrev < 3 && etapa === 3) {
    traspaso = movimientosTraspasoE3({
      capital, capitalExigible, interesDevengado, interesExigible,
      ivaDevengado: bolsa.devengadoNoCobrado, comisionPendiente,
    });
    const ref = criterio && criterio.tipo === "TRASPASO_ETAPA3"
      ? `TRASPASO_E3 ${criterio.criterio} mora=${criterio.dias_mora} principal=${criterio.dias_mora_principal} intereses=${criterio.dias_mora_intereses} cuotas=${criterio.cuotas_vencidas}`
      : `TRASPASO_E3 mora=${mora}`;
    await registrarAuxiliar(tx, actual, fecha, etapaPrev, traspaso, ref, cierreId);
    // En Etapa 3 no se distingue lo exigible: todo quedó en cuentas de Etapa 3.
    capitalExigible = 0;
    interesExigible = 0;
  }

  // EVT_CR_TRASP_E2 (Etapa 1 → 2) y, sólo en créditos sin tabla de amortización
  // (regla de avisos), EVT_CR_REGRESO_E2_E1 (2 → 1). Con tabla, el regreso es en línea al pagar.
  let cambioE2: Movimiento[] = [];
  if ((etapaPrev === 1 && etapa === 2) || (etapaPrev === 2 && etapa === 1)) {
    const evento = etapa === 2 ? EVT.TRASP_E2 : EVT.REGRESO_E2_E1;
    cambioE2 = movimientosCambioEtapa2(evento, {
      capital, capitalExigible, interesDevengado, interesExigible,
      ivaDevengado: bolsa.devengadoNoCobrado, comisionPendiente,
    });
    await registrarAuxiliar(tx, actual, fecha, etapaPrev, cambioE2, `${evento === EVT.TRASP_E2 ? "TRASPASO_E2" : "REGRESO_E1"} mora=${mora}`, cierreId);
  }

  await tx`
    UPDATE "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM"
    SET etapa = ${etapa}, dias_mora = ${mora},
        fecha_cambio_etapa = CASE WHEN etapa <> ${etapa} THEN ${fecha}::date ELSE fecha_cambio_etapa END,
        comision_amortizada_acum = comision_amortizada_acum + ${suma(enBalance, "amortizacionComision")},
        interes_devengado_no_cobrado = ${interesDevengado},
        interes_cuentas_orden = interes_cuentas_orden + ${suma(enOrden, "interesNominal")},
        capital_exigible = ${capitalExigible},
        interes_exigible = ${interesExigible},
        ultima_fecha_devengo = ${fecha}::date,
        updated_at = now()
    WHERE credito_id = ${creditoId}::uuid`;

  if (cartera && transicion) {
    await guardarEstadoCartera(tx, creditoId, cartera, transicion.estado, transicion.eventos, { fecha, origen: "EOD", cierreId });
  }

  // ── 4. Estimación preventiva con la etapa y los saldos de hoy ──────────────
  const reserva = await ajustarReserva(tx, creditoId, fecha, cierreId, reservas);

  return {
    reserva,
    credito_id: creditoId,
    dias: dias.length,
    etapa_anterior: etapaPrev,
    etapa,
    dias_mora: mora,
    traspaso_e3: traspaso.length > 0 ? traspaso : undefined,
    cambio_e2: cambioE2.length > 0 ? cambioE2 : undefined,
    etiquetas: etiquetasCredito(actual, pc),
    eventos_cartera: transicion?.eventos.length ? transicion.eventos.map(e => e.tipo) : undefined,
    exigibles: exigibles.length ? exigibles : undefined,
    criterio_e3: criterio && criterio.tipo === "TRASPASO_ETAPA3"
      ? {
        criterio: criterio.criterio, cuotas_vencidas: criterio.cuotas_vencidas,
        dias_mora_principal: criterio.dias_mora_principal, dias_mora_intereses: criterio.dias_mora_intereses,
      } : undefined,
    interes_nominal: suma(enBalance, "interesNominal"),
    interes_cuentas_orden: suma(enOrden, "interesNominal"),
    amortizacion_comision: suma(enBalance, "amortizacionComision"),
    iva_balance: ivaBalance,
    iva_cuentas_orden: ivaOrden,
  };
}

app.post(`${P}/cierre-diario`, async (c) => {
  try {
    const b = await c.req.json().catch(() => ({}));
    const fecha = String(b.fecha || "");
    if (!esIso(fecha)) return c.json({ error: "fecha (aaaa-mm-dd) es requerida" }, 400);
    const lote = Math.min(Math.max(Number(b.lote) || 200, 1), 1000);
    const permitirUdiMock = b.permitir_udi_mock === true;
    const creditoId = b.credito_id ?? null;

    // Por lotes y en serie: una corrida no satura la base.
    const params = await sql`
      SELECT * FROM "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM"
      WHERE estatus = 'ACTIVO'
        AND (ultima_fecha_devengo IS NULL OR ultima_fecha_devengo < ${fecha}::date)
        AND (${creditoId}::uuid IS NULL OR credito_id = ${creditoId}::uuid)
      ORDER BY credito_id
      LIMIT ${lote}`;

    const resultados: any[] = [];
    const errores: any[] = [];
    const productos = new Map<string, ParametrosCarteraProducto>();
    const reservasCache = new Map<string, ParametrosReserva>();
    for (const p of params) {
      // Aquí cada crédito es su propia transacción (el EOD, en cambio, es una sola).
      try { resultados.push(await sql.begin((tx: any) => cerrarCredito(tx, p, fecha, permitirUdiMock, null, productos, reservasCache))); }
      catch (e: any) { errores.push({ credito_id: p.credito_id, error: e?.message ?? String(e) }); }
    }
    const [pend] = await sql`
      SELECT COUNT(*)::int AS n FROM "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM"
      WHERE estatus = 'ACTIVO' AND (ultima_fecha_devengo IS NULL OR ultima_fecha_devengo < ${fecha}::date)`;

    // Mayor: pólizas sumarizadas de todo lo pendiente hasta la fecha. Si quedan
    // créditos por cerrar (otro lote), se contabilizan en la siguiente corrida.
    const contable = b.contabilizar === false ? null : await contabilizarPendientes({ hasta: fecha });

    return c.json({
      ok: errores.length === 0 && !contable?.errores.length,
      fecha, procesados: resultados.length, pendientes: pend.n, resultados, errores, contable,
    });
  } catch (e: any) {
    return errorJson(c, e);
  }
});

// ─── POST /pago-ordinario — EVT_CR_PAGO_ORD / EVT_CR_PAGO_E3 ───────────────

/**
 * Aplica el pago a las cuotas con CarteraEstadoService. Si completa el pago
 * sostenido: EVT_CR_REHAB_E1 (saldos de Etapa 3 a Etapa 1; lo que estaba en
 * cuentas de orden pasa a balance) y el devengo vuelve a balance.
 * `bolsa`: la bolsa de IVA ya con el cobro aplicado.
 */
async function aplicarPagoCartera(
  tx: any, param: any, fecha: string, monto: number, bolsa: BolsaIva, referencia: string | null,
) {
  const creditoId = String(param.credito_id);
  const antes = await leerEstadoCartera(tx, param);
  if (!antes) return null;   // crédito sin tabla de amortización: sin ciclo de cartera
  const pc = await parametrosCartera(tx, String(param.producto_id), new Map());
  const t = CarteraEstadoService.aplicarPago(antes, { fecha, monto }, pc);
  await guardarEstadoCartera(tx, creditoId, antes, t.estado, t.eventos, { fecha, origen: "PAGO" });

  // EVT_CR_REGRESO_E2_E1: Etapa 2 al corriente (o reestructurado con pago sostenido) vuelve a Etapa 1.
  let regreso: Movimiento[] = [];
  if (t.eventos.some(e => e.tipo === "REGRESO_ETAPA1")) {
    const [s] = await tx`
      SELECT saldo_capital::float8 AS capital, interes_devengado_no_cobrado::float8 AS interes,
             capital_exigible::float8 AS capital_exigible, interes_exigible::float8 AS interes_exigible,
             (comision_diferida_neta - comision_amortizada_acum)::float8 AS comision
      FROM "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM" WHERE credito_id = ${creditoId}::uuid`;
    regreso = movimientosCambioEtapa2(EVT.REGRESO_E2_E1, {
      capital: n(s.capital), interesDevengado: n(s.interes), ivaDevengado: bolsa.devengadoNoCobrado,
      comisionPendiente: n(s.comision), capitalExigible: n(s.capital_exigible), interesExigible: n(s.interes_exigible),
    });
    await registrarAuxiliar(tx, param, fecha, 2, regreso, referencia ?? "REGRESO_E1");
    await tx`
      UPDATE "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM"
      SET etapa = 1, fecha_cambio_etapa = ${fecha}::date, updated_at = now()
      WHERE credito_id = ${creditoId}::uuid`;
  }

  let rehabilitacion: Parameters<typeof movimientosRehabilitacion>[0] | null = null;
  if (t.eventos.some(e => e.tipo === "REHABILITACION")) {
    const [s] = await tx`
      SELECT saldo_capital::float8 AS capital, interes_devengado_no_cobrado::float8 AS interes,
             interes_cuentas_orden::float8 AS interes_orden,
             (comision_diferida_neta - comision_amortizada_acum)::float8 AS comision
      FROM "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM" WHERE credito_id = ${creditoId}::uuid`;
    rehabilitacion = {
      capital: n(s.capital), interesDevengado: n(s.interes), ivaDevengado: bolsa.devengadoNoCobrado,
      comisionPendiente: n(s.comision), interesOrden: n(s.interes_orden), ivaOrden: bolsa.cuentasOrden,
    };
    await registrarAuxiliar(tx, param, fecha, 1, movimientosRehabilitacion(rehabilitacion), referencia ?? "REHABILITACION");
    await tx`
      UPDATE "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM"
      SET etapa = 1, fecha_cambio_etapa = ${fecha}::date,
          interes_devengado_no_cobrado = interes_devengado_no_cobrado + interes_cuentas_orden,
          interes_cuentas_orden = 0, updated_at = now()
      WHERE credito_id = ${creditoId}::uuid`;
    if (bolsa.cuentasOrden !== 0) {
      await guardarBolsaInteres(tx, creditoId, {
        ...bolsa, devengadoNoCobrado: r2(bolsa.devengadoNoCobrado + bolsa.cuentasOrden), cuentasOrden: 0,
      });
      await tx`
        INSERT INTO "EFINANCIANET_DB"."J_BOLSA_IVA_MOV" ${tx([
          { credito_id: creditoId, concepto: "INTERES", fecha, tipo: "DEVENGO", monto: bolsa.cuentasOrden, referencia: "REHABILITACION" },
          { credito_id: creditoId, concepto: "INTERES", fecha, tipo: "CUENTAS_ORDEN", monto: -bolsa.cuentasOrden, referencia: "REHABILITACION" },
        ])}`;
    }
  }

  return {
    etapa_riesgo: t.estado.etapa_riesgo,
    sub_estatus_cartera: t.estado.sub_estatus_cartera,
    contador_pago_sostenido: t.estado.contador_pago_sostenido,
    pagos_sostenidos_requeridos: pc.num_pagos_sostenidos_requeridos,
    dias_mora_maximo: t.estado.dias_mora_maximo,
    eventos: t.eventos,
    remanente: t.remanente,
    rehabilitacion,
    regreso_etapa1: regreso.length > 0,
  };
}

/**
 * Pago ordinario dentro de `tx`: cobra capital, interés e IVA del interés a
 * `fecha` (o a la fecha valor del crédito, su último día devengado, si es null).
 * Lo cobrado sólo puede salir de lo devengado. No contabiliza: el llamador
 * corre contabilizarPendientes después del COMMIT.
 */
async function aplicarPagoOrdinario(
  tx: any, creditoId: string, fechaPedida: string | null,
  m: { capital: number; interes: number; iva: number }, referencia: string | null,
) {
  const capital = r2(m.capital), interes = r2(m.interes), iva = r2(m.iva);
  const [param] = await tx`
    SELECT * FROM "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM" WHERE credito_id = ${creditoId}::uuid FOR UPDATE`;
  if (!param) throw falla("El crédito no está originado en el módulo de devengo.", 404);
  if (param.estatus !== "ACTIVO") throw falla(`El crédito está ${param.estatus}.`, 409);
  const fecha = fechaPedida ?? (param.ultima_fecha_devengo ? iso(param.ultima_fecha_devengo) : iso(param.fecha_desembolso));
  const etapa = Number(param.etapa);
  const bolsaAntes = await leerBolsaInteres(tx, creditoId, true);

  // El capital no puede exceder el saldo insoluto: se usa /prepago para liquidar.
  if (capital > r2(n(param.saldo_capital) + 0.01)) {
    throw falla(`El capital cobrado (${capital}) excede el saldo insoluto (${n(param.saldo_capital)}).`, 409);
  }

  // Lo cobrado sólo puede salir de lo devengado; cobrar más dejaría el mayor
  // descuadrado contra el auxiliar. En Etapa 3 cuenta también lo de cuentas de orden.
  let interesBalance = interes, interesOrden = 0;
  // Etapas 1-2: lo exigible se cobra primero (sale de Cartera Vigente Exigible).
  const capitalExigible = etapa === 3 ? 0 : r2(Math.min(capital, n(param.capital_exigible)));
  const interesExigible = etapa === 3 ? 0 : r2(Math.min(interes, n(param.interes_exigible)));
  if (etapa === 3) {
    const rep = repartirCobroInteres(
      { balance: n(param.interes_devengado_no_cobrado), cuentasOrden: n(param.interes_cuentas_orden) }, interes);
    if (rep.excedente > 0) {
      throw falla(`El interés cobrado (${interes}) excede el devengado (balance ${n(param.interes_devengado_no_cobrado)} + cuentas de orden ${n(param.interes_cuentas_orden)}): ejecute el cierre diario hasta ${fecha} antes del cobro.`, 409);
    }
    interesBalance = rep.deBalance;
    interesOrden = rep.deCuentasOrden;
  } else if (interes > r2(n(param.interes_devengado_no_cobrado) + 0.01)) {
    throw falla(`El interés cobrado (${interes}) excede el devengado (${n(param.interes_devengado_no_cobrado)}): ejecute el cierre diario hasta el vencimiento antes del cobro.`, 409);
  }
  const ivaDisponible = etapa === 3 ? r2(bolsaAntes.devengadoNoCobrado + bolsaAntes.cuentasOrden) : bolsaAntes.devengadoNoCobrado;
  if (iva > ivaDisponible) {
    throw falla(`El IVA cobrado (${iva}) excede el IVA devengado (${ivaDisponible}): ejecute el cierre diario hasta ${fecha} antes del cobro.`, 409);
  }
  const cobro = aplicarCobroIva(bolsaAntes, iva);
  await guardarBolsaInteres(tx, creditoId, cobro.bolsa);
  if (iva > 0) {
    await tx`
      INSERT INTO "EFINANCIANET_DB"."J_BOLSA_IVA_MOV"
        (credito_id, concepto, fecha, tipo, monto, de_devengado, de_cuentas_orden, sin_devengo_previo, referencia)
      VALUES (${creditoId}::uuid, 'INTERES', ${fecha}::date, 'COBRO', ${iva},
              ${cobro.deDevengado}, ${cobro.deCuentasOrden}, ${cobro.sinDevengoPrevio}, ${referencia})`;
  }
  await tx`
    UPDATE "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM"
    SET saldo_capital = saldo_capital - ${capital},
        interes_devengado_no_cobrado = interes_devengado_no_cobrado - ${interesBalance},
        interes_cuentas_orden = interes_cuentas_orden - ${interesOrden},
        capital_exigible = capital_exigible - ${capitalExigible},
        interes_exigible = interes_exigible - ${interesExigible},
        updated_at = now()
    WHERE credito_id = ${creditoId}::uuid`;
  // Etapa 3: cuentas de Etapa 3 y reconocimiento de lo cobrado de cuentas de orden.
  const movs = etapa === 3
    ? movimientosPagoE3({ capital, interesBalance, interesOrden, ivaBalance: cobro.deDevengado, ivaOrden: cobro.deCuentasOrden })
    : movimientosPago({ capital, interes, ivaInteres: iva, capitalExigible, interesExigible });
  await registrarAuxiliar(tx, param, fecha, etapa, movs, referencia);

  const cartera = await aplicarPagoCartera(tx, param, fecha, r2(capital + interes + iva), cobro.bolsa, referencia);
  const liquidado = await liquidarSiTerminado(tx, creditoId, fecha, cobro.bolsa);
  const reserva = await ajustarReserva(tx, creditoId, fecha);
  return { fecha, cobro, cartera, interes_de_cuentas_orden: interesOrden, liquidado, reserva };
}

/**
 * Tras un pago ordinario: si ya no queda capital, cuotas sin pagar, interés
 * devengado (balance u orden) ni IVA por cobrar, el crédito queda LIQUIDADO.
 * Con cualquier residuo sigue ACTIVO, para que se vea en Operaciones.
 */
async function liquidarSiTerminado(tx: any, creditoId: string, fecha: string, bolsa: BolsaIva): Promise<boolean> {
  const [p] = await tx`
    SELECT p.*, (SELECT COUNT(*)::int FROM "EFINANCIANET_DB"."J_CREDITO_AMORTIZACIONES" a
                 WHERE a.credito_id = p.credito_id AND a.estatus_cuota <> 'PAGADA') AS cuotas_pendientes
    FROM "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM" p WHERE p.credito_id = ${creditoId}::uuid`;
  const residuo = Math.abs(n(p.saldo_capital)) + Math.abs(n(p.interes_devengado_no_cobrado)) + Math.abs(n(p.interes_cuentas_orden))
    + Math.abs(bolsa.devengadoNoCobrado) + Math.abs(bolsa.cuentasOrden);
  if (p.cuotas_pendientes > 0 || residuo > 0.01) return false;
  await tx`
    UPDATE "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM"
    SET estatus = 'LIQUIDADO', updated_at = now() WHERE credito_id = ${creditoId}::uuid`;
  await tx`
    INSERT INTO "EFINANCIANET_DB"."J_CREDITO_ESTADO_BITACORA"
      (credito_id, fecha_operativa, origen, evento, etapa_anterior, etapa_nueva,
       sub_estatus_anterior, sub_estatus_nuevo, contador_pago_sostenido, detalle)
    VALUES (${creditoId}::uuid, ${fecha}::date, 'PAGO', 'LIQUIDACION_TOTAL',
            ${"ETAPA_" + p.etapa}, ${"ETAPA_" + p.etapa}, ${p.sub_estatus_cartera ?? null},
            ${p.sub_estatus_cartera ?? null}, ${p.contador_pago_sostenido ?? null},
            ${JSON.stringify({ motivo: "ULTIMA_CUOTA_PAGADA" })})`;
  return true;
}

app.post(`${P}/pago-ordinario`, async (c) => {
  try {
    const b = await c.req.json();
    const creditoId = String(b.credito_id || "");
    const fecha = esIso(b.fecha) ? b.fecha : hoy();
    const capital = r2(n(b.capital)), interes = r2(n(b.interes)), iva = r2(n(b.iva_interes));
    if (!creditoId) return c.json({ error: "credito_id es requerido" }, 400);
    if (capital < 0 || interes < 0 || iva < 0 || capital + interes + iva <= 0) {
      return c.json({ error: "capital, interes e iva_interes deben ser ≥ 0 y sumar más de cero" }, 400);
    }

    const referencia = String(b.referencia || `DEV-${fecha.split("-").join("")}-${Date.now().toString(36).toUpperCase()}`);
    const res = await sql.begin(async (tx: any) => {
      const antes = await pendientesCuotas(tx, creditoId);
      const r = await aplicarPagoOrdinario(tx, creditoId, fecha, { capital, interes, iva }, referencia);
      // Cartera Banca de Desarrollo: avisos al día y el cobro por línea, movimiento y cuenta EJE.
      const despues = await pendientesCuotas(tx, creditoId);
      const porCuota = [...antes.entries()].sort((a, b) => a[0] - b[0]).flatMap(([numero, a]) => {
        const d = despues.get(numero);
        if (!d) return [];
        const montos = cobradoPorConcepto(a.pend, d.pend);
        return montos.CAPITAL + montos.INTERES + montos.IVA_INT > 0 ? [{ numero, fecha: a.fecha, montos }] : [];
      });
      const carteraBD = await enCartera(tx, async (sp: any) => {
        const sync = await sincronizarCartera(sp, creditoId);
        const pago = await registrarPagoEnCartera(sp, creditoId, { referencia, fecha: r.fecha, porCuota });
        if (sync && (sync as any).finiquitado) await sincronizarCartera(sp, creditoId);
        return { pago, avisos: sync ? { creados: sync.creados, estatus: sync.estatus } : null };
      });
      return { ...r, carteraBD };
    });

    const contable = await contabilizarPendientes({ creditoId });
    return c.json({
      ok: !contable.errores.length,
      credito_id: creditoId, fecha, referencia, total_cobrado: r2(capital + interes + iva),
      iva: res.cobro, interes_de_cuentas_orden: res.interes_de_cuentas_orden, cartera: res.cartera, reserva: res.reserva, contable,
      cartera_banca_desarrollo: res.carteraBD,
    });
  } catch (e: any) {
    return errorJson(c, e);
  }
});

// ─── Pagos de Cartera → devengo (J_DEVENGO_PAGO_CARTERA) ────────────────────

/**
 * Intenta cobrar en el devengo un pago de Cartera PENDIENTE, en la fecha valor
 * del crédito. Si el devengo lo rechaza (p. ej. cobra IVA o interés aún no
 * devengados) queda PENDIENTE con el motivo; se reintenta tras cada EOD.
 */
async function intentarPagoCartera(id: string) {
  try {
    const r = await sql.begin(async (tx: any) => {
      const [pc] = await tx`
        SELECT * FROM "EFINANCIANET_DB"."J_DEVENGO_PAGO_CARTERA" WHERE id = ${id}::uuid FOR UPDATE`;
      if (!pc || pc.estatus !== "PENDIENTE") return { pc, aplicado: null };
      const aplicado = await aplicarPagoOrdinario(tx, String(pc.credito_id), null,
        { capital: n(pc.capital), interes: n(pc.interes), iva: n(pc.iva_interes) }, String(pc.referencia));
      await tx`
        UPDATE "EFINANCIANET_DB"."J_DEVENGO_PAGO_CARTERA"
        SET estatus = 'APLICADO', motivo = NULL, fecha_valor = ${aplicado.fecha}::date, intentos = intentos + 1,
            aplicado_at = now(), updated_at = now()
        WHERE id = ${id}::uuid`;
      await enCartera(tx, (sp: any) => sincronizarCartera(sp, String(pc.credito_id)));
      return { pc, aplicado };
    });
    if (!r.pc) return { id, estatus: "NO_EXISTE" };
    if (!r.aplicado) return { id, credito_id: String(r.pc.credito_id), estatus: r.pc.estatus, motivo: r.pc.motivo };
    const contable = await contabilizarPendientes({ creditoId: String(r.pc.credito_id) });
    return {
      id, credito_id: String(r.pc.credito_id), estatus: "APLICADO", fecha_valor: r.aplicado.fecha,
      cartera: r.aplicado.cartera, contable,
    };
  } catch (e: any) {
    const motivo = String(e?.message ?? e).slice(0, 500);
    await sql`
      UPDATE "EFINANCIANET_DB"."J_DEVENGO_PAGO_CARTERA"
      SET motivo = ${motivo}, intentos = intentos + 1, updated_at = now()
      WHERE id = ${id}::uuid AND estatus = 'PENDIENTE'`;
    return { id, estatus: "PENDIENTE", motivo };
  }
}

/** Reintenta los pagos PENDIENTES (todos, o uno), del más antiguo al más nuevo. */
async function reintentarPagosCartera(id?: string) {
  const filas = id
    ? [{ id }]
    : await sql`
        SELECT id::text FROM "EFINANCIANET_DB"."J_DEVENGO_PAGO_CARTERA"
        WHERE estatus = 'PENDIENTE' ORDER BY created_at LIMIT 200`;
  const out: any[] = [];
  for (const f of filas) out.push(await intentarPagoCartera(String(f.id)));
  return {
    intentados: out.length,
    aplicados: out.filter(x => x.estatus === "APLICADO").length,
    pendientes: out.filter(x => x.estatus === "PENDIENTE").length,
    resultados: out,
  };
}

/**
 * POST /pago-cartera — un pago aplicado en Cartera.
 * Body: { credito_id, referencia, origen: APLICACION_PAGOS|COBRANZA|MANUAL,
 *         fecha_pago?, conceptos: [{ cve: CAPITAL|INTERES|IVA_INT|…, monto }] }
 * Créditos no originados en el devengo: { estatus: 'NO_ORIGINADO' } sin registrar nada.
 * Idempotente por (credito_id, referencia).
 */
app.post(`${P}/pago-cartera`, async (c) => {
  try {
    const b = await c.req.json();
    const creditoId = String(b.credito_id || "");
    const referencia = String(b.referencia || "").trim();
    const origen = String(b.origen || "MANUAL").toUpperCase();
    if (!/^[0-9a-f-]{36}$/i.test(creditoId)) return c.json({ error: "credito_id (uuid) es requerido" }, 400);
    if (!referencia) return c.json({ error: "referencia es requerida (llave para no cobrar dos veces)" }, 400);
    if (!["APLICACION_PAGOS", "COBRANZA", "MANUAL"].includes(origen)) {
      return c.json({ error: "origen debe ser APLICACION_PAGOS, COBRANZA o MANUAL" }, 400);
    }
    const [param] = await sql`
      SELECT 1 FROM "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM" WHERE credito_id = ${creditoId}::uuid`;
    if (!param) return c.json({ ok: true, estatus: "NO_ORIGINADO" });

    const comp = componentesDePago(Array.isArray(b.conceptos) ? b.conceptos : []);
    const vacio = comp.capital + comp.interes + comp.iva <= 0;
    const [nuevo] = await sql`
      INSERT INTO "EFINANCIANET_DB"."J_DEVENGO_PAGO_CARTERA"
        (credito_id, referencia, origen, fecha_pago, capital, interes, iva_interes, otros, estatus, motivo)
      VALUES (${creditoId}::uuid, ${referencia}, ${origen}, ${esIso(b.fecha_pago) ? b.fecha_pago : null}::date,
              ${comp.capital}, ${comp.interes}, ${comp.iva}, ${sql.json(comp.otros)},
              ${vacio ? "OMITIDO" : "PENDIENTE"}, ${vacio ? "El pago no trae capital, interés ni IVA del interés." : null})
      ON CONFLICT (credito_id, referencia) DO NOTHING
      RETURNING id::text, estatus`;
    let fila = nuevo ?? (await sql`
      SELECT id::text, estatus, motivo FROM "EFINANCIANET_DB"."J_DEVENGO_PAGO_CARTERA"
      WHERE credito_id = ${creditoId}::uuid AND referencia = ${referencia}`)[0];
    // Un OMITIDO no cobró nada: si se reenvía con montos, se reactiva y se intenta.
    if (!nuevo && fila.estatus === "OMITIDO" && !vacio) {
      [fila] = await sql`
        UPDATE "EFINANCIANET_DB"."J_DEVENGO_PAGO_CARTERA"
        SET capital = ${comp.capital}, interes = ${comp.interes}, iva_interes = ${comp.iva}, otros = ${sql.json(comp.otros)},
            estatus = 'PENDIENTE', motivo = NULL, updated_at = now()
        WHERE id = ${fila.id}::uuid AND estatus = 'OMITIDO'
        RETURNING id::text, estatus, motivo`;
    }
    if (fila.estatus !== "PENDIENTE") {
      return c.json({ ok: true, id: fila.id, estatus: fila.estatus, motivo: fila.motivo ?? null, ya_registrado: !nuevo, otros: comp.otros });
    }
    const r = await intentarPagoCartera(fila.id);
    return c.json({ ok: true, ...r, ya_registrado: !nuevo, componentes: comp });
  } catch (e: any) {
    return errorJson(c, e);
  }
});

/** GET /pago-cartera/pendientes — pagos de Cartera aún no cobrados en el devengo. */
app.get(`${P}/pago-cartera/pendientes`, async (c) => {
  try {
    const filas = await sql`
      SELECT p.id::text, p.credito_id::text, p.referencia, p.origen, p.fecha_pago::text AS fecha_pago,
             p.capital::float8 AS capital, p.interes::float8 AS interes, p.iva_interes::float8 AS iva_interes,
             p.motivo, p.intentos, p.created_at, c.no_cuenta, c.no_sol
      FROM "EFINANCIANET_DB"."J_DEVENGO_PAGO_CARTERA" p
      LEFT JOIN "EFINANCIANET_DB"."J_CUENTAS_CORP_CLIENTES" c ON c.id = p.credito_id
      WHERE p.estatus = 'PENDIENTE' ORDER BY p.created_at LIMIT 200`;
    return c.json({ pendientes: filas });
  } catch (e: any) {
    return errorJson(c, e);
  }
});

/** POST /pago-cartera/reintentar — { id? }: reintenta uno o todos los pendientes. */
app.post(`${P}/pago-cartera/reintentar`, async (c) => {
  try {
    const b = await c.req.json().catch(() => ({}));
    if (b.id && !/^[0-9a-f-]{36}$/i.test(String(b.id))) return c.json({ error: "id inválido" }, 400);
    return c.json({ ok: true, ...(await reintentarPagosCartera(b.id ? String(b.id) : undefined)) });
  } catch (e: any) {
    return errorJson(c, e);
  }
});

// ─── POST /prepago — EVT_CR_PREPAGO / EVT_CR_PREPAGO_E3 ─────────────────────

app.post(`${P}/prepago`, async (c) => {
  try {
    const b = await c.req.json();
    const creditoId = String(b.credito_id || "");
    const fecha = String(b.fecha || "");
    if (!creditoId || !esIso(fecha)) return c.json({ error: "credito_id y fecha (aaaa-mm-dd) son requeridos" }, 400);
    const referencia = String(b.referencia || `LIQ-${fecha.split("-").join("")}-${Date.now().toString(36).toUpperCase()}`);

    const res = await sql.begin(async (tx: any) => {
      const [param] = await tx`
        SELECT * FROM "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM" WHERE credito_id = ${creditoId}::uuid FOR UPDATE`;
      if (!param) throw falla("El crédito no está originado en el módulo de devengo.", 404);
      if (param.estatus !== "ACTIVO") throw falla(`El crédito ya está ${param.estatus}.`, 409);
      const ultima = param.ultima_fecha_devengo ? iso(param.ultima_fecha_devengo) : iso(param.fecha_desembolso);
      if (ultima < fecha) throw falla(`Ejecute el cierre diario hasta ${fecha} antes del prepago (último devengo: ${ultima}).`, 409);
      const etapa = Number(param.etapa);

      const plan = await leerPlan(tx, creditoId, param);
      // Incluye la comisión congelada durante Etapa 3.
      const aceleracion = aceleracionPorPrepago(plan, n(param.comision_amortizada_acum));
      const bolsa = await leerBolsaInteres(tx, creditoId, true);
      const capital = n(param.saldo_capital);
      const interes = n(param.interes_devengado_no_cobrado);
      // En Etapa 3 se liquida también lo devengado en cuentas de orden.
      const interesOrden = etapa === 3 ? n(param.interes_cuentas_orden) : 0;
      const iva = etapa === 3 ? r2(bolsa.devengadoNoCobrado + bolsa.cuentasOrden) : bolsa.devengadoNoCobrado;
      const cobro = aplicarCobroIva(bolsa, iva);
      await guardarBolsaInteres(tx, creditoId, cobro.bolsa);
      if (iva > 0) {
        await tx`
          INSERT INTO "EFINANCIANET_DB"."J_BOLSA_IVA_MOV"
            (credito_id, concepto, fecha, tipo, monto, de_devengado, de_cuentas_orden, referencia)
          VALUES (${creditoId}::uuid, 'INTERES', ${fecha}::date, 'COBRO', ${iva},
                  ${cobro.deDevengado}, ${cobro.deCuentasOrden}, 'PREPAGO')`;
      }

      await tx`
        INSERT INTO "EFINANCIANET_DB"."J_DEVENGO_DIARIO"
          (credito_id, fecha, tipo, etapa, destino, interes_efectivo, amortizacion_comision)
        VALUES (${creditoId}::uuid, ${fecha}::date, 'ACELERACION_PREPAGO', ${param.etapa}, 'BALANCE', ${aceleracion}, ${aceleracion})`;
      await tx`
        UPDATE "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM"
        SET comision_amortizada_acum = comision_diferida_neta, saldo_capital = 0,
            interes_devengado_no_cobrado = 0, interes_cuentas_orden = 0,
            capital_exigible = 0, interes_exigible = 0,
            estatus = 'PREPAGADO', updated_at = now()
        WHERE credito_id = ${creditoId}::uuid`;
      const movs = etapa === 3
        ? movimientosPrepagoE3({
          capital, interesBalance: interes, interesOrden, aceleracion,
          ivaBalance: cobro.deDevengado, ivaOrden: cobro.deCuentasOrden,
        })
        : movimientosPrepago({
          capital, interes, ivaInteres: iva, aceleracion,
          capitalExigible: n(param.capital_exigible), interesExigible: n(param.interes_exigible),
        });
      await registrarAuxiliar(tx, param, fecha, etapa, movs, referencia);

      // Bitácora de cartera: la liquidación cierra el ciclo del crédito.
      await tx`
        INSERT INTO "EFINANCIANET_DB"."J_CREDITO_ESTADO_BITACORA"
          (credito_id, fecha_operativa, origen, evento, etapa_anterior, etapa_nueva,
           sub_estatus_anterior, sub_estatus_nuevo, contador_pago_sostenido, detalle)
        VALUES (${creditoId}::uuid, ${fecha}::date, 'PAGO', 'LIQUIDACION_TOTAL',
                ${"ETAPA_" + etapa}, ${"ETAPA_" + etapa}, ${param.sub_estatus_cartera ?? null},
                ${param.sub_estatus_cartera ?? null}, ${param.contador_pago_sostenido ?? null},
                ${JSON.stringify({ capital, interes, interes_cuentas_orden: interesOrden, iva, aceleracion })})`;
      const reserva = await ajustarReserva(tx, creditoId, fecha);
      // Cartera: lo cobrado a los avisos vencidos, el resto a un aviso de liquidación;
      // los avisos por vencer se cancelan y el crédito queda Finiquitado.
      const carteraBD = await enCartera(tx, async (sp: any) => {
        const pago = await registrarPagoEnCartera(sp, creditoId, {
          referencia, fecha, prepago: { CAPITAL: capital, INTERES: r2(interes + interesOrden), IVA_INT: iva },
        });
        const sync = await sincronizarCartera(sp, creditoId);
        return { pago, avisos: sync ? { estatus: sync.estatus, borrados: sync.borrados, finiquitado: sync.finiquitado } : null };
      });
      return { etapa, capital, interes, interes_cuentas_orden: interesOrden, iva, aceleracion, reserva, carteraBD };
    });

    const contable = await contabilizarPendientes({ creditoId });
    const { carteraBD, ...resto } = res;
    return c.json({
      ok: !contable.errores.length, credito_id: creditoId, fecha, referencia,
      total_a_cobrar: r2(res.capital + res.interes + res.interes_cuentas_orden + res.iva),
      ...resto, contable, cartera_banca_desarrollo: carteraBD,
    });
  } catch (e: any) {
    return errorJson(c, e);
  }
});

// ─── POST /reestructurar — acción de prueba (CNBV B-6) ─────────────────────

/**
 * Sustituye las cuotas no liquidadas por un nuevo calendario.
 *   body: { credito_id, fecha, calendario: [{ fecha_vencimiento, capital, interes? }], tasa_nominal_anual? }
 * - El capital del calendario debe sumar el saldo insoluto.
 * - El plan de interés efectivo se rehace desde `fecha` con el saldo y la
 *   comisión diferida pendiente (la comisión ya amortizada no cambia).
 * - El interés e IVA devengados y no cobrados (balance y cuentas de orden) se
 *   cobran con la primera cuota nueva.
 * - Lo exigible regresa a por vencer (EVT_CR_EXIGIBLE en negativo): sus cuotas
 *   quedaron sustituidas.
 * - CarteraEstadoService.reestructurar: misma etapa; en Etapa 2/3 entra en
 *   observación con contador 0.
 */
app.post(`${P}/reestructurar`, async (c) => {
  try {
    const b = await c.req.json();
    const creditoId = String(b.credito_id || "");
    const fecha = String(b.fecha || "");
    const filas: any[] = Array.isArray(b.calendario) ? b.calendario : [];
    if (!creditoId || !esIso(fecha)) return c.json({ error: "credito_id y fecha (aaaa-mm-dd) son requeridos" }, 400);
    if (!filas.length) return c.json({ error: "calendario: [{ fecha_vencimiento, capital, interes? }] es requerido" }, 400);
    if (filas.some(f => !esIso(f?.fecha_vencimiento ?? f?.fechaPago))) {
      return c.json({ error: "Cada cuota del calendario requiere fecha_vencimiento (aaaa-mm-dd)" }, 400);
    }

    const res = await sql.begin(async (tx: any) => {
      const [param] = await tx`
        SELECT * FROM "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM" WHERE credito_id = ${creditoId}::uuid FOR UPDATE`;
      if (!param) throw falla("El crédito no está originado en el módulo de devengo.", 404);
      if (param.estatus !== "ACTIVO") throw falla(`El crédito está ${param.estatus}.`, 409);
      const ultima = param.ultima_fecha_devengo ? iso(param.ultima_fecha_devengo) : iso(param.fecha_desembolso);
      if (ultima !== fecha) {
        throw falla(`La reestructura debe ser a la fecha del último devengo (${ultima}): ejecute o revierta cierres hasta ${fecha}.`, 409);
      }
      const antes = await leerEstadoCartera(tx, param);
      if (!antes) throw falla("El crédito no tiene tabla de amortización (originado antes del ciclo de cartera).", 422);

      const saldo = n(param.saldo_capital);
      const sumaCapital = r2(filas.reduce((t, f) => t + n(f.capital), 0));
      if (Math.abs(sumaCapital - saldo) > 0.005) {
        throw falla(`El capital del calendario (${sumaCapital}) debe sumar el saldo insoluto (${saldo}).`, 422);
      }

      // Plan de interés efectivo desde la fecha de la reestructura. Numeración a
      // continuación de la anterior: J_DEVENGO_DIARIO conserva los periodos viejos.
      const [mx] = await tx`
        SELECT GREATEST(
          (SELECT COALESCE(MAX(numero), 0) FROM "EFINANCIANET_DB"."J_CREDITO_AMORTIZACIONES" WHERE credito_id = ${creditoId}::uuid),
          (SELECT COALESCE(MAX(numero_periodo), 0) FROM "EFINANCIANET_DB"."J_CREDITO_PLAN_EFECTIVO" WHERE credito_id = ${creditoId}::uuid)
        )::int AS base`;
      const base = Number(mx.base);
      const comisionPendiente = r2(n(param.comision_diferida_neta) - n(param.comision_amortizada_acum));
      const tasa = b.tasa_nominal_anual != null ? n(b.tasa_nominal_anual) : n(param.tasa_nominal_anual);
      const plan = construirPlanEfectivo({
        fechaDesembolso: fecha,
        principal: saldo,
        comisionApertura: Math.max(comisionPendiente, 0),
        costosDirectos: Math.max(-comisionPendiente, 0),
        tasaNominalAnual: tasa,
        convencion: param.convencion_dias,
        calendario: filas.map((f, i) => ({
          numero: base + i + 1, fechaPago: String(f.fecha_vencimiento ?? f.fechaPago),
          capital: n(f.capital), interes: f.interes == null ? null : n(f.interes),
        })),
      });

      // Lo devengado y no cobrado se cobra con la primera cuota nueva.
      const bolsa = await leerBolsaInteres(tx, creditoId, true);
      const interesArrastre = r2(n(param.interes_devengado_no_cobrado) + n(param.interes_cuentas_orden));
      const ivaArrastre = param.regimen_iva === "EXENTO" ? 0 : r2(bolsa.devengadoNoCobrado + bolsa.cuentasOrden);
      const ivaEstimado = (interes: number) => (param.regimen_iva === "INTERES_NOMINAL" ? r2(interes * n(param.tasa_iva)) : 0);
      const nuevas = plan.periodos.map((p, i) => ({
        fecha_vencimiento: p.fechaFin,
        capital: r2(p.capital),
        interes: r2(p.interesNominal + (i === 0 ? interesArrastre : 0)),
        iva: r2(ivaEstimado(p.interesNominal) + (i === 0 ? ivaArrastre : 0)),
      }));
      const t = CarteraEstadoService.reestructurar(antes, nuevas, fecha);

      const etapa = Number(param.etapa);
      const capitalExigible = n(param.capital_exigible), interesExigible = n(param.interes_exigible);
      if (etapa < 3 && (capitalExigible || interesExigible)) {
        await registrarAuxiliar(tx, param, fecha, etapa,
          movimientosExigible({ capital: -capitalExigible, interes: -interesExigible }), "REESTRUCTURA");
      }

      await tx`
        DELETE FROM "EFINANCIANET_DB"."J_CREDITO_AMORTIZACIONES"
        WHERE credito_id = ${creditoId}::uuid AND estatus_cuota <> 'PAGADA'`;
      const insertadas = t.estado.cuotas.filter(q => q.numero > base);
      await tx`
        INSERT INTO "EFINANCIANET_DB"."J_CREDITO_AMORTIZACIONES" ${tx(insertadas.map((q, i) => ({
          credito_id: creditoId, numero: q.numero, fecha_vencimiento: q.fecha_vencimiento,
          capital: q.capital, interes: q.interes, iva: q.iva, iva_arrastre: i === 0 ? ivaArrastre : 0,
        })))}`;
      await tx`DELETE FROM "EFINANCIANET_DB"."J_CREDITO_PLAN_EFECTIVO" WHERE credito_id = ${creditoId}::uuid`;
      await tx`
        INSERT INTO "EFINANCIANET_DB"."J_CREDITO_PLAN_EFECTIVO" ${tx(plan.periodos.map(p => ({
          credito_id: creditoId, numero_periodo: p.numero, fecha_inicio: p.fechaInicio, fecha_fin: p.fechaFin,
          dias: p.dias, saldo_insoluto_inicio: p.saldoInsolutoInicio, costo_amortizado_inicio: p.costoAmortizadoInicio,
          tie_periodo: p.tiePeriodo, interes_efectivo: p.interesEfectivo, interes_nominal: p.interesNominal,
          amortizacion_comision: p.amortizacionComision, capital: p.capital, flujo: p.flujo,
          costo_amortizado_fin: p.costoAmortizadoFin,
        })))}`;
      await tx`
        UPDATE "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM"
        SET tie_anual = ${plan.tieAnual}, tasa_nominal_anual = ${tasa}, fecha_reestructura = ${fecha}::date,
            capital_exigible = 0, interes_exigible = 0, dias_mora = 0, updated_at = now()
        WHERE credito_id = ${creditoId}::uuid`;
      await guardarEstadoCartera(tx, creditoId, antes, t.estado, t.eventos, { fecha, origen: "REESTRUCTURA" });
      const reserva = await ajustarReserva(tx, creditoId, fecha);

      return {
        reserva,
        etapa_riesgo: t.estado.etapa_riesgo,
        sub_estatus_cartera: t.estado.sub_estatus_cartera,
        contador_pago_sostenido: t.estado.contador_pago_sostenido,
        es_reestructurado: true,
        cuotas_nuevas: insertadas.length,
        tie_anual: plan.tieAnual,
        interes_arrastre: interesArrastre,
        iva_arrastre: ivaArrastre,
        exigible_reclasificado: r2(capitalExigible + interesExigible),
        eventos: t.eventos,
        // Cartera: avisos de las cuotas sustituidas cancelados y tabla de amortización nueva.
        cartera_banca_desarrollo: await enCartera(tx, async (sp: any) => {
          const r = await sincronizarCartera(sp, creditoId);
          return r ? { creados: r.creados, estatus: r.estatus, borrados: r.borrados, tabla_reescrita: r.tabla_reescrita } : null;
        }),
      };
    });

    const contable = await contabilizarPendientes({ creditoId });
    return c.json({ ok: !contable.errores.length, credito_id: creditoId, fecha, ...res, contable });
  } catch (e: any) {
    return errorJson(c, e);
  }
});

// ─── POST /polizas/contabilizar ─────────────────────────────────────────────

// ─── POST /seed/demo-gobierno — seedDemoGobierno ───────────────────────────

/** Tablas del módulo de devengo, de hijas a padres (para reiniciar el ambiente de pruebas). */
const TABLAS_MODULO = [
  "J_EOD_SNAPSHOT", "J_DEVENGO_DIARIO", "J_BOLSA_IVA_MOV", "J_CREDITO_ESTADO_BITACORA", "J_DEVENGO_PAGO_CARTERA",
  "J_AUXILIAR_CONTABLE", "J_EOD_CIERRE", "J_BOLSA_IVA", "J_CREDITO_PLAN_EFECTIVO", "J_CREDITO_DEVENGO_PARAM",
];

/**
 * Da de alta en Configuración → Catálogos Contables lo que le falte al motor del crédito:
 * cuentas GL (Catálogo Contable), eventos EVT_CR_* (Eventos Contables) y componentes CR_*
 * (Componentes), comparando por código sin distinguir mayúsculas. No modifica lo que existe.
 */
async function asegurarCatalogosContables() {
  return await sql.begin(async (tx: any) => {
    const cu = await tx`
      INSERT INTO "EFINANCIANET_DB"."J_CATALOGO_CATALOGOS_CONTABLES" (cuenta_gl, nombre)
      SELECT v.cuenta_gl, v.nombre FROM jsonb_to_recordset(${tx.json(CUENTAS)}) AS v(cuenta_gl text, nombre text)
      WHERE NOT EXISTS (SELECT 1 FROM "EFINANCIANET_DB"."J_CATALOGO_CATALOGOS_CONTABLES" c WHERE upper(c.cuenta_gl) = upper(v.cuenta_gl))
      RETURNING cuenta_gl`;
    const ev = await tx`
      INSERT INTO "EFINANCIANET_DB"."J_CATALOGO_EVENTOS_CONTABLES" (codigo, evento, prompt_ia)
      SELECT v.codigo, v.evento, CASE v.disparador WHEN 'EN_LINEA' THEN 'EN LÍNEA' ELSE 'BATCH cierre diario' END
      FROM jsonb_to_recordset(${tx.json(EVENTOS)}) AS v(codigo text, evento text, disparador text)
      WHERE NOT EXISTS (SELECT 1 FROM "EFINANCIANET_DB"."J_CATALOGO_EVENTOS_CONTABLES" e WHERE upper(e.codigo) = upper(v.codigo))
      RETURNING codigo`;
    const co = await tx`
      INSERT INTO "EFINANCIANET_DB"."J_CATALOGO_COMPONENTES" (codigo, nombre)
      SELECT v.codigo, v.nombre FROM jsonb_to_recordset(${tx.json(COMPONENTES)}) AS v(codigo text, nombre text)
      WHERE NOT EXISTS (SELECT 1 FROM "EFINANCIANET_DB"."J_CATALOGO_COMPONENTES" c WHERE upper(c.codigo) = upper(v.codigo))
      RETURNING codigo`;
    return {
      cuentas: { requeridas: CUENTAS.length, creadas: cu.map((r: any) => r.cuenta_gl) },
      eventos: { requeridos: EVENTOS.length, creados: ev.map((r: any) => r.codigo) },
      componentes: { requeridos: COMPONENTES.length, creados: co.map((r: any) => r.codigo) },
    };
  });
}

/**
 * Precarga un escenario de pruebas o demo (_shared/demoGobierno.ts), por omisión `demo`:
 *   1. Catálogos contables (alta de lo que falte) y productos del escenario en el Taller:
 *      Default, Periodos, Matriz tasa fija, Amortizaciones, Motor Contable y Cartera normativa.
 *   2. Cliente y cuentas de los créditos.
 *   3. Originación (EVT_CR_ORIG) y puesta al día de cada crédito hasta la víspera de la
 *      fecha del escenario: cierres por crédito en las fechas clave y, después del
 *      cierre de su día, los pagos definidos (al 100 % de las cuotas indicadas).
 *   4. Pólizas y fecha operativa = fecha del escenario.
 * Si el módulo ya tiene créditos o cierres exige `reiniciar: true`, que BORRA todos los
 * datos del módulo de devengo (créditos, cierres, auxiliar y sus pólizas): sólo para
 * ambientes de prueba y demo.
 */
/** Cuenta EJE del cliente de prueba (Personas → Cuentas de Ahorro). */
const ID_CUENTA_EJE_SEED = "b6000000-0000-4000-8000-000000000020";
const NOMBRE_CLIENTE_SEED = "Gobierno del Estado — Demo CNBV B-6";
const SEED_IVA_COMISION = 0.16;

/**
 * Cartera Banca de Desarrollo y Personas de los créditos del escenario, a la fecha del
 * sistema: Default (encabezado y términos), Amortizaciones (simulación), Avisos de
 * vencimiento con su desglose, Aplicación de pagos (J_PAGOS), Movimientos del crédito
 * y la cuenta EJE del cliente con su historial y saldo suficiente para las pruebas.
 * Se reescribe en cada precarga (borra antes los avisos y pagos de esos créditos).
 */
async function sembrarCartera(esc: EscenarioSeed, fecha: string) {
  return await sql.begin(async (tx: any) => {
    const creditos: CreditoCartera[] = [];
    for (const cr of esc.creditos) {
      const cuotas = await tx`
        SELECT numero, fecha_vencimiento::text, capital::float8 AS capital, interes::float8 AS interes, iva::float8 AS iva,
               monto_pagado::float8 AS monto_pagado, estatus_cuota, fecha_liquidacion::text
        FROM "EFINANCIANET_DB"."J_CREDITO_AMORTIZACIONES" WHERE credito_id = ${cr.id}::uuid ORDER BY numero`;
      creditos.push({
        clave: cr.clave, principal: cr.principal, comision: cr.comisionApertura,
        ivaComision: r2(cr.comisionApertura * SEED_IVA_COMISION), fechaDesembolso: cr.fechaDesembolso, cuotas,
      });
    }

    // Cliente: institución de gobierno (columna "Institución Gobierno" de Cartera).
    await tx`
      UPDATE "EFINANCIANET_DB"."J_CLIENTES"
      SET data = CASE WHEN jsonb_typeof(data) = 'object' THEN data ELSE '{}'::jsonb END || ${tx.json({
        nombre: NOMBRE_CLIENTE_SEED, institucionGobierno: NOMBRE_CLIENTE_SEED, cuentaEjeId: ID_CUENTA_EJE_SEED,
        // Datos genéricos del acreditado para el estado de cuenta (RFC genérico del SAT).
        rfc: "XAXX010101000", numeroCliente: "CLI-DEMO-B6-001", domicilio: "Domicilio de prueba — Ciudad de México",
      })}
      WHERE id = ${ID_CLIENTE_SEED}::uuid`;

    // Cuenta EJE: depósito inicial que deja saldo para pagar lo exigible y un margen de 1 MDP.
    const neto = creditos.reduce((s, c) => s + c.principal - c.comision - c.ivaComision, 0);
    const pagado = creditos.reduce((s, c) => s + planCartera(c, fecha).avisos.filter(a => a.pago).reduce((t, a) => t + a.total, 0), 0);
    const exigible = exigibleAvisos(creditos, fecha);
    const deposito = Math.ceil((Math.max(0, exigible + pagado - neto) + 1_000_000) / 100_000) * 100_000;
    const eje = movimientosEje(creditos, fecha, deposito);
    const [prodEje] = await tx`
      SELECT id::text FROM "EFINANCIANET_DB"."J_PRODUCTOS"
      WHERE data->>'claveProducto' = 'PC-004' OR data->>'nombreProducto' ILIKE '%cuenta eje%' ORDER BY (data->>'claveProducto' = 'PC-004') DESC LIMIT 1`;
    const apertura = eje.movimientos[0]?.fechaOperacion ?? fecha;
    const dataEje = {
      demo: esc.id, noSol: "CEJE-DEMO-GOB-001", nombreProducto: "Cuenta EJE — Demo CNBV B-6", nombreCompleto: NOMBRE_CLIENTE_SEED,
      tipoCuenta: "Cuenta EJE", moneda: "MXN", movimientos: eje.movimientos,
    };
    await tx`
      INSERT INTO "EFINANCIANET_DB"."J_CUENTAS_CORP_CLIENTES"
        (id, type, fases, no_sol, no_cuenta, fecha_sol, fecha_autori, fecha_inicio, descripcion, linea_produc, tipo_produc,
         producto_id, cliente_id, cta_eje_chec, monto_sol, monto_aut, monto_disp, saldo_actual,
         estatus_sol, estatus_cuen, estatus_cart, estatus_disp, no_referenc1, data)
      VALUES (${ID_CUENTA_EJE_SEED}::uuid, 'CuentaAhorro', 'Activa', 'CEJE-DEMO-GOB-001', '0147000000000020',
         ${apertura}::date, ${apertura}::date, ${apertura}::date, ${"Cuenta EJE del cliente " + NOMBRE_CLIENTE_SEED + " (precarga de escenario)"},
         'CAPTACION', 'Ahorro', ${prodEje?.id ?? null}::uuid, ${ID_CLIENTE_SEED}::uuid, true,
         0::numeric::money, 0::numeric::money, 0::numeric::money, ${eje.saldo}::numeric::money,
         'Autorizada', 'Activa', 'Activa', 'No Aplica', 'REF-DEMOGOB01', ${tx.json(dataEje)})
      ON CONFLICT (id) DO UPDATE SET fecha_sol = EXCLUDED.fecha_sol, fecha_autori = EXCLUDED.fecha_autori,
        fecha_inicio = EXCLUDED.fecha_inicio, producto_id = EXCLUDED.producto_id, cta_eje_chec = true,
        saldo_actual = EXCLUDED.saldo_actual, estatus_sol = 'Autorizada', estatus_cuen = 'Activa', estatus_cart = 'Activa',
        data = EXCLUDED.data`;

    // Créditos: Default, Amortizaciones, Movimientos y Avisos/Pagos.
    const resumen: any[] = [];
    for (let i = 0; i < esc.creditos.length; i++) {
      const cr = esc.creditos[i];
      const prod = productoSeed(cr.producto);
      const plan = planCartera(creditos[i], fecha);
      const tasa = (cr.tasaNominalAnual * 100).toFixed(2);
      const plazo = plazoMeses(cr);
      const frecuencia = cr.calendario.length > 1 ? "Mensual" : "Pago único al vencimiento";
      const solicitud = {
        header: {
          no_sol: "DEMO-GOB-" + cr.clave, nombre_persona: NOMBRE_CLIENTE_SEED, nombre_producto: prod.nombre, producto_id: prod.id,
          linea_producto: "Crédito", tipo_producto: prod.sublinea, tasa_autorizada: tasa, plazo_autorizado: String(plazo),
          monto_autorizado: cr.principal, responsable: "Precarga de escenario", estatus: "Autorizada",
          fecha_solicitud: cr.fechaDesembolso,
        },
        terminos_condiciones: { _raw: { tasa, plazo: String(plazo), frecuencia, moneda: "MXN", monto: cr.principal,
          comisionApertura: cr.comisionApertura } },
        simulacion: { resultado_simulacion: plan.simulacion },
      };
      await tx`
        UPDATE "EFINANCIANET_DB"."J_CUENTAS_CORP_CLIENTES"
        SET data = CASE WHEN jsonb_typeof(data) = 'object' THEN data ELSE '{}'::jsonb END || ${tx.json({
              demo: esc.id, clave: cr.clave, producto: cr.producto, tasa: cr.tasaNominalAnual * 100, noSol: "DEMO-GOB-" + cr.clave,
              nombreProducto: prod.nombre, nombreCompleto: NOMBRE_CLIENTE_SEED, cuentaEjeId: ID_CUENTA_EJE_SEED,
              solicitud, movimientos: plan.movimientos,
            })},
            saldo_actual = ${plan.saldoCapital}::numeric::money, fecha_fin_cu = ${plan.fechaFin}::date,
            monto_aut = ${cr.principal}::numeric::money
        WHERE id = ${cr.id}::uuid`;

      const facturas = tx`SELECT id FROM "EFINANCIANET_DB"."J_FACTURAS" WHERE solicitud_id = ${cr.id}::uuid`;
      await tx`DELETE FROM "EFINANCIANET_DB"."J_PAGOS" WHERE factura_id IN (${facturas})`;
      await tx`DELETE FROM "EFINANCIANET_DB"."J_FACTURAS_DETALLE" WHERE factura_id IN (${facturas})`;
      await tx`DELETE FROM "EFINANCIANET_DB"."J_FACTURAS" WHERE solicitud_id = ${cr.id}::uuid`;
      for (const a of plan.avisos) {
        const [f] = await tx`
          INSERT INTO "EFINANCIANET_DB"."J_FACTURAS"
            (solicitud_id, numero_documento, fecha_emision, tipo, sub_tipo, cliente, forma_pago, fecha_compromiso, moneda,
             referencia, gobierno, monto_transaccion, estatus)
          VALUES (${cr.id}::uuid, ${a.documento}, ${a.fechaEmision}::timestamp, 'Por Cobrar', 'Amortizacion', ${NOMBRE_CLIENTE_SEED},
             'Pago Referenciado', ${a.fechaCompromiso}::date, 'MXN', ${"DEMO-GOB-" + cr.clave}, ${NOMBRE_CLIENTE_SEED},
             ${a.total}::numeric, ${a.estatus})
          RETURNING id`;
        for (const l of a.lineas) {
          const [d] = await tx`
            INSERT INTO "EFINANCIANET_DB"."J_FACTURAS_DETALLE"
              (factura_id, cve_subproducto, descripcion_subproducto, cantidad, monto, porcentaje_impuesto, moneda, subtotal, estatus, orden_prelacion)
            VALUES (${f.id}, ${l.cve}, ${l.desc}, 1, ${l.monto}::numeric, 0, 'MXN', ${l.monto}::numeric,
              ${a.pago ? "Pagado" : "Pendiente"}, ${l.orden})
            RETURNING id`;
          if (a.pago) {
            await tx`
              INSERT INTO "EFINANCIANET_DB"."J_PAGOS"
                (factura_id, factura_detalle_id, numero_referencia, fecha_pago, monto_pagado, forma_pago, estatus)
              VALUES (${f.id}, ${d.id}, ${a.pago.referencia}, ${a.pago.fecha + "T12:00:00-06:00"}::timestamptz, ${l.monto}::numeric,
                'Pago Referenciado', 'Aplicado')`;
          }
        }
      }
      resumen.push({
        clave: cr.clave, ...plan.resumen, saldo_capital: plan.saldoCapital, movimientos: plan.movimientos.length,
        cortes_estado_cuenta: cortesEstadoCuenta(cr.fechaDesembolso, fecha),
        // Lo que necesita la pantalla para generar los estados de cuenta (PDF en el navegador).
        credito: {
          id: cr.id, noSol: "DEMO-GOB-" + cr.clave, noCuenta: cr.clave, cliente: NOMBRE_CLIENTE_SEED, clienteId: ID_CLIENTE_SEED,
          productoId: prod.id, productoNombre: prod.nombre, tasa, plazo: String(plazo), frecuencia, moneda: "MXN",
          fechaSol: cr.fechaDesembolso,
        },
      });
    }
    return {
      cuenta_eje: { id: ID_CUENTA_EJE_SEED, no_cuenta: "0147000000000020", deposito_inicial: deposito, saldo: eje.saldo,
        movimientos: eje.movimientos.length, exigible },
      creditos: resumen,
    };
  });
}

// ─── Cartera Banca de Desarrollo ← devengo (sincronización) ─────────────────

/** data de J_CUENTAS_CORP_CLIENTES como objeto (a veces llega como texto o como objeto de índices). */
function datosCuenta(v: any): Record<string, any> {
  if (v && typeof v === "object" && !Array.isArray(v) && "0" in v) {
    try { return JSON.parse(Object.values(v).join("")); } catch { return {}; }
  }
  if (typeof v === "string") { try { return JSON.parse(v) ?? {}; } catch { return {}; } }
  return v && typeof v === "object" ? v : {};
}
const dinero = (v: any) => parseFloat(String(v ?? "0").replace(/[^0-9.-]/g, "")) || 0;

/** Simulación (pestaña Amortizaciones): la primera ruta que exista, la misma que lee Cartera. */
const RUTAS_SIMULACION = [["simulacion"], ["default", "simulacion"], ["solicitud", "simulacion"]];

async function leerCuentaCredito(db: any, creditoId: string) {
  const [row] = await db`
    SELECT id::text, no_cuenta, no_sol, cliente_id::text AS cliente_id, producto_id::text AS producto_id,
           fecha_sol::text AS fecha_sol, saldo_actual, estatus_sol, data
    FROM "EFINANCIANET_DB"."J_CUENTAS_CORP_CLIENTES" WHERE id = ${creditoId}::uuid`;
  return row ? { ...row, data: datosCuenta(row.data) } : null;
}

async function leerAvisosCartera(db: any, creditoId: string): Promise<(FacturaExistente & { orden: Map<number, number> })[]> {
  const fs = await db`
    SELECT id::int AS id, numero_documento, fecha_compromiso::date::text AS fecha_compromiso, estatus, sub_tipo
    FROM "EFINANCIANET_DB"."J_FACTURAS" WHERE solicitud_id = ${creditoId}::uuid ORDER BY id`;
  if (!fs.length) return [];
  const ls = await db`
    SELECT d.id::int AS id, d.factura_id::int AS factura_id, d.cve_subproducto AS cve, COALESCE(d.orden_prelacion, 99) AS orden,
           TRIM(REPLACE(REPLACE(d.monto::text, '$', ''), ',', ''))::float8 AS monto,
           COALESCE((SELECT SUM(TRIM(REPLACE(REPLACE(p.monto_pagado::text, '$', ''), ',', ''))::numeric)
                     FROM "EFINANCIANET_DB"."J_PAGOS" p
                     WHERE p.factura_detalle_id = d.id AND COALESCE(p.estatus, '') <> 'Cancelado'), 0)::float8 AS pagado
    FROM "EFINANCIANET_DB"."J_FACTURAS_DETALLE" d
    WHERE d.factura_id IN ${db(fs.map((f: any) => f.id))} ORDER BY d.factura_id, COALESCE(d.orden_prelacion, 99), d.id`;
  return fs.map((f: any) => {
    const lineas = ls.filter((l: any) => l.factura_id === f.id);
    return {
      id: f.id, documento: String(f.numero_documento ?? ""), fecha_compromiso: f.fecha_compromiso, estatus: String(f.estatus ?? ""),
      sub_tipo: String(f.sub_tipo ?? ""),
      lineas: lineas.map((l: any) => ({ id: l.id, cve: String(l.cve ?? ""), monto: n(l.monto), pagado: n(l.pagado) })),
      orden: new Map(lineas.map((l: any) => [Number(l.id), Number(l.orden)])),
    };
  });
}

async function insertarAviso(tx: any, creditoId: string, cuenta: any, a: {
  documento: string; fechaEmision: string; fechaCompromiso: string; estatus: string; total: number; subTipo: string;
  lineas: { cve: string; desc: string; monto: number; orden: number }[];
}) {
  const h = cuenta.data?.solicitud?.header ?? {};
  const cliente = cuenta.data?.nombreCompleto || h.nombre_persona || null;
  const [f] = await tx`
    INSERT INTO "EFINANCIANET_DB"."J_FACTURAS"
      (solicitud_id, numero_documento, fecha_emision, tipo, sub_tipo, cliente, forma_pago, fecha_compromiso, moneda,
       referencia, gobierno, monto_transaccion, estatus)
    VALUES (${creditoId}::uuid, ${a.documento}, ${a.fechaEmision}::timestamp, 'Por Cobrar', ${a.subTipo}, ${cliente},
       'Pago Referenciado', ${a.fechaCompromiso}::date, 'MXN', ${cuenta.no_sol ?? null}, ${cuenta.data?.institucionGobierno ?? cliente},
       ${a.total}::numeric::money, ${a.estatus})
    RETURNING id::int AS id`;
  const ids: { id: number; cve: string; monto: number }[] = [];
  for (const l of a.lineas) {
    const [d] = await tx`
      INSERT INTO "EFINANCIANET_DB"."J_FACTURAS_DETALLE"
        (factura_id, cve_subproducto, descripcion_subproducto, cantidad, monto, porcentaje_impuesto, moneda, subtotal, estatus, orden_prelacion)
      VALUES (${f.id}, ${l.cve}, ${l.desc}, 1, ${l.monto}::numeric, 0, 'MXN', ${l.monto}::numeric, 'Pendiente', ${l.orden})
      RETURNING id::int AS id`;
    ids.push({ id: d.id, cve: l.cve, monto: l.monto });
  }
  return { id: f.id as number, lineas: ids };
}

/** Agrega un movimiento a data.movimientos de una cuenta y fija su saldo (null = no cambia). */
async function escribirMovimientoCuenta(tx: any, cuentaId: string, mov: Record<string, any>, saldoNuevo: number | null) {
  const [row] = await tx`
    SELECT saldo_actual, data FROM "EFINANCIANET_DB"."J_CUENTAS_CORP_CLIENTES" WHERE id = ${cuentaId}::uuid FOR UPDATE`;
  if (!row) return null;
  const data = datosCuenta(row.data);
  const saldoInicial = dinero(row.saldo_actual);
  const saldoFinal = saldoNuevo ?? saldoInicial;
  const ahora = new Date().toISOString();
  const movimientos = Array.isArray(data.movimientos) ? data.movimientos : [];
  movimientos.push({
    id: `dev-${Date.now()}-${movimientos.length}`, fechaHora: ahora, fechaRegistro: ahora, usuario: "Devengo normativo",
    estatus: "Aplicado", origenCreacion: "Devengo normativo", ...mov, saldoInicial, saldoFinal,
  });
  await tx`
    UPDATE "EFINANCIANET_DB"."J_CUENTAS_CORP_CLIENTES"
    SET saldo_actual = ${saldoFinal}::numeric::money, data = ${tx.json({ ...data, movimientos })}
    WHERE id = ${cuentaId}::uuid`;
  return { saldoInicial, saldoFinal };
}

async function cuentaEjeDe(tx: any, cuenta: any): Promise<string | null> {
  if (cuenta.data?.cuentaEjeId) return String(cuenta.data.cuentaEjeId);
  if (!cuenta.cliente_id) return null;
  const [eje] = await tx`
    SELECT id::text FROM "EFINANCIANET_DB"."J_CUENTAS_CORP_CLIENTES"
    WHERE cliente_id = ${cuenta.cliente_id}::uuid AND cta_eje_chec = true AND id <> ${cuenta.id}::uuid LIMIT 1`;
  return eje?.id ?? null;
}

/** Lo que necesita la pantalla para generar el estado de cuenta del crédito. */
function creditoEstadoCuenta(cuenta: any) {
  const h = cuenta.data?.solicitud?.header ?? {};
  const t = cuenta.data?.solicitud?.terminos_condiciones?._raw ?? {};
  return {
    id: cuenta.id, noSol: cuenta.no_sol ?? "", noCuenta: cuenta.no_cuenta ?? "",
    cliente: cuenta.data?.nombreCompleto || h.nombre_persona || "", clienteId: cuenta.cliente_id ?? "",
    productoId: cuenta.producto_id || h.producto_id || "", productoNombre: cuenta.data?.nombreProducto || h.nombre_producto || "",
    tasa: t.tasa || h.tasa_autorizada || "", plazo: t.plazo || h.plazo_autorizado || "", frecuencia: t.frecuencia || "",
    moneda: t.moneda || "MXN", fechaSol: cuenta.fecha_sol ?? "",
  };
}

/**
 * Pone al día Cartera Banca de Desarrollo de un crédito con su estado en el devengo
 * (carteraSync.planSincronizacion): avisos, estatus de amortizaciones, saldo y, si se
 * reestructuró, la tabla de amortización. Créditos sin cuenta en Cartera → null.
 */
async function sincronizarCartera(tx: any, creditoId: string, fechaPedida?: string | null) {
  const [param] = await tx`
    SELECT estatus, fecha_desembolso::text AS fecha_desembolso, saldo_capital::float8 AS saldo_capital, es_reestructurado,
           COALESCE(ultima_fecha_devengo, fecha_desembolso)::text AS fecha_valor
    FROM "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM" WHERE credito_id = ${creditoId}::uuid`;
  if (!param) return null;
  const cuenta = await leerCuentaCredito(tx, creditoId);
  if (!cuenta) return null;
  const fecha = fechaPedida ?? (await leerFechaOperativa(tx)) ?? hoy();
  const cuotas: CuotaDevengo[] = (await tx`
    SELECT numero, fecha_vencimiento::text AS fecha_vencimiento, capital::float8 AS capital, interes::float8 AS interes,
           iva::float8 AS iva, monto_pagado::float8 AS monto_pagado, estatus_cuota, fecha_liquidacion::text AS fecha_liquidacion
    FROM "EFINANCIANET_DB"."J_CREDITO_AMORTIZACIONES" WHERE credito_id = ${creditoId}::uuid ORDER BY numero`)
    .map((q: any) => ({ ...q, numero: Number(q.numero), capital: n(q.capital), interes: n(q.interes), iva: n(q.iva), monto_pagado: n(q.monto_pagado) }));
  const activo = param.estatus === "ACTIVO";
  const clave = String(cuenta.no_cuenta || cuenta.no_sol || creditoId.slice(0, 8));
  const facturas = await leerAvisosCartera(tx, creditoId);
  // Avisos a la fecha valor del crédito: la misma con la que Operaciones de crédito calcula lo exigible.
  const plan = planSincronizacion({ clave, fechaDesembolso: param.fecha_desembolso, fecha, fechaValor: param.fecha_valor, activo, cuotas, facturas });

  for (const id of plan.borrar) {
    await tx`DELETE FROM "EFINANCIANET_DB"."J_FACTURAS_DETALLE" WHERE factura_id = ${id}`;
    await tx`DELETE FROM "EFINANCIANET_DB"."J_FACTURAS" WHERE id = ${id}`;
  }
  for (const e of plan.estatus) {
    await tx`UPDATE "EFINANCIANET_DB"."J_FACTURAS" SET estatus = ${e.estatus} WHERE id = ${e.id}`;
  }
  for (const m of plan.montos) {
    for (const l of m.lineas) {
      await tx`UPDATE "EFINANCIANET_DB"."J_FACTURAS_DETALLE" SET monto = ${l.monto}::numeric, subtotal = ${l.monto}::numeric WHERE id = ${l.id}`;
    }
    await tx`UPDATE "EFINANCIANET_DB"."J_FACTURAS" SET monto_transaccion = ${m.total}::numeric::money WHERE id = ${m.id}`;
  }
  for (const a of plan.crear) {
    await insertarAviso(tx, creditoId, cuenta, { ...a, subTipo: "Amortizacion" });
  }

  // Tabla de amortización: tras una reestructura, la del devengo (las cuotas cambiaron).
  let data = cuenta.data;
  let tablaReescrita = false;
  if (param.es_reestructurado === true && cuotas.length) {
    const ruta = RUTAS_SIMULACION.find(r => r.reduce((o: any, k) => o?.[k], data)?.resultado_simulacion) ?? ["solicitud", "simulacion"];
    const actual = ruta.reduce((o: any, k) => o?.[k], data)?.resultado_simulacion ?? [];
    const fechas = (xs: string[]) => xs.map(f => String(f).slice(0, 10)).join("|");
    if (fechas(actual.map((r: any) => r.fecha_pago)) !== fechas(cuotas.map(q => q.fecha_vencimiento))) {
      const principal = cuotas.reduce((s, q) => s + q.capital, 0);
      const { simulacion } = planCartera({ clave, principal, comision: 0, ivaComision: 0, fechaDesembolso: param.fecha_desembolso, cuotas }, fecha);
      data = structuredClone(data);
      let o: any = data;
      for (const k of ruta) o = o[k] = (o[k] && typeof o[k] === "object") ? o[k] : {};
      o.resultado_simulacion = simulacion;
      tablaReescrita = true;
    }
  }
  const finiquitado = !activo && ["LIQUIDADO", "PREPAGADO"].includes(String(param.estatus));
  const fechaFin = cuotas.length ? cuotas[cuotas.length - 1].fecha_vencimiento : null;
  await tx`
    UPDATE "EFINANCIANET_DB"."J_CUENTAS_CORP_CLIENTES"
    SET saldo_actual = ${r2(n(param.saldo_capital))}::numeric::money,
        fecha_fin_cu = COALESCE(${fechaFin}::date, fecha_fin_cu),
        estatus_sol = ${finiquitado ? "Finiquitado" : cuenta.estatus_sol}
    WHERE id = ${creditoId}::uuid`;
  if (tablaReescrita) {
    await tx`UPDATE "EFINANCIANET_DB"."J_CUENTAS_CORP_CLIENTES" SET data = ${tx.json(data)} WHERE id = ${creditoId}::uuid`;
  }
  return {
    credito_id: creditoId, clave, creados: plan.crear.length, estatus: plan.estatus.length, borrados: plan.borrar.length,
    montos: plan.montos.length, tabla_reescrita: tablaReescrita, finiquitado, cuenta,
  };
}

/** Pendiente por concepto de cada cuota, para saber qué cobró un pago del devengo. */
async function pendientesCuotas(tx: any, creditoId: string) {
  const filas = await tx`
    SELECT numero, fecha_vencimiento::text AS fecha_vencimiento, capital::float8 AS capital, interes::float8 AS interes,
           iva::float8 AS iva, monto_pagado::float8 AS monto_pagado
    FROM "EFINANCIANET_DB"."J_CREDITO_AMORTIZACIONES" WHERE credito_id = ${creditoId}::uuid`;
  return new Map<number, { fecha: string; pend: { iva: number; interes: number; capital: number } }>(filas.map((q: any) => [
    Number(q.numero),
    { fecha: q.fecha_vencimiento, pend: pendienteCuota({ ...q, capital: n(q.capital), interes: n(q.interes), iva: n(q.iva), monto_pagado: n(q.monto_pagado) } as CuotaCartera) },
  ]));
}

/**
 * Un cobro hecho en el devengo (Operaciones de crédito o la banda de Default) en Cartera:
 * J_PAGOS por línea de los avisos, estatus de líneas y avisos, movimiento del crédito y
 * en la cuenta EJE el abono del pago y el cargo "Pago de Crédito <no. de crédito>". Ordinario: lo cobrado de cada cuota. Prepago: lo cobrado se
 * aplica a los avisos ya vencidos o exigibles y el resto va a un aviso de liquidación.
 * Refleja cada cobro que aplicó el devengo (el devengo no rechaza referencias repetidas).
 * Los pagos que nacen en Cartera (Aplicación de Pagos, Cobranza) llegan por /pago-cartera
 * y no pasan por aquí: Cartera ya los registró.
 */
async function registrarPagoEnCartera(tx: any, creditoId: string, p: {
  referencia: string; fecha: string;
  porCuota?: { numero: number; fecha: string; montos: Record<Concepto, number> }[];
  prepago?: Record<Concepto, number>;
}) {
  const cuenta = await leerCuentaCredito(tx, creditoId);
  if (!cuenta) return null;
  const avisos = (await leerAvisosCartera(tx, creditoId)).filter(f => f.sub_tipo === "Amortizacion" && f.estatus !== "Cancelado");
  const lineasDe = (fs: typeof avisos) => fs.flatMap(f => [...f.lineas]
    .sort((a, b) => (f.orden.get(a.id) ?? 99) - (f.orden.get(b.id) ?? 99))
    .map(l => ({ facturaId: f.id, lineaId: l.id, cve: l.cve, pendiente: r2(l.monto - l.pagado) }))
    .filter(l => l.pendiente > 0));

  const aplicado: { facturaId: number; lineaId: number; cve: Concepto; monto: number }[] = [];
  const cuotasPagadas: number[] = [];
  let liquidacion: { id: number; total: number } | null = null;
  if (p.porCuota) {
    for (const q of p.porCuota) {
      const r = repartirEnLineas(lineasDe(avisos.filter(f => f.fecha_compromiso === q.fecha)), q.montos);
      aplicado.push(...r.aplicado);
      if (r.aplicado.length) cuotasPagadas.push(q.numero);
    }
  } else if (p.prepago) {
    const vencidos = avisos.filter(f => (f.fecha_compromiso ?? "") <= p.fecha)
      .sort((a, b) => String(a.fecha_compromiso).localeCompare(String(b.fecha_compromiso)));
    const r = repartirEnLineas(lineasDe(vencidos), p.prepago);
    aplicado.push(...r.aplicado);
    const lineas = PRELACION_AVISO.map((x, i) => ({ cve: x.cve, desc: x.desc, monto: r.resto[x.cve], orden: i + 1 })).filter(l => l.monto > 0);
    if (lineas.length) {
      const clave = String(cuenta.no_cuenta || cuenta.no_sol || creditoId.slice(0, 8));
      const total = r2(lineas.reduce((s, l) => s + l.monto, 0));
      const liq = await insertarAviso(tx, creditoId, cuenta, {
        documento: `LIQ-${clave}-${p.fecha.split("-").join("")}`, fechaEmision: p.fecha, fechaCompromiso: p.fecha,
        estatus: "Pagada", total, subTipo: "Liquidacion", lineas,
      });
      liquidacion = { id: liq.id, total };
      aplicado.push(...liq.lineas.map(l => ({ facturaId: liq.id, lineaId: l.id, cve: l.cve as Concepto, monto: l.monto })));
    }
  }
  if (!aplicado.length) return { aplicado: 0 };

  const fechaPago = `${p.fecha}T12:00:00-06:00`;
  for (const a of aplicado) {
    await tx`
      INSERT INTO "EFINANCIANET_DB"."J_PAGOS"
        (factura_id, factura_detalle_id, numero_referencia, fecha_pago, monto_pagado, forma_pago, estatus)
      VALUES (${a.facturaId}, ${a.lineaId}, ${p.referencia}, ${fechaPago}::timestamptz, ${a.monto}::numeric, 'Pago Referenciado', 'Aplicado')`;
  }
  // Estatus de líneas y avisos según lo pagado (Pagada / Vencida / Parcial / Exigible).
  const tocados = [...new Set(aplicado.map(a => a.facturaId))];
  const [fv] = await tx`
    SELECT COALESCE(ultima_fecha_devengo, fecha_desembolso)::text AS fecha_valor
    FROM "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM" WHERE credito_id = ${creditoId}::uuid`;
  const fechaValor = String(fv?.fecha_valor ?? p.fecha);
  for (const f of await leerAvisosCartera(tx, creditoId)) {
    if (!tocados.includes(f.id)) continue;
    for (const l of f.lineas) {
      await tx`UPDATE "EFINANCIANET_DB"."J_FACTURAS_DETALLE"
               SET estatus = ${l.pagado >= l.monto - 0.005 ? "Pagado" : l.pagado > 0 ? "Parcial" : "Pendiente"} WHERE id = ${l.id}`;
    }
    const estatus = estatusAviso({
      total: r2(f.lineas.reduce((s, l) => s + l.monto, 0)), pagado: r2(f.lineas.reduce((s, l) => s + l.pagado, 0)),
      vencimiento: f.fecha_compromiso, fechaValor,
    });
    if (estatus !== f.estatus) await tx`UPDATE "EFINANCIANET_DB"."J_FACTURAS" SET estatus = ${estatus} WHERE id = ${f.id}`;
  }

  // Movimientos: abono al crédito (saldo = capital insoluto) y cargo a la cuenta EJE.
  const total = r2(aplicado.reduce((s, a) => s + a.monto, 0));
  const [param] = await tx`
    SELECT saldo_capital::float8 AS saldo_capital FROM "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM" WHERE credito_id = ${creditoId}::uuid`;
  const clave = String(cuenta.no_cuenta || cuenta.no_sol || "");
  const concepto = p.prepago
    ? "Liquidación anticipada del crédito"
    : `Pago de Crédito — cuota${cuotasPagadas.length > 1 ? "s" : ""} ${cuotasPagadas.join(", ")}`;
  await escribirMovimientoCuenta(tx, creditoId, {
    fechaOperacion: p.fecha, tipo: "Abono", concepto, referencia: p.referencia, monto: total,
  }, r2(n(param?.saldo_capital)));
  // Cuenta EJE: entra el pago (Abono) y se aplica al crédito (Cargo "Pago de Crédito <no. de crédito>").
  // Mismo par de movimientos que Aplicación de Pagos de Cartera.
  const ejeId = await cuentaEjeDe(tx, cuenta);
  let eje: { saldoInicial: number; saldoTrasAbono: number; saldoFinal: number } | null = null;
  if (ejeId) {
    const [e] = await tx`SELECT saldo_actual FROM "EFINANCIANET_DB"."J_CUENTAS_CORP_CLIENTES" WHERE id = ${ejeId}::uuid`;
    if (e) {
      const saldoInicial = dinero(e.saldo_actual);
      const abono = await escribirMovimientoCuenta(tx, ejeId, {
        fechaOperacion: p.fecha, tipo: "Abono", concepto: `Pago referenciado — crédito ${clave}`.trim(), referencia: p.referencia, monto: total,
      }, r2(saldoInicial + total));
      const cargo = await escribirMovimientoCuenta(tx, ejeId, {
        fechaOperacion: p.fecha, tipo: "Cargo", concepto: `Pago de Crédito ${clave}`.trim(), referencia: p.referencia, monto: total,
      }, r2((abono?.saldoFinal ?? saldoInicial) - total));
      eje = { saldoInicial, saldoTrasAbono: abono?.saldoFinal ?? saldoInicial, saldoFinal: cargo?.saldoFinal ?? saldoInicial };
    }
  }
  return { aplicado: total, lineas: aplicado.length, avisos: tocados.length, liquidacion, cuenta_eje: ejeId ? { id: ejeId, ...eje } : null };
}

/** Ejecuta la sincronización en un savepoint: si falla, la operación del devengo sigue en pie. */
async function enCartera<T>(tx: any, f: (sp: any) => Promise<T>): Promise<T | { error: string }> {
  try {
    return await tx.savepoint((sp: any) => f(sp));
  } catch (e: any) {
    console.error("[cartera] sincronización fallida:", e?.message ?? e);
    return { error: String(e?.message ?? e) };
  }
}

/** Sincroniza varios créditos, cada uno en su transacción (tras un cierre o una reversión). */
async function sincronizarCarteraVarios(ids: string[], fecha: string | null, conEstadoCuenta: boolean) {
  const resultado = { sincronizados: 0, errores: [] as { credito_id: string; error: string }[], estados_cuenta: [] as any[] };
  for (const id of ids) {
    try {
      const r = await sql.begin((tx: any) => sincronizarCartera(tx, id, fecha));
      if (!r) continue;
      resultado.sincronizados++;
      if (conEstadoCuenta) resultado.estados_cuenta.push(creditoEstadoCuenta(r.cuenta));
    } catch (e: any) {
      resultado.errores.push({ credito_id: id, error: String(e?.message ?? e) });
    }
  }
  return resultado;
}

/** POST /cartera/sincronizar { credito_id? } — pone al día Cartera (uno o todos los créditos del devengo). */
app.post(`${P}/cartera/sincronizar`, async (c) => {
  try {
    const b = await c.req.json().catch(() => ({}));
    const ids = b.credito_id
      ? [String(b.credito_id)]
      : (await sql`SELECT credito_id::text FROM "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM" ORDER BY credito_id LIMIT 300`).map((r: any) => r.credito_id);
    const r = await sincronizarCarteraVarios(ids, null, false);
    return c.json({ ok: !r.errores.length, sincronizados: r.sincronizados, errores: r.errores });
  } catch (e: any) {
    return errorJson(c, e);
  }
});

app.post(`${P}/seed/demo-gobierno`, async (c) => {
  try {
    const b = await c.req.json().catch(() => ({}));
    const reiniciar = b.reiniciar === true;
    const esc = escenarioSeed(String(b.escenario || "demo"));
    if (!esc) return c.json({ error: `escenario debe ser ${ESCENARIOS.map(e => e.id).join(", ")}` }, 400);
    const fecha = esc.fecha;
    const ayer = sumarDias(fecha, -1);
    // Una llamada no puede pasar de ~150 s (límite de la Edge Function): al agotar el
    // presupuesto se responde completo=false y la siguiente llamada (sin reiniciar) continúa.
    const t0 = Date.now();
    const PRESUPUESTO_MS = 95_000;
    const idsEsc = new Set(esc.creditos.map(x => x.id));

    // 0. ¿El ambiente está vacío?
    const [conf] = await sql`
      SELECT (SELECT COUNT(*)::int FROM "EFINANCIANET_DB"."J_EOD_CIERRE" WHERE estatus = 'EJECUTADO') AS cierres,
             (SELECT COUNT(*)::int FROM "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM") AS creditos,
             (SELECT fecha::text FROM "EFINANCIANET_DB"."J_FECHA_OPERATIVA" WHERE id = 1) AS fecha_operativa`;
    const existentes = await sql`SELECT credito_id::text AS id FROM "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM"`;
    const reanudar = !reiniciar && conf.cierres === 0 && conf.creditos > 0 && existentes.every((x: any) => idsEsc.has(x.id));
    if ((conf.cierres > 0 || conf.creditos > 0) && !reiniciar && !reanudar) {
      return c.json({
        error: `El módulo de devengo ya tiene ${conf.creditos} créditos y ${conf.cierres} cierres (fecha operativa ${conf.fecha_operativa ?? "—"}). ` +
          `El escenario ${esc.id} inicia el ${fecha}: envíe reiniciar=true para borrar los datos del módulo y precargarlo.`,
        creditos: conf.creditos, cierres: conf.cierres, fecha_operativa: conf.fecha_operativa,
      }, 409);
    }

    // 1. Reinicio del módulo. Las pólizas que nacieron del auxiliar se van con él.
    let borrado: Record<string, number> = {};
    if (reiniciar) {
      borrado = await sql.begin(async (tx: any) => {
        await tx`SELECT pg_advisory_xact_lock(hashtext(${LOCK_EOD}))`;
        const out: Record<string, number> = {};
        const journals = tx`
          SELECT journal_id FROM "EFINANCIANET_DB"."J_AUXILIAR_CONTABLE" WHERE journal_id IS NOT NULL
          UNION SELECT unnest(journal_ids) FROM "EFINANCIANET_DB"."J_EOD_CIERRE" WHERE journal_ids IS NOT NULL`;
        const det = await tx`DELETE FROM "EFINANCIANET_DB"."J_GL_JOURNAL_DETALLE" WHERE journal_id IN (${journals})`;
        const enc = await tx`DELETE FROM "EFINANCIANET_DB"."J_GL_JOURNAL_ENCABEZADO" WHERE id IN (${journals})`;
        out.J_GL_JOURNAL_DETALLE = det.count;
        out.J_GL_JOURNAL_ENCABEZADO = enc.count;
        for (const t of TABLAS_MODULO) {
          const r = await tx`DELETE FROM ${tx("EFINANCIANET_DB")}.${tx(t)}`;
          out[t] = r.count;
        }
        return out;
      });
    }

    // 2. Catálogos contables (alta de lo que falte) → Motor Contable; productos, cliente y cuentas.
    const catalogos = await asegurarCatalogosContables();
    const [eventos, componentes, cuentas] = await Promise.all([
      sql`SELECT id::text, codigo, evento FROM "EFINANCIANET_DB"."J_CATALOGO_EVENTOS_CONTABLES"`,
      sql`SELECT id::text, codigo, nombre FROM "EFINANCIANET_DB"."J_CATALOGO_COMPONENTES"`,
      sql`SELECT id::text, cuenta_gl, nombre FROM "EFINANCIANET_DB"."J_CATALOGO_CATALOGOS_CONTABLES"`,
    ]);
    const motor = plantillaMotorContable({ eventos, componentes, cuentas } as any);
    // Todos los productos de prueba (no sólo los del escenario): el Taller queda completo con cualquier precarga.
    const productosEsc = PRODUCTOS_SEED;
    const productosTaller: any[] = [];

    await sql.begin(async (tx: any) => {
      await tx`
        INSERT INTO "EFINANCIANET_DB"."J_CLIENTES" (id, type, subtipo, estatus, data)
        VALUES (${ID_CLIENTE_SEED}::uuid, 'Clientes', 'Dependencia Publica', 'Activo', ${tx.json({
          nombre: "Gobierno del Estado — Demo CNBV B-6", razonSocial: "Gobierno del Estado — Demo CNBV B-6",
          tipo_persona: "Moral", sector: "Gobierno", demo: true,
        })})
        ON CONFLICT (id) DO NOTHING`;
      for (const p of productosEsc) {
        const [prev] = await tx`SELECT data FROM "EFINANCIANET_DB"."J_PRODUCTOS" WHERE id = ${p.id}::uuid FOR UPDATE`;
        const base = prev ? decodificarData(prev.data) : {
          idProducto: p.clave, fechaRegistro: new Date().toISOString(),
          comisiones: [{ id: 1, tipoComision: "Apertura", descripcion: "Comisión por apertura / estructuración", aplicaIva: true }],
          cargo: [], fases: [], paquetes: [], garantias: [], impuestos: [], plantillas: [], requisitos: [],
        };
        // Default, Periodos, Matriz tasa fija y Amortizaciones coherentes con los créditos del
        // escenario: se reescriben en cada precarga (el resto de las pestañas se conserva).
        const taller = datosTallerProducto(p);
        const data = {
          ...base, ...taller, default: { ...taller.default, fechaRegistro: base.fechaRegistro ?? new Date().toISOString() },
          carteraNormativa: p.carteraNormativa,
          motorContable: fusionarMotorContable(Array.isArray(base.motorContable) ? base.motorContable : [], motor),
        };
        await tx`
          INSERT INTO "EFINANCIANET_DB"."J_PRODUCTOS" (id, type, data) VALUES (${p.id}::uuid, 'Credito', ${tx.json(data)})
          ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data`;
        productosTaller.push({
          clave: p.clave, periodos: taller.periodos.map(x => x.descripcion),
          matriz_tasa_fija: taller.matrizTasaFija.length,
          amortizacion: taller.amortizaciones.find(a => a.predeterminado)?.metodo ?? null,
          motor_contable: data.motorContable.length,
        });
      }
      for (const cr of esc.creditos) {
        // La misma clave pudo precargarse en otro escenario con otro id: se libera su no_sol.
        await tx`
          DELETE FROM "EFINANCIANET_DB"."J_CUENTAS_CORP_CLIENTES"
          WHERE no_sol = ${"DEMO-GOB-" + cr.clave} AND id <> ${cr.id}::uuid
            AND NOT EXISTS (SELECT 1 FROM "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM" p WHERE p.credito_id = "J_CUENTAS_CORP_CLIENTES".id)`;
        await tx`
          INSERT INTO "EFINANCIANET_DB"."J_CUENTAS_CORP_CLIENTES"
            (id, type, no_sol, no_cuenta, fecha_sol, fecha_autori, fecha_disper, fecha_inicio, descripcion,
             linea_produc, tipo_produc, producto_id, cliente_id, monto_sol, monto_aut, monto_disp,
             estatus_sol, estatus_cuen, estatus_cart, data)
          VALUES (${cr.id}::uuid, 'Solicitud', ${"DEMO-GOB-" + cr.clave}, ${cr.clave}, ${cr.fechaDesembolso}::date,
             ${cr.fechaDesembolso}::date, ${cr.fechaDesembolso}::date, ${cr.fechaDesembolso}::date, ${cr.descripcion},
             'Crédito', ${productoSeed(cr.producto).sublinea}, ${productoSeed(cr.producto).id}::uuid,
             ${ID_CLIENTE_SEED}::uuid, ${cr.principal}::numeric::money, ${cr.principal}::numeric::money,
             ${cr.principal}::numeric::money, 'Autorizada', 'Activa', 'Activa',
             ${tx.json({ demo: esc.id, clave: cr.clave, producto: cr.producto, tasa: cr.tasaNominalAnual * 100 })})
          ON CONFLICT (id) DO NOTHING`;
      }
    });

    // 3. Originación, puesta al día y pagos de cada crédito (cada paso, su transacción).
    const productos = new Map<string, ParametrosCarteraProducto>();
    const reservas = new Map<string, ParametrosReserva>();
    const resumen: any[] = [];
    let completo = true;
    for (const cr of esc.creditos) {
      const productoId = productoSeed(cr.producto).id;
      const pd = await parametrosDevengo(sql, productoId);
      const pc = await parametrosCartera(sql, productoId, productos);
      const [previo] = await sql`
        SELECT COALESCE(ultima_fecha_devengo, fecha_desembolso)::text AS fecha_valor
        FROM "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM" WHERE credito_id = ${cr.id}::uuid`;
      if (!previo) await sql.begin((tx: any) => originarEnTx(tx, {
        creditoId: cr.id, productoId, tipoCartera: pd.tipo_cartera, regimen: pd.tipo_base_iva,
        tasaIva: TASA_IVA_GENERAL, moneda: "MXN",
        datos: {
          fechaDesembolso: cr.fechaDesembolso, principal: cr.principal, comisionApertura: cr.comisionApertura,
          costosDirectos: 0, tasaNominalAnual: cr.tasaNominalAnual, convencion: pd.convencion_dias as ConvencionDias,
          calendario: cr.calendario,
        },
      }));
      const pasos = fechasPuestaAlDia(cr, ayer, umbralesDe(pc)).filter(f => !previo || f > previo.fecha_valor);
      for (const f of pasos) {
        if (Date.now() - t0 > PRESUPUESTO_MS) { completo = false; break; }
        await sql.begin(async (tx: any) => {
          const [param] = await tx`SELECT * FROM "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM" WHERE credito_id = ${cr.id}::uuid`;
          await cerrarCredito(tx, param, f, false, null, productos, reservas);
        });
        for (const pago of (cr.pagos ?? []).filter(x => x.fecha === f)) {
          await sql.begin(async (tx: any) => {
            const [param] = await tx`SELECT * FROM "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM" WHERE credito_id = ${cr.id}::uuid`;
            const est = await leerEstadoCartera(tx, param);
            const pend = (est?.cuotas ?? []).filter(q => pago.cuotas.includes(q.numero)).map(q => pendienteCuota(q));
            const suma = (k: "capital" | "interes" | "iva") => r2(pend.reduce((t, x) => t + x[k], 0));
            await aplicarPagoOrdinario(tx, cr.id, f, { capital: suma("capital"), interes: suma("interes"), iva: suma("iva") },
              `SEED cuotas ${pago.cuotas.join(",")}`);
          });
        }
      }
      const [p] = await sql`
        SELECT etapa, dias_mora_maximo, sub_estatus_cartera, contador_pago_sostenido,
               saldo_capital::float8 AS saldo_capital, interes_devengado_no_cobrado::float8 AS interes,
               interes_cuentas_orden::float8 AS interes_orden, reserva_constituida::float8 AS reserva,
               COALESCE(ultima_fecha_devengo, fecha_desembolso)::text AS fecha_valor, tie_anual::float8 AS tie_anual
        FROM "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM" WHERE credito_id = ${cr.id}::uuid`;
      const ok = Number(p.etapa) === cr.esperado.etapa && Number(p.dias_mora_maximo) === cr.esperado.mora
        && (!cr.esperado.subEstatus || p.sub_estatus_cartera === cr.esperado.subEstatus)
        && (cr.esperado.contador == null || Number(p.contador_pago_sostenido) === cr.esperado.contador);
      resumen.push({ clave: cr.clave, credito_id: cr.id, producto: cr.producto, pasos: pasos.length, esperado: cr.esperado, coincide: ok, ...p });
      if (!completo) break;
    }
    if (!completo) {
      return c.json({
        ok: false, completo: false, escenario: esc.id, titulo: esc.titulo, reiniciado: reiniciar, borrado, catalogos, productos: productosTaller, creditos: resumen,
        mensaje: "Precarga en curso: llame de nuevo sin reiniciar para continuar.",
      }, 202);
    }

    // 4. Pólizas (por tandas: generar cientos de pólizas en una llamada agota la Edge Function) y fecha operativa.
    const contable = await contabilizarPendientes({ maxGrupos: 120 });
    if (contable.restantes > 0) {
      return c.json({
        ok: false, completo: false, escenario: esc.id, titulo: esc.titulo, reiniciado: reiniciar, borrado, catalogos, productos: productosTaller, creditos: resumen,
        polizas: contable.polizas.length, polizas_pendientes: contable.restantes, errores_contables: contable.errores,
        mensaje: "Precarga en curso (pólizas): llame de nuevo sin reiniciar para continuar.",
      }, 202);
    }
    // 5. Cartera Banca de Desarrollo y cuenta EJE del cliente, al día de la fecha del sistema.
    const cartera = await sembrarCartera(esc, fecha);
    await sql`
      INSERT INTO "EFINANCIANET_DB"."J_FECHA_OPERATIVA" (id, fecha) VALUES (1, ${fecha}::date)
      ON CONFLICT (id) DO UPDATE SET fecha = EXCLUDED.fecha, updated_at = now()`;
    const conciliacion = await conciliarSaldos(sql);

    return c.json({
      ok: !contable.errores.length && conciliacion.cuadra && resumen.every(r => r.coincide), completo: true,
      escenario: esc.id, titulo: esc.titulo, fecha_operativa: fecha, reiniciado: reiniciar, borrado, catalogos,
      productos: productosTaller, creditos: resumen,
      polizas: contable.polizas.length, errores_contables: contable.errores, conciliacion, cartera,
    }, 201);
  } catch (e: any) {
    return errorJson(c, e);
  }
});

/**
 * POST /reservas/recalcular — ajusta la estimación preventiva de cada crédito a
 * su etapa y saldos actuales, sin cierre: sirve para constituir la reserva
 * inicial al habilitar el módulo o tras cambiar la PI / SP del producto. Cada
 * ajuste va con la fecha valor del crédito (EVT_CR_RESERVA en línea).
 */
app.post(`${P}/reservas/recalcular`, async (c) => {
  try {
    const b = await c.req.json().catch(() => ({}));
    const creditoId = b.credito_id ? String(b.credito_id) : null;
    const ajustes = await sql.begin(async (tx: any) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${LOCK_EOD}))`;
      const filas = await tx`
        SELECT credito_id::text AS credito_id,
               COALESCE(ultima_fecha_devengo, fecha_desembolso)::text AS fecha
        FROM "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM"
        WHERE (estatus = 'ACTIVO' OR reserva_constituida <> 0)
          AND (${creditoId}::uuid IS NULL OR credito_id = ${creditoId}::uuid)
        ORDER BY credito_id`;
      const cache = new Map<string, ParametrosReserva>();
      const out: any[] = [];
      for (const f of filas) {
        const a = await ajustarReserva(tx, f.credito_id, f.fecha, null, cache);
        out.push({ credito_id: f.credito_id, fecha: f.fecha, ...a });
      }
      return out;
    });
    const contable = await contabilizarPendientes({});
    return c.json({
      ok: !contable.errores.length,
      ajustes,
      constituido: r2(ajustes.reduce((t: number, a: any) => t + Math.max(0, a.ajuste), 0)),
      liberado: r2(ajustes.reduce((t: number, a: any) => t + Math.max(0, -a.ajuste), 0)),
      contable,
    });
  } catch (e: any) {
    return errorJson(c, e);
  }
});

app.post(`${P}/polizas/contabilizar`, async (c) => {
  try {
    const b = await c.req.json().catch(() => ({}));
    if (b.hasta != null && !esIso(b.hasta)) return c.json({ error: "hasta debe ser aaaa-mm-dd" }, 400);
    const r = await contabilizarPendientes({ hasta: b.hasta, creditoId: b.credito_id });
    return c.json({ ok: !r.errores.length, ...r });
  } catch (e: any) {
    return errorJson(c, e);
  }
});

// ─── POST /motor-contable/aplicar-plantilla ─────────────────────────────────

app.post(`${P}/motor-contable/aplicar-plantilla`, async (c) => {
  try {
    const b = await c.req.json();
    const productoId = String(b.producto_id || "");
    const dryRun = b.dry_run !== false;   // por omisión sólo muestra lo que haría
    if (!productoId) return c.json({ error: "producto_id es requerido" }, 400);

    const [eventos, componentes, cuentas] = await Promise.all([
      sql`SELECT id::text, codigo, evento FROM "EFINANCIANET_DB"."J_CATALOGO_EVENTOS_CONTABLES"`,
      sql`SELECT id::text, codigo, nombre FROM "EFINANCIANET_DB"."J_CATALOGO_COMPONENTES"`,
      sql`SELECT id::text, cuenta_gl, nombre FROM "EFINANCIANET_DB"."J_CATALOGO_CATALOGOS_CONTABLES"`,
    ]);
    const nuevas = plantillaMotorContable({ eventos, componentes, cuentas } as any);

    const resultado = await sql.begin(async (tx: any) => {
      const [p] = await tx`SELECT data FROM "EFINANCIANET_DB"."J_PRODUCTOS" WHERE id = ${productoId}::uuid FOR UPDATE`;
      if (!p) throw falla("Producto no encontrado", 404);
      const data = decodificarData(p.data);
      const antes = Array.isArray(data.motorContable) ? data.motorContable : [];
      const despues = fusionarMotorContable(antes, nuevas);
      if (!dryRun) {
        await tx`UPDATE "EFINANCIANET_DB"."J_PRODUCTOS" SET data = ${tx.json({ ...data, motorContable: despues })} WHERE id = ${productoId}::uuid`;
      }
      return { filas_antes: antes.length, filas_despues: despues.length, filas_plantilla: nuevas.length };
    });

    return c.json({ ok: true, producto_id: productoId, dry_run: dryRun, ...resultado });
  } catch (e: any) {
    return errorJson(c, e);
  }
});

// ─── GET /plan/:id ──────────────────────────────────────────────────────────

app.get(`${P}/plan/:id`, async (c) => {
  try {
    const id = c.req.param("id");
    const [param] = await sql`SELECT * FROM "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM" WHERE credito_id = ${id}::uuid`;
    if (!param) return c.json({ error: "Crédito no originado en el módulo de devengo" }, 404);
    const plan = await leerPlan(sql, id, param);
    const bolsas = await sql`SELECT * FROM "EFINANCIANET_DB"."J_BOLSA_IVA" WHERE credito_id = ${id}::uuid`;
    const [acum] = await sql`
      SELECT COALESCE(SUM(interes_nominal) FILTER (WHERE destino = 'BALANCE'), 0) AS interes_balance,
             COALESCE(SUM(interes_nominal) FILTER (WHERE destino = 'CUENTAS_ORDEN'), 0) AS interes_cuentas_orden,
             COALESCE(SUM(amortizacion_comision), 0) AS comision_amortizada,
             COUNT(*)::int AS dias
      FROM "EFINANCIANET_DB"."J_DEVENGO_DIARIO" WHERE credito_id = ${id}::uuid`;
    const [aux] = await sql`
      SELECT COUNT(*) FILTER (WHERE journal_id IS NULL)::int AS renglones_sin_poliza,
             COUNT(DISTINCT journal_id)::int AS polizas
      FROM "EFINANCIANET_DB"."J_AUXILIAR_CONTABLE" WHERE credito_id = ${id}::uuid`;
    return c.json({ param, plan, bolsas, acumulados: acum, auxiliar: aux });
  } catch (e: any) {
    return errorJson(c, e);
  }
});

// ─── UDIs ───────────────────────────────────────────────────────────────────

app.post(`${P}/udis`, async (c) => {
  try {
    const b = await c.req.json();
    const fuente = b.fuente === "MANUAL" ? "MANUAL" : "BANXICO";
    const valores = (Array.isArray(b.valores) ? b.valores : [])
      .filter((v: any) => esIso(v?.fecha) && n(v?.valor) > 0)
      .map((v: any) => ({ fecha: v.fecha, valor: n(v.valor), fuente }));
    if (!valores.length) return c.json({ error: "valores: [{ fecha: 'aaaa-mm-dd', valor }] es requerido" }, 400);
    await sql`
      INSERT INTO "EFINANCIANET_DB"."J_UDIS" ${sql(valores)}
      ON CONFLICT (fecha) DO UPDATE SET valor = EXCLUDED.valor, fuente = EXCLUDED.fuente`;
    return c.json({ ok: true, cargados: valores.length });
  } catch (e: any) {
    return errorJson(c, e);
  }
});

app.post(`${P}/udis/mock`, async (c) => {
  try {
    const b = await c.req.json();
    if (!esIso(b.desde) || !esIso(b.hasta) || b.hasta < b.desde) return c.json({ error: "desde y hasta (aaaa-mm-dd) son requeridos" }, 400);
    const total = diasEntre(b.desde, b.hasta) + 1;
    if (total > 1100) return c.json({ error: "Rango máximo: 3 años" }, 400);
    const valores = Array.from({ length: total }, (_, i) => {
      const fecha = sumarDias(b.desde, i);
      return { fecha, valor: udiMock(fecha), fuente: "MOCK" };
    });
    // Nunca pisa valores oficiales.
    await sql`INSERT INTO "EFINANCIANET_DB"."J_UDIS" ${sql(valores)} ON CONFLICT (fecha) DO NOTHING`;
    return c.json({ ok: true, generados: valores.length, aviso: "UDI simulada: sólo para desarrollo." });
  } catch (e: any) {
    return errorJson(c, e);
  }
});

// ─── Simulador de Cierre Diario (EOD) ───────────────────────────────────────

const LOCK_EOD = "devengo-normativo:eod";

/** Candado de conciliación: auxiliar de cartera vs. mayor, al centavo. */
async function conciliarSaldos(db: any): Promise<Conciliacion> {
  const [aux] = await db`
    SELECT COALESCE(SUM(interes_devengado_no_cobrado - interes_exigible), 0)::text AS interes,
           COALESCE(SUM(comision_diferida_neta - comision_amortizada_acum), 0)::text AS comision,
           COALESCE(SUM(capital_exigible + interes_exigible), 0)::text AS exigible,
           COALESCE(SUM(reserva_constituida), 0)::text AS reserva
    FROM "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM"`;
  const [iva] = await db`
    SELECT COALESCE(SUM(iva_devengado_no_cobrado), 0)::text AS iva
    FROM "EFINANCIANET_DB"."J_BOLSA_IVA" WHERE concepto = 'INTERES'`;
  // Sólo pólizas nacidas del auxiliar: otras pólizas del sistema no entran al candado.
  const gl = await db`
    SELECT d.gl_account,
           COALESCE(SUM(d.debit_amount), 0)::text  AS debe,
           COALESCE(SUM(d.credit_amount), 0)::text AS haber
    FROM "EFINANCIANET_DB"."J_GL_JOURNAL_DETALLE" d
    WHERE d.gl_account IN ${db(CUENTAS_CONCILIACION)}
      AND d.journal_id IN (SELECT DISTINCT journal_id FROM "EFINANCIANET_DB"."J_AUXILIAR_CONTABLE" WHERE journal_id IS NOT NULL)
    GROUP BY d.gl_account`;
  return conciliar(
    { interesDevengado: n(aux.interes), comisionDiferida: n(aux.comision), ivaPorTrasladar: n(iva.iva), carteraExigible: n(aux.exigible), estimacionPreventiva: n(aux.reserva) },
    gl.map((g: any) => ({ gl_account: g.gl_account, debe: n(g.debe), haber: n(g.haber) })),
  );
}

/** Pólizas (encabezado + partidas) por id, para el visor. Lee `data` sólo de esas filas. */
async function leerPolizas(ids: string[]) {
  if (!ids.length) return [];
  const enc = await sql`
    SELECT id::text, journal_date::text AS fecha, event_code, currency, status,
           total_debit::float8 AS total_debit, total_credit::float8 AS total_credit,
           data->>'folio' AS folio, data->'agrupacion'->>'etapa' AS etapa,
           data->'agrupacion'->>'producto_id' AS producto_id
    FROM "EFINANCIANET_DB"."J_GL_JOURNAL_ENCABEZADO"
    WHERE id IN ${sql(ids)}`;
  const det = await sql`
    SELECT journal_id::text, gl_account, descripcion,
           COALESCE(debit_amount, 0)::float8 AS cargo, COALESCE(credit_amount, 0)::float8 AS abono
    FROM "EFINANCIANET_DB"."J_GL_JOURNAL_DETALLE"
    WHERE journal_id IN ${sql(ids)}`;
  return enc
    .map((e: any) => ({ ...e, partidas: det.filter((d: any) => d.journal_id === e.id) }))
    // Por folio; sin folio (en línea), en el orden en que llegaron los ids.
    .sort((a: any, b: any) => String(a.folio ?? "").localeCompare(String(b.folio ?? ""))
      || ids.indexOf(a.id) - ids.indexOf(b.id));
}

/**
 * Pólizas de operaciones en línea (pagos, rehabilitaciones, prepagos, reestructuras,
 * originaciones) registradas después del último cierre: mismo criterio que usa
 * /eod/revertir para saber si hay operaciones posteriores al cierre.
 */
async function polizasEnLineaDesde(ejecutadoAt: unknown): Promise<string[]> {
  if (!ejecutadoAt) return [];
  const filas = await sql`
    SELECT journal_id::text AS id, MIN(created_at) AS primero,
           -- Misma operación (misma hora): el cobro, luego el cambio de etapa, al final la reserva.
           MIN(CASE WHEN evento_codigo = ${EVT.RESERVA} THEN 3
                    WHEN evento_codigo IN ('EVT_CR_REHAB_E1', 'EVT_CR_REGRESO_E2_E1') THEN 2 ELSE 1 END) AS orden
    FROM "EFINANCIANET_DB"."J_AUXILIAR_CONTABLE"
    WHERE eod_cierre_id IS NULL AND journal_id IS NOT NULL AND created_at > ${ejecutadoAt as any}
    GROUP BY journal_id ORDER BY primero, orden LIMIT 200`;
  return filas.map((f: any) => f.id);
}

async function leerFechaOperativa(db: any, bloquear = false): Promise<string | null> {
  const [fo] = bloquear
    ? await db`SELECT fecha FROM "EFINANCIANET_DB"."J_FECHA_OPERATIVA" WHERE id = 1 FOR UPDATE`
    : await db`SELECT fecha FROM "EFINANCIANET_DB"."J_FECHA_OPERATIVA" WHERE id = 1`;
  return fo ? iso(fo.fecha) : null;
}

/**
 * Créditos en observación de pago sostenido con su avance (contador / requeridos).
 * Los requeridos salen del producto: se lee UNA fila de J_PRODUCTOS por producto.
 */
async function creditosEnObservacion() {
  const filas = await sql`
    SELECT p.credito_id::text AS credito_id, p.producto_id::text AS producto_id, p.etapa, p.es_reestructurado,
           p.contador_pago_sostenido AS contador, p.fecha_cambio_etapa::text AS fecha_etapa3, c.no_cuenta
    FROM "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM" p
    LEFT JOIN "EFINANCIANET_DB"."J_CUENTAS_CORP_CLIENTES" c ON c.id = p.credito_id
    WHERE p.estatus = 'ACTIVO' AND p.sub_estatus_cartera = 'OBSERVACION_PAGO_SOSTENIDO'
    ORDER BY p.contador_pago_sostenido DESC, p.credito_id
    LIMIT 100`;
  const cache = new Map<string, ParametrosCarteraProducto>();
  const params = new Map<string, ParametrosCarteraProducto | null>();
  for (const pid of new Set<string>(filas.map((f: any) => String(f.producto_id)))) {
    try { params.set(pid, await parametrosCartera(sql, pid, cache)); }
    catch { params.set(pid, null); }   // parámetros inválidos: se muestra sin meta
  }
  return filas.map((f: any) => {
    const pc = params.get(String(f.producto_id)) ?? null;
    return {
      credito_id: f.credito_id, no_cuenta: f.no_cuenta ?? null, fecha_etapa3: f.fecha_etapa3,
      etapa: Number(f.etapa), etiquetas: etiquetasCredito(f, pc),
      contador: Number(f.contador || 0), requeridos: pc?.num_pagos_sostenidos_requeridos ?? null,
    };
  });
}

/**
 * Bitácora de cartera para el panel: rehabilitaciones recientes (en línea, al
 * completar el pago sostenido) y reinicios por atraso del último cierre.
 */
async function actividadCartera(cierreId: string | null) {
  const rehabilitaciones = await sql`
    SELECT b.credito_id::text AS credito_id, b.fecha_operativa::text AS fecha, c.no_cuenta,
           b.etapa_anterior, b.evento
    FROM "EFINANCIANET_DB"."J_CREDITO_ESTADO_BITACORA" b
    LEFT JOIN "EFINANCIANET_DB"."J_CUENTAS_CORP_CLIENTES" c ON c.id = b.credito_id
    WHERE b.evento IN ('REHABILITACION', 'REGRESO_ETAPA1')
    ORDER BY b.created_at DESC LIMIT 10`;
  const reinicios = cierreId
    ? await sql`
      SELECT b.credito_id::text AS credito_id, b.numero_cuota, c.no_cuenta
      FROM "EFINANCIANET_DB"."J_CREDITO_ESTADO_BITACORA" b
      LEFT JOIN "EFINANCIANET_DB"."J_CUENTAS_CORP_CLIENTES" c ON c.id = b.credito_id
      WHERE b.eod_cierre_id = ${cierreId}::uuid AND b.evento = 'PAGO_SOSTENIDO_REINICIADO'
      ORDER BY b.id LIMIT 50`
    : [];
  return { rehabilitaciones, reinicios };
}

/**
 * Estimaciones preventivas para el panel del cierre: saldo por etapa, detalle
 * por crédito (PI, SP, EI, reserva) y ajustes recientes (EOD y en línea).
 */
async function estimacionesPreventivas(cierreId: string | null) {
  const filas = await sql`
    SELECT p.credito_id::text AS credito_id, p.producto_id::text AS producto_id, p.estatus, p.etapa,
           p.tipo_cartera, p.saldo_capital::float8 AS saldo_capital,
           p.interes_devengado_no_cobrado::float8 AS interes_devengado,
           p.reserva_constituida::float8 AS reserva_constituida, c.no_cuenta
    FROM "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM" p
    LEFT JOIN "EFINANCIANET_DB"."J_CUENTAS_CORP_CLIENTES" c ON c.id = p.credito_id
    WHERE p.estatus = 'ACTIVO' OR p.reserva_constituida <> 0
    ORDER BY p.etapa DESC, p.reserva_constituida DESC
    LIMIT 300`;
  const cache = new Map<string, ParametrosReserva>();
  const creditos: any[] = [];
  for (const f of filas) {
    let calc: CalculoReserva | null = null;
    try {
      calc = calcularReserva({
        etapa: Number(f.etapa), capital: n(f.saldo_capital), interesDevengado: n(f.interes_devengado),
        activo: f.estatus === "ACTIVO",
      }, await parametrosReserva(sql, String(f.producto_id), cache));
    } catch { calc = null; }
    creditos.push({ ...f, pi: calc?.pi ?? null, severidad: calc?.severidad ?? null, ei: calc?.ei ?? null });
  }
  const porEtapa = [1, 2, 3].map(e => {
    const xs = creditos.filter(c => Number(c.etapa) === e && c.estatus === "ACTIVO");
    return {
      etapa: e, creditos: xs.length,
      ei: r2(xs.reduce((t, c) => t + n(c.ei), 0)),
      reserva: r2(xs.reduce((t, c) => t + n(c.reserva_constituida), 0)),
    };
  });
  const [delCierre] = cierreId ? await sql`
    SELECT COALESCE(SUM(GREATEST(monto, 0)), 0)::float8 AS constituido,
           COALESCE(SUM(GREATEST(-monto, 0)), 0)::float8 AS liberado
    FROM "EFINANCIANET_DB"."J_AUXILIAR_CONTABLE"
    WHERE eod_cierre_id = ${cierreId}::uuid AND evento_codigo = ${EVT.RESERVA}` : [null];
  const recientes = await sql`
    SELECT a.fecha_operativa::text AS fecha, a.credito_id::text AS credito_id, a.etapa, a.monto::float8 AS monto,
           a.referencia, (a.eod_cierre_id IS NOT NULL) AS de_cierre, c.no_cuenta
    FROM "EFINANCIANET_DB"."J_AUXILIAR_CONTABLE" a
    LEFT JOIN "EFINANCIANET_DB"."J_CUENTAS_CORP_CLIENTES" c ON c.id = a.credito_id
    WHERE a.evento_codigo = ${EVT.RESERVA}
    ORDER BY a.created_at DESC NULLS LAST, a.fecha_operativa DESC
    LIMIT 15`;
  return {
    total: r2(porEtapa.reduce((t, e) => t + e.reserva, 0)),
    por_etapa: porEtapa,
    creditos,
    ultimo_cierre: delCierre ? { constituido: r2(n(delCierre.constituido)), liberado: r2(n(delCierre.liberado)) } : null,
    recientes,
    valores_de_ejemplo: true,
  };
}

app.get(`${P}/eod/estado`, async (c) => {
  try {
    const fecha = await leerFechaOperativa(sql);
    const [udi] = fecha
      ? await sql`SELECT valor::float8 AS valor, fuente FROM "EFINANCIANET_DB"."J_UDIS" WHERE fecha = ${fecha}::date`
      : [];
    const [ultimo] = await sql`
      SELECT id::text, fecha_operativa::text, fecha_siguiente::text, estatus, udi_valor::float8 AS udi_valor, udi_fuente,
             creditos_procesados, interes_nominal::float8 AS interes_nominal,
             interes_cuentas_orden::float8 AS interes_cuentas_orden,
             amortizacion_comision::float8 AS amortizacion_comision, iva_devengado::float8 AS iva_devengado,
             iva_cuentas_orden::float8 AS iva_cuentas_orden, traspasos_e3, journal_ids::text[] AS journal_ids,
             alertas_e3, traspasos_e2, alertas_e2, exigibles, conciliacion, ejecutado_at, revertido_at
      FROM "EFINANCIANET_DB"."J_EOD_CIERRE"
      WHERE estatus = 'EJECUTADO' ORDER BY fecha_operativa DESC LIMIT 1`;
    const historial = await sql`
      SELECT id::text, fecha_operativa::text, estatus, creditos_procesados, traspasos_e3, traspasos_e2, ejecutado_at, revertido_at
      FROM "EFINANCIANET_DB"."J_EOD_CIERRE" ORDER BY ejecutado_at DESC LIMIT 10`;
    const [cont] = await sql`
      SELECT (SELECT COUNT(*)::int FROM "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM" WHERE estatus = 'ACTIVO') AS creditos_activos,
             (SELECT COUNT(*)::int FROM "EFINANCIANET_DB"."J_AUXILIAR_CONTABLE" WHERE journal_id IS NULL) AS renglones_sin_poliza,
             (SELECT COUNT(*)::int FROM "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM"
              WHERE estatus = 'ACTIVO' AND regimen_iva = 'INTERES_REAL') AS creditos_interes_real`;
    return c.json({
      fecha_operativa: fecha,
      udi: udi ?? null,
      ultimo_cierre: ultimo ?? null,
      observacion: await creditosEnObservacion(),
      ...(await actividadCartera(ultimo?.id ?? null)),
      reservas: await estimacionesPreventivas(ultimo?.id ?? null),
      polizas: ultimo ? await leerPolizas(ultimo.journal_ids ?? []) : [],
      // En línea: posteriores al último cierre; sin cierres (recién precargado o inicializado),
      // posteriores a la fijación de la fecha operativa.
      polizas_en_linea: await leerPolizas(await polizasEnLineaDesde(
        ultimo?.ejecutado_at
          ?? (await sql`SELECT updated_at FROM "EFINANCIANET_DB"."J_FECHA_OPERATIVA" WHERE id = 1`)[0]?.updated_at)),
      conciliacion: await conciliarSaldos(sql),
      historial,
      ...cont,
    });
  } catch (e: any) {
    return errorJson(c, e);
  }
});

app.post(`${P}/eod/fecha-operativa`, async (c) => {
  try {
    const b = await c.req.json();
    const fecha = String(b.fecha || "");
    if (!esIso(fecha)) return c.json({ error: "fecha (aaaa-mm-dd) es requerida" }, 400);
    await sql.begin(async (tx: any) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${LOCK_EOD}))`;
      // No se puede regresar antes de un cierre vigente: primero se revierte.
      const [ult] = await tx`
        SELECT MAX(fecha_siguiente)::text AS f FROM "EFINANCIANET_DB"."J_EOD_CIERRE" WHERE estatus = 'EJECUTADO'`;
      if (ult?.f && fecha < ult.f) {
        throw falla(`Hay cierres ejecutados hasta ${ult.f}: revierta los cierres antes de regresar la fecha operativa.`, 409);
      }
      await tx`
        INSERT INTO "EFINANCIANET_DB"."J_FECHA_OPERATIVA" (id, fecha) VALUES (1, ${fecha}::date)
        ON CONFLICT (id) DO UPDATE SET fecha = EXCLUDED.fecha, updated_at = now()`;
    });
    return c.json({ ok: true, fecha_operativa: fecha });
  } catch (e: any) {
    return errorJson(c, e);
  }
});

/**
 * Ejecuta el cierre de la fecha operativa en UNA transacción:
 *   1. Validación (fecha, UDI del día, idempotencia)
 *   2. Por crédito: devengo diario → cuotas exigibles → deterioro a Etapa 3 (cerrarCredito)
 *   3. Pólizas EVT_CR_DEV_EOD / EVT_CR_EXIGIBLE / EVT_CR_TRASP_E3 / EVT_CR_DEV_E3_ORD
 *   4. Candado de conciliación (diferencia $0.00)
 *   5. Fecha operativa + 1
 * Cualquier falla revierte todo: no queda un cierre a medias.
 */
app.post(`${P}/eod/ejecutar`, async (c) => {
  try {
    const b = await c.req.json().catch(() => ({}));
    const permitirUdiMock = b.permitir_udi_mock === true;

    const res = await sql.begin(async (tx: any) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${LOCK_EOD}))`;

      // 1. Validación
      const fecha = await leerFechaOperativa(tx, true);
      if (!fecha) throw falla("No hay fecha operativa: inicialícela antes del primer cierre.", 409);
      if (b.fecha && b.fecha !== fecha) {
        throw falla(`La fecha operativa actual es ${fecha}, no ${b.fecha}: actualice la pantalla.`, 409);
      }
      const [previo] = await tx`
        SELECT 1 FROM "EFINANCIANET_DB"."J_EOD_CIERRE" WHERE fecha_operativa = ${fecha}::date AND estatus = 'EJECUTADO'`;
      if (previo) throw falla(`El cierre del ${fecha} ya se ejecutó.`, 409);
      // La UDI sólo se exige si algún crédito por cerrar causa IVA sobre interés real.
      // Con IVA sobre interés nominal (cartera comercial y gubernamental) el cierre no la necesita.
      const [udiReq] = await tx`
        SELECT COUNT(*)::int AS n FROM "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM"
        WHERE estatus = 'ACTIVO' AND regimen_iva = 'INTERES_REAL'
          AND (ultima_fecha_devengo IS NULL OR ultima_fecha_devengo < ${fecha}::date)`;
      const [udiDia] = await tx`
        SELECT valor::float8 AS valor, fuente FROM "EFINANCIANET_DB"."J_UDIS" WHERE fecha = ${fecha}::date`;
      if (udiReq.n > 0) {
        if (!udiDia) throw falla(`No hay valor de UDI para ${fecha}: ${udiReq.n} crédito(s) causan IVA sobre interés real. Cárguelo antes del cierre.`, 422);
        if (udiDia.fuente === "MOCK" && !permitirUdiMock) {
          throw falla(`La UDI del ${fecha} es simulada (MOCK): habilite "Permitir UDI simulada" para usarla.`, 422);
        }
      }
      const udi = udiDia ?? null;

      const [cierre] = await tx`
        INSERT INTO "EFINANCIANET_DB"."J_EOD_CIERRE" (fecha_operativa, udi_valor, udi_fuente)
        VALUES (${fecha}::date, ${udi?.valor ?? null}, ${udi?.fuente ?? null}) RETURNING id::text`;
      const cierreId: string = cierre.id;

      // Foto de lo que el cierre modifica, para poder revertirlo.
      await tx`
        INSERT INTO "EFINANCIANET_DB"."J_EOD_SNAPSHOT"
          (cierre_id, credito_id, etapa, dias_mora, fecha_cambio_etapa, comision_amortizada_acum,
           interes_devengado_no_cobrado, ultima_fecha_devengo, iva_devengado_no_cobrado, iva_cuentas_orden,
           sub_estatus_cartera, dias_mora_maximo, contador_pago_sostenido, interes_cuentas_orden, cuotas,
           capital_exigible, interes_exigible, reserva_constituida)
        SELECT ${cierreId}::uuid, p.credito_id, p.etapa, p.dias_mora, p.fecha_cambio_etapa, p.comision_amortizada_acum,
               p.interes_devengado_no_cobrado, p.ultima_fecha_devengo, b.iva_devengado_no_cobrado, b.iva_cuentas_orden,
               p.sub_estatus_cartera, p.dias_mora_maximo, p.contador_pago_sostenido, p.interes_cuentas_orden,
               -- El EOD sólo modifica cuotas no pagadas (índice parcial ix_amortizaciones_pendientes).
               (SELECT jsonb_agg(jsonb_build_object('numero', a.numero, 'estatus_cuota', a.estatus_cuota,
                                                    'dias_atraso_cuota', a.dias_atraso_cuota, 'iva', a.iva))
                FROM "EFINANCIANET_DB"."J_CREDITO_AMORTIZACIONES" a
                WHERE a.credito_id = p.credito_id AND a.estatus_cuota <> 'PAGADA'),
               p.capital_exigible, p.interes_exigible, p.reserva_constituida
        FROM "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM" p
        LEFT JOIN "EFINANCIANET_DB"."J_BOLSA_IVA" b ON b.credito_id = p.credito_id AND b.concepto = 'INTERES'
        WHERE p.estatus = 'ACTIVO' AND (p.ultima_fecha_devengo IS NULL OR p.ultima_fecha_devengo < ${fecha}::date)`;

      // 2. Proceso operativo
      const params = await tx`
        SELECT * FROM "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM"
        WHERE estatus = 'ACTIVO' AND (ultima_fecha_devengo IS NULL OR ultima_fecha_devengo < ${fecha}::date)
        ORDER BY credito_id`;
      const resultados: ResultadoCredito[] = [];
      const productos = new Map<string, ParametrosCarteraProducto>();
      const reservasCache = new Map<string, ParametrosReserva>();
      const ajustes: (AjusteReserva & { credito_id: string })[] = [];
      for (const p of params) {
        try {
          const r = await cerrarCredito(tx, p, fecha, permitirUdiMock, cierreId, productos, reservasCache);
          resultados.push(r);
          if (r.reserva) ajustes.push({ ...r.reserva, credito_id: r.credito_id });
        } catch (e: any) {
          throw falla(`Crédito ${p.credito_id}: ${e?.message ?? e}`, e?.name === "DevengoError" ? 422 : (e?.status || 500));
        }
      }
      const resumen = resumirCierre(resultados);
      const idsCerrados: string[] = params.map((p: any) => String(p.credito_id));

      // 3. Proceso contable: una póliza por Fecha + Producto + Moneda + Etapa + Evento.
      const grupos = await tx`
        SELECT DISTINCT fecha_operativa, producto_id, moneda, etapa, evento_codigo
        FROM "EFINANCIANET_DB"."J_AUXILIAR_CONTABLE"
        WHERE eod_cierre_id = ${cierreId}::uuid AND journal_id IS NULL
        ORDER BY fecha_operativa, evento_codigo, producto_id, moneda, etapa`;
      const cache = new Map<string, any[]>();
      const journalIds: string[] = [];
      for (const g of grupos) {
        const motor = await motorContableProducto(tx, String(g.producto_id), cache);
        const folio = folioEod(fecha, journalIds.length + 1);
        const r = await contabilizarGrupo(tx, g as GrupoPendiente, motor, { cierreId }, { folio, eod_cierre_id: cierreId });
        if (r) journalIds.push(r.journal_id);
      }

      // 4. Candado de conciliación
      const conciliacion = await conciliarSaldos(tx);
      if (!conciliacion.cuadra) {
        const [pend] = await tx`
          SELECT COUNT(*)::int AS n FROM "EFINANCIANET_DB"."J_AUXILIAR_CONTABLE" WHERE journal_id IS NULL`;
        const pista = pend.n > 0
          ? ` Hay ${pend.n} renglones del auxiliar sin póliza (eventos en línea): contabilícelos con /polizas/contabilizar.`
          : "";
        throw Object.assign(
          falla(`Candado de conciliación: el auxiliar difiere de contabilidad por ${conciliacion.diferenciaTotal}. Se revirtió el cierre.${pista}`, 422),
          { detalle: { conciliacion } },
        );
      }

      // 5. Avance de fecha
      const siguiente = sumarDias(fecha, 1);
      const idsAlerta = [...new Set([...resumen.traspasosE3, ...resumen.traspasosE2].map(t => t.credito_id))];
      const nombres = idsAlerta.length
        ? await tx`SELECT id::text, no_cuenta FROM "EFINANCIANET_DB"."J_CUENTAS_CORP_CLIENTES" WHERE id IN ${tx(idsAlerta)}`
        : [];
      const conCuenta = <T extends { credito_id: string }>(t: T) => ({
        ...t, no_cuenta: nombres.find((x: any) => x.id === t.credito_id)?.no_cuenta ?? null,
      });
      const alertas = resumen.traspasosE3.map(conCuenta);
      const alertasE2 = resumen.traspasosE2.map(conCuenta);
      // Cuotas que hoy pasaron a exigible, con el número de cuenta del contrato.
      const idsExig = [...new Set(resumen.exigibles.detalle.map(d => d.credito_id))];
      const cuentasExig = idsExig.length
        ? await tx`SELECT id::text, no_cuenta FROM "EFINANCIANET_DB"."J_CUENTAS_CORP_CLIENTES" WHERE id IN ${tx(idsExig)}`
        : [];
      const exigiblesVista = {
        ...resumen.exigibles,
        detalle: resumen.exigibles.detalle.map(d => ({
          ...d, no_cuenta: cuentasExig.find((x: any) => x.id === d.credito_id)?.no_cuenta ?? null,
        })),
      };
      await tx`UPDATE "EFINANCIANET_DB"."J_FECHA_OPERATIVA" SET fecha = ${siguiente}::date, updated_at = now() WHERE id = 1`;
      await tx`
        UPDATE "EFINANCIANET_DB"."J_EOD_CIERRE"
        SET fecha_siguiente = ${siguiente}::date,
            creditos_procesados = ${resumen.creditosProcesados},
            interes_nominal = ${resumen.interesNominal},
            interes_cuentas_orden = ${resumen.interesCuentasOrden},
            amortizacion_comision = ${resumen.amortizacionComision},
            iva_devengado = ${resumen.ivaDevengado},
            iva_cuentas_orden = ${resumen.ivaCuentasOrden},
            traspasos_e3 = ${alertas.length},
            traspasos_e2 = ${alertasE2.length},
            alertas_e2 = ${tx.json(alertasE2)},
            journal_ids = ${tx.array(journalIds)}::uuid[],
            alertas_e3 = ${tx.json(alertas)},
            exigibles = ${tx.json(exigiblesVista)},
            conciliacion = ${tx.json(conciliacion)}
        WHERE id = ${cierreId}::uuid`;

      return {
        ids_cerrados: idsCerrados,
        cierre_id: cierreId, fecha_operativa: fecha, fecha_siguiente: siguiente, udi, resumen,
        alertas_e3: alertas, alertas_e2: alertasE2, exigibles: exigiblesVista, journalIds, conciliacion,
        reservas: {
          constituido: r2(ajustes.reduce((t, a) => t + Math.max(0, a.ajuste), 0)),
          liberado: r2(ajustes.reduce((t, a) => t + Math.max(0, -a.ajuste), 0)),
          neto: r2(ajustes.reduce((t, a) => t + a.ajuste, 0)),
          saldo: r2(ajustes.reduce((t, a) => t + a.reserva, 0)),
        },
      };
    });

    // Pagos de Cartera que esperaban este devengo: ya pueden cobrarse a la fecha
    // recién cerrada. Fuera de la transacción del cierre: si alguno falla, sigue
    // PENDIENTE y el cierre queda aplicado.
    const pagos_cartera = await reintentarPagosCartera()
      .catch((e: any) => ({ error: String(e?.message ?? e) }));
    // Cartera Banca de Desarrollo al día con el cierre: avisos emitidos, vencidos y saldos.
    // Fuera de la transacción del cierre (cada crédito en la suya): si uno falla, el cierre
    // queda aplicado y la siguiente sincronización lo corrige. Fin de mes → estado de cuenta.
    const { ids_cerrados, ...cierre } = res;
    const cartera_banca_desarrollo = await sincronizarCarteraVarios(ids_cerrados, res.fecha_siguiente, esFinDeMes(res.fecha_operativa));
    return c.json({
      ok: true, ...cierre, pagos_cartera, polizas: await leerPolizas(res.journalIds),
      cartera_banca_desarrollo: { ...cartera_banca_desarrollo, corte_estado_cuenta: esFinDeMes(res.fecha_operativa) ? res.fecha_operativa : null },
    });
  } catch (e: any) {
    return errorJson(c, e);
  }
});

/**
 * Revierte el último cierre vigente: borra sus pólizas, auxiliar, devengos y
 * movimientos de bolsa, restaura los saldos de la foto y regresa la fecha.
 * Para pruebas: no procede si después del cierre hubo operaciones en línea.
 */
app.post(`${P}/eod/revertir`, async (c) => {
  try {
    const res = await sql.begin(async (tx: any) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${LOCK_EOD}))`;
      const fecha = await leerFechaOperativa(tx, true);
      const [ci] = await tx`
        SELECT id::text, fecha_operativa::text, fecha_siguiente::text, journal_ids::text[] AS journal_ids, ejecutado_at
        FROM "EFINANCIANET_DB"."J_EOD_CIERRE"
        WHERE estatus = 'EJECUTADO' ORDER BY fecha_operativa DESC LIMIT 1 FOR UPDATE`;
      if (!ci) throw falla("No hay cierres vigentes que revertir.", 404);
      if (ci.fecha_siguiente !== fecha) {
        throw falla(`La fecha operativa (${fecha}) ya no es la que dejó el último cierre (${ci.fecha_siguiente}).`, 409);
      }
      // También la bitácora: una reestructura puede no generar renglones contables.
      const [enLinea] = await tx`
        SELECT (SELECT COUNT(*) FROM "EFINANCIANET_DB"."J_AUXILIAR_CONTABLE"
                WHERE eod_cierre_id IS NULL AND created_at > ${ci.ejecutado_at})
             + (SELECT COUNT(*) FROM "EFINANCIANET_DB"."J_CREDITO_ESTADO_BITACORA"
                WHERE eod_cierre_id IS NULL AND created_at > ${ci.ejecutado_at}) AS n`;
      if (Number(enLinea.n) > 0) {
        throw falla(`Después del cierre hubo ${enLinea.n} movimientos en línea (originación, pago, prepago o reestructura): revertir los borraría del saldo.`, 409);
      }

      const ids: string[] = ci.journal_ids ?? [];
      if (ids.length) {
        await tx`DELETE FROM "EFINANCIANET_DB"."J_GL_JOURNAL_DETALLE" WHERE journal_id IN ${tx(ids)}`;
        await tx`DELETE FROM "EFINANCIANET_DB"."J_GL_JOURNAL_ENCABEZADO" WHERE id IN ${tx(ids)}`;
      }
      await tx`DELETE FROM "EFINANCIANET_DB"."J_AUXILIAR_CONTABLE" WHERE eod_cierre_id = ${ci.id}::uuid`;
      await tx`DELETE FROM "EFINANCIANET_DB"."J_DEVENGO_DIARIO"    WHERE eod_cierre_id = ${ci.id}::uuid`;
      await tx`DELETE FROM "EFINANCIANET_DB"."J_BOLSA_IVA_MOV"     WHERE eod_cierre_id = ${ci.id}::uuid`;
      await tx`DELETE FROM "EFINANCIANET_DB"."J_CREDITO_ESTADO_BITACORA" WHERE eod_cierre_id = ${ci.id}::uuid`;
      const restaurados = await tx`
        UPDATE "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM" p
        SET etapa = s.etapa, dias_mora = s.dias_mora, fecha_cambio_etapa = s.fecha_cambio_etapa,
            comision_amortizada_acum = s.comision_amortizada_acum,
            interes_devengado_no_cobrado = s.interes_devengado_no_cobrado,
            ultima_fecha_devengo = s.ultima_fecha_devengo,
            sub_estatus_cartera = COALESCE(s.sub_estatus_cartera, p.sub_estatus_cartera),
            dias_mora_maximo = COALESCE(s.dias_mora_maximo, p.dias_mora_maximo),
            contador_pago_sostenido = COALESCE(s.contador_pago_sostenido, p.contador_pago_sostenido),
            interes_cuentas_orden = COALESCE(s.interes_cuentas_orden, p.interes_cuentas_orden),
            capital_exigible = COALESCE(s.capital_exigible, p.capital_exigible),
            interes_exigible = COALESCE(s.interes_exigible, p.interes_exigible),
            reserva_constituida = COALESCE(s.reserva_constituida, p.reserva_constituida),
            updated_at = now()
        FROM "EFINANCIANET_DB"."J_EOD_SNAPSHOT" s
        WHERE s.cierre_id = ${ci.id}::uuid AND p.credito_id = s.credito_id
        RETURNING p.credito_id`;
      await tx`
        UPDATE "EFINANCIANET_DB"."J_BOLSA_IVA" b
        SET iva_devengado_no_cobrado = s.iva_devengado_no_cobrado, iva_cuentas_orden = s.iva_cuentas_orden, updated_at = now()
        FROM "EFINANCIANET_DB"."J_EOD_SNAPSHOT" s
        WHERE s.cierre_id = ${ci.id}::uuid AND b.credito_id = s.credito_id AND b.concepto = 'INTERES'
          AND s.iva_devengado_no_cobrado IS NOT NULL`;
      await tx`
        UPDATE "EFINANCIANET_DB"."J_CREDITO_AMORTIZACIONES" a
        SET estatus_cuota = c.estatus_cuota, dias_atraso_cuota = c.dias_atraso_cuota, iva = c.iva, updated_at = now()
        FROM "EFINANCIANET_DB"."J_EOD_SNAPSHOT" s
        CROSS JOIN LATERAL jsonb_to_recordset(s.cuotas) AS c(numero int, estatus_cuota text, dias_atraso_cuota int, iva numeric)
        WHERE s.cierre_id = ${ci.id}::uuid AND s.cuotas IS NOT NULL
          AND a.credito_id = s.credito_id AND a.numero = c.numero`;
      await tx`DELETE FROM "EFINANCIANET_DB"."J_EOD_SNAPSHOT" WHERE cierre_id = ${ci.id}::uuid`;
      await tx`UPDATE "EFINANCIANET_DB"."J_FECHA_OPERATIVA" SET fecha = ${ci.fecha_operativa}::date, updated_at = now() WHERE id = 1`;
      await tx`UPDATE "EFINANCIANET_DB"."J_EOD_CIERRE" SET estatus = 'REVERTIDO', revertido_at = now() WHERE id = ${ci.id}::uuid`;

      const conciliacion = await conciliarSaldos(tx);
      return {
        cierre_id: ci.id, fecha_operativa: ci.fecha_operativa,
        polizas_eliminadas: ids.length, creditos_restaurados: restaurados.length, conciliacion,
      };
    });
    // Cartera vuelve al día anterior: se borran los avisos propios que emitió ese cierre.
    const activos = (await sql`
      SELECT credito_id::text FROM "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM" WHERE estatus = 'ACTIVO' LIMIT 300`)
      .map((r: any) => r.credito_id);
    const cartera_banca_desarrollo = await sincronizarCarteraVarios(activos, res.fecha_operativa, false);
    return c.json({ ok: true, ...res, cartera_banca_desarrollo });
  } catch (e: any) {
    return errorJson(c, e);
  }
});

Deno.serve(app.fetch);
