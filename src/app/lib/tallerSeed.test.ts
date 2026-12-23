/**
 * Precarga de escenarios → Taller de Productos: las subpestañas Default, Periodos,
 * Matriz tasa fija, Amortizaciones y Motor Contable de cada producto deben ser
 * coherentes con los créditos que se precargan.
 */
import { describe, it, expect } from 'vitest';
import {
  AMORT_BULLET, AMORTIZACIONES_CATALOGO, datosTallerProducto, ESCENARIOS, plazoMeses, PRODUCTOS_SEED, productoSeed,
} from '../../../supabase/functions/_shared/demoGobierno';
import {
  COMPONENTES, CUENTAS, EVENTOS, plantillaMotorContable,
} from '../../../supabase/functions/_shared/polizasDevengo';
import { K_PERIODS } from '@/app/data/mockData';

const AMORT_UI = ['Francés (Cuota Fija)', 'Alemán (Amortización Fija)', 'Americano (Bullet)', 'Flat (Interés Global)', 'Libre (Pagos Variables)'];

describe('Taller de Productos en la precarga', () => {
  it.each(PRODUCTOS_SEED.map(p => [p.clave, p] as const))('%s: Default, Periodos, Matriz y Amortizaciones en el formato de ProductoForm', (_, p) => {
    const d = datosTallerProducto(p);
    expect(d.default).toMatchObject({ clave: p.clave, moneda: 'MXN', tipoTasa: 'Fija', baseCalculo: '360', estatus: 'Activo' });
    // Periodos: del catálogo K_PERIODS, con id consecutivo.
    for (const [i, x] of d.periodos.entries()) {
      expect(x.id).toBe(i + 1);
      expect(K_PERIODS.find(k => k.id === x.periodoId)).toMatchObject({ descripcion: x.descripcion, dias: x.dias });
    }
    // Matriz: un renglón por periodo, rangos ordenados y tasas como texto.
    for (const m of d.matrizTasaFija) {
      expect(d.periodos.map(x => x.descripcion)).toContain(m.periodo);
      expect(m.plazoMinimo).toBeLessThanOrEqual(m.plazoDefault);
      expect(m.plazoDefault).toBeLessThanOrEqual(m.plazoMaximo);
      expect(m.montoMinimo).toBeLessThanOrEqual(m.montoDefault);
      expect(m.montoDefault).toBeLessThanOrEqual(m.montoMaximo);
      expect(Number(m.tasaMinima)).toBeLessThanOrEqual(Number(m.tasaDefault));
      expect(Number(m.tasaDefault)).toBeLessThanOrEqual(Number(m.tasaMaxima));
      expect(typeof m.tasaDefault).toBe('string');
    }
    // Amortizaciones: el catálogo completo de la UI con un solo predeterminado.
    expect(d.amortizaciones.map(a => a.metodo)).toEqual(AMORT_UI);
    expect(d.amortizaciones.filter(a => a.predeterminado)).toHaveLength(1);
  });

  it('el método predeterminado corresponde al esquema de Cartera normativa', () => {
    for (const p of PRODUCTOS_SEED) {
      const bullet = p.carteraNormativa.esquema_amortizacion === 'BULLET_PAGO_UNICO';
      expect(p.taller.amortizacion === AMORT_BULLET).toBe(bullet);
    }
    expect(AMORTIZACIONES_CATALOGO).toHaveLength(5);
  });

  it.each(ESCENARIOS.flatMap(e => e.creditos.map(c => [e.id, c.clave, c] as const)))(
    '%s · %s queda dentro de la Matriz tasa fija mensual de su producto', (_, __, c) => {
      const m = datosTallerProducto(productoSeed(c.producto)).matrizTasaFija.find(x => x.periodo === 'Mensual')!;
      expect(c.principal).toBeGreaterThanOrEqual(m.montoMinimo);
      expect(c.principal).toBeLessThanOrEqual(m.montoMaximo);
      expect(c.tasaNominalAnual * 100).toBeGreaterThanOrEqual(Number(m.tasaMinima));
      expect(c.tasaNominalAnual * 100).toBeLessThanOrEqual(Number(m.tasaMaxima));
      expect(plazoMeses(c)).toBeGreaterThanOrEqual(m.plazoMinimo);
      expect(plazoMeses(c)).toBeLessThanOrEqual(m.plazoMaximo);
    });

  it('los catálogos que da de alta la precarga bastan para el Motor Contable', () => {
    const filas = plantillaMotorContable({
      eventos: EVENTOS.map((x, i) => ({ id: `e${i}`, codigo: x.codigo, evento: x.evento })),
      componentes: COMPONENTES.map((x, i) => ({ id: `c${i}`, codigo: x.codigo, nombre: x.nombre })),
      cuentas: CUENTAS.map((x, i) => ({ id: `a${i}`, cuenta_gl: x.cuenta_gl, nombre: x.nombre })),
    } as any);
    expect(filas.length).toBeGreaterThan(0);
  });
});
