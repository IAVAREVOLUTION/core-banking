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
    expect(eventos.find(x => x.tipo === 'CAMBIO_ETAPA' && x.a === 'ETAPA_2').fecha).toBe('2026-03-16');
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
