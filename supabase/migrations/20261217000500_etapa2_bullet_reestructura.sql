-- ════════════════════════════════════════════════════════════════════════════
-- Etapa 2, créditos de pago único (bullet) y reestructuras (CNBV B-6).
--
-- Requiere 20261217000000-0400. Debe coincidir con
-- supabase/functions/_shared/polizasDevengo.ts (CUENTAS, EVENTOS, COMPONENTES);
-- una prueba de Vitest lo verifica.
--
--   1. Maestro del crédito: es_reestructurado / fecha_reestructura.
--   2. Cuotas: iva_arrastre (IVA devengado antes de una reestructura que se
--      cobra con la primera cuota nueva; el EOD lo suma al fijar el IVA).
--   3. Bitácora: origen REESTRUCTURA.
--   4. Cierre EOD: créditos que migraron hoy a Etapa 2.
--   5. Catálogo: cuentas de Etapa 2, EVT_CR_TRASP_E2, EVT_CR_REGRESO_E2_E1 y
--      sus componentes. Las filas cargo/abono van al Motor Contable de cada
--      producto con POST /devengo-normativo/motor-contable/aplicar-plantilla.
--
-- Los parámetros del producto (esquema_amortizacion, umbral_dias_etapa2,
-- umbral_dias_etapa3_principal / _intereses) viven en
-- J_PRODUCTOS.data.carteraNormativa: no requieren DDL.
--
-- Idempotente. No lee ni parsea columnas jsonb existentes.
-- ════════════════════════════════════════════════════════════════════════════

-- ─── 1. Maestro del crédito ─────────────────────────────────────────────────
ALTER TABLE "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM"
  ADD COLUMN IF NOT EXISTS es_reestructurado boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS fecha_reestructura date;

-- ─── 2. Cuotas ──────────────────────────────────────────────────────────────
ALTER TABLE "EFINANCIANET_DB"."J_CREDITO_AMORTIZACIONES"
  ADD COLUMN IF NOT EXISTS iva_arrastre numeric(18,2) NOT NULL DEFAULT 0;

-- ─── 3. Bitácora ────────────────────────────────────────────────────────────
ALTER TABLE "EFINANCIANET_DB"."J_CREDITO_ESTADO_BITACORA"
  DROP CONSTRAINT IF EXISTS "J_CREDITO_ESTADO_BITACORA_origen_check";
ALTER TABLE "EFINANCIANET_DB"."J_CREDITO_ESTADO_BITACORA"
  ADD CONSTRAINT "J_CREDITO_ESTADO_BITACORA_origen_check"
  CHECK (origen IN ('EOD', 'PAGO', 'REESTRUCTURA'));

-- ─── 4. Cierre EOD ──────────────────────────────────────────────────────────
ALTER TABLE "EFINANCIANET_DB"."J_EOD_CIERRE"
  ADD COLUMN IF NOT EXISTS traspasos_e2 int NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS alertas_e2 jsonb;

-- ─── 5. Catálogo contable ───────────────────────────────────────────────────
INSERT INTO "EFINANCIANET_DB"."J_CATALOGO_CATALOGOS_CONTABLES" ("cuenta_gl", "nombre")
SELECT v.cuenta_gl, v.nombre
FROM (VALUES
  ('1302-01', 'Cartera de Crédito Vigente por Vencer Etapa 2'),
  ('1302-02', 'Intereses Devengados no Cobrados Etapa 2'),
  ('1302-03', 'Deudores por IVA Devengado de Intereses Etapa 2'),
  ('1302-04', 'Cartera de Crédito Vigente Exigible Etapa 2'),
  ('2901-02', 'Comisiones Cobradas por Anticipado Etapa 2')
) AS v(cuenta_gl, nombre)
WHERE NOT EXISTS (
  SELECT 1 FROM "EFINANCIANET_DB"."J_CATALOGO_CATALOGOS_CONTABLES" c
  WHERE upper(c."cuenta_gl") = upper(v.cuenta_gl)
);

INSERT INTO "EFINANCIANET_DB"."J_CATALOGO_EVENTOS_CONTABLES" ("codigo", "evento", "prompt_ia")
SELECT v.codigo, v.evento, v.prompt_ia
FROM (VALUES
  ('EVT_CR_TRASP_E2', 'Traspaso de Etapa 1 a Etapa 2 (Incremento Significativo de Riesgo)',
   'BATCH cierre diario cuando dias_mora_maximo alcanza umbral_dias_etapa2 del producto sin cumplir el criterio de Etapa 3. Reclasifica capital (por vencer y exigible), intereses devengados no cobrados, IVA devengado y comisiones cobradas por anticipado de cuentas de Etapa 1 a Etapa 2. El devengo y la amortización de comisiones siguen en balance y resultados (B-6); los eventos ordinarios de un crédito en Etapa 2 usan las cuentas de Etapa 2.'),
  ('EVT_CR_REGRESO_E2_E1', 'Normalización de Etapa 2 a Etapa 1',
   'EN LÍNEA al aplicar el pago que deja el crédito al corriente (dias_mora_maximo = 0) sin haber caído en Etapa 3; si es reestructurado, al completar los pagos sostenidos. Inverso de EVT_CR_TRASP_E2: devuelve los saldos de Etapa 2 a Etapa 1.')
) AS v(codigo, evento, prompt_ia)
WHERE NOT EXISTS (
  SELECT 1 FROM "EFINANCIANET_DB"."J_CATALOGO_EVENTOS_CONTABLES" e
  WHERE upper(e."codigo") = upper(v.codigo)
);

INSERT INTO "EFINANCIANET_DB"."J_CATALOGO_COMPONENTES" ("codigo", "nombre")
SELECT v.codigo, v.nombre
FROM (VALUES
  ('CR_E2_CAPITAL',      'Crédito - Reclasificación Etapa 1 / Etapa 2: capital por vencer'),
  ('CR_E2_CAPITAL_EXIG', 'Crédito - Reclasificación Etapa 1 / Etapa 2: capital exigible'),
  ('CR_E2_INT_DEV',      'Crédito - Reclasificación Etapa 1 / Etapa 2: interés devengado'),
  ('CR_E2_INT_EXIG',     'Crédito - Reclasificación Etapa 1 / Etapa 2: interés exigible'),
  ('CR_E2_IVA_DEV',      'Crédito - Reclasificación Etapa 1 / Etapa 2: IVA devengado'),
  ('CR_E2_COMISION',     'Crédito - Reclasificación Etapa 1 / Etapa 2: comisión diferida')
) AS v(codigo, nombre)
WHERE NOT EXISTS (
  SELECT 1 FROM "EFINANCIANET_DB"."J_CATALOGO_COMPONENTES" c
  WHERE upper(c."codigo") = upper(v.codigo)
);
