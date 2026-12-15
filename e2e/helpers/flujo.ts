import type { Page, Locator } from '@playwright/test';

/**
 * Pasos reutilizables del flujo de Banca de Desarrollo (Garantía Financiera 2o Piso).
 * Los selectores siguen las etiquetas visibles de la UI: si cambia un texto en
 * pantalla, se ajusta aquí.
 */

export const DEMO = process.env.E2E_DEMO === '1';
export const DOCS_DIR = process.env.E2E_DOCS_DIR || 'C:/Users/CSolanoE/Downloads/Garantía Financiera 2o Piso';
const USUARIO = process.env.E2E_USER || 'admin';
const PASSWORD = process.env.E2E_PASSWORD || 'Test-123';

/** Partes relacionadas del Emisor que alimentan la Estructura Operativa (deben existir en Personas). */
export const FIDUCIARIA = 'Banco J.P. Morgan S.A';
export const REPRESENTANTE_COMUN = 'Monex Casa de Bolsa';

/** Requisitos de KM Digital por fase: [Tipo de Documento en el combo, archivo bajo DOCS_DIR]. */
export const DOCS_POR_FASE: Record<number, [string, string][]> = {
  1: [
    ['Título de Concesión', 'REQUISITOS PDF FASE 1/Requisito_1.0_Titulo_de_Concesion.pdf'],
    ['Borrador Contrato de Fideicomiso', 'REQUISITOS PDF FASE 1/Requisito_4.0_Borrador_Contrato_Fideicomiso.pdf'],
    ['Acta Constitutiva y Poderes', 'REQUISITOS PDF FASE 1/Requisito_6.0_Acta_Constitutiva_y_Poderes.pdf'],
    ['Identificación Fiduciario y Representante', 'REQUISITOS PDF FASE 1/Requisito_7.0_Cedula_Identificacion_Banco_Fiduciario.pdf'],
  ],
  2: [
    ['Modelo Financiero Auditado', 'REQUISITOS PDF FASE 2/REQUISITO_1_Modelo_Financiero_Dinamico_Auditado.pdf'],
    ['Estudio de Aforo Actualizado', 'REQUISITOS PDF FASE 2/REQUISITO_2_Estudio_de_Aforo_Trafico_y_Demanda.pdf'],
    ['Estudio Fondo de Reserva', 'REQUISITOS PDF FASE 2/REQUISITO_3_Estudio_y_Reglas_Fondo_de_Reserva.pdf'],
    ['Certificación de Prelación y Apoyos', 'REQUISITOS PDF FASE 2/REQUISITO_4_Certificacion_Prelacion_y_Apoyos_Financieros.pdf'],
  ],
  // Los de "REQUISITOS AUTOMATICOS" (Acta CPC, Certificado de Cupo) los genera el sistema al emitir el Oficio CIC.
  3: [
    ['Evaluación de Exposición GPO', 'REQUISITOS PDF FASE 3/REQUISITOS/Evaluacion_Exposicion_Estructura_GPO.pdf'],
    ['Opinión Legal Estructura Bursátil', 'REQUISITOS PDF FASE 3/REQUISITOS/Opinion_Legal_Estructura_Bursatil.pdf'],
    ['Matriz Sensibilidad de Flujos', 'REQUISITOS PDF FASE 3/REQUISITOS/Requisito_2_0_Matriz_Sensibilidad_Flujos.pdf'],
    ['Carta Oferta de Comisiones', 'REQUISITOS PDF FASE 3/REQUISITOS/Propuesta_y_Estructura_de_Comisiones_Firmada.pdf'],
  ],
  4: [
    ['Contrato de Garantía de Pago Oportuno', 'REQUISITOS PDF FASE 4/Requisito_1_0_Contrato_GPO_Notarizado.pdf'],
    ['Contrato de Fideicomiso', 'REQUISITOS PDF FASE 4/Requisito_2_0_Contrato_Constitutivo_Fideicomiso.pdf'],
    ['Prospecto Definitivo de Emisión', 'REQUISITOS PDF FASE 4/Requisito_3_0_Titulo_de_Deuda_Prospecto_Definitivo.pdf'],
    ['Constancia Cascada y Prelación', 'REQUISITOS PDF FASE 4/Requisito_4_0_Constancia_Cascada_de_Pagos.pdf'],
    ['Certificado CLABE Recaudadora', 'REQUISITOS PDF FASE 4/Requisito_5_0_Certificado_Validez_Cuenta_CLABE.pdf'],
  ],
};
export const MODELO_EXCEL = 'REQUISITOS PDF FASE 2/REQUISITO_1_Modelo_Financiero_Dinamico_GPO.xlsx';

// ─────────────────────────────────────────────────────────── utilidades de video

/** Pausa sólo en modo demo, para que el video se pueda seguir. */
export const pausa = (page: Page, ms = 1200) => (DEMO ? page.waitForTimeout(ms) : Promise.resolve());

/** Cursor visible y banda de subtítulos: Playwright no dibuja el puntero en el video. */
export async function prepararVideo(page: Page) {
  await page.addInitScript(() => {
    const instalar = () => {
      if (document.getElementById('pw-cursor')) return;
      const c = document.createElement('div');
      c.id = 'pw-cursor';
      c.style.cssText = 'position:fixed;z-index:2147483647;width:18px;height:18px;margin:-9px 0 0 -9px;border-radius:50%;' +
        'background:rgba(255,196,0,.55);border:2px solid #b45309;pointer-events:none;transition:transform .08s;left:-40px;top:-40px';
      document.body.appendChild(c);
      document.addEventListener('mousemove', e => { c.style.left = e.clientX + 'px'; c.style.top = e.clientY + 'px'; }, true);
      document.addEventListener('mousedown', () => { c.style.transform = 'scale(.6)'; }, true);
      document.addEventListener('mouseup', () => { c.style.transform = 'scale(1)'; }, true);
    };
    if (document.body) instalar(); else document.addEventListener('DOMContentLoaded', instalar);
  });
}

export async function subtitulo(page: Page, texto: string) {
  await page.evaluate((t) => {
    let el = document.getElementById('pw-subtitulo');
    if (!el) {
      el = document.createElement('div');
      el.id = 'pw-subtitulo';
      el.style.cssText = 'position:fixed;left:50%;bottom:18px;transform:translateX(-50%);z-index:2147483646;max-width:80%;' +
        'background:rgba(17,24,39,.88);color:#fff;font:600 15px/1.4 system-ui,sans-serif;padding:10px 18px;border-radius:8px;' +
        'box-shadow:0 4px 14px rgba(0,0,0,.25);pointer-events:none;text-align:center';
      document.body.appendChild(el);
    }
    el.textContent = t;
  }, texto);
  await pausa(page, 1500);
}

// ─────────────────────────────────────────────────────────── localizadores

/** Control (input/select/textarea) que sigue a una <label> visible. */
export const campo = (page: Page, label: string | RegExp): Locator =>
  page.locator('label:visible', { hasText: label }).first()
    .locator('xpath=following-sibling::*[1]')
    .locator('xpath=descendant-or-self::*[self::input or self::select or self::textarea]').first();

async function llenar(page: Page, label: string | RegExp, valor: string) {
  await campo(page, label).fill(valor);
  await pausa(page, 250);
}
async function elegir(page: Page, label: string | RegExp, opcion: string | { index: number }) {
  await campo(page, label).selectOption(typeof opcion === 'string' ? { label: opcion } : opcion);
  await pausa(page, 250);
}

const hoyDMY = () => {
  const d = new Date(), p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()}`;
};

/** CLABE de 18 dígitos con dígito verificador válido (pesos 3-7-1). */
const clabe = (base17: string) => {
  const w = [3, 7, 1];
  const s = [...base17].reduce((a, d, i) => a + ((+d * w[i % 3]) % 10), 0);
  return base17 + ((10 - (s % 10)) % 10);
};

/** Escribe una fecha en un DatePicker (dd/mm/aaaa) y cierra el calendario emergente. */
async function escribirFecha(page: Page, label: string) {
  const input = page.locator('label', { hasText: label }).locator('xpath=following-sibling::*[1]').locator('input').first();
  await input.click();
  await input.pressSequentially(hoyDMY());
  await page.keyboard.press('Tab');
  const overlay = page.locator('div.fixed.inset-0').filter({ hasNot: page.locator('*') });
  if (await overlay.count()) await overlay.first().click({ force: true }).catch(() => {});
}

/** Los módulos cargan en diferido ("Cargando módulo..."). */
export async function esperarModulo(page: Page) {
  await page.waitForTimeout(500);
  await page.getByText('Cargando módulo').waitFor({ state: 'hidden', timeout: 120_000 }).catch(() => {});
  await page.waitForTimeout(1000);
}

const menu = (page: Page, nombre: string) => page.getByRole('button', { name: nombre, exact: true }).first();

/** Las pestañas de la Solicitud son acordeones: un segundo clic las cierra. */
export async function abrirSeccion(page: Page, nombre: string) {
  const boton = page.getByRole('button', { name: nombre, exact: true });
  const chk = boton.locator('input[type=checkbox]');
  if ((await chk.count()) && (await chk.isChecked())) { await boton.scrollIntoViewIfNeeded(); return; }
  await boton.click();
  await boton.scrollIntoViewIfNeeded();
  await pausa(page, 600);
}

// ─────────────────────────────────────────────────────────── pasos del flujo

export async function login(page: Page) {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.locator('input[type=password]').waitFor({ timeout: 180_000 });
  await page.getByPlaceholder('Ingrese su usuario').fill(USUARIO);
  await page.locator('input[type=password]').fill(PASSWORD);
  await pausa(page, 500);
  await page.keyboard.press('Enter');
  await menu(page, 'Tipo Interlocutor').waitFor();
}

/** Tipo Interlocutor: alta como Dependencia Pública + Datos Complementarios, y guarda. */
export async function crearTipoInterlocutor(page: Page, tag: string, nombre = `DEMO PW Gobierno del Estado ${tag}`) {
  await menu(page, 'Tipo Interlocutor').click();
  await page.getByText('Lista de Tipos Interlocutor').click();
  await page.getByRole('button', { name: /Nuevo/ }).first().click();
  await elegir(page, /PERSONER/, 'Dependencia Pública (GEM)');
  await llenar(page, /^RAZÓN SOCIAL/, nombre);
  await llenar(page, /NOMBRE CONTACTO/, 'Laura Méndez Ruiz');
  await llenar(page, /TELÉFONO/, '5512345678');
  await llenar(page, /CORREO/, `demo${tag}@ejemplo.gob.mx`);
  await llenar(page, /IDENT\. FISCAL/, `GED${tag}AB1`);

  await subtitulo(page, 'Datos Complementarios: perfil del proyecto de infraestructura');
  await page.getByRole('button', { name: 'Datos Complementarios' }).click();
  await elegir(page, /Sector de Atenci/, 'Transporte/Carreteras');
  await elegir(page, /TIPO FINANCIAMIENTO/, 'Emisión de Deuda Bursátil');
  await llenar(page, /MONTO INVERSI/, '850000000');
  await llenar(page, /DESCRIPCI.N OBRA/, 'Modernización y ampliación de autopista estatal de cuota (prueba automatizada).');
  await page.getByRole('button', { name: 'Guardar', exact: true }).click();
  await page.getByRole('row', { name: new RegExp(nombre) }).first().waitFor({ timeout: 60_000 });
}

/** Calificar Cliente Potencial: sólo funciona con el lead ya guardado, así que se reabre en edición. */
export async function calificarClientePotencial(page: Page, tag: string) {
  await page.getByRole('row', { name: new RegExp(tag) }).first().getByText('Editar').click();
  await page.getByRole('button', { name: 'Datos Complementarios' }).click();
  await pausa(page);
  await page.getByRole('button', { name: 'Calificar Cliente Potencial' }).click();
  await page.getByText('Nueva Oportunidad').waitFor({ timeout: 60_000 });
}

/** Nueva Oportunidad: Estructura Bursátil + Cotización de Comisiones. */
export async function llenarOportunidad(page: Page) {
  await elegir(page, /^PRODUCTO/, 'Garantía Financiera Banca Desarrollo');
  await elegir(page, /MONTO PLAZOS PROYECTADO/, { index: 1 });   // llena Monto Emisión
  const plazo = page.locator('input[type=checkbox]:visible').first();
  if (!(await plazo.isChecked())) await plazo.check();
  await llenar(page, /PLAZO BONOS/, '20');
  await llenar(page, /TASA BONOS/, '9');
  await elegir(page, /COBERTURA GPO ESTIMADO/, { index: 1 });
  await page.keyboard.press('Tab');
  await elegir(page, /PERIODICIDAD COBRO/, 'Trimestral');
  await page.getByRole('button', { name: 'Guardar', exact: true }).click();
  await page.waitForTimeout(3000);
}

/** Subtab Solicitudes → + Nueva Solicitud → se guarda la Solicitud de Originación pre-llenada. */
export async function crearSolicitudDesdeOportunidad(page: Page) {
  await page.getByRole('button', { name: 'Solicitudes', exact: true }).last().click();
  await pausa(page);
  await page.getByRole('button', { name: '+ Nueva Solicitud' }).click();
  await esperarModulo(page);
  await subtitulo(page, 'Solicitud de Originación pre-llenada con los datos de la Oportunidad');
  await page.getByRole('button', { name: 'Guardar', exact: true }).click();
  await page.getByPlaceholder('Buscar solicitudes...').waitFor({ timeout: 60_000 });
}

/** Personas → Personas Relacionadas del Emisor: Fiduciaria y Representante Común (para Estructura Operativa). */
export async function agregarPersonasRelacionadas(page: Page, tag: string) {
  await menu(page, 'Personas').click();
  await esperarModulo(page);
  const lista = page.getByText(/^Lista/).first();
  if (await lista.isVisible()) await lista.click();
  await page.locator('input[placeholder*="Buscar"]:visible').last().fill(tag);
  await page.waitForTimeout(1500);
  await page.getByRole('row', { name: new RegExp(tag) }).first().getByText('Editar').click();
  await page.getByRole('button', { name: 'Personas Relacionadas', exact: true }).click();
  for (const [nombre, tipo] of [[FIDUCIARIA, 'Fideicomiso'], [REPRESENTANTE_COMUN, 'Beneficiario Legal']]) {
    await page.getByRole('button', { name: 'Nuevo', exact: true }).last().click();
    await page.getByPlaceholder('Buscar por nombre, RFC, CURP o clave...').fill(nombre);
    await page.waitForTimeout(800);
    await page.locator('.fixed tr', { hasText: nombre }).first().getByRole('button', { name: /Agregar/ }).click();
    await page.waitForTimeout(800);
    await page.locator('tr', { hasText: nombre }).filter({ has: page.locator('select') }).first().locator('select').last().selectOption(tipo);
    await pausa(page, 600);
  }
  await page.getByRole('button', { name: 'Guardar', exact: true }).first().click();
  await page.waitForTimeout(4000);
}

/** Oportunidades → Editar → Solicitudes → Abrir Solicitud. */
export async function abrirSolicitudDesdeOportunidad(page: Page, tag: string) {
  await menu(page, 'Oportunidades').click();
  await esperarModulo(page);
  await page.getByRole('button', { name: 'Lista', exact: true }).click();
  await page.getByRole('row', { name: new RegExp(tag) }).first().getByText('Editar').click();
  await page.getByRole('button', { name: 'Solicitudes', exact: true }).last().click();
  await pausa(page);
  await page.getByRole('button', { name: 'Abrir Solicitud' }).click();
  await esperarModulo(page);
}

/** El avance de fase ("Enviar de Fase") vive en el módulo Originación. */
export async function abrirEnOriginacion(page: Page, tag: string) {
  await menu(page, 'Originación').click();
  await esperarModulo(page);
  const buscador = page.getByPlaceholder('Buscar originaciones...');
  // Si ya estaba dentro de una Solicitud en Originación, el menú no la cierra: se usa "Lista".
  if (!(await buscador.isVisible())) {
    const pestana = page.getByText('Lista de Originación');
    if (await pestana.isVisible()) await pestana.click();
    else await page.getByText('Lista', { exact: true }).last().click();
    await esperarModulo(page);
    if (!(await buscador.isVisible())) await page.getByText('Lista de Originación').click();
  }
  await buscador.fill(tag);
  await page.waitForTimeout(1500);
  await page.getByRole('row', { name: new RegExp(tag) }).first().getByText('Editar').click();
  await esperarModulo(page);
  const cerrar = page.getByRole('button', { name: 'Cerrar', exact: true });
  if (await cerrar.isVisible()) await cerrar.click();
}

export async function guardarSolicitud(page: Page) {
  await page.getByRole('button', { name: 'Guardar', exact: true }).first().click();
  await page.waitForTimeout(1500);
  await page.getByText(/Guardando en BD|Generando N° Sol/).first().waitFor({ state: 'hidden', timeout: 120_000 }).catch(() => {});
  await page.waitForTimeout(2000);
}

export async function estructuraOperativa(page: Page) {
  await abrirSeccion(page, 'Estructura Operativa');
  const buscar = (lbl: string) =>
    page.locator('label', { hasText: lbl }).locator('xpath=following-sibling::div[1]').getByRole('button', { name: 'Buscar' });
  await buscar('Institución Fiduciaria').click();
  await pausa(page, 800);
  await page.locator('.fixed tr', { hasText: FIDUCIARIA }).first().click();
  await buscar('Representante Común').click();
  await pausa(page, 800);
  await page.locator('.fixed tr', { hasText: REPRESENTANTE_COMUN }).first().click();
  const fideicomiso = page.getByPlaceholder('Ej. F/482910');
  if (!(await fideicomiso.inputValue())) await page.getByRole('button', { name: 'Generar', exact: true }).click();
  await page.getByPlaceholder('Observaciones sobre la estructura operativa...').fill('Estructura capturada por prueba automatizada.');
  await pausa(page);
}

/** KM Digital → Agregar Documento → tipo + archivo → Cargar Documento. */
export async function cargarDocumentosFase(page: Page, fase: number) {
  await abrirSeccion(page, 'KM Digital');
  for (const [tipo, archivo] of DOCS_POR_FASE[fase]) {
    await page.getByRole('button', { name: /Agregar Documento/ }).click();
    const combo = page.locator('label', { hasText: 'Tipo de Documento' }).locator('xpath=following-sibling::select');
    await combo.waitFor();
    const opciones = await combo.locator('option').allInnerTexts();
    const op = opciones.find(o => o.trim().replace(/\s*\*$/, '').toLowerCase() === tipo.toLowerCase())
      || opciones.find(o => o.toLowerCase().includes(tipo.toLowerCase()) && !o.includes('ya cargado'));
    if (!op) throw new Error(`"${tipo}" no está en Tipo de Documento: ${opciones.join(' | ')}`);
    await combo.selectOption({ label: op });
    await page.locator('input[type=file]').last().setInputFiles(`${DOCS_DIR}/${archivo}`);
    await pausa(page, 600);
    await page.getByRole('button', { name: 'Cargar Documento' }).click();
    await page.waitForTimeout(1500);
  }
}

/** Valida con IA cada documento pendiente y cierra el modal de resultado. Devuelve los veredictos. */
export async function validarDocumentosIA(page: Page): Promise<string[]> {
  await abrirSeccion(page, 'KM Digital');
  const veredictos: string[] = [];
  for (let i = 0; i < 25; i++) {
    const boton = page.getByRole('button', { name: 'Validar IA', exact: true }).first();
    if (!(await boton.count())) break;
    await boton.scrollIntoViewIfNeeded();
    await boton.click();
    const titulo = page.getByText(/^Documento (VALIDADO|RECHAZADO|OBSERVADO)/).first();
    await titulo.waitFor({ timeout: 240_000 });
    veredictos.push((await titulo.innerText()).trim());
    await pausa(page, 1800);
    await page.getByRole('button', { name: 'Cerrar', exact: true }).last().click();
    await page.waitForTimeout(800);
  }
  return veredictos;
}

/** Barra de fase: Enviar de Fase / Activar cuenta y finalizar. Devuelve el nombre de la fase resultante. */
export async function enviarFase(page: Page): Promise<string> {
  await page.mouse.wheel(0, -20000);
  await pausa(page);
  await page.getByRole('button', { name: /Enviar de Fase|Activar cuenta y finalizar|Cerrar proceso|Ejecutar Formalización/ }).first().click();
  await page.waitForTimeout(1000);
  await page.getByRole('button', { name: 'Procesando...' }).waitFor({ state: 'hidden', timeout: 300_000 }).catch(() => {});
  await page.waitForTimeout(2500);
  await pausa(page, 2000);
  const cerrar = page.getByRole('button', { name: 'Cerrar', exact: true });
  if (await cerrar.isVisible()) { await pausa(page, 2000); await cerrar.click(); }
  return faseActual(page);
}

export async function faseActual(page: Page): Promise<string> {
  const texto = await page.locator('body').innerText();
  const fin = texto.match(/Flujo finalizado — ([^\n]+)/);
  if (fin) return `Flujo finalizado — ${fin[1].trim()}`;
  // Barra de fase: "<NOMBRE> <estatus>" encima de "FaseN de M".
  const contador = page.getByText(/^Fase\s*\d+ de \d+$/).first();
  if (!(await contador.count())) return '';
  const bloque = (await contador.locator('xpath=..').locator('xpath=..').innerText()).split('\n').map(s => s.trim()).filter(Boolean);
  const i = bloque.findIndex(l => /^Fase\s*\d+ de \d+$/.test(l));
  return `${bloque[0]} (${bloque[i] ?? ''})`;
}

export async function modeloViabilidadFinanciera(page: Page) {
  await abrirSeccion(page, 'Modelo y Viabilidad Financiera');
  await page.locator('label', { hasText: 'Fuente Principal de Ingresos' }).locator('xpath=following-sibling::select').selectOption({ index: 1 });
  await page.locator('input[type=file][accept=".xlsx,.xls"]').setInputFiles(`${DOCS_DIR}/${MODELO_EXCEL}`);
  await pausa(page, 1500);
  await page.getByPlaceholder(/Fundamente el grado de riesgo/).fill(
    'El proyecto presenta un DSCR promedio cercano a 1.0x en el horizonte modelado; el Fondo de Reserva de $400 MDP ' +
    'cubre los periodos de estrés. Sensibilidad de flujos aceptable con la cobertura GPO del 16%. Se recomienda continuar a Comité.');
  await page.getByRole('button', { name: 'Procesar Grado de Riesgo y Generar Dictamen' }).click();
  await page.getByRole('button', { name: 'Procesando…' }).waitFor({ state: 'hidden', timeout: 180_000 }).catch(() => {});
  await page.waitForTimeout(2000);
}

export async function votacionCPC(page: Page) {
  await abrirSeccion(page, 'Votación CPC');
  await page.getByLabel('Aprobar Operación').check();
  await page.getByPlaceholder('Fundamente su decisión...').fill('Se aprueba: DSCR dentro de rango, Fondo de Reserva suficiente y opinión legal favorable.');
  await pausa(page);
  await page.getByRole('button', { name: 'Registrar Voto en Plataforma' }).click();
  await page.waitForTimeout(2500);
}

/** Resolución CIC: acta, fecha y estatus → Emitir Oficio (genera Acta CPC y Certificado de Cupo). */
export async function resolucionCIC(page: Page) {
  await abrirSeccion(page, 'Resolución Final del Comité Interno de Crédito (CIC)');
  await page.getByPlaceholder('Ej. ACTA-CIC-2026-042').fill(`ACTA-CIC-${new Date().getFullYear()}-${String(Date.now()).slice(-3)}`);
  await escribirFecha(page, 'Fecha de Sesión CIC');
  await page.locator('label', { hasText: 'Estatus de la Solicitud' }).locator('xpath=following-sibling::select').selectOption('Aprobada por CIC');
  await pausa(page);
  await page.getByRole('button', { name: 'Emitir Oficio de Autorización y Bloquear Cupo' }).click();
  await page.waitForTimeout(1500);
  await page.getByRole('button', { name: /Emitiendo/ }).waitFor({ state: 'hidden', timeout: 180_000 }).catch(() => {});
  await page.waitForTimeout(2000);
}

export async function clausulasFiduciarias(page: Page) {
  await abrirSeccion(page, 'Validación de Cláusulas Fiduciarias');
  await page.getByPlaceholder('18 dígitos').fill(clabe('01218000' + String(Date.now()).slice(-9)));
  await escribirFecha(page, 'Fecha de Firma de Contratos');
  await page.getByLabel(/Cláusula 4\.1/).check();
  await page.getByLabel(/Cláusula 7\.2/).check();
  await pausa(page);
}
