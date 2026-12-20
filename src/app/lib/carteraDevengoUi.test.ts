import { describe, expect, it } from 'vitest';
import { calendarioCapitalIgual, sumarMeses } from '@/app/components/cierre-diario/CarteraDevengo';

describe('calendario de reestructura', () => {
  it('suma meses acotando al fin de mes', () => {
    expect(sumarMeses('2026-01-31', 1)).toBe('2026-02-28');
    expect(sumarMeses('2026-11-15', 3)).toBe('2027-02-15');
  });
  it('capital igual con residuo en la última cuota y suma exacta', () => {
    const c = calendarioCapitalIgual(1000, 3, '2026-05-30');
    expect(c.map(f => f.capital)).toEqual([333.33, 333.33, 333.34]);
    expect(c.map(f => f.fecha_vencimiento)).toEqual(['2026-05-30', '2026-06-30', '2026-07-30']);
    const s = calendarioCapitalIgual(48765.43, 7, '2026-01-31');
    expect(Math.round(s.reduce((a, f) => a + f.capital, 0) * 100) / 100).toBe(48765.43);
  });
});
