/**
 * CarteraNormativaTab — Taller de Productos (Crédito).
 *
 * Parámetros del ciclo de deterioro y rehabilitación de cartera (CNBV B-6 /
 * NIIF 9). Se guardan en J_PRODUCTOS.data.carteraNormativa y los consume
 * CarteraEstadoService (supabase/functions/_shared/carteraEstado.ts).
 */
import {
  CRITERIOS_TRASPASO, ESQUEMAS_AMORTIZACION, esPagoUnico, PARAMETROS_CARTERA_DEFAULT, umbralesEtapa3PorEsquema,
  validarParametrosCartera,
  type CampoEnteroCartera, type CriterioTraspasoEtapa3, type EsquemaAmortizacion, type ParametrosCarteraProducto,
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

const ESQUEMA_LABEL: Record<EsquemaAmortizacion, string> = {
  PERIODICO_CAP_INT: 'Capital e intereses periódicos',
  PAGO_UNICO_CAP_INT_PERIODICO: 'Capital al vencimiento, intereses periódicos',
  BULLET_PAGO_UNICO: 'Bullet: capital e intereses en un solo pago',
};

type Seccion = 'EXIGIBILIDAD' | 'ETAPA2' | 'ETAPA3' | 'REHABILITACION';

const SECCIONES: { id: Seccion; titulo: string; descripcion: string; campos: { k: CampoEnteroCartera; label: string; ayuda: string; sufijo: string }[] }[] = [
  {
    id: 'EXIGIBILIDAD',
    titulo: 'Exigibilidad',
    descripcion: 'Cuándo una cuota no pagada se vuelve exigible en el Cierre de Día.',
    campos: [
      { k: 'dias_gracia_exigible', label: 'Días de gracia para exigible', sufijo: 'días',
        ayuda: 'Días posteriores al vencimiento antes de marcar la cuota como EXIGIBLE. El crédito sigue en Etapa 1.' },
    ],
  },
  {
    id: 'ETAPA2',
    titulo: 'Traspaso a Etapa 2 (incremento significativo de riesgo)',
    descripcion: 'El devengo y la amortización de comisiones siguen en resultados; los saldos se reclasifican a cuentas de Etapa 2 (R04 y reservas).',
    campos: [
      { k: 'umbral_dias_etapa2', label: 'Umbral de días de mora', sufijo: 'días',
        ayuda: 'Días de mora con los que un crédito de Etapa 1 pasa a Etapa 2. Regresa a Etapa 1 al ponerse al corriente (si no es reestructurado).' },
    ],
  },
  {
    id: 'ETAPA3',
    titulo: 'Traspaso a Etapa 3 (cartera vencida)',
    descripcion: 'Al cumplirse, el 100 % del saldo pasa a Etapa 3: el devengo va a cuentas de orden y la comisión diferida se congela.',
    campos: [
      { k: 'umbral_dias_etapa3', label: 'Umbral de días de mora', sufijo: 'días',
        ayuda: 'Días de mora de la cuota más atrasada. Aplica con criterio Días de mora o Ambos.' },
      { k: 'umbral_cuotas_etapa3', label: 'Umbral de cuotas vencidas', sufijo: 'cuotas',
        ayuda: 'Cuotas exigibles consecutivas (p. ej. 3 mensuales, 6 quincenales). Aplica con criterio Cuotas vencidas o Ambos.' },
      { k: 'umbral_dias_etapa3_principal', label: 'Mora en principal', sufijo: 'días',
        ayuda: 'Pago único: días de atraso de una amortización de capital que detonan la Etapa 3.' },
      { k: 'umbral_dias_etapa3_intereses', label: 'Mora en intereses', sufijo: 'días',
        ayuda: 'Pago único: días de atraso de un pago de intereses que detonan la Etapa 3.' },
    ],
  },
  {
    id: 'REHABILITACION',
    titulo: 'Rehabilitación por pago sostenido',
    descripcion: 'Un crédito en Etapa 3 al corriente, o reestructurado en Etapa 2 o 3, entra en observación y regresa a Etapa 1 al completar los pagos sostenidos.',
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
  const esquema = (vacio(value.esquema_amortizacion) ? PARAMETROS_CARTERA_DEFAULT.esquema_amortizacion : value.esquema_amortizacion) as EsquemaAmortizacion;
  const porEsquema = umbralesEtapa3PorEsquema(esquema);
  // Default de cada campo: los umbrales de principal / intereses dependen del esquema.
  const porDefecto = <K extends keyof ParametrosCarteraProducto>(k: K): ParametrosCarteraProducto[K] =>
    (k === 'umbral_dias_etapa3_principal' ? porEsquema.principal
      : k === 'umbral_dias_etapa3_intereses' ? porEsquema.intereses
        : PARAMETROS_CARTERA_DEFAULT[k]) as ParametrosCarteraProducto[K];
  const efectivo = <K extends keyof ParametrosCarteraProducto>(k: K): ParametrosCarteraProducto[K] =>
    (vacio(value[k]) ? porDefecto(k) : value[k]) as ParametrosCarteraProducto[K];
  const set = (k: keyof ParametrosCarteraProducto, v: string) =>
    onChange({ ...value, [k]: v === '' ? '' : k === 'criterio_traspaso_etapa3' || k === 'esquema_amortizacion' ? v : Number(v) });
  // Al cambiar el esquema, los umbrales de principal / intereses vuelven a su default.
  const setEsquema = (v: string) =>
    onChange({ ...value, esquema_amortizacion: v, umbral_dias_etapa3_principal: '', umbral_dias_etapa3_intereses: '' });

  const pagoUnico = esPagoUnico(esquema);
  const criterio = efectivo('criterio_traspaso_etapa3');
  const usaDias = !pagoUnico && criterio !== 'CUOTAS_VENCIDAS';
  const usaCuotas = !pagoUnico && criterio !== 'DIAS_MORA';
  const regla = pagoUnico
    ? `${efectivo('umbral_dias_etapa3_principal')} días de mora en principal o ${efectivo('umbral_dias_etapa3_intereses')} días en intereses`
    : [
      usaDias ? `${efectivo('umbral_dias_etapa3')} días de mora` : null,
      usaCuotas ? `${efectivo('umbral_cuotas_etapa3')} cuotas vencidas consecutivas` : null,
    ].filter(Boolean).join(' o ');

  return (
    <div className="space-y-4">
      <div className="bg-[#E8E8E8] px-3 py-1.5 text-xs font-medium text-gray-700">
        CARTERA NORMATIVA — Deterioro y rehabilitación (CNBV B-6 / NIIF 9)
      </div>

      <section className="border border-gray-200 rounded p-4 bg-white">
        <h4 className="text-xs font-semibold text-gray-800">Esquema de amortización</h4>
        <p className="text-[11px] text-gray-500 mb-3">Define cómo se evalúa la Etapa 3: los productos de pago único miden por separado la mora de principal y la de intereses.</p>
        <div className="grid grid-cols-3 gap-x-5">
          <div className="col-span-2">
            <Lbl>Estructura de pagos</Lbl>
            {readOnly ? (
              <div className={viewText}>{ESQUEMA_LABEL[esquema]}</div>
            ) : (
              <select value={esquema} onChange={e => setEsquema(e.target.value)} className={errores.esquema_amortizacion ? inputError : inputBase}
                aria-label="Esquema de amortización">
                {ESQUEMAS_AMORTIZACION.map(x => <option key={x} value={x}>{ESQUEMA_LABEL[x]}</option>)}
              </select>
            )}
            {errores.esquema_amortizacion && <p className="text-[11px] text-red-600 mt-1">{errores.esquema_amortizacion}</p>}
          </div>
        </div>
      </section>

      {SECCIONES.map(sec => (
        <section key={sec.titulo} className="border border-gray-200 rounded p-4 bg-white">
          <h4 className="text-xs font-semibold text-gray-800">{sec.titulo}</h4>
          <p className="text-[11px] text-gray-500 mb-3">{sec.descripcion}</p>

          <div className="grid grid-cols-3 gap-x-5 gap-y-4">
            {sec.id === 'ETAPA3' && !pagoUnico && (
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
            {sec.campos.filter(f => {
              // Periódico: días / cuotas. Pago único: principal / intereses.
              const esPagoUnicoCampo = f.k === 'umbral_dias_etapa3_principal' || f.k === 'umbral_dias_etapa3_intereses';
              const esPeriodicoCampo = f.k === 'umbral_dias_etapa3' || f.k === 'umbral_cuotas_etapa3';
              return pagoUnico ? !esPeriodicoCampo : !esPagoUnicoCampo;
            }).map(f => {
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
                        placeholder={String(porDefecto(f.k))}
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
        <div>
          {ESQUEMA_LABEL[esquema]}. Pasa a Etapa 2 con {efectivo('umbral_dias_etapa2')} días de mora y regresa a Etapa 1 al ponerse al corriente.
        </div>
        <div>Una cuota se vuelve exigible {efectivo('dias_gracia_exigible') > 0 ? `${efectivo('dias_gracia_exigible')} días después de su vencimiento` : 'el día siguiente a su vencimiento'}.</div>
        <div>El crédito pasa completo a Etapa 3 al llegar a {regla}.</div>
        <div>
          Desde Etapa 3 (o reestructurado en Etapa 2 o 3) regresa a Etapa 1 tras {efectivo('num_pagos_sostenidos_requeridos')} pagos consecutivos al 100 %
          {efectivo('tolerancia_dias_pago_sostenido') > 0 ? `, con hasta ${efectivo('tolerancia_dias_pago_sostenido')} días de tolerancia` : ' en la fecha pactada'}.
        </div>
      </div>
    </div>
  );
}
