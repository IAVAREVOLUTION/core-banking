import { describe, it, expect, vi } from 'vitest';

vi.mock('@/app/lib/supabaseClient', () => ({ supabase: {} }));
vi.mock('@/app/hooks/generarDocumentosFase4', () => ({
  decodificarArchivoData: (s: string) => s,
  htmlToPdfBlobUrl: async () => '',
}));

import {
  calcularEstadoCuenta, construirDatos, aplicarPlantilla, resolverPlantilla, grupoDeConcepto,
  type AmortizacionEC, type AvisoEC, type PagoEC,
} from './estadoCuentaCredito';

const am = (fecha: string, cap: number, int: number, iva: number, estatus = 'Pendiente'): AmortizacionEC => ({
  fecha_pago: fecha, pago_capital: cap, pago_interes: int, iva_interes: iva,
  pago_seguro: 0, iva_seguro: 0, pago_total: cap + int + iva, estatus,
});

const AMORT = [
  am('2026-01-15', 1000, 100, 16, 'Facturada'),
  am('2026-02-15', 1000, 80, 12.8, 'Facturada'),
  am('2026-03-15', 1000, 60, 9.6, 'Facturada'),
  am('2026-04-15', 1000, 40, 6.4),
];

const aviso = (id: string, emision: string, venc: string, lineas: [string, number][], estatus = 'Pendiente'): AvisoEC => ({
  id, no_docto: `AV-${id}`, fecha: emision, fecha_compromiso: venc, estatus,
  monto_transaccion: lineas.reduce((s, l) => s + l[1], 0),
  detalle: lineas.map(([cve, monto], i) => ({ id: `${id}-${i}`, cve, monto })),
});

const AVISOS: AvisoEC[] = [
  aviso('1', '2026-01-05', '2026-01-15', [['CAPITAL', 1000], ['INTERES', 100], ['IVA_INT', 16]], 'Pagada'),
  aviso('2', '2026-02-05', '2026-02-15', [['CAPITAL', 1000], ['INTERES', 80], ['IVA_INT', 12.8], ['MORATORIO', 10], ['IVA_MORA', 1.6]]),
  aviso('3', '2026-03-05', '2026-03-15', [['CAPITAL', 1000], ['INTERES', 60], ['IVA_INT', 9.6]]),
  aviso('X', '2026-03-05', '2026-03-15', [['CAPITAL', 999]], 'Cancelada'),
];

const pago = (factura: string, linea: string, fecha: string, monto: number): PagoEC =>
  ({ factura_id: factura, detalle_linea_id: linea, fecha_pago: fecha, monto, estatus: 'Aplicado' });

const PAGOS: PagoEC[] = [
  pago('1', '1-0', '2026-01-14', 1000), pago('1', '1-1', '2026-01-14', 100), pago('1', '1-2', '2026-01-14', 16),
  // Aviso 2: pago parcial que cubre moratorios, interés e IVA, y 500 de capital.
  pago('2', '2-3', '2026-02-20', 10), pago('2', '2-4', '2026-02-20', 1.6),
  pago('2', '2-1', '2026-02-20', 80), pago('2', '2-2', '2026-02-20', 12.8), pago('2', '2-0', '2026-02-20', 500),
  // Pago posterior al corte: no debe contar.
  pago('2', '2-0', '2026-03-25', 500),
];

describe('calcularEstadoCuenta', () => {
  const calc = calcularEstadoCuenta('2026-03-20', AMORT, AVISOS, PAGOS);

  it('totales del calendario completo + moratorios de los avisos', () => {
    expect(calc.conceptos.capital.total).toBe(4000);
    expect(calc.conceptos.interes_iva.total).toBe(324.8);
    expect(calc.conceptos.moratorios.total).toBe(11.6);
  });

  it('pagado por concepto hasta la fecha de corte y saldo = total − pagado', () => {
    expect(calc.conceptos.capital.pagado).toBe(1500);
    expect(calc.conceptos.capital.saldo).toBe(2500);
    expect(calc.conceptos.interes_iva.pagado).toBe(208.8);
    expect(calc.conceptos.interes_iva.saldo).toBe(116);
    expect(calc.conceptos.moratorios.saldo).toBe(0);
    expect(calc.credito.total).toBe(4336.4);
    expect(calc.credito.pagado).toBe(1720.4);
    expect(calc.credito.saldo).toBe(2616);
  });

  it('detalle por aviso, sin cancelados, con estatus', () => {
    expect(calc.avisos.map(a => a.folio)).toEqual(['AV-1', 'AV-2', 'AV-3']);
    expect(calc.avisos.map(a => a.estatus)).toEqual(['Pagado', 'Parcial', 'Vencido']);
    expect(calc.avisos[1]).toMatchObject({ porPagar: 1104.4, pagado: 604.4, saldo: 500, fechaUltimoPago: '2026-02-20' });
    expect(calc.avisos[2].fechaUltimoPago).toBe('');
  });

  it('último pago, días de atraso y próximo vencimiento', () => {
    expect(calc.fechaUltimoPago).toBe('2026-02-20');
    expect(calc.diasAtraso).toBe(33); // aviso 2 vencido el 15/02
    expect(calc.proximo).toEqual({ fecha: '2026-04-15', monto: 1046.4 });
  });

  it('un corte anterior ignora avisos aún no emitidos', () => {
    const c = calcularEstadoCuenta('2026-01-31', AMORT, AVISOS, PAGOS);
    expect(c.avisos).toHaveLength(1);
    expect(c.avisos[0].estatus).toBe('Pagado');
    expect(c.diasAtraso).toBe(0);
  });
});

describe('plantilla', () => {
  it('clasifica conceptos', () => {
    expect(grupoDeConcepto('IVA Interés')).toBe('interes_iva');
    expect(grupoDeConcepto('IVA_MORA')).toBe('moratorios');
    expect(grupoDeConcepto('SEGURO')).toBe('otros');
  });

  it('sustituye todos los placeholders de la plantilla base', () => {
    const calc = calcularEstadoCuenta('2026-03-20', AMORT, AVISOS, PAGOS);
    const datos = construirDatos(
      { id: 's1', noSol: 'SOL-1', cliente: 'Cliente <Prueba>', productoNombre: 'Crédito Simple', tasa: '14.5' },
      calc,
      { cliente: { rfc: 'XAXX010101000' }, producto: { tasaMoratoria: '21.75' }, amortizaciones: AMORT },
    );
    const { html, nombre } = resolverPlantilla(undefined);
    expect(nombre).toBe('Plantilla base del sistema');
    const out = aplicarPlantilla(html, datos);
    expect(out).not.toMatch(/\{\{/);
    expect(out).toContain('XAXX010101000');
    expect(out).toContain('Cliente &lt;Prueba&gt;');
    expect(out).toContain('st-parcial');
    expect(out).toContain('$2,616.00');
    expect(out).toContain('21.75');
  });

  it('usa la plantilla Activa del producto', () => {
    const p = resolverPlantilla([
      { id: 1, productId: 1, nombre: 'EC Inactiva', tipoPlantilla: 'estado-cuenta', archivoBase: 'a.html', archivoData: 'x', version: '1', estatus: 'Inactivo', fechaCreacion: '', fechaModificacion: '' },
      { id: 2, productId: 1, nombre: 'EC Banco', tipoPlantilla: 'estado-cuenta', archivoBase: 'b.html', archivoData: '<b>{{cliente_nombre}}</b>', version: '2.0', estatus: 'Activo', fechaCreacion: '', fechaModificacion: '' },
    ]);
    expect(p.nombre).toBe('EC Banco v2.0');
    expect(aplicarPlantilla(p.html, { cliente_nombre: 'Ana' })).toBe('<b>Ana</b>');
  });
});
