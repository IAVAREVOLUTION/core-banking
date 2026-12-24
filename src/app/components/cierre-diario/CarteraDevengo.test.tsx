/**
 * Pantallas de Originación y Operaciones en el DOM con la Edge Function
 * simulada: verifica qué se envía a cada ruta.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { OperacionesCredito, OriginacionDevengo } from './CarteraDevengo';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

type Llamada = { ruta: string; body?: any };
let llamadas: Llamada[];
let respuestas: Record<string, unknown>;
let root: Root;
let cont: HTMLDivElement;

beforeEach(() => {
  llamadas = [];
  globalThis.fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const ruta = String(url).replace(/^.*\/devengo-normativo/, '').split('?')[0];
    llamadas.push({ ruta, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const r = respuestas[ruta] ?? { ok: true };
    return new Response(JSON.stringify(r), { status: 200 });
  }) as any;
  cont = document.createElement('div');
  document.body.appendChild(cont);
  root = createRoot(cont);
});
afterEach(() => { act(() => root.unmount()); cont.remove(); });

const esperar = async () => { for (let i = 0; i < 5; i++) await act(async () => { await new Promise(r => setTimeout(r, 0)); }); };
const boton = (texto: string) => {
  const b = [...cont.querySelectorAll('button')].filter(x => x.textContent?.trim().startsWith(texto)).pop();   // el modal va al final
  if (!b) throw new Error(`No hay botón "${texto}". Hay: ${[...cont.querySelectorAll('button')].map(x => x.textContent).join(' | ')}`);
  return b as HTMLButtonElement;
};
const clic = async (texto: string) => { await act(async () => { boton(texto).click(); }); await esperar(); };
function teclear(input: HTMLInputElement, valor: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => { setter.call(input, valor); input.dispatchEvent(new Event('input', { bubbles: true })); });
}

describe('Originación en devengo', () => {
  const ID = '11111111-1111-4111-8111-111111111111';
  beforeEach(() => {
    respuestas = {
      '/originacion/candidatos': {
        productos: [{ id: 'p1', nombre: 'Crédito Simple' }],
        cuentas: [{ credito_id: ID, no_cuenta: '0001', no_sol: 'SOL-1', producto_id: 'p1', monto_aut: 60000,
          estatus_cuen: 'Activa', estatus_cart: null, fecha_disper: null, originado: false, estatus_devengo: null }],
      },
      [`/originacion/propuesta/${ID}`]: {
        errores: [], advertencias: ['La fecha de inicio no es anterior al primer pago'],
        solicitud: { no_sol: 'SOL-1', cliente: 'Ana Pérez', tipo_persona: 'Física', periodicidad: 'Mensual' },
        ya_originado: false, estatus_devengo: null,
        propuesta: {
          credito_id: ID, producto_id: 'p1', principal: 60000, tasa_nominal_anual: 0.08, convencion: 'ACT/360',
          fecha_desembolso: '2026-04-30', tipo_cartera: 'CONSUMO', comision_apertura: 0, moneda: 'MXN',
          calendario: [{ numero: 1, fechaPago: '2026-05-30', capital: 30000, interes: 400 }, { numero: 2, fechaPago: '2026-06-30', capital: 30000, interes: null }],
        },
      },
    };
  });

  it('revisa la propuesta, aplica la tasa editada y origina; si el producto causa IVA sobre interés real carga UDIs simuladas', async () => {
    respuestas['/originar'] = { ok: true, regimen_iva: 'INTERES_REAL' };
    act(() => root.render(<OriginacionDevengo fechaOperativa="2026-05-10" />));
    await esperar();
    expect(cont.textContent).toContain('SOL-1');
    await clic('Revisar');
    expect(cont.textContent).toContain('Ana Pérez');
    expect(cont.textContent).toContain('La fecha de inicio no es anterior');
    expect(cont.textContent).toContain('2 cuotas');

    const tasa = [...cont.querySelectorAll('input')].find(i => i.value === '8') as HTMLInputElement;
    teclear(tasa, '9.5');
    await clic('Originar en devengo');

    const orig = llamadas.find(l => l.ruta === '/originar')!;
    expect(orig.body).toMatchObject({
      credito_id: ID, tipo_cartera: 'CONSUMO', tasa_nominal_anual: 0.095, principal: 60000, fecha_desembolso: '2026-04-30',
    });
    expect(orig.body.calendario).toEqual([
      { numero: 1, fechaPago: '2026-05-30', capital: 30000, interes: 400 },
      { numero: 2, fechaPago: '2026-06-30', capital: 30000 },   // sin interés: lo calcula el backend
    ]);
    expect(llamadas.find(l => l.ruta === '/udis/mock')!.body).toEqual({ desde: '2026-04-20', hasta: '2026-05-10' });
  });

  it('con IVA sobre interés nominal (default del producto) no carga UDIs', async () => {
    respuestas['/originar'] = { ok: true, regimen_iva: 'INTERES_NOMINAL' };
    act(() => root.render(<OriginacionDevengo fechaOperativa="2026-05-10" />));
    await esperar();
    await clic('Revisar');
    await clic('Originar en devengo');
    expect(llamadas.some(l => l.ruta === '/originar')).toBe(true);
    expect(llamadas.some(l => l.ruta === '/udis/mock')).toBe(false);
  });

  it('el lote omite las cuentas con errores', async () => {
    (respuestas[`/originacion/propuesta/${ID}`] as any).errores = ['La solicitud no tiene tabla de amortización'];
    act(() => root.render(<OriginacionDevengo fechaOperativa={null} />));
    await esperar();
    act(() => { (cont.querySelector('input[type=checkbox][aria-label^="Seleccionar"]') as HTMLInputElement).click(); });
    await clic('Originar seleccionadas (1)');
    expect(llamadas.some(l => l.ruta === '/originar')).toBe(false);
    expect(cont.textContent).toContain('No originada');
    expect(cont.textContent).toContain('no tiene tabla de amortización');
  });
});

describe('Operaciones de crédito', () => {
  const credito = {
    credito_id: 'c1', no_cuenta: '0001', producto: 'Crédito Simple', estatus: 'ACTIVO', etapa: 2,
    sub_estatus_cartera: 'NORMAL', contador_pago_sostenido: 0, requeridos: 3, dias_mora_maximo: 35,
    es_reestructurado: false, saldo_capital: 40000, tipo_cartera: 'COMERCIAL', moneda: 'MXN', fecha_valor: '2026-03-20',
    cuotas_pendientes: 4, etiquetas: [],
    exigible: { cuotas: [1, 2], capital: 20000, interes: 1500.5, iva: 240.08, total: 21740.58 },
    siguiente: { numero: 3, fecha_vencimiento: '2026-04-13', total: 10500 },
  };
  beforeEach(() => { respuestas = { '/creditos': { creditos: [credito] } }; });

  it('pagar exigible envía capital, interés e IVA a la fecha valor', async () => {
    act(() => root.render(<OperacionesCredito />));
    await esperar();
    expect(cont.textContent).toContain('Etapa 2');
    expect(cont.textContent).toContain('35 días de mora');
    await clic('Pagar exigible');
    await clic('Aplicar pago');
    expect(llamadas.find(l => l.ruta === '/pago-ordinario')!.body).toEqual({
      credito_id: 'c1', fecha: '2026-03-20', capital: 20000, interes: 1500.5, iva_interes: 240.08,
    });
    expect(llamadas.filter(l => l.ruta === '/creditos')).toHaveLength(2);   // recarga después de pagar
  });

  it('liquidar envía el prepago a la fecha valor', async () => {
    act(() => root.render(<OperacionesCredito />));
    await esperar();
    await clic('Liquidar (prepago)');
    await clic('Liquidar');
    expect(llamadas.find(l => l.ruta === '/prepago')!.body).toEqual({ credito_id: 'c1', fecha: '2026-03-20' });
  });

  it('reestructurar envía un calendario cuyo capital suma el saldo', async () => {
    act(() => root.render(<OperacionesCredito />));
    await esperar();
    await clic('Reestructurar');
    const plazo = cont.querySelector('input[type=number]') as HTMLInputElement;
    teclear(plazo, '3');
    await clic('Reestructurar');   // el del modal
    const b = llamadas.find(l => l.ruta === '/reestructurar')!.body;
    expect(b.fecha).toBe('2026-03-20');
    expect(b.calendario).toEqual([
      { fecha_vencimiento: '2026-04-20', capital: 13333.33 },
      { fecha_vencimiento: '2026-05-20', capital: 13333.33 },
      { fecha_vencimiento: '2026-06-20', capital: 13333.34 },
    ]);
    expect(b.tasa_nominal_anual).toBeUndefined();
  });
});

describe('Pagos de Cartera pendientes en Operaciones', () => {
  it('lista los pendientes con su motivo y reintenta uno', async () => {
    respuestas = {
      '/creditos': { creditos: [] },
      '/pago-cartera/pendientes': { pendientes: [{
        id: 'pp1', credito_id: 'c1', referencia: 'COBRANZA-77', origen: 'COBRANZA', fecha_pago: '2026-12-09',
        capital: 100, interes: 20, iva_interes: 3.2, motivo: 'El IVA cobrado (3.2) excede el IVA devengado (1.5)', intentos: 1,
        no_cuenta: '0001', no_sol: 'SOL-1',
      }] },
      '/pago-cartera/reintentar': { ok: true, aplicados: 1, pendientes: 0 },
    };
    act(() => root.render(<OperacionesCredito />));
    await esperar();
    expect(cont.textContent).toContain('Pagos de Cartera pendientes de cobrar en el devengo (1)');
    expect(cont.textContent).toContain('excede el IVA devengado');
    expect(cont.textContent).toContain('$123.20');
    await clic('Reintentar');
    expect(llamadas.find(l => l.ruta === '/pago-cartera/reintentar')!.body).toEqual({ id: 'pp1' });
  });
});

