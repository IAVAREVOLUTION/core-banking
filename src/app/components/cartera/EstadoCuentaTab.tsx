/**
 * EstadoCuentaTab — subpestaña "Estado de Cuenta" de la Cartera
 * (Banca de Desarrollo y Crédito Individual).
 *
 * Genera el PDF con la plantilla tipo 'estado-cuenta' del producto y los datos
 * del crédito a la fecha elegida; cada PDF queda en el historial (Storage).
 */
import { useCallback, useEffect, useState } from 'react';
import { Download, Eye, FileText, Loader2, RefreshCw } from 'lucide-react';
import { toast } from '@/app/lib/notificaciones';
import { DatePicker } from '@/app/components/ui/DatePicker';
import {
  generarEstadoCuenta, listarHistorial, urlHistorial,
  type CreditoEC, type EstadoCuentaHistorial,
} from '@/app/lib/estadoCuentaCredito';

interface Props { credito: CreditoEC }

const hoyISO = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const dmy = (iso: string) => (iso ? iso.slice(0, 10).split('-').reverse().join('/') : '—');
const dmyHora = (iso: string) => (iso ? `${dmy(iso)} ${iso.slice(11, 16)}` : '—');

export function EstadoCuentaTab({ credito }: Props) {
  const [fechaCorte, setFechaCorte] = useState(hoyISO());
  const [generando, setGenerando] = useState(false);
  const [historial, setHistorial] = useState<EstadoCuentaHistorial[]>([]);
  const [locales, setLocales] = useState<EstadoCuentaHistorial[]>([]);
  const [cargando, setCargando] = useState(false);
  const [errorHistorial, setErrorHistorial] = useState<string | null>(null);

  const cargar = useCallback(async () => {
    setCargando(true); setErrorHistorial(null);
    try { setHistorial(await listarHistorial(credito.id)); }
    catch (e: any) { setErrorHistorial(e?.message || 'No se pudo leer el historial.'); }
    finally { setCargando(false); }
  }, [credito.id]);

  useEffect(() => { void cargar(); }, [cargar]);

  const generar = async () => {
    if (!fechaCorte) { toast.error('Seleccione la fecha del estado de cuenta'); return; }
    if (fechaCorte > hoyISO()) { toast.error('La fecha del estado de cuenta no puede ser futura'); return; }
    setGenerando(true);
    try {
      const r = await generarEstadoCuenta(credito, fechaCorte);
      if (r.error) {
        setLocales(prev => [r.item, ...prev]);
        toast.warning('Estado de cuenta generado sin guardar', { description: r.error });
      } else {
        toast.success('Estado de cuenta generado', { description: `Corte ${dmy(fechaCorte)} · ${r.plantilla}` });
        await cargar();
      }
    } catch (e: any) {
      toast.error('No se pudo generar el estado de cuenta', { description: e?.message || 'Error desconocido' });
    } finally {
      setGenerando(false);
    }
  };

  const abrir = async (item: EstadoCuentaHistorial, descargar = false) => {
    try {
      const url = await urlHistorial(item);
      if (descargar) {
        const a = document.createElement('a');
        a.href = url; a.download = item.nombre; a.target = '_blank'; a.rel = 'noopener';
        a.click();
      } else {
        window.open(url, '_blank', 'noopener');
      }
    } catch (e: any) {
      toast.error('No se pudo abrir el PDF', { description: e?.message });
    }
  };

  const filas = [...locales, ...historial];
  const seccion = 'px-3 py-2 bg-gray-100 border-b border-gray-300 text-xs font-medium text-gray-800';
  const btnBase = 'inline-flex items-center justify-center gap-1.5 text-xs rounded transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-1 focus-visible:ring-[color:var(--theme-primary)] disabled:cursor-not-allowed disabled:opacity-60';
  const btnOutline = 'border border-[color:var(--theme-primary)] text-[color:var(--theme-primary)] bg-white hover:bg-[color:var(--theme-tint-soft)]';

  return (
    <div className="space-y-4">
      {/* ── Generar ── */}
      <div className="border border-gray-300 bg-white">
        <div className={seccion}>GENERAR ESTADO DE CUENTA</div>
        <div className="p-3 flex flex-wrap items-end gap-4">
          <div className="w-48">
            <label className="block text-xs text-gray-600 mb-1">Fecha del estado de cuenta <span className="text-red-600">*</span></label>
            <DatePicker formato="iso" value={fechaCorte} onChange={(v: string) => setFechaCorte(v)} disabled={generando} className="text-xs" />
          </div>
          <button
            type="button"
            onClick={generar}
            disabled={generando || !fechaCorte}
            aria-busy={generando}
            className={`${btnBase} h-8 px-4 btn-primary-theme font-medium shadow-sm disabled:bg-gray-400 disabled:hover:bg-gray-400`}
          >
            {generando ? <Loader2 aria-hidden="true" size={14} className="animate-spin" /> : <FileText aria-hidden="true" size={14} />}
            {generando ? 'Generando PDF…' : 'Generar estado de cuenta'}
          </button>
          <p className="text-[11px] text-gray-500 flex-1 min-w-[240px]">
            Toma los avisos de vencimiento emitidos y los pagos aplicados hasta la fecha elegida.
            Usa la plantilla "Estado de Cuenta" del producto; si no tiene una, la plantilla base del sistema.
          </p>
        </div>
      </div>

      {/* ── Historial ── */}
      <div className="border border-gray-300 bg-white">
        <div className={`${seccion} flex items-center justify-between`}>
          <span>HISTORIAL DE ESTADOS DE CUENTA</span>
          <button type="button" onClick={() => void cargar()} disabled={cargando} className={`${btnBase} ${btnOutline} h-7 px-2.5 font-normal`}>
            <RefreshCw aria-hidden="true" size={12} className={cargando ? 'animate-spin' : ''} />
            Actualizar
          </button>
        </div>

        {errorHistorial && (
          <div className="mx-3 mt-3 px-3 py-2 bg-red-50 border border-red-200 rounded text-xs text-red-700">{errorHistorial}</div>
        )}

        <div className="p-3 overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="bg-[color:var(--theme-secondary)] text-white">
                <th className="px-2 py-2 text-left font-medium">Fecha del estado de cuenta</th>
                <th className="px-2 py-2 text-left font-medium">Generado el</th>
                <th className="px-2 py-2 text-left font-medium">Archivo</th>
                <th className="px-2 py-2 text-right font-medium">Tamaño</th>
                <th className="px-2 py-2 text-center font-medium">Acciones</th>
              </tr>
            </thead>
            <tbody>
              {cargando && filas.length === 0 ? (
                <tr><td colSpan={5} className="px-3 py-8 text-center text-gray-400">Cargando…</td></tr>
              ) : filas.length === 0 ? (
                <tr><td colSpan={5} className="px-3 py-8 text-center text-gray-400">Aún no se ha generado ningún estado de cuenta</td></tr>
              ) : filas.map((f, i) => (
                <tr key={f.storagePath + (f.url || '')} className={`border-b border-gray-100 ${i % 2 ? 'bg-gray-50' : 'bg-white'}`}>
                  <td className="px-2 py-2 text-gray-800 font-medium whitespace-nowrap">{dmy(f.fechaCorte)}</td>
                  <td className="px-2 py-2 text-gray-600 whitespace-nowrap">{dmyHora(f.generadoEl)}</td>
                  <td className="px-2 py-2 text-gray-600 font-mono">
                    {f.nombre}
                    {!f.enStorage && (
                      <span className="ml-2 px-1.5 py-0.5 rounded text-[10px] bg-amber-50 text-amber-700 border border-amber-200 font-sans">Sin guardar</span>
                    )}
                  </td>
                  <td className="px-2 py-2 text-right text-gray-600 whitespace-nowrap">{f.tamanoKB ? `${f.tamanoKB} KB` : '—'}</td>
                  <td className="px-2 py-1.5 whitespace-nowrap">
                    <div className="flex items-center justify-center gap-1.5">
                      <button type="button" onClick={() => abrir(f)} title={`Ver ${f.nombre}`} aria-label={`Ver ${f.nombre}`}
                        className={`${btnBase} ${btnOutline} h-7 px-2.5`}>
                        <Eye aria-hidden="true" size={13} /> Ver
                      </button>
                      <button type="button" onClick={() => abrir(f, true)} title={`Descargar ${f.nombre}`} aria-label={`Descargar ${f.nombre}`}
                        className={`${btnBase} ${btnOutline} h-7 px-2.5`}>
                        <Download aria-hidden="true" size={13} /> Descargar
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
