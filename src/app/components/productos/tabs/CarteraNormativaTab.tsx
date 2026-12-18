/**
 * CarteraNormativaTab — Taller de Productos (Crédito).
 *
 * Parámetros del ciclo de deterioro y rehabilitación de cartera (CNBV B-6 /
 * NIIF 9). Se guardan en J_PRODUCTOS.data.carteraNormativa y los consume
 * CarteraEstadoService (supabase/functions/_shared/carteraEstado.ts).
 */
import {
  CRITERIOS_TRASPASO, PARAMETROS_CARTERA_DEFAULT, validarParametrosCartera,
  type CriterioTraspasoEtapa3, type ParametrosCarteraProducto,
} from '../../../../../supabase/functions/_shared/carteraEstado';

/** Lo capturado: un campo vacío toma el default al usarse. */
export type CarteraNormativaCaptura = Partial<Record<keyof ParametrosCarteraProducto, number | string>>;

interface Props {
  value: CarteraNormativaCaptura;
  onChange: (v: CarteraNormativaCaptura) => void;
  readOnly?: boolean;
}

const inputBase = 'w-full px-2.5 py-1.5 text-xs border border-gray-300 rounded bg-white text-gray-800 focus:outline-none focus:ring-2 focus:ring-[color:var(--theme-primary)]/40 focus:border-[color:var(--theme-primary)] transition-colors';
const inputError = 'w-full px-2.5 py-1.5 text-xs border border-red-400 rounded bg-white text-gray-800 focus:outline-none focus:ring-2 focus:ring-red-300';
const viewText = 'w-full px-2.5 py-1.5 text-xs text-gray-700 bg-gray-50 border border-gray-200 rounded';

const CRITERIO_LABEL: Record<CriterioTraspasoEtapa3, string> = {
  DIAS_MORA: 'Días de mora',
  CUOTAS_VENCIDAS: 'Cuotas vencidas consecutivas',
  AMBOS: 'Ambos (lo que ocurra primero)',
};

type CampoEntero = Exclude<keyof ParametrosCarteraProducto, 'criterio_traspaso_etapa3'>;

const SECCIONES: { titulo: string; descripcion: string; campos: { k: CampoEntero; label: string; ayuda: string; sufijo: string }[] }[] = [
  {
    titulo: 'Exigibilidad',
    descripcion: 'Cuándo una cuota no pagada se vuelve exigible en el Cierre de Día.',
    campos: [
      { k: 'dias_gracia_exigible', label: 'Días de gracia para exigible', sufijo: 'días',
        ayuda: 'Días posteriores al vencimiento antes de marcar la cuota como EXIGIBLE. El crédito sigue en Etapa 1.' },
    ],
  },
  {
    titulo: 'Traspaso a Etapa 3 (cartera vencida)',
    descripcion: 'Al cumplirse, el 100 % del saldo pasa a Etapa 3: el devengo va a cuentas de orden y la comisión diferida se congela.',
    campos: [
      { k: 'umbral_dias_etapa3', label: 'Umbral de días de mora', sufijo: 'días',
        ayuda: 'Días de mora de la cuota más atrasada. Aplica con criterio Días de mora o Ambos.' },
      { k: 'umbral_cuotas_etapa3', label: 'Umbral de cuotas vencidas', sufijo: 'cuotas',
        ayuda: 'Cuotas exigibles consecutivas (p. ej. 3 mensuales, 6 quincenales). Aplica con criterio Cuotas vencidas o Ambos.' },
    ],
  },
  {
    titulo: 'Rehabilitación por pago sostenido',
    descripcion: 'Un crédito en Etapa 3 al corriente entra en observación y regresa a Etapa 1 al completar los pagos sostenidos.',
    campos: [
      { k: 'num_pagos_sostenidos_requeridos', label: 'Pagos sostenidos requeridos', sufijo: 'pagos',
        ayuda: 'Pagos consecutivos al 100 % (capital + interés + IVA). Adelantar varias cuotas en una exhibición cuenta como uno.' },
      { k: 'tolerancia_dias_pago_sostenido', label: 'Tolerancia de días', sufijo: 'días',
        ayuda: 'Días máximos después de la fecha pactada para que el pago aún cuente. Un pago parcial o tardío reinicia el conteo.' },
    ],
  },
];

const Lbl = ({ children }: { children: string }) => (
  <label className="block text-[11px] font-medium text-gray-600 mb-1 uppercase tracking-wide">{children}</label>
);

export function CarteraNormativaTab({ value, onChange, readOnly = false }: Props) {
  const errores = validarParametrosCartera(value);
  const vacio = (v: unknown) => v === undefined || v === null || v === '';
  const efectivo = <K extends keyof ParametrosCarteraProducto>(k: K): ParametrosCarteraProducto[K] =>
    (vacio(value[k]) ? PARAMETROS_CARTERA_DEFAULT[k] : value[k]) as ParametrosCarteraProducto[K];
  const set = (k: keyof ParametrosCarteraProducto, v: string) =>
    onChange({ ...value, [k]: v === '' ? '' : k === 'criterio_traspaso_etapa3' ? v : Number(v) });

  const criterio = efectivo('criterio_traspaso_etapa3');
  const usaDias = criterio !== 'CUOTAS_VENCIDAS';
  const usaCuotas = criterio !== 'DIAS_MORA';
  const regla = [
    usaDias ? `${efectivo('umbral_dias_etapa3')} días de mora` : null,
    usaCuotas ? `${efectivo('umbral_cuotas_etapa3')} cuotas vencidas consecutivas` : null,
  ].filter(Boolean).join(' o ');

  return (
    <div className="space-y-4">
      <div className="bg-[#E8E8E8] px-3 py-1.5 text-xs font-medium text-gray-700">
        CARTERA NORMATIVA — Deterioro y rehabilitación (CNBV B-6 / NIIF 9)
      </div>

      {SECCIONES.map(sec => (
        <section key={sec.titulo} className="border border-gray-200 rounded p-4 bg-white">
          <h4 className="text-xs font-semibold text-gray-800">{sec.titulo}</h4>
          <p className="text-[11px] text-gray-500 mb-3">{sec.descripcion}</p>

          <div className="grid grid-cols-3 gap-x-5 gap-y-4">
            {sec.titulo.startsWith('Traspaso') && (
              <div>
                <Lbl>Criterio de traspaso</Lbl>
                {readOnly ? (
                  <div className={viewText}>{CRITERIO_LABEL[criterio]}</div>
                ) : (
                  <select value={String(value.criterio_traspaso_etapa3 ?? PARAMETROS_CARTERA_DEFAULT.criterio_traspaso_etapa3)}
                    onChange={e => set('criterio_traspaso_etapa3', e.target.value)} className={inputBase}
                    aria-label="Criterio de traspaso a Etapa 3">
                    {CRITERIOS_TRASPASO.map(c => <option key={c} value={c}>{CRITERIO_LABEL[c]}</option>)}
                  </select>
                )}
                <p className="text-[11px] text-gray-500 mt-1">Regla normativa que detona la cartera vencida.</p>
              </div>
            )}
            {sec.campos.map(f => {
              const inactivo = (f.k === 'umbral_dias_etapa3' && !usaDias) || (f.k === 'umbral_cuotas_etapa3' && !usaCuotas);
              const err = errores[f.k];
              return (
                <div key={f.k} className={inactivo ? 'opacity-50' : ''}>
                  <Lbl>{f.label}</Lbl>
                  {readOnly ? (
                    <div className={viewText}>{efectivo(f.k)} {f.sufijo}</div>
                  ) : (
                    <div className="flex items-center gap-1.5">
                      <input type="number" min={0} step={1} inputMode="numeric" aria-label={f.label}
                        value={vacio(value[f.k]) ? '' : String(value[f.k])}
                        placeholder={String(PARAMETROS_CARTERA_DEFAULT[f.k])}
                        onChange={e => set(f.k, e.target.value)}
                        className={err ? inputError : inputBase} />
                      <span className="text-[11px] text-gray-500 w-12">{f.sufijo}</span>
                    </div>
                  )}
                  {err ? <p className="text-[11px] text-red-600 mt-1">{err}</p>
                       : <p className="text-[11px] text-gray-500 mt-1">{f.ayuda}</p>}
                </div>
              );
            })}
          </div>
        </section>
      ))}

      <div className="border border-gray-200 rounded px-4 py-3 bg-gray-50 text-xs text-gray-700 space-y-1">
        <div className="font-semibold text-gray-800">Así se comportará el producto</div>
        <div>Una cuota se vuelve exigible {efectivo('dias_gracia_exigible') > 0 ? `${efectivo('dias_gracia_exigible')} días después de su vencimiento` : 'el día siguiente a su vencimiento'}.</div>
        <div>El crédito pasa completo a Etapa 3 al llegar a {regla}.</div>
        <div>
          Se rehabilita a Etapa 1 tras {efectivo('num_pagos_sostenidos_requeridos')} pagos consecutivos al 100 %
          {efectivo('tolerancia_dias_pago_sostenido') > 0 ? `, con hasta ${efectivo('tolerancia_dias_pago_sostenido')} días de tolerancia` : ' en la fecha pactada'}.
        </div>
      </div>
    </div>
  );
}
