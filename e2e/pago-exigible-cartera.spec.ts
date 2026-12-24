import { test, expect, type Page } from '@playwright/test';
import * as f from './helpers/flujo';

/**
 * PROMPT 1.4 — Cierre Diario → Operaciones de crédito → "Pagar exigible" y su reflejo:
 *   Panel Contable del cierre y en línea (póliza del pago),
 *   Cartera Banca de Desarrollo (Avisos Pagados, Amortizaciones Pagadas, Aplicación de Pagos,
 *   Movimientos, Generación Contable) y Personas (cuenta EJE: abono del pago y cargo
 *   "Pago de Crédito <crédito>").
 * Aplica un pago real: correr sobre el escenario demo recién precargado (INFRA-2025-002 con exigible).
 */
const CREDITO = process.env.E2E_CREDITO ?? 'INFRA-2025-002';
const SHOTS = process.env.E2E_SHOTS ?? 'test-results/pago-exigible-cartera';

const menu = (page: Page, nombre: string) => page.getByRole('button', { name: nombre, exact: true }).first();
const tab = (page: Page, nombre: string) => page.getByRole('main').getByRole('button', { name: nombre, exact: true }).first();
const foto = (page: Page, nombre: string) => page.screenshot({ path: `${SHOTS}/${nombre}.png`, fullPage: true });

test('Pagar exigible → avisos, amortizaciones, pagos, cuenta EJE y pólizas', async ({ page }) => {
  test.setTimeout(10 * 60 * 1000);
  await f.login(page);
  await menu(page, 'Cierre Diario (EOD)').click();
  await f.esperarModulo(page);

  // E2E_SIN_PAGO=1 revisa el reflejo de un pago ya aplicado (E2E_TOTAL = su total, p. ej. $417,614.63).
  let total = process.env.E2E_TOTAL ?? '';
  if (process.env.E2E_SIN_PAGO !== '1') await test.step('Operaciones de crédito → Pagar exigible', async () => {
    await menu(page, 'Operaciones de crédito').click();
    const fila = page.locator('tr', { hasText: CREDITO }).first();
    await fila.waitFor({ timeout: 120_000 });
    await fila.getByRole('button', { name: 'Pagar exigible' }).click();
    total = (await page.getByText(/^Total \$/).innerText()).replace('Total ', '').trim();
    await foto(page, '1-modal-pago');
    await page.getByRole('button', { name: 'Aplicar pago' }).click();
    await expect(page.getByText(/Cartera: .* aplicados a \d+ aviso/).first()).toBeVisible({ timeout: 120_000 });
    await expect(page.getByText(/cuenta EJE: abono y cargo/).first()).toBeVisible();
    await foto(page, '2-pago-aplicado');
  });

  await test.step('Panel Contable — póliza del pago en línea', async () => {
    await menu(page, 'Cierre diario (EOD)').click();
    await expect(page.getByText(/EVT_CR_PAGO/).first()).toBeVisible({ timeout: 120_000 });
    await page.getByText(/EVT_CR_PAGO/).first().scrollIntoViewIfNeeded();
    await foto(page, '3-panel-contable');
  });

  await test.step('Cartera Banca de Desarrollo del crédito', async () => {
    await menu(page, 'Operaciones de crédito').click();
    const fila = page.locator('tr', { hasText: CREDITO }).first();
    await fila.waitFor({ timeout: 120_000 });
    await fila.getByRole('button', { name: CREDITO }).click();
    await expect(page.getByText(`DEMO-GOB-${CREDITO}`).first()).toBeVisible({ timeout: 120_000 });

    const pestanas: [string, RegExp | string][] = [
      ['Avisos de Vencimiento', 'Pagada'],
      ['Amortizaciones', 'Pagada'],
      // Formulario de pagos nuevos: sólo queda pendiente el aviso de la cuota 4 (por vencer).
      ['Aplicación de Pagos', /no tiene avisos pendientes de pago/i], // el aviso de la cuota siguiente se emite al vencer
      ['Movimientos', /Pago de Crédito — cuotas 1, 2, 3/],
      ['Generación Contable', /EVT_CR_PAGO/],
    ];
    for (const [i, [nombre, texto]] of pestanas.entries()) {
      await tab(page, nombre).click();
      await expect(page.getByText(texto).first()).toBeVisible({ timeout: 60_000 });
      await f.pausa(page, 800);
      await foto(page, `4-${i + 1}-${nombre.replace(/\s+/g, '_')}`);
    }
  });

  await test.step('Pólizas Contables', async () => {
    await menu(page, 'Pólizas Contables').click();
    await f.esperarModulo(page);
    await expect(page.getByText(/EVT_CR_PAGO/).first()).toBeVisible({ timeout: 120_000 });
    await foto(page, '5-polizas-contables');
  });

  await test.step('Personas: cuenta EJE — abono del pago y cargo "Pago de Crédito"', async () => {
    await menu(page, 'Personas').click();
    await f.esperarModulo(page);
    await page.getByRole('button', { name: 'Lista de Interlocutores Comerciales' }).click();
    await page.getByPlaceholder(/Buscar por nombre, CURP/).fill('Demo CNBV');
    const fila = page.locator('tr', { hasText: 'Demo CNBV B-6' }).first();
    await fila.waitFor({ timeout: 120_000 });
    await fila.getByRole('button', { name: 'Ver', exact: true }).click();
    await tab(page, 'Movimientos').click();
    await expect(page.getByText(`Pago referenciado — crédito ${CREDITO}`).first()).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText(`Pago de Crédito ${CREDITO}`).first()).toBeVisible();
    // La tabla escribe "$ 417,614.63" (con espacio): se busca la cifra.
    await expect(page.getByText(total.replace(/[$\s]/g, '')).first()).toBeVisible();
    await foto(page, '6-movimientos-eje');
  });
});
