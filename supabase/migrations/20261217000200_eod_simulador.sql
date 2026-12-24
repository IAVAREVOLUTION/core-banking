-- ════════════════════════════════════════════════════════════════════════════
-- Simulador de Cierre Diario (EOD) — fecha operativa, bitácora y reverso.
--
-- Requiere 20261217000000_devengo_normativo_iva.sql.
-- Lo usa la Edge Function devengo-normativo (rutas /eod/*).
-- Todo son columnas físicas: ninguna consulta del EOD parsea jsonb por fila.
-- ════════════════════════════════════════════════════════════════════════════

-- 1. Fecha operativa (una sola fila) ─────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "EFINANCIANET_DB"."J_FECHA_OPERATIVA" (
  id          smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  fecha       date NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- 2. Bitácora de cierres ─────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "EFINANCIANET_DB"."J_EOD_CIERRE" (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  fecha_operativa         date NOT NULL,
  fecha_siguiente         date,
  estatus                 text NOT NULL DEFAULT 'EJECUTADO' CHECK (estatus IN ('EJECUTADO', 'REVERTIDO')),
  udi_valor               numeric(12,6),
  udi_fuente              text,
  creditos_procesados     int NOT NULL DEFAULT 0,
  interes_nominal         numeric(18,2) NOT NULL DEFAULT 0,
  interes_cuentas_orden   numeric(18,2) NOT NULL DEFAULT 0,
  amortizacion_comision   numeric(18,2) NOT NULL DEFAULT 0,
  iva_devengado           numeric(18,2) NOT NULL DEFAULT 0,
  iva_cuentas_orden       numeric(18,2) NOT NULL DEFAULT 0,
  traspasos_e3            int NOT NULL DEFAULT 0,
  journal_ids             uuid[] NOT NULL DEFAULT '{}',
  alertas_e3              jsonb NOT NULL DEFAULT '[]'::jsonb,   -- se lee sólo por id
  conciliacion            jsonb,                                -- se lee sólo por id
  ejecutado_at            timestamptz NOT NULL DEFAULT now(),
  revertido_at            timestamptz
);

-- Idempotencia: un solo cierre vigente por fecha operativa.
CREATE UNIQUE INDEX IF NOT EXISTS ux_eod_cierre_fecha_vigente
  ON "EFINANCIANET_DB"."J_EOD_CIERRE" (fecha_operativa) WHERE estatus = 'EJECUTADO';

-- 3. Foto de los saldos que el EOD modifica (para revertirlo) ──────────────────
CREATE TABLE IF NOT EXISTS "EFINANCIANET_DB"."J_EOD_SNAPSHOT" (
  cierre_id                     uuid NOT NULL REFERENCES "EFINANCIANET_DB"."J_EOD_CIERRE"(id) ON DELETE CASCADE,
  credito_id                    uuid NOT NULL,
  etapa                         smallint,
  dias_mora                     int,
  fecha_cambio_etapa            date,
  comision_amortizada_acum      numeric(18,2),
  interes_devengado_no_cobrado  numeric(18,2),
  ultima_fecha_devengo          date,
  iva_devengado_no_cobrado      numeric(18,2),
  iva_cuentas_orden             numeric(18,2),
  PRIMARY KEY (cierre_id, credito_id)
);

-- 4. Marca del cierre en lo que genera ───────────────────────────────────────
ALTER TABLE "EFINANCIANET_DB"."J_AUXILIAR_CONTABLE" ADD COLUMN IF NOT EXISTS eod_cierre_id uuid;
ALTER TABLE "EFINANCIANET_DB"."J_DEVENGO_DIARIO"    ADD COLUMN IF NOT EXISTS eod_cierre_id uuid;
ALTER TABLE "EFINANCIANET_DB"."J_BOLSA_IVA_MOV"     ADD COLUMN IF NOT EXISTS eod_cierre_id uuid;

CREATE INDEX IF NOT EXISTS ix_aux_eod_cierre      ON "EFINANCIANET_DB"."J_AUXILIAR_CONTABLE" (eod_cierre_id) WHERE eod_cierre_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_devengo_eod_cierre  ON "EFINANCIANET_DB"."J_DEVENGO_DIARIO"    (eod_cierre_id) WHERE eod_cierre_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_bolsamov_eod_cierre ON "EFINANCIANET_DB"."J_BOLSA_IVA_MOV"     (eod_cierre_id) WHERE eod_cierre_id IS NOT NULL;
-- El candado de conciliación suma el mayor sólo de las pólizas del auxiliar.
CREATE INDEX IF NOT EXISTS ix_aux_journal         ON "EFINANCIANET_DB"."J_AUXILIAR_CONTABLE" (journal_id) WHERE journal_id IS NOT NULL;
