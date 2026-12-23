/**
 * Sincronización devengo → Cartera Banca de Desarrollo: qué avisos se emiten, cambian de
 * estatus, se cancelan o se borran después de cada cierre u operación, y cómo se reparte
 * un cobro del devengo entre las líneas de los avisos.
 */
import { describe, it, expect } from 'vitest';
import {
  cobradoPorConcepto, esFinDeMes, planSincronizacion, repartirEnLineas,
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

  it('emite el aviso 10 días antes del vencimiento, al cerrar ese día', () => {
    // Cerrado el 02-feb (F = 03-feb): la cuota del 13-feb se emite (emisión 03-feb < F? no → todavía no).
    expect(planSincronizacion({ ...base, fecha: '2026-02-03', cuotas, facturas: [] }).crear).toEqual([]);
    const p = planSincronizacion({ ...base, fecha: '2026-02-04', cuotas, facturas: [] });
    expect(p.crear.map(a => [a.documento, a.fechaEmision, a.estatus, a.total])).toEqual([['AV-X-01', '2026-02-03', 'Pendiente', 1_116]]);
    expect(p.crear[0].lineas.map(l => l.cve)).toEqual(['INTERES', 'IVA_INT', 'CAPITAL']);
  });

  it('vencido sin pagar → Vencido; pagado en el devengo → Pagado', () => {
    const f1 = factura(1, '2026-02-13', 'Pendiente');
    const vencido = planSincronizacion({ ...base, fecha: '2026-02-14', cuotas, facturas: [f1] });
    expect(vencido.estatus).toEqual([{ id: 1, estatus: 'Vencido' }]);
    const pagado = planSincronizacion({
      ...base, fecha: '2026-02-14', facturas: [{ ...f1, estatus: 'Vencido' }],
      cuotas: [cuota(1, '2026-02-13', { estatus_cuota: 'PAGADA', monto_pagado: 1_116 }), ...cuotas.slice(1)],
    });
    expect(pagado.estatus).toEqual([{ id: 1, estatus: 'Pagado' }]);
  });

  it('conserva Pagado si Cartera ya cobró y el devengo aún no; respeta avisos creados en Cartera', () => {
    const conPago = factura(1, '2026-02-13', 'Pagado', { documento: 'FAC-1' });
    conPago.lineas = conPago.lineas.map(l => ({ ...l, pagado: l.monto }));
    const p = planSincronizacion({ ...base, fecha: '2026-02-20', cuotas, facturas: [conPago] });
    expect(p.estatus).toEqual([]);
    expect(p.crear).toEqual([]);
  });

  it('reversión del cierre: borra el aviso propio sin pagos que aún no tocaba emitir', () => {
    const p = planSincronizacion({ ...base, fecha: '2026-02-03', cuotas, facturas: [factura(1, '2026-02-13', 'Pendiente')] });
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
      ...base, fecha: '2026-02-10', facturas: [factura(1, '2026-02-13', 'Pendiente')],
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
