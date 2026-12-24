-- ════════════════════════════════════════════════════════════════════════════
-- Cartera vigente exigible (EVT_CR_EXIGIBLE) en el auxiliar y en el cierre EOD.
--
-- Requiere 20261217000300_cartera_estado.sql. Seed del evento, la cuenta
-- 1301-04 y sus componentes: 20261217000100_seed_eventos_contables_credito.sql.
--
-- EVT_CR_EXIGIBLE saca de Cartera por Vencer (1301-01) e Intereses Devengados
-- (1301-02) el capital y el interés de cada cuota que se vuelve exigible y los
-- lleva a Cartera Vigente Exigible (1301-04). El auxiliar guarda esa parte en
-- dos columnas para que el candado de conciliación siga cuadrando al centavo:
--   Intereses devengados  = Σ (interes_devengado_no_cobrado − interes_exigible)
--   Cartera exigible      = Σ (capital_exigible + interes_exigible)
-- saldo_capital e interes_devengado_no_cobrado siguen siendo los totales.
-- ════════════════════════════════════════════════════════════════════════════

ALTER TABLE "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM"
  ADD COLUMN IF NOT EXISTS capital_exigible numeric(18,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS interes_exigible numeric(18,2) NOT NULL DEFAULT 0;

-- El reverso del EOD restaura lo exigible junto con el resto del auxiliar.
ALTER TABLE "EFINANCIANET_DB"."J_EOD_SNAPSHOT"
  ADD COLUMN IF NOT EXISTS capital_exigible numeric(18,2),
  ADD COLUMN IF NOT EXISTS interes_exigible numeric(18,2);

-- Resumen para el Panel Operativo: { cuotas, contratos, monto, detalle[≤50] }.
ALTER TABLE "EFINANCIANET_DB"."J_EOD_CIERRE"
  ADD COLUMN IF NOT EXISTS exigibles jsonb;

-- Panel de observación: créditos en pago sostenido.
CREATE INDEX IF NOT EXISTS ix_param_observacion
  ON "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM" (contador_pago_sostenido DESC)
  WHERE sub_estatus_cartera = 'OBSERVACION_PAGO_SOSTENIDO';
