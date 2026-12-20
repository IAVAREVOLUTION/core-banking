/**
 * CierreDiarioModule.tsx — Simulador de Cierre Diario (EOD).
 *
 * Backend: Edge Function devengo-normativo, rutas /eod/*.
 *   GET  /eod/estado            fecha operativa, UDI, último cierre, pólizas, conciliación
 *   POST /eod/fecha-operativa   inicializa la fecha operativa
 *   POST /eod/ejecutar          cierre atómico (devengo → exigibles → Etapa 3 → pólizas → candado → fecha + 1)
 *   POST /eod/revertir          deshace el último cierre (pruebas)
 */
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { toast } from '@/app/lib/notificaciones';
import { llamar, Spinner } from './devengoApi';
import { OriginacionDevengo, OperacionesCredito } from './CarteraDevengo';
import {
  CUENTA_IVA_POR_TRASLADAR, CUENTAS_IVA, fechaLarga, moneda, ordenarPartidas, partesDescripcion,
  numeroEtapa, progresoPagoSostenido, semaforo, sumasIguales, textoCriterioE3,
  type ConciliacionVista, type EtiquetaVista, type ExigiblesVista, type ObservacionVista, type PolizaVista,
  type ReinicioVista, type RehabilitacionVista, type TraspasoE2Vista,
} from '@/app/lib/cierreDiarioVista';


interface Cierre {
  id: string;
  fecha_operativa: string;
  fecha_siguiente: string | null;
  udi_valor: number | null;
  udi_fuente: string | null;
  creditos_procesados: number;
  interes_nominal: number;
  interes_cuentas_orden: number;
  amortizacion_comision: number;
  iva_devengado: number;
  iva_cuentas_orden: number;
  traspasos_e3: number;
  alertas_e3: {
    credito_id: string; no_cuenta: string | null; dias_mora: number; etapa_anterior: number;
    criterio?: string | null; cuotas_vencidas?: number | null;
    dias_mora_principal?: number | null; dias_mora_intereses?: number | null; etiquetas?: EtiquetaVista[];
  }[];
  traspasos_e2?: number;
  alertas_e2?: TraspasoE2Vista[] | null;
  exigibles: ExigiblesVista | null;
}

interface Estado {
  fecha_operativa: string | null;
  udi: { valor: number; fuente: string } | null;
  ultimo_cierre: Cierre | null;
  polizas: PolizaVista[];
  conciliacion: ConciliacionVista | null;
  historial: { id: string; fecha_operativa: string; estatus: string; creditos_procesados: number; traspasos_e3: number; traspasos_e2?: number }[];
  observacion: ObservacionVista[];
  rehabilitaciones: RehabilitacionVista[];
  reinicios: ReinicioVista[];
  creditos_activos: number;
  renglones_sin_poliza: number;
}

const EVENTO_NOMBRE: Record<string, string> = {
  EVT_CR_DEV_EOD: 'Devengo diario (balance)',
  EVT_CR_EXIGIBLE: 'Cuotas a cartera vigente exigible',
  EVT_CR_TRASP_E2: 'Traspaso a Etapa 2',
  EVT_CR_REGRESO_E2_E1: 'Normalización Etapa 2 → 1',
  EVT_CR_TRASP_E3: 'Traspaso a Etapa 3',
  EVT_CR_REHAB_E1: 'Rehabilitación a Etapa 1',
  EVT_CR_PAGO_E3: 'Cobro en Etapa 3',
  EVT_CR_PREPAGO_E3: 'Liquidación en Etapa 3',
  EVT_CR_DEV_E3_ORD: 'Devengo Etapa 3 (cuentas de orden)',
};

type Vista = 'EOD' | 'ORIGINACION' | 'OPERACIONES';
const VISTAS: { id: Vista; nombre: string }[] = [
  { id: 'EOD', nombre: 'Cierre diario (EOD)' },
  { id: 'ORIGINACION', nombre: 'Originación en devengo' },
  { id: 'OPERACIONES', nombre: 'Operaciones de crédito' },
];

export function CierreDiarioModule() {
  const [vista, setVista] = useState<Vista>('EOD');
  const [fechaOperativa, setFechaOperativa] = useState<string | null>(null);
  useEffect(() => {
    if (vista === 'EOD') return;
    llamar<{ fecha_operativa: string | null }>('/eod/estado').then(e => setFechaOperativa(e.fecha_operativa)).catch(() => {});
  }, [vista]);
  return (
    <div>
      <div className="bg-primary-theme border-b border-gray-400">
        <div className="flex items-center overflow-x-auto">
          {VISTAS.map(v => (
            <button key={v.id} onClick={() => setVista(v.id)}
              className={`px-4 py-2 text-xs whitespace-nowrap border-r border-gray-500/30 ${
                vista === v.id ? 'bg-secondary-theme text-white font-medium' : 'text-white/90 hover:bg-[color:var(--theme-primary-hover)]'
              }`}>
              {v.nombre}
            </button>
          ))}
        </div>
      </div>
      {vista === 'EOD' && <SimuladorEOD />}
      {vista === 'ORIGINACION' && <div className="p-6"><OriginacionDevengo fechaOperativa={fechaOperativa} /></div>}
      {vista === 'OPERACIONES' && <div className="p-6"><OperacionesCredito /></div>}
    </div>
  );
}

function SimuladorEOD() {
  const [estado, setEstado] = useState<Estado | null>(null);
  const [cargando, setCargando] = useState(true);
  const [ejecutando, setEjecutando] = useState(false);
  const [revirtiendo, setRevirtiendo] = useState(false);
  const [confirmarReverso, setConfirmarReverso] = useState(false);
  const [permitirMock, setPermitirMock] = useState(false);
  const [fechaInicial, setFechaInicial] = useState(new Date().toISOString().slice(0, 10));
  const [falla, setFalla] = useState<{ mensaje: string; conciliacion?: ConciliacionVista } | null>(null);

  const cargar = useCallback(async () => {
    setCargando(true);
    try {
      setEstado(await llamar<Estado>('/eod/estado'));
    } catch (e: any) {
      toast.error('No se pudo leer el estado del cierre', { description: e.message });
    } finally {
      setCargando(false);
    }
  }, []);

  useEffect(() => { cargar(); }, [cargar]);

  const fecha = estado?.fecha_operativa ?? null;

  const inicializarFecha = async () => {
    try {
      await llamar('/eod/fecha-operativa', { fecha: fechaInicial });
      toast.success('Fecha operativa inicializada', { description: fechaInicial });
      cargar();
    } catch (e: any) {
      toast.error('No se pudo fijar la fecha operativa', { description: e.message });
    }
  };

  const cargarUdiSimulada = async () => {
    if (!fecha) return;
    try {
      await llamar('/udis/mock', { desde: fecha, hasta: fecha });
      setPermitirMock(true);
      toast.success('UDI simulada cargada', { description: `Sólo para pruebas · ${fecha}` });
      cargar();
    } catch (e: any) {
      toast.error('No se pudo cargar la UDI simulada', { description: e.message });
    }
  };

  const ejecutar = async () => {
    if (!fecha) return;
    setEjecutando(true);
    setFalla(null);
    try {
      const r = await llamar<{ fecha_operativa: string; fecha_siguiente: string; resumen: { creditosProcesados: number } }>(
        '/eod/ejecutar', { fecha, permitir_udi_mock: permitirMock });
      toast.success(`Cierre del ${r.fecha_operativa} ejecutado`, {
        description: `${r.resumen.creditosProcesados} créditos · nueva fecha operativa ${r.fecha_siguiente}`,
      });
      await cargar();
    } catch (e: any) {
      setFalla({ mensaje: e.message, conciliacion: e.payload?.conciliacion });
      toast.error('El cierre no se aplicó (se revirtió completo)', { description: e.message });
    } finally {
      setEjecutando(false);
    }
  };

  const revertir = async () => {
    setRevirtiendo(true);
    setFalla(null);
    try {
      const r = await llamar<{ fecha_operativa: string; polizas_eliminadas: number; creditos_restaurados: number }>('/eod/revertir', {});
      toast.success(`Cierre del ${r.fecha_operativa} revertido`, {
        description: `${r.polizas_eliminadas} pólizas eliminadas · ${r.creditos_restaurados} créditos restaurados`,
      });
      await cargar();
    } catch (e: any) {
      toast.error('No se pudo revertir', { description: e.message });
    } finally {
      setRevirtiendo(false);
      setConfirmarReverso(false);
    }
  };

  const cierre = estado?.ultimo_cierre ?? null;
  // Si el cierre falló por el candado, se muestra la conciliación que lo detuvo.
  const conciliacion = falla?.conciliacion ?? estado?.conciliacion ?? null;
  const udiFaltante = !!fecha && !estado?.udi;
  const udiEsMock = estado?.udi?.fuente === 'MOCK';
  const puedeEjecutar = !!fecha && !ejecutando && !revirtiendo && !udiFaltante && (!udiEsMock || permitirMock);

  if (cargando && !estado) {
    return (
      <div className="p-10 flex items-center justify-center gap-2 text-sm text-gray-500">
        <Spinner className="h-5 w-5 text-[color:var(--theme-primary)]" /> Cargando estado del cierre…
      </div>
    );
  }

  return (
    <div className="p-6 space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-lg font-semibold text-gray-900">Simulador de Cierre Diario (EOD)</h2>
          <p className="text-xs text-gray-500">
            Devengo por interés efectivo, IVA por trasladar y pólizas del Motor Contable en una sola transacción.
          </p>
        </div>
        <button onClick={cargar} disabled={cargando} className="text-xs text-blue-600 hover:text-blue-800 flex items-center gap-1 disabled:opacity-50">
          {cargando ? <Spinner className="h-3 w-3" /> : null} Actualizar
        </button>
      </div>

      {/* ── Barra de control ─────────────────────────────────────────── */}
      <section className="border border-gray-200 rounded-lg bg-white">
        <div className="flex flex-wrap items-stretch divide-x divide-gray-100">
          <div className="px-5 py-4 min-w-[260px]">
            <div className="text-[11px] font-semibold uppercase tracking-wide text-gray-500">Fecha operativa actual</div>
            {fecha ? (
              <>
                <div className="text-3xl font-bold text-gray-900 font-mono">{fecha}</div>
                <div className="text-xs text-gray-500 capitalize">{fechaLarga(fecha)}</div>
              </>
            ) : (
              <div className="mt-2 flex items-center gap-2">
                <input type="date" value={fechaInicial} onChange={e => setFechaInicial(e.target.value)}
                  className="border border-gray-300 rounded px-2 py-1 text-sm" aria-label="Fecha operativa inicial" />
                <button onClick={inicializarFecha}
                  className="px-3 py-1.5 text-xs font-medium rounded bg-[color:var(--theme-primary)] text-white hover:bg-[color:var(--theme-primary-hover)]">
                  Inicializar
                </button>
              </div>
            )}
          </div>

          <div className="px-5 py-4 min-w-[220px]">
            <div className="text-[11px] font-semibold uppercase tracking-wide text-gray-500">UDI del día</div>
            {estado?.udi ? (
              <div className="flex items-baseline gap-2">
                <span className="text-3xl font-bold text-gray-900 font-mono">{estado.udi.valor.toFixed(6)}</span>
                <span className={`text-[11px] px-1.5 py-0.5 rounded border ${udiEsMock ? 'border-amber-300 bg-amber-50 text-amber-700' : 'border-emerald-300 bg-emerald-50 text-emerald-700'}`}>
                  {estado.udi.fuente}
                </span>
              </div>
            ) : (
              <div className="text-sm text-red-600 mt-1">{fecha ? 'Sin valor para la fecha operativa' : '—'}</div>
            )}
            {udiFaltante && (
              <button onClick={cargarUdiSimulada} className="mt-1 text-xs text-blue-600 hover:underline">
                Cargar UDI simulada del día
              </button>
            )}
            {udiEsMock && (
              <label className="mt-1 flex items-center gap-1.5 text-xs text-gray-600">
                <input type="checkbox" checked={permitirMock} onChange={e => setPermitirMock(e.target.checked)} />
                Permitir UDI simulada
              </label>
            )}
          </div>

          <div className="px-5 py-4 text-xs text-gray-600 space-y-0.5 min-w-[180px]">
            <div><span className="text-gray-500">Créditos activos:</span> <strong>{estado?.creditos_activos ?? 0}</strong></div>
            <div><span className="text-gray-500">Último cierre:</span> <strong className="font-mono">{cierre?.fecha_operativa ?? '—'}</strong></div>
            {(estado?.renglones_sin_poliza ?? 0) > 0 && (
              <div className="text-amber-700">{estado!.renglones_sin_poliza} renglones del auxiliar sin póliza</div>
            )}
          </div>

          <div className="px-5 py-4 flex items-center gap-2 ml-auto">
            <button onClick={() => setConfirmarReverso(true)} disabled={!cierre || ejecutando || revirtiendo}
              className="px-3 py-2 text-xs font-medium rounded border border-gray-300 text-gray-700 bg-white hover:bg-gray-50 disabled:opacity-40">
              Revertir Último Cierre
            </button>
            <button onClick={ejecutar} disabled={!puedeEjecutar}
              className="px-5 py-2.5 text-sm font-semibold rounded bg-[color:var(--theme-primary)] text-white hover:bg-[color:var(--theme-primary-hover)] disabled:opacity-40 flex items-center gap-2">
              {ejecutando && <Spinner />}
              {ejecutando ? 'Ejecutando cierre…' : 'Ejecutar Cierre Diario (EOD)'}
            </button>
          </div>
        </div>
        {falla && (
          <div className="border-t border-red-200 bg-red-50 px-5 py-2.5 text-xs text-red-700">
            <strong>El cierre no se aplicó.</strong> {falla.mensaje}
          </div>
        )}
      </section>

      {/* ── Semáforo de conciliación ─────────────────────────────────── */}
      <SemaforoConciliacion conciliacion={conciliacion} deFalla={!!falla?.conciliacion} />

      {/* ── Paneles ──────────────────────────────────────────────────── */}
      <div className="grid grid-cols-1 xl:grid-cols-5 gap-4">
        <div className="xl:col-span-2"><PanelOperativo cierre={cierre} observacion={estado?.observacion ?? []}
          rehabilitaciones={estado?.rehabilitaciones ?? []} reinicios={estado?.reinicios ?? []} /></div>
        <div className="xl:col-span-3"><PanelContable polizas={estado?.polizas ?? []} fecha={cierre?.fecha_operativa ?? null} /></div>
      </div>

      {(estado?.historial?.length ?? 0) > 0 && (
        <details className="border border-gray-200 rounded-lg bg-white text-xs">
          <summary className="px-4 py-2 cursor-pointer text-gray-600 select-none">Historial de cierres</summary>
          <table className="w-full">
            <thead><tr className="text-gray-500 text-left">
              <th className="px-4 py-1.5 font-medium">Fecha operativa</th><th className="px-4 py-1.5 font-medium">Estatus</th>
              <th className="px-4 py-1.5 font-medium text-right">Créditos</th><th className="px-4 py-1.5 font-medium text-right">Traspasos E2</th>
              <th className="px-4 py-1.5 font-medium text-right">Traspasos E3</th>
            </tr></thead>
            <tbody>
              {estado!.historial.map(h => (
                <tr key={h.id} className="border-t border-gray-100">
                  <td className="px-4 py-1.5 font-mono">{h.fecha_operativa}</td>
                  <td className={`px-4 py-1.5 ${h.estatus === 'REVERTIDO' ? 'text-gray-400' : 'text-emerald-700'}`}>{h.estatus}</td>
                  <td className="px-4 py-1.5 text-right">{h.creditos_procesados}</td>
                  <td className="px-4 py-1.5 text-right">{h.traspasos_e2 ?? 0}</td>
                  <td className="px-4 py-1.5 text-right">{h.traspasos_e3}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}

      {/* ── Confirmación de reverso ──────────────────────────────────── */}
      {confirmarReverso && cierre && (
        <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/60 backdrop-blur-sm"
          onClick={() => !revirtiendo && setConfirmarReverso(false)}>
          <div className="bg-white rounded-xl shadow-2xl w-full max-w-md border border-gray-200" onClick={e => e.stopPropagation()}>
            <div className="px-5 py-3.5 bg-[color:var(--theme-secondary)] rounded-t-xl">
              <h4 className="text-sm font-bold text-white">Revertir cierre del {cierre.fecha_operativa}</h4>
            </div>
            <div className="p-5 text-sm text-gray-700 space-y-2">
              <p>Se eliminarán las pólizas, el auxiliar y los devengos del cierre; se restaurarán los saldos, las bolsas de IVA, el estatus de las cuotas, las etapas (incluidas las migraciones a Etapa 2 y 3) y los contadores de pago sostenido, y la fecha operativa regresará a <strong className="font-mono">{cierre.fecha_operativa}</strong>.</p>
              <p className="text-xs text-gray-500">Uso exclusivo de pruebas. No procede si hubo originaciones, pagos, prepagos o reestructuras después del cierre.</p>
            </div>
            <div className="px-5 py-3 border-t border-gray-100 flex justify-end gap-2">
              <button onClick={() => setConfirmarReverso(false)} disabled={revirtiendo}
                className="px-3 py-1.5 text-xs rounded border border-gray-300 text-gray-700 hover:bg-gray-50">Cancelar</button>
              <button onClick={revertir} disabled={revirtiendo}
                className="px-3 py-1.5 text-xs font-medium rounded bg-red-600 text-white hover:bg-red-700 disabled:opacity-50 flex items-center gap-1.5">
                {revirtiendo && <Spinner className="h-3 w-3" />} Revertir
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ─── Semáforo ───────────────────────────────────────────────────────────────

function SemaforoConciliacion({ conciliacion, deFalla }: { conciliacion: ConciliacionVista | null; deFalla: boolean }) {
  const s = semaforo(conciliacion);
  const color = s === 'VERDE' ? 'bg-emerald-500' : s === 'ROJO' ? 'bg-red-500' : 'bg-gray-300';
  const borde = s === 'VERDE' ? 'border-emerald-200' : s === 'ROJO' ? 'border-red-200' : 'border-gray-200';
  return (
    <section className={`border ${borde} rounded-lg bg-white`}>
      <div className="flex flex-wrap items-center gap-4 px-5 py-3">
        <span className={`h-6 w-6 rounded-full ${color} ring-4 ring-offset-0 ${s === 'VERDE' ? 'ring-emerald-100' : s === 'ROJO' ? 'ring-red-100' : 'ring-gray-100'}`} aria-hidden />
        <div>
          <div className="text-sm font-semibold text-gray-900">
            Saldo Auxiliar {s === 'ROJO' ? '≠' : '='} Saldo Contabilidad
          </div>
          <div className={`text-xs ${s === 'ROJO' ? 'text-red-700' : 'text-gray-500'}`}>
            {s === 'SIN_DATOS' ? 'Sin datos de conciliación'
              : `Diferencia ${moneda(conciliacion!.diferenciaTotal)}${deFalla ? ' — candado que detuvo el cierre' : ''}`}
          </div>
        </div>
      </div>
      {conciliacion && conciliacion.rubros.length > 0 && (
        <table className="w-full text-xs border-t border-gray-100">
          <thead><tr className="text-gray-500 text-left">
            <th className="px-5 py-1.5 font-medium">Rubro</th><th className="px-3 py-1.5 font-medium">Cuentas</th>
            <th className="px-3 py-1.5 font-medium text-right">Auxiliar</th><th className="px-3 py-1.5 font-medium text-right">Contabilidad</th>
            <th className="px-5 py-1.5 font-medium text-right">Diferencia</th>
          </tr></thead>
          <tbody>
            {conciliacion.rubros.map(r => (
              <tr key={r.rubro} className="border-t border-gray-50">
                <td className="px-5 py-1.5 text-gray-800">{r.rubro}</td>
                <td className="px-3 py-1.5 font-mono text-gray-500">{r.cuentas.join(', ')}</td>
                <td className="px-3 py-1.5 text-right font-mono">{moneda(r.auxiliar)}</td>
                <td className="px-3 py-1.5 text-right font-mono">{moneda(r.contabilidad)}</td>
                <td className={`px-5 py-1.5 text-right font-mono font-semibold ${r.diferencia === 0 ? 'text-emerald-700' : 'text-red-700'}`}>
                  {moneda(r.diferencia)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

// ─── Panel operativo ────────────────────────────────────────────────────────

function Metrica({ etiqueta, valor, destacada = false, nota }: { etiqueta: string; valor: string; destacada?: boolean; nota?: string }) {
  return (
    <div className={`rounded border px-3 py-2.5 ${destacada ? 'border-amber-300 bg-amber-50' : 'border-gray-200 bg-white'}`}>
      <div className={`text-[11px] font-semibold uppercase tracking-wide ${destacada ? 'text-amber-800' : 'text-gray-500'}`}>{etiqueta}</div>
      <div className="text-lg font-bold text-gray-900 font-mono">{valor}</div>
      {nota && <div className="text-[11px] text-gray-500">{nota}</div>}
    </div>
  );
}

function TituloSeccion({ children }: { children: ReactNode }) {
  return <div className="text-[11px] font-semibold uppercase tracking-wide text-gray-500 mb-1.5">{children}</div>;
}

const MAX_FILAS = 6;

const ETIQUETA_ESTILO: Record<EtiquetaVista, string> = {
  BULLET: 'border-violet-300 bg-violet-50 text-violet-800',
  REESTRUCTURADO: 'border-orange-300 bg-orange-50 text-orange-800',
};

/** [BULLET] / [REESTRUCTURADO] junto al número de cuenta. */
function Etiquetas({ valores }: { valores?: EtiquetaVista[] | null }) {
  if (!valores?.length) return null;
  return (
    <>
      {valores.map(v => (
        <span key={v} className={`ml-1.5 inline-block rounded border px-1 py-px text-[10px] font-semibold tracking-wide ${ETIQUETA_ESTILO[v] ?? 'border-gray-300 bg-gray-50 text-gray-700'}`}>
          [{v}]
        </span>
      ))}
    </>
  );
}

function PanelOperativo({ cierre, observacion, rehabilitaciones, reinicios }: {
  cierre: Cierre | null; observacion: ObservacionVista[];
  rehabilitaciones: RehabilitacionVista[]; reinicios: ReinicioVista[];
}) {
  const exig = cierre?.exigibles ?? null;
  const alertas = cierre?.alertas_e3 ?? [];
  const alertasE2 = cierre?.alertas_e2 ?? [];
  return (
    <section className="border border-gray-200 rounded-lg bg-white h-full">
      <header className="px-4 py-2.5 border-b border-gray-100 bg-[color:var(--theme-secondary)] rounded-t-lg">
        <h3 className="text-sm font-semibold text-white">Panel Operativo — Auxiliar de Cartera</h3>
        <p className="text-[11px] text-white/80">{cierre ? `Cierre del ${cierre.fecha_operativa}` : 'Aún no hay cierres vigentes'}</p>
      </header>
      <div className="p-4 space-y-4">
        {cierre ? (
          <>
            <div className="grid grid-cols-2 gap-3">
              <Metrica etiqueta="Créditos procesados" valor={String(cierre.creditos_procesados)} />
              <Metrica etiqueta="Interés nominal devengado" valor={moneda(cierre.interes_nominal)} />
              <Metrica etiqueta="Amortización de comisiones" valor={moneda(cierre.amortizacion_comision)} />
              <Metrica etiqueta="IVA devengado del día" valor={moneda(cierre.iva_devengado)} destacada nota="IVA por trasladar (2302-01)" />
            </div>
            {(cierre.interes_cuentas_orden > 0 || cierre.iva_cuentas_orden > 0) && (
              <div className="grid grid-cols-2 gap-3">
                <Metrica etiqueta="Interés Etapa 3 (orden)" valor={moneda(cierre.interes_cuentas_orden)} />
                <Metrica etiqueta="IVA Etapa 3 (orden)" valor={moneda(cierre.iva_cuentas_orden)} nota="Se reconoce sólo al cobrarse" />
              </div>
            )}

            {/* Cuotas que hoy pasaron a exigible */}
            <div>
              <TituloSeccion>Pasaron hoy a exigible</TituloSeccion>
              {exig && exig.cuotas > 0 ? (
                <div className="rounded border border-amber-300 bg-amber-50">
                  <div className="grid grid-cols-3 divide-x divide-amber-200 text-center">
                    <div className="px-2 py-2">
                      <div className="text-lg font-bold font-mono text-amber-900">{exig.cuotas}</div>
                      <div className="text-[11px] text-amber-800">{exig.cuotas === 1 ? 'cuota' : 'cuotas'}</div>
                    </div>
                    <div className="px-2 py-2">
                      <div className="text-lg font-bold font-mono text-amber-900">{exig.contratos}</div>
                      <div className="text-[11px] text-amber-800">{exig.contratos === 1 ? 'contrato' : 'contratos'}</div>
                    </div>
                    <div className="px-2 py-2">
                      <div className="text-lg font-bold font-mono text-amber-900">{moneda(exig.monto)}</div>
                      <div className="text-[11px] text-amber-800">monto exigible</div>
                    </div>
                  </div>
                  <ul className="border-t border-amber-200 divide-y divide-amber-100">
                    {exig.detalle.slice(0, MAX_FILAS).map(d => (
                      <li key={`${d.credito_id}-${d.numero}`} className="flex items-center justify-between px-3 py-1.5 text-xs">
                        <span className="text-amber-900">
                          <span className="font-medium">{d.no_cuenta || d.credito_id.slice(0, 8)}</span> · cuota {d.numero}
                        </span>
                        <span className="text-amber-800 font-mono">{moneda(d.monto)} · {d.dias_atraso} d</span>
                      </li>
                    ))}
                  </ul>
                  {exig.cuotas > MAX_FILAS && (
                    <div className="px-3 py-1 text-[11px] text-amber-700 border-t border-amber-200">
                      y {exig.cuotas - MAX_FILAS} cuotas más
                    </div>
                  )}
                </div>
              ) : (
                <div className="text-xs text-gray-400">Ninguna cuota pasó a exigible en este cierre.</div>
              )}
            </div>

            {/* Traspasos a Etapa 2 (incremento significativo de riesgo) */}
            <div>
              <TituloSeccion>Migraron hoy a Etapa 2 ({alertasE2.length})</TituloSeccion>
              {alertasE2.length ? (
                <ul className="space-y-1">
                  {alertasE2.map(a => (
                    <li key={a.credito_id} className="flex items-center justify-between gap-2 rounded border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs">
                      <span className="font-medium text-amber-900">{a.no_cuenta || a.credito_id.slice(0, 8)}<Etiquetas valores={a.etiquetas} /></span>
                      <span className="text-amber-800 text-right">Etapa 1 → 2 · {a.dias_mora} {a.dias_mora === 1 ? 'día' : 'días'} de mora</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <div className="text-xs text-gray-400">Sin migraciones a Etapa 2 en este cierre.</div>
              )}
              {alertasE2.length > 0 && (
                <p className="mt-1 text-[11px] text-gray-500">El devengo y la amortización siguen en resultados; los saldos se reportan en cuentas de Etapa 2.</p>
              )}
            </div>

            {/* Traspasos a Etapa 3 */}
            <div>
              <TituloSeccion>Cayeron hoy en cartera vencida — Etapa 3 ({alertas.length})</TituloSeccion>
              {alertas.length ? (
                <ul className="space-y-1">
                  {alertas.map(a => (
                    <li key={a.credito_id} className="flex items-center justify-between gap-2 rounded border border-red-200 bg-red-50 px-3 py-1.5 text-xs">
                      <span className="font-medium text-red-800">{a.no_cuenta || a.credito_id.slice(0, 8)}<Etiquetas valores={a.etiquetas} /></span>
                      <span className="text-red-700 text-right">Etapa {a.etapa_anterior} → 3 · {textoCriterioE3(a)}</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <div className="text-xs text-gray-400">Sin traspasos a Etapa 3 en este cierre.</div>
              )}
            </div>
          </>
        ) : (
          <div className="py-4 text-center text-xs text-gray-400">Ejecute el cierre para ver el resumen operativo.</div>
        )}

        {/* Observación de pago sostenido: estado actual, no sólo del último cierre */}
        <div>
          <TituloSeccion>En observación de pago sostenido ({observacion.length})</TituloSeccion>
          {observacion.length ? (
            <ul className="space-y-1.5">
              {observacion.slice(0, MAX_FILAS * 2).map(o => {
                const p = progresoPagoSostenido(o.contador, o.requeridos);
                return (
                  <li key={o.credito_id} className="rounded border border-blue-200 bg-blue-50 px-3 py-1.5 text-xs">
                    <div className="flex items-center justify-between">
                      <span className="font-medium text-blue-900">
                        {o.no_cuenta || o.credito_id.slice(0, 8)}
                        {o.etapa ? <span className="ml-1.5 text-[11px] font-normal text-blue-700">Etapa {o.etapa}</span> : null}
                        <Etiquetas valores={o.etiquetas} />
                      </span>
                      <span className="font-mono font-semibold text-blue-900">{p.texto}</span>
                    </div>
                    <div className="mt-1 h-1.5 rounded bg-blue-100 overflow-hidden" role="progressbar"
                      aria-valuenow={o.contador} aria-valuemin={0} aria-valuemax={o.requeridos ?? undefined} aria-label="Pagos sostenidos">
                      <div className="h-full bg-blue-600" style={{ width: `${p.porcentaje}%` }} />
                    </div>
                    {p.faltan != null && p.faltan > 0 && (
                      <div className="mt-0.5 text-[11px] text-blue-700">
                        {p.faltan === 1 ? 'Falta 1 pago a tiempo' : `Faltan ${p.faltan} pagos a tiempo`} para regresar a Etapa 1
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          ) : (
            <div className="text-xs text-gray-400">Ningún crédito en observación.</div>
          )}
          {reinicios.length > 0 && (
            <div className="mt-1.5 rounded border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs text-amber-800">
              <strong>{reinicios.length} {reinicios.length === 1 ? 'crédito perdió' : 'créditos perdieron'} su avance</strong> en este
              cierre por atraso:{' '}
              {reinicios.slice(0, MAX_FILAS).map(r => `${r.no_cuenta || r.credito_id.slice(0, 8)}${r.numero_cuota ? ` (cuota ${r.numero_cuota})` : ''}`).join(', ')}
              {reinicios.length > MAX_FILAS ? ` y ${reinicios.length - MAX_FILAS} más` : ''}. Salen de observación con el contador en 0.
            </div>
          )}
        </div>

        {/* Rehabilitaciones (en línea, al completar el pago sostenido) */}
        <div>
          <TituloSeccion>Regresaron a Etapa 1 recientemente</TituloSeccion>
          {rehabilitaciones.length ? (
            <ul className="space-y-1">
              {rehabilitaciones.slice(0, MAX_FILAS).map(r => (
                <li key={`${r.credito_id}-${r.fecha}`} className="flex items-center justify-between rounded border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-xs">
                  <span className="font-medium text-emerald-900">{r.no_cuenta || r.credito_id.slice(0, 8)}</span>
                  <span className="text-emerald-800">
                    Etapa {numeroEtapa(r.etapa_anterior) ?? (r.evento === 'REGRESO_ETAPA1' ? 2 : 3)} → 1 · <span className="font-mono">{r.fecha}</span>
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <div className="text-xs text-gray-400">Sin regresos a Etapa 1.</div>
          )}
        </div>
      </div>
    </section>
  );
}

// ─── Panel contable ─────────────────────────────────────────────────────────

function PanelContable({ polizas, fecha }: { polizas: PolizaVista[]; fecha: string | null }) {
  const todas = polizas.flatMap(p => p.partidas);
  const total = sumasIguales(todas);
  return (
    <section className="border border-gray-200 rounded-lg bg-white h-full">
      <header className="px-4 py-2.5 border-b border-gray-100 bg-[color:var(--theme-secondary)] rounded-t-lg flex items-center justify-between">
        <div>
          <h3 className="text-sm font-semibold text-white">Panel Contable — Pólizas del cierre</h3>
          <p className="text-[11px] text-white/80">{fecha ? `${polizas.length} pólizas · Fecha + Producto + Moneda + Etapa + Evento` : 'Sin pólizas'}</p>
        </div>
        <span className="flex items-center gap-1.5 text-[11px] text-white/90">
          <span className="inline-block h-3 w-3 rounded-sm bg-amber-200 border border-amber-300" /> Cuentas de IVA
        </span>
      </header>
      {polizas.length === 0 ? (
        <div className="p-8 text-center text-xs text-gray-400">El cierre no generó pólizas.</div>
      ) : (
        <div className="max-h-[560px] overflow-y-auto">
          <table className="w-full text-xs">
            <thead className="sticky top-0 bg-gray-50 z-10">
              <tr className="text-gray-600 text-left">
                <th className="px-3 py-2 font-medium">Folio</th>
                <th className="px-3 py-2 font-medium">Evento</th>
                <th className="px-3 py-2 font-medium">Cuenta</th>
                <th className="px-3 py-2 font-medium text-right">Cargo</th>
                <th className="px-3 py-2 font-medium text-right">Abono</th>
                <th className="px-3 py-2 font-medium text-center">Sumas iguales</th>
              </tr>
            </thead>
            <tbody>
              {polizas.map(p => {
                const partidas = ordenarPartidas(p.partidas);
                const s = sumasIguales(partidas);
                return partidas.map((d, i) => {
                  const { componente, cuenta } = partesDescripcion(d.descripcion);
                  const iva = CUENTAS_IVA.has(d.gl_account);
                  const primera = i === 0;
                  return (
                    <tr key={`${p.id}-${i}`} className={`${primera ? 'border-t-2 border-gray-200' : 'border-t border-gray-50'} ${iva ? 'bg-amber-50' : ''}`}>
                      {primera && (
                        <>
                          <td rowSpan={partidas.length} className="px-3 py-1.5 align-top font-mono text-gray-700 bg-white">
                            {p.folio ?? p.id.slice(0, 8)}
                            <div className="text-[11px] text-gray-400">{p.fecha} · E{p.etapa ?? '?'}</div>
                          </td>
                          <td rowSpan={partidas.length} className="px-3 py-1.5 align-top bg-white">
                            <div className="font-mono text-[11px] text-gray-500">{p.event_code}</div>
                            <div className="text-gray-800">{EVENTO_NOMBRE[p.event_code] ?? ''}</div>
                          </td>
                        </>
                      )}
                      <td className={`px-3 py-1.5 ${d.cargo > 0 ? '' : 'pl-7'}`}>
                        <span className="font-mono text-gray-500 mr-1.5">{d.gl_account}</span>
                        <span className={iva ? 'font-semibold text-amber-900' : 'text-gray-800'}>{cuenta}</span>
                        {d.gl_account === CUENTA_IVA_POR_TRASLADAR && (
                          <span className="ml-1.5 text-[11px] px-1 py-0.5 rounded border border-amber-300 text-amber-800">IVA por trasladar</span>
                        )}
                        <div className="text-[11px] text-gray-400">{componente}</div>
                      </td>
                      <td className="px-3 py-1.5 text-right font-mono">{d.cargo > 0 ? moneda(d.cargo) : ''}</td>
                      <td className="px-3 py-1.5 text-right font-mono">{d.abono > 0 ? moneda(d.abono) : ''}</td>
                      {primera && (
                        <td rowSpan={partidas.length} className="px-3 py-1.5 align-top text-center bg-white">
                          <span className={`inline-flex px-2 py-0.5 rounded-full text-[11px] font-medium border ${s.cuadra ? 'border-emerald-300 bg-emerald-50 text-emerald-700' : 'border-red-300 bg-red-50 text-red-700'}`}>
                            {s.cuadra ? 'Cuadra' : 'Descuadre'}
                          </span>
                          <div className="text-[11px] text-gray-500 font-mono mt-1">{moneda(s.cargos)}</div>
                        </td>
                      )}
                    </tr>
                  );
                });
              })}
            </tbody>
            <tfoot className="sticky bottom-0 bg-gray-50">
              <tr className="border-t-2 border-gray-300 font-semibold">
                <td colSpan={3} className="px-3 py-2 text-right text-gray-700">Total del cierre</td>
                <td className="px-3 py-2 text-right font-mono">{moneda(total.cargos)}</td>
                <td className="px-3 py-2 text-right font-mono">{moneda(total.abonos)}</td>
                <td className={`px-3 py-2 text-center ${total.cuadra ? 'text-emerald-700' : 'text-red-700'}`}>
                  {total.cuadra ? 'Sumas iguales' : 'Descuadre'}
                </td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}
    </section>
  );
}
