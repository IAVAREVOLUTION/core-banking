import { test, expect, type Page } from '@playwright/test';
import * as f from './helpers/flujo';

/**
 * Precarga del escenario `demo` desde Cierre Diario (EOD) y su reflejo en Cartera Banca
 * de Desarrollo (Default, Amortizaciones, Avisos, Aplicación de Pagos, Movimientos,
 * Estado de Cuenta, Generación Contable) y en Personas (cuenta EJE y sus movimientos).
 * Reinicia el módulo de devengo: sólo para ambientes de prueba y demo.
 */
const CREDITO = process.env.E2E_CREDITO ?? 'APP-2025-004';
const CLIENTE = 'Gobierno del Estado — Demo CNBV B-6';
const SHOTS = process.env.E2E_SHOTS ?? 'test-results/precarga-cartera';

const menu = (page: Page, nombre: string) => page.getByRole('button', { name: nombre, exact: true }).first();
/** Pestaña dentro del área de trabajo (el menú superior tiene módulos con el mismo nombre). */
const tab = (page: Page, nombre: string) => page.getByRole('main').getByRole('button', { name: nombre, exact: true }).first();
const foto = (page: Page, nombre: string) => page.screenshot({ path: `${SHOTS}/${nombre}.png`, fullPage: true });

test('Precarga demo → Cartera Banca de Desarrollo y cuenta EJE', async ({ page }) => {
  test.setTimeout(20 * 60 * 1000);
  await f.prepararVideo(page);
  await f.login(page);

  // E2E_SIN_PRECARGA=1 revisa Cartera y Personas sobre la precarga ya hecha (la precarga tarda varios minutos).
  if (process.env.E2E_SIN_PRECARGA !== '1') await test.step('Precargar escenario demo desde Cierre Diario', async () => {
    await menu(page, 'Cierre Diario (EOD)').click();
    await f.esperarModulo(page);
    await page.getByRole('button', { name: /Precargar escenario/ }).click();
    await page.locator('label', { hasText: 'Fecha operativa 2026-01-31' }).first().click();
    await page.getByRole('button', { name: 'Borrar y precargar' }).click();
    await expect(page.getByText(/Escenario precargado/)).toBeVisible({ timeout: 15 * 60 * 1000 });
    await expect(page.getByText(/24 estados de cuenta/)).toBeVisible();
    await foto(page, '0-precarga');
  });

  await test.step('Cartera Banca de Desarrollo', async () => {
    await menu(page, 'Cartera Banca de Desarrollo').click();
    await f.esperarModulo(page);
    await page.getByRole('button', { name: 'Lista de Créditos' }).click();
    // La lista abre en "Créditos Personales": los créditos de la precarga son de la sublínea gubernamental.
    await page.locator('select', { has: page.locator('option', { hasText: 'Crédito Gubernamental' }) }).first()
      .selectOption({ label: 'Crédito Gubernamental' });
    await page.getByPlaceholder(/Buscar por No\. Sol/).fill('DEMO-GOB');
    const fila = page.locator('tr', { hasText: `DEMO-GOB-${CREDITO}` }).first();
    await fila.waitFor({ timeout: 120_000 });
    await expect(fila).toContainText(CLIENTE);
    await foto(page, '1-lista');
    await fila.getByRole('button', { name: 'Ver', exact: true }).click();

    const pestanas: [string, RegExp | string][] = [
      ['Default', 'Crédito Infraestructura Largo Plazo'],
      ['Amortizaciones', 'Pagada'],
      ['Avisos de Vencimiento', `AV-${CREDITO}-13`],
      ['Aplicación de Pagos', `AV-${CREDITO}-13`],
      ['Movimientos', 'Disposición del crédito'],
      ['Estado de Cuenta', /EstadoCuenta_|30\/01\/2026/],
      ['Generación Contable', 'Póliza generada'],
    ];
    for (const [i, [nombre, texto]] of pestanas.entries()) {
      await tab(page, nombre).click();
      await expect(page.getByText(texto).first()).toBeVisible({ timeout: 60_000 });
      await f.pausa(page, 800);
      await foto(page, `2-${i + 1}-${nombre.replace(/\s+/g, '_')}`);
    }
  });

  await test.step('Personas: cuenta EJE y sus movimientos', async () => {
    await menu(page, 'Personas').click();
    await f.esperarModulo(page);
    await page.getByRole('button', { name: 'Lista de Interlocutores Comerciales' }).click();
    await page.getByPlaceholder(/Buscar por nombre, CURP/).fill('Demo CNBV');
    const fila = page.locator('tr', { hasText: 'Demo CNBV B-6' }).first();
    await fila.waitFor({ timeout: 120_000 });
    await fila.getByRole('button', { name: 'Ver', exact: true }).click();
    await tab(page, 'Cuentas de Ahorro').click();
    await expect(page.getByText('0147000000000020').first()).toBeVisible({ timeout: 60_000 });
    await foto(page, '3-1-cuentas-ahorro');
    await tab(page, 'Movimientos').click();
    await expect(page.getByText(/Depósito inicial/).first()).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText(/Saldo:\s*\$\s*21,714,714\.67/).first()).toBeVisible();
    await foto(page, '3-2-movimientos-eje');
  });
});
