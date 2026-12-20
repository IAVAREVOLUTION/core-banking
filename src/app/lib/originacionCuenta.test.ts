import { describe, it, expect } from 'vitest';
import {
  decodificarJson, fechaIso, mesesPorPeriodo, numero, propuestaOriginacion,
} from '../../../supabase/functions/_shared/originacionCuenta';
import { construirPlanEfectivo } from '../../../supabase/functions/_shared/devengoNormativo';

/** Como la guarda la solicitud (forma real de J_CUENTAS_CORP_CLIENTES.data, sin el expediente). */
function solicitud(over: Record<string, any> = {}) {
  const filas = Array.from({ length: 12 }, (_, i) => ({
    no_pago: i + 1,
    fecha_pago: `30/${String(((i + 4) % 12) + 1).padStart(2, '0')}/${2026 + Math.floor((i + 4) / 12)}`,
    saldo_insoluto: 0, pago_capital: 4166.67, pago_interes: 333.33, iva_interes: 53.33, pago_total: 4553.33,
  }));
  return {
    solicitud: {
      header: { no_sol: 'BAN-DIGITAL-20260526-000001', tipo_persona: 'Física', nombre_persona: 'Ana', apellido_paterno_persona: 'Pérez ', producto_id: 'p1' },
      terminos_condiciones: {
        parametros_simulacion: { monto_solicitado: '50000.00', tasa_interes: '8.0000', periodicidad: 'Mensual' },
        _raw: { montoSolicitado: '50000.00', tasa: '8.0000', frecuencia: 'Mensual', fechaInicio: '30/05/2026', tipoTasa: 'Fija', tipoCalculo: '360', moneda: 'MXN' },
      },
      simulacion: { tipo_tabla: '360', resultado_simulacion: filas },
      comisiones: [],
      ...over,
    },
  };
}

/** Codificación real de algunas filas: texto JSON partido en un objeto de un carácter por llave. */
const porCaracteres = (o: unknown) => Object.fromEntries([...JSON.stringify(o)].map((ch, i) => [String(i), ch]));

describe('utilidades', () => {
  it('fechas dd/mm/aaaa e ISO', () => {
    expect(fechaIso('30/05/2026')).toBe('2026-05-30');
    expect(fechaIso('1/2/2026')).toBe('2026-02-01');
    expect(fechaIso('2026-05-30T00:00:00Z')).toBe('2026-05-30');
    expect(fechaIso('mayo')).toBeNull();
  });
  it('montos con formato de moneda', () => {
    expect(numero('$50,000.00')).toBe(50_000);
    expect(numero('8.0000')).toBe(8);
    expect(numero(null)).toBe(0);
  });
  it('decodifica objeto, texto JSON (doble) y objeto de caracteres', () => {
    const o = { a: { b: 1 } };
    expect(decodificarJson(o)).toEqual(o);
    expect(decodificarJson(JSON.stringify(JSON.stringify(o)))).toEqual(o);
    expect(decodificarJson(porCaracteres(o))).toEqual(o);
    expect(decodificarJson(JSON.stringify(porCaracteres(o)))).toEqual(o);
    expect(decodificarJson('no json')).toEqual({});
  });
});

describe('propuestaOriginacion', () => {
  it('arma la propuesta desde la solicitud y propone el desembolso un periodo antes del primer pago', () => {
    const r = propuestaOriginacion(porCaracteres(solicitud()), { id: 'c1', producto_id: 'p1', monto_aut: '$50,000.00' });
    expect(r.errores).toEqual([]);
    expect(r.propuesta).toMatchObject({
      credito_id: 'c1', producto_id: 'p1', principal: 50_000.04, tasa_nominal_anual: 0.08, convencion: 'ACT/360',
      tipo_cartera: 'CONSUMO', comision_apertura: 0, moneda: 'MXN',
      fecha_desembolso: '2026-04-30',   // el inicio (30-may) es el día del primer pago
    });
    expect(r.propuesta!.calendario[0]).toEqual({ numero: 1, fechaPago: '2026-05-30', capital: 4166.67, interes: 333.33 });
    expect(r.advertencias.some(a => a.includes('2026-04-30'))).toBe(true);
    expect(r.solicitud).toMatchObject({ no_sol: 'BAN-DIGITAL-20260526-000001', cliente: 'Ana Pérez', periodicidad: 'Mensual' });
    // El plan de interés efectivo se construye sin errores con la propuesta.
    const p = r.propuesta!;
    const plan = construirPlanEfectivo({
      fechaDesembolso: p.fecha_desembolso, principal: p.principal, comisionApertura: p.comision_apertura,
      tasaNominalAnual: p.tasa_nominal_anual, convencion: p.convencion, calendario: p.calendario,
    });
    expect(plan.periodos).toHaveLength(12);
  });

  it('usa la fecha de dispersión cuando existe y es anterior al primer pago', () => {
    const r = propuestaOriginacion(solicitud(), { id: 'c1', fecha_disper: '2026-04-28' });
    expect(r.propuesta!.fecha_desembolso).toBe('2026-04-28');
    expect(r.advertencias.some(a => a.includes('fecha de inicio'))).toBe(false);
  });

  it('comisión por apertura: sólo las de apertura; persona moral → comercial', () => {
    const r = propuestaOriginacion(solicitud({
      header: { tipo_persona: 'Moral' },
      comisiones: [
        { tipoComision: 'Comisión por Apertura', base: 'Porcentaje', porcentaje: 1, montoCalculado: 500 },
        { tipoComision: 'Administración', montoCalculado: 120 },
      ],
    }), { id: 'c1' });
    expect(r.propuesta).toMatchObject({ comision_apertura: 500, tipo_cartera: 'COMERCIAL' });
    expect(r.advertencias.some(a => a.includes('no son de apertura'))).toBe(true);
  });

  it('avisa si el monto autorizado no coincide con el capital del calendario', () => {
    const r = propuestaOriginacion(solicitud(), { id: 'c1', monto_aut: '$70,000.00' });
    expect(r.advertencias.some(a => a.includes('difiere del monto autorizado'))).toBe(true);
  });

  it('sin calendario o sin tasa no hay propuesta', () => {
    const sinCal = propuestaOriginacion(solicitud({ simulacion: {} }), { id: 'c1' });
    expect(sinCal.propuesta).toBeNull();
    expect(sinCal.errores[0]).toMatch(/tabla de amortización/);
    const s = solicitud();
    s.solicitud.terminos_condiciones._raw.tasa = '';
    s.solicitud.terminos_condiciones.parametros_simulacion.tasa_interes = '';
    expect(propuestaOriginacion(s, { id: 'c1' }).errores).toContain('La solicitud no tiene tasa de interés.');
  });
});

describe('desembolso por periodicidad (caso real: bullet trimestral)', () => {
  /** Solicitud BAN-DIGITAL-20261012-000004: un solo pago de 100 M el 10/01/2027, trimestral, 8 %. */
  const bullet = (interes: number) => ({
    solicitud: {
      header: { no_sol: 'BAN-X', tipo_persona: 'Moral' },
      terminos_condiciones: { _raw: { tasa: '8.0000', frecuencia: 'Trimestral', fechaInicio: '10/01/2027', tipoCalculo: '360' } },
      simulacion: { resultado_simulacion: [{ no_pago: 1, fecha_pago: '10/01/2027', pago_capital: 100_000_000, pago_interes: interes }] },
    },
  });

  it('periodicidad → meses', () => {
    expect([mesesPorPeriodo('Mensual'), mesesPorPeriodo('Bimestral'), mesesPorPeriodo('Trimestral'),
      mesesPorPeriodo('Semestral'), mesesPorPeriodo('Anual'), mesesPorPeriodo('Quincenal'), mesesPorPeriodo(null)])
      .toEqual([1, 2, 3, 6, 12, null, null]);
  });
  it('un solo pago trimestral: el desembolso se propone tres meses antes y cuadra con el interés', () => {
    const r = propuestaOriginacion(bullet(2_000_000), { id: 'c1' });
    expect(r.propuesta!.fecha_desembolso).toBe('2026-10-10');   // 92 días; el interés de la solicitud implica 90
    expect(r.advertencias.some(a => a.includes('corresponde a unos'))).toBe(false);
  });
  it('avisa cuando el interés del primer pago no corresponde al plazo propuesto', () => {
    const r = propuestaOriginacion(bullet(5_000_000), { id: 'c1' });
    expect(r.advertencias.some(a => a.includes('corresponde a unos 225 días'))).toBe(true);
  });
});

