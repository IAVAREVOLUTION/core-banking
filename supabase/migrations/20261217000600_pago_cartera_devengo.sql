-- ════════════════════════════════════════════════════════════════════════════
-- Puente de pagos Cartera → devengo normativo.
--
-- Cada pago aplicado en Cartera (Aplicación de Pagos o Cobranza) a un crédito
-- originado en el devengo se registra aquí y se aplica con /pago-cartera en la
-- fecha valor del crédito (su último día devengado).
--   APLICADO  : cobrado en el devengo (auxiliar + póliza EVT_CR_PAGO_*).
--   PENDIENTE : aún no se puede cobrar (p. ej. el IVA/interés del aviso no se ha
--               devengado); se reintenta tras cada EOD o desde Operaciones.
--   OMITIDO   : no trae capital, interés ni IVA del interés.
-- (credito_id, referencia) es la llave de idempotencia: reenviar el mismo pago
-- no lo cobra dos veces.
--
-- Requiere 20261217000300_cartera_estado.sql.
-- ════════════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS "EFINANCIANET_DB"."J_DEVENGO_PAGO_CARTERA" (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  credito_id    uuid NOT NULL REFERENCES "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM"(credito_id) ON DELETE CASCADE,
  referencia    text NOT NULL,
  origen        text NOT NULL CONSTRAINT j_devengo_pago_cartera_origen_check
                  CHECK (origen IN ('APLICACION_PAGOS', 'COBRANZA', 'MANUAL')),
  fecha_pago    date,
  capital       numeric(18,2) NOT NULL DEFAULT 0,
  interes       numeric(18,2) NOT NULL DEFAULT 0,
  iva_interes   numeric(18,2) NOT NULL DEFAULT 0,
  otros         jsonb NOT NULL DEFAULT '[]'::jsonb,
  estatus       text NOT NULL DEFAULT 'PENDIENTE' CONSTRAINT j_devengo_pago_cartera_estatus_check
                  CHECK (estatus IN ('PENDIENTE', 'APLICADO', 'OMITIDO')),
  motivo        text,
  fecha_valor   date,
  intentos      int NOT NULL DEFAULT 0,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  aplicado_at   timestamptz,
  CONSTRAINT j_devengo_pago_cartera_ref_uk UNIQUE (credito_id, referencia)
);

CREATE INDEX IF NOT EXISTS ix_devengo_pago_cartera_pendientes
  ON "EFINANCIANET_DB"."J_DEVENGO_PAGO_CARTERA" (created_at) WHERE estatus = 'PENDIENTE';
