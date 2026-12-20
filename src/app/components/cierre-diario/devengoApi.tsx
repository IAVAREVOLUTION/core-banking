/**
 * Cliente de la Edge Function devengo-normativo y piezas comunes de las
 * pantallas del módulo (Simulador EOD, Originación, Operaciones).
 */
import { projectId, publicAnonKey } from '/utils/supabase/info';

const API = `https://${projectId}.supabase.co/functions/v1/devengo-normativo`;
const HDR = { 'Content-Type': 'application/json', Authorization: `Bearer ${publicAnonKey}` };

/** GET si no hay body; POST con JSON si lo hay. Lanza con el mensaje del servidor y `payload`. */
export async function llamar<T>(ruta: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API}${ruta}`, body === undefined
      ? { headers: HDR }
      : { method: 'POST', headers: HDR, body: JSON.stringify(body) });
  } catch {
    // Sin respuesta (el navegador lo reporta como CORS): casi siempre la función no está desplegada.
    throw new Error('No hay respuesta de la Edge Function devengo-normativo. Verifique que esté desplegada en Supabase y que las migraciones 20261217000000-0500 estén aplicadas.');
  }
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(j.error || `HTTP ${res.status}`), { payload: j });
  return j as T;
}

export const Spinner = ({ className = 'h-3.5 w-3.5' }: { className?: string }) => (
  <svg className={`animate-spin ${className}`} viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2">
    <circle cx="6" cy="6" r="5" strokeOpacity="0.25" /><path d="M6 1a5 5 0 0 1 5 5" strokeLinecap="round" />
  </svg>
);
