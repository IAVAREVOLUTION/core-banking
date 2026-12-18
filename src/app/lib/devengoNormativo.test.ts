import { describe, it, expect } from 'vitest';
import {
  aceleracionPorPrepago, aplicarCobroIva, bolsaVacia, calcularTIE, construirPlanEfectivo,
  crearBuscadorUdi, determinarEtapa, devengoDelDia, devengoRango, dias30360, diasEntre,
  ivaComisionApertura, ivaSobreInteres, r2, registrarDevengoIva, sumarDias, udiMock,
  type DatosCredito, type FilaCalendario,
} from '../../../supabase/functions/_shared/devengoNormativo';

/** Crédito a 12 meses, cortes los días 13, capital igual, interés ACT/360 sobre saldo. */
function creditoEjemplo(over: Partial<DatosCredito> = {}): DatosCredito {
  const principal = 120_000;
  const tasa = 0.24;
  const calendario: FilaCalendario[] = [];
  let saldo = principal;
  let anterior = '2026-01-13';
  for (let i = 1; i <= 12; i++) {
    const m = i; // feb 2026 … ene 2027
    const y = 2026 + Math.floor(m / 12);
    const fecha = `${y}-${String((m % 12) + 1).padStart(2, '0')}-13`;
    const interes = r2(saldo * tasa * diasEntre(anterior, fecha) / 360);
    calendario.push({ numero: i, fechaPago: fecha, capital: 10_000, interes });
    saldo -= 10_000;
    anterior = fecha;
  }
  return {
    fechaDesembolso: '2026-01-13', principal, comisionApertura: 2_400, costosDirectos: 0,
    tasaNominalAnual: tasa, convencion: 'ACT/360', calendario, ...over,
  };
}

describe('fechas y convenciones', () => {
  it('cuenta días exactos y 30/360', () => {
    expect(diasEntre('2026-01-13', '2026-02-13')).toBe(31);
    expect(diasEntre('2026-02-13', '2026-03-13')).toBe(28);
    expect(dias30360('2026-01-31', '2026-02-28')).toBe(28);
    expect(dias30360('2026-01-13', '2026-02-13')).toBe(30);
    expect(sumarDias('2026-01-31', 1)).toBe('2026-02-01');
  });
});

describe('TIE', () => {
  it('XIRR: 100 hoy contra 110 en 365 días = 10 %', () => {
    const tie = calcularTIE({
      fechaDesembolso: '2026-01-01', principal: 100, comisionApertura: 0, tasaNominalAnual: 0.1,
      convencion: 'XIRR', calendario: [{ numero: 1, fechaPago: '2027-01-01', capital: 100, interes: 10 }],
    });
    expect(tie).toBeCloseTo(0.10, 10);
  });

  it('sin comisión la TIE es la tasa nominal (misma convención)', () => {
    const tie = calcularTIE(creditoEjemplo({ comisionApertura: 0 }));
    expect(tie).toBeCloseTo(0.24, 5);
  });

  it('la comisión sube la TIE; los costos directos la bajan', () => {
    const conCom = calcularTIE(creditoEjemplo());
    const conCostos = calcularTIE(creditoEjemplo({ costosDirectos: 1_000 }));
    expect(conCom).toBeGreaterThan(0.24);
    expect(conCostos).toBeLessThan(conCom);
    expect(conCostos).toBeGreaterThan(0.24);
  });

  it('el IVA no entra: la TIE sólo depende de flujos sin IVA', () => {
    // El calendario no lleva IVA; el IVA de la comisión no cambia el monto neto.
    const d = creditoEjemplo();
    expect(construirPlanEfectivo(d).montoNetoDesembolsado).toBe(117_600);
  });
});

describe('plan de costo amortizado', () => {
  const plan = construirPlanEfectivo(creditoEjemplo());

  it('amortiza la comisión completa y deja el costo amortizado en cero', () => {
    const suma = r2(plan.periodos.reduce((s, p) => s + p.amortizacionComision, 0));
    expect(suma).toBe(2_400);
    expect(Math.abs(plan.residualCostoAmortizado)).toBeLessThanOrEqual(0.01);
    expect(plan.periodos[0].costoAmortizadoInicio).toBe(117_600);
  });

  it('efectivo = nominal + amortización en cada periodo, y la amortización decrece con el saldo', () => {
    for (const p of plan.periodos) expect(r2(p.interesNominal + p.amortizacionComision)).toBe(p.interesEfectivo);
    expect(plan.periodos[0].amortizacionComision).toBeGreaterThan(plan.periodos[10].amortizacionComision);
  });

  it('rechaza un calendario que no cubre el principal', () => {
    const d = creditoEjemplo();
    d.calendario[11].capital = 5_000;
    expect(() => construirPlanEfectivo(d)).toThrow(/no cubre el principal/);
  });
});

describe('devengo diario', () => {
  const plan = construirPlanEfectivo(creditoEjemplo());
  const ctx = { etapa: 1 as const, regimenIva: 'INTERES_NOMINAL' as const, tasaIva: 0.16 };

  it('la suma de los días del periodo es exactamente el monto del periodo', () => {
    const p = plan.periodos[0];
    const dias = devengoRango(plan, p.fechaInicio, p.fechaFin, ctx);
    expect(dias).toHaveLength(31);
    expect(r2(dias.reduce((s, d) => s + d.interesNominal, 0))).toBe(p.interesNominal);
    expect(r2(dias.reduce((s, d) => s + d.amortizacionComision, 0))).toBe(p.amortizacionComision);
    expect(r2(dias.reduce((s, d) => s + d.interesEfectivo, 0))).toBe(p.interesEfectivo);
    expect(r2(dias.reduce((s, d) => s + d.ivaInteres, 0))).toBe(r2(p.interesNominal * 0.16));
  });

  it('el fin de mes no reinicia la base: 31/ene sigue en el periodo 13-ene → 13-feb', () => {
    const d = devengoDelDia(plan, '2026-01-31', ctx)!;
    expect(d.numeroPeriodo).toBe(1);
    expect(d.diaPeriodo).toBe(18);
    expect(d.diasPeriodo).toBe(31);
    const feb1 = devengoDelDia(plan, '2026-02-01', ctx)!;
    expect(feb1.numeroPeriodo).toBe(1);
    expect(feb1.diaPeriodo).toBe(19);
    // El 13 de febrero cierra el periodo 1; el 14 abre el 2.
    expect(devengoDelDia(plan, '2026-02-13', ctx)!.numeroPeriodo).toBe(1);
    expect(devengoDelDia(plan, '2026-02-14', ctx)!.numeroPeriodo).toBe(2);
  });

  it('Etapa 3: va a cuentas de orden y congela la amortización', () => {
    const d = devengoDelDia(plan, '2026-03-01', { ...ctx, etapa: 3 })!;
    expect(d.destino).toBe('CUENTAS_ORDEN');
    expect(d.amortizacionComision).toBe(0);
    expect(d.interesEfectivo).toBe(d.interesNominal);
  });

  it('fuera del calendario no devenga', () => {
    expect(devengoDelDia(plan, '2026-01-13', ctx)).toBeNull();
    expect(devengoDelDia(plan, '2027-02-01', ctx)).toBeNull();
  });
});

describe('IVA', () => {
  it('comisión por apertura al 16 %', () => {
    expect(ivaComisionApertura(2_400, 0.16)).toBe(384);
  });

  it('interés real: descuenta el ajuste inflacionario y nunca es negativo', () => {
    // Saldo 100,000; UDI sube 0.5 %: ajuste 500. Interés 2,000 → base 1,500.
    const r = ivaSobreInteres({ regimen: 'INTERES_REAL', tasaIva: 0.16, interesNominal: 2_000, saldoInsoluto: 100_000, udiInicio: 8, udiFin: 8.04 });
    expect(r.ajusteInflacion).toBe(500);
    expect(r.base).toBe(1_500);
    expect(r.iva).toBe(240);
    const neg = ivaSobreInteres({ regimen: 'INTERES_REAL', tasaIva: 0.16, interesNominal: 100, saldoInsoluto: 100_000, udiInicio: 8, udiFin: 8.04 });
    expect(neg.iva).toBe(0);
  });

  it('comercial sobre nominal; exento en cero', () => {
    expect(ivaSobreInteres({ regimen: 'INTERES_NOMINAL', tasaIva: 0.08, interesNominal: 1_000 }).iva).toBe(80);
    expect(ivaSobreInteres({ regimen: 'EXENTO', tasaIva: 0.16, interesNominal: 1_000 }).iva).toBe(0);
  });

  it('interés real día a día: el periodo suma Max(0, Nominal − Ajuste) × tasa', () => {
    const plan = construirPlanEfectivo(creditoEjemplo());
    const ctx = { etapa: 1 as const, regimenIva: 'INTERES_REAL' as const, tasaIva: 0.16, udi: udiMock };
    const p = plan.periodos[2];
    const dias = devengoRango(plan, p.fechaInicio, p.fechaFin, ctx);
    const esperado = ivaSobreInteres({
      regimen: 'INTERES_REAL', tasaIva: 0.16, interesNominal: p.interesNominal,
      saldoInsoluto: p.saldoInsolutoInicio, udiInicio: udiMock(p.fechaInicio), udiFin: udiMock(p.fechaFin),
    }).iva;
    expect(r2(dias.reduce((s, d) => s + d.ivaInteres, 0))).toBe(esperado);
    expect(esperado).toBeLessThan(r2(p.interesNominal * 0.16));
  });

  it('UDI: usa el último valor publicado y no inventa fechas anteriores', () => {
    const udi = crearBuscadorUdi([{ fecha: '2026-01-10', valor: 8.6 }, { fecha: '2026-01-12', valor: 8.61 }]);
    expect(udi('2026-01-11')).toBe(8.6);
    expect(udi('2026-01-20')).toBe(8.61);
    expect(() => udi('2026-01-01')).toThrow(/UDI/);
  });

  it('bolsas: devengado → cobrado, primero balance y luego cuentas de orden', () => {
    let b = registrarDevengoIva(bolsaVacia(), 100, 'BALANCE');
    b = registrarDevengoIva(b, 30, 'CUENTAS_ORDEN');
    const r = aplicarCobroIva(b, 150);
    expect(r.deDevengado).toBe(100);
    expect(r.deCuentasOrden).toBe(30);
    expect(r.sinDevengoPrevio).toBe(20);
    expect(r.bolsa).toEqual({ devengadoNoCobrado: 0, cuentasOrden: 0, trasladadoCobrado: 150 });
  });
});

describe('etapas y prepago', () => {
  it('pasa a Etapa 3 con 90 días y no regresa sin pago sostenido', () => {
    expect(determinarEtapa(0)).toBe(1);
    expect(determinarEtapa(31)).toBe(2);
    expect(determinarEtapa(90)).toBe(3);
    expect(determinarEtapa(0, 3)).toBe(3);
    expect(determinarEtapa(0, 3, { pagoSostenido: true })).toBe(1);
  });

  it('prepago acelera el saldo pendiente de la comisión', () => {
    const plan = construirPlanEfectivo(creditoEjemplo());
    const amortizada = r2(plan.periodos.slice(0, 3).reduce((s, p) => s + p.amortizacionComision, 0));
    const acel = aceleracionPorPrepago(plan, amortizada);
    expect(r2(acel + amortizada)).toBe(2_400);
    expect(acel).toBeGreaterThan(0);
  });
});
