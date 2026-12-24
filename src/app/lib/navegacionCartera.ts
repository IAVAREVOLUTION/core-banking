/**
 * Navegación entre módulos hacia el detalle de un crédito en Cartera Banca de Desarrollo.
 * Quien quiera abrir un crédito (p. ej. Cierre Diario → Operaciones de crédito) emite el evento;
 * App cambia de módulo y CarteraList abre el detalle en cuanto carga sus créditos.
 */
export const EVENTO_VER_CREDITO_CARTERA = 'cacao:ver-credito-cartera';

export interface VerCreditoCarteraDetalle { creditoId: string }

/** creditoId = J_CUENTAS_CORP_CLIENTES.id (el mismo id que usa el devengo). */
export function abrirCreditoEnCartera(creditoId: string) {
  window.dispatchEvent(new CustomEvent<VerCreditoCarteraDetalle>(EVENTO_VER_CREDITO_CARTERA, { detail: { creditoId } }));
}
