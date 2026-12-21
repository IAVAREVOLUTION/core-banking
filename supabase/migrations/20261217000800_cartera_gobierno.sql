-- ════════════════════════════════════════════════════════════════════════════
-- Cartera comercial gubernamental (Estados, Municipios, Organismos
-- Descentralizados y Proyectos APP).
--
-- Requiere 20261217000000-0700.
--   1. Tipo de cartera COMERCIAL_GOBIERNO en el maestro del crédito.
--
-- El tipo de cartera, la base de IVA (INTERES_NOMINAL por omisión) y la
-- convención (ACT/360 por omisión) del producto viven en
-- J_PRODUCTOS.data.carteraNormativa: no requieren DDL. Los productos
-- GOB_INFRA_LP / GOB_CP_BULLET y los créditos de prueba los crea
-- POST /devengo-normativo/seed/demo-gobierno (necesita el catálogo contable
-- para armar el Motor Contable de cada producto).
--
-- Idempotente.
-- ════════════════════════════════════════════════════════════════════════════

ALTER TABLE "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM"
  DROP CONSTRAINT IF EXISTS "J_CREDITO_DEVENGO_PARAM_tipo_cartera_check";
ALTER TABLE "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM"
  ADD CONSTRAINT "J_CREDITO_DEVENGO_PARAM_tipo_cartera_check"
  CHECK ("tipo_cartera" IN ('CONSUMO', 'COMERCIAL', 'COMERCIAL_GOBIERNO', 'VIVIENDA'));
