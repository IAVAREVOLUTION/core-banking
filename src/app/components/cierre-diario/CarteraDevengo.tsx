/**
 * CarteraDevengo.tsx — Originación de cuentas reales en el módulo de devengo y
 * operaciones sobre los créditos ya originados.
 *
 * Backend: Edge Function devengo-normativo.
 *   GET  /originacion/candidatos        cuentas de productos con Motor Contable EVT_CR_*
 *   GET  /originacion/propuesta/:id     propuesta leída de la solicitud (calendario, tasa, comisión)
 *   POST /originar                      alta en el módulo (plan efectivo, cuotas, póliza de originación)
 *   POST /udis/mock                     UDIs simuladas para créditos de consumo (interés real)
 *   GET  /creditos                      créditos originados con lo exigible a su fecha valor
 *   POST /pago-ordinario | /prepago | /reestructurar
 *   GET  /pago-cartera/pendientes       pagos de Cartera aún no cobrados en el devengo
 *   POST /pago-cartera/reintentar       { id? }
 *
 * EstadoDevengoCredito: la misma situación y operaciones de un crédito, para la pestaña
 * Default de Cartera Banca de Desarrollo.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { toast } from '@/app/lib/notificaciones';
import { moneda } from '@/app/lib/cierreDiarioVista';
import { llamar, Spinner } from './devengoApi';
import { abrirCreditoEnCartera } from '@/app/lib/navegacionCartera';

type TipoCartera = 'CONSUMO' | 'COMERCIAL' | 'VIVIENDA';
type Convencion = 'ACT/360' | 'ACT/365' | '30/360';

interface Producto { id: string; nombre: string }
interface Candidato {
  credito_id: string; no_cuenta: string | null; no_sol: string | null; producto_id: string;
  monto_aut: number; estatus_cuen: string | null; estatus_cart: string | null;
  fecha_disper: string | null; originado: boolean; estatus_devengo: string | null;
}
interface Propuesta {
  credito_id: string; producto_id: string | null; principal: number; tasa_nominal_anual: number;
  convencion: Convencion; fecha_desembolso: string; tipo_cartera: TipoCartera; comision_apertura: number;
  moneda: string; calendario: { numero: number; fechaPago: string; capital: number; interes: number | null }[];
}
interface RespuestaPropuesta {
  propuesta: Propuesta | null; errores: string[]; advertencias: string[];
  solicitud: { no_sol: string | null; cliente: string | null; tipo_persona: string | null; periodicidad: string | null };
  ya_originado: boolean; estatus_devengo: string | null;
}

const BTN = 'px-3 py-1.5 text-xs font-medium rounded disabled:opacity-40';
const BTN_PRIMARIO = `${BTN} bg-[color:var(--theme-primary)] text-white hover:bg-[color:var(--theme-primary-hover)]`;
const BTN_SECUNDARIO = `${BTN} border border-gray-300 text-gray-700 bg-white hover:bg-gray-50`;
const INPUT = 'border border-gray-300 rounded px-2 py-1 text-sm';

/** aaaa-mm-dd ± días. */
function sumarDias(f: string, d: number): string {
  const x = new Date(`${f}T00:00:00Z`);
  x.setUTCDate(x.getUTCDate() + d);
  return x.toISOString().slice(0, 10);
}

/** aaaa-mm-dd + n meses, con el día acotado al fin de mes. */
export function sumarMeses(f: string, n: number): string {
  const [a, m, d] = f.split('-').map(Number);
  const total = a * 12 + (m - 1) + n;
  const anio = Math.floor(total / 12), mes = total % 12;
  const ultimo = new Date(Date.UTC(anio, mes + 1, 0)).getUTCDate();
  return `${anio}-${String(mes + 1).padStart(2, '0')}-${String(Math.min(d, ultimo)).padStart(2, '0')}`;
}

/** Calendario de capital igual en `n` cuotas mensuales; el residuo de centavos va en la última. */
export function calendarioCapitalIgual(saldo: number, n: number, primera: string) {
  const cuota = Math.floor((saldo / n) * 100) / 100;
  return Array.from({ length: n }, (_, i) => ({
    fecha_vencimiento: sumarMeses(primera, i),
    capital: i === n - 1 ? Math.round((saldo - cuota * (n - 1)) * 100) / 100 : cuota,
  }));
}

/** Cuerpo de POST /originar a partir de la propuesta (los campos editables ya aplicados). */
function cuerpoOriginar(p: Propuesta) {
  return {
    credito_id: p.credito_id, producto_id: p.producto_id, tipo_cartera: p.tipo_cartera,
    convencion: p.convencion, fecha_desembolso: p.fecha_desembolso, principal: p.principal,
    comision_apertura: p.comision_apertura, tasa_nominal_anual: p.tasa_nominal_anual, moneda: p.moneda,
    calendario: p.calendario.map(c => ({
      numero: c.numero, fechaPago: c.fechaPago, capital: c.capital, ...(c.interes != null ? { interes: c.interes } : {}),
    })),
  };
}

/**
 * Origina con la base de IVA del producto (por omisión interés nominal). Sólo si el
 * producto causa IVA sobre interés real carga UDIs simuladas desde el desembolso − 10 días.
 */
async function originar(p: Propuesta, hastaUdi: string | null) {
  const r = await llamar<{ regimen_iva?: string }>('/originar', cuerpoOriginar(p));
  if (r?.regimen_iva === 'INTERES_REAL') {
    const desde = sumarDias(p.fecha_desembolso, -10);
    const hasta = hastaUdi && hastaUdi > p.fecha_desembolso ? hastaUdi : p.fecha_desembolso;
    await llamar('/udis/mock', { desde, hasta });
  }
  return r?.regimen_iva ?? null;
}

// ═══ Originación ═══════════════════════════════════════════════════════════

export function OriginacionDevengo({ fechaOperativa }: { fechaOperativa: string | null }) {
  const [productos, setProductos] = useState<Producto[]>([]);
  const [cuentas, setCuentas] = useState<Candidato[]>([]);
  const [filtro, setFiltro] = useState('');
  const [verOriginadas, setVerOriginadas] = useState(false);
  const [cargando, setCargando] = useState(true);
  const [abierta, setAbierta] = useState<string | null>(null);
  const [marcadas, setMarcadas] = useState<Set<string>>(new Set());
  const [lote, setLote] = useState<{ cuenta: string; ok: boolean; mensaje: string }[] | null>(null);
  const [procesando, setProcesando] = useState(false);

  const cargar = useCallback(async () => {
    setCargando(true);
    try {
      const r = await llamar<{ productos: Producto[]; cuentas: Candidato[] }>(
        `/originacion/candidatos${filtro ? `?producto_id=${filtro}` : ''}`);
      setProductos(r.productos);
      setCuentas(r.cuentas);
    } catch (e: any) {
      toast.error('No se pudieron leer las cuentas', { description: e.message });
    } finally {
      setCargando(false);
    }
  }, [filtro]);

  useEffect(() => { cargar(); }, [cargar]);

  const nombreProducto = useMemo(() => new Map(productos.map(p => [p.id, p.nombre])), [productos]);
  const visibles = cuentas.filter(c => verOriginadas || !c.originado);

  const alternar = (id: string) => setMarcadas(s => {
    const n = new Set(s);
    if (n.has(id)) n.delete(id); else n.add(id);
    return n;
  });

  /** Lote secuencial: sólo cuentas cuya propuesta no tiene errores y que no están originadas. */
  const originarLote = async () => {
    setProcesando(true);
    const res: { cuenta: string; ok: boolean; mensaje: string }[] = [];
    for (const id of marcadas) {
      const etiqueta = cuentas.find(c => c.credito_id === id)?.no_cuenta ?? id.slice(0, 8);
      try {
        const r = await llamar<RespuestaPropuesta>(`/originacion/propuesta/${id}`);
        if (r.ya_originado) { res.push({ cuenta: etiqueta, ok: false, mensaje: 'Ya originada' }); continue; }
        if (!r.propuesta || r.errores.length) {
          res.push({ cuenta: etiqueta, ok: false, mensaje: r.errores.join(' · ') || 'Sin propuesta' });
          continue;
        }
        await originar(r.propuesta, fechaOperativa);
        res.push({ cuenta: etiqueta, ok: true, mensaje: `${moneda(r.propuesta.principal)} · ${r.propuesta.calendario.length} cuotas` });
      } catch (e: any) {
        res.push({ cuenta: etiqueta, ok: false, mensaje: e.message });
      }
      setLote([...res]);
    }
    setLote(res);
    setMarcadas(new Set());
    setProcesando(false);
    const ok = res.filter(r => r.ok).length;
    toast.success(`Lote terminado: ${ok} de ${res.length} originadas`);
    cargar();
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        <select value={filtro} onChange={e => setFiltro(e.target.value)} className={INPUT} aria-label="Producto">
          <option value="">Todos los productos con Motor Contable de devengo</option>
          {productos.map(p => <option key={p.id} value={p.id}>{p.nombre}</option>)}
        </select>
        <label className="flex items-center gap-1.5 text-xs text-gray-600">
          <input type="checkbox" checked={verOriginadas} onChange={e => setVerOriginadas(e.target.checked)} />
          Mostrar ya originadas
        </label>
        <button onClick={cargar} disabled={cargando} className="text-xs text-blue-600 hover:text-blue-800 flex items-center gap-1">
          {cargando && <Spinner className="h-3 w-3" />} Actualizar
        </button>
        <button onClick={originarLote} disabled={!marcadas.size || procesando} className={`${BTN_PRIMARIO} ml-auto flex items-center gap-1.5`}>
          {procesando && <Spinner className="h-3 w-3" />} Originar seleccionadas ({marcadas.size})
        </button>
      </div>

      {lote && (
        <div className="border border-gray-200 rounded bg-white text-xs">
          <div className="px-3 py-2 border-b border-gray-100 flex justify-between font-semibold text-gray-700">
            Resultado del lote <button onClick={() => setLote(null)} className="text-gray-400 hover:text-gray-600">Cerrar</button>
          </div>
          {lote.map((r, i) => (
            <div key={i} className={`px-3 py-1 flex gap-3 ${r.ok ? 'text-emerald-700' : 'text-red-700'}`}>
              <span className="font-mono w-32">{r.cuenta}</span><span>{r.ok ? 'Originada' : 'No originada'}</span>
              <span className="text-gray-600">{r.mensaje}</span>
            </div>
          ))}
        </div>
      )}

      <div className="border border-gray-200 rounded-lg bg-white overflow-x-auto">
        <table className="w-full text-xs">
          <thead className="bg-[color:var(--theme-secondary)] text-white text-left font-medium">
            <tr>
              <th className="px-3 py-2 w-8" />
              <th className="px-3 py-2">Cuenta</th><th className="px-3 py-2">Solicitud</th>
              <th className="px-3 py-2">Producto</th><th className="px-3 py-2 text-right">Monto autorizado</th>
              <th className="px-3 py-2">Estatus cuenta</th><th className="px-3 py-2">Devengo</th><th className="px-3 py-2" />
            </tr>
          </thead>
          <tbody>
            {visibles.length === 0 && (
              <tr><td colSpan={8} className="px-3 py-6 text-center text-gray-400">
                {cargando ? 'Cargando…' : 'No hay cuentas pendientes de originar.'}
              </td></tr>
            )}
            {visibles.map(c => (
              <FilaCandidato key={c.credito_id} c={c} producto={nombreProducto.get(c.producto_id) ?? '—'}
                marcada={marcadas.has(c.credito_id)} onMarcar={() => alternar(c.credito_id)}
                abierta={abierta === c.credito_id}
                onAbrir={() => setAbierta(abierta === c.credito_id ? null : c.credito_id)}
                fechaOperativa={fechaOperativa}
                onOriginada={() => { setAbierta(null); cargar(); }} />
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function FilaCandidato({ c, producto, marcada, onMarcar, abierta, onAbrir, fechaOperativa, onOriginada }: {
  c: Candidato; producto: string; marcada: boolean; onMarcar: () => void; abierta: boolean; onAbrir: () => void;
  fechaOperativa: string | null; onOriginada: () => void;
}) {
  return (
    <>
      <tr className="border-t border-gray-100 hover:bg-gray-50">
        <td className="px-3 py-1.5">
          {!c.originado && <input type="checkbox" checked={marcada} onChange={onMarcar} aria-label={`Seleccionar ${c.no_cuenta}`} />}
        </td>
        <td className="px-3 py-1.5 font-mono">{c.no_cuenta ?? '—'}</td>
        <td className="px-3 py-1.5 font-mono">{c.no_sol ?? '—'}</td>
        <td className="px-3 py-1.5">{producto}</td>
        <td className="px-3 py-1.5 text-right font-mono">{moneda(c.monto_aut)}</td>
        <td className="px-3 py-1.5">{c.estatus_cuen ?? '—'}</td>
        <td className="px-3 py-1.5">
          {c.originado
            ? <span className="px-1.5 py-0.5 rounded border border-emerald-300 bg-emerald-50 text-emerald-700">{c.estatus_devengo}</span>
            : <span className="text-gray-400">Sin originar</span>}
        </td>
        <td className="px-3 py-1.5 text-right">
          <button onClick={onAbrir} className="text-blue-600 hover:underline">{abierta ? 'Cerrar' : 'Revisar'}</button>
        </td>
      </tr>
      {abierta && (
        <tr><td colSpan={8} className="bg-gray-50 px-4 py-3 border-t border-gray-100">
          <DetallePropuesta id={c.credito_id} fechaOperativa={fechaOperativa} onOriginada={onOriginada} />
        </td></tr>
      )}
    </>
  );
}

function DetallePropuesta({ id, fechaOperativa, onOriginada }: { id: string; fechaOperativa: string | null; onOriginada: () => void }) {
  const [r, setR] = useState<RespuestaPropuesta | null>(null);
  const [p, setP] = useState<Propuesta | null>(null);
  const [tasaPct, setTasaPct] = useState('');
  const [enviando, setEnviando] = useState(false);
  const [verCalendario, setVerCalendario] = useState(false);

  useEffect(() => {
    llamar<RespuestaPropuesta>(`/originacion/propuesta/${id}`)
      .then(x => {
        setR(x);
        setP(x.propuesta);
        if (x.propuesta) setTasaPct(String(+(x.propuesta.tasa_nominal_anual * 100).toFixed(6)));
      })
      .catch(e => toast.error('No se pudo leer la solicitud', { description: e.message }));
  }, [id]);

  if (!r) return <div className="flex items-center gap-2 text-xs text-gray-500"><Spinner /> Leyendo la solicitud…</div>;

  const enviar = async () => {
    if (!p) return;
    const tasa = Number(tasaPct) / 100;
    if (!(tasa > 0)) { toast.error('Capture una tasa anual mayor a cero'); return; }
    setEnviando(true);
    try {
      const regimen = await originar({ ...p, tasa_nominal_anual: tasa }, fechaOperativa);
      toast.success('Crédito originado en devengo', {
        description: regimen === 'INTERES_REAL' ? 'Se cargaron UDIs simuladas para el IVA sobre interés real' : 'IVA sobre interés nominal (16 %)',
      });
      onOriginada();
    } catch (e: any) {
      toast.error('No se pudo originar', { description: e.message });
    } finally {
      setEnviando(false);
    }
  };

  const cal = p?.calendario ?? [];
  return (
    <div className="space-y-2 text-xs">
      <div className="text-gray-600">
        <strong>{r.solicitud.cliente ?? 'Cliente sin nombre'}</strong>
        {r.solicitud.tipo_persona && <> · Persona {r.solicitud.tipo_persona}</>}
        {r.solicitud.periodicidad && <> · {r.solicitud.periodicidad}</>}
        {r.ya_originado && <span className="ml-2 text-emerald-700">Ya originada ({r.estatus_devengo})</span>}
      </div>
      {r.errores.map((e, i) => <div key={i} className="text-red-700"><strong>Error:</strong> {e}</div>)}
      {r.advertencias.map((a, i) => <div key={i} className="text-amber-700"><strong>Aviso:</strong> {a}</div>)}

      {p && (
        <>
          <div className="flex flex-wrap gap-4 items-end">
            <Campo etiqueta="Principal (Σ capital)"><span className="font-mono text-sm">{moneda(p.principal)} {p.moneda}</span></Campo>
            <Campo etiqueta="Fecha de desembolso">
              <input type="date" value={p.fecha_desembolso} className={INPUT}
                onChange={e => setP({ ...p, fecha_desembolso: e.target.value })} />
            </Campo>
            <Campo etiqueta="Tipo de cartera">
              <select value={p.tipo_cartera} className={INPUT} onChange={e => setP({ ...p, tipo_cartera: e.target.value as TipoCartera })}>
                <option value="COMERCIAL_GOBIERNO">Comercial — Gobierno (Estados, Municipios, APP)</option>
                <option value="COMERCIAL">Comercial</option>
                <option value="CONSUMO">Consumo</option>
                <option value="VIVIENDA">Vivienda (exento)</option>
              </select>
            </Campo>
            <Campo etiqueta="Tasa anual (%)">
              <input value={tasaPct} onChange={e => setTasaPct(e.target.value)} className={`${INPUT} w-24 font-mono`} inputMode="decimal" />
            </Campo>
            <Campo etiqueta="Convención">
              <select value={p.convencion} className={INPUT} onChange={e => setP({ ...p, convencion: e.target.value as Convencion })}>
                <option>ACT/360</option><option>ACT/365</option><option>30/360</option>
              </select>
            </Campo>
            <Campo etiqueta="Comisión por apertura">
              <input type="number" min={0} step="0.01" value={p.comision_apertura} className={`${INPUT} w-28 font-mono`}
                onChange={e => setP({ ...p, comision_apertura: Number(e.target.value) || 0 })} />
            </Campo>
          </div>
          <div className="text-gray-600">
            {cal.length} cuotas · primera {cal[0]?.fechaPago} · última {cal[cal.length - 1]?.fechaPago}
            <button onClick={() => setVerCalendario(v => !v)} className="ml-2 text-blue-600 hover:underline">
              {verCalendario ? 'Ocultar calendario' : 'Ver calendario'}
            </button>
          </div>
          {verCalendario && (
            <table className="text-xs bg-white border border-gray-200 rounded">
              <thead className="bg-[color:var(--theme-secondary)] text-white"><tr><th className="px-2 py-1">#</th><th className="px-2 py-1">Fecha</th><th className="px-2 py-1 text-right">Capital</th><th className="px-2 py-1 text-right">Interés (solicitud)</th></tr></thead>
              <tbody>{cal.map(f => (
                <tr key={f.numero} className="border-t border-gray-100 font-mono">
                  <td className="px-2 py-0.5">{f.numero}</td><td className="px-2 py-0.5">{f.fechaPago}</td>
                  <td className="px-2 py-0.5 text-right">{moneda(f.capital)}</td>
                  <td className="px-2 py-0.5 text-right">{f.interes != null ? moneda(f.interes) : '—'}</td>
                </tr>
              ))}</tbody>
            </table>
          )}
          {!r.ya_originado && (
            <button onClick={enviar} disabled={enviando || r.errores.length > 0} className={`${BTN_PRIMARIO} flex items-center gap-1.5`}>
              {enviando && <Spinner className="h-3 w-3" />} Originar en devengo
            </button>
          )}
        </>
      )}
    </div>
  );
}

const Campo = ({ etiqueta, children }: { etiqueta: string; children: React.ReactNode }) => (
  <label className="flex flex-col gap-0.5">
    <span className="text-[11px] font-semibold uppercase tracking-wide text-gray-500">{etiqueta}</span>
    {children}
  </label>
);

// ═══ Operaciones ═══════════════════════════════════════════════════════════

interface Credito {
  credito_id: string; no_cuenta: string | null; producto: string | null; estatus: string; etapa: number;
  sub_estatus_cartera: string | null; contador_pago_sostenido: number | null; requeridos: number | null;
  dias_mora_maximo: number | null; es_reestructurado: boolean; saldo_capital: number; tipo_cartera: string;
  moneda: string; fecha_valor: string; cuotas_pendientes: number; etiquetas: string[];
  exigible: { cuotas: number[]; capital: number; interes: number; iva: number; total: number };
  siguiente: { numero: number; fecha_vencimiento: string; total: number } | null;
}

type Accion = { tipo: 'PAGO' | 'PREPAGO' | 'REESTRUCTURA'; credito: Credito };

interface PagoPendiente {
  id: string; credito_id: string; referencia: string; origen: string; fecha_pago: string | null;
  capital: number; interes: number; iva_interes: number; motivo: string | null; intentos: number;
  no_cuenta: string | null; no_sol: string | null;
}

/** Pagos aplicados en Cartera que el devengo aún no pudo cobrar. */
function PagosCarteraPendientes({ onCambio }: { onCambio: () => void }) {
  const [pendientes, setPendientes] = useState<PagoPendiente[]>([]);
  const [reintentando, setReintentando] = useState<string | null>(null);

  const cargar = useCallback(async () => {
    try {
      setPendientes((await llamar<{ pendientes?: PagoPendiente[] }>('/pago-cartera/pendientes')).pendientes ?? []);
    } catch (e: any) {
      toast.error('No se pudieron leer los pagos pendientes', { description: e.message });
    }
  }, []);
  useEffect(() => { cargar(); }, [cargar]);

  const reintentar = async (id?: string) => {
    setReintentando(id ?? 'TODOS');
    try {
      const r = await llamar<{ aplicados: number; pendientes: number }>('/pago-cartera/reintentar', id ? { id } : {});
      if (r.aplicados) toast.success(`${r.aplicados} pago(s) cobrados en el devengo`);
      if (r.pendientes) toast.warning(`${r.pendientes} pago(s) siguen pendientes`, { description: 'Vea el motivo en la tabla.' });
      await cargar();
      onCambio();
    } catch (e: any) {
      toast.error('No se pudo reintentar', { description: e.message });
    } finally {
      setReintentando(null);
    }
  };

  if (!pendientes.length) return null;
  return (
    <div className="border border-amber-200 rounded-lg bg-amber-50/50">
      <div className="px-3 py-2 flex items-center justify-between border-b border-amber-200">
        <span className="text-xs font-semibold text-amber-800">
          Pagos de Cartera pendientes de cobrar en el devengo ({pendientes.length})
        </span>
        <button onClick={() => reintentar()} disabled={!!reintentando} className={BTN_SECUNDARIO}>
          {reintentando === 'TODOS' ? 'Reintentando…' : 'Reintentar todos'}
        </button>
      </div>
      <table className="w-full text-xs">
        <thead className="bg-[color:var(--theme-secondary)] text-white text-left font-medium">
          <tr>
            <th className="px-3 py-1.5">Cuenta</th><th className="px-3 py-1.5">Referencia</th><th className="px-3 py-1.5">Fecha de pago</th>
            <th className="px-3 py-1.5 text-right">Capital + interés + IVA</th><th className="px-3 py-1.5">Motivo</th><th className="px-3 py-1.5" />
          </tr>
        </thead>
        <tbody>
          {pendientes.map(p => (
            <tr key={p.id} className="border-t border-amber-100 align-top">
              <td className="px-3 py-1.5 font-mono">{p.no_cuenta || p.no_sol || p.credito_id.slice(0, 8)}</td>
              <td className="px-3 py-1.5 font-mono">{p.referencia}<div className="text-gray-400">{p.origen}</div></td>
              <td className="px-3 py-1.5 font-mono">{p.fecha_pago ?? '—'}</td>
              <td className="px-3 py-1.5 text-right font-mono">{moneda(p.capital + p.interes + p.iva_interes)}</td>
              <td className="px-3 py-1.5 text-amber-800">{p.motivo ?? 'Sin intentar'}<div className="text-gray-400">{p.intentos} intento(s)</div></td>
              <td className="px-3 py-1.5 text-right">
                <button onClick={() => reintentar(p.id)} disabled={!!reintentando} className="text-blue-600 hover:underline disabled:opacity-40">
                  {reintentando === p.id ? 'Reintentando…' : 'Reintentar'}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function OperacionesCredito({ onCambio }: { onCambio?: () => void }) {
  const [creditos, setCreditos] = useState<Credito[]>([]);
  const [cargando, setCargando] = useState(true);
  const [accion, setAccion] = useState<Accion | null>(null);

  const cargar = useCallback(async () => {
    setCargando(true);
    try {
      setCreditos((await llamar<{ creditos: Credito[] }>('/creditos')).creditos);
    } catch (e: any) {
      toast.error('No se pudieron leer los créditos', { description: e.message });
    } finally {
      setCargando(false);
    }
  }, []);

  useEffect(() => { cargar(); }, [cargar]);

  const terminar = () => { setAccion(null); cargar(); onCambio?.(); };

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <p className="text-xs text-gray-500">
          Las operaciones se aplican a la <strong>fecha valor</strong> de cada crédito (su último día devengado por el EOD).
        </p>
        <button onClick={cargar} disabled={cargando} className="text-xs text-blue-600 hover:text-blue-800 flex items-center gap-1">
          {cargando && <Spinner className="h-3 w-3" />} Actualizar
        </button>
      </div>
      <PagosCarteraPendientes onCambio={cargar} />
      <div className="border border-gray-200 rounded-lg bg-white overflow-x-auto">
        <table className="w-full text-xs">
          <thead className="bg-[color:var(--theme-secondary)] text-white text-left font-medium">
            <tr>
              <th className="px-3 py-2">Cuenta</th><th className="px-3 py-2">Producto</th><th className="px-3 py-2">Estado</th>
              <th className="px-3 py-2 text-right">Saldo capital</th><th className="px-3 py-2">Fecha valor</th>
              <th className="px-3 py-2 text-right">Exigible</th><th className="px-3 py-2">Siguiente cuota</th><th className="px-3 py-2" />
            </tr>
          </thead>
          <tbody>
            {creditos.length === 0 && (
              <tr><td colSpan={8} className="px-3 py-6 text-center text-gray-400">
                {cargando ? 'Cargando…' : 'No hay créditos originados en el módulo de devengo.'}
              </td></tr>
            )}
            {creditos.map(c => {
              const activo = c.estatus === 'ACTIVO';
              return (
                <tr key={c.credito_id} className="border-t border-gray-100 align-top">
                  <td className="px-3 py-1.5 font-mono">
                    <button type="button" onClick={() => abrirCreditoEnCartera(c.credito_id)}
                      title="Ver el detalle en Cartera Banca de Desarrollo"
                      className="text-[color:var(--theme-link)] hover:underline font-mono text-left">
                      {c.no_cuenta || c.credito_id.slice(0, 8)}
                    </button>
                  </td>
                  <td className="px-3 py-1.5">{c.producto ?? '—'}<div className="text-gray-400">{c.tipo_cartera}</div></td>
                  <td className="px-3 py-1.5">
                    <span className="font-semibold">Etapa {c.etapa}</span> · {c.estatus}
                    {c.sub_estatus_cartera && c.sub_estatus_cartera !== 'NORMAL' && (
                      <div className="text-gray-500">
                        {c.sub_estatus_cartera}
                        {c.requeridos ? ` ${c.contador_pago_sostenido ?? 0}/${c.requeridos}` : ''}
                      </div>
                    )}
                    {(c.dias_mora_maximo ?? 0) > 0 && <div className="text-red-600">{c.dias_mora_maximo} días de mora</div>}
                    <div className="flex gap-1 mt-0.5">
                      {c.etiquetas.map(t => (
                        <span key={t} className={`px-1 rounded border text-[11px] ${t === 'BULLET' ? 'border-violet-300 bg-violet-50 text-violet-700' : 'border-orange-300 bg-orange-50 text-orange-700'}`}>{t}</span>
                      ))}
                    </div>
                  </td>
                  <td className="px-3 py-1.5 text-right font-mono">{moneda(c.saldo_capital)}</td>
                  <td className="px-3 py-1.5 font-mono">{c.fecha_valor}</td>
                  <td className="px-3 py-1.5 text-right font-mono">
                    {c.exigible.total > 0
                      ? <span className="text-red-700">{moneda(c.exigible.total)}<div className="text-gray-400">cuotas {c.exigible.cuotas.join(', ')}</div></span>
                      : <span className="text-gray-400">—</span>}
                  </td>
                  <td className="px-3 py-1.5 font-mono">
                    {c.siguiente ? <>#{c.siguiente.numero} {c.siguiente.fecha_vencimiento}<div className="text-gray-500">{moneda(c.siguiente.total)}</div></> : '—'}
                  </td>
                  <td className="px-3 py-1.5">
                    {activo && (
                      <div className="flex flex-col gap-1 items-end">
                        <button disabled={c.exigible.total <= 0} onClick={() => setAccion({ tipo: 'PAGO', credito: c })} className={BTN_SECUNDARIO}>Pagar exigible</button>
                        <button onClick={() => setAccion({ tipo: 'PREPAGO', credito: c })} className={BTN_SECUNDARIO}>Liquidar (prepago)</button>
                        <button onClick={() => setAccion({ tipo: 'REESTRUCTURA', credito: c })} className={BTN_SECUNDARIO}>Reestructurar</button>
                      </div>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <ModalesAccion accion={accion} onCerrar={() => setAccion(null)} onHecho={terminar} />
    </div>
  );
}

function ModalesAccion({ accion, onCerrar, onHecho }: { accion: Accion | null; onCerrar: () => void; onHecho: () => void }) {
  if (!accion) return null;
  if (accion.tipo === 'PAGO') return <ModalPago c={accion.credito} onCerrar={onCerrar} onHecho={onHecho} />;
  if (accion.tipo === 'PREPAGO') return <ModalPrepago c={accion.credito} onCerrar={onCerrar} onHecho={onHecho} />;
  return <ModalReestructura c={accion.credito} onCerrar={onCerrar} onHecho={onHecho} />;
}

function Dato({ etiqueta, children }: { etiqueta: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <div className="text-[11px] uppercase tracking-wide text-gray-500">{etiqueta}</div>
      <div className="text-xs text-gray-900 font-medium mt-0.5">{children}</div>
    </div>
  );
}

/**
 * Situación del crédito en el devengo normativo (Cierre Diario) y sus operaciones:
 * lo mismo que su renglón en Operaciones de crédito. Sin originar en el devengo → aviso.
 */
export function EstadoDevengoCredito({ creditoId, soloLectura = false }: { creditoId: string; soloLectura?: boolean }) {
  const [c, setC] = useState<Credito | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [accion, setAccion] = useState<Accion | null>(null);

  const cargar = useCallback(async () => {
    try {
      const r = await llamar<{ creditos: Credito[] }>('/creditos');
      setC(r.creditos.find(x => x.credito_id === creditoId) ?? null);
      setError(null);
    } catch (e: any) {
      setError(e.message);
      setC(null);
    }
  }, [creditoId]);
  useEffect(() => { cargar(); }, [cargar]);

  const terminar = () => { setAccion(null); cargar(); };
  const activo = c?.estatus === 'ACTIVO';

  return (
    <div>
      <div className="bg-primary-tint-theme px-3 py-2 mb-3 text-sm font-medium text-gray-800 border-l-4 border-primary-theme flex items-center justify-between">
        <span>Situación en el devengo normativo (Cierre Diario)</span>
        <button onClick={cargar} className="text-xs font-normal text-blue-600 hover:text-blue-800">Actualizar</button>
      </div>
      {c === undefined ? (
        <div className="text-xs text-gray-400 flex items-center gap-2"><Spinner className="h-3 w-3" /> Cargando…</div>
      ) : error ? (
        <div className="text-xs text-red-700">No se pudo leer el devengo: {error}</div>
      ) : !c ? (
        <div className="text-xs text-gray-500">Este crédito no está originado en el módulo de devengo (Cierre Diario → Originación en devengo).</div>
      ) : (
        <div className="flex flex-col lg:flex-row gap-4 lg:items-start">
          <div className="grid grid-cols-2 md:grid-cols-4 gap-x-6 gap-y-3 flex-1">
            <Dato etiqueta="Etapa">Etapa {c.etapa} · {c.estatus}</Dato>
            <Dato etiqueta="Observaciones">
              {c.sub_estatus_cartera && c.sub_estatus_cartera !== 'NORMAL'
                ? <>{c.sub_estatus_cartera}{c.requeridos ? ` ${c.contador_pago_sostenido ?? 0}/${c.requeridos}` : ''}</>
                : 'Normal'}
              {c.etiquetas.length > 0 && (
                <span className="ml-1 inline-flex gap-1">
                  {c.etiquetas.map(t => (
                    <span key={t} className={`px-1 rounded border text-[11px] ${t === 'BULLET' ? 'border-violet-300 bg-violet-50 text-violet-700' : 'border-orange-300 bg-orange-50 text-orange-700'}`}>{t}</span>
                  ))}
                </span>
              )}
            </Dato>
            <Dato etiqueta="Días de mora">
              <span className={(c.dias_mora_maximo ?? 0) > 0 ? 'text-red-600' : ''}>{c.dias_mora_maximo ?? 0}</span>
            </Dato>
            <Dato etiqueta="Saldo capital"><span className="font-mono">{moneda(c.saldo_capital)}</span></Dato>
            <Dato etiqueta="Fecha valor"><span className="font-mono">{c.fecha_valor}</span></Dato>
            <Dato etiqueta="Exigible">
              {c.exigible.total > 0
                ? <span className="font-mono text-red-700">{moneda(c.exigible.total)} <span className="text-gray-400">· cuotas {c.exigible.cuotas.join(', ')}</span></span>
                : <span className="text-gray-400">—</span>}
            </Dato>
            <Dato etiqueta="Siguiente cuota">
              {c.siguiente
                ? <span className="font-mono">#{c.siguiente.numero} {c.siguiente.fecha_vencimiento} · {moneda(c.siguiente.total)}</span>
                : '—'}
            </Dato>
            <Dato etiqueta="Cuotas pendientes"><span className="font-mono">{c.cuotas_pendientes}</span></Dato>
          </div>
          {activo && !soloLectura && (
            <div className="flex lg:flex-col gap-1 lg:items-stretch">
              <button disabled={c.exigible.total <= 0} onClick={() => setAccion({ tipo: 'PAGO', credito: c })} className={BTN_SECUNDARIO}>Pagar exigible</button>
              <button onClick={() => setAccion({ tipo: 'PREPAGO', credito: c })} className={BTN_SECUNDARIO}>Liquidar (prepago)</button>
              <button onClick={() => setAccion({ tipo: 'REESTRUCTURA', credito: c })} className={BTN_SECUNDARIO}>Reestructurar</button>
            </div>
          )}
        </div>
      )}
      <ModalesAccion accion={accion} onCerrar={() => setAccion(null)} onHecho={terminar} />
    </div>
  );
}

function Modal({ titulo, children, onCerrar }: { titulo: string; children: React.ReactNode; onCerrar: () => void }) {
  return (
    <div className="fixed inset-0 z-50 bg-black/30 flex items-center justify-center p-4" onClick={onCerrar}>
      <div className="bg-white rounded-lg border border-gray-300 w-full max-w-lg max-h-[90vh] overflow-y-auto" onClick={e => e.stopPropagation()}>
        <div className="px-5 py-3 border-l-4 border-primary-theme border-b border-gray-200 text-xs font-medium uppercase text-gray-800">{titulo}</div>
        <div className="px-5 py-4 space-y-3 text-sm">{children}</div>
      </div>
    </div>
  );
}

/** Lo que la operación dejó en Cartera Banca de Desarrollo (respuesta del devengo). */
type CarteraOperacion = { error: string } | {
  pago?: { aplicado?: number; avisos?: number; liquidacion?: { total: number } | null;
           cuenta_eje?: { saldoFinal?: number } | null } | null;
  tabla_reescrita?: boolean;
} | null;

export function textoCartera(cb: CarteraOperacion | undefined): string | undefined {
  if (!cb || 'error' in cb) return undefined;
  const partes: string[] = [];
  const p = cb.pago;
  if (p?.aplicado) {
    partes.push(`Cartera: ${moneda(p.aplicado)} aplicados a ${p.avisos ?? 0} aviso(s)`);
    if (p.liquidacion) partes.push(`aviso de liquidación ${moneda(p.liquidacion.total)}`);
    if (p.cuenta_eje) partes.push(`cuenta EJE: abono y cargo, saldo ${moneda(p.cuenta_eje.saldoFinal)}`);
  }
  if (cb.tabla_reescrita) partes.push('Amortizaciones con el calendario nuevo');
  return partes.length ? partes.join(' · ') : undefined;
}

/** Ejecuta la operación con aviso y manejo de error uniforme. */
function useOperacion(onHecho: () => void) {
  const [enviando, setEnviando] = useState(false);
  const ejecutar = async (ruta: string, body: unknown, exito: string) => {
    setEnviando(true);
    try {
      const r = await llamar<{ cartera_banca_desarrollo?: CarteraOperacion }>(ruta, body);
      const cb = r?.cartera_banca_desarrollo;
      if (cb && 'error' in cb) {
        toast.warning(exito, { description: `El devengo quedó aplicado, pero Cartera no se actualizó: ${cb.error}` });
      } else {
        toast.success(exito, { description: textoCartera(cb) });
      }
      onHecho();
    } catch (e: any) {
      toast.error('La operación no se aplicó', { description: e.message });
    } finally {
      setEnviando(false);
    }
  };
  return { enviando, ejecutar };
}

function ModalPago({ c, onCerrar, onHecho }: { c: Credito; onCerrar: () => void; onHecho: () => void }) {
  const [m, setM] = useState({ capital: c.exigible.capital, interes: c.exigible.interes, iva_interes: c.exigible.iva });
  const { enviando, ejecutar } = useOperacion(onHecho);
  const total = Math.round((m.capital + m.interes + m.iva_interes) * 100) / 100;
  return (
    <Modal titulo={`Pago ordinario · ${c.no_cuenta || c.credito_id.slice(0, 8)}`} onCerrar={onCerrar}>
      <p className="text-xs text-gray-500">Fecha valor {c.fecha_valor} · cuotas exigibles {c.exigible.cuotas.join(', ')}</p>
      {(['capital', 'interes', 'iva_interes'] as const).map(k => (
        <Campo key={k} etiqueta={k === 'iva_interes' ? 'IVA del interés' : k === 'interes' ? 'Interés' : 'Capital'}>
          <input type="number" min={0} step="0.01" value={m[k]} className={`${INPUT} font-mono`}
            onChange={e => setM({ ...m, [k]: Number(e.target.value) || 0 })} />
        </Campo>
      ))}
      <div className="text-right font-mono">Total {moneda(total)}</div>
      <div className="flex justify-end gap-2">
        <button onClick={onCerrar} className={BTN_SECUNDARIO}>Cancelar</button>
        <button disabled={enviando || total <= 0} className={BTN_PRIMARIO}
          onClick={() => ejecutar('/pago-ordinario', { credito_id: c.credito_id, fecha: c.fecha_valor, ...m }, `Pago de ${moneda(total)} aplicado`)}>
          {enviando ? 'Aplicando…' : 'Aplicar pago'}
        </button>
      </div>
    </Modal>
  );
}

function ModalPrepago({ c, onCerrar, onHecho }: { c: Credito; onCerrar: () => void; onHecho: () => void }) {
  const { enviando, ejecutar } = useOperacion(onHecho);
  return (
    <Modal titulo={`Liquidación anticipada · ${c.no_cuenta || c.credito_id.slice(0, 8)}`} onCerrar={onCerrar}>
      <p>
        Se liquidará el crédito al <strong className="font-mono">{c.fecha_valor}</strong>: capital {moneda(c.saldo_capital)} más
        intereses e IVA devengados a esa fecha; la comisión pendiente de diferir se reconoce completa.
      </p>
      {c.etapa === 3 && <p className="text-xs text-amber-700">En Etapa 3 se registra EVT_CR_PREPAGO_E3 (cobro de lo controlado en cuentas de orden).</p>}
      <div className="flex justify-end gap-2">
        <button onClick={onCerrar} className={BTN_SECUNDARIO}>Cancelar</button>
        <button disabled={enviando} className={BTN_PRIMARIO}
          onClick={() => ejecutar('/prepago', { credito_id: c.credito_id, fecha: c.fecha_valor }, 'Crédito liquidado')}>
          {enviando ? 'Liquidando…' : 'Liquidar'}
        </button>
      </div>
    </Modal>
  );
}

function ModalReestructura({ c, onCerrar, onHecho }: { c: Credito; onCerrar: () => void; onHecho: () => void }) {
  const [plazo, setPlazo] = useState(12);
  const [primera, setPrimera] = useState(sumarMeses(c.fecha_valor, 1));
  const [tasaPct, setTasaPct] = useState('');
  const { enviando, ejecutar } = useOperacion(onHecho);
  const calendario = plazo > 0 ? calendarioCapitalIgual(c.saldo_capital, plazo, primera) : [];
  const valido = plazo > 0 && primera > c.fecha_valor;
  return (
    <Modal titulo={`Reestructura · ${c.no_cuenta || c.credito_id.slice(0, 8)}`} onCerrar={onCerrar}>
      <p className="text-xs text-gray-500">
        Fecha {c.fecha_valor} · saldo {moneda(c.saldo_capital)} · Etapa {c.etapa}.
        Las cuotas no pagadas se sustituyen; los intereses e IVA devengados se arrastran a la primera cuota nueva.
        {c.etapa > 1 && ' El crédito conserva su etapa y entra en observación de pago sostenido.'}
      </p>
      <div className="flex gap-3">
        <Campo etiqueta="Cuotas mensuales">
          <input type="number" min={1} max={480} value={plazo} className={`${INPUT} w-24`} onChange={e => setPlazo(Math.max(0, Math.floor(Number(e.target.value))))} />
        </Campo>
        <Campo etiqueta="Primer vencimiento">
          <input type="date" value={primera} className={INPUT} onChange={e => setPrimera(e.target.value)} />
        </Campo>
        <Campo etiqueta="Nueva tasa (%) opcional">
          <input value={tasaPct} onChange={e => setTasaPct(e.target.value)} className={`${INPUT} w-24 font-mono`} inputMode="decimal" />
        </Campo>
      </div>
      {!valido && <p className="text-xs text-red-600">El primer vencimiento debe ser posterior a {c.fecha_valor}.</p>}
      <div className="max-h-48 overflow-y-auto border border-gray-100 rounded">
        <table className="w-full text-xs font-mono">
          <tbody>{calendario.map((f, i) => (
            <tr key={i} className="border-t border-gray-50"><td className="px-2">{i + 1}</td><td className="px-2">{f.fecha_vencimiento}</td><td className="px-2 text-right">{moneda(f.capital)}</td></tr>
          ))}</tbody>
        </table>
      </div>
      <div className="flex justify-end gap-2">
        <button onClick={onCerrar} className={BTN_SECUNDARIO}>Cancelar</button>
        <button disabled={enviando || !valido} className={BTN_PRIMARIO}
          onClick={() => ejecutar('/reestructurar', {
            credito_id: c.credito_id, fecha: c.fecha_valor, calendario,
            ...(Number(tasaPct) > 0 ? { tasa_nominal_anual: Number(tasaPct) / 100 } : {}),
          }, 'Crédito reestructurado')}>
          {enviando ? 'Reestructurando…' : 'Reestructurar'}
        </button>
      </div>
    </Modal>
  );
}
