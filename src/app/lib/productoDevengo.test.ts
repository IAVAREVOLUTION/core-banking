import { describe, it, expect } from 'vitest';
import {
  normalizarParametrosDevengo, PARAMETROS_DEVENGO_DEFAULT, validarParametrosDevengo,
} from '../../../supabase/functions/_shared/productoDevengo';
import { calendarioMensual, escenario, fechasPuestaAlDia } from '../../../supabase/functions/_shared/demoGobierno';

describe('parámetros fiscales y de devengo del producto', () => {
  it('por omisión: IVA sobre interés nominal y Actual/360', () => {
    expect(normalizarParametrosDevengo({})).toEqual(PARAMETROS_DEVENGO_DEFAULT);
    expect(PARAMETROS_DEVENGO_DEFAULT).toMatchObject({ tipo_base_iva: 'INTERES_NOMINAL', convencion_dias: 'ACT/360' });
  });

  it('gobierno sin base capturada → interés nominal; vivienda → exento; real sólo si se elige', () => {
    expect(normalizarParametrosDevengo({ tipo_cartera: 'COMERCIAL_GOBIERNO' }).tipo_base_iva).toBe('INTERES_NOMINAL');
    expect(normalizarParametrosDevengo({ tipo_cartera: 'CONSUMO' }).tipo_base_iva).toBe('INTERES_NOMINAL');
    expect(normalizarParametrosDevengo({ tipo_cartera: 'VIVIENDA' }).tipo_base_iva).toBe('EXENTO');
    expect(normalizarParametrosDevengo({ tipo_base_iva: 'INTERES_REAL' }).tipo_base_iva).toBe('INTERES_REAL');
  });

  it('rechaza valores fuera de catálogo', () => {
    expect(validarParametrosDevengo({ convencion_dias: 'XIRR' }).convencion_dias).toBeTruthy();
    expect(validarParametrosDevengo({ periodos_gracia_capital: -1 }).periodos_gracia_capital).toBeTruthy();
    expect(() => normalizarParametrosDevengo({ tipo_cartera: 'OTRO' })).toThrow(/tipo_cartera/);
  });
});

describe('calendarios de la demo de gobierno', () => {
  it('gracia de capital: periodos iniciales sólo de intereses y el capital cuadra', () => {
    const cal = calendarioMensual(10_000_000, 12, '2026-02-13', 3);
    expect(cal.slice(0, 3).every(c => c.capital === 0)).toBe(true);
    expect(cal.reduce((s, c) => s + c.capital, 0)).toBeCloseTo(10_000_000, 2);
    expect(cal[11].fechaPago).toBe('2027-01-13');
  });

  it('fin de mes en meses cortos y fechas de puesta al día dentro del rango', () => {
    expect(calendarioMensual(100, 2, '2026-01-31')[1].fechaPago).toBe('2026-02-28');
    const c = escenario('gobierno')!.creditos.find(x => x.clave === 'MUN-BULLET-003')!;
    const f = fechasPuestaAlDia(c, '2026-01-12', [15, 30]);
    expect(f).toContain('2025-12-14');
    expect(f).toContain('2025-12-29');   // día 15 de mora: Etapa 2
    expect(f).not.toContain('2026-01-13');   // día 30: fuera del rango
    expect(f[f.length - 1]).toBe('2026-01-12');
    expect(f.every(x => x > c.fechaDesembolso)).toBe(true);
  });
});
