/**
 * Cierre Diario → Operaciones de crédito → clic en la Cuenta → detalle del crédito en
 * Cartera Banca de Desarrollo, con la banda del devengo y sus operaciones en Default.
 * Sólo lectura: abre el modal de pago y lo cancela. Requiere un crédito con exigible
 * (escenario demo: INFRA-2025-002).
 */
import { test, expect, type Page } from '@playwright/test';
import * as f from './helpers/flujo';

const CUENTA = process.env.E2E_CUENTA ?? 'INFRA-2025-002';
const SHOTS = 'test-results/operaciones-a-cartera';
const pestana = (page: Page, nombre: string) => page.getByRole('button', { name: nombre, exact: true }).first().click();

test('la cuenta de Operaciones de crédito abre el crédito en Cartera con su banda del devengo', async ({ page }) => {
  test.setTimeout(240_000);
  await f.login(page);
  await pestana(page, 'Cierre Diario (EOD)');
  await f.esperarModulo(page);
  await pestana(page, 'Operaciones de crédito');

  const fila = page.locator('tr', { hasText: CUENTA }).first();
  const saldo = (await fila.locator('td').nth(3).innerText()).trim();
  await fila.getByRole('button', { name: CUENTA }).click();

  // Detalle en Cartera, pestaña Default.
  await expect(page.getByText(`DEMO-GOB-${CUENTA}`).first()).toBeVisible({ timeout: 60_000 });
  const banda = page.getByText('Situación en el devengo normativo (Cierre Diario)').locator('../..');
  await expect(banda.getByText(saldo)).toBeVisible({ timeout: 60_000 });
  for (const b of ['Pagar exigible', 'Liquidar (prepago)', 'Reestructurar']) {
    await expect(banda.getByRole('button', { name: b })).toBeVisible();
  }
  await banda.screenshot({ path: `${SHOTS}/1-banda-default.png` });

  // El modal es el mismo de Operaciones de crédito; se cancela sin aplicar.
  await banda.getByRole('button', { name: 'Pagar exigible' }).click();
  await expect(page.getByText(`Pago ordinario · ${CUENTA}`)).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/2-modal-pago.png` });
  await page.getByRole('button', { name: 'Cancelar' }).click();
  await expect(page.getByText(`Pago ordinario · ${CUENTA}`)).toBeHidden();
});
