-- Precarga de la demo BANOBRAS (criterio B-6): 4 créditos en punto de disparo, fecha operativa 2026-01-31.
-- Generado desde el estado que deja POST /devengo-normativo/seed/demo-gobierno {"escenario":"demo","reiniciar":true}.
-- BORRA todos los datos del módulo de devengo (créditos, cierres, auxiliar y sus pólizas) y los reemplaza.
-- Uso exclusivo de ambientes de prueba y demo. Ejecutar las partes EN ORDEN (00, 01, 02, ...) en el SQL Editor.
-- Requiere las migraciones 20261217000000 a 20261217000800 y el catálogo contable del Motor Contable.
-- Parte 08 de 08.

-- Verificación: debe listar INFRA-2026-001 E1/0, INFRA-2025-002 E2/89, MUN-BULLET-003 E2/29, APP-2025-004 E3/0 observación 2.
SELECT c.no_cuenta, p.etapa, p.dias_mora_maximo, p.sub_estatus_cartera, p.contador_pago_sostenido, p.saldo_capital
FROM "EFINANCIANET_DB"."J_CREDITO_DEVENGO_PARAM" p JOIN "EFINANCIANET_DB"."J_CUENTAS_CORP_CLIENTES" c ON c.id = p.credito_id ORDER BY c.no_cuenta;
