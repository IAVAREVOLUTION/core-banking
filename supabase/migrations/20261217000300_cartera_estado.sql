-- ════════════════════════════════════════════════════════════════════════════
-- Ciclo normativo de deterioro y rehabilitación de cartera (CNBV B-6 / NIIF 9).
-- Dominio: supabase/functions/_shared/carteraEstado.ts (CarteraEstadoService).
--
-- Requiere 20261217000000_devengo_normativo_iva.sql y 20261217000200_eod_simulador.sql.
--
-- Parámetros del producto: NO van en columnas. Se guardan en
-- J_PRODUCTOS.data.carteraNormativa (como el resto del Taller de Productos):
--   { dias_gracia_exigible, criterio_traspaso_etapa3, umbral_dias_etapa3,
--     umbral_cuotas_etapa3, num_pagos_sostenidos_requeridos,
--     tolerancia_dias_pago_sostenido }
-- y se leen de UNA fila por producto (normalizarParametrosCartera).
--
-- Mapeo con los nombres del diseño:
--   creditos                → J_CREDITO_DEVENGO_PARAM (maestro del módulo de devengo)
--   credito_amortizaciones  → J_CREDITO_AMORTIZACIONES (nueva). No se toca
--                             J_CALEN_PAGOS_AMORTIZA: guarda montos como texto y
--                             la usan cotizaciones; se copia de ahí al originar.
-- ════════════════════════════════════════════════════════════════════════════

-- 1. Maestro del crédito ─────────────────────────────────────────────────────
ALTER TABLE "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM"
  ADD COLUMN IF NOT EXISTS sub_estatus_cartera text NOT NULL DEFAULT 'NORMAL',
  ADD COLUMN IF NOT EXISTS dias_mora_maximo int NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS contador_pago_sostenido int NOT NULL DEFAULT 0,
  -- Interés devengado en Etapa 3 (cuentas de orden) aún no cobrado: lo liquida
  -- EVT_CR_PAGO_E3 y lo pasa a balance EVT_CR_REHAB_E1.
  ADD COLUMN IF NOT EXISTS interes_cuentas_orden numeric(18,2) NOT NULL DEFAULT 0,
  -- La etapa ya existe como smallint (etapa 1..3, la usa el devengo); el
  -- enumerado se deriva para que no puedan diferir.
  ADD COLUMN IF NOT EXISTS etapa_riesgo text GENERATED ALWAYS AS ('ETAPA_' || etapa::text) STORED;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_param_sub_estatus_cartera') THEN
    ALTER TABLE "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM"
      ADD CONSTRAINT ck_param_sub_estatus_cartera
      CHECK (sub_estatus_cartera IN ('NORMAL', 'CON_EXIGIBLE', 'VENCIDA', 'OBSERVACION_PAGO_SOSTENIDO'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_param_contador_pago_sostenido') THEN
    ALTER TABLE "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM"
      ADD CONSTRAINT ck_param_contador_pago_sostenido CHECK (contador_pago_sostenido >= 0 AND dias_mora_maximo >= 0);
  END IF;
END $$;

-- 2. Tabla de amortización con estado por cuota ──────────────────────────────
CREATE TABLE IF NOT EXISTS "EFINANCIANET_DB"."J_CREDITO_AMORTIZACIONES" (
  credito_id                   uuid NOT NULL REFERENCES "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM"(credito_id) ON DELETE CASCADE,
  numero                       int  NOT NULL,
  fecha_vencimiento            date NOT NULL,
  capital                      numeric(18,2) NOT NULL DEFAULT 0,
  interes                      numeric(18,2) NOT NULL DEFAULT 0,
  iva                          numeric(18,2) NOT NULL DEFAULT 0,
  monto_exigible               numeric(18,2) GENERATED ALWAYS AS (capital + interes + iva) STORED,
  monto_pagado                 numeric(18,2) NOT NULL DEFAULT 0,
  estatus_cuota                text NOT NULL DEFAULT 'PENDIENTE'
                               CHECK (estatus_cuota IN ('PENDIENTE', 'EXIGIBLE', 'PAGADA_PARCIAL', 'PAGADA')),
  dias_atraso_cuota            int  NOT NULL DEFAULT 0 CHECK (dias_atraso_cuota >= 0),
  -- Evita que adelantar varias cuotas en una exhibición cuente como varios pagos sostenidos.
  contada_para_pago_sostenido  boolean NOT NULL DEFAULT false,
  fecha_liquidacion            date,
  updated_at                   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (credito_id, numero)
);

-- El EOD sólo recorre cuotas no pagadas.
CREATE INDEX IF NOT EXISTS ix_amortizaciones_pendientes
  ON "EFINANCIANET_DB"."J_CREDITO_AMORTIZACIONES" (credito_id, fecha_vencimiento)
  WHERE estatus_cuota <> 'PAGADA';

-- 3. Bitácora de transiciones (auditoría CNBV) ───────────────────────────────
CREATE TABLE IF NOT EXISTS "EFINANCIANET_DB"."J_CREDITO_ESTADO_BITACORA" (
  id                   bigserial PRIMARY KEY,
  credito_id           uuid NOT NULL,
  fecha_operativa      date NOT NULL,
  origen               text NOT NULL CHECK (origen IN ('EOD', 'PAGO')),
  evento               text NOT NULL,   -- CUOTA_EXIGIBLE, TRASPASO_ETAPA3, INICIO_OBSERVACION, PAGO_SOSTENIDO_CONTADO, PAGO_SOSTENIDO_REINICIADO, REHABILITACION, CAMBIO_ETAPA
  etapa_anterior       text,
  etapa_nueva          text,
  sub_estatus_anterior text,
  sub_estatus_nuevo    text,
  contador_pago_sostenido int,
  numero_cuota         int,
  detalle              text,
  eod_cierre_id        uuid,            -- para revertir junto con el cierre
  created_at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_estado_bitacora_credito
  ON "EFINANCIANET_DB"."J_CREDITO_ESTADO_BITACORA" (credito_id, fecha_operativa);

-- 4. Foto del EOD: el reverso también restaura el estado de cartera ─────────
ALTER TABLE "EFINANCIANET_DB"."J_EOD_SNAPSHOT"
  ADD COLUMN IF NOT EXISTS sub_estatus_cartera text,
  ADD COLUMN IF NOT EXISTS dias_mora_maximo int,
  ADD COLUMN IF NOT EXISTS contador_pago_sostenido int,
  ADD COLUMN IF NOT EXISTS interes_cuentas_orden numeric(18,2),
  -- Cuotas no pagadas antes del cierre: [{numero, estatus_cuota, dias_atraso_cuota, iva}]
  ADD COLUMN IF NOT EXISTS cuotas jsonb;

-- 5. Saldo inicial de interés en cuentas de orden (créditos ya en Etapa 3) ───
-- Una pasada agregada sobre J_DEVENGO_DIARIO (columnas físicas, sin jsonb).
UPDATE "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM" p
SET interes_cuentas_orden = d.total
FROM (
  SELECT credito_id, SUM(interes_nominal) AS total
  FROM "EFINANCIANET_DB"."J_DEVENGO_DIARIO"
  WHERE destino = 'CUENTAS_ORDEN'
  GROUP BY credito_id
) d
WHERE p.credito_id = d.credito_id AND p.etapa = 3 AND p.interes_cuentas_orden = 0;
