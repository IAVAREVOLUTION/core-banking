import { test, expect, type Page } from '@playwright/test';
import * as f from './helpers/flujo';

/**
 * Devengo normativo de punta a punta, desde las pantallas reales:
 *   Cierre Diario → Originación en devengo (desde la solicitud)
 *   Cierre Diario → Ejecutar el cierre (la cuota vencida pasa a exigible)
 *   Cobranza → Aplicar Pago del aviso → el puente lo cobra en el devengo
 *   Cierre Diario → Operaciones de crédito (sin exigible, liquidado)
 *
 * Escribe en la base real. Variables:
 *   E2E_SOLICITUD  no. de solicitud a originar (default BAN-DIGITAL-20261012-000004)
 *   E2E_AVISO      no. de documento del aviso a pagar en Cobranza (default FAC-MV5UO56U)
 *   E2E_DESEMBOLSO fecha de desembolso que debe proponer la pantalla (default 2026-10-10)
 *   E2E_EXIGIBLE   monto exigible esperado en Operaciones (default $102,320,000.00)
 */
const SOLICITUD = process.env.E2E_SOLICITUD ?? 'BAN-DIGITAL-20261012-000004';
const AVISO = process.env.E2E_AVISO ?? 'FAC-MV5UO56U';
const DESEMBOLSO = process.env.E2E_DESEMBOLSO ?? '2026-10-10';
const EXIGIBLE = process.env.E2E_EXIGIBLE ?? '$102,320,000.00';
const SHOTS = process.env.E2E_SHOTS ?? 'test-results';

const modulo = async (page: Page, nombre: string) => {
  await page.getByRole('button', { name: nombre, exact: true }).first().click();
  await f.esperarModulo(page);
};
const pestana = (page: Page, nombre: string) => page.getByRole('button', { name: nombre, exact: true }).click();
const toast = (page: Page, texto: string | RegExp) => page.getByText(texto).first();

test('Devengo normativo: originación → cierre → pago en Cobranza', async ({ page }) => {
  test.setTimeout(15 * 60 * 1000);
  await f.prepararVideo(page);

  await test.step('Login', async () => {
    await f.login(page);
    await f.subtitulo(page, 'Devengo normativo de punta a punta');
  });

  await test.step('Originación en devengo', async () => {
    await f.subtitulo(page, `1. Originar ${SOLICITUD} desde su solicitud`);
    await modulo(page, 'Cierre Diario (EOD)');
    await pestana(page, 'Originación en devengo');
    const fila = page.locator('tr', { hasText: SOLICITUD }).first();
    await fila.waitFor({ timeout: 120_000 });
    await fila.getByRole('button', { name: 'Revisar' }).click();
    await page.getByRole('button', { name: /Originar en devengo/ }).waitFor({ timeout: 120_000 });
    await expect(page.locator('input[type=date]').first()).toHaveValue(DESEMBOLSO);   // un periodo (de la solicitud) antes del primer pago
    await page.screenshot({ path: `${SHOTS}/1-propuesta.png`, fullPage: true });
    await page.getByRole('button', { name: /Originar en devengo/ }).click();
    await expect(toast(page, 'Crédito originado en devengo')).toBeVisible({ timeout: 120_000 });
  });

  await test.step('Cierre diario', async () => {
    await f.subtitulo(page, '2. Cierre diario: la cuota vencida pasa a exigible');
    await pestana(page, 'Cierre diario (EOD)');
    await page.getByRole('button', { name: /Ejecutar Cierre Diario/ }).waitFor({ timeout: 120_000 });
    const cargarUdi = page.getByRole('button', { name: 'Cargar UDI simulada del día' });
    if (await cargarUdi.isVisible()) {
      await cargarUdi.click();
      await expect(toast(page, 'UDI simulada cargada')).toBeVisible({ timeout: 60_000 });
    }
    const permitir = page.getByLabel('Permitir UDI simulada');
    if (await permitir.isVisible()) await permitir.check();
    await page.getByRole('button', { name: /Ejecutar Cierre Diario/ }).click();
    await expect(toast(page, /Cierre del .* ejecutado/)).toBeVisible({ timeout: 300_000 });
    await page.screenshot({ path: `${SHOTS}/2-cierre.png`, fullPage: true });

    await pestana(page, 'Operaciones de crédito');
    await expect(page.getByText(EXIGIBLE).first()).toBeVisible({ timeout: 120_000 });   // exigible
    await page.screenshot({ path: `${SHOTS}/3-operaciones-antes.png`, fullPage: true });
  });

  await test.step('Pago en Cobranza', async () => {
    await f.subtitulo(page, `3. Cobranza: Aplicar Pago del aviso ${AVISO}`);
    await modulo(page, 'Cobranza');
    await page.getByPlaceholder(/Buscar por No. Documento/).fill(AVISO);
    const fila = page.locator('tr', { hasText: AVISO }).first();
    await fila.waitFor({ timeout: 120_000 });
    await fila.getByText('Editar').click();
    await page.getByRole('button', { name: /Aplicar Pago/ }).click();
    await expect(toast(page, 'Pago aplicado exitosamente')).toBeVisible({ timeout: 120_000 });
    await expect(toast(page, 'Pago cobrado también en el devengo normativo')).toBeVisible({ timeout: 120_000 });
    await page.screenshot({ path: `${SHOTS}/4-cobranza.png`, fullPage: true });
  });

  await test.step('Resultado en el devengo', async () => {
    await f.subtitulo(page, '4. Operaciones de crédito: el pago llegó al devengo');
    await modulo(page, 'Cierre Diario (EOD)');
    await pestana(page, 'Operaciones de crédito');
    await page.waitForTimeout(5000);
    await expect(page.getByText('Pagos de Cartera pendientes')).toHaveCount(0);
    await expect(page.getByText(EXIGIBLE)).toHaveCount(0);            // ya no hay exigible
    await expect(page.getByText('LIQUIDADO').first()).toBeVisible();   // la última cuota liquidó el crédito
    await page.screenshot({ path: `${SHOTS}/5-operaciones-despues.png`, fullPage: true });
  });
});
