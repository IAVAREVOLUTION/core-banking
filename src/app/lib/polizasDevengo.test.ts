import { describe, it, expect } from 'vitest';
import seedBase from '../../../supabase/migrations/20261217000100_seed_eventos_contables_credito.sql?raw';
import seedEtapa2 from '../../../supabase/migrations/20261217000500_etapa2_bullet_reestructura.sql?raw';
import seedReservas from '../../../supabase/migrations/20261217000700_estimaciones_preventivas.sql?raw';

/** El catálogo se siembra en tres migraciones: la base, la de Etapa 2 y la de reservas. */
const seedSql = `${seedBase}\n${seedEtapa2}\n${seedReservas}`;
import {
  agruparRenglones, CMP, COMPONENTES, construirPoliza, CTA, CUENTAS, EVENTOS, EVT, fusionarMotorContable,
  movimientosCambioEtapa2, movimientosDevengo, movimientosOriginacion, movimientosPago, movimientosPagoE3, movimientosPrepago, movimientosPrepagoE3,
  movimientosRehabilitacion, movimientosReserva, movimientosTraspasoE3,
  payloadPoliza, PLANTILLA, plantillaMotorContable,
  type CatalogosContables, type Movimiento, type PartidaPoliza, type RenglonAuxiliar,
} from '../../../supabase/functions/_shared/polizasDevengo';

const catalogos: CatalogosContables = {
  eventos: EVENTOS.map((e, i) => ({ id: `ev-${i}`, codigo: e.codigo, evento: e.evento })),
  componentes: COMPONENTES.map((c, i) => ({ id: `co-${i}`, codigo: c.codigo, nombre: c.nombre })),
  cuentas: CUENTAS.map((c, i) => ({ id: `cu-${i}`, cuenta_gl: c.cuenta_gl, nombre: c.nombre })),
};
const motor = plantillaMotorContable(catalogos);

const renglones = (movs: Movimiento[], over: Partial<RenglonAuxiliar> = {}): RenglonAuxiliar[] =>
  movs.map(m => ({
    credito_id: 'c1', fecha_operativa: '2026-03-31', producto_id: 'p1', moneda: 'MXN', etapa: 1,
    evento_codigo: m.evento, componente_codigo: m.componente, monto: m.monto, ...over,
  }));

/** Saldo neto por cuenta (cargos − abonos). */
const saldos = (partidas: PartidaPoliza[]) => {
  const m: Record<string, number> = {};
  for (const p of partidas) {
    m[p.cuenta_contable_gl] = Math.round(((m[p.cuenta_contable_gl] || 0) + Number(p.debito || 0) - Number(p.credito || 0)) * 100) / 100;
  }
  return m;
};

const polizaDe = (movs: Movimiento[]) => {
  const [g] = agruparRenglones(renglones(movs));
  return construirPoliza(g, motor);
};

describe('seed SQL = catálogo del código', () => {
  it('contiene todas las cuentas, eventos y componentes', () => {
    for (const c of CUENTAS) expect(seedSql).toContain(`'${c.cuenta_gl}', '${c.nombre}'`);
    for (const e of EVENTOS) expect(seedSql).toContain(`('${e.codigo}', '${e.evento}'`);
    const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    for (const c of COMPONENTES) expect(seedSql).toMatch(new RegExp(`\\('${c.codigo}',\\s*'${esc(c.nombre)}'\\)`));
  });

  it('la plantilla sólo usa cuentas y componentes del catálogo', () => {
    expect(motor).toHaveLength(PLANTILLA.length);
    expect(() => plantillaMotorContable({ ...catalogos, cuentas: catalogos.cuentas.slice(1) })).toThrow(/cuenta 1101-01/);
  });
});

describe('EVT_CR_ORIG', () => {
  it('Bancos recibe el abono neto: Principal − Comisión − IVA comisión', () => {
    const p = polizaDe(movimientosOriginacion({ principal: 100_000, comision: 2_000, ivaComision: 320 }));
    expect(p.ok).toBe(true);
    const s = saldos(p.partidas);
    expect(s[CTA.CARTERA_E1]).toBe(100_000);
    expect(s[CTA.BANCOS]).toBe(-97_680);
    expect(s[CTA.COMISION_ANTICIPADA_E1]).toBe(-2_000);
    expect(s[CTA.IVA_TRASLADADO_COBRADO]).toBe(-320);
    expect(p.totalDebito).toBe(p.totalCredito);
  });
});

describe('EVT_CR_DEV_EOD', () => {
  it('ingresos = interés efectivo; IVA a "por trasladar"', () => {
    const p = polizaDe(movimientosDevengo({ destino: 'BALANCE', interesNominal: 80, amortizacionComision: 5.5, ivaInteres: 12.8 }));
    const s = saldos(p.partidas);
    expect(s[CTA.INGRESO_INTERESES]).toBe(-85.5);
    expect(s[CTA.INT_DEV_E1]).toBe(80);
    expect(s[CTA.DEUDORES_IVA_E1]).toBe(12.8);
    expect(s[CTA.COMISION_ANTICIPADA_E1]).toBe(5.5);
    expect(s[CTA.IVA_POR_TRASLADAR]).toBe(-12.8);
  });

  it('amortización negativa invierte el par en vez de perderse', () => {
    const p = polizaDe(movimientosDevengo({ destino: 'BALANCE', interesNominal: 80, amortizacionComision: -3, ivaInteres: 0 }));
    expect(p.ok).toBe(true);
    expect(saldos(p.partidas)[CTA.COMISION_ANTICIPADA_E1]).toBe(-3);
  });

  it('Etapa 3 va a cuentas de orden, sin amortización', () => {
    const movs = movimientosDevengo({ destino: 'CUENTAS_ORDEN', interesNominal: 80, amortizacionComision: 5, ivaInteres: 12.8 });
    expect(movs.every(m => m.evento === EVT.DEV_E3_ORD)).toBe(true);
    const s = saldos(polizaDe(movs).partidas);
    expect(s[CTA.CO_INTERESES_E3]).toBe(80);
    expect(s[CTA.CO_IVA_E3]).toBe(12.8);
    expect(s[CTA.CO_CONTRACUENTA_E3]).toBe(-92.8);
    expect(s[CTA.INGRESO_INTERESES]).toBeUndefined();
  });
});

describe('EVT_CR_PAGO_ORD y EVT_CR_PREPAGO', () => {
  it('cobro: Bancos por la cuota con IVA y el IVA pasa a trasladado cobrado', () => {
    const s = saldos(polizaDe(movimientosPago({ capital: 10_000, interes: 2_000, ivaInteres: 320 })).partidas);
    expect(s[CTA.BANCOS]).toBe(12_320);
    expect(s[CTA.CARTERA_E1]).toBe(-10_000);
    expect(s[CTA.INT_DEV_E1]).toBe(-2_000);
    expect(s[CTA.DEUDORES_IVA_E1]).toBe(-320);
    expect(s[CTA.IVA_POR_TRASLADAR]).toBe(320);
    expect(s[CTA.IVA_TRASLADADO_COBRADO]).toBe(-320);
  });

  it('prepago: acelera la comisión contra ingresos por aceleración', () => {
    const s = saldos(polizaDe(movimientosPrepago({ capital: 50_000, interes: 300, ivaInteres: 48, aceleracion: 900 })).partidas);
    expect(s[CTA.BANCOS]).toBe(50_348);
    expect(s[CTA.COMISION_ANTICIPADA_E1]).toBe(900);
    expect(s[CTA.INGRESO_ACELERACION]).toBe(-900);
  });
});

describe('EVT_CR_TRASP_E3', () => {
  it('reclasifica cada saldo de Etapa 1 a Etapa 3', () => {
    const s = saldos(polizaDe(movimientosTraspasoE3({ capital: 70_000, interesDevengado: 4_000, ivaDevengado: 640, comisionPendiente: 1_200 })).partidas);
    expect(s[CTA.CARTERA_E3]).toBe(70_000);
    expect(s[CTA.CARTERA_E1]).toBe(-70_000);
    expect(s[CTA.INT_DEV_E3]).toBe(4_000);
    expect(s[CTA.DEUDORES_IVA_E3]).toBe(640);
    expect(s[CTA.COMISION_ANTICIPADA_E1]).toBe(1_200);
    expect(s[CTA.COMISION_ANTICIPADA_E3]).toBe(-1_200);
  });
});

describe('EVT_CR_PREPAGO_E3', () => {
  it('liquida Etapa 3, reconoce cuentas de orden al cobrarse y acelera la comisión congelada', () => {
    const p = polizaDe(movimientosPrepagoE3({ capital: 40_000, interesBalance: 1_000, interesOrden: 600, ivaBalance: 160, ivaOrden: 96, aceleracion: 700 }));
    expect(p.ok).toBe(true);
    const s = saldos(p.partidas);
    expect(s[CTA.BANCOS]).toBe(41_856);
    expect(s[CTA.CARTERA_E3]).toBe(-40_000);
    expect(s[CTA.INT_DEV_E3]).toBe(-1_000);
    expect(s[CTA.DEUDORES_IVA_E3]).toBe(-160);
    expect(s[CTA.INGRESO_INTERESES]).toBe(-600);
    expect(s[CTA.IVA_TRASLADADO_COBRADO]).toBe(-256);
    expect(s[CTA.COMISION_ANTICIPADA_E3]).toBe(700);
    expect(s[CTA.INGRESO_ACELERACION]).toBe(-700);
    expect(s[CTA.CO_CONTRACUENTA_E3]).toBe(696);
  });
});

describe('EVT_CR_PAGO_E3 y EVT_CR_REHAB_E1', () => {
  it('cobro en Etapa 3: balance contra cuentas de Etapa 3; cuentas de orden a resultados y se cancelan', () => {
    const p = polizaDe(movimientosPagoE3({ capital: 10_000, interesBalance: 1_500, interesOrden: 500, ivaBalance: 240, ivaOrden: 80 }));
    expect(p.ok).toBe(true);
    const s = saldos(p.partidas);
    expect(s[CTA.BANCOS]).toBe(12_320);
    expect(s[CTA.CARTERA_E3]).toBe(-10_000);
    expect(s[CTA.INT_DEV_E3]).toBe(-1_500);
    expect(s[CTA.DEUDORES_IVA_E3]).toBe(-240);
    expect(s[CTA.IVA_POR_TRASLADAR]).toBe(240);
    expect(s[CTA.IVA_TRASLADADO_COBRADO]).toBe(-320);   // 240 reclasificado + 80 de cuentas de orden
    expect(s[CTA.INGRESO_INTERESES]).toBe(-500);
    expect(s[CTA.CO_INTERESES_E3]).toBe(-500);
    expect(s[CTA.CO_IVA_E3]).toBe(-80);
    expect(s[CTA.CO_CONTRACUENTA_E3]).toBe(580);
    expect(s[CTA.CARTERA_E1]).toBeUndefined();
  });

  it('rehabilitación: lo pendiente en cuentas de orden pasa a balance de Etapa 1', () => {
    const p = polizaDe(movimientosRehabilitacion({ capital: 40_000, interesDevengado: 0, ivaDevengado: 0, comisionPendiente: 600, interesOrden: 300, ivaOrden: 48 }));
    expect(p.ok).toBe(true);
    const s = saldos(p.partidas);
    expect(s[CTA.CARTERA_E1]).toBe(40_000);
    expect(s[CTA.CARTERA_E3]).toBe(-40_000);
    expect(s[CTA.INT_DEV_E1]).toBe(300);
    expect(s[CTA.INGRESO_INTERESES]).toBe(-300);
    expect(s[CTA.DEUDORES_IVA_E1]).toBe(48);
    expect(s[CTA.IVA_POR_TRASLADAR]).toBe(-48);
    expect(s[CTA.CO_INTERESES_E3]).toBe(-300);
    expect(s[CTA.CO_IVA_E3]).toBe(-48);
    expect(s[CTA.CO_CONTRACUENTA_E3]).toBe(348);
  });
});

describe('agrupación del cierre', () => {
  it('suma por Fecha + Producto + Moneda + Etapa + Evento', () => {
    const dia = (credito: string, etapa: number, producto = 'p1') =>
      renglones(movimientosDevengo({ destino: 'BALANCE', interesNominal: 10, amortizacionComision: 1, ivaInteres: 1.6 }), { credito_id: credito, etapa, producto_id: producto });
    const grupos = agruparRenglones([...dia('c1', 1), ...dia('c2', 1), ...dia('c3', 2), ...dia('c4', 1, 'p2')]);
    expect(grupos).toHaveLength(3);
    const g = grupos.find(x => x.productoId === 'p1' && x.etapa === 1)!;
    expect(g.creditos).toEqual(['c1', 'c2']);
    expect(g.componentes.find(c => c.codigo === CMP.INT_NOMINAL_DEV)!.monto).toBe(20);
  });

  it('payload: póliza sumarizada sin cuenta de cliente; la de un crédito lleva su cuenta', () => {
    const rs = [
      ...renglones(movimientosDevengo({ destino: 'BALANCE', interesNominal: 10, amortizacionComision: 1, ivaInteres: 1.6 })),
      ...renglones(movimientosDevengo({ destino: 'BALANCE', interesNominal: 10, amortizacionComision: 1, ivaInteres: 1.6 }), { credito_id: 'c2' }),
    ];
    const [g] = agruparRenglones(rs);
    const pay = payloadPoliza(g, construirPoliza(g, motor));
    expect(pay.encabezado.account_id).toBeNull();
    expect(pay.encabezado.event_code).toBe(EVT.DEV_EOD);
    expect(pay.encabezado.data.agrupacion).toEqual({ fecha_operativa: '2026-03-31', producto_id: 'p1', moneda: 'MXN', etapa: 1 });
    expect(pay.detalle).toHaveLength(6);
    expect(pay.detalle.reduce((s, d) => s + d.debit_amount - d.credit_amount, 0)).toBeCloseTo(0, 6);

    const [solo] = agruparRenglones(renglones(movimientosPago({ capital: 1, interes: 1, ivaInteres: 0 })));
    expect(payloadPoliza(solo, construirPoliza(solo, motor)).encabezado.account_id).toBe('c1');
  });

  it('sin la guía del evento en el producto, no genera póliza', () => {
    const [g] = agruparRenglones(renglones(movimientosPago({ capital: 1, interes: 1, ivaInteres: 1 })));
    const p = construirPoliza(g, motor.filter(r => r.evento.codigo !== EVT.PAGO_ORD));
    expect(p.ok).toBe(false);
    expect(p.error).toMatch(/Sin configuración/);
  });
});

describe('Motor Contable del producto', () => {
  it('fusionar sustituye las filas de la plantilla y conserva las demás', () => {
    const ajena = { evento: { codigo: 'GPO-FORMAL-001' }, componente: { codigo: 'X' }, debito: {}, credito: {} };
    const vieja = { ...motor[0], debito: { id: 'viejo', cuenta_gl: '9999', nombre: 'Vieja' } };
    const r = fusionarMotorContable([ajena, vieja], motor);
    expect(r).toHaveLength(motor.length + 1);
    expect(r[0]).toBe(ajena);
    expect(r.some(x => x.debito?.cuenta_gl === '9999')).toBe(false);
  });
});

describe('Etapa 2: sustitución de cuentas en construirPoliza', () => {
  const cuentas = catalogos.cuentas;
  const grupoEtapa = (movs: Movimiento[], etapa: number) => agruparRenglones(renglones(movs, { etapa }))[0];
  const devengo = movimientosDevengo({ destino: 'BALANCE', interesNominal: 100, amortizacionComision: 10, ivaInteres: 16 });

  it('un grupo de Etapa 2 usa las cuentas de Etapa 2; uno de Etapa 1 no cambia', () => {
    const e2 = construirPoliza(grupoEtapa(devengo, 2), motor, cuentas);
    expect(e2.ok).toBe(true);
    expect(saldos(e2.partidas)).toEqual({ [CTA.INT_DEV_E2]: 100, [CTA.INGRESO_INTERESES]: -110, [CTA.COMISION_ANTICIPADA_E2]: 10, [CTA.DEUDORES_IVA_E2]: 16, [CTA.IVA_POR_TRASLADAR]: -16 });
    const e1 = construirPoliza(grupoEtapa(devengo, 1), motor, cuentas);
    expect(Object.keys(saldos(e1.partidas))).toContain(CTA.INT_DEV_E1);
  });

  it('sin las cuentas de Etapa 2 en el catálogo la póliza falla (no se contabiliza en Etapa 1)', () => {
    const p = construirPoliza(grupoEtapa(devengo, 2), motor, []);
    expect(p.ok).toBe(false);
    expect(p.error).toMatch(/cuentas de Etapa 2: .*1302-02/);
  });

  it('EVT_CR_TRASP_E2 / EVT_CR_REGRESO_E2_E1 nombran ambas etapas y son inversos', () => {
    const x = { capital: 50_000, capitalExigible: 1_000, interesDevengado: 800, interesExigible: 300, ivaDevengado: 128, comisionPendiente: 900 };
    const ida = saldos(construirPoliza(grupoEtapa(movimientosCambioEtapa2(EVT.TRASP_E2, x), 1), motor, cuentas).partidas);
    expect(ida).toEqual({
      [CTA.CARTERA_E2]: 49_000, [CTA.CARTERA_E1]: -49_000,
      [CTA.CARTERA_EXIGIBLE_E2]: 1_300, [CTA.CARTERA_EXIGIBLE_E1]: -1_300,
      [CTA.INT_DEV_E2]: 500, [CTA.INT_DEV_E1]: -500,
      [CTA.DEUDORES_IVA_E2]: 128, [CTA.DEUDORES_IVA_E1]: -128,
      [CTA.COMISION_ANTICIPADA_E1]: 900, [CTA.COMISION_ANTICIPADA_E2]: -900,
    });
    const vuelta = saldos(construirPoliza(grupoEtapa(movimientosCambioEtapa2(EVT.REGRESO_E2_E1, x), 2), motor, cuentas).partidas);
    for (const [cta, v] of Object.entries(ida)) expect(vuelta[cta]).toBe(-v);
  });
});

describe('EVT_CR_RESERVA', () => {
  it('constitución: cargo a resultados, abono a la estimación complementaria', () => {
    const p = polizaDe(movimientosReserva(1_234.56));
    expect(p.ok).toBe(true);
    const s = saldos(p.partidas);
    expect(s[CTA.GASTO_ESTIMACION]).toBe(1_234.56);
    expect(s[CTA.ESTIMACION_PREVENTIVA]).toBe(-1_234.56);
  });

  it('liberación (monto negativo): asiento inverso', () => {
    const p = polizaDe(movimientosReserva(-500));
    expect(p.ok).toBe(true);
    const s = saldos(p.partidas);
    expect(s[CTA.ESTIMACION_PREVENTIVA]).toBe(500);
    expect(s[CTA.GASTO_ESTIMACION]).toBe(-500);
  });

  it('ajuste cero no genera movimientos', () => {
    expect(movimientosReserva(0)).toEqual([]);
  });
});
