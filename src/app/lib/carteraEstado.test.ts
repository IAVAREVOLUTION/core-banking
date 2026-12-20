import { describe, it, expect } from 'vitest';
import {
  CarteraEstadoService as svc, cumpleCriterioEtapa3, normalizarParametrosCartera, PARAMETROS_CARTERA_DEFAULT,
  validarParametrosCartera, type CuotaCartera, type EstadoCartera, type ParametrosCarteraProducto,
} from '../../../supabase/functions/_shared/carteraEstado';
import {
  agruparRenglones, construirPoliza, COMPONENTES, CTA, CUENTAS, EVENTOS, EVT, movimientosRehabilitacion,
  plantillaMotorContable,
} from '../../../supabase/functions/_shared/polizasDevengo';

const P: ParametrosCarteraProducto = { ...PARAMETROS_CARTERA_DEFAULT };

/** 12 cuotas mensuales de $1,160 (1,000 capital + 0 interés + 160 IVA… simplificado), vencen el 13. */
function credito(over: Partial<EstadoCartera> = {}): EstadoCartera {
  const cuotas: CuotaCartera[] = Array.from({ length: 12 }, (_, i) => ({
    numero: i + 1,
    fecha_vencimiento: `${2026 + Math.floor((i + 1) / 12)}-${String(((i + 1) % 12) + 1).padStart(2, '0')}-13`,
    capital: 800, interes: 300, iva: 48,      // cuota = 1,148
    monto_pagado: 0, estatus_cuota: 'PENDIENTE', dias_atraso_cuota: 0, contada_para_pago_sostenido: false,
  }));
  return { etapa_riesgo: 'ETAPA_1', sub_estatus_cartera: 'NORMAL', dias_mora_maximo: 0, contador_pago_sostenido: 0, cuotas, ...over };
}
const CUOTA = 1_148;
// cuota 1 vence 2026-02-13, cuota 2 2026-03-13, …

/** Corre el EOD día por día (como el simulador). */
function eodHasta(e: EstadoCartera, desde: string, hasta: string, p = P) {
  const eventos: any[] = [];
  let f = desde;
  while (f <= hasta) {
    const r = svc.cierreDiario(e, f, p);
    e = r.estado; eventos.push(...r.eventos.map(x => ({ ...x, fecha: f })));
    const d = new Date(`${f}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1); f = d.toISOString().slice(0, 10);
  }
  return { e, eventos };
}

/** Lleva un crédito a Etapa 3 por 90 días de mora (cuotas 1-4 sin pagar). */
function creditoVencido() {
  const { e } = eodHasta(credito(), '2026-02-13', '2026-05-14');
  expect(e.etapa_riesgo).toBe('ETAPA_3');
  return e;
}

describe('parámetros del producto', () => {
  it('completa defaults y valida', () => {
    expect(normalizarParametrosCartera(undefined)).toEqual(PARAMETROS_CARTERA_DEFAULT);
    expect(normalizarParametrosCartera({ umbral_cuotas_etapa3: '6', criterio_traspaso_etapa3: 'AMBOS' }))
      .toMatchObject({ umbral_cuotas_etapa3: 6, criterio_traspaso_etapa3: 'AMBOS', umbral_dias_etapa3: 90 });
    expect(validarParametrosCartera({ umbral_dias_etapa3: 0, dias_gracia_exigible: 1.5, criterio_traspaso_etapa3: 'X' }))
      .toEqual({ umbral_dias_etapa3: 'Mínimo 1', dias_gracia_exigible: 'Debe ser un número entero', criterio_traspaso_etapa3: expect.any(String) });
    expect(() => normalizarParametrosCartera({ num_pagos_sostenidos_requeridos: 0 })).toThrow(/num_pagos_sostenidos_requeridos/);
  });

  it('AMBOS = lo que ocurra primero', () => {
    const p = (c: ParametrosCarteraProducto['criterio_traspaso_etapa3']) => ({ ...P, criterio_traspaso_etapa3: c });
    expect(cumpleCriterioEtapa3(p('DIAS_MORA'), 89, 3)).toBe(false);
    expect(cumpleCriterioEtapa3(p('CUOTAS_VENCIDAS'), 89, 3)).toBe(true);
    expect(cumpleCriterioEtapa3(p('AMBOS'), 90, 0)).toBe(true);
    expect(cumpleCriterioEtapa3(p('AMBOS'), 10, 3)).toBe(true);
    expect(cumpleCriterioEtapa3(p('AMBOS'), 10, 2)).toBe(false);
  });
});

describe('EOD: NORMAL → CON_EXIGIBLE → ETAPA_3', () => {
  it('la cuota es exigible el día siguiente al vencimiento + gracia', () => {
    const p = { ...P, dias_gracia_exigible: 3 };
    let r = svc.cierreDiario(credito(), '2026-02-16', p);       // venc 13 + 3 = 16: aún no
    expect(r.estado.cuotas[0].estatus_cuota).toBe('PENDIENTE');
    expect(r.estado.sub_estatus_cartera).toBe('NORMAL');
    r = svc.cierreDiario(r.estado, '2026-02-17', p);
    expect(r.estado.cuotas[0].estatus_cuota).toBe('EXIGIBLE');
    expect(r.estado.cuotas[0].dias_atraso_cuota).toBe(4);       // atraso desde el vencimiento
    expect(r.estado.sub_estatus_cartera).toBe('CON_EXIGIBLE');
    expect(r.estado.etapa_riesgo).toBe('ETAPA_1');              // sigue devengando en balance
    expect(r.eventos).toContainEqual({ tipo: 'CUOTA_EXIGIBLE', numero: 1 });
  });

  it('días de atraso +1 por cierre', () => {
    const { e } = eodHasta(credito(), '2026-02-14', '2026-02-20');
    expect(e.cuotas[0].dias_atraso_cuota).toBe(7);
    expect(e.dias_mora_maximo).toBe(7);
  });

  it('DIAS_MORA: pasa a Etapa 3 exactamente al día 90 (pasando por Etapa 2)', () => {
    const { e, eventos } = eodHasta(credito(), '2026-02-13', '2026-05-14');
    const traspaso = eventos.find(x => x.tipo === 'TRASPASO_ETAPA3');
    expect(traspaso.fecha).toBe('2026-05-14');                  // 13-feb + 90 días
    expect(traspaso.dias_mora).toBe(90);
    // umbral_dias_etapa2 = 30 (default): Etapa 2 al día 30 de mora.
    expect(eventos.find(x => x.tipo === 'CAMBIO_ETAPA' && x.a === 'ETAPA_2').fecha).toBe('2026-03-15');
    expect(e).toMatchObject({ etapa_riesgo: 'ETAPA_3', sub_estatus_cartera: 'VENCIDA', contador_pago_sostenido: 0 });
  });

  it('CUOTAS_VENCIDAS: 3 cuotas consecutivas antes de 90 días', () => {
    const p = { ...P, criterio_traspaso_etapa3: 'CUOTAS_VENCIDAS' as const };
    const { eventos } = eodHasta(credito(), '2026-02-13', '2026-04-14', p);
    const t = eventos.find(x => x.tipo === 'TRASPASO_ETAPA3');
    expect(t.fecha).toBe('2026-04-14');                         // cuota 3 vence 13-abr
    expect(t.cuotas_vencidas).toBe(3);
    expect(t.dias_mora).toBe(60);
  });

  it('una cuota pagada en medio corta la racha de cuotas consecutivas', () => {
    const p = { ...P, criterio_traspaso_etapa3: 'CUOTAS_VENCIDAS' as const };
    const e = credito();
    e.cuotas[1] = { ...e.cuotas[1], monto_pagado: CUOTA, estatus_cuota: 'PAGADA' };
    const r = svc.cierreDiario(e, '2026-04-14', p);              // 1 y 3 vencidas, 2 pagada
    expect(r.estado.etapa_riesgo).toBe('ETAPA_2');
  });

  it('Etapa 3 es firme: ponerse al corriente no la quita en el EOD', () => {
    const e = creditoVencido();
    const pago = svc.aplicarPago(e, { fecha: '2026-05-15', monto: 4 * CUOTA }, P);
    const r = svc.cierreDiario(pago.estado, '2026-05-16', P);
    expect(r.estado.etapa_riesgo).toBe('ETAPA_3');
  });
});

describe('Pago: VENCIDA → OBSERVACION_PAGO_SOSTENIDO', () => {
  it('liquidar todas las exigibles pone el crédito en observación (sigue en Etapa 3)', () => {
    const e = creditoVencido();
    const parcial = svc.aplicarPago(e, { fecha: '2026-05-15', monto: 3 * CUOTA }, P);
    expect(parcial.estado.sub_estatus_cartera).toBe('VENCIDA');   // falta la cuota 4
    const r = svc.aplicarPago(parcial.estado, { fecha: '2026-05-15', monto: CUOTA }, P);
    expect(r.estado).toMatchObject({ etapa_riesgo: 'ETAPA_3', sub_estatus_cartera: 'OBSERVACION_PAGO_SOSTENIDO', contador_pago_sostenido: 0, dias_mora_maximo: 0 });
    expect(r.eventos).toEqual([{ tipo: 'INICIO_OBSERVACION' }]);
    // Las cuotas atrasadas no sirven para pago sostenido.
    expect(r.estado.cuotas.slice(0, 4).every(c => c.contada_para_pago_sostenido)).toBe(true);
  });
});

/** Crédito en observación, al corriente al 15-may (cuotas 1-4 pagadas). */
function enObservacion(p = P) {
  const r = svc.aplicarPago(creditoVencido(), { fecha: '2026-05-15', monto: 4 * CUOTA }, p);
  expect(r.estado.sub_estatus_cartera).toBe('OBSERVACION_PAGO_SOSTENIDO');
  return r.estado;
}

describe('Pago sostenido y rehabilitación', () => {
  it('rehabilita a Etapa 1 al 3er pago puntual al 100 %', () => {
    let e = enObservacion();
    const r5 = svc.aplicarPago(e, { fecha: '2026-06-13', monto: CUOTA }, P);   // cuota 5
    expect(r5.estado.contador_pago_sostenido).toBe(1);
    const r6 = svc.aplicarPago(r5.estado, { fecha: '2026-07-10', monto: CUOTA }, P);
    expect(r6.estado.contador_pago_sostenido).toBe(2);
    expect(r6.estado.etapa_riesgo).toBe('ETAPA_3');
    e = svc.cierreDiario(r6.estado, '2026-07-20', P).estado;                  // EOD intermedio: sin efecto
    const r7 = svc.aplicarPago(e, { fecha: '2026-08-13', monto: CUOTA }, P);
    expect(r7.estado).toMatchObject({ etapa_riesgo: 'ETAPA_1', sub_estatus_cartera: 'NORMAL', contador_pago_sostenido: 3 });
    expect(r7.eventos).toEqual([
      { tipo: 'PAGO_SOSTENIDO_CONTADO', numero: 7, contador: 3, requeridos: 3 },
      { tipo: 'CAMBIO_ETAPA', de: 'ETAPA_3', a: 'ETAPA_1' },
      { tipo: 'REHABILITACION' },
    ]);
  });

  it('un pago parcial reinicia el contador y regresa a VENCIDA', () => {
    const e = enObservacion();
    const r5 = svc.aplicarPago(e, { fecha: '2026-06-13', monto: CUOTA }, P);
    const r6 = svc.aplicarPago(r5.estado, { fecha: '2026-07-13', monto: CUOTA }, P);
    expect(r6.estado.contador_pago_sostenido).toBe(2);
    const parcial = svc.aplicarPago(r6.estado, { fecha: '2026-08-13', monto: CUOTA - 0.01 }, P);
    expect(parcial.estado).toMatchObject({ etapa_riesgo: 'ETAPA_3', sub_estatus_cartera: 'VENCIDA', contador_pago_sostenido: 0 });
    expect(parcial.estado.cuotas[6].estatus_cuota).toBe('PAGADA_PARCIAL');
    expect(parcial.eventos).toEqual([{ tipo: 'PAGO_SOSTENIDO_REINICIADO', motivo: 'PAGO_PARCIAL', numero: 7, dias_atraso: 0 }]);
    // Completa el centavo: vuelve a observación desde cero.
    const completa = svc.aplicarPago(parcial.estado, { fecha: '2026-08-13', monto: 0.01 }, P);
    expect(completa.estado).toMatchObject({ sub_estatus_cartera: 'OBSERVACION_PAGO_SOSTENIDO', contador_pago_sostenido: 0 });
  });

  it('un pago fuera de la tolerancia reinicia; dentro de ella cuenta', () => {
    const p = { ...P, tolerancia_dias_pago_sostenido: 5 };
    const e = enObservacion(p);
    const enTolerancia = svc.aplicarPago(e, { fecha: '2026-06-18', monto: CUOTA }, p);   // 13 + 5
    expect(enTolerancia.estado.contador_pago_sostenido).toBe(1);
    const tarde = svc.aplicarPago(enTolerancia.estado, { fecha: '2026-07-19', monto: CUOTA }, p);  // 13 + 6
    // Pagó completo pero tarde: incumple, regresa a VENCIDA; el siguiente pago lo pone en observación desde cero.
    expect(tarde.estado).toMatchObject({ sub_estatus_cartera: 'VENCIDA', contador_pago_sostenido: 0 });
    expect(tarde.eventos[0]).toMatchObject({ tipo: 'PAGO_SOSTENIDO_REINICIADO', motivo: 'PAGO_TARDIO', numero: 6, dias_atraso: 6 });
  });

  it('el EOD reinicia el contador si una cuota supera la tolerancia sin pagarse', () => {
    const p = { ...P, tolerancia_dias_pago_sostenido: 2 };
    const r5 = svc.aplicarPago(enObservacion(p), { fecha: '2026-06-13', monto: CUOTA }, p);
    let r = svc.cierreDiario(r5.estado, '2026-07-15', p);                       // 2 días: tolerado
    expect(r.estado.contador_pago_sostenido).toBe(1);
    r = svc.cierreDiario(r.estado, '2026-07-16', p);
    expect(r.estado).toMatchObject({ sub_estatus_cartera: 'VENCIDA', contador_pago_sostenido: 0 });
    expect(r.eventos).toContainEqual({ tipo: 'PAGO_SOSTENIDO_REINICIADO', motivo: 'ATRASO', numero: 6, dias_atraso: 3 });
  });

  it('adelantar 3 cuotas en una exhibición cuenta como 1 pago sostenido', () => {
    const e = enObservacion();
    const r = svc.aplicarPago(e, { fecha: '2026-06-01', monto: 3 * CUOTA }, P);  // cuotas 5, 6 y 7
    expect(r.estado.contador_pago_sostenido).toBe(1);
    expect(r.estado.cuotas.slice(4, 7).every(c => c.estatus_cuota === 'PAGADA' && c.contada_para_pago_sostenido)).toBe(true);
    // La siguiente cuota (8) es la que vuelve a contar.
    const r8 = svc.aplicarPago(r.estado, { fecha: '2026-09-13', monto: CUOTA }, P);
    expect(r8.estado.contador_pago_sostenido).toBe(2);
    expect(r8.estado.etapa_riesgo).toBe('ETAPA_3');
  });

  it('respeta num_pagos_sostenidos_requeridos del producto', () => {
    const p = { ...P, num_pagos_sostenidos_requeridos: 1 };
    const r = svc.aplicarPago(enObservacion(p), { fecha: '2026-06-13', monto: CUOTA }, p);
    expect(r.estado.etapa_riesgo).toBe('ETAPA_1');
  });

  it('el excedente sobre todas las cuotas se devuelve como remanente', () => {
    const e = credito();
    const r = svc.aplicarPago(e, { fecha: '2026-02-01', monto: 12 * CUOTA + 50 }, P);
    expect(r.remanente).toBe(50);
    expect(r.estado.cuotas.every(c => c.estatus_cuota === 'PAGADA')).toBe(true);
  });

  it('no modifica el estado recibido', () => {
    const e = credito();
    svc.cierreDiario(e, '2026-03-01', P);
    svc.aplicarPago(e, { fecha: '2026-02-13', monto: CUOTA }, P);
    expect(e.cuotas[0]).toMatchObject({ estatus_cuota: 'PENDIENTE', monto_pagado: 0, dias_atraso_cuota: 0 });
  });
});

describe('EVT_CR_REHAB_E1', () => {
  it('regresa los saldos de Etapa 3 a Etapa 1 con la plantilla del Motor Contable', () => {
    const motor = plantillaMotorContable({
      eventos: EVENTOS.map((x, i) => ({ id: `e${i}`, codigo: x.codigo, evento: x.evento })),
      componentes: COMPONENTES.map((x, i) => ({ id: `c${i}`, codigo: x.codigo, nombre: x.nombre })),
      cuentas: CUENTAS.map((x, i) => ({ id: `a${i}`, cuenta_gl: x.cuenta_gl, nombre: x.nombre })),
    });
    const movs = movimientosRehabilitacion({ capital: 8_000, interesDevengado: 300, ivaDevengado: 48, comisionPendiente: 120 });
    const [g] = agruparRenglones(movs.map(m => ({ credito_id: 'c', fecha_operativa: '2026-08-13', producto_id: 'p', moneda: 'MXN', etapa: 1, evento_codigo: m.evento, componente_codigo: m.componente, monto: m.monto })));
    const p = construirPoliza(g, motor);
    expect(p.ok).toBe(true);
    expect(g.evento).toBe(EVT.REHAB_E1);
    const cargo = (cta: string) => p.partidas.filter(x => x.cuenta_contable_gl === cta).reduce((s, x) => s + Number(x.debito || 0) - Number(x.credito || 0), 0);
    expect(cargo(CTA.CARTERA_E1)).toBe(8_000);
    expect(cargo(CTA.CARTERA_E3)).toBe(-8_000);
    expect(cargo(CTA.COMISION_ANTICIPADA_E3)).toBe(120);
    expect(cargo(CTA.COMISION_ANTICIPADA_E1)).toBe(-120);
  });
});

// ─── Etapa 2, pago único (bullet) y reestructuras (B-6) ─────────────────────

/** Cuotas nuevas de una reestructura: mensuales desde `primera`, montos fijos. */
const calendarioNuevo = (n: number, primera: string) => Array.from({ length: n }, (_, i) => {
  const d = new Date(`${primera}T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() + i);
  return { fecha_vencimiento: d.toISOString().slice(0, 10), capital: 1_000, interes: 200, iva: 32 };   // 1,232
});
const CUOTA_NUEVA = 1_232;

describe('parámetros de Etapa 2 y pago único', () => {
  it('los umbrales de principal / intereses salen del esquema si no se capturan', () => {
    expect(normalizarParametrosCartera({})).toMatchObject({
      esquema_amortizacion: 'PERIODICO_CAP_INT', umbral_dias_etapa2: 30, umbral_dias_etapa3_principal: 90, umbral_dias_etapa3_intereses: 90,
    });
    expect(normalizarParametrosCartera({ esquema_amortizacion: 'BULLET_PAGO_UNICO' }))
      .toMatchObject({ umbral_dias_etapa3_principal: 30, umbral_dias_etapa3_intereses: 30 });
    expect(normalizarParametrosCartera({ esquema_amortizacion: 'PAGO_UNICO_CAP_INT_PERIODICO' }))
      .toMatchObject({ umbral_dias_etapa3_principal: 30, umbral_dias_etapa3_intereses: 90 });
    // Lo capturado manda sobre el default del esquema.
    expect(normalizarParametrosCartera({ esquema_amortizacion: 'BULLET_PAGO_UNICO', umbral_dias_etapa3_intereses: 60 }))
      .toMatchObject({ umbral_dias_etapa3_principal: 30, umbral_dias_etapa3_intereses: 60 });
  });

  it('valida el esquema y que Etapa 2 sea antes que Etapa 3', () => {
    expect(validarParametrosCartera({ esquema_amortizacion: 'X' })).toHaveProperty('esquema_amortizacion');
    expect(validarParametrosCartera({ umbral_dias_etapa2: 90, umbral_dias_etapa3: 90 })).toHaveProperty('umbral_dias_etapa2');
    expect(validarParametrosCartera({ umbral_dias_etapa2: 30, umbral_dias_etapa3: 90 })).toEqual({});
  });
});

describe('(a) tránsito Etapa 1 → Etapa 2 (día 30) → Etapa 3 (día 90)', () => {
  it('reclasifica a Etapa 2 al día 30 de mora y a Etapa 3 al día 90', () => {
    const { e, eventos } = eodHasta(credito(), '2026-02-13', '2026-05-14');
    const e2 = eventos.filter(x => x.tipo === 'TRASPASO_ETAPA2');
    expect(e2).toHaveLength(1);
    expect(e2[0]).toMatchObject({ fecha: '2026-03-15', dias_mora: 30, umbral: 30 });   // cuota 1 vence 13-feb
    expect(eventos.find(x => x.tipo === 'TRASPASO_ETAPA3')).toMatchObject({ fecha: '2026-05-14', dias_mora: 90, criterio: 'DIAS_MORA' });
    expect(eventos.filter(x => x.tipo === 'CAMBIO_ETAPA').map(x => `${x.fecha} ${x.de}→${x.a}`))
      .toEqual(['2026-03-15 ETAPA_1→ETAPA_2', '2026-05-14 ETAPA_2→ETAPA_3']);
    expect(e.etapa_riesgo).toBe('ETAPA_3');
  });

  it('día 29 sigue en Etapa 1; el umbral es parámetro del producto', () => {
    expect(eodHasta(credito(), '2026-02-13', '2026-03-14').e.etapa_riesgo).toBe('ETAPA_1');
    const p45 = { ...P, umbral_dias_etapa2: 45 };
    expect(eodHasta(credito(), '2026-02-13', '2026-03-29', p45).e.etapa_riesgo).toBe('ETAPA_1');
    expect(eodHasta(credito(), '2026-02-13', '2026-03-30', p45).e.etapa_riesgo).toBe('ETAPA_2');
  });

  it('el EOD no regresa a Etapa 1: el regreso es en línea, al pagar y quedar al corriente', () => {
    const { e } = eodHasta(credito(), '2026-02-13', '2026-03-20');
    expect(e.etapa_riesgo).toBe('ETAPA_2');
    // Paga sólo la cuota 1: la 2 (vencida 13-mar) sigue atrasada → se queda en Etapa 2.
    const parcial = svc.aplicarPago(e, { fecha: '2026-03-20', monto: CUOTA }, P);
    expect(parcial.estado.etapa_riesgo).toBe('ETAPA_2');
    expect(parcial.eventos.some(x => x.tipo === 'REGRESO_ETAPA1')).toBe(false);
    expect(svc.cierreDiario(parcial.estado, '2026-03-21', P).estado.etapa_riesgo).toBe('ETAPA_2');
    // Liquida la cuota 2: días de mora 0 → Etapa 1.
    const total = svc.aplicarPago(parcial.estado, { fecha: '2026-03-21', monto: CUOTA }, P);
    expect(total.estado).toMatchObject({ etapa_riesgo: 'ETAPA_1', sub_estatus_cartera: 'NORMAL', dias_mora_maximo: 0 });
    expect(total.eventos).toEqual([
      { tipo: 'CAMBIO_ETAPA', de: 'ETAPA_2', a: 'ETAPA_1' },
      { tipo: 'REGRESO_ETAPA1', motivo: 'AL_CORRIENTE' },
    ]);
  });
});

describe('(b) pago único / bullet: mora de principal e intereses por separado', () => {
  /** Un solo pago de capital e intereses el 13-feb. */
  const bullet = (): EstadoCartera => credito({
    cuotas: [{ numero: 1, fecha_vencimiento: '2026-02-13', capital: 12_000, interes: 1_000, iva: 160,
      monto_pagado: 0, estatus_cuota: 'PENDIENTE', dias_atraso_cuota: 0, contada_para_pago_sostenido: false }],
  });
  const PB = normalizarParametrosCartera({ esquema_amortizacion: 'BULLET_PAGO_UNICO' });

  it('bullet: pasa directo a Etapa 3 al día 30, sin transitar por Etapa 2', () => {
    expect(eodHasta(bullet(), '2026-02-14', '2026-03-14', PB).e.etapa_riesgo).toBe('ETAPA_1');   // día 29
    const { e, eventos } = eodHasta(bullet(), '2026-02-14', '2026-03-15', PB);
    expect(e.etapa_riesgo).toBe('ETAPA_3');
    expect(eventos.some(x => x.tipo === 'TRASPASO_ETAPA2')).toBe(false);
    expect(eventos.find(x => x.tipo === 'TRASPASO_ETAPA3')).toMatchObject({
      fecha: '2026-03-15', criterio: 'MORA_PRINCIPAL', dias_mora_principal: 30, dias_mora_intereses: 30,
    });
  });

  it('el mismo crédito con esquema periódico tardaría 90 días', () => {
    const { e } = eodHasta(bullet(), '2026-02-14', '2026-03-15', P);
    expect(e.etapa_riesgo).toBe('ETAPA_2');
  });

  /** Intereses mensuales y capital al vencimiento (13-may). */
  const capitalAlVencimiento = (): EstadoCartera => credito({
    cuotas: ['2026-02-13', '2026-03-13', '2026-04-13', '2026-05-13'].map((f, i) => ({
      numero: i + 1, fecha_vencimiento: f, capital: i === 3 ? 12_000 : 0, interes: 300, iva: 48,
      monto_pagado: 0, estatus_cuota: 'PENDIENTE' as const, dias_atraso_cuota: 0, contada_para_pago_sostenido: false,
    })),
  });
  const PU = normalizarParametrosCartera({ esquema_amortizacion: 'PAGO_UNICO_CAP_INT_PERIODICO' });

  it('capital al vencimiento: intereses impagos cruzan su umbral de 90 días', () => {
    const { e, eventos } = eodHasta(capitalAlVencimiento(), '2026-02-14', '2026-05-14', PU);
    expect(eventos.find(x => x.tipo === 'TRASPASO_ETAPA2')?.fecha).toBe('2026-03-15');
    const t = eventos.find(x => x.tipo === 'TRASPASO_ETAPA3');
    // Intereses (13-feb + 90) llegan el 14-may; el capital apenas tiene 1 día.
    expect(t).toMatchObject({ fecha: '2026-05-14', criterio: 'MORA_INTERESES', dias_mora_intereses: 90, dias_mora_principal: 1 });
    expect(e.etapa_riesgo).toBe('ETAPA_3');
  });

  it('capital al vencimiento: con intereses al corriente, el capital impago cae a Etapa 3 al día 30', () => {
    let e = capitalAlVencimiento();
    for (const [f, monto] of [['2026-02-13', 348], ['2026-03-13', 348], ['2026-04-13', 348], ['2026-05-13', 348]] as const) {
      e = svc.cierreDiario(e, f, PU).estado;
      e = svc.aplicarPago(e, { fecha: f, monto }, PU).estado;   // paga IVA + interés de la cuota
    }
    const { e: fin, eventos } = eodHasta(e, '2026-05-14', '2026-06-12', PU);
    expect(eventos.find(x => x.tipo === 'TRASPASO_ETAPA3')).toMatchObject({ fecha: '2026-06-12', criterio: 'MORA_PRINCIPAL', dias_mora_principal: 30, dias_mora_intereses: 0 });
    expect(fin.etapa_riesgo).toBe('ETAPA_3');
  });
});

describe('(c) candado de reestructuras', () => {
  it('reestructurado en Etapa 3: se queda en Etapa 3 hasta completar 3 pagos sostenidos', () => {
    const r = svc.reestructurar(creditoVencido(), calendarioNuevo(6, '2026-06-13'), '2026-05-20');
    expect(r.estado).toMatchObject({
      etapa_riesgo: 'ETAPA_3', sub_estatus_cartera: 'OBSERVACION_PAGO_SOSTENIDO', contador_pago_sostenido: 0,
      es_reestructurado: true, dias_mora_maximo: 0,
    });
    expect(r.eventos[0]).toEqual({ tipo: 'REESTRUCTURA', etapa: 'ETAPA_3', cuotas_nuevas: 6, cuotas_sustituidas: 12 });
    // Las cuotas nuevas siguen la numeración (13…18); las viejas no liquidadas se sustituyen.
    expect(r.estado.cuotas.map(c => c.numero)).toEqual([13, 14, 15, 16, 17, 18]);

    let e = r.estado;
    for (const [i, f] of ['2026-06-13', '2026-07-13'].entries()) {
      e = svc.cierreDiario(e, f, P).estado;
      const pago = svc.aplicarPago(e, { fecha: f, monto: CUOTA_NUEVA }, P);
      e = pago.estado;
      expect(e).toMatchObject({ etapa_riesgo: 'ETAPA_3', sub_estatus_cartera: 'OBSERVACION_PAGO_SOSTENIDO', contador_pago_sostenido: i + 1 });
    }
    e = svc.cierreDiario(e, '2026-08-13', P).estado;
    const tercero = svc.aplicarPago(e, { fecha: '2026-08-13', monto: CUOTA_NUEVA }, P);
    expect(tercero.estado).toMatchObject({ etapa_riesgo: 'ETAPA_1', sub_estatus_cartera: 'NORMAL', contador_pago_sostenido: 3 });
    expect(tercero.eventos.map(x => x.tipo)).toEqual(['PAGO_SOSTENIDO_CONTADO', 'CAMBIO_ETAPA', 'REHABILITACION']);
  });

  it('reestructurado en Etapa 3: un atraso bajo el nuevo calendario reinicia el conteo', () => {
    let e = svc.reestructurar(creditoVencido(), calendarioNuevo(6, '2026-06-13'), '2026-05-20').estado;
    e = svc.aplicarPago(svc.cierreDiario(e, '2026-06-13', P).estado, { fecha: '2026-06-13', monto: CUOTA_NUEVA }, P).estado;
    expect(e.contador_pago_sostenido).toBe(1);
    const r = svc.cierreDiario(e, '2026-07-14', P);   // la cuota de julio no se pagó
    expect(r.estado).toMatchObject({ etapa_riesgo: 'ETAPA_3', sub_estatus_cartera: 'VENCIDA', contador_pago_sostenido: 0 });
  });

  it('reestructurado en Etapa 2: ponerse al corriente NO lo regresa a Etapa 1; sólo el pago sostenido', () => {
    const enE2 = eodHasta(credito(), '2026-02-13', '2026-03-20').e;
    expect(enE2.etapa_riesgo).toBe('ETAPA_2');
    let e = svc.reestructurar(enE2, calendarioNuevo(6, '2026-04-13'), '2026-03-20').estado;
    expect(e).toMatchObject({ etapa_riesgo: 'ETAPA_2', sub_estatus_cartera: 'OBSERVACION_PAGO_SOSTENIDO', es_reestructurado: true });
    const fechas = ['2026-04-13', '2026-05-13', '2026-06-13'];
    let ultimo: ReturnType<typeof svc.aplicarPago> | null = null;
    for (const f of fechas) {
      e = svc.cierreDiario(e, f, P).estado;
      expect(e.etapa_riesgo).toBe('ETAPA_2');
      ultimo = svc.aplicarPago(e, { fecha: f, monto: CUOTA_NUEVA }, P);
      e = ultimo.estado;
      if (f !== fechas[2]) expect(e.etapa_riesgo).toBe('ETAPA_2');   // al corriente, pero sigue en Etapa 2
    }
    expect(e).toMatchObject({ etapa_riesgo: 'ETAPA_1', sub_estatus_cartera: 'NORMAL' });
    expect(ultimo!.eventos).toContainEqual({ tipo: 'REGRESO_ETAPA1', motivo: 'PAGO_SOSTENIDO' });
  });

  it('reestructurado en Etapa 1: sigue en Etapa 1, sin observación', () => {
    const r = svc.reestructurar(credito(), calendarioNuevo(12, '2026-03-13'), '2026-02-01');
    expect(r.estado).toMatchObject({ etapa_riesgo: 'ETAPA_1', sub_estatus_cartera: 'NORMAL', es_reestructurado: true });
    expect(r.eventos.map(x => x.tipo)).toEqual(['REESTRUCTURA']);
  });

  it('valida el nuevo calendario', () => {
    expect(() => svc.reestructurar(credito(), [], '2026-02-01')).toThrow(/no tiene cuotas/);
    expect(() => svc.reestructurar(credito(), calendarioNuevo(1, '2026-01-15'), '2026-02-01')).toThrow(/debe vencer después/);
  });
});
