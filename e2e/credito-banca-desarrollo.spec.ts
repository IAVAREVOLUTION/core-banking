import { test, expect } from '@playwright/test';
import * as f from './helpers/flujo';

/**
 * Banca de Desarrollo — Garantía Financiera 2o Piso, de punta a punta:
 * Tipo Interlocutor → Calificar Cliente Potencial → Oportunidad → Solicitud de
 * Originación → Fases 1-4 con sus documentos validados por IA → Activación (Fase 5).
 *
 * Crea registros reales con el prefijo "DEMO PW" y consume validaciones de IA.
 */
test('Crédito Banca de Desarrollo — flujo completo', async ({ page }) => {
  const num = Date.now().toString().slice(-6);
  // E2E_NOMBRE: razón social del Emisor (sirve también para buscarlo en las listas, así que debe ser única).
  const nombre = process.env.E2E_NOMBRE ?? `DEMO PW Gobierno del Estado ${num}`;
  const tag = nombre;
  // E2E_SIN_FINALIZAR=1: deja la Solicitud en Fase 5 (Activación) sin "Activar cuenta y finalizar".
  const finalizar = process.env.E2E_SIN_FINALIZAR !== '1';
  test.info().annotations.push({ type: 'tag', description: nombre });
  await f.prepararVideo(page);

  await test.step('Login', async () => {
    await f.login(page);
    await f.subtitulo(page, 'Banca de Desarrollo — Garantía Financiera 2o Piso');
  });

  await test.step('Tipo Interlocutor', async () => {
    await f.subtitulo(page, '1. Alta del Tipo Interlocutor (Dependencia Pública)');
    await f.crearTipoInterlocutor(page, num, nombre);
    await f.subtitulo(page, 'Datos Complementarios → Calificar Cliente Potencial');
    await f.calificarClientePotencial(page, tag);
  });

  await test.step('Oportunidad', async () => {
    await f.subtitulo(page, '2. Nueva Oportunidad: estructura bursátil y comisiones');
    await f.llenarOportunidad(page);
    await f.subtitulo(page, 'Subtab Solicitudes → + Nueva Solicitud de Originación');
    await f.crearSolicitudDesdeOportunidad(page);
  });

  await test.step('Personas relacionadas del Emisor', async () => {
    await f.subtitulo(page, 'Personas Relacionadas: Institución Fiduciaria y Representante Común');
    await f.agregarPersonasRelacionadas(page, tag);
  });

  await test.step('Fase 1 — Promoción e integración de expediente', async () => {
    await f.subtitulo(page, '3. Oportunidad → Abrir Solicitud');
    await f.abrirSolicitudDesdeOportunidad(page, tag);
    await f.subtitulo(page, 'Fase 1: Estructura Operativa');
    await f.estructuraOperativa(page);
    await f.subtitulo(page, 'Fase 1: requisitos en KM Digital');
    await f.cargarDocumentosFase(page, 1);
    await f.guardarSolicitud(page);
    await f.subtitulo(page, 'Originación: validar documentos con IA y enviar de fase');
    await f.abrirEnOriginacion(page, tag);
    expect(await f.validarDocumentosIA(page)).not.toContainEqual(expect.stringMatching(/RECHAZADO/));
    expect(await f.enviarFase(page)).toContain('EVALUACION');
  });

  await test.step('Fase 2 — Evaluación', async () => {
    await f.subtitulo(page, 'Fase 2: Modelo y Viabilidad Financiera (importa el Excel del modelo)');
    await f.modeloViabilidadFinanciera(page);
    await f.subtitulo(page, 'Fase 2: requisitos en KM Digital');
    await f.cargarDocumentosFase(page, 2);
    expect(await f.validarDocumentosIA(page)).not.toContainEqual(expect.stringMatching(/RECHAZADO/));
    expect(await f.enviarFase(page)).toContain('APROBACION');
  });

  await test.step('Fase 3 — Aprobación', async () => {
    await f.subtitulo(page, 'Fase 3: Votación del CPC');
    await f.votacionCPC(page);
    await f.subtitulo(page, 'Fase 3: Resolución del CIC → Emitir Oficio y bloquear cupo');
    await f.resolucionCIC(page);
    await f.guardarSolicitud(page);
    // Tras emitir el oficio, KM Digital se refresca al reabrir la Solicitud.
    await f.abrirEnOriginacion(page, tag);
    await f.subtitulo(page, 'Fase 3: requisitos en KM Digital');
    await f.cargarDocumentosFase(page, 3);
    expect(await f.validarDocumentosIA(page)).not.toContainEqual(expect.stringMatching(/RECHAZADO/));
    expect(await f.enviarFase(page)).toContain('INSTRUMENTACION');
  });

  await test.step('Fase 4 — Instrumentación', async () => {
    await f.subtitulo(page, 'Fase 4: Validación de Cláusulas Fiduciarias');
    await f.clausulasFiduciarias(page);
    await f.subtitulo(page, 'Fase 4: requisitos en KM Digital');
    await f.cargarDocumentosFase(page, 4);
    expect(await f.validarDocumentosIA(page)).not.toContainEqual(expect.stringMatching(/RECHAZADO/));
    await f.subtitulo(page, 'Formalización: garantía en cartera y póliza de apertura');
    expect(await f.enviarFase(page)).toContain('ACTIVACI');
  });

  await test.step('Fase 5 — Activación de línea', async () => {
    if (!finalizar) {
      await f.subtitulo(page, 'Solicitud en Fase 5 (Activación), pendiente de activar');
      await f.pausa(page, 4000);
      return;
    }
    await f.subtitulo(page, 'Fase 5: Activar cuenta y finalizar');
    expect(await f.enviarFase(page)).toContain('Flujo finalizado');
    await f.subtitulo(page, 'Flujo finalizado — Solicitud Autorizada');
    await f.pausa(page, 4000);
  });
});
