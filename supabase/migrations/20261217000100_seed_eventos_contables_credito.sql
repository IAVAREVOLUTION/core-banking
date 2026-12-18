-- =============================================================================
-- Seed: cuentas, eventos y componentes contables del crédito (devengo normativo)
--
-- Debe coincidir con supabase/functions/_shared/polizasDevengo.ts (CUENTAS,
-- EVENTOS, COMPONENTES); una prueba de Vitest lo verifica.
--
-- Qué hace:
--   1. Da de alta las cuentas GL en J_CATALOGO_CATALOGOS_CONTABLES (incluye
--      IVA por Trasladar 2302-01 e IVA Trasladado Cobrado 2302-02).
--   2. Da de alta los eventos EVT_CR_* en J_CATALOGO_EVENTOS_CONTABLES.
--   3. Da de alta los componentes en J_CATALOGO_COMPONENTES.
-- Qué NO hace:
--   - No toca J_PRODUCTOS. Las filas evento → cargo/abono se escriben en el
--     Motor Contable de cada producto con
--       POST /devengo-normativo/motor-contable/aplicar-plantilla { producto_id, dry_run }
--     (lee y escribe un producto a la vez; no parsea data de todos en SQL).
--
-- Idempotente: inserta sólo lo que no existe (por código, sin distinguir mayúsculas).
-- Los códigos de cuenta son propuesta: ajústelos al catálogo institucional antes de correrlo.
--
-- HOW TO DEPLOY: Supabase → SQL Editor → Run (después de 20261217000000).
-- =============================================================================

-- ─── 1. Cuentas contables ───────────────────────────────────────────────────
INSERT INTO "EFINANCIANET_DB"."J_CATALOGO_CATALOGOS_CONTABLES" ("cuenta_gl", "nombre")
SELECT v.cuenta_gl, v.nombre
FROM (VALUES
  ('1101-01', 'Bancos / Captación (Cuenta Cliente)'),
  ('1301-01', 'Cartera de Crédito Vigente por Vencer Etapa 1'),
  ('1301-02', 'Intereses Devengados no Cobrados Etapa 1'),
  ('1301-03', 'Deudores por IVA Devengado de Intereses Etapa 1'),
  ('1301-04', 'Cartera de Crédito Vigente Exigible Etapa 1'),
  ('1303-01', 'Cartera de Crédito Etapa 3'),
  ('1303-02', 'Intereses Devengados no Cobrados Etapa 3'),
  ('1303-03', 'Deudores por IVA Devengado de Intereses Etapa 3'),
  ('2302-01', 'IVA Devengado por Trasladar (Pendiente de Cobro)'),
  ('2302-02', 'IVA Trasladado Cobrado (Exigible SAT)'),
  ('2901-01', 'Comisiones Cobradas por Anticipado Etapa 1'),
  ('2901-03', 'Comisiones Cobradas por Anticipado Etapa 3'),
  ('5101-01', 'Ingresos por Intereses de Cartera'),
  ('5101-02', 'Ingresos por Intereses - Aceleración de Comisiones'),
  ('7101-01', 'Cuentas de Orden - Intereses Devengados Cartera Etapa 3'),
  ('7101-02', 'Cuentas de Orden - IVA de Intereses Cartera Etapa 3'),
  ('7199-01', 'Cuentas de Orden - Contracuenta Intereses e IVA Etapa 3')
) AS v(cuenta_gl, nombre)
WHERE NOT EXISTS (
  SELECT 1 FROM "EFINANCIANET_DB"."J_CATALOGO_CATALOGOS_CONTABLES" c
  WHERE upper(c."cuenta_gl") = upper(v.cuenta_gl)
);

-- La 1301-01 se llamaba "Cartera de Crédito Vigente Etapa 1"; con EVT_CR_EXIGIBLE
-- es sólo la parte por vencer. Se renombra únicamente si conserva el nombre
-- anterior (no pisa un nombre institucional ya ajustado).
UPDATE "EFINANCIANET_DB"."J_CATALOGO_CATALOGOS_CONTABLES"
SET "nombre" = 'Cartera de Crédito Vigente por Vencer Etapa 1'
WHERE upper("cuenta_gl") = '1301-01' AND "nombre" = 'Cartera de Crédito Vigente Etapa 1';

-- ─── 2. Eventos contables ───────────────────────────────────────────────────
-- prompt_ia documenta el disparador y la regla; el generador no lo necesita.
INSERT INTO "EFINANCIANET_DB"."J_CATALOGO_EVENTOS_CONTABLES" ("codigo", "evento", "prompt_ia")
SELECT v.codigo, v.evento, v.prompt_ia
FROM (VALUES
  ('EVT_CR_ORIG', 'Originación y Desembolso de Crédito',
   'EN LÍNEA al desembolsar. Cargo Cartera Vigente E1 (principal); abonos Comisiones Cobradas por Anticipado (comisión sin IVA), IVA Trasladado Cobrado (IVA de la comisión) y Bancos (principal − comisión − IVA comisión).'),
  ('EVT_CR_DEV_EOD', 'Devengo Diario Ordinario de Intereses',
   'BATCH cierre diario, Etapas 1 y 2, sumarizado por fecha + producto + moneda + etapa. Cargos Intereses Devengados E1 (nominal), Deudores por IVA Devengado E1 (IVA) y Comisiones Cobradas por Anticipado (amortización); abonos Ingresos por Intereses (interés efectivo) e IVA Devengado por Trasladar (IVA).'),
  ('EVT_CR_PAGO_ORD', 'Cobro de Cuota Ordinaria',
   'EN LÍNEA al aplicar el pago. Cargo Bancos (cuota con IVA); abonos Cartera E1 (capital), Intereses Devengados E1 (interés) y Deudores por IVA E1 (IVA). Reclasificación: cargo IVA Devengado por Trasladar, abono IVA Trasladado Cobrado.'),
  ('EVT_CR_PREPAGO', 'Liquidación Total Anticipada',
   'EN LÍNEA. Cargo Bancos (saldo insoluto + interés e IVA devengados); abono Cartera E1. Cargo Comisiones Cobradas por Anticipado, abono Ingresos por Intereses - Aceleración (saldo de comisión sin IVA).'),
  ('EVT_CR_TRASP_E3', 'Traspaso a Etapa 3 (Cartera Vencida)',
   'BATCH cierre diario al alcanzar los días de mora de Etapa 3. Reclasifica capital, intereses devengados, IVA devengado y comisión diferida de cuentas de Etapa 1 a Etapa 3.'),
  ('EVT_CR_DEV_E3_ORD', 'Devengo en Etapa 3 - Cuentas de Orden',
   'BATCH cierre diario en Etapa 3. Interés e IVA sólo en cuentas de orden; sin efecto en balance ni resultados. El IVA se reconoce hasta que se cobra.'),
  ('EVT_CR_REHAB_E1', 'Rehabilitación de Etapa 3 a Etapa 1 (Pago Sostenido)',
   'EN LÍNEA al completar los pagos sostenidos que exige el producto. Inverso del traspaso: reclasifica capital, intereses devengados, IVA devengado y comisión diferida de Etapa 3 a Etapa 1; el devengo vuelve a balance. Lo devengado en cuentas de orden y no cobrado pasa a balance (Intereses Devengados E1 / Ingresos; Deudores IVA E1 / IVA por Trasladar) y se cancela de cuentas de orden.'),
  ('EVT_CR_PAGO_E3', 'Cobro de Crédito en Etapa 3',
   'EN LÍNEA al aplicar un pago en Etapa 3. Cargo Bancos; abonos Cartera E3 (capital), Intereses Devengados E3 y Deudores por IVA E3 (lo que estaba en balance al traspaso). Lo devengado en cuentas de orden se reconoce al cobrarse: abono Ingresos por Intereses e IVA Trasladado Cobrado, y se cancela de cuentas de orden.'),
  ('EVT_CR_EXIGIBLE', 'Traspaso de Cuota a Cartera Vigente Exigible',
   'BATCH cierre diario, Etapas 1 y 2, cuando la cuota vence y pasan los días de gracia del producto (dias_gracia_exigible) sin pagarse. Sólo la cuota: cargo Cartera Vigente Exigible E1 (capital + interés devengado de la cuota); abonos Cartera Vigente por Vencer E1 (capital) e Intereses Devengados E1 (interés). El capital por vencer del crédito no se mueve.'),
  ('EVT_CR_PREPAGO_E3', 'Liquidación Total en Etapa 3',
   'EN LÍNEA. Cargo Bancos; abonos Cartera E3 (capital), Intereses Devengados E3 y Deudores por IVA E3 (lo que estaba en balance). Lo devengado en cuentas de orden se reconoce al cobrarse (Ingresos por Intereses, IVA Trasladado Cobrado) y se cancela de orden. La comisión congelada se reconoce completa: cargo Comisiones Cobradas por Anticipado E3, abono Ingresos por Intereses - Aceleración.')
) AS v(codigo, evento, prompt_ia)
WHERE NOT EXISTS (
  SELECT 1 FROM "EFINANCIANET_DB"."J_CATALOGO_EVENTOS_CONTABLES" e
  WHERE upper(e."codigo") = upper(v.codigo)
);

-- ─── 3. Componentes contables ───────────────────────────────────────────────
INSERT INTO "EFINANCIANET_DB"."J_CATALOGO_COMPONENTES" ("codigo", "nombre")
SELECT v.codigo, v.nombre
FROM (VALUES
  ('CR_CAPITAL_DESEMBOLSO',   'Crédito - Capital desembolsado'),
  ('CR_COMISION_APERTURA',    'Crédito - Comisión por apertura (sin IVA)'),
  ('CR_IVA_COMISION_APERTURA','Crédito - IVA de comisión por apertura'),
  ('CR_COSTOS_DIRECTOS',      'Crédito - Costos directos de originación'),
  ('CR_INT_NOMINAL_DEV',      'Crédito - Interés nominal devengado'),
  ('CR_AMORT_COMISION',       'Crédito - Amortización de comisión (TIE)'),
  ('CR_IVA_INT_DEV',          'Crédito - IVA de interés devengado'),
  ('CR_CAPITAL_COBRO',        'Crédito - Capital cobrado'),
  ('CR_INT_COBRO',            'Crédito - Interés nominal cobrado'),
  ('CR_IVA_INT_COBRO',        'Crédito - IVA de interés cobrado'),
  ('CR_IVA_RECLASIF_COBRO',   'Crédito - Reclasificación IVA por trasladar a trasladado'),
  ('CR_ACELERACION_COMISION', 'Crédito - Aceleración de comisión por prepago'),
  ('CR_TRASP_CAPITAL',        'Crédito - Traspaso a Etapa 3: capital'),
  ('CR_TRASP_INT_DEV',        'Crédito - Traspaso a Etapa 3: interés devengado'),
  ('CR_TRASP_IVA_DEV',        'Crédito - Traspaso a Etapa 3: IVA devengado'),
  ('CR_TRASP_COMISION',       'Crédito - Traspaso a Etapa 3: comisión diferida'),
  ('CR_INT_CTA_ORDEN',        'Crédito - Interés Etapa 3 en cuentas de orden'),
  ('CR_IVA_CTA_ORDEN',        'Crédito - IVA Etapa 3 en cuentas de orden'),
  ('CR_REHAB_CAPITAL',        'Crédito - Rehabilitación a Etapa 1: capital'),
  ('CR_REHAB_INT_DEV',        'Crédito - Rehabilitación a Etapa 1: interés devengado'),
  ('CR_REHAB_IVA_DEV',        'Crédito - Rehabilitación a Etapa 1: IVA devengado'),
  ('CR_REHAB_COMISION',       'Crédito - Rehabilitación a Etapa 1: comisión diferida'),
  ('CR_INT_CTA_ORDEN_COBRO',  'Crédito - Interés de cuentas de orden cobrado'),
  ('CR_IVA_CTA_ORDEN_COBRO',  'Crédito - IVA de cuentas de orden cobrado'),
  ('CR_INT_CTA_ORDEN_CANCEL', 'Crédito - Cancelación de interés en cuentas de orden'),
  ('CR_IVA_CTA_ORDEN_CANCEL', 'Crédito - Cancelación de IVA en cuentas de orden'),
  ('CR_REHAB_INT_CTA_ORDEN',  'Crédito - Rehabilitación: interés de cuentas de orden a balance'),
  ('CR_REHAB_IVA_CTA_ORDEN',  'Crédito - Rehabilitación: IVA de cuentas de orden a balance'),
  ('CR_EXIG_CAPITAL',         'Crédito - Capital de cuota exigible'),
  ('CR_EXIG_INTERES',         'Crédito - Interés devengado de cuota exigible'),
  ('CR_CAPITAL_EXIG_COBRO',   'Crédito - Capital exigible cobrado'),
  ('CR_INT_EXIG_COBRO',       'Crédito - Interés exigible cobrado'),
  ('CR_TRASP_CAPITAL_EXIG',   'Crédito - Traspaso a Etapa 3: capital exigible'),
  ('CR_TRASP_INT_EXIG',       'Crédito - Traspaso a Etapa 3: interés exigible')
) AS v(codigo, nombre)
WHERE NOT EXISTS (
  SELECT 1 FROM "EFINANCIANET_DB"."J_CATALOGO_COMPONENTES" c
  WHERE upper(c."codigo") = upper(v.codigo)
);

-- ─── 4. Pólizas sumarizadas sin cuenta de cliente ───────────────────────────
-- Una póliza agrupada por Fecha + Producto + Moneda + Etapa no pertenece a un
-- solo crédito, así que su account_id va en NULL. Si la columna es NOT NULL,
-- esto la relaja; la llave foránea a J_CUENTAS_CORP_CLIENTES se conserva.
-- ⚠ Cambia una tabla existente: revisar con el equipo antes de correrlo.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'EFINANCIANET_DB' AND table_name = 'J_GL_JOURNAL_ENCABEZADO'
      AND column_name = 'account_id' AND is_nullable = 'NO'
  ) THEN
    ALTER TABLE "EFINANCIANET_DB"."J_GL_JOURNAL_ENCABEZADO" ALTER COLUMN "account_id" DROP NOT NULL;
  END IF;
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'EFINANCIANET_DB' AND table_name = 'J_GL_JOURNAL_DETALLE'
      AND column_name = 'account_id' AND is_nullable = 'NO'
  ) THEN
    ALTER TABLE "EFINANCIANET_DB"."J_GL_JOURNAL_DETALLE" ALTER COLUMN "account_id" DROP NOT NULL;
  END IF;
END $$;
