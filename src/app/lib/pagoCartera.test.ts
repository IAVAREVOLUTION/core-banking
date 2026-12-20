import { describe, expect, it } from 'vitest';
import { claveAviso, componentesDePago } from '../../../supabase/functions/_shared/pagoCartera';
import { claveConcepto } from './prelacionCargos';

describe('pago de Cartera → componentes del devengo', () => {
  it('suma capital, interés e IVA del interés; el resto va a "otros"', () => {
    expect(componentesDePago([
      { cve: 'CAPITAL', monto: 129137.12 }, { cve: 'INTERES', monto: 83333.33 }, { cve: 'IVA_INT', monto: 13333.33 },
      { cve: 'SEGURO', monto: 50 }, { cve: 'IVA_SEG', monto: 8 }, { cve: 'MORATORIO', monto: 10 },
      { cve: 'CAPITAL', monto: 0.01 }, { cve: 'INTERES', monto: 0 }, { cve: 'IVA_INT', monto: -5 },
    ])).toEqual({
      capital: 129137.13, interes: 83333.33, iva: 13333.33,
      otros: [{ cve: 'SEGURO', monto: 50 }, { cve: 'IVA_SEG', monto: 8 }, { cve: 'MORATORIO', monto: 10 }],
    });
  });
  it('acepta nombres del Taller igual que la prelación de cargos', () => {
    for (const n of ['Interés Ordinario', 'Iva Interés', 'CAPITAL', 'IVA', 'Comisión por apertura', 'Iva Comisión', 'Seguro de vida']) {
      expect(claveAviso(n)).toBe(claveConcepto(n));
    }
    expect(componentesDePago([{ cve: 'Interés Ordinario', monto: 10 }, { cve: 'Iva Interés', monto: 1.6 }]))
      .toMatchObject({ interes: 10, iva: 1.6, capital: 0 });
  });
  it('sin conceptos válidos todo queda en cero', () => {
    expect(componentesDePago([])).toEqual({ capital: 0, interes: 0, iva: 0, otros: [] });
  });
});

import { conceptosPendientesAviso } from './pagoCarteraDevengo';

describe('líneas pendientes de un aviso de Cobranza', () => {
  it('monto de la línea menos lo pagado a esa línea; ignora otros avisos, cancelados y pagos sin línea', () => {
    const detalle = [
      { id: 1, cve_subproducto: 'CAPITAL', subtotal: '100000000.00' },
      { id: 2, cve_subproducto: 'INTERES', subtotal: '2000000.00' },
      { id: 3, cve_subproducto: 'IVA_INT', subtotal: null, monto: '$320,000.00' },
    ];
    const pagos = [
      { factura_id: 101, detalle_linea_id: 2, monto: '$500,000.00', estatus: 'Aplicado' },
      { factura_id: 101, detalle_linea_id: 2, monto: '100.00', estatus: 'Cancelado' },
      { factura_id: 999, detalle_linea_id: 1, monto: '5.00', estatus: 'Aplicado' },
      { factura_id: 101, detalle_linea_id: null, monto: '7.00', estatus: 'Aplicado' },
    ];
    expect(conceptosPendientesAviso(101, detalle, pagos)).toEqual([
      { cve: 'CAPITAL', monto: 100_000_000 }, { cve: 'INTERES', monto: 1_500_000 }, { cve: 'IVA_INT', monto: 320_000 },
    ]);
  });
});
