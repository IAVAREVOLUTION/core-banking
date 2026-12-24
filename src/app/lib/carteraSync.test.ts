/**
 * Sincronización devengo → Cartera Banca de Desarrollo: qué avisos se emiten, cambian de
 * estatus, se cancelan o se borran después de cada cierre u operación, y cómo se reparte
 * un cobro del devengo entre las líneas de los avisos.
 */
import { describe, it, expect } from 'vitest';
import {
  cobradoPorConcepto, esFinDeMes, estatusAviso, planSincronizacion, repartirEnLineas,
  type FacturaExistente,
} from '../../../supabase/functions/_shared/carteraSync';
import type { CuotaDevengo } from '../../../supabase/functions/_shared/carteraSeed';

const cuota = (numero: number, venc: string, extra: Partial<CuotaDevengo> = {}): CuotaDevengo => ({
  numero, fecha_vencimiento: venc, capital: 1_000, interes: 100, iva: 16, monto_pagado: 0, estatus_cuota: 'PENDIENTE',
  fecha_liquidacion: null, ...extra,
});
const factura = (id: number, venc: string, estatus: string, extra: Partial<FacturaExistente> = {}): FacturaExistente => ({
  id, documento: `AV-X-${id}`, fecha_compromiso: venc, estatus, sub_tipo: 'Amortizacion',
  lineas: [
    { id: id * 10 + 1, cve: 'INTERES', monto: 100, pagado: 0 },
    { id: id * 10 + 2, cve: 'IVA_INT', monto: 16, pagado: 0 },
    { id: id * 10 + 3, cve: 'CAPITAL', monto: 1_000, pagado: 0 },
  ],
  ...extra,
});
const base = { clave: 'X', fechaDesembolso: '2026-01-13', activo: true };

describe('planSincronizacion()', () => {
  const cuotas = [cuota(1, '2026-02-13'), cuota(2, '2026-03-13'), cuota(3, '2026-04-13')];

  it('emite el aviso cuando la fecha valor llega al vencimiento (amortización Facturada)', () => {
    // Fecha valor 12-feb: la cuota del 13-feb aún no se emite.
    expect(planSincronizacion({ ...base, fecha: '2026-02-13', fechaValor: '2026-02-12', cuotas, facturas: [] }).crear).toEqual([]);
    const p = planSincronizacion({ ...base, fecha: '2026-02-14', fechaValor: '2026-02-13', cuotas, facturas: [] });
    expect(p.crear.map(a => [a.documento, a.fechaEmision, a.estatus, a.total])).toEqual([['AV-X-01', '2026-02-13', 'Exigible', 1_116]]);
    expect(p.crear[0].lineas.map(l => l.cve)).toEqual(['INTERES', 'IVA_INT', 'CAPITAL']);
  });

  it('sin fecha valor usa el día anterior a la fecha operativa', () => {
    expect(planSincronizacion({ ...base, fecha: '2026-02-13', cuotas, facturas: [] }).crear).toEqual([]);
    expect(planSincronizacion({ ...base, fecha: '2026-02-14', cuotas, facturas: [] }).crear.map(a => a.estatus)).toEqual(['Exigible']);
  });

  it('el aviso con el estatus anterior pasa a Exigible el día del vencimiento', () => {
    const p = planSincronizacion({ ...base, fecha: '2026-02-14', fechaValor: '2026-02-13', cuotas, facturas: [factura(1, '2026-02-13', 'Vencido')] });
    expect(p.estatus).toEqual([{ id: 1, estatus: 'Exigible' }]);
  });

  it('pagado en parte: Parcial mientras no vence; Vencida si vence sin cubrir el 100 %', () => {
    const abonado = factura(1, '2026-02-13', 'Exigible');
    abonado.lineas = abonado.lineas.map(l => l.cve === 'INTERES' ? { ...l, pagado: 100 } : l);
    expect(planSincronizacion({ ...base, fecha: '2026-02-14', fechaValor: '2026-02-13', cuotas, facturas: [abonado] }).estatus)
      .toEqual([{ id: 1, estatus: 'Parcial' }]);
    expect(planSincronizacion({ ...base, fecha: '2026-02-15', fechaValor: '2026-02-14', cuotas, facturas: [{ ...abonado, estatus: 'Parcial' }] }).estatus)
      .toEqual([{ id: 1, estatus: 'Vencida' }]);
  });

  it('abono del devengo antes de vencer: el aviso se emite Parcial', () => {
    const p = planSincronizacion({
      ...base, fecha: '2026-02-06', fechaValor: '2026-02-05', facturas: [],
      cuotas: [cuota(1, '2026-02-13', { estatus_cuota: 'PAGADA_PARCIAL', monto_pagado: 500 }), ...cuotas.slice(1)],
    });
    expect(p.crear.map(a => [a.numero, a.estatus])).toEqual([[1, 'Parcial']]);
  });

  it('pagada antes de vencer: se emite y queda Pagado, sea cual sea la fecha', () => {
    const p = planSincronizacion({
      ...base, fecha: '2026-02-06', fechaValor: '2026-02-05', facturas: [],
      cuotas: [cuota(1, '2026-02-13', { estatus_cuota: 'PAGADA', monto_pagado: 1_116 }), ...cuotas.slice(1)],
    });
    expect(p.crear.map(a => [a.numero, a.estatus])).toEqual([[1, 'Pagada']]);
  });

  it('vencido sin pagar → Vencido al día siguiente del vencimiento; pagado en el devengo → Pagado', () => {
    const f1 = factura(1, '2026-02-13', 'Pendiente');
    const vencido = planSincronizacion({ ...base, fecha: '2026-02-15', fechaValor: '2026-02-14', cuotas, facturas: [f1] });
    expect(vencido.estatus).toEqual([{ id: 1, estatus: 'Vencida' }]);
    const pagado = planSincronizacion({
      ...base, fecha: '2026-02-14', facturas: [{ ...f1, estatus: 'Vencido' }],
      cuotas: [cuota(1, '2026-02-13', { estatus_cuota: 'PAGADA', monto_pagado: 1_116 }), ...cuotas.slice(1)],
    });
    expect(pagado.estatus).toEqual([{ id: 1, estatus: 'Pagada' }]);
  });

  it('Pagada si Cartera ya cobró y el devengo aún no (migra el estatus anterior); respeta avisos creados en Cartera', () => {
    const conPago = factura(1, '2026-02-13', 'Pagado', { documento: 'FAC-1' });
    conPago.lineas = conPago.lineas.map(l => ({ ...l, pagado: l.monto }));
    const p = planSincronizacion({ ...base, fecha: '2026-02-20', cuotas, facturas: [conPago] });
    expect(p.estatus).toEqual([{ id: 1, estatus: 'Pagada' }]);
    expect(p.crear).toEqual([]);
    expect(planSincronizacion({ ...base, fecha: '2026-02-20', cuotas, facturas: [{ ...conPago, estatus: 'Pagada' }] }).estatus).toEqual([]);
  });

  it('migra el aviso de liquidación pagado al estatus Pagada', () => {
    const liq = factura(9, '2026-02-14', 'Pagado', { documento: 'LIQ-X-20260214', sub_tipo: 'Liquidacion' });
    expect(planSincronizacion({ ...base, activo: false, fecha: '2026-02-20', cuotas: [], facturas: [liq] }).estatus).toEqual([{ id: 9, estatus: 'Pagada' }]);
  });

  it('estatusAviso(): Pagada al 100 % en cualquier fecha; Vencida gana a Parcial', () => {
    const fv = '2026-02-13';
    expect(estatusAviso({ total: 100, pagado: 0, vencimiento: fv, fechaValor: fv })).toBe('Exigible');
    expect(estatusAviso({ total: 100, pagado: 40, vencimiento: fv, fechaValor: fv })).toBe('Parcial');
    expect(estatusAviso({ total: 100, pagado: 40, vencimiento: '2026-02-12', fechaValor: fv })).toBe('Vencida');
    expect(estatusAviso({ total: 100, pagado: 100, vencimiento: '2026-01-01', fechaValor: fv })).toBe('Pagada');
    expect(estatusAviso({ total: 100, pagado: 100, vencimiento: '2026-03-01', fechaValor: fv })).toBe('Pagada');
  });

  it('reversión del cierre: borra el aviso propio sin pagos que aún no tocaba emitir', () => {
    const p = planSincronizacion({ ...base, fecha: '2026-02-13', fechaValor: '2026-02-12', cuotas, facturas: [factura(1, '2026-02-13', 'Pendiente')] });
    expect(p.borrar).toEqual([1]);
  });

  it('reestructura: cancela el aviso de Cartera de una cuota que ya no existe y borra el propio', () => {
    const ajeno = factura(7, '2026-03-13', 'Vencido', { documento: 'FAC-7' });
    const propio = factura(8, '2026-04-13', 'Pendiente');
    const p = planSincronizacion({ ...base, fecha: '2026-04-05', cuotas: [cuotas[0]], facturas: [ajeno, propio] });
    expect(p.estatus).toEqual([{ id: 7, estatus: 'Cancelado' }]);
    expect(p.borrar).toEqual([8]);
  });

  it('crédito liquidado: no emite avisos y cancela los que quedaron sin pagar', () => {
    const p = planSincronizacion({ ...base, activo: false, fecha: '2026-03-10', cuotas, facturas: [factura(2, '2026-03-13', 'Pendiente', { documento: 'FAC-2' })] });
    expect(p.crear).toEqual([]);
    expect(p.estatus).toEqual([{ id: 2, estatus: 'Cancelado' }]);
  });

  it('pone al día el importe de un aviso sin pagos (IVA recalculado en el devengo)', () => {
    const p = planSincronizacion({
      ...base, fecha: '2026-02-14', facturas: [factura(1, '2026-02-13', 'Pendiente')],
      cuotas: [cuota(1, '2026-02-13', { iva: 15.99 }), ...cuotas.slice(1)],
    });
    expect(p.montos).toEqual([{ id: 1, total: 1_115.99, lineas: [{ id: 12, monto: 15.99 }] }]);
  });
});

describe('reparto de cobros', () => {
  it('lo cobrado de una cuota por concepto', () => {
    expect(cobradoPorConcepto({ iva: 160, interes: 1_000, capital: 33_002.21 }, { iva: 0, interes: 0, capital: 0 }))
      .toEqual({ IVA_INT: 160, INTERES: 1_000, CAPITAL: 33_002.21 });
  });

  it('reparte por concepto en el orden de las líneas y devuelve el resto', () => {
    const lineas = [
      { facturaId: 1, lineaId: 11, cve: 'INTERES', pendiente: 100 },
      { facturaId: 1, lineaId: 12, cve: 'IVA_INT', pendiente: 16 },
      { facturaId: 1, lineaId: 13, cve: 'CAPITAL', pendiente: 1_000 },
      { facturaId: 2, lineaId: 21, cve: 'INTERES', pendiente: 100 },
    ];
    const r = repartirEnLineas(lineas, { INTERES: 150, IVA_INT: 16, CAPITAL: 5_000 });
    expect(r.aplicado.map(a => [a.lineaId, a.monto])).toEqual([[11, 100], [12, 16], [13, 1_000], [21, 50]]);
    expect(r.resto).toEqual({ CAPITAL: 4_000, INTERES: 0, IVA_INT: 0 });
  });

  it('fin de mes', () => {
    expect(esFinDeMes('2026-01-31')).toBe(true);
    expect(esFinDeMes('2026-02-28')).toBe(true);
    expect(esFinDeMes('2026-02-27')).toBe(false);
  });
});
