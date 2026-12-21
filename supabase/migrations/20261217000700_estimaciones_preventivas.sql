-- ════════════════════════════════════════════════════════════════════════════
-- Estimaciones preventivas para riesgos crediticios (CNBV B-6 / NIIF 9),
-- nivel simplificado: Reserva = PI(etapa) × SP × EI. Ver _shared/reservas.ts.
--
-- Requiere 20261217000000-0600. Debe coincidir con
-- supabase/functions/_shared/polizasDevengo.ts (CUENTAS, EVENTOS, COMPONENTES);
-- una prueba de Vitest lo verifica.
--
--   1. Maestro del crédito: reserva_constituida (saldo de la estimación del crédito).
--   2. Snapshot del EOD: reserva_constituida, para revertir el cierre.
--   3. Catálogo: cuentas 1399-01 / 5401-01, EVT_CR_RESERVA y CR_RESERVA. Las
--      filas cargo/abono van al Motor Contable de cada producto con
--      POST /devengo-normativo/motor-contable/aplicar-plantilla.
--
-- Los porcentajes de PI por etapa y de severidad viven en
-- J_PRODUCTOS.data.carteraNormativa (pi_etapa1, pi_etapa2, pi_etapa3,
-- severidad) y son VALORES DE EJEMPLO: no requieren DDL.
--
-- Idempotente. No lee ni parsea columnas jsonb existentes.
-- ════════════════════════════════════════════════════════════════════════════

-- ─── 1. Maestro del crédito ─────────────────────────────────────────────────
ALTER TABLE "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM"
  ADD COLUMN IF NOT EXISTS reserva_constituida numeric(18,2) NOT NULL DEFAULT 0;

-- ─── 2. Snapshot del EOD ────────────────────────────────────────────────────
ALTER TABLE "EFINANCIANET_DB"."J_EOD_SNAPSHOT"
  ADD COLUMN IF NOT EXISTS reserva_constituida numeric(18,2);

-- ─── 3. Catálogo contable ───────────────────────────────────────────────────
INSERT INTO "EFINANCIANET_DB"."J_CATALOGO_CATALOGOS_CONTABLES" ("cuenta_gl", "nombre")
SELECT v.cuenta_gl, v.nombre
FROM (VALUES
  ('1399-01', 'Estimación Preventiva para Riesgos Crediticios (Complementaria de Cartera)'),
  ('5401-01', 'Estimación Preventiva para Riesgos Crediticios (Resultados)')
) AS v(cuenta_gl, nombre)
WHERE NOT EXISTS (
  SELECT 1 FROM "EFINANCIANET_DB"."J_CATALOGO_CATALOGOS_CONTABLES" c
  WHERE upper(c."cuenta_gl") = upper(v.cuenta_gl)
);

INSERT INTO "EFINANCIANET_DB"."J_CATALOGO_EVENTOS_CONTABLES" ("codigo", "evento", "prompt_ia")
SELECT v.codigo, v.evento, v.prompt_ia
FROM (VALUES
  ('EVT_CR_RESERVA', 'Constitución / Liberación de Estimaciones Preventivas',
   'BATCH cierre diario (y en línea tras pagos, liquidaciones, reestructuras y originación): recalcula la reserva requerida del crédito = PI de su etapa × severidad × (capital + interés devengado no cobrado; en Etapa 3 el interés al 100 %) y registra la diferencia contra la constituida. Positivo: cargo a Estimación Preventiva (resultados) y abono a la Estimación Preventiva complementaria de cartera; negativo: liberación con el asiento inverso.')
) AS v(codigo, evento, prompt_ia)
WHERE NOT EXISTS (
  SELECT 1 FROM "EFINANCIANET_DB"."J_CATALOGO_EVENTOS_CONTABLES" e
  WHERE upper(e."codigo") = upper(v.codigo)
);

INSERT INTO "EFINANCIANET_DB"."J_CATALOGO_COMPONENTES" ("codigo", "nombre")
SELECT v.codigo, v.nombre
FROM (VALUES
  ('CR_RESERVA', 'Crédito - Estimación preventiva (positivo constituye, negativo libera)')
) AS v(codigo, nombre)
WHERE NOT EXISTS (
  SELECT 1 FROM "EFINANCIANET_DB"."J_CATALOGO_COMPONENTES" c
  WHERE upper(c."codigo") = upper(v.codigo)
);
