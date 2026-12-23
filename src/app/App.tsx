import { useState, useMemo, useEffect, Suspense } from 'react';
import { Product, FormMode } from './types/product';
import { creditProducts, mockProducts, organizations, currentUser } from './data/mockData';
import { Toaster } from './lib/notificaciones';
import { toast } from '@/app/lib/notificaciones';
import { Cliente, mockClientes } from './data/mockClientesData';
import type { Prospecto } from './components/prospectos/ProspectosList';
import { useProspectosDB } from './hooks/useProspectosDB';
import { useClientesDB } from './hooks/useClientesDB';
import { SolicitudCredito } from '@/types/solicitudCredito';
import { solicitudesCredito } from '@/data/solicitudesData';
// SolicitudCreditoForm is managed internally by SolicitudCreditoList
import { Credito } from '@/types/credito';
import { creditos as creditosData } from '@/data/creditosData';
import type { Inversion } from '@/types/inversion';
import * as inversionesStore from './components/inversiones/inversionesStore';
import { SplashScreen } from './components/SplashScreen';
import { LoginScreen, type PerfilUsuario } from './components/LoginScreen';
import { CATALOGO_MODULOS, useModulosOcultos } from './lib/modulosVisibles';
import { useSolicitudesActivacionDB } from './hooks/useSolicitudesActivacionDB';
import efinanciaLogo from '@/assets/7b6cb23c00b7817818c638af3eae0a416e1e9f57.png';
import { ThemeProvider } from './contexts/ThemeContext';
import { useProductosCredito } from './hooks/useProductosCredito';
import { useProductosSeguros } from './hooks/useProductosSeguros';
import { useProductosCaptacionDB } from './hooks/useProductosCaptacionDB';
import { projectId, publicAnonKey } from '/utils/supabase/info';
import { setUsuarioSesion } from './lib/sesion';
import { SOLICITUDES_LISTA } from './components/solicitudes/solicitudCreditoStore';
import { perezoso, CargandoModulo, LimiteCargaModulo } from './lib/cargaModulos';
import { formatearFecha } from '@/app/lib/fechas';
import { EVENTO_VER_CREDITO_CARTERA, type VerCreditoCarteraDetalle } from '@/app/lib/navegacionCartera';

// ── Módulos bajo demanda: cada uno se descarga al entrar a él (ver lib/cargaModulos) ──
const PLDHome = perezoso(() => import('./components/pld/PLDHome'), 'PLDHome');
const PLDKYCInfo = perezoso(() => import('./components/pld/PLDKYCInfo'), 'PLDKYCInfo');
const PLDPerfilTransaccional = perezoso(() => import('./components/pld/PLDPerfilTransaccional'), 'PLDPerfilTransaccional');
const PLDCalificacionRiesgo = perezoso(() => import('./components/pld/PLDCalificacionRiesgo'), 'PLDCalificacionRiesgo');
const PLDAlertasPLD = perezoso(() => import('./components/pld/PLDAlertasPLD'), 'PLDAlertasPLD');
const PLDAlertasInternas = perezoso(() => import('./components/pld/PLDAlertasInternas'), 'PLDAlertasInternas');
const PLDParametros = perezoso(() => import('./components/pld/PLDParametros'), 'PLDParametros');
const PLDCatalogos = perezoso(() => import('./components/pld/PLDCatalogos'), 'PLDCatalogos');
const PLDReportesCNBV = perezoso(() => import('./components/pld/PLDReportesCNBV'), 'PLDReportesCNBV');
const ProductosList = perezoso(() => import('./components/productos/ProductosList'), 'ProductosList');
const ProductoCaptacionForm = perezoso(() => import('./components/productos/ProductoCaptacionForm'), 'ProductoCaptacionForm');
const ProductoForm = perezoso(() => import('./components/productos/ProductoForm'), 'ProductoForm');
const ProductosLineaCreditoModule = perezoso(() => import('./components/productos-linea-credito/ProductosLineaCreditoModule'), 'ProductosLineaCreditoModule');
const Garantias = perezoso(() => import('./components/garantias/Garantias'), 'Garantias');
const CarteraArrendamientoList = perezoso(() => import('./components/cartera/CarteraArrendamientoList'), 'CarteraArrendamientoList');
const ClientesList = perezoso(() => import('./components/clientes/ClientesList'), 'ClientesList');
const ClientesDashboard = perezoso(() => import('./components/clientes/ClientesDashboard'), 'ClientesDashboard');
const AltaClienteDefault = perezoso(() => import('./components/clientes/AltaClienteDefault'), 'AltaClienteDefault');
const ClienteDireccionForm = perezoso(() => import('./components/clientes/ClienteDireccionForm'), 'ClienteDireccionForm');
const ProspectosList = perezoso(() => import('./components/prospectos/ProspectosList'), 'ProspectosList');
const ProspectosDashboard = perezoso(() => import('./components/prospectos/ProspectosDashboard'), 'ProspectosDashboard');
const ProspectoForm = perezoso(() => import('./components/prospectos/ProspectoForm'), 'ProspectoForm');
const OportunidadesModule = perezoso(() => import('./components/oportunidades/OportunidadesModule'), 'OportunidadesModule');
const SolicitudesDashboard = perezoso(() => import('./components/solicitudes/SolicitudesDashboard'), 'SolicitudesDashboard');
const SolicitudCreditoList = perezoso(() => import('./components/solicitudes/SolicitudCreditoList'), 'SolicitudCreditoList');
const CreditosModule = perezoso(() => import('./components/creditos/CreditosModule'), 'CreditosModule');
const InversionesModule = perezoso(() => import('./components/inversiones/InversionesModule'), 'InversionesModule');
const CuentasAhorroModule = perezoso(() => import('./components/cuentas-ahorro/CuentasAhorroModule'), 'CuentasAhorroModule');
const Dashboard = perezoso(() => import('./components/Dashboard'), 'Dashboard');
const OriginacionModule = perezoso(() => import('./components/originacion/OriginacionModule'), 'OriginacionModule');
const SolicitudActivacionDashboard = perezoso(() => import('./components/solicitudes-activacion/SolicitudActivacionDashboard'), 'SolicitudActivacionDashboard');
const SolicitudActivacionList = perezoso(() => import('./components/solicitudes-activacion/SolicitudActivacionList'), 'SolicitudActivacionList');
const AvisosVencimientoModule = perezoso(() => import('./components/avisos-vencimiento/AvisosVencimientoModule'), 'AvisosVencimientoModule');
const ConfiguracionModule = perezoso(() => import('./components/configuracion/ConfiguracionModule'), 'ConfiguracionModule');
const EjecReportesModule = perezoso(() => import('./components/reportes-regulatorios/EjecReportesModule'), 'EjecReportesModule');
const PagosReferenciadosModule = perezoso(() => import('./components/pagos-referenciados/PagosReferenciadosModule'), 'PagosReferenciadosModule');
const CasosCobranzaModule = perezoso(() => import('./components/casos-cobranza/CasosCobranzaModule'), 'CasosCobranzaModule');
const CarteraList = perezoso(() => import('./components/cartera/CarteraList'), 'CarteraList');
const Banca2oPisoModule = perezoso(() => import('./components/banca-2o-piso/Banca2oPisoModule'), 'Banca2oPisoModule');
const AportacionesModule = perezoso(() => import('./components/cartera/AportacionesModule'), 'AportacionesModule');
const CobranzaModule = perezoso(() => import('./components/cartera/CobranzaModule'), 'CobranzaModule');
const CotizacionesModule = perezoso(() => import('./components/cotizaciones/CotizacionesModule'), 'CotizacionesModule');
const PolizasContablesModule = perezoso(() => import('./components/polizas-contables/PolizasContablesModule'), 'PolizasContablesModule');
const CierreDiarioModule = perezoso(() => import('./components/cierre-diario/CierreDiarioModule'), 'CierreDiarioModule');
const GestionRiesgosModule = perezoso(() => import('./components/gestion-riesgos/GestionRiesgosModule'), 'GestionRiesgosModule');
const UNEHome = perezoso(() => import('./components/une/UNEHome'), 'UNEHome');

// Pestaña → módulos que muestra; se precargan al pasar el mouse por la pestaña.
const PRECARGA_MODULOS: Partial<Record<string, Array<{ precargar: () => void }>>> = {
  'dashboard': [Dashboard],
  'productos': [ProductosList, ProductoCaptacionForm, ProductoForm, ProductosLineaCreditoModule],
  'garantias': [Garantias],
  'clientes': [ClientesList, ClientesDashboard, AltaClienteDefault, ClienteDireccionForm],
  'prospectos': [ProspectosList, ProspectosDashboard, ProspectoForm],
  'oportunidades': [OportunidadesModule],
  'cotizaciones': [CotizacionesModule],
  'solicitudes-creditos': [SolicitudesDashboard, SolicitudCreditoList],
  'solicitudes-activacion': [SolicitudActivacionDashboard, SolicitudActivacionList],
  'originacion': [OriginacionModule],
  'creditos': [CreditosModule],
  'inversiones': [InversionesModule],
  'cuentas-ahorro': [CuentasAhorroModule],
  'avisos-vencimiento': [AvisosVencimientoModule],
  'pld': [PLDHome, PLDKYCInfo, PLDPerfilTransaccional, PLDCalificacionRiesgo, PLDAlertasPLD, PLDAlertasInternas, PLDParametros, PLDCatalogos, PLDReportesCNBV],
  'configuracion': [ConfiguracionModule],
  'pagos-referenciados': [PagosReferenciadosModule],
  'casos-cobranza': [CasosCobranzaModule],
  'cobranza': [CobranzaModule],
  'banca-2o-piso': [Banca2oPisoModule],
  'cartera-arrendamiento': [CarteraArrendamientoList],
  'cartera-credito': [CarteraList],
  'cartera-credito-individual': [CarteraList],
  'cartera-inversion': [AportacionesModule],
  'cartera-ahorro': [AportacionesModule],
  'ejec-reportes': [EjecReportesModule],
  'polizas-contables': [PolizasContablesModule],
  'cierre-diario': [CierreDiarioModule],
  'gestion-riesgos': [GestionRiesgosModule],
  'une': [UNEHome],
};

type View = 'list' | 'form' | 'direccion';
type Module = 'dashboard' | 'configuracion' | 'productos' | 'garantias' | 'prospectos' | 'clientes' | 'oportunidades' | 'cotizaciones' | 'cuentas-ahorro' | 'solicitudes-creditos' | 'solicitudes-activacion' | 'originacion' | 'creditos' | 'inversiones' | 'cartera-credito' | 'cartera-credito-individual' | 'cartera-arrendamiento' | 'cartera-inversion' | 'cartera-ahorro' | 'avisos-vencimiento' | 'pld' | 'pagos-referenciados' | 'casos-cobranza' | 'cobranza' | 'ejec-reportes' | 'polizas-contables' | 'cierre-diario' | 'gestion-riesgos' | 'banca-2o-piso' | 'une';
type ClienteView = 'dashboard' | 'list' | 'form' | 'direccion';
type ProspectoView = 'dashboard' | 'list' | 'form';
type SolicitudView = 'dashboard' | 'list' | 'form';
type CreditoView = 'dashboard' | 'list' | 'form';
type InversionView = 'list' | 'form';
type ProductoTab = 'captacion' | 'credito' | 'producto-credito' | 'seguros';
type PLDView = 'home' | 'kyc' | 'perfil-transaccional' | 'calificacion-riesgo' | 'alertas-pld' | 'alertas-internas' | 'parametros' | 'catalogos' | 'reportes-cnbv';
type LineaCreditoView = 'list' | 'form';

function CarteraModule(props: { abrirCreditoId?: string | null; onCreditoAbierto?: () => void }) {
  return <CarteraList {...props} />;
}

function App() {
  // rebuild-trigger-20260318
  const [showSplash, setShowSplash] = useState(true);
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [currentModule, setCurrentModule] = useState<Module>('dashboard');
  /** REQ-25 — perfil de la sesion; sin `modulosPermitidos` se ve todo (RN-03). */
  const [perfil, setPerfil] = useState<PerfilUsuario | null>(null);
  const modulosOcultos = useModulosOcultos(perfil?.usuario || 'admin');
  const [products, setProducts] = useState<Product[]>(creditProducts);

  const [currentView, setCurrentView] = useState<View>('list');
  const [formMode, setFormMode] = useState<FormMode>('view');
  const [selectedProduct, setSelectedProduct] = useState<Product | undefined>();
  const [productoTab, setProductoTab] = useState<ProductoTab>('producto-credito');
  const [lineaCreditoView, setLineaCreditoView] = useState<LineaCreditoView>('list');
  const [lineaCreditoFormMode, setLineaCreditoFormMode] = useState<FormMode>('view');
  const [clienteView, setClienteView] = useState<ClienteView>('dashboard');
  const [clienteFormMode, setClienteFormMode] = useState<FormMode>('view');
  const [selectedCliente, setSelectedCliente] = useState<any>();
  const [clientes, setClientes] = useState<Cliente[]>(mockClientes);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [showUserMenu, setShowUserMenu] = useState(false);
  const [prospectoView, setProspectoView] = useState<ProspectoView>('dashboard');
  const [prospectoFormMode, setProspectoFormMode] = useState<FormMode>('view');
  const [selectedProspecto, setSelectedProspecto] = useState<Prospecto | undefined>();
  const [prospectos, setProspectos] = useState<Prospecto[]>([]);
  const [solicitudView, setSolicitudView] = useState<SolicitudView>('dashboard');
  const [solicitudActivacionView, setSolicitudActivacionView] = useState<SolicitudView>('dashboard');
  const [solicitudes, setSolicitudes] = useState<SolicitudCredito[]>(solicitudesCredito);
  const [selectedSolicitud, setSelectedSolicitud] = useState<SolicitudCredito | undefined>();
  const [creditoView, setCreditoView] = useState<CreditoView>('dashboard');
  const [creditoFormMode, setCreditoFormMode] = useState<FormMode>('view');
  const [selectedCredito, setSelectedCredito] = useState<Credito | undefined>();
  const [creditos, setCreditos] = useState<Credito[]>(creditosData);
  const [inversiones, setInversiones] = useState<Inversion[]>(inversionesStore.getAllLegacy());
  const [inversionView, setInversionView] = useState<InversionView>('list');
  const [inversionFormMode, setInversionFormMode] = useState<FormMode>('view');
  const [selectedInversion, setSelectedInversion] = useState<Inversion | undefined>();
  const [pldView, setPLDView] = useState<PLDView>('home');

  // ── Deep-link a Cartera Banca de Desarrollo → detalle de un crédito (p. ej. desde Operaciones de crédito) ──
  const [creditoCarteraDeepLink, setCreditoCarteraDeepLink] = useState<string | null>(null);
  useEffect(() => {
    const abrir = (e: Event) => {
      const id = (e as CustomEvent<VerCreditoCarteraDetalle>).detail?.creditoId;
      if (!id) return;
      setCreditoCarteraDeepLink(id);
      setCurrentModule('cartera-credito');
    };
    window.addEventListener(EVENTO_VER_CREDITO_CARTERA, abrir);
    return () => window.removeEventListener(EVENTO_VER_CREDITO_CARTERA, abrir);
  }, []);

  // ── Deep-link para navegar al módulo Cotizaciones con un ID específico ──
  const [cotizacionDeepLink, setCotizacionDeepLink] = useState<{ id: string; linea: string } | null>(null);
  const [solicitudDeepLink, setSolicitudDeepLink] = useState<{
    dbId: string;
    noSol: string;
    fromClienteId?: string;
    mode?: 'ver' | 'editar';
    volverAOportunidadId?: string;
  } | null>(null);
  /** Oportunidad a reabrir cuando se cancela una Solicitud abierta desde ella. */
  const [oportunidadDeepLinkId, setOportunidadDeepLinkId] = useState<string | null>(null);

  // ── Datos de cotización para pre-llenar nueva solicitud (flujo Cotización → Solicitud) ──
  const [cotizacionParaSolicitud, setCotizacionParaSolicitud] = useState<any>(null);

  const handleNavigateToCotizacion = (cotizacionId: string, linea: string) => {
    console.log(`[App] Navegando a Cotizaciones → id=${cotizacionId}, línea=${linea}`);
    setCotizacionDeepLink({ id: cotizacionId, linea });
    setCurrentModule('cotizaciones');
  };

  const handleNavigateToSolicitud = (
    solicitudId: string,
    noSol: string,
    fromClienteId?: string,
    opts?: { mode?: 'ver' | 'editar'; volverAOportunidadId?: string },
  ) => {
    console.log(`[App] Navegando a Solicitudes → dbId=${solicitudId}, noSol=${noSol}, fromClienteId=${fromClienteId}`, opts);
    setSolicitudDeepLink({ dbId: solicitudId, noSol, fromClienteId, ...opts });
    setCurrentModule('solicitudes-creditos');
    setSolicitudView('list');
  };

  /** HU-CRM-03 CA-06 — Lead calificado → Oportunidad (Cotización Línea de Crédito) */
  const [leadParaOportunidad, setLeadParaOportunidad] = useState<any>(null);

  const handleCalificarLead = (leadData: any) => {
    console.log('[App] Lead calificado → abriendo Oportunidad:', leadData);
    setLeadParaOportunidad(leadData);
    setCurrentModule('oportunidades');
  };

  /** Flujo "Crear Solicitud desde Cotización" — spec solicitudes-financieras §1–§4 */
  const handleCrearSolicitudDesdeCotizacion = (cotizacionData: any) => {
    console.log('[App] Crear Solicitud desde Cotización:', cotizacionData);
    setCotizacionParaSolicitud(cotizacionData);
    setCurrentModule('solicitudes-creditos');
    setSolicitudView('list');
  };

  // Hook para consultar J_PRODUCTOS tipo=Credito cuando el subtab producto-credito está activo
  const isProductoCreditoTabActive = currentModule === 'productos' && productoTab === 'producto-credito' && currentView === 'list';
  const { productos: productosCreditoDB, loading: loadingProductosCredito, error: errorProductosCredito, refetch: refetchProductosCredito } = useProductosCredito(isProductoCreditoTabActive);

  // Hook para consultar J_PRODUCTOS type='Seguro' cuando el subtab seguros está activo
  const isSegurosTabActive = currentModule === 'productos' && productoTab === 'seguros' && currentView === 'list';
  const { productos: productosSegurosDB, loading: loadingSeguros, error: errorSeguros, refetch: refetchSeguros } = useProductosSeguros(isSegurosTabActive);

  // Hook para consultar J_PRODUCTOS type='Captación' cuando el subtab captacion está activo
  const isCaptacionTabActive = currentModule === 'productos' && productoTab === 'captacion' && currentView === 'list';
  const { productos: productosCaptacionDB, loading: loadingCaptacion, error: errorCaptacion, refetch: refetchCaptacion } = useProductosCaptacionDB(isCaptacionTabActive);

  // Hook para consultar J_CLIENTES tipo IN ('Contacto','Prospecto') cuando el módulo Prospectos está activo
  const isProspectosActive = currentModule === 'prospectos' && (prospectoView === 'list' || prospectoView === 'dashboard');
  const { prospectos: prospectosDB, loading: loadingProspectos, error: errorProspectos, refetch: refetchProspectos, queryMethod: prospectosQueryMethod } = useProspectosDB(isProspectosActive);

  // J_CLIENTES es la fuente de verdad para la Lista de Prospectos.
  // El hook trae TODOS los registros; el filtro por type se hace aquí en la UI.
  const prospectosFiltered = prospectosDB.filter(p => p.categoria === 'Prospecto' || p.categoria === 'Contacto');

  // Hook para consultar J_CLIENTES (TODOS los registros, SIN FILTRO) vía /clientes-lista-todos
  const isClientesListActive = currentModule === 'clientes' && (clienteView === 'list' || clienteView === 'dashboard');
  const { clientes: clientesDB, loading: loadingClientes, error: errorClientes, warning: warningClientes, backendStatus: backendStatusClientes, diagnostico: diagnosticoClientes, refetch: refetchClientes } = useClientesDB(isClientesListActive);

  // Hook para consultar J_SOLICITUDES_ACTIVACION cuando el módulo está activo en dashboard
  const isSolicActivacionActive = currentModule === 'solicitudes-activacion' && solicitudActivacionView === 'dashboard';
  const { solicitudesActivacion: solicitudesActivacionDB, loading: loadingSolicActivacion } = useSolicitudesActivacionDB(isSolicActivacionActive);

  const handleLogin = (p: PerfilUsuario) => {
    setPerfil(p);
    setUsuarioSesion(p.usuario);
    setIsAuthenticated(true);
    toast.success('Bienvenido al sistema', {
      description: 'Sesión iniciada correctamente',
    });
  };

  const handleLogout = () => {
    setUsuarioSesion(null);
    setIsAuthenticated(false);
    setShowUserMenu(false);
    toast.success('Sesión cerrada', {
      description: 'Has cerrado sesión correctamente',
    });
  };

  const handleNewProduct = () => {
    setFormMode('create');
    // Crear un producto temporal con la línea de producto pre-seleccionada según el tab activo
    const lineaProducto = productoTab === 'captacion' ? 'Captación' : productoTab === 'seguros' ? 'Seguros' : 'Crédito';
    const selectedOrg = organizations.find((org) => org.name === currentUser.organization);
    
    // Calcular el siguiente valor de clave para productos de Crédito
    let nextClave = 14246; // Valor inicial
    if (lineaProducto === 'Crédito') {
      const creditProducts = products.filter(p => p.lineaProducto === 'Crédito' && p.clave);
      if (creditProducts.length > 0) {
        const maxClave = Math.max(...creditProducts.map(p => Number(p.clave) || 0));
        nextClave = maxClave + 1;
      }
    }
    
    // Calcular la siguiente clave PC-XXX para productos de Captación
    let nextClaveCaptacion = 'PC-003';
    if (productoTab === 'captacion') {
      const existing = productosCaptacionDB
        .map(p => {
          const m = String(p.clave || '').match(/^PC-(\d+)$/);
          return m ? parseInt(m[1], 10) : 0;
        })
        .filter(n => n > 0);
      const maxNum = existing.length > 0 ? Math.max(...existing) : 2;
      nextClaveCaptacion = `PC-${String(maxNum + 1).padStart(3, '0')}`;
    }
    
    const tempProduct: Product = {
      id: nextId,
      nombre: '',
      descripcion: '',
      lineaProducto: lineaProducto,
      sublineaProducto: '',
      sucursal: currentUser.organization,
      estatus: 'Pendiente',
      fechaRegistro: new Date().toISOString(),
      moneda: selectedOrg?.currency || 'MXN',
      usuarioRegistro: currentUser.name,
      puestoTrabajo: currentUser.workPosition,
      tipoTasa: 'Fija',
      baseCalculo: '360',
      aplicaInteresMoratorio: false,
      // Campos específicos de Captación (solo si es Captación)
      ...(productoTab === 'captacion' && {
        clave: nextClaveCaptacion,
      }),
      // Campos específicos de Línea de Crédito (solo si es Crédito)
      ...(lineaProducto === 'Crédito' && {
        clave: nextClave,
        claveEBS: `EBS-${nextClave}`,
        vddRowId: 'VDD-001',
        tipoProducto: 'Línea de Crédito',
        opcionCompra: 'Si',
        porcentajeOpcionCompra: 15,
        tasaBase: 8.5,
        subTipo: 'Cuenta Corriente',
        nombreEquipoAnalista: 'ANALISIS DE CREDITO',
        nombreEquipoAnalistaMesa: 'MESA DE CONTROL',
        tipoLinea: 'Revolvente',
        montoMinimo: 5000,
        montoMaximo: 150000000,
        permiteSobregiros: true,
        tipoSobregiro: 'Porcentaje',
        montoPorcentajeSobregiro: 0,
        numDisposicionesAbiertas: 3,
        intervaloCleanUp: 0,
        verificacionCleanUp: false,
        porcentajeComisionApertura: 0,
        plazoMinimoDisposicion: 4,
        plazoMaximoDisposicion: 45,
        diasGraciaDisposicion: 0,
        vigenciaLineaDias: 365,
        porcentajeInteresMoratorio: 0,
        diasParaRenovacion: 17,
      }),
    };
    
    setSelectedProduct(tempProduct);
    setCurrentView('form');
  };

  const handleEditProduct = (product: Product) => {
    setFormMode('edit');
    setSelectedProduct(product);
    setCurrentView('form');
  };

  const handleViewProduct = (product: Product) => {
    setFormMode('view');
    setSelectedProduct(product);
    setCurrentView('form');
  };

  const handleSaveProduct = (product: Product) => {
    setIsRefreshing(true);
    
    if (formMode === 'create') {
      // Captación se rehidrata desde Supabase (refetch), no se acumula en state local
      if (productoTab !== 'captacion') {
        setProducts((prev) => [...prev, product]);
      }
      toast.success('Producto creado exitosamente', {
        description: `El producto "${product.nombre}" ha sido registrado.`,
      });
    } else if (formMode === 'edit') {
      if (productoTab !== 'captacion') {
        setProducts((prev) =>
          prev.map((p) => (p.id === product.id ? product : p))
        );
      }
      toast.success('Producto actualizado', {
        description: `Los cambios en "${product.nombre}" han sido guardados.`,
      });
    }
    
    // Limpiar sessionStorage después de guardar exitosamente
    const storageKey = `producto_captacion_${product.id || 'nuevo'}`;
    try {
      sessionStorage.removeItem(storageKey);
      sessionStorage.removeItem(`${storageKey}_active_tab`);
    } catch (error) {
      console.error('Error limpiando sessionStorage:', error);
    }
    
    setTimeout(() => {
      setIsRefreshing(false);
      setCurrentView('list');
      // Refetch desde J_PRODUCTOS para reflejar los cambios en BD
      if (productoTab === 'producto-credito') {
        setTimeout(() => {
          refetchProductosCredito();
        }, 500);
      }
      if (productoTab === 'captacion') {
        setTimeout(() => {
          refetchCaptacion();
        }, 500);
      }
      if (productoTab === 'seguros') {
        setTimeout(() => {
          refetchSeguros();
        }, 500);
      }
    }, 1500);
  };

  const handleCancel = () => {
    setCurrentView('list');
    setSelectedProduct(undefined);
    setClienteView('list');
    setProspectoView('list');
    setSolicitudView('list');
  };

  const handleModuleChange = (module: Module) => {
    setCurrentModule(module);
    setCurrentView('list');
    setSelectedProduct(undefined);
    // Si cambiamos al módulo de clientes, mostrar el dashboard
    if (module === 'clientes') {
      setClienteView('dashboard');
    } else {
      setClienteView('list');
    }
    // Si cambiamos al módulo de prospectos, mostrar el dashboard
    if (module === 'prospectos') {
      setProspectoView('dashboard');
    } else {
      setProspectoView('list');
    }
    // Si cambiamos al módulo de solicitudes de crédito, mostrar el dashboard
    if (module === 'solicitudes-creditos') {
      setSolicitudView('dashboard');
    } else {
      setSolicitudView('list');
    }
    // Si cambiamos al módulo de solicitudes de activación, mostrar el dashboard
    if (module === 'solicitudes-activacion') {
      setSolicitudActivacionView('dashboard');
    } else {
      setSolicitudActivacionView('list');
    }
  };

  const handleNewCliente = () => {
    setClienteFormMode('create');
    setSelectedCliente(undefined);
    setClienteView('form');
  };

  const handleEditCliente = (cliente: any) => {
    setClienteFormMode('edit');
    setSelectedCliente(cliente);
    setClienteView('form');
  };

  const handleViewCliente = (cliente: any) => {
    setClienteFormMode('view');
    setSelectedCliente(cliente);
    setClienteView('form');
  };

  const handleDireccionCliente = () => {
    setClienteView('direccion');
  };

  const handleSaveCliente = (clienteData: any) => {
    setIsRefreshing(true);
    
    // ═══════════════════════════════════════════════════════════════
    // J_CLIENTES (Supabase) es la fuente de verdad.
    // AltaClienteDefault ya ejecutó syncToJClientes (INSERT/UPDATE).
    // NO actualizamos state local — refetch trae los datos reales.
    // ═══════════════════════════════════════════════════════════════
    if (clienteFormMode === 'create') {
      toast.success('Persona creada exitosamente', {
        description: `"${clienteData.nombre || 'Nueva Persona'}" ha sido registrada.`,
      });
    } else if (clienteFormMode === 'edit') {
      toast.success('Persona actualizada', {
        description: `Los cambios en "${clienteData.nombre || ''}" han sido guardados.`,
      });
    }
    
    setTimeout(() => {
      setIsRefreshing(false);
      setClienteView('list');
      // Refetch desde J_CLIENTES para reflejar los cambios en BD
      setTimeout(() => {
        refetchClientes();
      }, 500);
    }, 1500);
  };

  const handleNewProspecto = () => {
    setProspectoFormMode('create');
    setSelectedProspecto(undefined);
    setProspectoView('form');
  };

  const handleEditProspecto = (prospecto: Prospecto) => {
    setProspectoFormMode('edit');
    setSelectedProspecto(prospecto);
    setProspectoView('form');
  };

  const handleViewProspecto = (prospecto: Prospecto) => {
    setProspectoFormMode('view');
    setSelectedProspecto(prospecto);
    setProspectoView('form');
  };

  const handleDeleteProspecto = async (prospecto: Prospecto) => {
    if (!prospecto.dbUuid) {
      toast.error('No se puede eliminar', { description: 'Este registro aún no se ha guardado.' });
      return;
    }
    const confirmDelete = window.confirm(
      `¿Eliminar el tipo interlocutor "${prospecto.nombre}"?\n\nEsta acción no se puede deshacer.`
    );
    if (!confirmDelete) return;

    try {
      const res = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-7e2d13d9/clientes/${prospecto.dbUuid}`,
        {
          method: 'DELETE',
          headers: { 'Authorization': `Bearer ${publicAnonKey}` },
        }
      );
      const result = await res.json();
      if (res.ok && result.success) {
        toast.success('Tipo Interlocutor eliminado', {
          description: `"${prospecto.nombre}" ha sido eliminado.`,
        });
        refetchProspectos();
      } else {
        toast.error('Error al eliminar', { description: result.error || `HTTP ${res.status}` });
      }
    } catch (err) {
      console.error('[handleDeleteProspecto] Error:', err);
      toast.error('Error de conexión al eliminar tipo interlocutor', { description: String(err) });
    }
  };

  const handleSaveProspecto = (prospectoData: any) => {
    setIsRefreshing(true);
    
    // ═══════════════════════════════════════════════════════════════════
    // J_CLIENTES (Supabase) es la fuente de verdad.
    // NO agregamos/actualizamos el state local `prospectos` porque:
    //   - CREATE: syncToJClientes ya hizo POST → refetch trae el registro con dbUuid
    //   - EDIT:   syncToJClientes ya hizo PUT  → refetch trae el registro actualizado
    // Duplicar en state local causaba que el merge (DB + local sin dbUuid) mostrara
    // el mismo registro dos veces con IDs diferentes.
    // ═══════════════════════════════════════════════════════════════════
    if (prospectoFormMode === 'create') {
      toast.success('Tipo Interlocutor creado exitosamente', {
        description: `El tipo interlocutor "${prospectoData.nombre}" ha sido registrado.`,
      });
    } else if (prospectoFormMode === 'edit') {
      toast.success('Tipo Interlocutor actualizado', {
        description: `Los cambios en "${prospectoData.nombre}" han sido guardados.`,
      });
    }
    
    setTimeout(() => {
      setIsRefreshing(false);
      setProspectoView('list');
      // Refetch desde J_CLIENTES para reflejar los cambios en BD
      setTimeout(() => {
        refetchProspectos();
      }, 500);
    }, 1500);
  };

  const handleNewCredito = () => {
    setCreditoFormMode('create');
    setSelectedCredito(undefined);
    setCreditoView('form');
  };

  const handleEditCredito = (credito: Credito) => {
    setCreditoFormMode('edit');
    setSelectedCredito(credito);
    setCreditoView('form');
  };

  const handleViewCredito = (credito: Credito) => {
    setCreditoFormMode('view');
    setSelectedCredito(credito);
    setCreditoView('form');
  };

  const handleSaveCredito = (creditoData: any) => {
    setIsRefreshing(true);
    toast.success('Crédito guardado', {
      description: 'El crédito ha sido guardado exitosamente.',
    });
    
    setTimeout(() => {
      setIsRefreshing(false);
      setCreditoView('list');
    }, 1500);
  };

  const handleNewInversion = () => {
    setInversionFormMode('create');
    setSelectedInversion(undefined);
    setInversionView('form');
  };

  const handleEditInversion = (inversion: Inversion) => {
    setInversionFormMode('edit');
    setSelectedInversion(inversion);
    setInversionView('form');
  };

  const handleViewInversion = (inversion: Inversion) => {
    setInversionFormMode('view');
    setSelectedInversion(inversion);
    setInversionView('form');
  };

  const handleSaveInversion = (inversionData: any) => {
    setIsRefreshing(true);
    
    if (inversionFormMode === 'create') {
      const newInversion: Inversion = {
        id: inversiones.length > 0 ? Math.max(...inversiones.map(i => i.id)) + 1 : 1,
        noCuentaInversion: `INV-${String(inversiones.length + 1).padStart(6, '0')}`,
        cliente: inversionData.cliente || 'Nuevo Cliente',
        fechaInicio: inversionData.fechaInicio || formatearFecha(new Date()),
        fechaFin: inversionData.fechaVencimiento || '',
        montoPagare: parseFloat(inversionData.montoInversion) || 0,
        montoIntereses: 0,
        producto: inversionData.producto || '',
        lineaProducto: inversionData.lineaProducto || '',
        sublinea: inversionData.sublinea || '',
        cuentaPago: inversionData.cuentaPago || '',
      };
      setInversiones(prev => [...prev, newInversion]);
      toast.success('Inversión creada exitosamente', {
        description: `La inversión "${newInversion.noCuentaInversion}" ha sido registrada.`,
      });
    } else if (inversionFormMode === 'edit') {
      setInversiones(prev =>
        prev.map(i =>
          i.id === selectedInversion?.id
            ? {
                ...i,
                cliente: inversionData.cliente || i.cliente,
                fechaInicio: inversionData.fechaInicio || i.fechaInicio,
                fechaFin: inversionData.fechaVencimiento || i.fechaFin,
                montoPagare: parseFloat(inversionData.montoInversion) || i.montoPagare,
                producto: inversionData.producto || i.producto,
                lineaProducto: inversionData.lineaProducto || i.lineaProducto,
                sublinea: inversionData.sublinea || i.sublinea,
                cuentaPago: inversionData.cuentaPago || i.cuentaPago,
              }
            : i
        )
      );
      toast.success('Inversión actualizada', {
        description: `Los cambios en la inversión han sido guardados.`,
      });
    }
    
    setTimeout(() => {
      setIsRefreshing(false);
      setInversionView('list');
    }, 1500);
  };

  const handleRefresh = () => {
    setIsRefreshing(true);
    toast.info('Actualizando datos...');
    setTimeout(() => {
      setIsRefreshing(false);
      toast.success('Datos actualizados correctamente');
    }, 2000);
  };

  // BUG FIX: nextId debía calcularse del array mock local `products`, que
  // nunca se sincroniza con los productos reales de BD (productosCreditoDB /
  // productosSegurosDB) — por eso dos altas podían recibir el mismo
  // consecutivo (ej. "PR-001" repetido) si el mock no había crecido entre
  // sesiones. Ahora se calcula desde el idProducto real más alto ya
  // persistido, según qué submódulo de ProductoForm esté activo.
  const nextId = useMemo(() => {
    const fuente = productoTab === 'seguros' ? productosSegurosDB : productosCreditoDB;
    let maxNum = 0;
    for (const p of fuente) {
      const match = (p.idProducto || '').match(/^PR-(\d+)$/);
      if (match) {
        const n = parseInt(match[1], 10);
        if (n > maxNum) maxNum = n;
      }
    }
    return maxNum + 1;
  }, [productoTab, productosCreditoDB, productosSegurosDB]);

  // ── Detectar si ya existe un producto de Captación con Cuenta Eje activada ──
  const cuentaEjeExistente = useMemo(() => {
    const prod = productosCaptacionDB.find(p => p.cuentaEje === true);
    if (!prod) return null;
    return {
      productoNombre: prod.producto || prod.nombre || '(sin nombre)',
      productoClave: String(prod.clave || '(sin clave)'),
      productoDbUuid: String(prod.dbUuid || prod.identificacion || ''),
    };
  }, [productosCaptacionDB]);

  if (showSplash) {
    return <SplashScreen onFinish={() => setShowSplash(false)} />;
  }

  if (!isAuthenticated) {
    return (
      <>
        <LoginScreen onLogin={handleLogin} />
        <Toaster position="top-right" />
      </>
    );
  }

  const permitido = (id: string) =>
    // El Home siempre esta disponible: es la portada de la sesion, no un modulo
    // que se conceda. Sin esta excepcion la casita mandaba al primer modulo
    // permitido (Prospectos) y el Home quedaba inalcanzable para DEMO.
    id === 'dashboard'
    || !perfil?.modulosPermitidos
    || perfil.modulosPermitidos.includes(id);

  // Catálogo de módulos (lib/modulosVisibles): lo comparte Configuración → Módulos visibles.
  const navigationTabsTodos = CATALOGO_MODULOS;

  // Permiso (perfil) + preferencia de visibilidad del usuario (Configuración → Módulos visibles).
  const navigationTabs = navigationTabsTodos.filter(t => permitido(t.id) && !modulosOcultos.includes(t.id));

  // RN-02 — esconder del menu no restringe: si el modulo activo no esta
  // permitido (sesion previa, estado heredado), se cae al primero permitido.
  const moduloActivo: Module = permitido(currentModule)
    ? currentModule
    : ((navigationTabs[0]?.id as Module) ?? 'dashboard');

  return (
    <div className="min-h-screen bg-[#F5F5F5]">
      {/* Refresh Overlay con blur y spinner */}
      {isRefreshing && (
        <div className="fixed inset-0 bg-black/20 backdrop-blur-sm z-50 flex items-center justify-center">
          <div className="bg-white rounded-lg p-6 shadow-xl flex flex-col items-center gap-4">
            <div className="animate-spin">
              <svg width="48" height="48" viewBox="0 0 48 48" fill="none">
                <circle cx="24" cy="24" r="20" stroke="#E0E0E0" strokeWidth="4"/>
                <path d="M24 4a20 20 0 0115.5 32.4" stroke="var(--theme-primary)" strokeWidth="4" strokeLinecap="round"/>
              </svg>
            </div>
            <p className="text-gray-700 font-medium">Actualizando datos...</p>
          </div>
        </div>
      )}

      {/* Top Header Bar */}
      <div className="bg-white border-b border-gray-300">
        <div className="px-4 py-2 flex items-center justify-between">
          {/* Left: Logo */}
          <div className="flex items-center gap-3">
            <img src={efinanciaLogo} alt="CACAO Banking" className="h-12" />
          </div>

          {/* Center: Search Bar */}
          <div className="flex-1 max-w-md mx-8">
            <div className="relative">
              <input
                type="text"
                placeholder="Buscar"
                className="w-full px-3 py-1.5 border border-gray-400 rounded text-sm"
              />
              <button type="button" aria-label="Buscar" title="Buscar" className="absolute right-2 top-1/2 -translate-y-1/2">
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="#666" strokeWidth="2">
                  <circle cx="7" cy="7" r="5"/>
                  <path d="M11 11l3 3"/>
                </svg>
              </button>
            </div>
          </div>

          {/* Right: Actions */}
          <div className="flex items-center gap-4 text-sm text-gray-700">
            <button className="flex items-center gap-1.5 hover:text-gray-900">
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
                <circle cx="8" cy="8" r="6.5"/>
                <text x="8" y="11" fontSize="9" fontWeight="bold" textAnchor="middle" fill="currentColor">?</text>
              </svg>
              <span>Ayuda</span>
            </button>
            <button className="flex items-center gap-1.5 hover:text-gray-900">
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
                <rect x="2" y="3" width="12" height="10" rx="1"/>
                <path d="M2 6h12"/>
                <path d="M5 3v3M11 3v3"/>
              </svg>
              <span>Comentarios</span>
            </button>
            <div className="relative">
              <button
                className="flex items-center gap-1.5 hover:text-gray-900"
                onClick={() => setShowUserMenu(!showUserMenu)}
              >
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
                  <circle cx="8" cy="5" r="3"/>
                  <path d="M2 14c0-3 2.5-5 6-5s6 2 6 5"/>
                </svg>
                <div className="flex flex-col items-start">
                  {/* REQ-25 — el encabezado refleja la sesion real: decir
                      "Administrador" en una sesion DEMO confunde sobre que
                      permisos se estan viendo. */}
                  <span className="text-xs leading-tight">
                    {perfil?.modulosPermitidos ? 'Usuario Demo' : 'Administrador'}
                  </span>
                  <span className="text-[10px] text-gray-500 leading-tight">
                    {perfil?.usuario || 'admin'}
                  </span>
                </div>
              </button>
              {showUserMenu && (
                <>
                  <div 
                    className="fixed inset-0 z-40" 
                    onClick={() => setShowUserMenu(false)}
                  />
                  <div className="absolute right-0 top-full mt-1 bg-white border border-gray-300 rounded shadow-lg z-50 min-w-[160px]">
                    <button
                      className="w-full text-left px-4 py-2.5 text-sm text-gray-700 hover:bg-gray-100 flex items-center gap-2"
                      onClick={handleLogout}
                    >
                      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
                        <path d="M6 14H3a1 1 0 01-1-1V3a1 1 0 011-1h3M11 11l3-3-3-3M14 8H6"/>
                      </svg>
                      Cerrar sesión
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Navigation Tabs */}
      <div 
        className="text-white border-b"
        style={{
          backgroundColor: 'var(--theme-primary)',
          borderBottomColor: 'var(--theme-secondary)',
        }}
      >
        <div className="px-4 flex items-center gap-2">
          {/* Left Icons */}
          <div className="flex items-center gap-1.5 py-2">
            <button 
              onClick={handleRefresh}
              className="p-1 hover:bg-white/10 rounded transition-all" 
              title="Refrescar"
            >
              <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                <path d="M15 9a6 6 0 11-6-6V1m0 2l2-2-2-2"/>
                <path d="M9 3a6 6 0 106 6"/>
              </svg>
            </button>
            <button className="p-1 hover:bg-white/10 rounded" title="Favoritos">
              <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5">
                <path d="M9 2l2 5h5l-4 3.5 1.5 5.5-4.5-3-4.5 3 1.5-5.5-4-3.5h5z"/>
              </svg>
            </button>
            <button 
              onClick={() => handleModuleChange('dashboard')}
              className={`p-1 rounded transition-all ${
                moduloActivo === 'dashboard' ? 'bg-white/20' : 'hover:bg-white/10'
              }`}
              title="Ir a Dashboard (Inicio)"
            >
              <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5">
                <path d="M2 9l7-6 7 6v7a1 1 0 01-1 1H3a1 1 0 01-1-1z"/>
                <path d="M7 16v-6h4v6"/>
              </svg>
            </button>
          </div>

          {/* Tabs */}
          <div className="flex items-center overflow-x-auto">
            {navigationTabs.map((tab) => (
              <button
                key={tab.id}
                onClick={() => handleModuleChange(tab.id as Module)}
                onMouseEnter={() => PRECARGA_MODULOS[tab.id]?.forEach(m => m.precargar())}
                onFocus={() => PRECARGA_MODULOS[tab.id]?.forEach(m => m.precargar())}
                className={`px-4 py-2.5 text-xs whitespace-nowrap transition-colors ${
                  moduloActivo === tab.id
                    ? 'bg-white font-medium'
                    : 'text-white/90 hover:text-white hover:bg-white/10'
                }`}
                style={moduloActivo === tab.id ? {
                  color: 'var(--theme-primary)',
                } : {}}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Main Content */}
      <main>
        <LimiteCargaModulo clave={moduloActivo}>
        <Suspense fallback={<CargandoModulo />}>
        {moduloActivo === 'dashboard' ? (
          <Dashboard onNavigateToModule={(moduleId) => handleModuleChange(moduleId as Module)} modulos={navigationTabs} />
        ) : moduloActivo === 'productos' ? (
          <>
            {/* Subnavegación interna del módulo Productos */}
            <div className="bg-gray-100 border-b border-gray-300">
              <div className="px-6 py-3 flex items-center justify-between">
                <div className="flex items-center gap-4">
                  <button
                    onClick={() => {
                      setProductoTab('producto-credito');
                      setCurrentView('list');
                    }}
                    className={`flex items-center gap-2 px-3 py-1.5 rounded text-sm transition-colors ${
                      currentView === 'list' && productoTab === 'producto-credito'
                        ? 'tab-active'
                        : 'tab-inactive'
                    }`}
                  >
                    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
                      <path d="M3 3h10M3 8h10M3 13h10"/>
                    </svg>
                    <span>Producto Activo</span>
                  </button>
                  <button
                    onClick={() => {
                      setProductoTab('captacion');
                      setCurrentView('list');
                    }}
                    className={`flex items-center gap-2 px-3 py-1.5 rounded text-sm transition-colors ${
                      currentView === 'list' && productoTab === 'captacion'
                        ? 'tab-active'
                        : 'tab-inactive'
                    }`}
                  >
                    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
                      <path d="M3 3h10M3 8h10M3 13h10"/>
                    </svg>
                    <span>Productos Captación</span>
                  </button>
                  <button
                    onClick={() => {
                      setProductoTab('credito');
                      setCurrentView('list');
                      setLineaCreditoView('list');
                    }}
                    className={`flex items-center gap-2 px-3 py-1.5 rounded text-sm transition-colors ${
                      lineaCreditoView === 'list' && productoTab === 'credito'
                        ? 'tab-active'
                        : 'tab-inactive'
                    }`}
                  >
                    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
                      <path d="M3 3h10M3 8h10M3 13h10"/>
                    </svg>
                    <span>Productos Linea de Crédito</span>
                  </button>
                  <button
                    onClick={() => {
                      setProductoTab('seguros');
                      setCurrentView('list');
                    }}
                    className={`flex items-center gap-2 px-3 py-1.5 rounded text-sm transition-colors ${
                      (currentView === 'list' || currentView === 'form') && productoTab === 'seguros'
                        ? 'tab-active'
                        : 'tab-inactive'
                    }`}
                  >
                    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
                      <path d="M8 1.5L2 4v4.5c0 3.5 2.5 5.5 6 7 3.5-1.5 6-3.5 6-7V4L8 1.5z"/>
                    </svg>
                    <span>Productos Seguros</span>
                  </button>
                  
                  {/* Tab dinámico que muestra el modo actual */}
                  {(currentView === 'form' || (productoTab === 'credito' && lineaCreditoView === 'form')) && (
                    <button
                      className="flex items-center gap-2 px-3 py-1.5 rounded text-sm transition-colors tab-active"
                    >
                      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
                        {(productoTab === 'credito' ? lineaCreditoFormMode : formMode) === 'create' ? (
                          <path d="M8 3v10M3 8h10"/>
                        ) : (productoTab === 'credito' ? lineaCreditoFormMode : formMode) === 'edit' ? (
                          <path d="M3 13l8-8 2 2-8 8H3v-2z"/>
                        ) : (
                          <path d="M2 4a2 2 0 012-2h8a2 2 0 012 2v8a2 2 0 01-2 2H4a2 2 0 01-2-2V4zM4 8h8M6 4v8"/>
                        )}
                      </svg>
                      <span>
                        {(productoTab === 'credito' ? lineaCreditoFormMode : formMode) === 'create' ? `Nuevo Producto ${productoTab === 'captacion' ? 'Captación' : productoTab === 'producto-credito' ? '' : productoTab === 'seguros' ? 'Seguros' : 'Línea de Crédito'}`.trim() :
                         (productoTab === 'credito' ? lineaCreditoFormMode : formMode) === 'edit' ? `Editar Producto ${productoTab === 'captacion' ? 'Captación' : productoTab === 'producto-credito' ? '' : productoTab === 'seguros' ? 'Seguros' : 'Línea de Crédito'}`.trim() :
                         `Ver Producto ${productoTab === 'captacion' ? 'Captación' : productoTab === 'producto-credito' ? '' : productoTab === 'seguros' ? 'Seguros' : 'Línea de Crédito'}`.trim()}
                      </span>
                    </button>
                  )}
                </div>
              </div>
            </div>

            {/* Contenido del módulo */}
            {productoTab === 'credito' ? (
              <ProductosLineaCreditoModule 
                onViewChange={setLineaCreditoView}
                onModeChange={setLineaCreditoFormMode}
              />
            ) : currentView === 'list' ? (
              productoTab === 'producto-credito' ? (
                <>
                  {/* Estado de carga y error para Productos Crédito desde J_PRODUCTOS */}
                  {loadingProductosCredito && (
                    <div className="px-4 py-2 bg-blue-50 border-b border-blue-200 text-blue-700 text-sm flex items-center gap-2">
                      <svg className="animate-spin" width="16" height="16" viewBox="0 0 16 16" fill="none">
                        <circle cx="8" cy="8" r="6" stroke="#3B82F6" strokeWidth="2" opacity="0.3"/>
                        <path d="M8 2a6 6 0 014.9 9.4" stroke="#3B82F6" strokeWidth="2" strokeLinecap="round"/>
                      </svg>
                      Cargando productos de crédito...
                    </div>
                  )}
                  {errorProductosCredito && (
                    <div className="px-4 py-2 bg-red-50 border-b border-red-200 text-red-700 text-sm flex items-center justify-between">
                      <span>Error: {errorProductosCredito}</span>
                      <button onClick={() => refetchProductosCredito()} className="px-3 py-1 bg-red-100 hover:bg-red-200 rounded text-xs font-medium">Reintentar</button>
                    </div>
                  )}
                  <ProductosList
                    products={productosCreditoDB}
                    tipoProducto="producto-credito"
                    onNew={handleNewProduct}
                    onEdit={handleEditProduct}
                    onView={handleViewProduct}
                    loading={loadingProductosCredito}
                    error={errorProductosCredito}
                    onRefetch={refetchProductosCredito}
                  />
                </>
              ) : productoTab === 'captacion' ? (
                <>
                  {loadingCaptacion && (
                    <div className="px-4 py-2 bg-blue-50 border-b border-blue-200 text-blue-700 text-sm flex items-center gap-2">
                      <div className="w-4 h-4 border-2 border-blue-400 border-t-transparent rounded-full animate-spin" />
                      Cargando productos de captacion...
                    </div>
                  )}
                  {errorCaptacion && (
                    <div className="px-4 py-2 bg-red-50 border-b border-red-200 text-red-700 text-sm flex items-center justify-between">
                      <span>Error: {errorCaptacion}</span>
                      <button onClick={() => refetchCaptacion()} className="px-3 py-1 bg-red-100 hover:bg-red-200 rounded text-xs font-medium">Reintentar</button>
                    </div>
                  )}
                  <ProductosList
                    products={productosCaptacionDB}
                    tipoProducto="captacion"
                    onNew={handleNewProduct}
                    onEdit={handleEditProduct}
                    onView={handleViewProduct}
                    loading={loadingCaptacion}
                    error={errorCaptacion}
                    onRefetch={() => refetchCaptacion()}
                  />
                </>
              ) : productoTab === 'seguros' ? (
                <>
                  {errorSeguros && (
                    <div className="px-4 py-2 bg-red-50 border-b border-red-200 text-red-700 text-sm flex items-center justify-between">
                      <span>Error: {errorSeguros}</span>
                      <button onClick={() => refetchSeguros()} className="px-3 py-1 bg-red-100 hover:bg-red-200 rounded text-xs font-medium">Reintentar</button>
                    </div>
                  )}
                  <ProductosList
                    products={productosSegurosDB}
                    tipoProducto="seguros"
                    onNew={handleNewProduct}
                    onEdit={handleEditProduct}
                    onView={handleViewProduct}
                    loading={loadingSeguros}
                    error={errorSeguros}
                    onRefetch={() => refetchSeguros()}
                  />
                </>
              ) : (
                <ProductosList
                  products={products}
                  tipoProducto={productoTab}
                  onNew={handleNewProduct}
                  onEdit={handleEditProduct}
                  onView={handleViewProduct}
                />
              )
            ) : (
              productoTab === 'captacion' ? (
                <ProductoCaptacionForm
                  mode={formMode === 'create' ? 'nuevo' : formMode === 'edit' ? 'editar' : 'ver'}
                  productoId={selectedProduct?.id}
                  producto={selectedProduct}
                  onCancel={handleCancel}
                  onSave={handleSaveProduct}
                  cuentaEjeExistente={cuentaEjeExistente}
                />
              ) : (
                <ProductoForm
                  mode={formMode}
                  product={selectedProduct}
                  onSave={handleSaveProduct}
                  onCancel={handleCancel}
                  nextId={nextId}
                  linea={productoTab === 'seguros' ? 'Seguros' : undefined}
                />
              )
            )}
          </>
        ) : moduloActivo === 'garantias' ? (
          <Garantias />
        ) : moduloActivo === 'clientes' ? (
          <>
            {/* Subnavegación interna del módulo Clientes */}
            <div className="bg-gray-100 border-b border-gray-300">
              <div className="px-6 py-3 flex items-center justify-between">
                <div className="flex items-center gap-4">
                  <button
                    onClick={() => setClienteView('dashboard')}
                    className={`flex items-center gap-2 px-3 py-1.5 rounded text-sm transition-colors ${
                      clienteView === 'dashboard'
                        ? 'tab-active'
                        : 'tab-inactive'
                    }`}
                    title="Dashboard de Clientes"
                  >
                    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
                      <path d="M2 8l6-5 6 5v6a1 1 0 01-1 1H3a1 1 0 01-1-1z"/>
                      <path d="M6 14v-5h4v5"/>
                    </svg>
                    <span>Inicio</span>
                  </button>
                  <button
                    onClick={() => setClienteView('list')}
                    className={`flex items-center gap-2 px-3 py-1.5 rounded text-sm transition-colors ${
                      clienteView === 'list'
                        ? 'tab-active'
                        : 'tab-inactive'
                    }`}
                  >
                    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
                      <path d="M3 3h10M3 8h10M3 13h10"/>
                    </svg>
                    <span>Lista de Interlocutores Comerciales</span>
                  </button>
                  
                  {/* Tab dinámico que muestra el modo actual */}
                  {clienteView === 'form' && (
                    <button
                      className="flex items-center gap-2 px-3 py-1.5 rounded text-sm transition-colors tab-active"
                    >
                      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
                        {clienteFormMode === 'create' ? (
                          <path d="M8 3v10M3 8h10"/>
                        ) : clienteFormMode === 'edit' ? (
                          <path d="M3 13l8-8 2 2-8 8H3v-2z"/>
                        ) : (
                          <path d="M2 4a2 2 0 012-2h8a2 2 0 012 2v8a2 2 0 01-2 2H4a2 2 0 01-2-2V4zM4 8h8M6 4v8"/>
                        )}
                      </svg>
                      <span>
                        {clienteFormMode === 'create' ? 'Nueva Persona' :
                         clienteFormMode === 'edit' ? 'Editar Interlocutor Comercial' :
                         'Ver Persona'}
                      </span>
                    </button>
                  )}
                </div>

                {/* Botón de acción solo visible en Dashboard y Lista */}
                {(clienteView === 'dashboard' || clienteView === 'list') && (
                  <></>
                )}
              </div>
            </div>

            {/* Contenido del módulo */}
            {clienteView === 'dashboard' ? (
              <ClientesDashboard
                clientes={clientesDB}
                onNew={handleNewCliente}
                onEdit={handleEditCliente}
                onView={handleViewCliente}
                onClientesChange={setClientes}
              />
            ) : clienteView === 'list' ? (
              <ClientesList
                clientes={clientesDB}
                loading={loadingClientes}
                error={errorClientes}
                warning={warningClientes}
                backendStatus={backendStatusClientes}
                diagnostico={diagnosticoClientes}
                onRefresh={refetchClientes}
                onNew={handleNewCliente}
                onEdit={handleEditCliente}
                onView={handleViewCliente}
              />
            ) : clienteView === 'form' ? (
              <AltaClienteDefault
                mode={clienteFormMode === 'create' ? 'nuevo' : clienteFormMode === 'edit' ? 'editar' : 'ver'}
                cliente={selectedCliente}
                onBack={handleCancel}
                onSave={handleSaveCliente}
                onNavigateToCotizacion={handleNavigateToCotizacion}
                onNavigateToSolicitud={handleNavigateToSolicitud}
              />
            ) : (
              <ClienteDireccionForm
                onBack={handleCancel}
              />
            )}
          </>
        ) : moduloActivo === 'prospectos' ? (
          <>
            {/* Subnavegación interna del módulo Prospectos */}
            <div className="bg-gray-100 border-b border-gray-300">
              <div className="px-6 py-3 flex items-center justify-between">
                <div className="flex items-center gap-4">
                  <button
                    onClick={() => setProspectoView('dashboard')}
                    className={`flex items-center gap-2 px-3 py-1.5 rounded text-sm transition-colors ${
                      prospectoView === 'dashboard'
                        ? 'tab-active'
                        : 'tab-inactive'
                    }`}
                    title="Dashboard de Tipos Interlocutor"
                  >
                    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
                      <path d="M2 8l6-5 6 5v6a1 1 0 01-1 1H3a1 1 0 01-1-1z"/>
                      <path d="M6 14v-5h4v5"/>
                    </svg>
                    <span>Inicio</span>
                  </button>
                  <button
                    onClick={() => setProspectoView('list')}
                    className={`flex items-center gap-2 px-3 py-1.5 rounded text-sm transition-colors ${
                      prospectoView === 'list'
                        ? 'tab-active'
                        : 'tab-inactive'
                    }`}
                  >
                    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
                      <path d="M3 3h10M3 8h10M3 13h10"/>
                    </svg>
                    <span>Lista de Tipos Interlocutor</span>
                  </button>
                  
                  {/* Tab dinámico que muestra el modo actual */}
                  {prospectoView === 'form' && (
                    <button
                      className="flex items-center gap-2 px-3 py-1.5 rounded text-sm transition-colors tab-active"
                    >
                      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
                        {prospectoFormMode === 'create' ? (
                          <path d="M8 3v10M3 8h10"/>
                        ) : prospectoFormMode === 'edit' ? (
                          <path d="M3 13l8-8 2 2-8 8H3v-2z"/>
                        ) : (
                          <path d="M2 4a2 2 0 012-2h8a2 2 0 012 2v8a2 2 0 01-2 2H4a2 2 0 01-2-2V4zM4 8h8M6 4v8"/>
                        )}
                      </svg>
                      <span>
                        {prospectoFormMode === 'create' ? 'Nuevo Tipo Interlocutor' : 
                         prospectoFormMode === 'edit' ? 'Editar Tipo Interlocutor' : 
                         'Ver Tipo Interlocutor'}
                      </span>
                    </button>
                  )}
                </div>
                
                {/* Botón de acción solo visible en Dashboard y Lista */}
                {(prospectoView === 'dashboard' || prospectoView === 'list') && (
                  <></>
                )}
              </div>
            </div>

            {/* Contenido del módulo */}
            {prospectoView === 'dashboard' ? (
              <ProspectosDashboard
                prospectos={prospectosFiltered}
                onNew={handleNewProspecto}
                onEdit={handleEditProspecto}
                onView={handleViewProspecto}
                onProspectosChange={setProspectos}
              />
            ) : prospectoView === 'list' ? (
              <ProspectosList
                prospectos={prospectosFiltered}
                onNew={handleNewProspecto}
                onEdit={handleEditProspecto}
                onView={handleViewProspecto}
                onProspectosChange={setProspectos}
                loading={loadingProspectos}
                error={errorProspectos}
                onRefetch={refetchProspectos}
                queryMethod={prospectosQueryMethod}
              />
            ) : (
              <ProspectoForm
                mode={prospectoFormMode}
                prospecto={selectedProspecto}
                onSave={handleSaveProspecto}
                onBack={handleCancel}
                onCalificarLead={handleCalificarLead}
              />
            )}
          </>
        ) : moduloActivo === 'oportunidades' ? (
          <OportunidadesModule
            leadParaOportunidad={leadParaOportunidad}
            onLeadParaOportunidadConsumido={() => setLeadParaOportunidad(null)}
            onNavigateToSolicitud={handleNavigateToSolicitud}
            onCrearSolicitudDesdeOportunidad={handleCrearSolicitudDesdeCotizacion}
            oportunidadDeepLinkId={oportunidadDeepLinkId}
            onOportunidadDeepLinkConsumido={() => setOportunidadDeepLinkId(null)}
          />
        ) : moduloActivo === 'cotizaciones' ? (
          <CotizacionesModule
            deepLinkCotizacionId={cotizacionDeepLink?.id}
            deepLinkLinea={cotizacionDeepLink?.linea}
            onDeepLinkConsumed={() => setCotizacionDeepLink(null)}
            onCrearSolicitudDesdeCotizacion={handleCrearSolicitudDesdeCotizacion}
          />
        ) : moduloActivo === 'solicitudes-creditos' ? (
          <>
            {/* Subnavegación interna del módulo Solicitudes */}
            <div className="bg-gray-100 border-b border-gray-300">
              <div className="px-6 py-3 flex items-center gap-4">
                <button
                  onClick={() => setSolicitudView('dashboard')}
                  className={`flex items-center gap-2 px-3 py-1.5 rounded text-sm transition-colors ${
                    solicitudView === 'dashboard' ? 'tab-active' : 'tab-inactive'
                  }`}
                  title="Dashboard de Solicitudes"
                >
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
                    <path d="M2 8l6-5 6 5v6a1 1 0 01-1 1H3a1 1 0 01-1-1z"/>
                    <path d="M6 14v-5h4v5"/>
                  </svg>
                  <span>Inicio</span>
                </button>
                <button
                  onClick={() => setSolicitudView('list')}
                  className={`flex items-center gap-2 px-3 py-1.5 rounded text-sm transition-colors ${
                    solicitudView === 'list' ? 'tab-active' : 'tab-inactive'
                  }`}
                >
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
                    <path d="M3 3h10M3 8h10M3 13h10"/>
                  </svg>
                  <span>Lista de Solicitudes</span>
                </button>
              </div>
            </div>

            {/* Contenido del módulo */}
            {solicitudView === 'dashboard' ? (
              <SolicitudesDashboard
                solicitudes={SOLICITUDES_LISTA}
                onGoToList={() => setSolicitudView('list')}
              />
            ) : (
              <SolicitudCreditoList
                cotizacionParaSolicitud={cotizacionParaSolicitud}
                onCotizacionConsumed={() => setCotizacionParaSolicitud(null)}
                solicitudDeepLink={solicitudDeepLink}
                onSolicitudDeepLinkConsumed={() => setSolicitudDeepLink(null)}
                onBackToCliente={() => {
                  setCurrentModule('clientes');
                  setSolicitudView('dashboard');
                }}
                onBackToOportunidad={(oportunidadId) => {
                  setOportunidadDeepLinkId(oportunidadId);
                  setCurrentModule('oportunidades');
                  setSolicitudView('dashboard');
                }}
              />
            )}
          </>
        ) : moduloActivo === 'solicitudes-activacion' ? (
          <>
            {/* Subnavegación interna del módulo Solicitudes de Activación */}
            <div className="bg-gray-100 border-b border-gray-300">
              <div className="px-6 py-3 flex items-center gap-4">
                <button
                  onClick={() => setSolicitudActivacionView('dashboard')}
                  className={`flex items-center gap-2 px-3 py-1.5 rounded text-sm transition-colors ${
                    solicitudActivacionView === 'dashboard' ? 'tab-active' : 'tab-inactive'
                  }`}
                  title="Dashboard de Solicitudes de Activación"
                >
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
                    <path d="M2 8l6-5 6 5v6a1 1 0 01-1 1H3a1 1 0 01-1-1z"/>
                    <path d="M6 14v-5h4v5"/>
                  </svg>
                  <span>Inicio</span>
                </button>
                <button
                  onClick={() => setSolicitudActivacionView('list')}
                  className={`flex items-center gap-2 px-3 py-1.5 rounded text-sm transition-colors ${
                    solicitudActivacionView === 'list' ? 'tab-active' : 'tab-inactive'
                  }`}
                >
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
                    <path d="M3 3h10M3 8h10M3 13h10"/>
                  </svg>
                  <span>Lista de Solicitudes</span>
                </button>
              </div>
            </div>

            {/* Contenido del módulo */}
            {solicitudActivacionView === 'dashboard' ? (
              <SolicitudActivacionDashboard
                solicitudes={solicitudesActivacionDB}
                loading={loadingSolicActivacion}
                onGoToList={() => setSolicitudActivacionView('list')}
              />
            ) : (
              <SolicitudActivacionList />
            )}
          </>
        ) : moduloActivo === 'originacion' ? (
          <OriginacionModule />
        ) : moduloActivo === 'creditos' ? (
          <CreditosModule />
        ) : moduloActivo === 'inversiones' ? (
          <InversionesModule />
        ) : moduloActivo === 'cuentas-ahorro' ? (
          <CuentasAhorroModule />
        ) : moduloActivo === 'avisos-vencimiento' ? (
          <AvisosVencimientoModule />
        ) : moduloActivo === 'pld' ? (
          <>
            {pldView === 'home' ? (
              <PLDHome onNavigate={(screen) => {
                if (screen === 'KYC') {
                  setPLDView('kyc');
                } else if (screen === 'Perfil Transaccional') {
                  setPLDView('perfil-transaccional');
                } else if (screen === 'Calificación Riesgo') {
                  setPLDView('calificacion-riesgo');
                } else if (screen === 'Alertas PLD') {
                  setPLDView('alertas-pld');
                } else if (screen === 'Alertas Internas') {
                  setPLDView('alertas-internas');
                } else if (screen === 'Parámetros PLD') {
                  setPLDView('parametros');
                } else if (screen === 'Catálogos PLD') {
                  setPLDView('catalogos');
                } else if (screen === 'Reportes CNBV') {
                  setPLDView('reportes-cnbv');
                }
              }} />
            ) : pldView === 'kyc' ? (
              <PLDKYCInfo onBack={() => setPLDView('home')} />
            ) : pldView === 'perfil-transaccional' ? (
              <PLDPerfilTransaccional mode="editar" onBack={() => setPLDView('home')} />
            ) : pldView === 'calificacion-riesgo' ? (
              <PLDCalificacionRiesgo onBack={() => setPLDView('home')} />
            ) : pldView === 'alertas-pld' ? (
              <PLDAlertasPLD onBack={() => setPLDView('home')} />
            ) : pldView === 'alertas-internas' ? (
              <PLDAlertasInternas onBack={() => setPLDView('home')} />
            ) : pldView === 'parametros' ? (
              <PLDParametros onBack={() => setPLDView('home')} />
            ) : pldView === 'catalogos' ? (
              <PLDCatalogos onBack={() => setPLDView('home')} />
            ) : pldView === 'reportes-cnbv' ? (
              <PLDReportesCNBV onBack={() => setPLDView('home')} />
            ) : null}
          </>
        ) : moduloActivo === 'configuracion' ? (
          <ConfiguracionModule />
        ) : moduloActivo === 'pagos-referenciados' ? (
          <PagosReferenciadosModule />
        ) : moduloActivo === 'casos-cobranza' ? (
          <CasosCobranzaModule />
        ) : moduloActivo === 'cobranza' ? (
          <CobranzaModule />
        ) : moduloActivo === 'banca-2o-piso' ? (
          <Banca2oPisoModule />
        ) : moduloActivo === 'cartera-credito' ? (
          <CarteraModule abrirCreditoId={creditoCarteraDeepLink} onCreditoAbierto={() => setCreditoCarteraDeepLink(null)} />
        ) : moduloActivo === 'cartera-credito-individual' ? (
          // Clon de Cartera de Crédito 2º Piso fijo a la sublínea Crédito Individual.
          <CarteraList sublineaFija="Crédito Individual" etiqueta="Cartera Crédito Individual" />
        ) : moduloActivo === 'cartera-arrendamiento' ? (
          <CarteraArrendamientoList />
        ) : moduloActivo === 'cartera-inversion' ? (
          <AportacionesModule />
        ) : moduloActivo === 'cartera-ahorro' ? (
          <AportacionesModule />
        ) : moduloActivo === 'ejec-reportes' ? (
          <EjecReportesModule />
        ) : moduloActivo === 'polizas-contables' ? (
          <PolizasContablesModule />
        ) : moduloActivo === 'cierre-diario' ? (
          <CierreDiarioModule />
        ) : moduloActivo === 'gestion-riesgos' ? (
          <GestionRiesgosModule />
        ) : moduloActivo === 'une' ? (
          <UNEHome />
        ) : (
          <div className="p-8 text-center text-gray-500">
            Módulo en desarrollo
          </div>
        )}
        </Suspense>
        </LimiteCargaModulo>
      </main>

      <Toaster position="top-right" />
    </div>
  );
}

export default function AppWithTheme() {
  return (
    <ThemeProvider>
      <App />
    </ThemeProvider>
  );
}