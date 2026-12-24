/**
 * Precarga de escenarios → Cartera Banca de Desarrollo y cuenta EJE: historial de
 * amortizaciones, avisos, pagos y movimientos coherente con las cuotas del devengo
 * a la fecha del sistema.
 */
import { describe, it, expect } from 'vitest';
import {
  cortesEstadoCuenta, exigibleAvisos, movimientosEje, planCartera, sumarDias,
  type CreditoCartera, type CuotaDevengo,
} from '../../../supabase/functions/_shared/carteraSeed';
import { calendarioMensual, ESCENARIOS } from '../../../supabase/functions/_shared/demoGobierno';

const FECHA = '2026-01-31';

/** Cuotas como las deja el devengo: las primeras `pagadas` liquidadas en su vencimiento. */
function cuotas(principal: number, n: number, primera: string, pagadas: number, tasaMensual = 0.115 / 12): CuotaDevengo[] {
  let saldo = principal;
  return calendarioMensual(principal, n, primera).map((f, i) => {
    const interes = Math.round(saldo * tasaMensual * 100) / 100;
    saldo -= f.capital;
    const pagada = i < pagadas;
    const total = f.capital + interes + Math.round(interes * 0.16 * 100) / 100;
    return {
      numero: f.numero, fecha_vencimiento: f.fechaPago, capital: f.capital, interes, iva: Math.round(interes * 0.16 * 100) / 100,
      monto_pagado: pagada ? total : 0, estatus_cuota: pagada ? 'PAGADA' : f.fechaPago < FECHA ? 'EXIGIBLE' : 'PENDIENTE',
      fecha_liquidacion: pagada ? f.fechaPago : null,
    };
  });
}

const APP: CreditoCartera = {
  clave: 'APP-2025-004', principal: 8_000_000, comision: 120_000, ivaComision: 19_200, fechaDesembolso: '2024-12-31',
  cuotas: cuotas(8_000_000, 24, '2025-01-31', 12),
};
const INFRA: CreditoCartera = {
  clave: 'INFRA-2025-002', principal: 5_000_000, comision: 75_000, ivaComision: 12_000, fechaDesembolso: '2025-10-02',
  cuotas: cuotas(5_000_000, 60, '2025-11-02', 0),
};
const BULLET: CreditoCartera = {
  clave: 'MUN-BULLET-003', principal: 3_000_000, comision: 45_000, ivaComision: 7_200, fechaDesembolso: '2025-07-05',
  cuotas: [{ numero: 1, fecha_vencimiento: '2026-01-01', capital: 3_000_000, interes: 172_500, iva: 27_600, monto_pagado: 0,
    estatus_cuota: 'EXIGIBLE', fecha_liquidacion: null }],
};
const NUEVO: CreditoCartera = {
  clave: 'INFRA-2026-001', principal: 10_000_000, comision: 150_000, ivaComision: 24_000, fechaDesembolso: '2026-01-13',
  cuotas: cuotas(10_000_000, 60, '2026-02-13', 0),
};

describe('Cartera de los créditos precargados', () => {
  it('Amortizaciones: una fila por cuota, saldo insoluto que llega a cero', () => {
    const p = planCartera(APP, FECHA);
    expect(p.simulacion).toHaveLength(24);
    expect(p.simulacion[0]).toMatchObject({ no_pago: 1, fecha_pago: '2025-01-31' });
    expect(p.simulacion.at(-1)!.saldo_insoluto).toBe(0);
    for (const f of p.simulacion) expect(f.pago_total).toBeCloseTo(f.pago_capital + f.pago_interes + f.iva_interes, 2);
  });

  it('Avisos con estatus a la fecha: pagados, vencidos y por vencer; las cuotas futuras no tienen aviso', () => {
    const app = planCartera(APP, FECHA);
    // Fecha valor 30/01: la 13 vence el 31/01 y su aviso se emite al cerrar ese día.
    expect(app.resumen).toEqual({ avisos: 12, pagados: 12, vencidos: 0, exigibles: 0 });
    expect(app.avisos.some(a => a.numero === 13)).toBe(false);

    const infra = planCartera(INFRA, FECHA);
    // 3 cuotas vencidas sin pagar; la del 02/02 todavía no tiene aviso.
    expect(infra.resumen).toEqual({ avisos: 3, pagados: 0, vencidos: 3, exigibles: 0 });

    expect(planCartera(BULLET, FECHA).resumen).toEqual({ avisos: 1, pagados: 0, vencidos: 1, exigibles: 0 });
    expect(planCartera(NUEVO, FECHA).resumen.avisos).toBe(0);
    // Vence justo en la fecha valor → aviso Exigible (amortización Facturada).
    expect(planCartera(APP, '2026-02-01').avisos.at(-1)).toMatchObject({ numero: 13, estatus: 'Exigible', fechaEmision: '2026-01-31' });
  });

  it('cada aviso desglosa interés, IVA del interés y capital en ese orden de prelación y suma su total', () => {
    for (const a of planCartera(APP, FECHA).avisos) {
      expect(a.lineas.map(l => l.cve)).toEqual(['INTERES', 'IVA_INT', 'CAPITAL']);
      expect(a.lineas.map(l => l.orden)).toEqual([1, 2, 3]);
      expect(a.total).toBeCloseTo(a.lineas.reduce((s, l) => s + l.monto, 0), 2);
      expect(a.fechaEmision).toBe(a.fechaCompromiso);
      expect(a.fechaEmision < FECHA).toBe(true);
      expect(a.documento).toMatch(/^AV-APP-2025-004-\d{2}$/);
    }
  });

  it('el aviso nunca se emite antes de la disposición', () => {
    const corto: CreditoCartera = { ...NUEVO, fechaDesembolso: '2026-01-15', cuotas: cuotas(1_000, 1, '2026-01-10', 0) };
    expect(planCartera(corto, FECHA).avisos[0].fechaEmision).toBe('2026-01-15');
  });

  it('sólo los avisos pagados llevan pago, con la fecha de liquidación de la cuota', () => {
    const p = planCartera(APP, FECHA);
    for (const a of p.avisos) {
      if (a.estatus === 'Pagada') expect(a.pago).toEqual({ fecha: a.fechaCompromiso, referencia: `PAG-APP-2025-004-${String(a.numero).padStart(2, '0')}` });
      else expect(a.pago).toBeNull();
    }
  });

  it('Movimientos del crédito: disposición y un abono por pago; el saldo final es el capital insoluto', () => {
    const p = planCartera(APP, FECHA);
    expect(p.movimientos).toHaveLength(13);
    expect(p.movimientos[0]).toMatchObject({ tipo: 'Cargo', monto: 8_000_000, saldoInicial: 0, saldoFinal: 8_000_000 });
    const capitalPagado = APP.cuotas.slice(0, 12).reduce((s, q) => s + q.capital, 0);
    expect(p.saldoCapital).toBeCloseTo(8_000_000 - capitalPagado, 2);
    for (let i = 1; i < p.movimientos.length; i++) expect(p.movimientos[i].saldoInicial).toBe(p.movimientos[i - 1].saldoFinal);
    expect(planCartera(INFRA, FECHA).saldoCapital).toBe(5_000_000);
  });
});

describe('Cuenta EJE del cliente', () => {
  const todos = [NUEVO, INFRA, BULLET, APP];

  it('depósito inicial, disposición neta de cada crédito y por cada pago su abono y su cargo, en orden de fecha', () => {
    const { movimientos, saldo } = movimientosEje(todos, FECHA, 1_000_000);
    expect(movimientos[0]).toMatchObject({ tipo: 'Abono', referencia: 'DEP-INICIAL', monto: 1_000_000, fechaOperacion: '2024-12-30' });
    expect(movimientos.filter(m => m.referencia.startsWith('DISP-'))).toHaveLength(4);
    expect(movimientos.filter(m => m.tipo === 'Cargo')).toHaveLength(12);
    expect(movimientos.filter(m => m.concepto.startsWith('Pago referenciado'))).toHaveLength(12);
    const cargo = movimientos.findIndex(m => m.concepto === 'Pago de Crédito APP-2025-004 — cuota 1');
    expect(movimientos[cargo - 1]).toMatchObject({ tipo: 'Abono', concepto: 'Pago referenciado — crédito APP-2025-004', monto: movimientos[cargo].monto });
    const fechas = movimientos.map(m => m.fechaOperacion);
    expect([...fechas].sort()).toEqual(fechas);
    for (let i = 1; i < movimientos.length; i++) expect(movimientos[i].saldoInicial).toBe(movimientos[i - 1].saldoFinal);
    expect(saldo).toBe(movimientos.at(-1)!.saldoFinal);
    expect(new Set(movimientos.map(m => m.id)).size).toBe(movimientos.length);
  });

  it('con el depósito que calcula la precarga, el saldo nunca es negativo y alcanza para pagar lo exigible', () => {
    const neto = todos.reduce((s, c) => s + c.principal - c.comision - c.ivaComision, 0);
    const pagado = todos.reduce((s, c) => s + planCartera(c, FECHA).avisos.filter(a => a.pago).reduce((t, a) => t + a.total, 0), 0);
    const exigible = exigibleAvisos(todos, FECHA);
    const deposito = Math.ceil((Math.max(0, exigible + pagado - neto) + 1_000_000) / 100_000) * 100_000;
    const { movimientos, saldo } = movimientosEje(todos, FECHA, deposito);
    expect(Math.min(...movimientos.map(m => m.saldoFinal))).toBeGreaterThanOrEqual(0);
    expect(saldo).toBeGreaterThanOrEqual(exigible + 1_000_000 - 0.01);
  });
});

describe('Cortes de estado de cuenta', () => {
  it('fin de cada mes desde la disposición y el último día cerrado', () => {
    expect(cortesEstadoCuenta('2025-10-02', FECHA)).toEqual(['2025-10-31', '2025-11-30', '2025-12-31', '2026-01-30']);
    expect(cortesEstadoCuenta('2026-01-13', FECHA)).toEqual(['2026-01-30']);
    expect(cortesEstadoCuenta('2024-12-31', FECHA)[0]).toBe('2024-12-31');
    expect(cortesEstadoCuenta('2026-01-31', FECHA)).toEqual([]);
  });

  it('cada crédito dispuesto antes de la fecha del sistema tiene al menos un corte', () => {
    for (const e of ESCENARIOS) for (const c of e.creditos) {
      expect(cortesEstadoCuenta(c.fechaDesembolso, e.fecha).length > 0).toBe(c.fechaDesembolso < e.fecha);
    }
  });
});
