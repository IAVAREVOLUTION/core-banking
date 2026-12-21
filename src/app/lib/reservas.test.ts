import { describe, it, expect } from 'vitest';
import {
  ajusteReserva, calcularReserva, normalizarParametrosReserva, PARAMETROS_RESERVA_DEFAULT, validarParametrosReserva,
} from '../../../supabase/functions/_shared/reservas';

const P = PARAMETROS_RESERVA_DEFAULT; // 2 % / 15 % / 100 %, SP 45 %

describe('calcularReserva (PI × SP × EI, valores de ejemplo)', () => {
  it('Etapa 1: 2 % × 45 % sobre capital e interés', () => {
    const r = calcularReserva({ etapa: 1, capital: 100_000, interesDevengado: 1_000 }, P);
    expect(r.ei).toBe(101_000);
    expect(r.reservaCapital).toBe(900);
    expect(r.reservaInteres).toBe(9);
    expect(r.reserva).toBe(909);
  });

  it('Etapa 2: 15 % × 45 %', () => {
    expect(calcularReserva({ etapa: 2, capital: 100_000, interesDevengado: 0 }, P).reserva).toBe(6_750);
  });

  it('Etapa 3: PI 100 % sobre capital y el interés devengado al 100 %', () => {
    const r = calcularReserva({ etapa: 3, capital: 100_000, interesDevengado: 2_000 }, P);
    expect(r.reservaCapital).toBe(45_000);
    expect(r.reservaInteres).toBe(2_000);
    expect(r.reserva).toBe(47_000);
  });

  it('crédito no activo: reserva cero (se libera completa)', () => {
    expect(calcularReserva({ etapa: 3, capital: 100_000, interesDevengado: 5, activo: false }, P).reserva).toBe(0);
  });

  it('ajuste: positivo constituye, negativo libera', () => {
    expect(ajusteReserva(909, 6_750)).toBe(5_841);
    expect(ajusteReserva(47_000, 900)).toBe(-46_100);
  });
});

describe('parámetros de reservas del producto', () => {
  it('vacíos toman los valores de ejemplo', () => {
    expect(normalizarParametrosReserva({})).toEqual(P);
    expect(normalizarParametrosReserva({ pi_etapa1: '', severidad: 60 }).severidad).toBe(60);
  });

  it('valida rango 0-100 y PI de Etapa 2 ≥ Etapa 1', () => {
    expect(validarParametrosReserva({ severidad: 120 }).severidad).toMatch(/0 y 100/);
    expect(validarParametrosReserva({ pi_etapa1: 20, pi_etapa2: 10 }).pi_etapa2).toBeTruthy();
    expect(() => normalizarParametrosReserva({ pi_etapa3: -1 })).toThrow(/pi_etapa3/);
  });
});
