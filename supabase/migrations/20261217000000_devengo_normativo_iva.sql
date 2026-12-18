-- =============================================================================
-- Devengo normativo de intereses (Método de Interés Efectivo) e IVA
-- NIF C-20 / NIIF 9 · Criterio B-6 CNBV · LIVA art. 18-A (interés real)
--
-- Tablas nuevas; NO modifica tablas existentes.
--   J_UDIS                    valores diarios de la UDI
--   J_CREDITO_DEVENGO_PARAM   parámetros normativos del crédito (TIE, IVA, etapa)
--   J_CREDITO_PLAN_EFECTIVO   tabla de costo amortizado por periodo de pago
--   J_DEVENGO_DIARIO          devengo de cada día (balance o cuentas de orden)
--   J_BOLSA_IVA               saldos: IVA devengado no cobrado / cobrado / cuentas de orden
--   J_BOLSA_IVA_MOV           bitácora de movimientos de las bolsas
--   J_AUXILIAR_CONTABLE       auxiliar por crédito; fuente de las pólizas sumarizadas
--
-- Relación con lo existente:
--   credito_id = J_CUENTAS_CORP_CLIENTES.id (la cuenta del crédito, el mismo id
--   que usa /cartera/amortizaciones/:solicitudId y J_FACTURAS.solicitud_id).
--   El calendario contractual se lee de J_CALEN_PAGOS_AMORTIZA
--   (cotizacion_id = credito_id) al originar; aquí se guarda ya normalizado.
--
-- Todo lo que se consulta o se suma vive en columnas físicas, no en jsonb.
--
-- HOW TO DEPLOY: Supabase → SQL Editor → Run. Idempotente (IF NOT EXISTS).
-- =============================================================================

CREATE SCHEMA IF NOT EXISTS "EFINANCIANET_DB";

-- ─── UDI ─────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "EFINANCIANET_DB"."J_UDIS" (
  "fecha"       date PRIMARY KEY,
  "valor"       numeric(14,6) NOT NULL CHECK ("valor" > 0),
  -- MOCK sólo para desarrollo: el cierre diario lo rechaza salvo que se pida explícitamente.
  "fuente"      text NOT NULL DEFAULT 'BANXICO' CHECK ("fuente" IN ('BANXICO','MANUAL','MOCK')),
  "created_at"  timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE "EFINANCIANET_DB"."J_UDIS" IS 'Valor diario de la UDI (Banxico SP68257). fuente=MOCK sólo para pruebas.';

-- ─── Parámetros normativos por crédito ──────────────────────────────────────
CREATE TABLE IF NOT EXISTS "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM" (
  "credito_id"               uuid PRIMARY KEY
                             REFERENCES "EFINANCIANET_DB"."J_CUENTAS_CORP_CLIENTES"("id"),
  "tipo_cartera"             text NOT NULL CHECK ("tipo_cartera" IN ('CONSUMO','COMERCIAL','VIVIENDA')),
  -- Copiados de J_CUENTAS_CORP_CLIENTES al originar: la agrupación de pólizas no relee su jsonb.
  "producto_id"              uuid NOT NULL,
  "moneda"                   text NOT NULL DEFAULT 'MXN',
  "fecha_desembolso"         date NOT NULL,
  "principal"                numeric(18,2) NOT NULL CHECK ("principal" > 0),
  "comision_apertura"        numeric(18,2) NOT NULL DEFAULT 0,   -- sin IVA
  "iva_comision_apertura"    numeric(18,2) NOT NULL DEFAULT 0,   -- cobrado en la originación
  "costos_directos"          numeric(18,2) NOT NULL DEFAULT 0,
  "tasa_nominal_anual"       numeric(12,8) NOT NULL,             -- decimal: 0.24 = 24 %
  "convencion_dias"          text NOT NULL CHECK ("convencion_dias" IN ('ACT/360','ACT/365','30/360','XIRR')),
  "regimen_iva"              text NOT NULL CHECK ("regimen_iva" IN ('INTERES_REAL','INTERES_NOMINAL','EXENTO')),
  "tasa_iva"                 numeric(6,4) NOT NULL DEFAULT 0.16,  -- 0.16 general, 0.08 fronteriza
  "tie_anual"                numeric(20,12) NOT NULL,
  "monto_neto_desembolsado"  numeric(18,2) NOT NULL,
  "comision_diferida_neta"   numeric(18,2) NOT NULL,             -- comisión − costos directos
  "comision_amortizada_acum" numeric(18,2) NOT NULL DEFAULT 0,   -- sólo lo reconocido en resultados
  -- Saldos del auxiliar (los reclasifica EVT_CR_TRASP_E3 y los liquida EVT_CR_PREPAGO).
  "saldo_capital"                numeric(18,2) NOT NULL DEFAULT 0,
  "interes_devengado_no_cobrado" numeric(18,2) NOT NULL DEFAULT 0,  -- sólo balance (Etapas 1-2)
  "etapa"                    smallint NOT NULL DEFAULT 1 CHECK ("etapa" IN (1,2,3)),
  "dias_mora"                integer NOT NULL DEFAULT 0,
  "fecha_cambio_etapa"       date,
  "dias_etapa2"              integer NOT NULL DEFAULT 31,
  "dias_etapa3"              integer NOT NULL DEFAULT 90,
  "ultima_fecha_devengo"     date,                               -- último día devengado (inclusive)
  "estatus"                  text NOT NULL DEFAULT 'ACTIVO' CHECK ("estatus" IN ('ACTIVO','LIQUIDADO','PREPAGADO')),
  "created_at"               timestamptz NOT NULL DEFAULT now(),
  "updated_at"               timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "IX_DEVENGO_PARAM_ACTIVOS"
  ON "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM" ("estatus", "ultima_fecha_devengo");

-- ─── Plan de costo amortizado ───────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "EFINANCIANET_DB"."J_CREDITO_PLAN_EFECTIVO" (
  "credito_id"               uuid NOT NULL
                             REFERENCES "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM"("credito_id") ON DELETE CASCADE,
  "numero_periodo"           integer NOT NULL,
  "fecha_inicio"             date NOT NULL,   -- exclusiva
  "fecha_fin"                date NOT NULL,   -- inclusiva = fecha de pago
  "dias"                     integer NOT NULL,
  "saldo_insoluto_inicio"    numeric(18,2) NOT NULL,
  "costo_amortizado_inicio"  numeric(18,2) NOT NULL,
  "tie_periodo"              numeric(20,12) NOT NULL,
  "interes_efectivo"         numeric(18,2) NOT NULL,
  "interes_nominal"          numeric(18,2) NOT NULL,
  "amortizacion_comision"    numeric(18,2) NOT NULL,
  "capital"                  numeric(18,2) NOT NULL,
  "flujo"                    numeric(18,2) NOT NULL,          -- capital + interés, sin IVA
  "costo_amortizado_fin"     numeric(18,2) NOT NULL,
  PRIMARY KEY ("credito_id", "numero_periodo")
);

-- ─── Devengo diario ─────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "EFINANCIANET_DB"."J_DEVENGO_DIARIO" (
  "id"                           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "credito_id"                   uuid NOT NULL
                                 REFERENCES "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM"("credito_id"),
  "fecha"                        date NOT NULL,
  "tipo"                         text NOT NULL DEFAULT 'DIARIO' CHECK ("tipo" IN ('DIARIO','ACELERACION_PREPAGO')),
  "numero_periodo"               integer,
  "dia_periodo"                  integer,
  "dias_periodo"                 integer,
  "etapa"                        smallint NOT NULL,
  "destino"                      text NOT NULL CHECK ("destino" IN ('BALANCE','CUENTAS_ORDEN')),
  "interes_efectivo"             numeric(18,2) NOT NULL DEFAULT 0,
  "interes_nominal"              numeric(18,2) NOT NULL DEFAULT 0,
  "amortizacion_comision"        numeric(18,2) NOT NULL DEFAULT 0,
  "iva_interes"                  numeric(18,2) NOT NULL DEFAULT 0,
  "interes_nominal_acum_periodo" numeric(18,2),
  "ajuste_inflacion_acum_periodo" numeric(18,2),
  "udi_inicio_periodo"           numeric(14,6),
  "udi_dia"                      numeric(14,6),
  "created_at"                   timestamptz NOT NULL DEFAULT now(),
  -- Re-ejecutar un cierre no duplica: el par crédito/fecha/tipo es único.
  CONSTRAINT "UQ_DEVENGO_DIARIO" UNIQUE ("credito_id", "fecha", "tipo")
);
CREATE INDEX IF NOT EXISTS "IX_DEVENGO_DIARIO_FECHA" ON "EFINANCIANET_DB"."J_DEVENGO_DIARIO" ("fecha");

-- ─── Bolsas de IVA ──────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "EFINANCIANET_DB"."J_BOLSA_IVA" (
  "credito_id"                uuid NOT NULL
                              REFERENCES "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM"("credito_id"),
  "concepto"                  text NOT NULL CHECK ("concepto" IN ('INTERES','COMISION_APERTURA')),
  "iva_devengado_no_cobrado"  numeric(18,2) NOT NULL DEFAULT 0,
  "iva_trasladado_cobrado"    numeric(18,2) NOT NULL DEFAULT 0,
  "iva_cuentas_orden"         numeric(18,2) NOT NULL DEFAULT 0,
  "updated_at"                timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("credito_id", "concepto")
);

CREATE TABLE IF NOT EXISTS "EFINANCIANET_DB"."J_BOLSA_IVA_MOV" (
  "id"                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "credito_id"          uuid NOT NULL,
  "concepto"            text NOT NULL,
  "fecha"               date NOT NULL,
  "tipo"                text NOT NULL CHECK ("tipo" IN ('ORIGINACION','DEVENGO','CUENTAS_ORDEN','COBRO')),
  "monto"               numeric(18,2) NOT NULL,
  "de_devengado"        numeric(18,2),
  "de_cuentas_orden"    numeric(18,2),
  "sin_devengo_previo"  numeric(18,2),
  "referencia"          text,           -- id de J_PAGOS / J_FACTURAS_DETALLE en los cobros
  "created_at"          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "IX_BOLSA_IVA_MOV_CREDITO" ON "EFINANCIANET_DB"."J_BOLSA_IVA_MOV" ("credito_id", "fecha");

-- ─── Auxiliar contable (sub-ledger) ─────────────────────────────────────────
-- Un renglón por crédito + fecha operativa + evento + componente. El cierre
-- agrupa los pendientes (journal_id NULL) por Fecha + Producto + Moneda + Etapa
-- + Evento en una sola póliza de J_GL_JOURNAL_ENCABEZADO y les pone su journal_id.
CREATE TABLE IF NOT EXISTS "EFINANCIANET_DB"."J_AUXILIAR_CONTABLE" (
  "id"                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "credito_id"         uuid NOT NULL
                       REFERENCES "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM"("credito_id"),
  "fecha_operativa"    date NOT NULL,
  "producto_id"        uuid NOT NULL,
  "moneda"             text NOT NULL,
  "etapa"              smallint NOT NULL CHECK ("etapa" IN (1,2,3)),
  "evento_codigo"      text NOT NULL,
  "componente_codigo"  text NOT NULL,
  "monto"              numeric(18,2) NOT NULL,   -- negativo = par invertido
  "referencia"         text,                     -- pago, aviso o fecha del devengo
  "journal_id"         uuid,                     -- póliza sumarizada; NULL = pendiente
  "created_at"         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "IX_AUX_CONTABLE_PENDIENTES"
  ON "EFINANCIANET_DB"."J_AUXILIAR_CONTABLE" ("fecha_operativa", "producto_id", "moneda", "etapa", "evento_codigo")
  WHERE "journal_id" IS NULL;
CREATE INDEX IF NOT EXISTS "IX_AUX_CONTABLE_CREDITO"
  ON "EFINANCIANET_DB"."J_AUXILIAR_CONTABLE" ("credito_id", "fecha_operativa");

-- ─── (Opcional, sólo desarrollo) UDI simulada 2025-2027 ─────────────────────
-- 8.600000 al 01/01/2026 con 4 % anual. Mismo cálculo que udiMock() del motor.
-- Los valores BANXICO/MANUAL que se carguen después la reemplazan con ON CONFLICT DO UPDATE.
-- INSERT INTO "EFINANCIANET_DB"."J_UDIS" ("fecha","valor","fuente")
-- SELECT d::date,
--        round((8.6 * power(1.04, (d::date - DATE '2026-01-01') / 365.0))::numeric, 6),
--        'MOCK'
-- FROM generate_series(DATE '2025-01-01', DATE '2027-12-31', INTERVAL '1 day') AS d
-- ON CONFLICT ("fecha") DO NOTHING;
