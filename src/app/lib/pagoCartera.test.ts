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
