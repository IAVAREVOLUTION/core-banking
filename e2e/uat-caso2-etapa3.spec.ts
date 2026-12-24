import { test, expect, request as pwRequest, type APIRequestContext, type Page } from '@playwright/test';
import * as f from './helpers/flujo';
import { projectId, publicAnonKey } from '../utils/supabase/info';

/**
 * Guion UAT — Caso 2: deterioro, Etapa 3 y rehabilitación por pago sostenido (UAT-C2-COMPER12).
 *
 * Preparación por API (antes de grabar): precarga `uat` con reinicio y los pasos del Caso 1
 * (cuota 1 de C1 y de C2 pagadas el 13-feb, liquidación de C1 el 14-feb).
 * El Caso 2 completo se hace en pantalla: cierres en lote, etapas, pólizas, reservas y pagos.
 *
 * BORRA el estado actual de los créditos UAT. Correr con --project=demo (lento, para video).
 * E2E_CORTO=1: los cierres de cada tanda, salvo el último, van por API sin grabarse
 * (video de ~15 min en vez de ~45); el último cierre de cada tanda sí se ve en pantalla.
 */
const CORTO = process.env.E2E_CORTO === '1';
const C2 = 'UAT-C2-COMPER12';
const API = `https://${projectId}.supabase.co/functions/v1/devengo-normativo`;
const HDR = { 'Content-Type': 'application/json', Authorization: `Bearer ${publicAnonKey}` };
const ID_C1 = 'b6000000-0000-4000-8000-000000000301';
const ID_C2 = 'b6000000-0000-4000-8000-000000000302';
const SHOTS = process.env.E2E_SHOTS ?? 'test-results/uat-caso2';

// ─── API (preparación) ──────────────────────────────────────────────────────
async function llamar(api: APIRequestContext, ruta: string, body?: unknown): Promise<any> {
  for (let intento = 0; ; intento++) {
    const r = body === undefined
      ? await api.get(`${API}${ruta}`, { headers: HDR, timeout: 290_000 })
      : await api.post(`${API}${ruta}`, { headers: HDR, data: body, timeout: 290_000 });
    if (r.ok()) return r.json();
    if (intento < 3 && [502, 503, 504, 546].includes(r.status())) { await new Promise(res => setTimeout(res, 5000)); continue; }
    throw new Error(`${ruta}: HTTP ${r.status()} ${(await r.text()).slice(0, 300)}`);
  }
}
async function cierresHasta(api: APIRequestContext, hasta: string) {
  for (;;) {
    const fo = (await llamar(api, '/eod/estado')).fecha_operativa;
    if (fo > hasta) return;
    await llamar(api, '/eod/ejecutar', { fecha: fo, permitir_udi_mock: true });
  }
}
async function pagarExigible(api: APIRequestContext, id: string, referencia: string) {
  const c = (await llamar(api, '/creditos')).creditos.find((x: any) => x.credito_id === id);
  await llamar(api, '/pago-ordinario', {
    credito_id: id, fecha: c.fecha_valor, capital: c.exigible.capital, interes: c.exigible.interes,
    iva_interes: c.exigible.iva, referencia,
  });
}

test.beforeAll(async () => {
  test.setTimeout(30 * 60 * 1000);
  const api = await pwRequest.newContext();
  let s = await llamar(api, '/seed/demo-gobierno', { escenario: 'uat', reiniciar: true });
  while (s && s.completo === false) s = await llamar(api, '/seed/demo-gobierno', { escenario: 'uat' });
  await cierresHasta(api, '2026-02-13');
  await pagarExigible(api, ID_C1, 'UAT 1.3 cuota 1');
  await pagarExigible(api, ID_C2, 'UAT 1.3b cuota 1');
  await cierresHasta(api, '2026-02-14');
  await llamar(api, '/prepago', { credito_id: ID_C1, fecha: '2026-02-14', referencia: 'UAT 1.4 liquidación' });
  await api.dispose();
});

// ─── Pantalla ───────────────────────────────────────────────────────────────
const pestana = (page: Page, nombre: string) => page.getByRole('button', { name: nombre, exact: true }).first().click();
const fila = (page: Page) => page.locator('tr', { hasText: C2 }).first();
let n = 0;
const foto = (page: Page, nombre: string) => page.screenshot({ path: `${SHOTS}/${String(++n).padStart(2, '0')}-${nombre}.png`, fullPage: true });

async function abrirModulo(page: Page) {
  await page.getByRole('button', { name: 'Cierre Diario (EOD)', exact: true }).first().click();
  await f.esperarModulo(page);
}
async function asegurarSesion(page: Page) {
  if (!(await page.locator('input[type=password]').isVisible())) return;
  await f.login(page);
  await abrirModulo(page);
}
async function irEOD(page: Page) {
  await asegurarSesion(page);
  await pestana(page, 'Cierre diario (EOD)');
  await page.getByRole('button', { name: /Ejecutar Cierre Diario/ }).waitFor({ timeout: 120_000 });
  const permitir = page.getByLabel('Permitir UDI simulada');
  if (await permitir.isVisible() && !(await permitir.isChecked())) await permitir.check();
}
async function operaciones(page: Page) {
  await asegurarSesion(page);
  await pestana(page, 'Operaciones de crédito');
  await fila(page).waitFor({ timeout: 120_000 });
  await fila(page).scrollIntoViewIfNeeded();
  await fila(page).hover();
}
/** Cierres consecutivos con el control "Ejecutar cierres hasta" (se ve el avance en pantalla). */
const diaAnterior = (iso: string) => new Date(Date.parse(`${iso}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
async function cierresEnPantalla(page: Page, hasta: string, texto: string) {
  await irEOD(page);
  await f.subtitulo(page, texto);
  if (CORTO) {
    await f.subtitulo(page, `${texto} — los cierres intermedios se ejecutan en lote (por API) y el del ${hasta} en pantalla`);
    const api = await pwRequest.newContext();
    await cierresHasta(api, diaAnterior(hasta));
    await api.dispose();
    await page.reload();
    await page.waitForLoadState('domcontentloaded');
    const pideLogin = await page.locator('input[type=password]').waitFor({ timeout: 15_000 }).then(() => true, () => false);
    if (pideLogin) await f.login(page);
    await abrirModulo(page);
    await irEOD(page);
  }
  const campo = page.getByLabel('Ejecutar cierres hasta');
  await campo.scrollIntoViewIfNeeded();
  await campo.fill(hasta);
  await f.pausa(page, 1500);
  await page.getByRole('button', { name: 'Ejecutar cierres hasta', exact: true }).click();
  await expect(page.getByText(/cierres ejecutados/).first()).toBeVisible({ timeout: 60 * 60 * 1000 });
  await expect(page.getByText(/Se detuvo en el cierre/)).toHaveCount(0);
  await semaforoVerde(page);
}
/** Un solo cierre con el botón principal. */
async function unCierre(page: Page, fecha: string, texto: string) {
  await irEOD(page);
  await f.subtitulo(page, texto);
  await f.pausa(page, 1500);
  await page.getByRole('button', { name: /Ejecutar Cierre Diario/ }).click();
  await expect(page.getByText(`Cierre del ${fecha} ejecutado`).first()).toBeVisible({ timeout: 300_000 });
  await semaforoVerde(page);
}
async function semaforoVerde(page: Page) {
  const s = page.getByText(/Saldo Auxiliar = Saldo Contabilidad/).first();
  await expect(s).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText(/Diferencia \$0\.00/).first()).toBeVisible();
}
/** Muestra una póliza del Panel Contable (del cierre o en línea). */
async function verPoliza(page: Page, evento: string, texto: string) {
  const panel = page.getByText('Panel Contable — Pólizas del cierre y en línea');
  await panel.scrollIntoViewIfNeeded();
  const p = page.getByText(evento, { exact: true }).first();
  await expect(p).toBeVisible({ timeout: 60_000 });
  await p.scrollIntoViewIfNeeded();
  await p.hover();
  await f.subtitulo(page, texto);
  await f.pausa(page, 4500);
}
async function verReserva(page: Page, pi: string, texto: string) {
  const r = page.getByText('Estimaciones preventivas para riesgos crediticios');
  await r.scrollIntoViewIfNeeded();
  const renglon = page.locator('tr', { hasText: C2 }).filter({ hasText: pi }).first();
  await expect(renglon).toBeVisible({ timeout: 60_000 });
  await renglon.scrollIntoViewIfNeeded();
  await renglon.hover();
  await f.subtitulo(page, texto);
  await f.pausa(page, 4500);
}
async function estadoC2(page: Page, esperado: (string | RegExp)[], texto: string) {
  await operaciones(page);
  for (const e of esperado) await expect(fila(page)).toContainText(e);
  await f.subtitulo(page, texto);
  await f.pausa(page, 4500);
}
/** Pagar exigible desde Operaciones de crédito; `fraccion` < 1 cambia los tres montos. */
async function pagar(page: Page, texto: string, fraccion = 1) {
  await operaciones(page);
  await f.subtitulo(page, texto);
  await fila(page).getByRole('button', { name: 'Pagar exigible' }).click();
  const modal = page.locator('div.fixed.inset-0').last();
  await expect(page.getByText(`Pago ordinario · ${C2}`)).toBeVisible();
  await f.pausa(page, 2500);
  if (fraccion < 1) {
    for (const input of await modal.locator('input[type=number]').all()) {
      const v = Number(await input.inputValue());
      await input.fill((Math.round(v * fraccion * 100) / 100).toFixed(2));
      await f.pausa(page, 1000);
    }
    await f.pausa(page, 2500);
  }
  await page.getByRole('button', { name: 'Aplicar pago' }).click();
  await expect(page.getByText(/aplicado/).first()).toBeVisible({ timeout: 300_000 });
  await f.pausa(page, 3500);
}

test('Guion UAT Caso 2: Etapa 2, Etapa 3 y rehabilitación por pago sostenido', async ({ page }) => {
  test.setTimeout(3 * 60 * 60 * 1000);
  await f.prepararVideo(page);

  await test.step('Punto de partida', async () => {
    await f.login(page);
    await f.subtitulo(page, `Caso 2 — ${C2}: deterioro, Etapa 3 y rehabilitación por pago sostenido`);
    await abrirModulo(page);
    await estadoC2(page, ['Etapa 1', '2026-02-14'],
      'Punto de partida: cuota 1 pagada el 13-feb (paso 1.3b), fecha valor 14-feb, Etapa 1. No se paga hasta el 12-jun');
    await foto(page, 'inicio');
  });

  await test.step('2.1 Exigible', async () => {
    await cierresEnPantalla(page, '2026-03-13', '2.1 Cierres del 15-feb al 13-mar: el 13-mar vence la cuota 2 y no se paga');
    await unCierre(page, '2026-03-14', '2.1 Cierre del 14-mar');
    await verPoliza(page, 'EVT_CR_EXIGIBLE', '2.1 EVT_CR_EXIGIBLE: la cuota 2 pasa a exigible (1301-01 → 1301-04)');
    await foto(page, 'exigible');
    await estadoC2(page, ['Etapa 1', '1 días de mora'], '2.1 Al 14-mar: 1 día de atraso, sigue en Etapa 1');
    await foto(page, 'dia-1');
  });

  await test.step('2.2 Etapa 2', async () => {
    await cierresEnPantalla(page, '2026-04-11', '2.2 Cierres hasta el 11-abr');
    await estadoC2(page, ['Etapa 1', '29 días de mora'], '2.2 Al 11-abr: 29 días de atraso, todavía Etapa 1');
    await unCierre(page, '2026-04-12', '2.2 Cierre del 12-abr: día 30 de atraso');
    await verPoliza(page, 'EVT_CR_TRASP_E2', '2.2 EVT_CR_TRASP_E2: traspaso a Etapa 2 (1301 → 1302)');
    await verPoliza(page, 'EVT_CR_RESERVA', '2.2 EVT_CR_RESERVA: la reserva se ajusta por el cambio de etapa');
    await verReserva(page, '15 %', '2.2 La reserva sube de PI 2 % a PI 15 %');
    await foto(page, 'etapa2');
    await estadoC2(page, ['Etapa 2', '30 días de mora'], '2.2 Al 12-abr: 30 días → Etapa 2');
  });

  await test.step('2.3 Etapa 3', async () => {
    await cierresEnPantalla(page, '2026-06-10', '2.3 Cierres hasta el 10-jun');
    await estadoC2(page, ['Etapa 2', '89 días de mora'], '2.3 Al 10-jun: 89 días, sigue en Etapa 2');
    await unCierre(page, '2026-06-11', '2.3 Cierre del 11-jun: día 90 de atraso');
    await verPoliza(page, 'EVT_CR_TRASP_E3', '2.3 EVT_CR_TRASP_E3: capital, intereses e IVA devengados a 1303');
    await verReserva(page, '100 %', '2.3 Reserva al 100 % en Etapa 3');
    await estadoC2(page, ['Etapa 3', 'VENCIDA', '90 días de mora'], '2.3 Al 11-jun: 90 días → Etapa 3, sub-estatus VENCIDA');
    await foto(page, 'etapa3');
    await unCierre(page, '2026-06-12', '2.3 Cierre del 12-jun: el devengo ya no va a resultados');
    await verPoliza(page, 'EVT_CR_DEV_E3_ORD', '2.3 EVT_CR_DEV_E3_ORD: el interés del día se registra en cuentas de orden (7101)');
    await foto(page, 'cuentas-orden');
  });

  await test.step('2.4A Regularización', async () => {
    await pagar(page, '2.4A 12-jun: Pagar exigible — cuotas 2, 3 y 4 completas');
    await estadoC2(page, ['Etapa 3', 'OBSERVACION_PAGO_SOSTENIDO 0/3'],
      '2.4A Al corriente: sigue en Etapa 3, sub-estatus OBSERVACIÓN DE PAGO SOSTENIDO, contador 0/3');
    await irEOD(page);
    await verPoliza(page, 'EVT_CR_PAGO_E3', '2.4A EVT_CR_PAGO_E3: cobro en Etapa 3 (póliza en línea)');
    await foto(page, 'regulariza');
  });

  await test.step('2.4B Pagos 1 y 2', async () => {
    await unCierre(page, '2026-06-13', '2.4B Cierre del 13-jun: vence la cuota 5');
    await pagar(page, '2.4B Pagar la cuota 5 completa');
    await estadoC2(page, ['Etapa 3', 'OBSERVACION_PAGO_SOSTENIDO 1/3'], '2.4B Contador 1/3, sigue en Etapa 3');
    await cierresEnPantalla(page, '2026-07-13', '2.4B Cierres hasta el 13-jul: vence la cuota 6');
    await pagar(page, '2.4B Pagar la cuota 6 completa');
    await estadoC2(page, ['Etapa 3', 'OBSERVACION_PAGO_SOSTENIDO 2/3'], '2.4B Contador 2/3, sigue en Etapa 3');
    await foto(page, 'contador-2');
  });

  await test.step('2.4C Prueba negativa', async () => {
    await cierresEnPantalla(page, '2026-08-13', '2.4C Cierres hasta el 13-ago: vence la cuota 7');
    await pagar(page, '2.4C Pagar exigible cambiando los tres montos al 90 %', 0.9);
    await estadoC2(page, ['Etapa 3', 'VENCIDA'], '2.4C El pago parcial reinicia la cuenta: contador 0, sub-estatus VENCIDA');
    await foto(page, 'pago-90');
  });

  await test.step('2.4D Rehabilitación', async () => {
    await cierresEnPantalla(page, '2026-08-20', '2.4D Cierres hasta el 20-ago');
    await pagar(page, '2.4D Pagar el 10 % restante de la cuota 7');
    await estadoC2(page, ['Etapa 3', 'OBSERVACION_PAGO_SOSTENIDO 0/3'], '2.4D 20-ago: regresa a observación, contador 0/3');
    await cierresEnPantalla(page, '2026-09-13', '2.4D Cierres hasta el 13-sep: vence la cuota 8');
    await pagar(page, '2.4D Pagar la cuota 8');
    await estadoC2(page, ['OBSERVACION_PAGO_SOSTENIDO 1/3'], '2.4D 13-sep: contador 1/3');
    await cierresEnPantalla(page, '2026-10-13', '2.4D Cierres hasta el 13-oct: vence la cuota 9');
    await pagar(page, '2.4D Pagar la cuota 9');
    await estadoC2(page, ['Etapa 3', 'OBSERVACION_PAGO_SOSTENIDO 2/3'], '2.4D 13-oct: contador 2/3, todavía Etapa 3');
    await cierresEnPantalla(page, '2026-11-13', '2.4D Cierres hasta el 13-nov: vence la cuota 10');
    await pagar(page, '2.4D Pagar la cuota 10: tercer pago sostenido');
    await estadoC2(page, ['Etapa 1'], '2.4D 13-nov: Etapa 1 NORMAL');
    await foto(page, 'rehabilitado');
    await irEOD(page);
    await verPoliza(page, 'EVT_CR_REHAB_E1', '2.4D EVT_CR_REHAB_E1: 1303 → 1301 y lo de cuentas de orden vuelve a balance');
    await verReserva(page, '2 %', '2.4D La reserva baja a PI 2 %');
    await semaforoVerde(page);
    await page.getByText(/Saldo Auxiliar = Saldo Contabilidad/).first().scrollIntoViewIfNeeded();
    await f.subtitulo(page, 'Criterio de aceptación: semáforo verde en cada cierre; etapas en los días 30 y 90; el pago del 90 % no cuenta');
    await f.pausa(page, 6000);
    await foto(page, 'final');
  });
});
