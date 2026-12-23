/**
 * CierreDiarioModule.tsx — Simulador de Cierre Diario (EOD).
 *
 * Backend: Edge Function devengo-normativo, rutas /eod/*.
 *   GET  /eod/estado            fecha operativa, UDI, último cierre, pólizas, conciliación
 *   POST /eod/fecha-operativa   inicializa la fecha operativa
 *   POST /eod/ejecutar          cierre atómico (devengo → exigibles → Etapa 3 → pólizas → candado → fecha + 1)
 *   POST /eod/revertir          deshace el último cierre (pruebas)
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ESCENARIOS } from '../../../../supabase/functions/_shared/demoGobierno';
import { toast } from '@/app/lib/notificaciones';
import { llamar, Spinner } from './devengoApi';
import { borrarHistorial, generarEstadoCuenta, type CreditoEC } from '@/app/lib/estadoCuentaCredito';
import { OriginacionDevengo, OperacionesCredito } from './CarteraDevengo';
import {
  CUENTA_IVA_POR_TRASLADAR, CUENTAS_IVA, fechaLarga, moneda, ordenarPartidas, partesDescripcion,
  numeroEtapa, progresoPagoSostenido, semaforo, sumasIguales, textoCriterioE3,
  desgloseExigible, type ConciliacionVista, type EtiquetaVista, type ExigiblesVista, type ObservacionVista, type PolizaVista,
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

/** Sincronización de Cartera Banca de Desarrollo que devuelve cada cierre. */
interface CarteraCierre {
  sincronizados: number;
  errores: { credito_id: string; error: string }[];
  estados_cuenta: CreditoEC[];
  corte_estado_cuenta: string | null;
}

interface Estado {
  fecha_operativa: string | null;
  udi: { valor: number; fuente: string } | null;
  ultimo_cierre: Cierre | null;
  polizas: PolizaVista[];
  /** Pólizas de operaciones en línea posteriores al último cierre. */
  polizas_en_linea?: PolizaVista[];
  conciliacion: ConciliacionVista | null;
  historial: { id: string; fecha_operativa: string; estatus: string; creditos_procesados: number; traspasos_e3: number; traspasos_e2?: number }[];
  observacion: ObservacionVista[];
  rehabilitaciones: RehabilitacionVista[];
  reinicios: ReinicioVista[];
  creditos_activos: number;
  renglones_sin_poliza: number;
  /** Créditos por cerrar con IVA sobre interés real: sólo entonces el cierre exige UDI. */
  creditos_interes_real?: number;
  reservas?: ReservasVista;
}

/** Estimaciones preventivas (GET /eod/estado → reservas). PI y SP son valores de ejemplo. */
interface ReservasVista {
  total: number;
  por_etapa: { etapa: number; creditos: number; ei: number; reserva: number }[];
  creditos: {
    credito_id: string; no_cuenta: string | null; estatus: string; etapa: number;
    saldo_capital: number; interes_devengado: number; reserva_constituida: number;
    pi: number | null; severidad: number | null; ei: number | null;
  }[];
  ultimo_cierre: { constituido: number; liberado: number } | null;
  recientes: { fecha: string; credito_id: string; etapa: number; monto: number; referencia: string | null; de_cierre: boolean; no_cuenta: string | null }[];
}

const EVENTO_NOMBRE: Record<string, string> = {
  EVT_CR_DEV_EOD: 'Devengo diario (balance)',
  EVT_CR_EXIGIBLE: 'Cuotas a cartera vigente exigible',
  EVT_CR_TRASP_E2: 'Traspaso a Etapa 2',
  EVT_CR_REGRESO_E2_E1: 'Normalización Etapa 2 → 1',
  EVT_CR_TRASP_E3: 'Traspaso a Etapa 3',
  EVT_CR_REHAB_E1: 'Rehabilitación a Etapa 1',
  EVT_CR_ORIG: 'Originación',
  EVT_CR_PAGO_ORD: 'Pago ordinario',
  EVT_CR_PREPAGO: 'Liquidación anticipada',
  EVT_CR_PAGO_E3: 'Cobro en Etapa 3',
  EVT_CR_PREPAGO_E3: 'Liquidación en Etapa 3',
  EVT_CR_DEV_E3_ORD: 'Devengo Etapa 3 (cuentas de orden)',
  EVT_CR_RESERVA: 'Estimaciones preventivas',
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
  // Cierres en lote (pruebas UAT): ejecuta uno por uno hasta `hasta`, inclusive.
  const [hasta, setHasta] = useState('');
  const [lote, setLote] = useState<{ actual: string; hechos: number; total: number } | null>(null);
  const detenerLote = useRef(false);
  // Precarga de escenarios de prueba / demo (borra los datos del módulo de devengo).
  const [precarga, setPrecarga] = useState<{ escenario: string; enviando: boolean; avance?: string } | null>(null);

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

  /**
   * Lo que el cierre dejó en Cartera Banca de Desarrollo. Fin de mes: estado de cuenta de cada
   * crédito (el PDF se arma en el navegador). Devuelve el texto para el aviso.
   */
  const carteraTrasCierre = async (c: CarteraCierre | undefined): Promise<string> => {
    if (!c) return '';
    let ecs = 0;
    const fallas = [...c.errores.map(e => e.error)];
    if (c.corte_estado_cuenta) {
      for (const cr of c.estados_cuenta) {
        try {
          const res = await generarEstadoCuenta(cr, c.corte_estado_cuenta);
          if (res.error) fallas.push(`${cr.noCuenta || cr.noSol}: ${res.error}`); else ecs += 1;
        } catch (e: any) { fallas.push(`${cr.noCuenta || cr.noSol}: ${e.message}`); }
      }
    }
    return ` · Cartera al día: ${c.sincronizados} créditos${ecs ? ` · ${ecs} estados de cuenta al ${c.corte_estado_cuenta}` : ''}`
      + (fallas.length ? ` · ${fallas.length} con error: ${fallas[0]}` : '');
  };

  const ejecutar = async () => {
    if (!fecha) return;
    setEjecutando(true);
    setFalla(null);
    try {
      const r = await llamar<{ fecha_operativa: string; fecha_siguiente: string; resumen: { creditosProcesados: number }; cartera_banca_desarrollo?: CarteraCierre }>(
        '/eod/ejecutar', { fecha, permitir_udi_mock: permitirMock });
      const cartera = await carteraTrasCierre(r.cartera_banca_desarrollo);
      toast[r.cartera_banca_desarrollo?.errores.length ? 'warning' : 'success'](`Cierre del ${r.fecha_operativa} ejecutado`, {
        description: `${r.resumen.creditosProcesados} créditos · nueva fecha operativa ${r.fecha_siguiente}${cartera}`,
      });
      await cargar();
    } catch (e: any) {
      setFalla({ mensaje: e.message, conciliacion: e.payload?.conciliacion });
      toast.error('El cierre no se aplicó (se revirtió completo)', { description: e.message });
    } finally {
      setEjecutando(false);
    }
  };

  const ejecutarHasta = async () => {
    if (!fecha || !hasta || hasta < fecha) return;
    const total = Math.round((Date.parse(hasta) - Date.parse(fecha)) / 86_400_000) + 1;
    setEjecutando(true);
    setFalla(null);
    detenerLote.current = false;
    let actual = fecha, hechos = 0;
    try {
      while (actual <= hasta && !detenerLote.current) {
        setLote({ actual, hechos, total });
        const r = await llamar<{ fecha_siguiente: string; cartera_banca_desarrollo?: CarteraCierre }>('/eod/ejecutar', { fecha: actual, permitir_udi_mock: permitirMock });
        const cartera = await carteraTrasCierre(r.cartera_banca_desarrollo);
        if (r.cartera_banca_desarrollo?.errores.length) toast.warning(`Cierre del ${actual}: Cartera con errores`, { description: cartera });
        hechos += 1;
        actual = r.fecha_siguiente;
      }
      toast.success(`${hechos} cierres ejecutados`, { description: `Nueva fecha operativa ${actual}` });
    } catch (e: any) {
      setFalla({ mensaje: `Cierre del ${actual}: ${e.message}`, conciliacion: e.payload?.conciliacion });
      toast.error(`Se detuvo en el cierre del ${actual} (${hechos} aplicados)`, { description: e.message });
    } finally {
      setLote(null);
      setEjecutando(false);
      await cargar();
    }
  };

  const precargar = async () => {
    if (!precarga) return;
    setPrecarga({ ...precarga, enviando: true });
    try {
      type Respuesta = {
        ok: boolean; completo: boolean; titulo: string; fecha_operativa: string;
        creditos: { clave: string; etapa: number; dias_mora_maximo: number; coincide: boolean }[];
        cartera?: { creditos: { clave: string; cortes_estado_cuenta: string[]; credito: CreditoEC }[] };
      };
      const avance = (texto: string) => setPrecarga(p => (p ? { ...p, avance: texto } : p));
      // La precarga avanza por tandas (límite de tiempo de la Edge Function): se repite sin reiniciar hasta completar.
      avance('Devengo, cierres y pólizas — tanda 1');
      let r = await llamar<Respuesta>('/seed/demo-gobierno', { escenario: precarga.escenario, reiniciar: true });
      for (let tanda = 0; !r.completo && tanda < 20; tanda++) {
        avance(`Devengo, cierres y pólizas — tanda ${tanda + 2}`);
        r = await llamar<Respuesta>('/seed/demo-gobierno', { escenario: precarga.escenario });
      }
      if (!r.completo) throw new Error('La precarga no terminó en 20 tandas; vuelva a intentarlo.');

      // Estados de cuenta mensuales de Cartera (el PDF se arma en el navegador): se rehace el historial.
      const ecs = (r.cartera?.creditos ?? []).flatMap(c => c.cortes_estado_cuenta.slice(-12).map(corte => ({ c, corte })));
      let generados = 0;
      const fallas: string[] = [];
      for (const c of r.cartera?.creditos ?? []) {
        try { await borrarHistorial(c.credito.id); } catch (e: any) { fallas.push(`${c.clave}: ${e.message}`); }
      }
      for (const [i, { c, corte }] of ecs.entries()) {
        avance(`Estados de cuenta ${i + 1}/${ecs.length} — ${c.clave} al ${corte}`);
        try {
          const res = await generarEstadoCuenta(c.credito, corte);
          if (res.error) fallas.push(`${c.clave} ${corte}: ${res.error}`); else generados += 1;
        } catch (e: any) { fallas.push(`${c.clave} ${corte}: ${e.message}`); }
      }

      toast[r.ok && !fallas.length ? 'success' : 'warning'](`Escenario precargado: ${r.titulo}`, {
        description: `Fecha operativa ${r.fecha_operativa} · ${r.creditos.map(c => `${c.clave} E${c.etapa}/${c.dias_mora_maximo}d`).join(' · ')}`
          + ` · ${generados} estados de cuenta${fallas.length ? ` · ${fallas.length} con error: ${fallas[0]}` : ''}`,
      });
      setPrecarga(null);
      await cargar();
    } catch (e: any) {
      toast.error('No se pudo precargar el escenario', { description: e.message });
      setPrecarga({ ...precarga, enviando: false });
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
  // IVA sobre interés nominal (cartera comercial y gubernamental): el cierre no necesita UDI.
  const udiRequerida = (estado?.creditos_interes_real ?? 1) > 0;
  const udiFaltante = udiRequerida && !!fecha && !estado?.udi;
  const udiEsMock = udiRequerida && estado?.udi?.fuente === 'MOCK';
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
            ) : udiRequerida ? (
              <div className="text-sm text-red-600 mt-1">{fecha ? 'Sin valor para la fecha operativa' : '—'}</div>
            ) : (
              <div className="text-sm text-gray-600 mt-1">No requerida</div>
            )}
            {!udiRequerida && (
              <div className="text-[11px] text-gray-500">IVA sobre interés nominal: el cierre no usa UDI.</div>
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
            <button onClick={() => setPrecarga({ escenario: 'demo', enviando: false })} disabled={ejecutando || revirtiendo}
              className="px-3 py-2 text-xs font-medium rounded border border-gray-300 text-gray-700 bg-white hover:bg-gray-50 disabled:opacity-40">
              Precargar escenario
            </button>
            <button onClick={() => setConfirmarReverso(true)} disabled={!cierre || ejecutando || revirtiendo}
              className="px-3 py-2 text-xs font-medium rounded border border-gray-300 text-gray-700 bg-white hover:bg-gray-50 disabled:opacity-40">
              Revertir Último Cierre
            </button>
            <button onClick={ejecutar} disabled={!puedeEjecutar}
              className="px-5 py-2.5 text-sm font-semibold rounded bg-[color:var(--theme-primary)] text-white hover:bg-[color:var(--theme-primary-hover)] disabled:opacity-40 flex items-center gap-2">
              {ejecutando && !lote && <Spinner />}
              {ejecutando && !lote ? 'Ejecutando cierre…' : 'Ejecutar Cierre Diario (EOD)'}
            </button>
          </div>
          <div className="px-5 py-3 flex items-center gap-2 border-t border-gray-100 w-full text-xs text-gray-600">
            <span>Pruebas: ejecutar cierres consecutivos hasta</span>
            <input type="date" value={hasta} min={fecha ?? undefined} onChange={e => setHasta(e.target.value)} aria-label="Ejecutar cierres hasta"
              className="px-2 py-1 border border-gray-300 rounded font-mono" />
            {lote ? (
              <>
                <Spinner className="h-3 w-3" />
                <span>Cierre del <strong className="font-mono">{lote.actual}</strong> · {lote.hechos} de {lote.total}</span>
                <button onClick={() => { detenerLote.current = true; }} className="px-2 py-1 rounded border border-gray-300 hover:bg-gray-50">Detener</button>
              </>
            ) : (
              <button onClick={ejecutarHasta} disabled={!puedeEjecutar || !hasta || !fecha || hasta < fecha}
                className="px-3 py-1 rounded border border-[color:var(--theme-primary)] text-[color:var(--theme-primary)] hover:bg-gray-50 disabled:opacity-40">
                Ejecutar cierres hasta
              </button>
            )}
            <span className="text-gray-400">Se detiene en el primer error; cada cierre es una transacción y se puede revertir.</span>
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
        <div className="xl:col-span-3"><PanelContable polizas={estado?.polizas ?? []} enLinea={estado?.polizas_en_linea ?? []}
          fecha={cierre?.fecha_operativa ?? null} /></div>
      </div>

      {estado?.reservas && <PanelReservas reservas={estado.reservas} />}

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

      {/* ── Precarga de escenario ────────────────────────────────────── */}
      {precarga && (
        <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/60 backdrop-blur-sm"
          onClick={() => !precarga.enviando && setPrecarga(null)}>
          <div className="bg-white rounded-xl shadow-2xl w-full max-w-lg border border-gray-200" onClick={e => e.stopPropagation()}>
            <div className="px-5 py-3.5 bg-[color:var(--theme-secondary)] rounded-t-xl">
              <h4 className="text-sm font-bold text-white">Precargar escenario de pruebas o demo</h4>
            </div>
            <div className="p-5 text-sm text-gray-700 space-y-3">
              {ESCENARIOS.map(e => (
                <label key={e.id} className={`flex gap-2 rounded border px-3 py-2 cursor-pointer ${precarga.escenario === e.id ? 'border-[color:var(--theme-primary)] bg-blue-50' : 'border-gray-200'}`}>
                  <input type="radio" name="escenario" checked={precarga.escenario === e.id} disabled={precarga.enviando}
                    onChange={() => setPrecarga({ ...precarga, escenario: e.id })} />
                  <span>
                    <span className="font-medium">{e.titulo}</span>
                    <span className="block text-[11px] text-gray-500">Fecha operativa {e.fecha} · {e.creditos.map(c => c.clave).join(', ')}</span>
                  </span>
                </label>
              ))}
              <p className="text-xs text-red-700">
                Borra todos los datos del módulo de devengo (créditos, cierres, auxiliar y sus pólizas) y rehace, sólo para el
                cliente y los créditos de prueba, su cuenta EJE, avisos, pagos, movimientos y estados de cuenta en Cartera.
                No toca otros clientes ni créditos. Uso exclusivo de ambientes de prueba y demo. Tarda 2 a 5 minutos.
              </p>
              {precarga.avance && (
                <p className="text-xs text-gray-600 flex items-center gap-1.5"><Spinner className="h-3 w-3" /> {precarga.avance}</p>
              )}
            </div>
            <div className="px-5 py-3 border-t border-gray-100 flex justify-end gap-2">
              <button onClick={() => setPrecarga(null)} disabled={precarga.enviando}
                className="px-3 py-1.5 text-xs rounded border border-gray-300 text-gray-700 hover:bg-gray-50">Cancelar</button>
              <button onClick={precargar} disabled={precarga.enviando}
                className="px-3 py-1.5 text-xs font-medium rounded bg-red-600 text-white hover:bg-red-700 disabled:opacity-50 flex items-center gap-1.5">
                {precarga.enviando && <Spinner className="h-3 w-3" />} {precarga.enviando ? 'Precargando…' : 'Borrar y precargar'}
              </button>
            </div>
          </div>
        </div>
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
  const desglose = desgloseExigible(exig);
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
                  {desglose && (
                    <div className="border-t border-amber-200 px-3 py-2 text-xs text-amber-900">
                      <div className="grid grid-cols-3 gap-2 text-center font-mono">
                        <div><div className="text-[11px] font-sans text-amber-800">Capital</div>{moneda(desglose.desglose.capital)}</div>
                        <div><div className="text-[11px] font-sans text-amber-800">Interés</div>{moneda(desglose.desglose.interes)}</div>
                        <div><div className="text-[11px] font-sans text-amber-800">IVA del interés</div>{moneda(desglose.desglose.iva)}</div>
                      </div>
                      {desglose.reclasificado.total > 0 && (
                        <p className="mt-1.5 text-[11px] text-amber-800">
                          La póliza <span className="font-mono">EVT_CR_EXIGIBLE</span> reclasifica capital + interés
                          (<span className="font-mono">{moneda(desglose.reclasificado.total)}</span>) a 1301-04. El IVA ya está por cobrar en 1301-03 desde el devengo diario.
                        </p>
                      )}
                    </div>
                  )}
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

// ─── Estimaciones preventivas ───────────────────────────────────────────────

const ETAPA_COLOR: Record<number, string> = {
  1: 'border-emerald-200 bg-emerald-50 text-emerald-900',
  2: 'border-amber-300 bg-amber-50 text-amber-900',
  3: 'border-red-200 bg-red-50 text-red-900',
};

function PanelReservas({ reservas }: { reservas: ReservasVista }) {
  const activos = reservas.creditos.filter(c => c.estatus === 'ACTIVO');
  return (
    <section className="border border-gray-200 rounded-lg bg-white">
      <header className="px-4 py-2.5 border-b border-gray-100 bg-[color:var(--theme-secondary)] rounded-t-lg flex items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-white">Estimaciones preventivas para riesgos crediticios</h3>
          <p className="text-[11px] text-white/80">Reserva = PI de la etapa × SP × EI · en Etapa 3 el interés devengado al 100 % · cuenta 1399-01</p>
        </div>
        <span className="text-[11px] px-2 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-300 whitespace-nowrap">PI y SP: valores de ejemplo</span>
      </header>
      <div className="p-4 space-y-4">
        <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
          <Metrica etiqueta="Reserva constituida" valor={moneda(reservas.total)} destacada />
          {reservas.por_etapa.map(e => (
            <Metrica key={e.etapa} etiqueta={`Etapa ${e.etapa}`} valor={moneda(e.reserva)}
              nota={`${e.creditos} ${e.creditos === 1 ? 'crédito' : 'créditos'} · EI ${moneda(e.ei)}`} />
          ))}
          <Metrica etiqueta="Último cierre" valor={moneda(r2v((reservas.ultimo_cierre?.constituido ?? 0) - (reservas.ultimo_cierre?.liberado ?? 0)))}
            nota={reservas.ultimo_cierre
              ? `Constituido ${moneda(reservas.ultimo_cierre.constituido)} · liberado ${moneda(reservas.ultimo_cierre.liberado)}`
              : 'Sin cierres vigentes'} />
        </div>

        <div className="grid grid-cols-1 xl:grid-cols-5 gap-4">
          <div className="xl:col-span-3">
            <TituloSeccion>Por crédito</TituloSeccion>
            {activos.length ? (
              <table className="w-full text-xs">
                <thead><tr className="text-gray-500 text-left border-b border-gray-100">
                  <th className="py-1.5 font-medium">Crédito</th><th className="py-1.5 font-medium">Etapa</th>
                  <th className="py-1.5 font-medium text-right">EI</th><th className="py-1.5 font-medium text-right">PI</th>
                  <th className="py-1.5 font-medium text-right">SP</th><th className="py-1.5 font-medium text-right">Reserva</th>
                </tr></thead>
                <tbody>
                  {activos.slice(0, MAX_FILAS * 2).map(c => (
                    <tr key={c.credito_id} className="border-t border-gray-50">
                      <td className="py-1.5 font-medium text-gray-800">{c.no_cuenta || c.credito_id.slice(0, 8)}</td>
                      <td className="py-1.5">
                        <span className={`inline-block rounded border px-1.5 py-px text-[11px] font-semibold ${ETAPA_COLOR[c.etapa] ?? ''}`}>Etapa {c.etapa}</span>
                      </td>
                      <td className="py-1.5 text-right font-mono">{c.ei == null ? '—' : moneda(c.ei)}</td>
                      <td className="py-1.5 text-right font-mono">{c.pi == null ? '—' : `${c.pi} %`}</td>
                      <td className="py-1.5 text-right font-mono">{c.severidad == null ? '—' : `${c.severidad} %`}</td>
                      <td className="py-1.5 text-right font-mono font-semibold">{moneda(c.reserva_constituida)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : <div className="text-xs text-gray-400">Sin créditos activos.</div>}
          </div>
          <div className="xl:col-span-2">
            <TituloSeccion>Ajustes recientes (EVT_CR_RESERVA)</TituloSeccion>
            {reservas.recientes.length ? (
              <ul className="space-y-1">
                {reservas.recientes.slice(0, MAX_FILAS * 2).map((a, i) => (
                  <li key={`${a.credito_id}-${a.fecha}-${i}`} className={`flex items-center justify-between gap-2 rounded border px-3 py-1.5 text-xs ${
                    a.monto >= 0 ? 'border-amber-300 bg-amber-50' : 'border-emerald-200 bg-emerald-50'}`}>
                    <span className="text-gray-800">
                      <span className="font-mono">{a.fecha}</span> · <span className="font-medium">{a.no_cuenta || a.credito_id.slice(0, 8)}</span>
                      <span className="ml-1.5 text-[11px] text-gray-500">{a.de_cierre ? 'cierre' : 'en línea'}</span>
                    </span>
                    <span className={`font-mono font-semibold ${a.monto >= 0 ? 'text-amber-900' : 'text-emerald-800'}`}>
                      {a.monto >= 0 ? 'Constituye' : 'Libera'} {moneda(Math.abs(a.monto))}
                    </span>
                  </li>
                ))}
              </ul>
            ) : <div className="text-xs text-gray-400">Aún no hay ajustes: el próximo cierre constituye la reserva inicial.</div>}
          </div>
        </div>
      </div>
    </section>
  );
}

const r2v = (x: number) => Math.round((x + Number.EPSILON) * 100) / 100;

// ─── Panel contable ─────────────────────────────────────────────────────────

/** Renglones de una póliza: folio y evento a la izquierda, partidas y sumas iguales. */
function filasPoliza(p: PolizaVista) {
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
}

function TotalPolizas({ etiqueta, polizas }: { etiqueta: string; polizas: PolizaVista[] }) {
  const t = sumasIguales(polizas.flatMap(p => p.partidas));
  return (
    <tr className="border-t-2 border-gray-300 font-semibold">
      <td colSpan={3} className="px-3 py-2 text-right text-gray-700">{etiqueta}</td>
      <td className="px-3 py-2 text-right font-mono">{moneda(t.cargos)}</td>
      <td className="px-3 py-2 text-right font-mono">{moneda(t.abonos)}</td>
      <td className={`px-3 py-2 text-center ${t.cuadra ? 'text-emerald-700' : 'text-red-700'}`}>
        {t.cuadra ? 'Sumas iguales' : 'Descuadre'}
      </td>
    </tr>
  );
}

/**
 * Pólizas del último cierre y, aparte, las de operaciones en línea registradas
 * después de él (pagos, rehabilitación, prepago, reestructura, originación).
 */
function PanelContable({ polizas, enLinea, fecha }: { polizas: PolizaVista[]; enLinea: PolizaVista[]; fecha: string | null }) {
  const vacio = polizas.length === 0 && enLinea.length === 0;
  return (
    <section className="border border-gray-200 rounded-lg bg-white h-full">
      <header className="px-4 py-2.5 border-b border-gray-100 bg-[color:var(--theme-secondary)] rounded-t-lg flex items-center justify-between">
        <div>
          <h3 className="text-sm font-semibold text-white">Panel Contable — Pólizas del cierre y en línea</h3>
          <p className="text-[11px] text-white/80">
            {fecha ? `${polizas.length} del cierre · ${enLinea.length} en línea · Fecha + Producto + Moneda + Etapa + Evento` : 'Sin pólizas'}
          </p>
        </div>
        <span className="flex items-center gap-1.5 text-[11px] text-white/90">
          <span className="inline-block h-3 w-3 rounded-sm bg-amber-200 border border-amber-300" /> Cuentas de IVA
        </span>
      </header>
      {vacio ? (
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
              {polizas.length > 0 && <TituloGrupo>Pólizas del cierre{fecha ? ` del ${fecha}` : ''}</TituloGrupo>}
              {polizas.flatMap(filasPoliza)}
              {polizas.length > 0 && <TotalPolizas etiqueta="Total del cierre" polizas={polizas} />}
              {enLinea.length > 0 && (
                <TituloGrupo>Operaciones en línea después del cierre (pagos, rehabilitación, prepago, reestructura)</TituloGrupo>
              )}
              {enLinea.flatMap(filasPoliza)}
              {enLinea.length > 0 && <TotalPolizas etiqueta="Total en línea" polizas={enLinea} />}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function TituloGrupo({ children }: { children: ReactNode }) {
  return (
    <tr className="border-t-2 border-gray-300 bg-gray-100">
      <td colSpan={6} className="px-3 py-1.5 text-[11px] font-semibold uppercase text-gray-700">{children}</td>
    </tr>
  );
}
