import { test, expect, type Page } from '@playwright/test';
import * as f from './helpers/flujo';
import { projectId, publicAnonKey } from '../utils/supabase/info';

/**
 * Ensayo (y video) de la demo BANOBRAS sobre el escenario `demo` de la precarga
 * (POST /devengo-normativo/seed/demo-gobierno o supabase/seed/demo_banobras_20260131.sql):
 *   A  INFRA-2025-002 (día 89, Etapa 2) → el cierre del 31-ene lo lleva a Etapa 3 (EVT_CR_TRASP_E3)
 *   A2 MUN-BULLET-003 (bullet, día 29)  → Etapa 3 al día 30
 *   B  APP-2025-004 (Etapa 3, pago sostenido 2/3) → el pago de su cuota lo rehabilitaría (EVT_CR_REHAB_E1)
 *
 * No consume la demo: muestra el pago de B sin aplicarlo y al final revierte el
 * cierre, así que los créditos quedan como estaban. Correr con --project=demo.
 */
const A = process.env.E2E_CREDITO_A ?? 'INFRA-2025-002';
const A2 = process.env.E2E_CREDITO_A2 ?? 'MUN-BULLET-003';
const B = process.env.E2E_CREDITO_B ?? 'APP-2025-004';
const FECHA = process.env.E2E_FECHA ?? '2026-01-31';
const SHOTS = process.env.E2E_SHOTS ?? 'test-results';

const pestana = (page: Page, nombre: string) => page.getByRole('button', { name: nombre, exact: true }).click();
const fila = (page: Page, texto: string) => page.locator('tr', { hasText: texto }).first();
const abrirModulo = async (page: Page) => {
  await page.getByRole('button', { name: 'Cierre Diario (EOD)', exact: true }).first().click();
  await f.esperarModulo(page);
};
/** Si la página se recargó y regresó a la pantalla de acceso, vuelve a entrar al módulo (los datos no cambian). */
const asegurarSesion = async (page: Page) => {
  if (!(await page.locator('input[type=password]').isVisible())) return;
  await f.login(page);
  await abrirModulo(page);
};
const operaciones = async (page: Page) => {
  await asegurarSesion(page);
  await pestana(page, 'Operaciones de crédito');
  await fila(page, A).waitFor({ timeout: 120_000 });
};

// Si el ensayo falla después del cierre, lo revierte para no consumir la demo.
test.afterEach(async ({ request }) => {
  const api = `https://${projectId}.supabase.co/functions/v1/devengo-normativo`;
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${publicAnonKey}` };
  const estado = await (await request.get(`${api}/eod/estado`, { headers })).json();
  if (estado.fecha_operativa > FECHA) await request.post(`${api}/eod/revertir`, { headers, data: {}, timeout: 300_000 });
});

test('Demo UAT BANOBRAS: Etapa 3 con un cierre y rehabilitación con un pago', async ({ page }) => {
  test.setTimeout(15 * 60 * 1000);
  await f.prepararVideo(page);

  await test.step('Créditos precargados', async () => {
    await f.login(page);
    await f.subtitulo(page, 'Guion UAT BANOBRAS: deterioro a Etapa 3 y rehabilitación por pago sostenido');
    await abrirModulo(page);
    await operaciones(page);
    await expect(fila(page, A)).toContainText('Etapa 2');
    await expect(fila(page, A)).toContainText('89 días de mora');
    await expect(fila(page, A2)).toContainText('29 días de mora');
    await expect(fila(page, B)).toContainText('Etapa 3');
    await expect(fila(page, B)).toContainText('OBSERVACION_PAGO_SOSTENIDO 2/3');
    await f.subtitulo(page, `${A}: Etapa 2, 89 días · ${A2}: bullet, 29 días · ${B}: Etapa 3, pago sostenido 2 de 3`);
    await fila(page, A).hover();
    await f.pausa(page, 3000);
    await fila(page, B).hover();
    await f.pausa(page, 3000);
    await page.screenshot({ path: `${SHOTS}/uat-1-precargados.png`, fullPage: true });
  });

  await test.step('Cierre diario: A cae a Etapa 3', async () => {
    await f.subtitulo(page, `1. Ejecutar el Cierre Diario del ${FECHA}: ${A} llega al día 90 y ${A2} al día 30`);
    await asegurarSesion(page);
    await pestana(page, 'Cierre diario (EOD)');
    const ejecutar = page.getByRole('button', { name: /Ejecutar Cierre Diario/ });
    await ejecutar.waitFor({ timeout: 120_000 });
    const permitir = page.getByLabel('Permitir UDI simulada');
    if (await permitir.isVisible()) await permitir.check();
    await f.pausa(page, 2000);
    await ejecutar.click();
    await expect(page.getByText(`Cierre del ${FECHA} ejecutado`).first()).toBeVisible({ timeout: 300_000 });
    const etapa3 = page.getByText(/Cayeron hoy en cartera vencida — Etapa 3 \(2\)/);
    await etapa3.scrollIntoViewIfNeeded();
    await f.subtitulo(page, 'EVT_CR_TRASP_E3: los dos créditos pasan a Etapa 3; la conciliación cuadra en $0.00');
    await f.pausa(page, 5000);
    await page.screenshot({ path: `${SHOTS}/uat-2-cierre.png`, fullPage: true });

    // Estimaciones preventivas: A pasa de PI 15 % (Etapa 2) a 100 % (Etapa 3).
    if (await page.locator('input[type=password]').isVisible()) {
      await asegurarSesion(page);
      await pestana(page, 'Cierre diario (EOD)');
    }
    const reservas = page.getByText('Estimaciones preventivas para riesgos crediticios');
    await reservas.scrollIntoViewIfNeeded();
    await expect(page.locator('tr', { hasText: A }).filter({ hasText: '100 %' }).first()).toBeVisible();
    await expect(page.getByText(/Constituye/).first()).toBeVisible();
    await f.subtitulo(page, 'EVT_CR_RESERVA: la reserva sube a PI 100 % × SP 45 % + 100 % del interés; 1399-01 cuadra con el auxiliar');
    await f.pausa(page, 6000);
    await page.screenshot({ path: `${SHOTS}/uat-2b-reservas.png`, fullPage: true });
  });

  await test.step('Operaciones: A en Etapa 3 y el pago de B listo', async () => {
    await operaciones(page);
    await expect(fila(page, A)).toContainText('Etapa 3');
    await expect(fila(page, A)).toContainText('90 días de mora');
    await expect(fila(page, A2)).toContainText('Etapa 3');
    await f.subtitulo(page, `${A} (90 días) y ${A2} (bullet, 30 días) ya en Etapa 3`);
    await fila(page, A).hover();
    await f.pausa(page, 3000);
    await f.subtitulo(page, `2. ${B}: el pago de la cuota del día completa el 3 de 3 y lo rehabilita a Etapa 1 (EVT_CR_REHAB_E1)`);
    await fila(page, B).getByRole('button', { name: 'Pagar exigible' }).click();
    await expect(page.getByText(/Pago ordinario/)).toBeVisible();
    await f.pausa(page, 5000);
    await page.screenshot({ path: `${SHOTS}/uat-3-pago-b.png`, fullPage: true });
    await f.subtitulo(page, 'En este video no se aplica el pago: se reserva para la demo en vivo');
    await f.pausa(page, 3000);
    await page.getByRole('button', { name: 'Cancelar' }).last().click();
  });

  await test.step('Revertir el cierre para conservar la demo', async () => {
    await f.subtitulo(page, '3. Revertir el cierre: los créditos regresan a su estado previo');
    await asegurarSesion(page);
    await pestana(page, 'Cierre diario (EOD)');
    await page.getByRole('button', { name: 'Revertir Último Cierre' }).click();
    await f.pausa(page, 2000);
    await page.getByRole('button', { name: 'Revertir', exact: true }).click();
    await expect(page.getByText(`Cierre del ${FECHA} revertido`).first()).toBeVisible({ timeout: 300_000 });
    await operaciones(page);
    await expect(fila(page, A)).toContainText('89 días de mora');
    await expect(fila(page, A2)).toContainText('29 días de mora');
    await expect(fila(page, B)).toContainText('OBSERVACION_PAGO_SOSTENIDO 2/3');
    await f.subtitulo(page, 'Demo intacta: los cuatro créditos siguen en punto de disparo');
    await f.pausa(page, 4000);
    await page.screenshot({ path: `${SHOTS}/uat-4-revertido.png`, fullPage: true });
  });
});
