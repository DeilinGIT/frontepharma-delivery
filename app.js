(() => {
  "use strict";

  const CONFIG = window.APP_CONFIG || {
    APP_NAME: "Frontepharma Delivery",
    MAP_CENTER: [19.5499, -71.7083],
    MAP_ZOOM: 14,
    MAP_MAX_ZOOM: 16,
    PMTILES_URL: "./maps/dajabon.pmtiles",
    MAP_CACHE_NAME: "frontepharma-map-v1",
    TURNOS: {
      "Mañana": ["Mensajero 1", "Mensajero 2"],
      "Tarde": ["Mensajero 3", "Mensajero 4"]
    }
  };

  const STORAGE_KEYS = {
    LAST_EMAIL: "ultimo_correo",
    ACTIVE_SHIFT: "turno_activo",
    MAP_LAYER: "frontepharma_capa_mapa",
    LAST_TURNO: "frontepharma_ultimo_turno",
    LAST_MENSAJERO: "frontepharma_ultimo_mensajero"
  };

  const TRACKING_MIN_INTERVAL_MS = 10_000; // Máximo 1 envío cada 10 s
  const TRACKING_MIN_DISTANCE_M = 15; // Solo si se movió > 15 m
  const TRACKING_MAX_HEARTBEAT_MS = 60_000; // O si pasaron 60 s
  const COURIER_STALE_MS = 120_000; // > 2 min sin actualizar = "sin señal"
  const IDLE_REMINDER_MS = 30 * 60 * 1000; // 30 min sin entregas pendientes
  const UNDO_WINDOW_MS = 6_000; // 6 s para deshacer "Entregado"
  const GPS_LOW_ACCURACY_M = 50; // Aviso no bloqueante si precisión > 50 m
  const COURIER_MAP_MIN_ZOOM = 12; // Rango razonable para la zona de Dajabón
  const COURIER_MAP_MAX_ZOOM = 20; // Overzoom vectorial nítido sobre PMTiles nativo (z15)
  const COURIER_STREET_ZOOM = 18; // Nivel de calle al tocar entrega, abrir Agregar ubicación o Centrar en mí
  const NAV_MIN_SPEED_FOR_GPS_HEADING_MS = 1.0; // Velocidad mínima (~1 m/s) para fiar coords.heading
  const NAV_CAMERA_MIN_INTERVAL_MS = 500; // Máx. ~2 actualizaciones/s de centrado y rotación
  const NAV_CAMERA_MIN_MOVE_M = 3; // Evita micro-movimientos innecesarios estando quieto
  const NAV_CAMERA_MIN_ROTATE_DEG = 2.5; // Evita rotar por micro-ruido del sensor
  const NAV_COMPASS_SMOOTH_ALPHA = 0.22; // Suavizado de brújula
  const NAV_GPS_HEADING_SMOOTH_ALPHA = 0.42; // Suavizado de coords.heading en movimiento
  const NAV_HEADING_DEADBAND_DEG = 1.5; // Banda muerta para eliminar temblor en la flecha
  const NAV_GPS_HEADING_FRESH_MS = 4_000; // Ventana en que se prioriza rumbo GPS en movimiento
  const DAJABON_BOUNDS = {
    minLat: 19.20,
    maxLat: 19.85,
    minLng: -72.00,
    maxLng: -71.30
  };

  const $ = (id) => document.getElementById(id);

  const state = {
    sb: null,
    userId: null,
    role: null, // "farmacia" | "mensajero"
    courierName: "",
    courierTurno: "",
    pharmacyTab: "logistica", // "logistica" | "clientes"
    logisticsSubView: "main", // "main" | "dispatch"
    clients: [],
    addresses: [],
    addressesByClient: new Map(),
    courierLocations: new Map(),
    courierMarkers: new Map(),
    markersById: new Map(),

    // Mapa principal (compartido por Logística y Mensajero, creado vía MapKit)
    mainMapCtrl: null,
    mainMapRole: null,
    map: null,
    markersLayer: null,
    previewLayer: null,
    courierMarkersLayer: null,
    courierSelfMarker: null,
    courierSelfAccuracyCircle: null,
    dispatchPicker: null,

    // Estado Logística
    selectedCourierFilter: null,
    pharmacyTickTimer: null,
    dispatchClientId: null,
    dispatchIsReassign: false,
    dispatchSelection: "", // "addr:<id>" | "no_location" | "custom_once" | "custom_save"
    dispatchPagoMetodo: null, // "efectivo" | "tarjeta" | "transferencia" | null
    orderSearchQuery: "",

    // Estado Pestaña Clientes + Modal
    clientsSearchQuery: "",
    modalOpen: false,
    modalClientId: null, // null = crear cliente, uuid = editar cliente
    modalDraftAddresses: [], // solo en modo crear cliente
    modalEditingAddrId: null,
    modalMapCtrl: null,
    modalAddrMarkersLayer: null,
    modalPicker: null,

    // Realtime & PWA & Offline Mensajero
    channel: null,
    deferredInstallPrompt: null,
    waitingSw: null,
    hasFittedCourierOnce: false,
    offlineQueueIds: new Set(),
    offlineLocationQueueIds: new Set(),
    offlineLocationQueueCount: 0,
    offlineQueueCount: 0,
    pendingUndoMap: new Map(), // mensajero: cliente_id -> { client, info, timerId, toastEl, queuedOffline }
    pharmacyPendingUndoMap: new Map(), // farmacia: cliente_id -> { client, timerId, toastEl }
    inFlightDeliveries: new Set(),
    cashEntries: [], // efectivo cobrado en el turno actual (solo local en IndexedDB)
    cashModalOpen: false,
    pendingCashResetUndo: null, // { snapshot, timerId, toastEl }
    isSyncing: false,
    isFlushingQueue: false,
    queueRetryTimer: null,
    lastSyncAt: null,
    mapDownloadInProgress: false,
    offlineMapDownloaded: false,
    offlineMapSizeLabel: "3.1 MB",
    offlineMapSizeChecked: false,
    addLocModal: {
      open: false,
      clientId: null,
      direccionId: null,
      mapCtrl: null,
      marker: null,
      accuracyCircle: null,
      coords: null,
      precisionM: null,
      source: null,
      isFetchingGps: false,
      isSaving: false
    },
    tracking: {
      active: false,
      watchId: null,
      heartbeatTimer: null,
      uiTickTimer: null,
      wakeLock: null,
      lastSentAt: 0,
      lastSentCoords: null,
      lastKnownPos: null,
      lastGeoFixAt: 0,
      isSending: false,
      idleSince: null,
      idleDismissed: false
    },
    nav: {
      mode: "libre", // "libre" | "seguir" | "rumbo"
      lastActiveMode: null, // último modo activo para el botón "Recentrar"
      showRecenter: false,
      followPaused: false, // pausado temporalmente al tocar/arrastrar el mapa en Seguir/Rumbo
      autoRecenterTimer: null,
      isUserInteractingWithMap: false,
      localWatchId: null,
      compassListening: false,
      compassPermission: "unknown", // "unknown" | "granted" | "denied" | "unsupported"
      hasAbsoluteOrientation: false,
      compassHeading: null,
      lastGpsHeading: null,
      lastGpsHeadingAt: 0,
      smoothedHeading: null, // 0..360 geográfico (0 = Norte)
      arrowDisplayAngle: null, // ángulo continuo para evitar saltos 359° <-> 0° en CSS
      lastCameraUpdateAt: 0,
      cameraThrottleTimer: null,
      isProgrammaticBearingCall: false,
      programmaticRotateUntil: 0,
      userMultiTouchActive: false,
      touchCleanup: null
    }
  };

  // =============================================================
  // UTILIDADES SEGURAS (100% textContent, SIN INYECCIÓN HTML)
  // =============================================================

  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null) continue;
      if (key === "className") {
        node.className = value;
      } else if (key === "textContent") {
        node.textContent = value;
      } else if (key === "dataset") {
        Object.assign(node.dataset, value);
      } else if (key.startsWith("on") && typeof value === "function") {
        node.addEventListener(key.slice(2).toLowerCase(), value);
      } else if (key in node && key !== "href" && key !== "target" && key !== "rel") {
        node[key] = value;
      } else {
        node.setAttribute(key, String(value));
      }
    }
    for (const child of children) {
      if (child === undefined || child === null || child === false) continue;
      node.append(typeof child === "string" ? document.createTextNode(child) : child);
    }
    return node;
  }

  function showToast(message, type = "info", durationMs = 3200) {
    const container = $("toast-container");
    if (!container) return;
    const toast = el("div", {
      className: `toast${type === "error" ? " error" : type === "success" ? " success" : ""}`,
      textContent: message
    });
    container.append(toast);
    window.setTimeout(() => toast.remove(), durationMs);
  }

  function formatSupabaseError(fallback, error) {
    if (!error) return fallback;
    const parts = [error.code, error.message].filter(Boolean);
    return parts.length ? `${fallback} (${parts.join(": ")})` : fallback;
  }

  function sanitizePhoneForTel(phone) {
    return String(phone || "").replace(/[^\d+]/g, "");
  }

  // =============================================================
  // HELPERS DE PAGO (RD$, NULL-SAFE, 100% textContent)
  // =============================================================

  const VALID_PAYMENT_METHODS = new Set(["efectivo", "tarjeta", "transferencia"]);

  const EMPTY_PAYMENT_FIELDS = Object.freeze({
    pago_metodo: null,
    pago_total: null,
    pago_efectivo_recibido: null,
    pago_transferencia_confirmada: null
  });

  function toValidMoneyOrNull(val) {
    if (val === null || val === undefined || val === "") return null;
    const num = Number(val);
    if (!Number.isFinite(num) || num < 0) return null;
    return Math.round(num * 100) / 100;
  }

  function parseDOPInput(raw) {
    const text = String(raw ?? "").trim();
    if (!text) return { value: null, error: null };
    const cleaned = text.replace(/RD\$/gi, "").replace(/[\s,]/g, "");
    if (!cleaned) return { value: null, error: null };
    if (!/^-?\d+(\.\d{1,2})?$/.test(cleaned)) {
      return { value: null, error: "Ingresa un monto numérico válido (ej. 850 o 1,250)." };
    }
    const num = Number(cleaned);
    if (!Number.isFinite(num) || num < 0) {
      return { value: null, error: "El monto no puede ser negativo." };
    }
    return { value: Math.round(num * 100) / 100, error: null };
  }

  function formatDOPNumber(num) {
    const n = toValidMoneyOrNull(num);
    if (n === null) return "";
    const hasDecimals = Math.abs(n - Math.round(n)) > 0.001;
    return n.toLocaleString("en-US", {
      minimumFractionDigits: hasDecimals ? 2 : 0,
      maximumFractionDigits: 2
    });
  }

  function formatDOP(num) {
    const formatted = formatDOPNumber(num);
    return formatted ? `RD$ ${formatted}` : "";
  }

  function buildPaymentSummaryElement(client) {
    if (!client) return null;
    const rawMethod = typeof client.pago_metodo === "string" ? client.pago_metodo.trim().toLowerCase() : "";
    const metodo = VALID_PAYMENT_METHODS.has(rawMethod) ? rawMethod : null;
    const total = toValidMoneyOrNull(client.pago_total);
    const recibido =
      metodo === "efectivo" ? toValidMoneyOrNull(client.pago_efectivo_recibido) : null;

    if (!metodo && total === null && recibido === null) {
      return null;
    }

    let summaryText = "";
    let isWarn = false;

    if (metodo === "efectivo") {
      if (total !== null && recibido !== null) {
        const diff = Math.round((recibido - total) * 100) / 100;
        if (diff > 0) {
          summaryText = `💵 Cobrar ${formatDOP(total)} · Devuelta de ${formatDOP(recibido)} (${formatDOP(diff)})`;
        } else if (diff === 0) {
          summaryText = `💵 Cobrar ${formatDOP(total)} · Sin Devuelta`;
        } else {
          isWarn = true;
          summaryText = `💵 Cobrar ${formatDOP(total)} · Devuelta de ${formatDOP(recibido)} (faltan ${formatDOP(Math.abs(diff))})`;
        }
      } else if (total !== null) {
        summaryText = `💵 Efectivo: cobrar ${formatDOP(total)}`;
      } else if (recibido !== null) {
        summaryText = `💵 Efectivo · Devuelta de ${formatDOP(recibido)}`;
      } else {
        summaryText = "💵 Efectivo";
      }
    } else if (metodo === "tarjeta") {
      summaryText = total !== null ? `💳 Tarjeta: cobrar ${formatDOP(total)}` : "💳 Tarjeta";
    } else if (metodo === "transferencia") {
      summaryText =
        total !== null ? `🏦 Transferencia: ${formatDOP(total)}` : "🏦 Transferencia";
    } else if (total !== null) {
      summaryText = `Total: ${formatDOP(total)}`;
    }

    if (!summaryText) return null;

    const wrap = el(
      "div",
      { className: "payment-summary-wrap" },
      el("span", {
        className: `payment-summary-line${isWarn ? " is-warn" : ""}`,
        textContent: summaryText
      })
    );

    if (metodo === "transferencia") {
      const confirmed = client.pago_transferencia_confirmada === true;
      wrap.append(
        el("span", {
          className: `payment-transfer-badge ${confirmed ? "is-confirmed" : "is-pending"}`,
          textContent: confirmed ? "confirmada ✓" : "no entregar hasta confirmar"
        })
      );
    }

    return wrap;
  }

  function formatBytesMB(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  function haversineMeters(lat1, lng1, lat2, lng2) {
    const R = 6371000;
    const toRad = (deg) => (deg * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function formatTimeAgo(dateInput) {
    if (!dateInput) return "sin señal";
    const ts = typeof dateInput === "number" ? dateInput : Date.parse(dateInput);
    if (!Number.isFinite(ts)) return "sin señal";
    const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (sec < 5) return "ahora mismo";
    if (sec < 60) return `hace ${sec} s`;
    const min = Math.floor(sec / 60);
    if (min < 60) return `hace ${min} min`;
    const hrs = Math.floor(min / 60);
    return `hace ${hrs} h`;
  }

  function getCourierLiveStatus(loc) {
    if (!loc || !loc.activo) {
      return {
        status: "offline",
        label: "Desconectado",
        timeText: loc?.actualizado_en ? formatTimeAgo(loc.actualizado_en) : "Sin actividad"
      };
    }
    const ts = Date.parse(loc.actualizado_en);
    const ageMs = Number.isFinite(ts) ? Math.max(0, Date.now() - ts) : Infinity;
    if (ageMs > COURIER_STALE_MS) {
      return { status: "stale", label: "Sin señal", timeText: formatTimeAgo(ts) };
    }
    return { status: "online", label: "En línea", timeText: formatTimeAgo(ts) };
  }

  function hasValidEnv() {
    if (window.__ENV_MISSING__ || !window.ENV) return false;
    const url = String(window.ENV.SUPABASE_URL || "").trim();
    const key = String(window.ENV.SUPABASE_ANON_KEY || "").trim();
    if (!url || !key) return false;
    if (!/^https?:\/\//i.test(url)) return false;
    if (url.includes("TU-PROYECTO") || key.includes("PEGA_AQUI")) return false;
    return true;
  }

  function getMapCacheName() {
    return CONFIG.MAP_CACHE_NAME || "frontepharma-map-v1";
  }

  function isLikelyNetworkError(error) {
    if (!navigator.onLine) return true;
    const msg = String(error?.message || error || "").toLowerCase();
    return (
      msg.includes("failed to fetch") ||
      msg.includes("networkerror") ||
      msg.includes("network request failed") ||
      msg.includes("load failed") ||
      msg.includes("err_internet_disconnected")
    );
  }

  // =============================================================
  // HELPERS DE CLIENTES, DIRECCIONES Y DESTINOS
  // =============================================================

  function hasCoords(lat, lng) {
    if (
      lat === null ||
      lat === undefined ||
      lat === "" ||
      lng === null ||
      lng === undefined ||
      lng === ""
    ) {
      return false;
    }
    return window.MapKit.isValidCoords(Number(lat), Number(lng));
  }

  function isWithinDajabonBounds(lat, lng) {
    if (!hasCoords(lat, lng)) return false;
    const nLat = Number(lat);
    const nLng = Number(lng);
    return (
      nLat >= DAJABON_BOUNDS.minLat &&
      nLat <= DAJABON_BOUNDS.maxLat &&
      nLng >= DAJABON_BOUNDS.minLng &&
      nLng <= DAJABON_BOUNDS.maxLng
    );
  }

  function deliveryCoordsMatch(latA, lngA, latB, lngB) {
    const aHas = hasCoords(latA, lngA);
    const bHas = hasCoords(latB, lngB);
    if (!aHas && !bHas) return true;
    if (aHas !== bHas) return false;
    return window.MapKit.coordsMatch(Number(latA), Number(lngA), Number(latB), Number(lngB));
  }

  function isCourierUnverifiedAddress(addr) {
    return Boolean(
      addr &&
        hasCoords(addr.lat, addr.lng) &&
        addr.ubicacion_origen === "mensajero" &&
        addr.ubicacion_verificada === false
    );
  }

  function getClientById(clientId) {
    return state.clients.find((c) => c.id === clientId) || null;
  }

  function getClientAddresses(clientId) {
    return state.addressesByClient.get(clientId) || [];
  }

  function getPrincipalAddress(client) {
    const list = getClientAddresses(client.id);
    const found = list.find((a) => a.principal) || list[0];
    if (found) return found;
    return {
      id: null,
      cliente_id: client.id,
      etiqueta: "Casa",
      referencia: client.referencia || "",
      lat: hasCoords(client.lat, client.lng) ? Number(client.lat) : null,
      lng: hasCoords(client.lat, client.lng) ? Number(client.lng) : null,
      principal: true,
      ubicacion_origen: "farmacia",
      ubicacion_verificada: true,
      precision_m: null
    };
  }

  function getActiveDeliveryInfo(client) {
    const principal = getPrincipalAddress(client);
    const hasExplicitDestLabel =
      client.destino_etiqueta !== null &&
      client.destino_etiqueta !== undefined &&
      String(client.destino_etiqueta).trim() !== "";
    const hasDestCoords = hasCoords(client.destino_lat, client.destino_lng);
    const hasPrincipalCoords = hasCoords(principal.lat, principal.lng);

    let hasLocation = false;
    let lat = null;
    let lng = null;

    if (hasDestCoords) {
      hasLocation = true;
      lat = Number(client.destino_lat);
      lng = Number(client.destino_lng);
    } else if (!hasExplicitDestLabel && hasPrincipalCoords) {
      // Compatibilidad con entregas antiguas sin columnas destino_* pobladas
      hasLocation = true;
      lat = Number(principal.lat);
      lng = Number(principal.lng);
    }

    const etiqueta = (client.destino_etiqueta || principal.etiqueta || "Casa").trim();
    const referencia =
      client.destino_referencia !== null && client.destino_referencia !== undefined
        ? client.destino_referencia
        : principal.referencia || client.referencia || "";

    const sameCoords =
      hasLocation && hasPrincipalCoords
        ? window.MapKit.coordsMatch(lat, lng, Number(principal.lat), Number(principal.lng))
        : false;
    const normDestLabel = etiqueta.toLowerCase();
    const normPrincipalLabel = (principal.etiqueta || "Casa").trim().toLowerCase();
    const isDifferent =
      hasLocation &&
      hasPrincipalCoords &&
      (!sameCoords || (hasExplicitDestLabel && normDestLabel !== normPrincipalLabel));

    return { hasLocation, lat, lng, etiqueta, referencia, isDifferent, principal };
  }

  function findTargetUnlocatedAddressId(client) {
    const list = getClientAddresses(client.id).filter(
      (a) =>
        a &&
        a.id &&
        !String(a.id).startsWith("offline-") &&
        !hasCoords(a.lat, a.lng)
    );
    if (!list.length) return null;

    const targetLabel = String(client.destino_etiqueta || "").trim().toLowerCase();
    const byLabel = targetLabel
      ? list.find((a) => String(a.etiqueta || "").trim().toLowerCase() === targetLabel)
      : null;
    if (byLabel) return byLabel.id;

    const principal = list.find((a) => a.principal);
    return (principal || list[0]).id;
  }

  // =============================================================
  // MAPA PRINCIPAL (COMPARTIDO POR LOGÍSTICA Y MENSAJERO VÍA MapKit)
  // =============================================================

  let centerMapBtnWired = false;

  function readPreferredMapLayer() {
    try {
      const saved = localStorage.getItem(STORAGE_KEYS.MAP_LAYER);
      return saved === "satellite" ? "satellite" : "map";
    } catch {
      return "map";
    }
  }

  function savePreferredMapLayer(mode) {
    try {
      localStorage.setItem(STORAGE_KEYS.MAP_LAYER, mode === "satellite" ? "satellite" : "map");
    } catch {
      // Ignorar si localStorage no está disponible
    }
  }

  function isMapRotated(mapCtrl) {
    if (!mapCtrl) return false;
    const bearing = Number(mapCtrl.getBearing?.() || 0);
    if (!Number.isFinite(bearing)) return false;
    const norm = ((bearing % 360) + 360) % 360;
    const delta = Math.min(norm, 360 - norm);
    return delta >= 1;
  }

  function updateCompassButton(btnEl, mapCtrl) {
    if (!btnEl) return;
    if (!mapCtrl || !isMapRotated(mapCtrl)) {
      btnEl.classList.add("hidden");
      return;
    }
    const bearing = Number(mapCtrl.getBearing?.() || 0);
    btnEl.classList.remove("hidden");
    const needle = btnEl.querySelector(".compass-needle");
    if (needle) {
      needle.style.transform = `rotate(${bearing}deg)`;
    }
  }

  function updateLayerToggleButton(btnEl, labelEl, mapCtrl) {
    if (!btnEl || !labelEl) return;
    if (!navigator.onLine) {
      btnEl.disabled = true;
      btnEl.classList.remove("is-satellite-active");
      labelEl.textContent = "Satélite requiere internet";
      btnEl.title = "Satélite requiere internet";
      return;
    }
    if (!window.MapKit.hasArcgisApiKey()) {
      btnEl.disabled = true;
      btnEl.classList.remove("is-satellite-active");
      labelEl.textContent = "Satélite (sin clave API)";
      btnEl.title = "Configura ARCGIS_API_KEY en el entorno para usar la vista satelital";
      return;
    }

    btnEl.disabled = false;
    const isSat = mapCtrl?.getLayerMode?.() === "satellite";
    btnEl.classList.toggle("is-satellite-active", isSat);
    labelEl.textContent = isSat ? "Mapa" : "Satélite";
    btnEl.title = isSat ? "Cambiar a mapa normal" : "Cambiar a vista satelital";
  }

  function updateAllCourierMapControlStates() {
    if (state.role !== "mensajero") return;
    updateLayerToggleButton($("btn-courier-layer-toggle"), $("courier-layer-label"), state.mainMapCtrl);
    updateCompassButton($("btn-courier-compass"), state.mainMapCtrl);
    if (state.addLocModal.open && state.addLocModal.mapCtrl) {
      updateLayerToggleButton(
        $("btn-add-loc-layer-toggle"),
        $("add-loc-layer-label"),
        state.addLocModal.mapCtrl
      );
      updateCompassButton($("btn-add-loc-compass"), state.addLocModal.mapCtrl);
    }
  }

  function toggleCourierLayerMode(sourceCtrl) {
    if (state.role !== "mensajero" || !sourceCtrl) return;
    if (!navigator.onLine) {
      updateAllCourierMapControlStates();
      showToast("Satélite requiere internet.", "info", 2400);
      return;
    }
    if (!window.MapKit.hasArcgisApiKey()) {
      updateAllCourierMapControlStates();
      showToast("Falta configurar ARCGIS_API_KEY para la vista satelital.", "error", 3600);
      return;
    }

    const nextMode = sourceCtrl.getLayerMode() === "satellite" ? "map" : "satellite";
    savePreferredMapLayer(nextMode);
    if (state.mainMapCtrl && state.mainMapRole === "mensajero") {
      state.mainMapCtrl.setLayerMode(nextMode);
    }
    if (state.addLocModal.open && state.addLocModal.mapCtrl) {
      state.addLocModal.mapCtrl.setLayerMode(nextMode);
    }
    updateAllCourierMapControlStates();
  }

  function handleCourierMapsOfflineFallback() {
    if (state.role !== "mensajero") return;
    let fellBack = false;
    if (state.mainMapCtrl?.getLayerMode?.() === "satellite") {
      state.mainMapCtrl.setLayerMode("map");
      fellBack = true;
    }
    if (state.addLocModal.open && state.addLocModal.mapCtrl?.getLayerMode?.() === "satellite") {
      state.addLocModal.mapCtrl.setLayerMode("map");
      fellBack = true;
    }
    updateAllCourierMapControlStates();
    return fellBack;
  }

  function updateCourierZoomButtonsState() {
    if (state.role !== "mensajero" || !state.map) return;
    const zoom = state.map.getZoom();
    const minZoom = state.map.getMinZoom();
    const maxZoom = state.map.getMaxZoom();
    const inBtn = $("btn-courier-zoom-in");
    const outBtn = $("btn-courier-zoom-out");
    if (inBtn) inBtn.disabled = zoom >= maxZoom;
    if (outBtn) outBtn.disabled = zoom <= minZoom;
  }

  function initMainMap() {
    const isCourier = state.role === "mensajero";
    const targetMapRole = isCourier ? "mensajero" : "farmacia";

    if (state.mainMapCtrl && state.mainMapRole === targetMapRole) {
      state.map.invalidateSize();
      if (isCourier) {
        state.mainMapCtrl.resetNorth();
        const preferred = readPreferredMapLayer();
        state.mainMapCtrl.setLayerMode(
          preferred === "satellite" && navigator.onLine && window.MapKit.hasArcgisApiKey()
            ? "satellite"
            : "map"
        );
        updateCourierZoomButtonsState();
        updateAllCourierMapControlStates();
      }
      return;
    }

    if (state.mainMapCtrl) {
      if (typeof state.nav.touchCleanup === "function") {
        state.nav.touchCleanup();
        state.nav.touchCleanup = null;
      }
      clearCourierMarkers();
      clearCourierSelfGpsOnMap();
      state.markersById.clear();
      state.mainMapCtrl.destroy();
      state.mainMapCtrl = null;
      state.map = null;
      state.markersLayer = null;
      state.previewLayer = null;
      state.courierMarkersLayer = null;
    }

    const mapOptions = isCourier
      ? {
          minZoom: COURIER_MAP_MIN_ZOOM,
          maxZoom: COURIER_MAP_MAX_ZOOM,
          zoomSnap: 0.5,
          zoomDelta: 1,
          zoomControl: false,
          touchZoom: true,
          doubleClickZoom: true,
          bounceAtZoomLimits: false,
          rotate: true,
          touchRotate: true
        }
      : {};

    state.mainMapCtrl = window.MapKit.createMapInstance("map", CONFIG, mapOptions);
    state.mainMapRole = targetMapRole;
    state.map = state.mainMapCtrl.map;

    state.markersLayer = L.layerGroup().addTo(state.map);
    state.previewLayer = L.layerGroup().addTo(state.map);
    state.courierMarkersLayer = L.layerGroup().addTo(state.map);

    if (isCourier) {
      state.map.on("zoomend", updateCourierZoomButtonsState);
      state.map.on("dragstart", () => {
        if (state.role === "mensajero" && state.nav.mode !== "libre") {
          state.nav.isUserInteractingWithMap = true;
          pauseFollowTemporarily({ startTimerNow: false });
        }
      });
      state.map.on("dragend", () => {
        state.nav.isUserInteractingWithMap = false;
        if (state.role === "mensajero" && state.nav.mode !== "libre" && state.nav.followPaused) {
          scheduleAutoRecenter();
        }
      });
      state.map.on("popupclose", () => {
        if (state.role === "mensajero" && state.nav.mode !== "libre" && state.nav.followPaused) {
          scheduleAutoRecenter();
        }
      });
      state.map.on("rotate", () => {
        updateCompassButton($("btn-courier-compass"), state.mainMapCtrl);
        updateCourierSelfArrowRotation({ immediate: true });
        const isUserRotate =
          state.nav.userMultiTouchActive ||
          (!state.nav.isProgrammaticBearingCall && Date.now() > state.nav.programmaticRotateUntil);
        if (state.role === "mensajero" && state.nav.mode !== "libre" && isUserRotate) {
          pauseFollowTemporarily({
            startTimerNow: !state.nav.isUserInteractingWithMap && !state.nav.userMultiTouchActive
          });
        }
      });

      const containerEl = state.map.getContainer();
      const onTouchStart = (ev) => {
        if (ev.touches && ev.touches.length >= 2) {
          state.nav.userMultiTouchActive = true;
        }
        if (state.role === "mensajero" && state.nav.mode !== "libre") {
          state.nav.isUserInteractingWithMap = true;
          if (state.nav.followPaused) clearAutoRecenterTimer();
        }
      };
      const onTouchEnd = (ev) => {
        if (!ev.touches || ev.touches.length < 2) {
          state.nav.userMultiTouchActive = false;
        }
        if (!ev.touches || ev.touches.length === 0) {
          state.nav.isUserInteractingWithMap = false;
          if (state.role === "mensajero" && state.nav.mode !== "libre" && state.nav.followPaused) {
            scheduleAutoRecenter();
          }
        }
      };
      const onMouseDown = () => {
        if (state.role === "mensajero" && state.nav.mode !== "libre" && state.nav.followPaused) {
          state.nav.isUserInteractingWithMap = true;
          clearAutoRecenterTimer();
        }
      };
      const onWindowMouseUp = () => {
        if (state.nav.isUserInteractingWithMap) {
          state.nav.isUserInteractingWithMap = false;
          if (state.role === "mensajero" && state.nav.mode !== "libre" && state.nav.followPaused) {
            scheduleAutoRecenter();
          }
        }
      };
      const onWheel = () => {
        if (state.role === "mensajero" && state.nav.mode !== "libre" && state.nav.followPaused) {
          scheduleAutoRecenter();
        }
      };
      containerEl.addEventListener("touchstart", onTouchStart, { passive: true });
      containerEl.addEventListener("touchend", onTouchEnd, { passive: true });
      containerEl.addEventListener("touchcancel", onTouchEnd, { passive: true });
      containerEl.addEventListener("mousedown", onMouseDown, { passive: true });
      containerEl.addEventListener("wheel", onWheel, { passive: true });
      window.addEventListener("mouseup", onWindowMouseUp, { passive: true });
      state.nav.touchCleanup = () => {
        containerEl.removeEventListener("touchstart", onTouchStart);
        containerEl.removeEventListener("touchend", onTouchEnd);
        containerEl.removeEventListener("touchcancel", onTouchEnd);
        containerEl.removeEventListener("mousedown", onMouseDown);
        containerEl.removeEventListener("wheel", onWheel);
        window.removeEventListener("mouseup", onWindowMouseUp);
        state.nav.userMultiTouchActive = false;
        state.nav.isUserInteractingWithMap = false;
      };

      const preferred = readPreferredMapLayer();
      if (preferred === "satellite" && navigator.onLine && window.MapKit.hasArcgisApiKey()) {
        state.mainMapCtrl.setLayerMode("satellite");
      }
      updateCourierZoomButtonsState();
      updateAllCourierMapControlStates();
      updateCourierNavModeUI();
    }

    state.map.on("click", (ev) => {
      if (state.role !== "farmacia" || state.pharmacyTab !== "logistica") return;
      if (state.logisticsSubView !== "dispatch" || !state.dispatchClientId) return;

      if (state.dispatchSelection === "custom_once" || state.dispatchSelection === "custom_save") {
        state.dispatchPicker?.handleMapClick(ev.latlng);
      } else {
        showToast('Para marcar un punto nuevo en el mapa, elige "Otra ubicación".', "info", 2800);
      }
    });

    if (!centerMapBtnWired) {
      $("btn-center-map").addEventListener("click", () => {
        if (state.role === "mensajero" && state.nav.mode !== "libre") {
          detachFollowModeToFree();
        }
        state.map?.setView(CONFIG.MAP_CENTER, CONFIG.MAP_ZOOM);
      });
      centerMapBtnWired = true;
    }
  }

  function clearPreviewLayer() {
    if (state.previewLayer) state.previewLayer.clearLayers();
    if (state.role === "farmacia" && state.logisticsSubView !== "dispatch") {
      state.map?.closePopup();
    }
  }

  function focusCoordsOnMap(lat, lng, markerKey = null) {
    if (!state.map) return;

    if (state.role === "mensajero" && state.nav.mode !== "libre") {
      detachFollowModeToFree();
    }

    const appView = $("app-view");
    if (appView.classList.contains("mobile-mode-list")) {
      setMobileViewMode("split");
    }

    const targetZoom =
      state.role === "mensajero"
        ? COURIER_STREET_ZOOM
        : Math.min(16, CONFIG.MAP_MAX_ZOOM || 16);

    window.setTimeout(() => {
      state.map.invalidateSize();
      state.map.setView([lat, lng], targetZoom);
      if (markerKey) {
        const marker = state.markersById.get(markerKey);
        if (marker) marker.openPopup();
      }
    }, 60);
  }

  // =============================================================
  // DATOS Y REALTIME (SUPABASE) + COPIA OFFLINE DEL MENSAJERO
  // =============================================================

  function setRealtimeStatus(connected) {
    const badge = $("realtime-badge");
    const text = $("realtime-text");
    badge.classList.remove("hidden");
    badge.classList.toggle("offline", !connected);
    text.textContent = connected ? "En vivo" : "Reconectando...";
  }

  async function refreshOfflineQueueState() {
    if (!window.OfflineDB) return { deliveryQueue: [], locQueue: [] };
    try {
      const [deliveryQueue, locQueue] = await Promise.all([
        window.OfflineDB.getQueuedActions(),
        window.OfflineDB.getQueuedLocationActions()
      ]);
      state.offlineQueueIds = new Set(deliveryQueue.map((q) => q.cliente_id));
      state.offlineLocationQueueIds = new Set(locQueue.map((q) => q.cliente_id));
      state.offlineLocationQueueCount = locQueue.length;
      state.offlineQueueCount = deliveryQueue.length + locQueue.length;
      updateCourierSyncBar();
      return { deliveryQueue, locQueue };
    } catch (err) {
      console.warn("No se pudo leer la cola offline:", err);
      return { deliveryQueue: [], locQueue: [] };
    }
  }

  function overlayQueuedLocationsOnState(locQueue) {
    if (!Array.isArray(locQueue) || !locQueue.length) return;
    locQueue.forEach((locItem) => {
      const client = state.clients.find((c) => c.id === locItem.cliente_id);
      if (!client) return;
      if (!hasCoords(client.destino_lat, client.destino_lng) && hasCoords(locItem.lat, locItem.lng)) {
        client.destino_lat = Number(locItem.lat);
        client.destino_lng = Number(locItem.lng);
      }
      const addrs = state.addressesByClient.get(client.id) || [];
      const targetAddr =
        (locItem.direccion_id && addrs.find((a) => a.id === locItem.direccion_id)) ||
        addrs.find((a) => !hasCoords(a.lat, a.lng));
      if (targetAddr && !hasCoords(targetAddr.lat, targetAddr.lng) && hasCoords(locItem.lat, locItem.lng)) {
        targetAddr.lat = Number(locItem.lat);
        targetAddr.lng = Number(locItem.lng);
        targetAddr.ubicacion_origen = "mensajero";
        targetAddr.ubicacion_verificada = false;
        targetAddr.precision_m = locItem.precision_m ?? null;
      }
    });
  }

  function updateCourierSyncBar() {
    if (state.role !== "mensajero") return;
    const bar = $("courier-sync-bar");
    const label = $("courier-sync-label");
    const sub = $("courier-sync-sub");
    if (!bar || !label || !sub) return;

    bar.classList.remove("is-online", "is-offline", "is-syncing");

    const pending = state.offlineQueueCount;
    const pendingSuffix =
      pending > 0 ? ` (${pending} ${pending === 1 ? "pendiente" : "pendientes"})` : "";

    if (state.isSyncing) {
      bar.classList.add("is-syncing");
      label.textContent = `Sincronizando${pendingSuffix}`;
      sub.textContent = "Actualizando con el servidor...";
    } else if (!navigator.onLine) {
      bar.classList.add("is-offline");
      label.textContent = `Sin conexión${pendingSuffix}`;
      sub.textContent = state.lastSyncAt
        ? `Copia local · ${formatTimeAgo(state.lastSyncAt)}`
        : "Trabajando con copia local";
    } else if (pending > 0) {
      bar.classList.add("is-syncing");
      label.textContent = `Sincronizando${pendingSuffix}`;
      sub.textContent = "Reintentando envío pendiente...";
    } else {
      bar.classList.add("is-online");
      label.textContent = "En línea";
      sub.textContent = state.lastSyncAt
        ? `Sincronizado ${formatTimeAgo(state.lastSyncAt)}`
        : "Conectado";
    }
  }

  function addCourierSyncNotice(message) {
    const container = $("courier-sync-notices");
    if (!container) return;
    container.classList.remove("hidden");

    const card = el(
      "div",
      { className: "sync-notice-card" },
      el("span", { textContent: message }),
      el("button", {
        type: "button",
        className: "sync-notice-close",
        title: "Cerrar aviso",
        textContent: "×",
        onClick: () => {
          card.remove();
          if (!container.children.length) container.classList.add("hidden");
        }
      })
    );
    container.append(card);
  }

  async function saveCourierSnapshotToOfflineDB(notifyNewDeliveries = false) {
    if (state.role !== "mensajero" || !window.OfflineDB) return;
    try {
      const myPending = state.clients
        .filter((c) => c.estado === "pendiente" && c.mensajero === state.courierName)
        .map((client) => {
          const principal = getPrincipalAddress(client);
          const unlocatedAddrId = findTargetUnlocatedAddressId(client);
          return {
            id: client.id,
            nombre: client.nombre,
            telefono: client.telefono,
            referencia: client.referencia,
            lat: hasCoords(client.lat, client.lng) ? Number(client.lat) : null,
            lng: hasCoords(client.lat, client.lng) ? Number(client.lng) : null,
            estado: client.estado,
            turno: client.turno,
            mensajero: client.mensajero,
            destino_etiqueta: client.destino_etiqueta,
            destino_referencia: client.destino_referencia,
            destino_lat: hasCoords(client.destino_lat, client.destino_lng)
              ? Number(client.destino_lat)
              : null,
            destino_lng: hasCoords(client.destino_lat, client.destino_lng)
              ? Number(client.destino_lng)
              : null,
            pago_metodo: VALID_PAYMENT_METHODS.has(client.pago_metodo) ? client.pago_metodo : null,
            pago_total: toValidMoneyOrNull(client.pago_total),
            pago_efectivo_recibido: toValidMoneyOrNull(client.pago_efectivo_recibido),
            pago_transferencia_confirmada:
              client.pago_metodo === "transferencia"
                ? client.pago_transferencia_confirmada === true
                : null,
            principal_id:
              principal.id && !String(principal.id).startsWith("offline-")
                ? principal.id
                : null,
            unlocated_addr_id: unlocatedAddrId,
            principal_etiqueta: principal.etiqueta,
            principal_referencia: principal.referencia,
            principal_lat: hasCoords(principal.lat, principal.lng) ? Number(principal.lat) : null,
            principal_lng: hasCoords(principal.lat, principal.lng) ? Number(principal.lng) : null
          };
        });

      const prevIds = await window.OfflineDB.getMeta(`known_ids:${state.courierName}`);
      const currentIds = myPending.map((d) => d.id);

      if (notifyNewDeliveries && Array.isArray(prevIds)) {
        const prevSet = new Set(prevIds);
        const added = myPending.filter(
          (d) => !prevSet.has(d.id) && !state.offlineQueueIds.has(d.id)
        );
        if (added.length === 1) {
          showToast(`📦 Tienes 1 entrega nueva: ${added[0].nombre}.`, "success", 5000);
        } else if (added.length > 1) {
          showToast(`📦 Tienes ${added.length} entregas nuevas asignadas.`, "success", 5000);
        }
      }

      await window.OfflineDB.saveCourierDeliveries(state.courierName, myPending);
      await window.OfflineDB.setMeta(`known_ids:${state.courierName}`, currentIds);
      state.lastSyncAt = Date.now();
      await window.OfflineDB.setMeta("last_sync_at", state.lastSyncAt);
      updateCourierSyncBar();
    } catch (err) {
      console.warn("No se pudo guardar copia offline en IndexedDB:", err);
    }
  }

  async function loadCourierFromOfflineDB() {
    if (state.role !== "mensajero" || !window.OfflineDB) return;
    try {
      const { locQueue } = await refreshOfflineQueueState();
      const cached = await window.OfflineDB.getCourierDeliveries(state.courierName);
      const lastSync = await window.OfflineDB.getMeta("last_sync_at");
      if (lastSync) state.lastSyncAt = lastSync;

      state.clients = cached;
      const byClient = new Map();
      cached.forEach((item) => {
        const pLat = hasCoords(item.principal_lat, item.principal_lng)
          ? Number(item.principal_lat)
          : hasCoords(item.lat, item.lng)
            ? Number(item.lat)
            : null;
        const pLng = hasCoords(item.principal_lat, item.principal_lng)
          ? Number(item.principal_lng)
          : hasCoords(item.lat, item.lng)
            ? Number(item.lng)
            : null;
        byClient.set(item.id, [
          {
            id: item.unlocated_addr_id || item.principal_id || `offline-principal-${item.id}`,
            cliente_id: item.id,
            etiqueta: item.principal_etiqueta || "Casa",
            referencia: item.principal_referencia ?? item.referencia ?? "",
            lat: pLat,
            lng: pLng,
            principal: true
          }
        ]);
      });
      state.addressesByClient = byClient;
      overlayQueuedLocationsOnState(locQueue);
      updateCourierSyncBar();
      renderCurrentRole();
    } catch (err) {
      console.error("Error leyendo copia offline:", err);
    }
  }

  async function loadAllData(options = { notifyNewDeliveries: false }) {
    if (!state.sb) return;

    if (state.role === "mensajero" && !navigator.onLine) {
      await loadCourierFromOfflineDB();
      return;
    }

    if (state.role === "mensajero") {
      state.isSyncing = true;
      updateCourierSyncBar();
    }

    const needCourierLocations =
      state.role === "farmacia" && state.pharmacyTab === "logistica";

    try {
      const queries = [
        state.sb
          .from("clientes")
          .select(
            "id, nombre, telefono, referencia, lat, lng, estado, turno, mensajero, destino_etiqueta, destino_referencia, destino_lat, destino_lng, pago_metodo, pago_total, pago_efectivo_recibido, pago_transferencia_confirmada, created_at"
          )
          .order("nombre", { ascending: true }),
        state.sb
          .from("direcciones")
          .select(
            "id, cliente_id, etiqueta, referencia, lat, lng, principal, ubicacion_origen, ubicacion_verificada, ubicacion_agregada_por, ubicacion_agregada_en, precision_m, created_at"
          )
          .order("principal", { ascending: false })
          .order("created_at", { ascending: true })
      ];

      if (needCourierLocations) {
        queries.push(
          state.sb
            .from("ubicaciones_mensajeros")
            .select("mensajero_id, nombre, lat, lng, precision_m, actualizado_en, activo")
        );
      }

      const [clientsRes, addrRes, locRes] = await Promise.all(queries);

      if (clientsRes.error) {
        if (state.role === "mensajero" && isLikelyNetworkError(clientsRes.error)) {
          await loadCourierFromOfflineDB();
          return;
        }
        console.error("Error al cargar clientes:", clientsRes.error);
        showToast(
          formatSupabaseError("No se pudieron cargar los clientes", clientsRes.error),
          "error",
          6000
        );
        return;
      }

      if (addrRes.error) {
        console.error("Error al cargar direcciones:", addrRes.error);
        if (state.role === "farmacia") {
          showToast(
            formatSupabaseError("No se pudieron cargar las direcciones", addrRes.error),
            "error",
            6000
          );
        }
      }

      state.clients = clientsRes.data || [];
      state.addresses = addrRes.data || [];

      const byClient = new Map();
      state.addresses.forEach((addr) => {
        if (!byClient.has(addr.cliente_id)) byClient.set(addr.cliente_id, []);
        byClient.get(addr.cliente_id).push(addr);
      });
      state.addressesByClient = byClient;

      if (needCourierLocations && locRes) {
        if (locRes.error) {
          console.error("Error al cargar ubicaciones de mensajeros:", locRes.error);
        } else {
          state.courierLocations.clear();
          (locRes.data || []).forEach((row) => {
            state.courierLocations.set(row.mensajero_id, row);
          });
        }
      }

      if (state.role === "mensajero") {
        const { locQueue } = await refreshOfflineQueueState();
        overlayQueuedLocationsOnState(locQueue);
        await saveCourierSnapshotToOfflineDB(Boolean(options.notifyNewDeliveries));
      }

      renderCurrentRole();
    } catch (err) {
      if (state.role === "mensajero" && isLikelyNetworkError(err)) {
        await loadCourierFromOfflineDB();
      } else {
        console.error("Error inesperado cargando datos:", err);
        showToast("No se pudieron cargar los datos.", "error", 5000);
      }
    } finally {
      if (state.role === "mensajero") {
        state.isSyncing = false;
        updateCourierSyncBar();
      }
    }
  }

  function subscribeRealtime() {
    if (!state.sb) return;
    if (state.channel) {
      state.sb.removeChannel(state.channel);
      state.channel = null;
    }

    let channel = state.sb
      .channel("frontepharma-realtime")
      .on("postgres_changes", { event: "*", schema: "public", table: "clientes" }, () => {
        loadAllData();
      })
      .on("postgres_changes", { event: "*", schema: "public", table: "direcciones" }, () => {
        loadAllData();
      });

    if (state.role === "farmacia") {
      channel = channel.on(
        "postgres_changes",
        { event: "*", schema: "public", table: "ubicaciones_mensajeros" },
        (payload) => handleCourierLocationRealtime(payload)
      );
    }

    state.channel = channel.subscribe((status) => {
      setRealtimeStatus(status === "SUBSCRIBED");
    });
  }

  function handleCourierLocationRealtime(payload) {
    if (payload.eventType === "DELETE") {
      const oldId = payload.old?.mensajero_id;
      if (oldId) state.courierLocations.delete(oldId);
    } else if (payload.new?.mensajero_id) {
      state.courierLocations.set(payload.new.mensajero_id, payload.new);
    }

    // Solo redibujar mapa y panel de mensajeros si la farmacia está en Logística
    if (state.role === "farmacia" && state.pharmacyTab === "logistica") {
      syncCourierMarkersOnMap();
      renderLogisticsCouriersSection();
    }
  }

  // =============================================================
  // NAVEGACIÓN DE PESTAÑAS DE FARMACIA (#logistica / #clientes)
  // =============================================================

  function getPharmacyTabFromHash() {
    return window.location.hash === "#clientes" ? "clientes" : "logistica";
  }

  function startPharmacyLiveTick() {
    stopPharmacyLiveTick();
    state.pharmacyTickTimer = window.setInterval(() => {
      if (state.role === "farmacia" && state.pharmacyTab === "logistica") {
        renderLogisticsCouriersSection();
        syncCourierMarkersOnMap();
      }
    }, 5_000);
  }

  function stopPharmacyLiveTick() {
    if (state.pharmacyTickTimer) {
      clearInterval(state.pharmacyTickTimer);
      state.pharmacyTickTimer = null;
    }
  }

  async function setPharmacyTab(tab, options = { updateHash: true, reload: true }) {
    const target = tab === "clientes" ? "clientes" : "logistica";
    state.pharmacyTab = target;

    if (options.updateHash && window.location.hash !== `#${target}`) {
      window.history.replaceState(null, "", `#${target}`);
    }

    document.querySelectorAll("#pharmacy-nav-tabs .nav-tab").forEach((link) => {
      link.classList.toggle("active", link.dataset.tab === target);
    });

    if (target === "logistica") {
      closeClientModal();
      $("clients-view").classList.add("hidden");
      $("app-view").classList.remove("hidden");
      $("app-view").classList.add("is-logistics");
      $("app-view").classList.remove("is-courier");
      $("logistics-panel").classList.remove("hidden");
      $("courier-panel").classList.add("hidden");
      $("mobile-view-tabs").classList.remove("hidden");

      initMainMap();
      setMobileViewMode("split");
      startPharmacyLiveTick();

      if (options.reload) {
        await loadAllData();
      } else {
        renderLogisticsView();
      }

      window.setTimeout(() => {
        if (state.map) state.map.invalidateSize();
      }, 80);
    } else {
      // Pestaña Clientes: pantalla limpia de gestión sin mapa grande
      stopPharmacyLiveTick();
      $("app-view").classList.add("hidden");
      $("clients-view").classList.remove("hidden");

      if (options.reload) {
        await loadAllData();
      } else {
        renderClientsTab();
      }
    }
  }

  // =============================================================
  // PESTAÑA LOGÍSTICA: MENSAJEROS EN VIVO, ENTREGAS NUMERADAS Y NUEVO PEDIDO
  // =============================================================

  function setupPharmacyControls() {
    // Pestañas de navegación
    document.querySelectorAll("#pharmacy-nav-tabs .nav-tab").forEach((link) => {
      link.addEventListener("click", (ev) => {
        ev.preventDefault();
        const tab = link.dataset.tab || "logistica";
        if (state.pharmacyTab !== tab) {
          setPharmacyTab(tab, { updateHash: true, reload: true });
        }
      });
    });

    window.addEventListener("hashchange", () => {
      if (state.role !== "farmacia") return;
      const hashTab = getPharmacyTabFromHash();
      if (hashTab !== state.pharmacyTab) {
        setPharmacyTab(hashTab, { updateHash: false, reload: true });
      }
    });

    // Selectores de turno y mensajero en Nuevo pedido
    const turnoSel = $("dispatch-turno");
    const mensajeroSel = $("dispatch-mensajero");
    const turnos = Object.keys(CONFIG.TURNOS);

    turnoSel.replaceChildren();
    turnos.forEach((turno) => {
      turnoSel.append(el("option", { value: turno, textContent: turno }));
    });

    const savedTurno = sessionStorage.getItem(STORAGE_KEYS.LAST_TURNO);
    if (savedTurno && CONFIG.TURNOS[savedTurno]) {
      turnoSel.value = savedTurno;
    }

    const fillMensajeros = () => {
      const lista = CONFIG.TURNOS[turnoSel.value] || [];
      mensajeroSel.replaceChildren();
      lista.forEach((nombre) => {
        mensajeroSel.append(el("option", { value: nombre, textContent: nombre }));
      });
      const savedMens = sessionStorage.getItem(STORAGE_KEYS.LAST_MENSAJERO);
      if (savedMens && lista.includes(savedMens)) {
        mensajeroSel.value = savedMens;
      }
      sessionStorage.setItem(STORAGE_KEYS.LAST_TURNO, turnoSel.value);
      sessionStorage.setItem(STORAGE_KEYS.LAST_MENSAJERO, mensajeroSel.value);
    };

    turnoSel.addEventListener("change", fillMensajeros);
    mensajeroSel.addEventListener("change", () => {
      sessionStorage.setItem(STORAGE_KEYS.LAST_MENSAJERO, mensajeroSel.value);
    });
    fillMensajeros();

    // Picker reutilizable (MapKit) para "Otra ubicación" en Nuevo pedido
    state.dispatchPicker = window.MapKit.createLocationPicker({
      getMap: () => state.map,
      inputEl: $("dispatch-custom-loc"),
      statusEl: $("dispatch-loc-status"),
      parseBtn: $("btn-dispatch-parse-loc"),
      gpsBtn: $("btn-dispatch-my-loc"),
      pinVariant: "dest",
      pinSymbol: "★",
      defaultStatus: "Toca el mapa para marcar el destino de esta entrega.",
      activeStatus: "Destino marcado. Puedes arrastrar el pin morado para afinarlo.",
      onMessage: showToast
    });

    // Botones de Logística
    $("btn-open-new-order").addEventListener("click", () => openNewOrderPanel(null, false));
    $("btn-clear-courier-filter").addEventListener("click", () => {
      state.selectedCourierFilter = null;
      renderLogisticsView();
    });

    $("btn-dispatch-back").addEventListener("click", () => closeDispatchPanel());
    $("btn-change-order-client").addEventListener("click", () => {
      state.dispatchClientId = null;
      state.dispatchIsReassign = false;
      state.dispatchPicker?.clear();
      clearPreviewLayer();
      renderDispatchPanel();
      $("order-client-search").focus();
    });

    $("order-client-search").addEventListener("input", (ev) => {
      state.orderSearchQuery = ev.target.value.trim().toLowerCase();
      renderOrderClientPickerList();
    });

    $("dispatch-form").addEventListener("submit", handleDispatchFormSubmit);

    // Controles de pago opcional en Nuevo pedido / Reasignar
    document.querySelectorAll("#dispatch-payment-box .pay-method-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const method = btn.dataset.method || null;
        state.dispatchPagoMetodo = state.dispatchPagoMetodo === method ? null : method;
        updateDispatchPaymentUI();
      });
    });

    $("btn-dispatch-clear-payment")?.addEventListener("click", () => {
      clearDispatchPaymentFields();
    });

    const wireMoneyField = (id) => {
      const input = $(id);
      if (!input) return;
      input.addEventListener("input", () => updateDispatchPaymentUI());
      input.addEventListener("blur", () => {
        const parsed = parseDOPInput(input.value);
        if (!parsed.error && parsed.value !== null) {
          input.value = formatDOPNumber(parsed.value);
        }
        updateDispatchPaymentUI();
      });
    };
    wireMoneyField("dispatch-pago-total");
    wireMoneyField("dispatch-pago-recibido");

    document.querySelectorAll("#dispatch-payment-box .pay-quick-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const quick = btn.dataset.quick;
        if (quick === "exact") {
          const parsedTotal = parseDOPInput($("dispatch-pago-total").value);
          if (parsedTotal.error || parsedTotal.value === null) {
            showToast("Escribe primero el total a cobrar.", "info", 2400);
            $("dispatch-pago-total").focus();
            return;
          }
          $("dispatch-pago-recibido").value = formatDOPNumber(parsedTotal.value);
        } else {
          const val = Number(quick);
          if (Number.isFinite(val) && val > 0) {
            $("dispatch-pago-recibido").value = formatDOPNumber(val);
          }
        }
        updateDispatchPaymentUI();
      });
    });

    $("dispatch-pago-transfer-ok")?.addEventListener("change", () => updateDispatchPaymentUI());

    // Controles de Pestaña Clientes y Modal
    $("clients-search").addEventListener("input", (ev) => {
      state.clientsSearchQuery = ev.target.value.trim().toLowerCase();
      renderClientsTab();
    });

    $("btn-new-client").addEventListener("click", () => openClientModal(null));
    $("btn-close-client-modal").addEventListener("click", closeClientModal);
    $("btn-modal-cancel").addEventListener("click", closeClientModal);
    $("btn-modal-submit").addEventListener("click", handleClientModalSubmit);
    $("btn-modal-save-addr").addEventListener("click", handleModalSaveAddress);
    $("btn-modal-addr-cancel").addEventListener("click", () => resetModalAddressEditor());
    $("btn-modal-clear-loc").addEventListener("click", () => {
      state.modalPicker?.clear();
      $("modal-addr-loc").value = "";
      $("btn-modal-clear-loc").classList.add("hidden");
    });

    // Cerrar modal con clic en fondo o tecla Escape
    $("client-modal").addEventListener("click", (ev) => {
      if (ev.target === $("client-modal")) closeClientModal();
    });

    document.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape" && state.modalOpen) closeClientModal();
    });
  }

  function findLocationByCourierName(nombre) {
    let best = null;
    for (const loc of state.courierLocations.values()) {
      if (loc.nombre === nombre) {
        if (!best || Date.parse(loc.actualizado_en || 0) > Date.parse(best.actualizado_en || 0)) {
          best = loc;
        }
      }
    }
    return best;
  }

  function buildConfiguredCouriersDirectory() {
    const entries = [];
    const seenNames = new Set();

    for (const [turno, nombres] of Object.entries(CONFIG.TURNOS)) {
      nombres.forEach((nombre) => {
        seenNames.add(nombre);
        entries.push({ nombre, turno });
      });
    }

    for (const loc of state.courierLocations.values()) {
      if (loc.nombre && !seenNames.has(loc.nombre)) {
        seenNames.add(loc.nombre);
        entries.push({ nombre: loc.nombre, turno: "" });
      }
    }

    return entries;
  }

  function clearCourierMarkers() {
    for (const entry of state.courierMarkers.values()) {
      if (entry.animFrame) cancelAnimationFrame(entry.animFrame);
      entry.marker.remove();
    }
    state.courierMarkers.clear();
    if (state.courierMarkersLayer) state.courierMarkersLayer.clearLayers();
  }

  function animateMarkerTo(entry, targetLat, targetLng, durationMs = 800) {
    if (entry.animFrame) {
      cancelAnimationFrame(entry.animFrame);
      entry.animFrame = null;
    }

    const startLat = entry.lat;
    const startLng = entry.lng;

    if (window.MapKit.coordsMatch(startLat, startLng, targetLat, targetLng)) {
      entry.lat = targetLat;
      entry.lng = targetLng;
      entry.marker.setLatLng([targetLat, targetLng]);
      return;
    }

    const startTime = performance.now();
    const step = (now) => {
      const t = Math.min(1, (now - startTime) / durationMs);
      const eased = 1 - Math.pow(1 - t, 3);
      entry.lat = startLat + (targetLat - startLat) * eased;
      entry.lng = startLng + (targetLng - startLng) * eased;
      entry.marker.setLatLng([entry.lat, entry.lng]);
      if (t < 1) {
        entry.animFrame = requestAnimationFrame(step);
      } else {
        entry.animFrame = null;
      }
    };

    entry.animFrame = requestAnimationFrame(step);
  }

  function applyCourierMarkerDomState(marker, nombre, isStale) {
    const root = marker.getElement();
    if (!root) return;
    const labelEl = root.querySelector(".courier-map-label");
    if (labelEl) labelEl.textContent = nombre;
    const pinEl = root.querySelector(".courier-map-pin");
    if (pinEl) pinEl.classList.toggle("is-stale", Boolean(isStale));
  }

  function getConfiguredTurnoForCourier(nombre) {
    for (const [turno, nombres] of Object.entries(CONFIG.TURNOS || {})) {
      if (Array.isArray(nombres) && nombres.includes(nombre)) return turno;
    }
    return "";
  }

  function getActiveLogisticsPendingAll() {
    return state.clients.filter(
      (c) =>
        c.estado === "pendiente" &&
        !state.pharmacyPendingUndoMap.has(c.id) &&
        !state.inFlightDeliveries.has(c.id)
    );
  }

  function highlightCourierDeliveriesInLogistics(courierName) {
    if (state.role !== "farmacia") return;
    state.selectedCourierFilter = courierName;
    if (state.logisticsSubView !== "main") {
      closeDispatchPanel();
    } else {
      renderLogisticsView();
    }
    const listEl = $("logistics-pending-list");
    const detailsEl = listEl?.closest("details");
    if (detailsEl) detailsEl.open = true;
    const banner = $("courier-filter-banner");
    if (banner) {
      banner.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }

  // Ventana emergente EXCLUSIVA de la Farmacia para marcadores de mensajeros (solo informativa)
  function buildPharmacyCourierPopup(loc, live) {
    if (state.role !== "farmacia") return el("div");

    const turno = getConfiguredTurnoForCourier(loc.nombre);
    const pendingCount = getActiveLogisticsPendingAll().filter(
      (c) => c.mensajero === loc.nombre
    ).length;

    const lastUpdateText =
      live.timeText === "Sin actividad"
        ? "Sin actividad reciente"
        : `Última actualización ${live.timeText}`;

    const box = el("div", { className: "pharmacy-popup-box" });

    box.append(
      el(
        "div",
        { className: "pharmacy-popup-head" },
        el("h4", { className: "pharmacy-popup-title", textContent: `🏍 ${loc.nombre}` }),
        el("span", { className: `courier-state-tag ${live.status}`, textContent: live.label })
      )
    );

    box.append(
      el("span", {
        className: "pharmacy-popup-meta",
        textContent: `Turno: ${turno || "Sin asignar"}`
      })
    );
    box.append(el("span", { className: "pharmacy-popup-meta", textContent: lastUpdateText }));
    box.append(
      el("span", {
        className: "pharmacy-popup-meta strong",
        textContent:
          pendingCount === 1 ? "1 entrega pendiente" : `${pendingCount} entregas pendientes`
      })
    );

    box.append(
      el("button", {
        type: "button",
        className: "btn btn-secondary btn-sm pharmacy-popup-filter-btn",
        textContent: "Ver sus entregas",
        onClick: () => highlightCourierDeliveriesInLogistics(loc.nombre)
      })
    );

    return box;
  }

  // Ventana emergente EXCLUSIVA de la Farmacia para marcadores de entregas pendientes
  function buildPharmacyDeliveryPopup(client, dest, stopLabel) {
    if (state.role !== "farmacia") return el("div");

    const box = el("div", { className: "pharmacy-popup-box" });

    box.append(
      el("h4", {
        className: "pharmacy-popup-title",
        textContent: `${stopLabel}. ${client.nombre}`
      })
    );
    box.append(
      el("span", {
        className: `courier-popup-dest${dest.isDifferent ? " alt" : ""}`,
        textContent: `Destino: ${dest.etiqueta}`
      })
    );

    if (dest.isDifferent) {
      box.append(
        el("div", {
          className: "courier-popup-alert",
          textContent: "⚠️ Dirección diferente a la habitual"
        })
      );
    }

    if (dest.referencia) {
      box.append(el("span", { className: "courier-popup-ref", textContent: dest.referencia }));
    }

    if (client.telefono) {
      box.append(
        el("span", {
          className: "pharmacy-popup-meta",
          textContent: `Tel: ${client.telefono}`
        })
      );
    }

    box.append(
      el("span", {
        className: "pharmacy-popup-meta strong",
        textContent: `Mensajero: ${client.mensajero || "Sin asignar"}${client.turno ? ` · Turno ${client.turno}` : ""}`
      })
    );

    const paymentEl = buildPaymentSummaryElement(client);
    if (paymentEl) box.append(paymentEl);

    const needsTransferConfirm =
      client.pago_metodo === "transferencia" && client.pago_transferencia_confirmada !== true;

    const actions = el("div", { className: "pharmacy-popup-actions" });

    if (needsTransferConfirm) {
      actions.append(
        el("button", {
          type: "button",
          className: "btn btn-confirm-transfer btn-sm pharmacy-popup-btn-full",
          textContent: "Marcar transferencia confirmada",
          onClick: () => confirmTransferPayment(client)
        })
      );
    }

    actions.append(
      el("button", {
        type: "button",
        className: "btn btn-success btn-sm pharmacy-popup-btn-full",
        textContent: "Marcar entregado",
        onClick: () => pharmacyMarkAsDelivered(client)
      }),
      el("button", {
        type: "button",
        className: "btn btn-primary btn-sm",
        textContent: "Reasignar",
        onClick: () => {
          state.map?.closePopup();
          openNewOrderPanel(client, true);
        }
      }),
      el("button", {
        type: "button",
        className: "btn btn-ghost btn-sm",
        textContent: "Quitar ruta",
        onClick: () => {
          state.map?.closePopup();
          cancelClientDelivery(client);
        }
      })
    );

    box.append(actions);
    return box;
  }

  async function confirmTransferPayment(client) {
    if (state.role !== "farmacia" || !client || !state.sb) return;
    try {
      const { error } = await state.sb
        .from("clientes")
        .update({ pago_transferencia_confirmada: true })
        .eq("id", client.id)
        .eq("estado", "pendiente");

      if (error) {
        console.error("Error confirmando transferencia:", error);
        showToast(formatSupabaseError("No se pudo confirmar la transferencia", error), "error", 6000);
        return;
      }

      state.map?.closePopup();
      showToast(`Transferencia de ${client.nombre} confirmada.`, "success", 2800);
      await loadAllData();
    } catch (err) {
      console.error("Error inesperado confirmando transferencia:", err);
      showToast("No se pudo confirmar la transferencia.", "error", 5000);
    }
  }

  async function commitPharmacyDeliveryToServer(client) {
    if (state.role !== "farmacia" || !state.sb) return;
    if (state.inFlightDeliveries.has(client.id)) return;
    state.inFlightDeliveries.add(client.id);

    try {
      const { error } = await state.sb
        .from("clientes")
        .update({
          estado: "guardado",
          turno: null,
          mensajero: null,
          destino_etiqueta: null,
          destino_referencia: null,
          destino_lat: null,
          destino_lng: null,
          ...EMPTY_PAYMENT_FIELDS
        })
        .eq("id", client.id)
        .eq("estado", "pendiente");

      if (error) {
        console.error("Error marcando entrega desde farmacia:", error);
        showToast(formatSupabaseError("No se pudo marcar como entregado", error), "error", 6000);
      }

      await loadAllData();
    } catch (err) {
      console.error("Error inesperado marcando entrega desde farmacia:", err);
      showToast("No se pudo marcar la entrega.", "error", 5000);
      await loadAllData();
    } finally {
      state.inFlightDeliveries.delete(client.id);
    }
  }

  async function finalizePharmacyPendingUndo(clientId) {
    const entry = state.pharmacyPendingUndoMap.get(clientId);
    if (!entry) return;
    clearTimeout(entry.timerId);
    state.pharmacyPendingUndoMap.delete(clientId);
    entry.toastEl?.remove();
    await commitPharmacyDeliveryToServer(entry.client);
  }

  function undoPharmacyPendingDelivery(clientId) {
    if (state.role !== "farmacia") return;
    const entry = state.pharmacyPendingUndoMap.get(clientId);
    if (!entry) return;
    clearTimeout(entry.timerId);
    state.pharmacyPendingUndoMap.delete(clientId);
    entry.toastEl?.remove();
    renderLogisticsView();
  }

  async function finalizeAllPharmacyPendingUndos() {
    const ids = [...state.pharmacyPendingUndoMap.keys()];
    for (const id of ids) {
      await finalizePharmacyPendingUndo(id);
    }
  }

  function pharmacyMarkAsDelivered(client) {
    if (state.role !== "farmacia" || !client) return;
    if (
      state.pharmacyPendingUndoMap.has(client.id) ||
      state.inFlightDeliveries.has(client.id)
    ) {
      return;
    }

    state.map?.closePopup();

    const entry = {
      client: { ...client },
      timerId: null,
      toastEl: null
    };

    state.pharmacyPendingUndoMap.set(client.id, entry);
    renderLogisticsView();

    entry.toastEl = showUndoDeliveryToast(client.id, () => {
      undoPharmacyPendingDelivery(client.id);
    });

    entry.timerId = window.setTimeout(() => {
      finalizePharmacyPendingUndo(client.id);
    }, UNDO_WINDOW_MS);
  }

  function syncCourierMarkersOnMap() {
    if (
      state.role !== "farmacia" ||
      state.pharmacyTab !== "logistica" ||
      !state.map ||
      !state.courierMarkersLayer
    ) {
      return;
    }

    const activeIds = new Set();

    for (const loc of state.courierLocations.values()) {
      if (!loc.activo || !window.MapKit.isValidCoords(Number(loc.lat), Number(loc.lng))) continue;

      const lat = Number(loc.lat);
      const lng = Number(loc.lng);
      const live = getCourierLiveStatus(loc);
      const isStale = live.status === "stale";
      activeIds.add(loc.mensajero_id);

      const existing = state.courierMarkers.get(loc.mensajero_id);
      if (existing) {
        animateMarkerTo(existing, lat, lng, 800);
        existing.isStale = isStale;
        applyCourierMarkerDomState(existing.marker, loc.nombre, isStale);
        existing.marker.setPopupContent(buildPharmacyCourierPopup(loc, live));
      } else {
        const icon = L.divIcon({
          className: "courier-map-pin-wrapper",
          html: '<div class="courier-map-pin"><span class="courier-map-label"></span><div class="courier-map-badge">🏍</div></div>',
          iconSize: [0, 0],
          iconAnchor: [0, 0],
          popupAnchor: [0, -56]
        });

        const marker = L.marker([lat, lng], { icon, zIndexOffset: 600 }).addTo(
          state.courierMarkersLayer
        );

        applyCourierMarkerDomState(marker, loc.nombre, isStale);
        marker.on("add", () => applyCourierMarkerDomState(marker, loc.nombre, isStale));
        marker.bindPopup(buildPharmacyCourierPopup(loc, live), {
          minWidth: 210,
          maxWidth: 260
        });

        state.courierMarkers.set(loc.mensajero_id, {
          marker,
          lat,
          lng,
          animFrame: null,
          isStale
        });
      }
    }

    for (const [id, entry] of state.courierMarkers.entries()) {
      if (!activeIds.has(id)) {
        if (entry.animFrame) cancelAnimationFrame(entry.animFrame);
        entry.marker.remove();
        state.courierMarkers.delete(id);
      }
    }
  }

  function selectCourierInLogistics(courierName) {
    if (state.role !== "farmacia") return;
    if (state.selectedCourierFilter === courierName) {
      state.selectedCourierFilter = null;
      renderLogisticsView();
      return;
    }

    state.selectedCourierFilter = courierName;
    if (state.logisticsSubView !== "main") {
      closeDispatchPanel();
    } else {
      renderLogisticsView();
    }

    const loc = findLocationByCourierName(courierName);
    if (loc && loc.activo && window.MapKit.isValidCoords(Number(loc.lat), Number(loc.lng)) && state.map) {
      const appView = $("app-view");
      if (appView.classList.contains("mobile-mode-list")) setMobileViewMode("split");
      window.setTimeout(() => {
        state.map.invalidateSize();
        state.map.flyTo([Number(loc.lat), Number(loc.lng)], 16, { duration: 0.6 });
        const markerEntry = state.courierMarkers.get(loc.mensajero_id);
        if (markerEntry) markerEntry.marker.openPopup();
      }, 60);
    } else {
      const pendingCoords = state.clients
        .filter((c) => c.estado === "pendiente" && c.mensajero === courierName)
        .map((c) => getActiveDeliveryInfo(c))
        .filter((d) => d.hasLocation)
        .map((d) => [d.lat, d.lng]);
      if (pendingCoords.length && state.map) {
        state.map.fitBounds(L.latLngBounds(pendingCoords), { maxZoom: 16, padding: [40, 40] });
      }
    }
  }

  function renderLogisticsCouriersSection() {
    if (state.role !== "farmacia" || state.pharmacyTab !== "logistica") return;
    const listEl = $("pharmacy-couriers-list");
    if (!listEl) return;
    listEl.replaceChildren();

    const directory = buildConfiguredCouriersDirectory();
    let onlineCount = 0;

    directory.forEach(({ nombre, turno }) => {
      const loc = findLocationByCourierName(nombre);
      const live = getCourierLiveStatus(loc);
      if (live.status === "online") onlineCount += 1;

      const pendingCount = getActiveLogisticsPendingAll().filter(
        (c) => c.mensajero === nombre
      ).length;

      const subParts = [];
      if (turno) subParts.push(`Turno ${turno}`);
      subParts.push(pendingCount === 1 ? "1 entrega" : `${pendingCount} entregas`);

      const row = el(
        "button",
        {
          type: "button",
          className: `courier-row${state.selectedCourierFilter === nombre ? " selected" : ""}`,
          onClick: () => selectCourierInLogistics(nombre)
        },
        el(
          "div",
          { className: "courier-row-left" },
          el("span", { className: `courier-status-dot ${live.status}` }),
          el(
            "div",
            { className: "courier-row-info" },
            el("span", { className: "courier-row-name", textContent: nombre }),
            el("span", { className: "courier-row-sub", textContent: subParts.join(" · ") })
          )
        ),
        el(
          "div",
          { className: "courier-row-right" },
          el("span", { className: `courier-state-tag ${live.status}`, textContent: live.label }),
          el("span", { className: "courier-time", textContent: live.timeText })
        )
      );

      listEl.append(row);
    });

    const onlineEl = $("couriers-online-count");
    if (onlineEl) onlineEl.textContent = `${onlineCount} en línea`;
  }

  async function cancelClientDelivery(client) {
    if (state.role !== "farmacia") return;
    const { error } = await state.sb
      .from("clientes")
      .update({
        estado: "guardado",
        turno: null,
        mensajero: null,
        destino_etiqueta: null,
        destino_referencia: null,
        destino_lat: null,
        destino_lng: null,
        ...EMPTY_PAYMENT_FIELDS
      })
      .eq("id", client.id);

    if (error) {
      console.error("Error cancelando envío:", error);
      showToast(formatSupabaseError("No se pudo quitar de delivery", error), "error", 6000);
      return;
    }

    showToast("Entrega quitada de la ruta.", "success");
    await loadAllData();
  }

  function renderLogisticsView() {
    if (state.role !== "farmacia" || state.pharmacyTab !== "logistica") return;

    syncCourierMarkersOnMap();

    if (state.logisticsSubView === "dispatch") {
      renderDispatchPanel();
      return;
    }

    renderLogisticsCouriersSection();

    const listEl = $("logistics-pending-list");
    listEl.replaceChildren();
    state.markersLayer?.clearLayers();
    state.markersById.clear();

    const filterBanner = $("courier-filter-banner");
    const filterText = $("courier-filter-text");
    if (state.selectedCourierFilter) {
      filterText.textContent = `Filtrado: ${state.selectedCourierFilter}`;
      filterBanner.classList.remove("hidden");
    } else {
      filterBanner.classList.add("hidden");
    }

    // En Logística SOLO se muestran y dibujan entregas pendientes (no clientes sin pedido)
    const pendingAll = getActiveLogisticsPendingAll();
    const visiblePending = state.selectedCourierFilter
      ? pendingAll.filter((c) => c.mensajero === state.selectedCourierFilter)
      : pendingAll;

    $("pending-deliveries-count").textContent = String(visiblePending.length);

    if (!visiblePending.length) {
      listEl.append(
        el(
          "div",
          { className: "empty-state" },
          el("strong", { textContent: "Sin entregas pendientes" }),
          el("span", {
            textContent: state.selectedCourierFilter
              ? `${state.selectedCourierFilter} no tiene entregas asignadas ahora.`
              : 'Usa "+ Nuevo pedido" para despachar una entrega.'
          })
        )
      );
      return;
    }

    let mapStopNumber = 0;

    visiblePending.forEach((client) => {
      const dest = getActiveDeliveryInfo(client);
      const stopLabel = dest.hasLocation ? String(++mapStopNumber) : "?";

      const info = el(
        "div",
        { className: "pending-stop-info" },
        el("span", { className: "pending-stop-name", textContent: client.nombre }),
        el("span", {
          className: "pending-stop-dest",
          textContent: `Destino: ${dest.etiqueta}${dest.isDifferent ? " (distinta a la habitual)" : ""}`
        }),
        el("span", {
          className: "pending-stop-courier",
          textContent: `${client.mensajero || "Sin mensajero"}${client.turno ? ` · ${client.turno}` : ""}`
        })
      );

      if (!dest.hasLocation) {
        info.append(
          el(
            "div",
            { className: "pending-stop-badges" },
            el("span", { className: "tag no-loc", textContent: "Sin ubicación" })
          )
        );
      }

      if (dest.referencia) {
        info.append(el("span", { className: "helper-text", textContent: dest.referencia }));
      }

      const paymentEl = buildPaymentSummaryElement(client);
      if (paymentEl) info.append(paymentEl);

      const headProps = dest.hasLocation
        ? {
            className: "pending-stop-head",
            title: "Tocar para centrar en el mapa",
            onClick: () => focusCoordsOnMap(dest.lat, dest.lng, client.id)
          }
        : {
            className: "pending-stop-head no-click"
          };

      const head = el(
        "div",
        headProps,
        el("span", { className: "pending-stop-num", textContent: stopLabel }),
        info
      );

      const needsTransferConfirm =
        client.pago_metodo === "transferencia" && client.pago_transferencia_confirmada !== true;

      const actions = el("div", { className: "card-actions" });

      if (needsTransferConfirm) {
        actions.append(
          el("button", {
            type: "button",
            className: "btn btn-confirm-transfer btn-sm",
            textContent: "Marcar transferencia confirmada",
            onClick: () => confirmTransferPayment(client)
          })
        );
      }

      actions.append(
        el("button", {
          type: "button",
          className: "btn btn-success btn-sm",
          textContent: "Marcar entregado",
          onClick: () => pharmacyMarkAsDelivered(client)
        }),
        el("button", {
          type: "button",
          className: "btn btn-primary btn-sm",
          textContent: "Reasignar",
          onClick: () => openNewOrderPanel(client, true)
        }),
        el("button", {
          type: "button",
          className: "btn btn-ghost btn-sm",
          textContent: "Quitar ruta",
          onClick: () => cancelClientDelivery(client)
        })
      );

      const cardClass = !dest.hasLocation
        ? "pending-stop-card no-loc"
        : `pending-stop-card${dest.isDifferent ? " alt-dest" : ""}`;

      const card = el("article", { className: cardClass }, head, actions);
      listEl.append(card);

      // Marcador numerado solo para entregas pendientes que SÍ tienen ubicación
      if (dest.hasLocation) {
        const marker = L.marker([dest.lat, dest.lng], {
          icon: window.MapKit.createPinIcon(dest.isDifferent ? "dest" : "pending", stopLabel)
        })
          .addTo(state.markersLayer)
          .bindPopup(buildPharmacyDeliveryPopup(client, dest, stopLabel), {
            minWidth: 230,
            maxWidth: 280
          });

        state.markersById.set(client.id, marker);
      }
    });
  }

  // ---- Panel Nuevo Pedido / Reasignar (en Logística) ----

  function clearDispatchPaymentFields() {
    state.dispatchPagoMetodo = null;
    if ($("dispatch-pago-total")) $("dispatch-pago-total").value = "";
    if ($("dispatch-pago-recibido")) $("dispatch-pago-recibido").value = "";
    if ($("dispatch-pago-transfer-ok")) $("dispatch-pago-transfer-ok").checked = false;
    updateDispatchPaymentUI();
  }

  function updateDispatchPaymentUI() {
    const metodo = state.dispatchPagoMetodo;

    document.querySelectorAll("#dispatch-payment-box .pay-method-btn").forEach((btn) => {
      const isSelected = btn.dataset.method === metodo;
      btn.classList.toggle("active", isSelected);
      btn.setAttribute("aria-pressed", isSelected ? "true" : "false");
    });

    $("dispatch-cash-box")?.classList.toggle("hidden", metodo !== "efectivo");
    $("dispatch-transfer-box")?.classList.toggle("hidden", metodo !== "transferencia");

    const totalRaw = $("dispatch-pago-total")?.value || "";
    const recibidoRaw = $("dispatch-pago-recibido")?.value || "";
    const transferChecked = Boolean($("dispatch-pago-transfer-ok")?.checked);

    const hasAnyPayment = Boolean(
      metodo || totalRaw.trim() || recibidoRaw.trim() || transferChecked
    );
    $("btn-dispatch-clear-payment")?.classList.toggle("hidden", !hasAnyPayment);

    const previewEl = $("dispatch-change-preview");
    if (!previewEl) return;

    if (metodo !== "efectivo") {
      previewEl.textContent = "";
      previewEl.classList.add("hidden");
      previewEl.classList.remove("is-exact", "is-warn");
      return;
    }

    const parsedTotal = parseDOPInput(totalRaw);
    const parsedRecibido = parseDOPInput(recibidoRaw);

    if (
      !parsedTotal.error &&
      !parsedRecibido.error &&
      parsedTotal.value !== null &&
      parsedRecibido.value !== null
    ) {
      const diff = Math.round((parsedRecibido.value - parsedTotal.value) * 100) / 100;
      previewEl.classList.remove("hidden", "is-exact", "is-warn");
      if (diff > 0) {
        previewEl.textContent = `Devuelta de ${formatDOP(parsedRecibido.value)} · Llevar ${formatDOP(diff)}`;
      } else if (diff === 0) {
        previewEl.textContent = "Sin Devuelta";
        previewEl.classList.add("is-exact");
      } else {
        previewEl.textContent = `⚠️ Devuelta de ${formatDOP(parsedRecibido.value)} es menor al total (faltan ${formatDOP(Math.abs(diff))}). Puedes guardar de todas formas.`;
        previewEl.classList.add("is-warn");
      }
    } else {
      previewEl.textContent = "";
      previewEl.classList.add("hidden");
      previewEl.classList.remove("is-exact", "is-warn");
    }
  }

  function openNewOrderPanel(client = null, isReassign = false) {
    if (state.role !== "farmacia") return;
    state.logisticsSubView = "dispatch";
    state.dispatchClientId = client ? client.id : null;
    state.dispatchIsReassign = Boolean(isReassign && client);
    state.orderSearchQuery = "";
    $("order-client-search").value = "";
    $("dispatch-custom-label").value = "";
    $("dispatch-custom-ref").value = "";
    $("dispatch-custom-loc").value = "";
    $("dispatch-noloc-ref").value = "";
    clearDispatchPaymentFields();
    state.dispatchPicker?.clear();
    clearPreviewLayer();

    $("logistics-main").classList.add("hidden");
    $("dispatch-panel").classList.remove("hidden");

    if (client) {
      prepareDispatchForClient(client, isReassign);
    }

    renderDispatchPanel();
    $("sidebar").scrollTo({ top: 0, behavior: "smooth" });
    if (!client) {
      $("order-client-search").focus();
    }
  }

  function closeDispatchPanel() {
    state.logisticsSubView = "main";
    state.dispatchClientId = null;
    state.dispatchIsReassign = false;
    state.dispatchPicker?.clear();
    clearPreviewLayer();

    $("dispatch-panel").classList.add("hidden");
    $("logistics-main").classList.remove("hidden");
    renderLogisticsView();
  }

  function prepareDispatchForClient(client, isReassign) {
    state.dispatchClientId = client.id;
    state.dispatchIsReassign = Boolean(isReassign || client.estado === "pendiente");
    state.dispatchPicker?.clear();
    $("dispatch-custom-label").value = "";
    $("dispatch-custom-ref").value = "";
    $("dispatch-custom-loc").value = "";
    $("dispatch-noloc-ref").value = "";

    const addresses = getClientAddresses(client.id);
    const principal = getPrincipalAddress(client);

    if (client.estado === "pendiente" && client.turno && CONFIG.TURNOS[client.turno]) {
      const turnoSel = $("dispatch-turno");
      const mensSel = $("dispatch-mensajero");
      turnoSel.value = client.turno;
      turnoSel.dispatchEvent(new Event("change"));
      if (client.mensajero && CONFIG.TURNOS[client.turno].includes(client.mensajero)) {
        mensSel.value = client.mensajero;
      }
    }

    if (client.estado === "pendiente") {
      // Cargar datos de pago actuales del pedido pendiente si existen
      const savedMethod = VALID_PAYMENT_METHODS.has(client.pago_metodo) ? client.pago_metodo : null;
      state.dispatchPagoMetodo = savedMethod;
      $("dispatch-pago-total").value = formatDOPNumber(client.pago_total);
      $("dispatch-pago-recibido").value =
        savedMethod === "efectivo" ? formatDOPNumber(client.pago_efectivo_recibido) : "";
      $("dispatch-pago-transfer-ok").checked =
        savedMethod === "transferencia" && client.pago_transferencia_confirmada === true;
      updateDispatchPaymentUI();
    } else {
      clearDispatchPaymentFields();
    }

    if (client.estado === "pendiente") {
      const active = getActiveDeliveryInfo(client);
      if (!active.hasLocation) {
        const matchedUnlocated = addresses.find(
          (a) =>
            !hasCoords(a.lat, a.lng) &&
            String(a.etiqueta || "").trim().toLowerCase() ===
              String(client.destino_etiqueta || "").trim().toLowerCase()
        );
        if (matchedUnlocated) {
          state.dispatchSelection = `addr:${matchedUnlocated.id}`;
        } else {
          state.dispatchSelection = "no_location";
          $("dispatch-noloc-ref").value =
            client.destino_referencia || principal.referencia || client.referencia || "";
        }
      } else {
        const matched = addresses.find(
          (a) =>
            hasCoords(a.lat, a.lng) &&
            window.MapKit.coordsMatch(a.lat, a.lng, active.lat, active.lng)
        );
        if (matched) {
          state.dispatchSelection = `addr:${matched.id}`;
        } else {
          state.dispatchSelection = "custom_once";
          $("dispatch-custom-label").value = client.destino_etiqueta || "";
          $("dispatch-custom-ref").value = client.destino_referencia || "";
          state.dispatchPicker?.setCoords([active.lat, active.lng], { pan: true });
        }
      }
    } else if (principal.id) {
      state.dispatchSelection = `addr:${principal.id}`;
    } else if (hasCoords(principal.lat, principal.lng)) {
      state.dispatchSelection = "addr:fallback";
    } else {
      state.dispatchSelection = "no_location";
      $("dispatch-noloc-ref").value = principal.referencia || client.referencia || "";
    }
  }

  function renderOrderClientPickerList() {
    const resultsEl = $("order-client-results");
    resultsEl.replaceChildren();

    const filtered = state.clients.filter((c) => {
      if (!state.orderSearchQuery) return true;
      const haystack = `${c.nombre || ""} ${c.telefono || ""}`.toLowerCase();
      return haystack.includes(state.orderSearchQuery);
    });

    if (!filtered.length) {
      resultsEl.append(
        el(
          "div",
          { className: "empty-state" },
          el("strong", { textContent: "Sin clientes coincidentes" }),
          el("span", { textContent: 'Crea clientes nuevos desde la pestaña "Clientes".' })
        )
      );
      return;
    }

    filtered.slice(0, 40).forEach((client) => {
      const principal = getPrincipalAddress(client);
      const subtitleParts = [];
      if (client.telefono) subtitleParts.push(client.telefono);
      if (principal.etiqueta) subtitleParts.push(principal.etiqueta);
      if (!hasCoords(principal.lat, principal.lng)) subtitleParts.push("Sin ubicación");
      if (client.estado === "pendiente") subtitleParts.push(`Pendiente (${client.mensajero})`);

      resultsEl.append(
        el(
          "button",
          {
            type: "button",
            className: "picker-item",
            onClick: () => {
              prepareDispatchForClient(client, client.estado === "pendiente");
              renderDispatchPanel();
            }
          },
          el("strong", { textContent: client.nombre }),
          el("span", { textContent: subtitleParts.join(" · ") || "Sin teléfono" })
        )
      );
    });
  }

  function updateDispatchSelectionUI() {
    const client = getClientById(state.dispatchClientId);
    if (!client) return;

    const isCustom =
      state.dispatchSelection === "custom_once" || state.dispatchSelection === "custom_save";
    const isNoLoc = state.dispatchSelection === "no_location";
    $("dispatch-custom-box").classList.toggle("hidden", !isCustom);
    $("dispatch-noloc-box").classList.toggle("hidden", !isNoLoc);

    const principal = getPrincipalAddress(client);
    const principalHasCoords = hasCoords(principal.lat, principal.lng);

    if (isNoLoc && !$("dispatch-noloc-ref").value.trim()) {
      $("dispatch-noloc-ref").value = principal.referencia || client.referencia || "";
    }

    const labelTitle = $("dispatch-custom-label-title");
    const labelInput = $("dispatch-custom-label");
    if (state.dispatchSelection === "custom_save") {
      labelTitle.textContent = "Etiqueta para guardar en direcciones *";
      labelInput.placeholder = "Ej. Trabajo, Casa de mamá, Tienda...";
    } else {
      labelTitle.textContent = "Etiqueta breve del destino (opcional)";
      labelInput.placeholder = 'Ej. Parque central... (por defecto "Otra ubicación")';
    }

    document.querySelectorAll("#dispatch-dest-options .dest-option").forEach((optEl) => {
      const radio = optEl.querySelector('input[type="radio"]');
      const checked = radio && radio.value === state.dispatchSelection;
      if (radio) radio.checked = checked;
      optEl.classList.toggle("selected", Boolean(checked));
    });

    clearPreviewLayer();

    if (isNoLoc) {
      state.dispatchPicker?.clear();
      return;
    }

    if (!isCustom) {
      state.dispatchPicker?.clear();
      const addrId = state.dispatchSelection.replace(/^addr:/, "");
      const selectedAddr = getClientAddresses(client.id).find((a) => a.id === addrId) || principal;

      if (selectedAddr && state.map && hasCoords(selectedAddr.lat, selectedAddr.lng)) {
        const selLat = Number(selectedAddr.lat);
        const selLng = Number(selectedAddr.lng);
        const isAlt = !selectedAddr.principal;
        if (isAlt && principalHasCoords) {
          L.marker([Number(principal.lat), Number(principal.lng)], {
            icon: window.MapKit.createPinIcon("saved", "•")
          })
            .addTo(state.previewLayer)
            .bindPopup(
              window.MapKit.buildSafePopup({
                title: `${client.nombre} (${principal.etiqueta})`,
                subtitle: "Dirección habitual",
                extraLines: [principal.referencia],
                lat: Number(principal.lat),
                lng: Number(principal.lng)
              })
            );

          L.polyline(
            [
              [Number(principal.lat), Number(principal.lng)],
              [selLat, selLng]
            ],
            { color: "#7c3aed", weight: 2, dashArray: "6 6", opacity: 0.75 }
          ).addTo(state.previewLayer);
        }

        const pin = L.marker([selLat, selLng], {
          icon: window.MapKit.createPinIcon(isAlt ? "dest" : "pending", isAlt ? "★" : "•")
        })
          .addTo(state.previewLayer)
          .bindPopup(
            window.MapKit.buildSafePopup({
              title: `Destino: ${selectedAddr.etiqueta}`,
              subtitle: isAlt ? "Dirección diferente a la habitual" : "Dirección principal",
              extraLines: [selectedAddr.referencia],
              lat: selLat,
              lng: selLng
            })
          );
        state.map.setView([selLat, selLng], 16);
        pin.openPopup();
      }
    } else if (state.map && principalHasCoords) {
      L.marker([Number(principal.lat), Number(principal.lng)], {
        icon: window.MapKit.createPinIcon("saved", "•")
      })
        .addTo(state.previewLayer)
        .bindPopup(
          window.MapKit.buildSafePopup({
            title: `${client.nombre} (${principal.etiqueta})`,
            subtitle: "Dirección habitual",
            extraLines: [principal.referencia],
            lat: Number(principal.lat),
            lng: Number(principal.lng)
          })
        );
    }
  }

  function renderDispatchPanel() {
    const client = state.dispatchClientId ? getClientById(state.dispatchClientId) : null;
    const pickerBox = $("dispatch-client-picker");
    const formEl = $("dispatch-form");

    if (!client) {
      $("dispatch-heading").textContent = "Nuevo pedido";
      $("dispatch-client-name").textContent = "Elige un cliente";
      pickerBox.classList.remove("hidden");
      formEl.classList.add("hidden");
      renderOrderClientPickerList();
      return;
    }

    pickerBox.classList.add("hidden");
    formEl.classList.remove("hidden");

    const isReassign = state.dispatchIsReassign || client.estado === "pendiente";
    $("dispatch-heading").textContent = isReassign ? "Reasignar entrega" : "Nuevo pedido";
    $("dispatch-client-name").textContent = client.nombre;
    $("dispatch-selected-name").textContent = client.nombre;
    $("dispatch-selected-phone").textContent = client.telefono
      ? `Tel: ${client.telefono}`
      : "Sin teléfono registrado";
    $("btn-confirm-dispatch").textContent = isReassign
      ? "Confirmar reasignación"
      : "Confirmar envío a delivery";

    const optionsWrap = $("dispatch-dest-options");
    optionsWrap.replaceChildren();

    const addresses = getClientAddresses(client.id);
    const listToShow = addresses.length ? addresses : [getPrincipalAddress(client)];

    const appendRadioOption = ({ value, title, subtitle, isCustom = false }) => {
      const radio = el("input", {
        type: "radio",
        name: "dispatch-dest",
        value,
        checked: state.dispatchSelection === value
      });

      const body = el(
        "div",
        { className: "dest-option-body" },
        el("span", { className: "dest-option-title", textContent: title }),
        subtitle ? el("span", { className: "dest-option-sub", textContent: subtitle }) : null
      );

      const labelEl = el(
        "label",
        { className: `dest-option${isCustom ? " is-custom" : ""}` },
        radio,
        body
      );

      radio.addEventListener("change", () => {
        state.dispatchSelection = value;
        updateDispatchSelectionUI();
      });

      optionsWrap.append(labelEl);
    };

    listToShow.forEach((addr) => {
      const addrHasCoords = hasCoords(addr.lat, addr.lng);
      const title = addr.principal ? `${addr.etiqueta} (Principal)` : addr.etiqueta;
      const val = addr.id ? `addr:${addr.id}` : "addr:fallback";
      const subParts = [];
      if (addr.referencia) subParts.push(addr.referencia);
      if (!addrHasCoords) {
        subParts.push("Sin ubicación");
      } else if (isCourierUnverifiedAddress(addr)) {
        subParts.push("Agregada por mensajero · por verificar");
      }
      appendRadioOption({
        value: val,
        title,
        subtitle: subParts.join(" · ") || "Ubicación guardada"
      });
    });

    appendRadioOption({
      value: "no_location",
      title: "Sin ubicación todavía",
      subtitle: "Se envía solo con referencia; el mensajero podrá marcar la ubicación en la calle.",
      isCustom: true
    });

    appendRadioOption({
      value: "custom_once",
      title: "Otra ubicación (solo esta vez)",
      subtitle: "Se marca en el mapa con una referencia y no se guarda en direcciones.",
      isCustom: true
    });

    appendRadioOption({
      value: "custom_save",
      title: "Otra ubicación (guardar para este cliente)",
      subtitle: "Se usa en esta entrega y se guarda como nueva dirección con etiqueta.",
      isCustom: true
    });

    updateDispatchSelectionUI();
  }

  async function handleDispatchFormSubmit(ev) {
    ev.preventDefault();
    if (state.role !== "farmacia") return;
    const client = getClientById(state.dispatchClientId);
    if (!client) return;

    const turno = $("dispatch-turno").value;
    const mensajero = $("dispatch-mensajero").value;
    if (!turno || !mensajero) {
      showToast("Selecciona un turno y un mensajero.", "error");
      return;
    }

    let destEtiqueta = "";
    let destReferencia = "";
    let destLat = null;
    let destLng = null;

    const isCustom =
      state.dispatchSelection === "custom_once" || state.dispatchSelection === "custom_save";
    const isNoLoc = state.dispatchSelection === "no_location";

    if (isNoLoc) {
      const ref = $("dispatch-noloc-ref").value.trim();
      if (!ref) {
        showToast("Escribe una referencia para que el mensajero pueda ubicar la casa.", "error");
        $("dispatch-noloc-ref").focus();
        return;
      }
      destEtiqueta = "Sin ubicación";
      destReferencia = ref;
      destLat = null;
      destLng = null;
    } else if (isCustom) {
      const customLabel = $("dispatch-custom-label").value.trim();
      const customRef = $("dispatch-custom-ref").value.trim();

      if (!state.dispatchPicker?.getCoords() && $("dispatch-custom-loc").value.trim()) {
        state.dispatchPicker.parseInput(false);
      }

      const coords = state.dispatchPicker?.getCoords();

      if (state.dispatchSelection === "custom_save" && !customLabel) {
        showToast('Escribe una etiqueta para guardar esta dirección (ej. "Trabajo").', "error");
        $("dispatch-custom-label").focus();
        return;
      }
      if (!customRef) {
        showToast("Escribe una referencia para que el mensajero ubique el lugar.", "error");
        $("dispatch-custom-ref").focus();
        return;
      }
      if (!coords) {
        showToast("Marca el destino en el mapa o pega coordenadas.", "error");
        $("dispatch-custom-loc").focus();
        return;
      }

      destEtiqueta = customLabel || "Otra ubicación";
      destReferencia = customRef;
      destLat = coords[0];
      destLng = coords[1];
    } else {
      const addrId = state.dispatchSelection.replace(/^addr:/, "");
      const chosen =
        getClientAddresses(client.id).find((a) => a.id === addrId) || getPrincipalAddress(client);

      destEtiqueta = chosen.etiqueta || "Casa";
      destReferencia = (chosen.referencia || "").trim();
      if (hasCoords(chosen.lat, chosen.lng)) {
        destLat = Number(chosen.lat);
        destLng = Number(chosen.lng);
      } else {
        if (!destReferencia) {
          showToast(
            'Esta dirección no tiene ubicación ni referencia. Elige "Sin ubicación todavía" y escribe una referencia.',
            "error",
            4500
          );
          return;
        }
        destLat = null;
        destLng = null;
      }
    }

    // Leer sección de pago (100% opcional: nunca bloquea guardar si está vacía o si recibido < total)
    const pagoMetodo = VALID_PAYMENT_METHODS.has(state.dispatchPagoMetodo)
      ? state.dispatchPagoMetodo
      : null;

    const parsedTotal = parseDOPInput($("dispatch-pago-total")?.value || "");
    if (parsedTotal.error) {
      showToast(parsedTotal.error, "error");
      $("dispatch-pago-total")?.focus();
      return;
    }

    let pagoEfectivoRecibido = null;
    if (pagoMetodo === "efectivo") {
      const parsedRecibido = parseDOPInput($("dispatch-pago-recibido")?.value || "");
      if (parsedRecibido.error) {
        showToast(parsedRecibido.error, "error");
        $("dispatch-pago-recibido")?.focus();
        return;
      }
      pagoEfectivoRecibido = parsedRecibido.value;
    }

    const pagoTransferenciaConfirmada =
      pagoMetodo === "transferencia" ? Boolean($("dispatch-pago-transfer-ok")?.checked) : null;

    const submitBtn = $("btn-confirm-dispatch");
    submitBtn.disabled = true;

    try {
      if (state.dispatchSelection === "custom_save") {
        const { error: saveAddrErr } = await state.sb.from("direcciones").insert({
          cliente_id: client.id,
          etiqueta: destEtiqueta,
          referencia: destReferencia || null,
          lat: destLat,
          lng: destLng,
          principal: false,
          ubicacion_origen: "farmacia",
          ubicacion_verificada: true,
          ubicacion_agregada_por: null,
          ubicacion_agregada_en: null,
          precision_m: null
        });
        if (saveAddrErr) throw saveAddrErr;
      }

      const { error: updErr } = await state.sb
        .from("clientes")
        .update({
          estado: "pendiente",
          turno,
          mensajero,
          destino_etiqueta: destEtiqueta,
          destino_referencia: destReferencia || null,
          destino_lat: destLat,
          destino_lng: destLng,
          pago_metodo: pagoMetodo,
          pago_total: parsedTotal.value,
          pago_efectivo_recibido: pagoEfectivoRecibido,
          pago_transferencia_confirmada: pagoTransferenciaConfirmada
        })
        .eq("id", client.id);

      if (updErr) throw updErr;

      sessionStorage.setItem(STORAGE_KEYS.LAST_TURNO, turno);
      sessionStorage.setItem(STORAGE_KEYS.LAST_MENSAJERO, mensajero);

      showToast(
        destLat === null
          ? `Enviado a ${mensajero} (${turno}) — Sin ubicación todavía.`
          : `Enviado a ${mensajero} (${turno}) — Destino: ${destEtiqueta}.`,
        "success",
        3600
      );
      closeDispatchPanel();
      await loadAllData();
    } catch (error) {
      console.error("Error enviando a delivery:", error);
      showToast(formatSupabaseError("No se pudo enviar la entrega", error), "error", 7000);
    } finally {
      submitBtn.disabled = false;
    }
  }

  // =============================================================
  // PESTAÑA CLIENTES: TABLA DE GESTIÓN + MODAL CON MAPA EMBEBIDO
  // =============================================================

  function renderClientsTab() {
    if (state.role !== "farmacia" || state.pharmacyTab !== "clientes") return;

    const wrap = $("clients-list");
    wrap.replaceChildren();

    const filtered = state.clients.filter((c) => {
      if (!state.clientsSearchQuery) return true;
      const addrText = getClientAddresses(c.id)
        .map((a) => `${a.etiqueta} ${a.referencia || ""}`)
        .join(" ");
      const haystack = `${c.nombre || ""} ${c.telefono || ""} ${c.referencia || ""} ${addrText}`.toLowerCase();
      return haystack.includes(state.clientsSearchQuery);
    });

    const total = filtered.length;
    $("clients-total-count").textContent =
      total === 1 ? "1 cliente" : `${total} clientes`;

    if (!filtered.length) {
      wrap.append(
        el(
          "div",
          { className: "empty-state" },
          el("strong", { textContent: "Sin clientes para mostrar" }),
          el("span", {
            textContent: state.clients.length
              ? "Ningún cliente coincide con tu búsqueda."
              : 'Pulsa "+ Nuevo cliente" para registrar el primero.'
          })
        )
      );
      return;
    }

    const table = el("table", { className: "clients-table" });
    const thead = el(
      "thead",
      {},
      el(
        "tr",
        {},
        el("th", { textContent: "Cliente" }),
        el("th", { textContent: "Direcciones guardadas" }),
        el("th", { textContent: "Estado" }),
        el("th", { textContent: "Acciones" })
      )
    );
    const tbody = el("tbody");

    filtered.forEach((client) => {
      const addresses = getClientAddresses(client.id);
      const listToShow = addresses.length ? addresses : [getPrincipalAddress(client)];
      const isPending = client.estado === "pendiente";
      const delivery = isPending ? getActiveDeliveryInfo(client) : null;

      // Columna 1: Nombre y teléfono
      const nameTd = el(
        "td",
        {},
        el("div", { className: "client-cell-name", textContent: client.nombre }),
        el("div", {
          className: "client-cell-phone",
          textContent: client.telefono || "Sin teléfono"
        })
      );

      // Columna 2: Direcciones guardadas
      const addrWrap = el("div", { className: "client-addr-pills" });
      listToShow.forEach((addr) => {
        const addrHasCoords = hasCoords(addr.lat, addr.lng);
        const unverified = isCourierUnverifiedAddress(addr);
        const line = el(
          "div",
          { className: "client-addr-line" },
          el("strong", { textContent: addr.etiqueta }),
          addr.principal
            ? el("span", { className: "tag principal", textContent: "Principal" })
            : null,
          !addrHasCoords
            ? el("span", { className: "tag no-loc", textContent: "Sin ubicación" })
            : null,
          unverified
            ? el("span", {
                className: "tag unverified",
                textContent: "Agregada por mensajero · por verificar",
                title: Number.isFinite(Number(addr.precision_m))
                  ? `Precisión reportada: ~${Math.round(Number(addr.precision_m))} m`
                  : ""
              })
            : null,
          addr.referencia ? el("span", { textContent: `— ${addr.referencia}` }) : null
        );

        if (unverified && addr.id) {
          line.append(
            el(
              "span",
              { className: "client-addr-verify-actions" },
              el("button", {
                type: "button",
                className: "btn btn-success btn-xs",
                textContent: "Verificar",
                onClick: () => verifyClientAddress(addr)
              }),
              el("button", {
                type: "button",
                className: "btn btn-secondary btn-xs",
                textContent: "Corregir en mapa",
                onClick: () => openClientModal(client, { editAddrId: addr.id })
              })
            )
          );
        }

        addrWrap.append(line);
      });
      const addrTd = el("td", {}, addrWrap);

      // Columna 3: Estado
      const statusTd = el("td");
      if (isPending && delivery) {
        statusTd.append(
          el("span", {
            className: "tag pending",
            textContent: `En ruta · ${client.mensajero || ""}`
          }),
          el("div", {
            className: "client-cell-phone",
            textContent: delivery.hasLocation
              ? `Destino: ${delivery.etiqueta}`
              : `Destino: ${delivery.etiqueta} (Sin ubicación)`
          })
        );
      } else {
        statusTd.append(el("span", { className: "tag", textContent: "Guardado" }));
      }

      // Columna 4: Acciones
      const actionsTd = el(
        "td",
        {},
        el(
          "div",
          { className: "table-actions" },
          el("button", {
            type: "button",
            className: "btn btn-primary btn-sm",
            textContent: "Hacer pedido",
            onClick: () => startOrderFromClientsTab(client)
          }),
          el("button", {
            type: "button",
            className: "btn btn-secondary btn-sm",
            textContent: "Editar",
            onClick: () => openClientModal(client)
          }),
          el("button", {
            type: "button",
            className: "btn btn-danger btn-sm",
            textContent: "Borrar",
            onClick: () => deleteClient(client)
          })
        )
      );

      tbody.append(el("tr", {}, nameTd, addrTd, statusTd, actionsTd));
    });

    table.append(thead, tbody);
    wrap.append(table);
  }

  async function startOrderFromClientsTab(client) {
    // Ir a Logística con este cliente ya preseleccionado en "Nuevo pedido"
    await setPharmacyTab("logistica", { updateHash: true, reload: true });
    const freshClient = getClientById(client.id) || client;
    openNewOrderPanel(freshClient, freshClient.estado === "pendiente");
  }

  async function deleteClient(client) {
    if (state.role !== "farmacia") return;
    const confirmed = window.confirm(
      `¿Seguro que deseas borrar a "${client.nombre}" y todas sus direcciones guardadas? Esta acción no se puede deshacer.`
    );
    if (!confirmed) return;

    const { error } = await state.sb.from("clientes").delete().eq("id", client.id);

    if (error) {
      console.error("Error borrando cliente:", error);
      showToast(formatSupabaseError("No se pudo borrar el cliente", error), "error", 6000);
      return;
    }

    showToast("Cliente eliminado.", "success");
    await loadAllData();
  }

  async function verifyClientAddress(addr) {
    if (state.role !== "farmacia" || !addr?.id || !state.sb) return;
    try {
      const { error } = await state.sb
        .from("direcciones")
        .update({ ubicacion_verificada: true })
        .eq("id", addr.id);
      if (error) throw error;
      showToast(`Ubicación de "${addr.etiqueta}" verificada.`, "success", 2800);
      await loadAllData();
      if (state.modalOpen && state.modalClientId) {
        renderModalAddressesList();
      }
    } catch (error) {
      console.error("Error verificando ubicación:", error);
      showToast(formatSupabaseError("No se pudo verificar la ubicación", error), "error", 6000);
    }
  }

  // ---- Modal de Cliente y Direcciones (reutilizando MapKit) ----

  function getModalCurrentAddresses() {
    if (state.modalClientId) {
      return getClientAddresses(state.modalClientId);
    }
    return state.modalDraftAddresses;
  }

  function openClientModal(client = null, options = { editAddrId: null }) {
    if (state.role !== "farmacia") return;
    state.modalOpen = true;
    state.modalClientId = client ? client.id : null;
    state.modalDraftAddresses = [];
    state.modalEditingAddrId = null;

    $("client-modal-title").textContent = client ? "Editar cliente" : "Nuevo cliente";
    $("btn-modal-submit").textContent = client ? "Guardar cambios" : "Guardar cliente";
    $("modal-client-name").value = client ? client.nombre || "" : "";
    $("modal-client-phone").value = client ? client.telefono || "" : "";

    $("client-modal").classList.remove("hidden");

    // Montar instancia reutilizable de MapKit dentro del modal
    destroyModalMap();
    state.modalMapCtrl = window.MapKit.createMapInstance("modal-map", CONFIG);
    state.modalAddrMarkersLayer = L.layerGroup().addTo(state.modalMapCtrl.map);

    state.modalPicker = window.MapKit.createLocationPicker({
      getMap: () => state.modalMapCtrl?.map,
      inputEl: $("modal-addr-loc"),
      statusEl: $("modal-loc-status"),
      parseBtn: $("btn-modal-parse-loc"),
      gpsBtn: $("btn-modal-my-loc"),
      pinVariant: "pick",
      pinSymbol: "+",
      defaultStatus: "Opcional: toca el mapa para marcar la ubicación o déjala sin ubicación.",
      activeStatus: "Ubicación marcada. Puedes arrastrar el pin rojo para afinarla.",
      onMessage: showToast,
      onPick: (coords) => {
        $("btn-modal-clear-loc")?.classList.toggle("hidden", !coords);
      }
    });

    state.modalMapCtrl.map.on("click", (ev) => {
      state.modalPicker?.handleMapClick(ev.latlng);
    });

    resetModalAddressEditor();
    renderModalAddressesList();

    window.setTimeout(() => {
      if (!state.modalMapCtrl) return;
      state.modalMapCtrl.map.invalidateSize();
      const addrs = getModalCurrentAddresses();
      const located = addrs.filter((a) => hasCoords(a.lat, a.lng));
      if (options?.editAddrId) {
        const target = addrs.find((a) => a.id === options.editAddrId);
        if (target) {
          startEditModalAddress(target);
          return;
        }
      }
      if (located.length) {
        const bounds = L.latLngBounds(located.map((a) => [Number(a.lat), Number(a.lng)]));
        state.modalMapCtrl.map.fitBounds(bounds, { maxZoom: 16, padding: [30, 30] });
      }
      $("modal-client-name").focus();
    }, 80);
  }

  function destroyModalMap() {
    if (state.modalPicker) {
      state.modalPicker.detach();
      state.modalPicker = null;
    }
    if (state.modalMapCtrl) {
      state.modalMapCtrl.destroy();
      state.modalMapCtrl = null;
    }
    state.modalAddrMarkersLayer = null;
  }

  function closeClientModal() {
    if (!state.modalOpen) return;
    state.modalOpen = false;
    state.modalClientId = null;
    state.modalDraftAddresses = [];
    state.modalEditingAddrId = null;
    destroyModalMap();
    $("client-modal").classList.add("hidden");
  }

  function resetModalAddressEditor() {
    state.modalEditingAddrId = null;
    const addrs = getModalCurrentAddresses();
    $("modal-addr-form-title").textContent =
      addrs.length === 0 ? "Dirección principal" : "Agregar dirección";
    $("btn-modal-save-addr").textContent = "Guardar dirección en la lista";
    $("btn-modal-addr-cancel").classList.add("hidden");
    $("modal-addr-label").value = addrs.length === 0 ? "Casa" : "";
    $("modal-addr-ref").value = "";
    $("modal-addr-loc").value = "";
    $("modal-addr-principal").checked = addrs.length === 0;
    $("btn-modal-clear-loc")?.classList.add("hidden");
    state.modalPicker?.clear();
  }

  function startEditModalAddress(addr) {
    state.modalEditingAddrId = addr.id;
    $("modal-addr-form-title").textContent = `Editando: ${addr.etiqueta}`;
    $("btn-modal-save-addr").textContent = "Actualizar dirección";
    $("btn-modal-addr-cancel").classList.remove("hidden");
    $("modal-addr-label").value = addr.etiqueta || "";
    $("modal-addr-ref").value = addr.referencia || "";
    $("modal-addr-principal").checked = Boolean(addr.principal);
    if (hasCoords(addr.lat, addr.lng)) {
      state.modalPicker?.setCoords([Number(addr.lat), Number(addr.lng)], { pan: true });
      $("btn-modal-clear-loc")?.classList.remove("hidden");
    } else {
      state.modalPicker?.clear();
      $("modal-addr-loc").value = "";
      $("btn-modal-clear-loc")?.classList.add("hidden");
    }
    $("modal-addr-label").focus();
  }

  async function syncClientPrincipalColumns(clientId, addr) {
    const hasLoc = hasCoords(addr.lat, addr.lng);
    const { error } = await state.sb
      .from("clientes")
      .update({
        referencia: addr.referencia || null,
        lat: hasLoc ? Number(addr.lat) : null,
        lng: hasLoc ? Number(addr.lng) : null
      })
      .eq("id", clientId);
    if (error) throw error;
  }

  async function setModalAddressPrincipal(addr) {
    if (!state.modalClientId) {
      state.modalDraftAddresses.forEach((a) => {
        a.principal = a.id === addr.id;
      });
      renderModalAddressesList();
      return;
    }

    try {
      const { error: unsetErr } = await state.sb
        .from("direcciones")
        .update({ principal: false })
        .eq("cliente_id", state.modalClientId)
        .eq("principal", true);
      if (unsetErr) throw unsetErr;

      const { error: setErr } = await state.sb
        .from("direcciones")
        .update({ principal: true })
        .eq("id", addr.id);
      if (setErr) throw setErr;

      await syncClientPrincipalColumns(state.modalClientId, addr);
      showToast(`"${addr.etiqueta}" marcada como dirección principal.`, "success");
      await loadAllData();
      renderModalAddressesList();
    } catch (error) {
      console.error("Error cambiando principal:", error);
      showToast(formatSupabaseError("No se pudo cambiar la dirección principal", error), "error", 6000);
    }
  }

  async function deleteModalAddress(addr) {
    const list = getModalCurrentAddresses();
    if (state.modalClientId && list.length <= 1) {
      showToast("El cliente debe conservar al menos una dirección guardada.", "error", 4000);
      return;
    }

    const ok = window.confirm(`¿Borrar la dirección "${addr.etiqueta}"?`);
    if (!ok) return;

    if (!state.modalClientId) {
      state.modalDraftAddresses = state.modalDraftAddresses.filter((a) => a.id !== addr.id);
      if (addr.principal && state.modalDraftAddresses.length) {
        state.modalDraftAddresses[0].principal = true;
      }
      if (state.modalEditingAddrId === addr.id) resetModalAddressEditor();
      renderModalAddressesList();
      return;
    }

    try {
      const { error: delErr } = await state.sb.from("direcciones").delete().eq("id", addr.id);
      if (delErr) throw delErr;

      if (addr.principal) {
        const nextPrincipal = list.find((a) => a.id !== addr.id);
        if (nextPrincipal) {
          const { error: promErr } = await state.sb
            .from("direcciones")
            .update({ principal: true })
            .eq("id", nextPrincipal.id);
          if (promErr) throw promErr;
          await syncClientPrincipalColumns(state.modalClientId, nextPrincipal);
        }
      }

      if (state.modalEditingAddrId === addr.id) resetModalAddressEditor();
      showToast("Dirección eliminada.", "success");
      await loadAllData();
      renderModalAddressesList();
    } catch (error) {
      console.error("Error borrando dirección:", error);
      showToast(formatSupabaseError("No se pudo borrar la dirección", error), "error", 6000);
    }
  }

  function readModalAddressEditorInput() {
    if (!state.modalPicker?.getCoords() && $("modal-addr-loc").value.trim()) {
      state.modalPicker.parseInput(false);
    }
    const etiqueta = $("modal-addr-label").value.trim();
    const referencia = $("modal-addr-ref").value.trim();
    const coords = state.modalPicker?.getCoords() || null;
    const principal = $("modal-addr-principal").checked;
    return { etiqueta, referencia, coords, principal };
  }

  async function handleModalSaveAddress() {
    const { etiqueta, referencia, coords, principal } = readModalAddressEditorInput();

    if (!etiqueta) {
      showToast('Escribe una etiqueta (ej. "Casa", "Trabajo").', "error");
      $("modal-addr-label").focus();
      return false;
    }
    if (!referencia) {
      showToast("Escribe la referencia de la dirección (es obligatoria).", "error");
      $("modal-addr-ref").focus();
      return false;
    }

    const latVal = coords ? coords[0] : null;
    const lngVal = coords ? coords[1] : null;

    // Modo creación (borrador local hasta pulsar "Guardar cliente")
    if (!state.modalClientId) {
      const isOnly =
        state.modalDraftAddresses.length === 0 ||
        (state.modalDraftAddresses.length === 1 && state.modalEditingAddrId);
      const finalPrincipal = isOnly ? true : principal;

      if (finalPrincipal) {
        state.modalDraftAddresses.forEach((a) => {
          a.principal = false;
        });
      }

      if (state.modalEditingAddrId) {
        state.modalDraftAddresses = state.modalDraftAddresses.map((a) =>
          a.id === state.modalEditingAddrId
            ? {
                ...a,
                etiqueta,
                referencia,
                lat: latVal,
                lng: lngVal,
                principal: finalPrincipal,
                ubicacion_origen: "farmacia",
                ubicacion_verificada: true,
                precision_m: null
              }
            : a
        );
        if (!state.modalDraftAddresses.some((a) => a.principal) && state.modalDraftAddresses.length) {
          state.modalDraftAddresses[0].principal = true;
        }
      } else {
        state.modalDraftAddresses.push({
          id: `draft-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          etiqueta,
          referencia,
          lat: latVal,
          lng: lngVal,
          principal: finalPrincipal,
          ubicacion_origen: "farmacia",
          ubicacion_verificada: true,
          precision_m: null
        });
      }

      resetModalAddressEditor();
      renderModalAddressesList();
      showToast("Dirección lista en el cliente.", "success", 2000);
      return true;
    }

    // Modo edición (guardar directamente en Supabase)
    const btn = $("btn-modal-save-addr");
    btn.disabled = true;

    try {
      const existingList = getClientAddresses(state.modalClientId);
      const editingAddr = state.modalEditingAddrId
        ? existingList.find((a) => a.id === state.modalEditingAddrId)
        : null;
      const isOnly = existingList.length === 0 || (existingList.length === 1 && editingAddr);
      const finalPrincipal = isOnly ? true : principal;

      if (finalPrincipal) {
        const { error: unsetErr } = await state.sb
          .from("direcciones")
          .update({ principal: false })
          .eq("cliente_id", state.modalClientId)
          .eq("principal", true);
        if (unsetErr) throw unsetErr;
      }

      const payload = {
        etiqueta,
        referencia,
        lat: latVal,
        lng: lngVal,
        principal: finalPrincipal,
        ubicacion_origen: "farmacia",
        ubicacion_verificada: true,
        ubicacion_agregada_por: null,
        ubicacion_agregada_en: null,
        precision_m: null
      };

      if (state.modalEditingAddrId) {
        const { error: updErr } = await state.sb
          .from("direcciones")
          .update(payload)
          .eq("id", state.modalEditingAddrId);
        if (updErr) throw updErr;

        if (editingAddr?.principal && !finalPrincipal) {
          const fallback = existingList.find((a) => a.id !== editingAddr.id);
          if (fallback) {
            await state.sb.from("direcciones").update({ principal: true }).eq("id", fallback.id);
            await syncClientPrincipalColumns(state.modalClientId, fallback);
          }
        }
      } else {
        const { error: insErr } = await state.sb.from("direcciones").insert({
          cliente_id: state.modalClientId,
          ...payload
        });
        if (insErr) throw insErr;
      }

      if (finalPrincipal) {
        await syncClientPrincipalColumns(state.modalClientId, payload);
      }

      const wasEdit = Boolean(state.modalEditingAddrId);
      await loadAllData();
      resetModalAddressEditor();
      renderModalAddressesList();
      showToast(wasEdit ? "Dirección actualizada." : "Dirección agregada.", "success");
      return true;
    } catch (error) {
      console.error("Error guardando dirección:", error);
      showToast(formatSupabaseError("No se pudo guardar la dirección", error), "error", 6000);
      return false;
    } finally {
      btn.disabled = false;
    }
  }

  function renderModalAddressesList() {
    if (!state.modalOpen) return;
    const listEl = $("modal-addr-list");
    listEl.replaceChildren();
    state.modalAddrMarkersLayer?.clearLayers();

    const list = getModalCurrentAddresses();
    $("modal-addr-count").textContent = String(list.length);

    if (!list.length) {
      listEl.append(
        el(
          "div",
          { className: "empty-state" },
          el("strong", { textContent: "Aún no has agregado direcciones" }),
          el("span", {
            textContent: "Escribe una referencia abajo y, si la tienes, marca la ubicación en el mapa."
          })
        )
      );
      return;
    }

    list.forEach((addr) => {
      const addrHasCoords = hasCoords(addr.lat, addr.lng);
      const unverified = isCourierUnverifiedAddress(addr);

      const head = el(
        "div",
        { className: "addr-card-head" },
        el("strong", { textContent: addr.etiqueta }),
        addr.principal
          ? el("span", { className: "tag principal", textContent: "Principal" })
          : null,
        !addrHasCoords
          ? el("span", { className: "tag no-loc", textContent: "Sin ubicación" })
          : null,
        unverified
          ? el("span", {
              className: "tag unverified",
              textContent: "Agregada por mensajero · por verificar"
            })
          : null
      );

      const refEl = addr.referencia
        ? el("span", { className: "client-ref", textContent: addr.referencia })
        : el("span", { className: "helper-text", textContent: "Sin referencia escrita" });

      const actions = el("div", { className: "card-actions" });

      if (unverified && addr.id) {
        actions.append(
          el("button", {
            type: "button",
            className: "btn btn-success btn-sm",
            textContent: "Verificar",
            onClick: () => verifyClientAddress(addr)
          })
        );
      }

      if (addrHasCoords) {
        actions.append(
          el("button", {
            type: "button",
            className: "btn btn-secondary btn-sm",
            textContent: "Ver",
            onClick: () => {
              state.modalMapCtrl?.map.setView([Number(addr.lat), Number(addr.lng)], 16);
            }
          }),
          el("a", {
            className: "btn btn-ghost btn-sm",
            href: window.MapKit.buildAppleMapsUrl(addr.lat, addr.lng),
            target: "_blank",
            rel: "noopener noreferrer",
            textContent: "Apple Maps"
          })
        );
      }

      if (!addr.principal) {
        actions.append(
          el("button", {
            type: "button",
            className: "btn btn-ghost btn-sm",
            textContent: "Hacer principal",
            onClick: () => setModalAddressPrincipal(addr)
          })
        );
      }

      actions.append(
        el("button", {
          type: "button",
          className: "btn btn-ghost btn-sm",
          textContent: unverified ? "Corregir en mapa" : "Editar",
          onClick: () => startEditModalAddress(addr)
        })
      );

      actions.append(
        el("button", {
          type: "button",
          className: "btn btn-danger btn-sm",
          textContent: "Borrar",
          onClick: () => deleteModalAddress(addr)
        })
      );

      listEl.append(
        el(
          "article",
          { className: `addr-card${addr.principal ? " is-principal" : ""}` },
          head,
          refEl,
          actions
        )
      );

      if (state.modalAddrMarkersLayer && addrHasCoords) {
        const aLat = Number(addr.lat);
        const aLng = Number(addr.lng);
        L.marker([aLat, aLng], {
          icon: window.MapKit.createPinIcon(addr.principal ? "saved" : "dest", addr.principal ? "•" : "★")
        })
          .addTo(state.modalAddrMarkersLayer)
          .bindPopup(
            window.MapKit.buildSafePopup({
              title: addr.etiqueta,
              subtitle: unverified
                ? "Agregada por mensajero · por verificar"
                : addr.principal
                  ? "Dirección principal"
                  : "Dirección adicional",
              extraLines: [
                addr.referencia,
                unverified && Number.isFinite(Number(addr.precision_m))
                  ? `Precisión GPS: ~${Math.round(Number(addr.precision_m))} m`
                  : ""
              ],
              lat: aLat,
              lng: aLng
            })
          );
      }
    });
  }

  async function handleClientModalSubmit() {
    const nombre = $("modal-client-name").value.trim();
    const telefono = $("modal-client-phone").value.trim();

    if (!nombre) {
      showToast("Escribe el nombre del cliente.", "error");
      $("modal-client-name").focus();
      return;
    }

    // Si el usuario llenó referencia o ubicación en el editor (o está editando una dirección)
    // sin pulsar "Guardar dirección en la lista", la guardamos/incorporamos automáticamente.
    const pendingAddr = readModalAddressEditorInput();
    if (pendingAddr.referencia || pendingAddr.coords || state.modalEditingAddrId) {
      const ok = await handleModalSaveAddress();
      if (!ok) return;
    }

    const submitBtn = $("btn-modal-submit");
    submitBtn.disabled = true;

    try {
      if (!state.modalClientId) {
        // Crear nuevo cliente + todas sus direcciones borrador (con o sin ubicación)
        if (!state.modalDraftAddresses.length) {
          showToast("Escribe al menos una dirección con referencia para este cliente.", "error");
          $("modal-addr-ref").focus();
          return;
        }

        const principal =
          state.modalDraftAddresses.find((a) => a.principal) || state.modalDraftAddresses[0];

        const { data: created, error: insErr } = await state.sb
          .from("clientes")
          .insert({
            nombre,
            telefono: telefono || null,
            referencia: principal.referencia || null,
            lat: hasCoords(principal.lat, principal.lng) ? Number(principal.lat) : null,
            lng: hasCoords(principal.lat, principal.lng) ? Number(principal.lng) : null,
            estado: "guardado"
          })
          .select("id")
          .single();

        if (insErr) throw insErr;

        const rowsToInsert = state.modalDraftAddresses.map((a) => ({
          cliente_id: created.id,
          etiqueta: a.etiqueta,
          referencia: a.referencia || null,
          lat: hasCoords(a.lat, a.lng) ? Number(a.lat) : null,
          lng: hasCoords(a.lat, a.lng) ? Number(a.lng) : null,
          principal: a.id === principal.id,
          ubicacion_origen: "farmacia",
          ubicacion_verificada: true,
          ubicacion_agregada_por: null,
          ubicacion_agregada_en: null,
          precision_m: null
        }));

        const { error: addrErr } = await state.sb.from("direcciones").insert(rowsToInsert);
        if (addrErr) throw addrErr;

        showToast("Cliente registrado correctamente.", "success");
      } else {
        // Editar nombre y teléfono del cliente existente
        const { error: updErr } = await state.sb
          .from("clientes")
          .update({ nombre, telefono: telefono || null })
          .eq("id", state.modalClientId);
        if (updErr) throw updErr;

        showToast("Cliente actualizado.", "success");
      }

      closeClientModal();
      await loadAllData();
    } catch (error) {
      console.error("Error guardando cliente:", error);
      showToast(formatSupabaseError("Error al guardar el cliente", error), "error", 7000);
    } finally {
      submitBtn.disabled = false;
    }
  }

  // =============================================================
  // VISTA MENSAJERO (SIN CAMBIOS: OFFLINE, GPS, WAKE LOCK, COLA)
  // =============================================================

  // =============================================================
  // PERSISTENCIA DEL TURNO ACTIVO (localStorage por usuario)
  // =============================================================

  function readActiveShift() {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.ACTIVE_SHIFT);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.userId === "string" && parsed.userId) {
        return {
          userId: parsed.userId,
          startedAt: Number(parsed.startedAt) || Date.now()
        };
      }
      return null;
    } catch {
      return null;
    }
  }

  function saveActiveShift(userId, startedAt = Date.now()) {
    try {
      localStorage.setItem(
        STORAGE_KEYS.ACTIVE_SHIFT,
        JSON.stringify({ userId, startedAt })
      );
    } catch (err) {
      console.warn("No se pudo guardar turno_activo:", err);
    }
  }

  function clearActiveShift() {
    try {
      localStorage.removeItem(STORAGE_KEYS.ACTIVE_SHIFT);
    } catch {
      // Ignorar
    }
  }

  function hasActiveShiftForUser(userId) {
    if (!userId) return false;
    const saved = readActiveShift();
    return Boolean(saved && saved.userId === userId);
  }

  function setTrackingError(message) {
    const errEl = $("tracking-error");
    if (!errEl) return;
    if (message) {
      errEl.textContent = message;
      errEl.classList.remove("hidden");
    } else {
      errEl.textContent = "";
      errEl.classList.add("hidden");
    }
  }

  // ---- Orientación, flecha GPS SVG y modos Libre / Seguir / Rumbo (solo mapa principal del mensajero) ----

  function normalizeAngle(deg) {
    return ((deg % 360) + 360) % 360;
  }

  function shortestAngleDelta(fromDeg, toDeg) {
    return ((toDeg - fromDeg + 540) % 360) - 180;
  }

  function smoothAngle(prevDeg, targetDeg, alpha = NAV_COMPASS_SMOOTH_ALPHA) {
    const cleanTarget = normalizeAngle(targetDeg);
    if (prevDeg === null || !Number.isFinite(prevDeg)) return cleanTarget;
    const delta = shortestAngleDelta(prevDeg, cleanTarget);
    if (Math.abs(delta) < NAV_HEADING_DEADBAND_DEG) return prevDeg;
    return normalizeAngle(prevDeg + delta * alpha);
  }

  function getScreenOrientationAngle() {
    const raw = window.screen?.orientation?.angle ?? window.orientation ?? 0;
    const num = Number(raw);
    return Number.isFinite(num) ? num : 0;
  }

  function extractCompassHeading(ev) {
    if (!ev) return null;
    if (typeof ev.webkitCompassHeading === "number" && Number.isFinite(ev.webkitCompassHeading)) {
      return normalizeAngle(ev.webkitCompassHeading + getScreenOrientationAngle());
    }
    if (typeof ev.alpha === "number" && Number.isFinite(ev.alpha)) {
      return normalizeAngle(360 - ev.alpha + getScreenOrientationAngle());
    }
    return null;
  }

  function buildSelfGpsArrowIcon() {
    return L.divIcon({
      className: "self-gps-pin",
      html:
        '<div class="self-gps-arrow-wrap"><svg class="self-gps-arrow-svg" viewBox="0 0 36 36" width="36" height="36" aria-hidden="true">' +
        '<circle cx="18" cy="18" r="14" fill="rgba(37, 99, 235, 0.18)"></circle>' +
        '<path d="M18 4 L29 29 L18 23.5 L7 29 Z" fill="#2563eb" stroke="#ffffff" stroke-width="2.4" stroke-linejoin="round"></path>' +
        "</svg></div>",
      iconSize: [36, 36],
      iconAnchor: [18, 18]
    });
  }

  function updateCourierSelfArrowRotation(options = { immediate: false }) {
    const markerEl = state.courierSelfMarker?.getElement?.();
    if (!markerEl) return;
    const wrap = markerEl.querySelector(".self-gps-arrow-wrap");
    if (!wrap) return;

    const geoHeading =
      state.nav.smoothedHeading !== null && Number.isFinite(state.nav.smoothedHeading)
        ? state.nav.smoothedHeading
        : 0;
    const mapBearing = Number(state.mainMapCtrl?.getBearing?.() || 0);
    const targetScreenDeg = normalizeAngle(geoHeading + (Number.isFinite(mapBearing) ? mapBearing : 0));

    if (state.nav.arrowDisplayAngle === null || !Number.isFinite(state.nav.arrowDisplayAngle)) {
      state.nav.arrowDisplayAngle = targetScreenDeg;
    } else {
      const delta = shortestAngleDelta(normalizeAngle(state.nav.arrowDisplayAngle), targetScreenDeg);
      state.nav.arrowDisplayAngle += delta;
    }

    wrap.classList.toggle("no-transition", Boolean(options.immediate));
    wrap.style.transform = `rotate(${state.nav.arrowDisplayAngle.toFixed(1)}deg)`;
  }

  function updateCourierSelfGpsOnMap(lat, lng, accuracy) {
    if (state.role !== "mensajero" || !state.map || !window.MapKit.isValidCoords(lat, lng)) return;

    let justCreated = false;
    if (!state.courierSelfMarker) {
      state.courierSelfMarker = L.marker([lat, lng], {
        icon: buildSelfGpsArrowIcon(),
        zIndexOffset: 800,
        interactive: false
      }).addTo(state.map);
      justCreated = true;
    } else {
      state.courierSelfMarker.setLatLng([lat, lng]);
    }

    updateCourierSelfArrowRotation({ immediate: justCreated });

    if (Number.isFinite(accuracy) && accuracy > 0 && accuracy < 1500) {
      if (!state.courierSelfAccuracyCircle) {
        state.courierSelfAccuracyCircle = L.circle([lat, lng], {
          radius: accuracy,
          color: "#2563eb",
          fillColor: "#3b82f6",
          fillOpacity: 0.12,
          weight: 1,
          interactive: false
        }).addTo(state.map);
      } else {
        state.courierSelfAccuracyCircle.setLatLng([lat, lng]);
        state.courierSelfAccuracyCircle.setRadius(accuracy);
      }
    }
  }

  function clearCourierSelfGpsOnMap() {
    if (state.courierSelfMarker) {
      state.courierSelfMarker.remove();
      state.courierSelfMarker = null;
    }
    if (state.courierSelfAccuracyCircle) {
      state.courierSelfAccuracyCircle.remove();
      state.courierSelfAccuracyCircle = null;
    }
    state.nav.arrowDisplayAngle = null;
  }

  function setProgrammaticBearing(targetDeg, opts = { animate: true, duration: 0.35 }) {
    if (!state.mainMapCtrl) return;
    const durationMs = opts && opts.animate ? Math.round((opts.duration ?? 0.35) * 1000) : 0;
    state.nav.isProgrammaticBearingCall = true;
    state.nav.programmaticRotateUntil = Date.now() + durationMs + 140;
    try {
      state.mainMapCtrl.setBearing(normalizeAngle(targetDeg), opts);
    } finally {
      state.nav.isProgrammaticBearingCall = false;
    }
  }

  function resetNorthProgrammatic(opts = { animate: true, duration: 0.35 }) {
    if (!state.mainMapCtrl) return;
    const durationMs = opts && opts.animate ? Math.round((opts.duration ?? 0.35) * 1000) : 0;
    state.nav.isProgrammaticBearingCall = true;
    state.nav.programmaticRotateUntil = Date.now() + durationMs + 140;
    try {
      state.mainMapCtrl.resetNorth(opts);
    } finally {
      state.nav.isProgrammaticBearingCall = false;
    }
    updateCompassButton($("btn-courier-compass"), state.mainMapCtrl);
    updateCourierSelfArrowRotation({ immediate: true });
  }

  function getFollowRecenterDelayMs() {
    const sec = Number(CONFIG.FOLLOW_RECENTER_SECONDS);
    if (Number.isFinite(sec) && sec > 0) return Math.round(sec * 1000);
    return 2000;
  }

  function clearAutoRecenterTimer() {
    if (state.nav.autoRecenterTimer) {
      clearTimeout(state.nav.autoRecenterTimer);
      state.nav.autoRecenterTimer = null;
    }
  }

  function resumeFollowAfterPause() {
    clearAutoRecenterTimer();
    if (
      state.role !== "mensajero" ||
      !state.map ||
      state.nav.mode === "libre" ||
      !state.nav.followPaused ||
      state.nav.isUserInteractingWithMap ||
      document.visibilityState === "hidden"
    ) {
      return;
    }
    // Si el mensajero tiene una ventana emergente abierta, esperar a que la cierre
    if (state.map._popup && typeof state.map._popup.isOpen === "function" && state.map._popup.isOpen()) {
      return;
    }
    state.nav.followPaused = false;
    state.nav.showRecenter = false;
    updateCourierNavModeUI();
    applyNavCameraUpdate({ immediate: true, preserveZoom: true });
  }

  function scheduleAutoRecenter() {
    clearAutoRecenterTimer();
    if (
      state.role !== "mensajero" ||
      state.nav.mode === "libre" ||
      !state.nav.followPaused ||
      state.nav.isUserInteractingWithMap ||
      document.visibilityState === "hidden"
    ) {
      return;
    }
    state.nav.autoRecenterTimer = window.setTimeout(() => {
      state.nav.autoRecenterTimer = null;
      resumeFollowAfterPause();
    }, getFollowRecenterDelayMs());
  }

  function pauseFollowTemporarily(options = { startTimerNow: false }) {
    if (state.role !== "mensajero" || state.nav.mode === "libre") return;
    if (typeof state.map?._stopPitchBearingAnimation === "function") {
      state.map._stopPitchBearingAnimation();
    }
    if (state.nav.cameraThrottleTimer) {
      clearTimeout(state.nav.cameraThrottleTimer);
      state.nav.cameraThrottleTimer = null;
    }
    state.nav.followPaused = true;
    state.nav.showRecenter = true;
    state.nav.lastActiveMode = state.nav.mode;
    updateCourierNavModeUI();
    clearAutoRecenterTimer();
    if (options.startTimerNow && !state.nav.isUserInteractingWithMap) {
      scheduleAutoRecenter();
    }
  }

  function applyNavCameraUpdate(options = { immediate: false, preserveZoom: false }) {
    if (
      state.role !== "mensajero" ||
      !state.map ||
      state.nav.mode === "libre" ||
      state.nav.followPaused ||
      document.visibilityState === "hidden"
    ) {
      return;
    }

    const immediate = Boolean(options.immediate);
    const preserveZoom = Boolean(options.preserveZoom);
    state.nav.lastCameraUpdateAt = Date.now();

    const pos = state.tracking.lastKnownPos;
    if (pos && hasCoords(pos.lat, pos.lng)) {
      const center = state.map.getCenter();
      const distM = haversineMeters(center.lat, center.lng, pos.lat, pos.lng);

      if (immediate) {
        const appView = $("app-view");
        if (appView?.classList.contains("mobile-mode-list")) {
          setMobileViewMode("split");
        }
        const currentZoom = state.map.getZoom();
        const targetZoom = preserveZoom
          ? currentZoom
          : Math.min(COURIER_MAP_MAX_ZOOM, Math.max(currentZoom, 17));
        if (!preserveZoom && Math.abs(targetZoom - currentZoom) >= 0.5) {
          state.map.setView([pos.lat, pos.lng], targetZoom, { animate: true, duration: 0.35 });
        } else if (distM >= 1) {
          state.map.panTo([pos.lat, pos.lng], { animate: true, duration: 0.35, easeLinearity: 0.5 });
        }
      } else if (distM >= NAV_CAMERA_MIN_MOVE_M) {
        state.map.panTo([pos.lat, pos.lng], { animate: true, duration: 0.38, easeLinearity: 0.5 });
      }
    }

    if (state.nav.mode === "seguir") {
      if (isMapRotated(state.mainMapCtrl)) {
        resetNorthProgrammatic({ animate: true, duration: 0.35 });
      }
    } else if (state.nav.mode === "rumbo") {
      const heading = state.nav.smoothedHeading;
      if (heading !== null && Number.isFinite(heading)) {
        const targetBearing = normalizeAngle(-heading);
        const currentBearing = Number(state.mainMapCtrl?.getBearing?.() || 0);
        const delta = Math.abs(shortestAngleDelta(currentBearing, targetBearing));
        if (immediate || delta >= NAV_CAMERA_MIN_ROTATE_DEG) {
          setProgrammaticBearing(targetBearing, { animate: true, duration: 0.35 });
        }
      }
    }
  }

  function scheduleNavCameraUpdate(options = { immediate: false }) {
    if (
      state.role !== "mensajero" ||
      !state.map ||
      state.nav.mode === "libre" ||
      state.nav.followPaused ||
      document.visibilityState === "hidden"
    ) {
      return;
    }

    if (options.immediate) {
      if (state.nav.cameraThrottleTimer) {
        clearTimeout(state.nav.cameraThrottleTimer);
        state.nav.cameraThrottleTimer = null;
      }
      applyNavCameraUpdate({ immediate: true });
      return;
    }

    const elapsed = Date.now() - state.nav.lastCameraUpdateAt;
    if (elapsed >= NAV_CAMERA_MIN_INTERVAL_MS) {
      if (state.nav.cameraThrottleTimer) {
        clearTimeout(state.nav.cameraThrottleTimer);
        state.nav.cameraThrottleTimer = null;
      }
      applyNavCameraUpdate({ immediate: false });
    } else if (!state.nav.cameraThrottleTimer) {
      const waitMs = Math.max(20, NAV_CAMERA_MIN_INTERVAL_MS - elapsed);
      state.nav.cameraThrottleTimer = window.setTimeout(() => {
        state.nav.cameraThrottleTimer = null;
        applyNavCameraUpdate({ immediate: false });
      }, waitMs);
    }
  }

  function ingestCompassHeading(rawHeading) {
    if (rawHeading === null || !Number.isFinite(rawHeading)) return;
    const norm = normalizeAngle(rawHeading);
    state.nav.compassHeading = norm;

    // Si hay un rumbo GPS reciente en movimiento (>= ~1 m/s), priorizar coords.heading
    const hasFreshMovingGps =
      state.nav.lastGpsHeading !== null &&
      Date.now() - state.nav.lastGpsHeadingAt <= NAV_GPS_HEADING_FRESH_MS &&
      Number(state.tracking.lastKnownPos?.speed) >= NAV_MIN_SPEED_FOR_GPS_HEADING_MS;

    if (hasFreshMovingGps) return;

    state.nav.smoothedHeading = smoothAngle(
      state.nav.smoothedHeading,
      norm,
      NAV_COMPASS_SMOOTH_ALPHA
    );
    updateCourierSelfArrowRotation({ immediate: false });

    if (state.nav.mode === "rumbo") {
      scheduleNavCameraUpdate({ immediate: false });
    }
  }

  function handleDeviceOrientationAbsolute(ev) {
    state.nav.hasAbsoluteOrientation = true;
    const heading = extractCompassHeading(ev);
    if (heading !== null) ingestCompassHeading(heading);
  }

  function handleDeviceOrientation(ev) {
    // Evitar mezclar eventos relativos si el dispositivo ya emite deviceorientationabsolute
    if (state.nav.hasAbsoluteOrientation && typeof ev.webkitCompassHeading !== "number") return;
    const heading = extractCompassHeading(ev);
    if (heading !== null) ingestCompassHeading(heading);
  }

  function startCompassListeners() {
    if (state.nav.compassListening) return;
    if (typeof window.DeviceOrientationEvent === "undefined") {
      state.nav.compassPermission = "unsupported";
      return;
    }
    if (state.nav.compassPermission === "denied") return;
    if (document.visibilityState === "hidden") return;

    window.addEventListener("deviceorientationabsolute", handleDeviceOrientationAbsolute, true);
    window.addEventListener("deviceorientation", handleDeviceOrientation, true);
    state.nav.compassListening = true;
  }

  function stopCompassListeners() {
    if (!state.nav.compassListening) return;
    window.removeEventListener("deviceorientationabsolute", handleDeviceOrientationAbsolute, true);
    window.removeEventListener("deviceorientation", handleDeviceOrientation, true);
    state.nav.compassListening = false;
  }

  function requestCompassPermissionFromGesture() {
    if (typeof window.DeviceOrientationEvent === "undefined") {
      state.nav.compassPermission = "unsupported";
      return;
    }

    if (typeof window.DeviceOrientationEvent.requestPermission === "function") {
      if (state.nav.compassPermission === "granted") {
        startCompassListeners();
        return;
      }
      if (state.nav.compassPermission === "denied") return;

      try {
        Promise.resolve(window.DeviceOrientationEvent.requestPermission())
          .then((result) => {
            if (result === "granted") {
              state.nav.compassPermission = "granted";
              if (state.role === "mensajero" && (state.nav.mode !== "libre" || state.tracking.active)) {
                startCompassListeners();
              }
            } else {
              state.nav.compassPermission = "denied";
            }
          })
          .catch(() => {
            // Continuar sin brújula y sin errores si iOS rechaza o no permite el permiso
            state.nav.compassPermission = "denied";
          });
      } catch {
        state.nav.compassPermission = "denied";
      }
      return;
    }

    state.nav.compassPermission = "granted";
    startCompassListeners();
  }

  function ingestCourierGeoCoords(coords) {
    if (!coords) return false;
    const { latitude: lat, longitude: lng, accuracy, heading, speed } = coords;
    if (!window.MapKit.isValidCoords(lat, lng)) return false;

    const validSpeed =
      speed !== null && speed !== undefined && Number.isFinite(Number(speed)) && Number(speed) >= 0
        ? Number(speed)
        : null;
    const validHeading =
      heading !== null &&
      heading !== undefined &&
      Number.isFinite(Number(heading)) &&
      Number(heading) >= 0 &&
      Number(heading) <= 360
        ? normalizeAngle(Number(heading))
        : null;

    state.tracking.lastKnownPos = {
      lat,
      lng,
      accuracy,
      heading: validHeading,
      speed: validSpeed
    };

    if (validHeading !== null && validSpeed !== null && validSpeed >= NAV_MIN_SPEED_FOR_GPS_HEADING_MS) {
      state.nav.lastGpsHeading = validHeading;
      state.nav.lastGpsHeadingAt = Date.now();
      state.nav.smoothedHeading = smoothAngle(
        state.nav.smoothedHeading,
        validHeading,
        NAV_GPS_HEADING_SMOOTH_ALPHA
      );
    } else if (state.nav.compassHeading !== null) {
      state.nav.smoothedHeading = smoothAngle(
        state.nav.smoothedHeading,
        state.nav.compassHeading,
        NAV_COMPASS_SMOOTH_ALPHA
      );
    } else if (state.nav.lastGpsHeading !== null) {
      if (state.nav.smoothedHeading === null) {
        state.nav.smoothedHeading = state.nav.lastGpsHeading;
      }
    } else if (validHeading !== null) {
      state.nav.lastGpsHeading = validHeading;
      state.nav.smoothedHeading = smoothAngle(
        state.nav.smoothedHeading,
        validHeading,
        NAV_GPS_HEADING_SMOOTH_ALPHA
      );
    }

    updateCourierSelfGpsOnMap(lat, lng, accuracy);

    if (state.nav.mode !== "libre") {
      scheduleNavCameraUpdate({ immediate: false });
    }
    return true;
  }

  function handleLocalNavPosition(position) {
    if (state.role !== "mensajero" || state.nav.mode === "libre" || state.tracking.active) return;
    // Solo actualiza posición/flecha/cámara localmente; NUNCA envía ubicación al servidor sin turno activo
    ingestCourierGeoCoords(position.coords);
  }

  function handleLocalNavError(err) {
    if (state.role !== "mensajero" || state.nav.mode === "libre") return;
    if (err && err.code === 1) {
      showToast("Activa el permiso de ubicación para usar el modo de seguimiento.", "error", 3600);
      setCourierNavMode("libre", { fromUserGesture: false });
    }
  }

  function startLocalNavWatch() {
    if (
      state.role !== "mensajero" ||
      state.tracking.active ||
      state.nav.mode === "libre" ||
      document.visibilityState === "hidden"
    ) {
      return;
    }
    if (!("geolocation" in navigator)) {
      showToast("Tu navegador no soporta ubicación GPS.", "error", 3200);
      setCourierNavMode("libre", { fromUserGesture: false });
      return;
    }
    if (state.nav.localWatchId !== null) return;

    state.nav.localWatchId = navigator.geolocation.watchPosition(
      handleLocalNavPosition,
      handleLocalNavError,
      { enableHighAccuracy: true, maximumAge: 3000, timeout: 15000 }
    );
  }

  function stopLocalNavWatch() {
    if (state.nav.localWatchId !== null) {
      navigator.geolocation.clearWatch(state.nav.localWatchId);
      state.nav.localWatchId = null;
    }
  }

  function updateCourierNavModeUI() {
    const modeBtn = $("btn-courier-follow-mode");
    const modeLabel = $("courier-follow-mode-label");
    const recenterBtn = $("btn-courier-recenter");
    const isCourier = state.role === "mensajero";

    if (modeBtn && modeLabel) {
      modeBtn.classList.toggle("hidden", !isCourier);
      const labelMap = {
        libre: "Libre",
        seguir: "Seguir",
        rumbo: "Rumbo"
      };
      const label = labelMap[state.nav.mode] || "Libre";
      modeBtn.dataset.mode = state.nav.mode;
      modeLabel.textContent = label;
      modeBtn.setAttribute("aria-label", `Modo de seguimiento del mapa: ${label}`);
    }

    if (recenterBtn) {
      recenterBtn.classList.toggle("hidden", !isCourier || !state.nav.showRecenter);
    }
  }

  function setCourierNavMode(nextMode, options = {}) {
    const valid = nextMode === "seguir" || nextMode === "rumbo" ? nextMode : "libre";
    const fromUserGesture = Boolean(options.fromUserGesture);
    const keepRecenter = Boolean(options.keepRecenter);

    if (fromUserGesture && valid !== "libre") {
      requestCompassPermissionFromGesture();
    }

    clearAutoRecenterTimer();
    state.nav.followPaused = false;
    state.nav.mode = valid;

    if (valid !== "libre") {
      state.nav.lastActiveMode = valid;
      state.nav.showRecenter = false;
      if (!state.tracking.active) {
        startLocalNavWatch();
      }
      if (state.nav.compassPermission === "granted") {
        startCompassListeners();
      }
      if (valid === "seguir") {
        resetNorthProgrammatic({ animate: true, duration: 0.35 });
      }
      scheduleNavCameraUpdate({ immediate: true });
    } else {
      if (state.nav.cameraThrottleTimer) {
        clearTimeout(state.nav.cameraThrottleTimer);
        state.nav.cameraThrottleTimer = null;
      }
      stopLocalNavWatch();
      stopCompassListeners();
      if (!keepRecenter) {
        state.nav.showRecenter = false;
      }
    }

    updateCourierNavModeUI();
  }

  function cycleCourierNavMode() {
    if (state.role !== "mensajero") return;
    const order = ["libre", "seguir", "rumbo"];
    const idx = order.indexOf(state.nav.mode);
    const next = order[(idx + 1) % order.length];
    setCourierNavMode(next, { fromUserGesture: true });
  }

  function detachFollowModeToFree() {
    if (state.role !== "mensajero" || state.nav.mode === "libre") return;
    if (typeof state.map?._stopPitchBearingAnimation === "function") {
      state.map._stopPitchBearingAnimation();
    }
    state.nav.lastActiveMode = state.nav.mode;
    state.nav.showRecenter = true;
    setCourierNavMode("libre", { fromUserGesture: false, keepRecenter: true });
  }

  function recenterCourierMap() {
    if (state.role !== "mensajero") return;
    if (state.nav.mode !== "libre" && state.nav.followPaused) {
      clearAutoRecenterTimer();
      state.nav.followPaused = false;
      state.nav.showRecenter = false;
      updateCourierNavModeUI();
      applyNavCameraUpdate({ immediate: true, preserveZoom: true });
      return;
    }
    const target = state.nav.lastActiveMode || "seguir";
    setCourierNavMode(target, { fromUserGesture: true });
  }

  function resetCourierNavState() {
    clearAutoRecenterTimer();
    if (state.nav.cameraThrottleTimer) {
      clearTimeout(state.nav.cameraThrottleTimer);
      state.nav.cameraThrottleTimer = null;
    }
    stopLocalNavWatch();
    stopCompassListeners();
    state.nav.mode = "libre";
    state.nav.lastActiveMode = null;
    state.nav.showRecenter = false;
    state.nav.followPaused = false;
    state.nav.isUserInteractingWithMap = false;
    state.nav.compassHeading = null;
    state.nav.lastGpsHeading = null;
    state.nav.lastGpsHeadingAt = 0;
    state.nav.smoothedHeading = null;
    state.nav.arrowDisplayAngle = null;
    state.nav.lastCameraUpdateAt = 0;
    state.nav.programmaticRotateUntil = 0;
    state.nav.userMultiTouchActive = false;
    updateCourierNavModeUI();
  }

  function updateTrackingMetaUI() {
    const metaEl = $("tracking-meta");
    if (!metaEl || !state.tracking.active) return;

    const parts = [];
    if (!navigator.onLine) {
      parts.push("Sin conexión · Envío pausado (GPS local activo)");
    } else if (state.tracking.lastSentAt) {
      parts.push(`Último envío: ${formatTimeAgo(state.tracking.lastSentAt)}`);
    } else {
      parts.push("Obteniendo señal GPS...");
    }

    const acc = state.tracking.lastKnownPos?.accuracy;
    if (Number.isFinite(acc)) parts.push(`Precisión ~${Math.round(acc)} m`);
    if (state.tracking.wakeLock) parts.push("Pantalla activa");

    metaEl.textContent = parts.join(" · ");
  }

  function closeCourierMenu() {
    $("courier-menu-dropdown")?.classList.add("hidden");
    $("btn-courier-menu")?.setAttribute("aria-expanded", "false");
  }

  function checkCourierIdleReminder() {
    const idleBanner = $("courier-idle-banner");
    if (!idleBanner) return;

    if (!state.tracking.active || state.role !== "mensajero") {
      state.tracking.idleSince = null;
      state.tracking.idleDismissed = false;
      idleBanner.classList.add("hidden");
      return;
    }

    const pendingCount = getMyDeliveries().length;
    if (pendingCount > 0) {
      state.tracking.idleSince = null;
      state.tracking.idleDismissed = false;
      idleBanner.classList.add("hidden");
      return;
    }

    if (!state.tracking.idleSince) {
      state.tracking.idleSince = Date.now();
    }

    const elapsed = Date.now() - state.tracking.idleSince;
    if (!state.tracking.idleDismissed && elapsed >= IDLE_REMINDER_MS) {
      idleBanner.classList.remove("hidden");
    } else {
      idleBanner.classList.add("hidden");
    }
  }

  function updateShiftToggleUI() {
    const btn = $("btn-shift-toggle");
    const banner = $("tracking-banner");
    const menuEndShift = $("btn-menu-end-shift");
    if (!btn || !banner) return;

    if (state.tracking.active) {
      // Ocultar el botón grande para no estorbar en Lista, Mapa ni Dividido
      btn.classList.add("hidden");
      banner.classList.remove("hidden");
      menuEndShift?.classList.remove("hidden");
      updateTrackingMetaUI();
      checkCourierIdleReminder();
    } else {
      btn.textContent = "▶ Iniciar turno";
      btn.classList.remove("hidden");
      banner.classList.add("hidden");
      menuEndShift?.classList.add("hidden");
      $("courier-idle-banner")?.classList.add("hidden");
    }

    renderCourierCashUI();
  }

  // ---- Contador local de efectivo cobrado en el turno (solo mensajero, informativo) ----

  function formatCashEntryTime(isoString) {
    if (!isoString) return "";
    const date = new Date(isoString);
    if (Number.isNaN(date.getTime())) return "";
    try {
      return date.toLocaleTimeString("es-DO", {
        hour: "2-digit",
        minute: "2-digit"
      });
    } catch {
      return date.toTimeString().slice(0, 5);
    }
  }

  function normalizeCashEntry(raw) {
    if (!raw || !raw.entrega_id) return null;

    const pagoTotal = toValidMoneyOrNull(
      raw.pago_total !== undefined ? raw.pago_total : raw.monto
    );
    const rawRecibido = toValidMoneyOrNull(
      raw.monto_recibido !== undefined ? raw.monto_recibido : raw.pago_efectivo_recibido
    );
    // Regla: sumar lo recibido del cliente; si no se indicó billete pero sí pago_total, usar pago_total
    const montoRecibido = rawRecibido !== null ? rawRecibido : pagoTotal;
    const sinMonto = montoRecibido === null;
    const devuelta =
      montoRecibido !== null && pagoTotal !== null
        ? Math.max(0, Math.round((montoRecibido - pagoTotal) * 100) / 100)
        : null;

    return {
      ...raw,
      pago_total: pagoTotal,
      monto_recibido: montoRecibido,
      devuelta,
      monto: montoRecibido,
      sin_monto: sinMonto
    };
  }

  function computeCashSummary(entries) {
    let totalRecibido = 0;
    let totalDevuelta = 0;
    let totalNeto = 0;
    let withAmountCount = 0;
    let noAmountCount = 0;

    (entries || []).forEach((raw) => {
      const item = normalizeCashEntry(raw);
      if (!item) return;

      if (!item.sin_monto && item.monto_recibido !== null) {
        totalRecibido = Math.round((totalRecibido + item.monto_recibido) * 100) / 100;
        const dev = item.devuelta !== null ? item.devuelta : 0;
        totalDevuelta = Math.round((totalDevuelta + dev) * 100) / 100;
        const neto =
          item.pago_total !== null
            ? item.pago_total
            : Math.max(0, Math.round((item.monto_recibido - dev) * 100) / 100);
        totalNeto = Math.round((totalNeto + neto) * 100) / 100;
        withAmountCount += 1;
      } else {
        noAmountCount += 1;
      }
    });

    return {
      totalRecibido,
      totalDevuelta,
      totalNeto,
      withAmountCount,
      noAmountCount
    };
  }

  function cancelPendingCashResetUndo() {
    if (!state.pendingCashResetUndo) return;
    clearTimeout(state.pendingCashResetUndo.timerId);
    state.pendingCashResetUndo.toastEl?.remove();
    state.pendingCashResetUndo = null;
  }

  function renderCourierCashModal() {
    if (!state.cashModalOpen) return;
    const totalReceivedEl = $("cash-modal-total-received");
    const totalChangeEl = $("cash-modal-total-change");
    const totalNetEl = $("cash-modal-total-net");
    const noAmountEl = $("cash-modal-no-amount");
    const listEl = $("cash-modal-list");
    if (!totalReceivedEl || !totalChangeEl || !totalNetEl || !noAmountEl || !listEl) return;

    const summary = computeCashSummary(state.cashEntries);
    totalReceivedEl.textContent = formatDOP(summary.totalRecibido) || "RD$ 0";
    totalChangeEl.textContent = formatDOP(summary.totalDevuelta) || "RD$ 0";
    totalNetEl.textContent = formatDOP(summary.totalNeto) || "RD$ 0";

    if (summary.noAmountCount > 0) {
      noAmountEl.textContent =
        summary.noAmountCount === 1
          ? "1 entrega en efectivo sin monto (no incluida)"
          : `${summary.noAmountCount} entregas en efectivo sin monto (no incluidas)`;
      noAmountEl.classList.remove("hidden");
    } else {
      noAmountEl.textContent = "";
      noAmountEl.classList.add("hidden");
    }

    listEl.replaceChildren();

    if (!state.cashEntries.length) {
      listEl.append(
        el(
          "div",
          { className: "empty-state" },
          el("strong", { textContent: "Sin entregas en efectivo en este turno" }),
          el("span", {
            textContent:
              "Las entregas cobradas en efectivo aparecerán aquí automáticamente."
          })
        )
      );
      return;
    }

    state.cashEntries.forEach((raw) => {
      const entry = normalizeCashEntry(raw);
      if (!entry) return;
      const timeLabel = formatCashEntryTime(entry.hora);

      const topRow = el(
        "div",
        { className: "cash-entry-top" },
        el("span", {
          className: "cash-entry-name",
          textContent: entry.cliente_nombre || "Cliente"
        }),
        timeLabel ? el("span", { className: "cash-entry-time", textContent: timeLabel }) : null
      );

      let detailNode;
      if (entry.sin_monto || entry.monto_recibido === null) {
        detailNode = el("span", {
          className: "cash-entry-amount is-missing",
          textContent: "Sin monto"
        });
      } else {
        const recText = formatDOP(entry.monto_recibido) || "RD$ 0";
        const devText = entry.devuelta !== null ? formatDOP(entry.devuelta) || "RD$ 0" : "—";
        const cobText = entry.pago_total !== null ? formatDOP(entry.pago_total) || "RD$ 0" : "—";
        detailNode = el("span", {
          className: "cash-entry-breakdown",
          textContent: `recibido ${recText}, devuelta ${devText}, cobrado ${cobText}`
        });
      }

      listEl.append(el("div", { className: "cash-entry-row" }, topRow, detailNode));
    });
  }

  function renderCourierCashUI() {
    const bar = $("courier-cash-bar");
    const textEl = $("courier-cash-bar-text");
    const menuResetBtn = $("btn-menu-reset-cash");
    const visible = state.role === "mensajero" && state.tracking.active;

    if (bar) {
      const wasHidden = bar.classList.contains("hidden");
      bar.classList.toggle("hidden", !visible);
      if (visible && textEl) {
        const summary = computeCashSummary(state.cashEntries);
        textEl.textContent = `Efectivo por entregar: ${formatDOP(summary.totalRecibido) || "RD$ 0"}`;
      }
      if (wasHidden !== !visible && state.map) {
        window.setTimeout(() => state.map?.invalidateSize(), 60);
      }
    }

    if (menuResetBtn) {
      menuResetBtn.classList.toggle("hidden", !visible);
    }

    if (!visible && state.cashModalOpen) {
      closeCourierCashModal();
    } else if (state.cashModalOpen) {
      renderCourierCashModal();
    }
  }

  function openCourierCashModal() {
    if (state.role !== "mensajero" || !state.tracking.active) return;
    state.cashModalOpen = true;
    renderCourierCashModal();
    $("courier-cash-modal")?.classList.remove("hidden");
  }

  function closeCourierCashModal() {
    state.cashModalOpen = false;
    $("courier-cash-modal")?.classList.add("hidden");
  }

  async function loadCourierCashEntries() {
    if (state.role !== "mensajero" || !window.OfflineDB || !state.userId) {
      state.cashEntries = [];
      renderCourierCashUI();
      return;
    }
    try {
      const rows = await window.OfflineDB.getCashEntries(state.userId);
      const normalized = [];
      const toPersist = [];
      (Array.isArray(rows) ? rows : []).forEach((raw) => {
        const norm = normalizeCashEntry(raw);
        if (!norm) return;
        normalized.push(norm);
        const changed =
          raw.monto_recibido !== norm.monto_recibido ||
          raw.pago_total !== norm.pago_total ||
          raw.devuelta !== norm.devuelta ||
          raw.sin_monto !== norm.sin_monto;
        if (changed) toPersist.push(norm);
      });
      state.cashEntries = normalized;
      if (toPersist.length) {
        window.OfflineDB.putManyCashEntries(toPersist).catch((err) => {
          console.warn("No se pudieron recalcular registros de efectivo en IndexedDB:", err);
        });
      }
    } catch (err) {
      console.warn("No se pudo leer el efectivo cobrado en IndexedDB:", err);
      state.cashEntries = [];
    }
    renderCourierCashUI();
  }

  function recordCashForDelivery(client) {
    if (state.role !== "mensajero" || !state.tracking.active || !client || !client.id) return;
    const metodo = String(client.pago_metodo || "").trim().toLowerCase();
    if (metodo !== "efectivo") return;

    const pagoTotal = toValidMoneyOrNull(client.pago_total);
    const pagoEfectivoRecibido = toValidMoneyOrNull(client.pago_efectivo_recibido);
    const activeShift = readActiveShift();
    const record = normalizeCashEntry({
      entrega_id: client.id,
      user_id: state.userId || null,
      shift_started_at: activeShift?.startedAt || Date.now(),
      cliente_nombre: String(client.nombre || "Cliente").trim() || "Cliente",
      pago_total: pagoTotal,
      pago_efectivo_recibido: pagoEfectivoRecibido,
      monto_recibido: pagoEfectivoRecibido !== null ? pagoEfectivoRecibido : pagoTotal,
      hora: new Date().toISOString()
    });
    if (!record) return;

    // Evitar duplicados por entrega_id en memoria e IndexedDB
    const idx = state.cashEntries.findIndex((e) => e.entrega_id === record.entrega_id);
    if (idx >= 0) {
      state.cashEntries[idx] = record;
    } else {
      state.cashEntries.push(record);
    }

    renderCourierCashUI();

    if (window.OfflineDB) {
      window.OfflineDB.putCashEntry(record).catch((err) => {
        console.warn("No se pudo guardar el registro de efectivo:", err);
      });
    }
  }

  function removeCashForDelivery(clientId) {
    if (!clientId) return;
    const beforeLen = state.cashEntries.length;
    state.cashEntries = state.cashEntries.filter((e) => e.entrega_id !== clientId);
    if (state.cashEntries.length !== beforeLen) {
      renderCourierCashUI();
    }
    if (window.OfflineDB) {
      window.OfflineDB.deleteCashEntry(clientId).catch((err) => {
        console.warn("No se pudo eliminar el registro de efectivo:", err);
      });
    }
  }

  function showCashResetUndoToast(onUndo) {
    const container = $("toast-container");
    if (!container) return null;

    const undoBtn = el("button", {
      type: "button",
      className: "toast-undo-btn",
      textContent: "Deshacer",
      onClick: () => onUndo()
    });

    const toast = el(
      "div",
      { className: "toast toast-undo", dataset: { undoType: "cash-reset" } },
      el("span", { textContent: "Efectivo cobrado reiniciado" }),
      undoBtn
    );

    container.append(toast);
    return toast;
  }

  async function undoCourierCashReset() {
    const pending = state.pendingCashResetUndo;
    if (!pending) return;

    clearTimeout(pending.timerId);
    pending.toastEl?.remove();
    state.pendingCashResetUndo = null;

    if (window.OfflineDB && pending.snapshot.length) {
      try {
        await window.OfflineDB.putManyCashEntries(pending.snapshot);
      } catch (err) {
        console.warn("No se pudo restaurar el efectivo cobrado:", err);
      }
      await loadCourierCashEntries();
    } else {
      // Preservar cualquier entrega marcada durante los 6 s junto con el snapshot
      const byId = new Map();
      pending.snapshot.forEach((e) => byId.set(e.entrega_id, e));
      state.cashEntries.forEach((e) => byId.set(e.entrega_id, e));
      state.cashEntries = [...byId.values()].sort((a, b) =>
        String(a.hora || "").localeCompare(String(b.hora || ""))
      );
      renderCourierCashUI();
    }
  }

  function resetCourierCashWithUndo() {
    if (state.role !== "mensajero" || !state.tracking.active) return;
    closeCourierMenu();
    closeCourierCashModal();
    cancelPendingCashResetUndo();

    const snapshot = state.cashEntries.map((e) => ({ ...e }));
    state.cashEntries = [];
    renderCourierCashUI();

    if (window.OfflineDB) {
      window.OfflineDB.clearCashEntries().catch((err) => {
        console.warn("No se pudo limpiar el efectivo cobrado:", err);
      });
    }

    const toastEl = showCashResetUndoToast(() => {
      undoCourierCashReset();
    });

    const timerId = window.setTimeout(() => {
      if (state.pendingCashResetUndo) {
        state.pendingCashResetUndo.toastEl?.remove();
        state.pendingCashResetUndo = null;
      }
    }, UNDO_WINDOW_MS);

    state.pendingCashResetUndo = { snapshot, timerId, toastEl };
  }

  async function requestWakeLock() {
    if (!("wakeLock" in navigator) || !state.tracking.active) return;
    try {
      state.tracking.wakeLock = await navigator.wakeLock.request("screen");
      state.tracking.wakeLock.addEventListener("release", () => {
        state.tracking.wakeLock = null;
        updateTrackingMetaUI();
      });
      updateTrackingMetaUI();
    } catch (err) {
      console.warn("Screen Wake Lock no disponible:", err);
    }
  }

  async function releaseWakeLock() {
    if (state.tracking.wakeLock) {
      try {
        await state.tracking.wakeLock.release();
      } catch {
        // Ignorar si ya fue liberado
      }
      state.tracking.wakeLock = null;
    }
  }

  async function sendLocationUpsert(lat, lng, accuracy) {
    if (
      !state.tracking.active ||
      !state.sb ||
      !state.userId ||
      !state.courierName ||
      state.tracking.isSending
    ) {
      return;
    }
    if (!navigator.onLine) {
      updateTrackingMetaUI();
      return;
    }

    state.tracking.isSending = true;
    try {
      const { error } = await state.sb.from("ubicaciones_mensajeros").upsert(
        {
          mensajero_id: state.userId,
          nombre: state.courierName,
          lat,
          lng,
          precision_m: Number.isFinite(accuracy) ? Math.round(accuracy) : null,
          actualizado_en: new Date().toISOString(),
          activo: true
        },
        { onConflict: "mensajero_id" }
      );

      if (error) {
        if (isLikelyNetworkError(error)) {
          updateTrackingMetaUI();
          return;
        }
        console.error("Error enviando ubicación:", error);
        setTrackingError(formatSupabaseError("No se pudo enviar tu ubicación", error));
        return;
      }

      state.tracking.lastSentAt = Date.now();
      state.tracking.lastSentCoords = [lat, lng];
      setTrackingError("");
      updateTrackingMetaUI();
    } catch (err) {
      if (!isLikelyNetworkError(err)) console.error("Error enviando ubicación:", err);
      updateTrackingMetaUI();
    } finally {
      state.tracking.isSending = false;
    }
  }

  function handleGeoPosition(position) {
    if (!state.tracking.active) return;

    const { latitude: lat, longitude: lng, accuracy } = position.coords;
    if (!ingestCourierGeoCoords(position.coords)) return;

    state.tracking.lastGeoFixAt = Date.now();
    setTrackingError("");

    if (!navigator.onLine) {
      updateTrackingMetaUI();
      return;
    }

    const now = Date.now();
    const isFirstFix = !state.tracking.lastSentAt || !state.tracking.lastSentCoords;
    if (isFirstFix) {
      sendLocationUpsert(lat, lng, accuracy);
      return;
    }

    const elapsedMs = now - state.tracking.lastSentAt;
    if (elapsedMs < TRACKING_MIN_INTERVAL_MS) {
      updateTrackingMetaUI();
      return;
    }

    const movedMeters = haversineMeters(
      state.tracking.lastSentCoords[0],
      state.tracking.lastSentCoords[1],
      lat,
      lng
    );

    if (movedMeters > TRACKING_MIN_DISTANCE_M || elapsedMs >= TRACKING_MAX_HEARTBEAT_MS) {
      sendLocationUpsert(lat, lng, accuracy);
    } else {
      updateTrackingMetaUI();
    }
  }

  function handleGeoError(err) {
    if (!state.tracking.active) return;
    if (err.code === 1) {
      // NO terminar el turno: mantenerlo activo para reintentar al tocar el aviso o reabrir la app
      if (state.tracking.watchId !== null) {
        navigator.geolocation.clearWatch(state.tracking.watchId);
        state.tracking.watchId = null;
      }
      setTrackingError(
        "Activa el permiso de ubicación del navegador y toca aquí para reintentar."
      );
    } else if (err.code === 2) {
      setTrackingError(
        "Activa la ubicación del celular (GPS) y toca aquí para reintentar."
      );
    } else if (err.code === 3) {
      setTrackingError("Sin señal GPS por el momento. Buscando señal...");
    } else {
      setTrackingError("No se pudo obtener tu ubicación. Toca aquí para reintentar.");
    }
  }

  function ensureGeoWatchRunning(forceRestart = false) {
    if (!state.tracking.active) return;
    if (!("geolocation" in navigator)) {
      setTrackingError("Tu navegador no soporta ubicación GPS.");
      return;
    }

    if (forceRestart && state.tracking.watchId !== null) {
      navigator.geolocation.clearWatch(state.tracking.watchId);
      state.tracking.watchId = null;
    }

    if (state.tracking.watchId === null) {
      state.tracking.watchId = navigator.geolocation.watchPosition(
        handleGeoPosition,
        handleGeoError,
        { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 }
      );
    }
  }

  async function syncShiftActiveFlagOnline() {
    if (!state.sb || !state.userId || !navigator.onLine || !state.tracking.active) return;
    try {
      await state.sb
        .from("ubicaciones_mensajeros")
        .update({ activo: true, actualizado_en: new Date().toISOString() })
        .eq("mensajero_id", state.userId);
    } catch {
      // Si falla la red, el próximo GPS fix online hará el upsert
    }
  }

  function startShiftTimers() {
    if (!state.tracking.heartbeatTimer) {
      state.tracking.heartbeatTimer = window.setInterval(() => {
        if (!state.tracking.active || !state.tracking.lastKnownPos) return;
        if (Date.now() - state.tracking.lastSentAt >= TRACKING_MAX_HEARTBEAT_MS) {
          const { lat, lng, accuracy } = state.tracking.lastKnownPos;
          sendLocationUpsert(lat, lng, accuracy);
        }
      }, 30_000);
    }

    if (!state.tracking.uiTickTimer) {
      state.tracking.uiTickTimer = window.setInterval(() => {
        updateTrackingMetaUI();
        checkCourierIdleReminder();
      }, 5_000);
    }
  }

  function startShiftTracking(options = { resumed: false }) {
    const isResumed = Boolean(options.resumed);
    if (!("geolocation" in navigator)) {
      setTrackingError("Tu navegador no soporta ubicación GPS.");
      return;
    }

    // Cancelar cualquier "Terminar turno" offline pendiente si se vuelve a iniciar turno
    if (window.OfflineDB) {
      window.OfflineDB.deleteMeta("pending_end_shift").catch(() => {});
    }

    // Detener el watch local si existía para evitar duplicarlo con el watch del turno
    stopLocalNavWatch();

    setTrackingError("");
    state.tracking.active = true;
    state.tracking.lastSentAt = 0;
    state.tracking.lastSentCoords = null;
    state.tracking.lastGeoFixAt = 0;
    state.tracking.idleSince = getMyDeliveries().length === 0 ? Date.now() : null;
    state.tracking.idleDismissed = false;

    if (!isResumed && state.userId) {
      saveActiveShift(state.userId, Date.now());
      cancelPendingCashResetUndo();
      state.cashEntries = [];
      if (window.OfflineDB) {
        window.OfflineDB.clearCashEntries().catch((err) => {
          console.warn("No se pudo reiniciar efectivo al iniciar turno:", err);
        });
      }
    }

    updateShiftToggleUI();
    requestWakeLock();
    ensureGeoWatchRunning(true);
    startShiftTimers();

    if (isResumed) {
      loadCourierCashEntries();
      // Marcar activo = true en el servidor al retomar (el primer fix actualizará lat/lng)
      syncShiftActiveFlagOnline();
    } else {
      showToast("Turno iniciado. Compartiendo ubicación.", "success", 2400);
    }
  }

  async function queueOfflineEndShift(userId) {
    if (!window.OfflineDB || !userId) return;
    await window.OfflineDB.setMeta("pending_end_shift", {
      userId,
      endedAt: new Date().toISOString()
    });
  }

  async function flushPendingEndShift() {
    if (!window.OfflineDB || !state.sb || !state.userId || !navigator.onLine) return false;
    // Si el mensajero volvió a activar un turno, no sobrescribir con activo = false
    if (state.tracking.active) {
      await window.OfflineDB.deleteMeta("pending_end_shift").catch(() => {});
      return false;
    }

    const pending = await window.OfflineDB.getMeta("pending_end_shift");
    if (!pending || pending.userId !== state.userId) return false;

    try {
      const { error } = await state.sb
        .from("ubicaciones_mensajeros")
        .update({ activo: false, actualizado_en: pending.endedAt || new Date().toISOString() })
        .eq("mensajero_id", state.userId);

      if (error) {
        if (isLikelyNetworkError(error)) return true; // reintentar luego
        console.warn("No se pudo sincronizar fin de turno:", error);
        return false;
      }

      await window.OfflineDB.deleteMeta("pending_end_shift");
      return false;
    } catch (err) {
      if (isLikelyNetworkError(err)) return true;
      return false;
    }
  }

  async function stopShiftTracking(options = { keepError: false, notify: false, clearPersisted: true }) {
    const wasActive = state.tracking.active;
    const currentUserId = state.userId;
    state.tracking.active = false;
    state.tracking.idleSince = null;
    state.tracking.idleDismissed = false;

    if (options.clearPersisted !== false) {
      clearActiveShift();
    }

    if (state.tracking.watchId !== null) {
      navigator.geolocation.clearWatch(state.tracking.watchId);
      state.tracking.watchId = null;
    }
    if (state.tracking.heartbeatTimer) {
      clearInterval(state.tracking.heartbeatTimer);
      state.tracking.heartbeatTimer = null;
    }
    if (state.tracking.uiTickTimer) {
      clearInterval(state.tracking.uiTickTimer);
      state.tracking.uiTickTimer = null;
    }

    await releaseWakeLock();
    if (state.nav.mode === "libre") {
      clearCourierSelfGpsOnMap();
      stopCompassListeners();
    } else if (state.role === "mensajero" && document.visibilityState === "visible") {
      startLocalNavWatch();
    }
    closeCourierMenu();
    closeCourierCashModal();
    cancelPendingCashResetUndo();
    if (!options.keepError) setTrackingError("");
    updateShiftToggleUI();

    if (state.sb && currentUserId) {
      if (navigator.onLine) {
        try {
          const { error } = await state.sb
            .from("ubicaciones_mensajeros")
            .update({ activo: false, actualizado_en: new Date().toISOString() })
            .eq("mensajero_id", currentUserId);
          if (error) {
            if (isLikelyNetworkError(error)) {
              await queueOfflineEndShift(currentUserId);
            } else {
              console.warn("No se pudo marcar turno como inactivo:", error);
            }
          } else if (window.OfflineDB) {
            await window.OfflineDB.deleteMeta("pending_end_shift").catch(() => {});
          }
        } catch (err) {
          if (isLikelyNetworkError(err)) {
            await queueOfflineEndShift(currentUserId);
          }
        }
      } else {
        await queueOfflineEndShift(currentUserId);
      }
    }

    if (wasActive && options.notify) {
      showToast("Turno terminado.", "info", 2400);
    }
  }

  function isWifiConnection() {
    const conn =
      navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    // Solo descargar automáticamente cuando el navegador confirma explícitamente WiFi
    return Boolean(conn && conn.type === "wifi");
  }

  async function probeOfflineMapSize() {
    if (state.offlineMapSizeChecked || !navigator.onLine) return;
    state.offlineMapSizeChecked = true;
    try {
      const resp = await fetch(window.MapKit.getPmtilesAbsoluteUrl(CONFIG), {
        method: "HEAD",
        cache: "no-store"
      });
      const len = Number(resp.headers.get("content-length"));
      if (resp.ok && Number.isFinite(len) && len > 0) {
        state.offlineMapSizeLabel = formatBytesMB(len);
        if (!state.offlineMapDownloaded && !state.mapDownloadInProgress) {
          const statusEl = $("menu-map-status");
          if (statusEl) statusEl.textContent = `Descargar (${state.offlineMapSizeLabel})`;
        }
      }
    } catch {
      // Mantener estimación por defecto
    }
  }

  async function checkOfflineMapStatus() {
    const statusEl = $("menu-map-status");
    const dotEl = $("courier-menu-dot");
    const btn = $("btn-menu-offline-map");
    if (!statusEl || !btn) return false;

    if (!("caches" in window)) {
      state.offlineMapDownloaded = false;
      statusEl.textContent = "No compatible";
      statusEl.classList.remove("ready");
      dotEl?.classList.add("hidden");
      btn.disabled = true;
      return false;
    }

    try {
      const cache = await caches.open(getMapCacheName());
      const cacheKey = new Request(window.MapKit.getPmtilesAbsoluteUrl(CONFIG), { method: "GET" });
      const cached = await cache.match(cacheKey);

      if (cached) {
        state.offlineMapDownloaded = true;
        statusEl.textContent = "Descargado ✓";
        statusEl.classList.add("ready");
        dotEl?.classList.add("hidden");
        $("menu-map-progress-wrap")?.classList.add("hidden");
        return true;
      }

      state.offlineMapDownloaded = false;
      statusEl.textContent = `Descargar (${state.offlineMapSizeLabel})`;
      statusEl.classList.remove("ready");
      dotEl?.classList.remove("hidden");
      probeOfflineMapSize();
      return false;
    } catch (err) {
      console.warn("Error comprobando caché del mapa:", err);
      return false;
    }
  }

  async function downloadOfflineMap(options = { silent: false }) {
    const silent = Boolean(options.silent);
    if (state.mapDownloadInProgress || state.offlineMapDownloaded) return;
    if (!navigator.onLine) {
      if (!silent) showToast("Necesitas conexión a internet para descargar el mapa.", "error");
      return;
    }
    if (!("caches" in window)) {
      if (!silent) showToast("Tu navegador no soporta caché offline para mapas.", "error");
      return;
    }

    const btn = $("btn-menu-offline-map");
    const statusEl = $("menu-map-status");
    const progressWrap = $("menu-map-progress-wrap");
    const progressBar = $("menu-map-progress-bar");

    state.mapDownloadInProgress = true;
    if (btn) btn.disabled = true;
    if (statusEl) statusEl.textContent = "Descargando...";
    progressWrap?.classList.remove("hidden");
    if (progressBar) progressBar.style.width = "0%";

    try {
      const pmtilesUrl = window.MapKit.getPmtilesAbsoluteUrl(CONFIG);
      const response = await fetch(pmtilesUrl, { cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status} al descargar el mapa PMTiles.`);

      const totalBytes = Number(response.headers.get("content-length")) || 0;
      const etag = response.headers.get("etag");
      let blob;

      if (response.body && typeof response.body.getReader === "function") {
        const reader = response.body.getReader();
        const chunks = [];
        let received = 0;

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          received += value.byteLength;

          if (totalBytes > 0) {
            const pct = Math.min(100, Math.round((received / totalBytes) * 100));
            if (progressBar) progressBar.style.width = `${pct}%`;
            if (statusEl) statusEl.textContent = `${pct}%`;
          } else if (progressBar) {
            progressBar.style.width = "60%";
          }
        }
        blob = new Blob(chunks, { type: "application/octet-stream" });
      } else {
        blob = await response.blob();
      }

      if (progressBar) progressBar.style.width = "100%";

      const cache = await caches.open(getMapCacheName());
      const cacheKey = new Request(pmtilesUrl, { method: "GET" });
      const storableResponse = new Response(blob, {
        status: 200,
        statusText: "OK",
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(blob.size),
          "Accept-Ranges": "bytes",
          "ETag": etag || `"pmtiles-offline-${blob.size}"`
        }
      });

      await cache.put(cacheKey, storableResponse);
      state.mainMapCtrl?.remountBasemap();
      await checkOfflineMapStatus();
    } catch (err) {
      console.error("Error descargando mapa offline:", err);
      if (!silent) {
        showToast("No se pudo descargar el mapa offline.", "error", 4500);
      }
    } finally {
      state.mapDownloadInProgress = false;
      if (btn) btn.disabled = false;
      window.setTimeout(() => progressWrap?.classList.add("hidden"), 400);
      await checkOfflineMapStatus();
    }
  }

  function scheduleQueueRetry(delayMs = 10_000) {
    if (state.queueRetryTimer) {
      clearTimeout(state.queueRetryTimer);
      state.queueRetryTimer = null;
    }
    state.queueRetryTimer = window.setTimeout(() => {
      state.queueRetryTimer = null;
      if (state.role === "mensajero" && navigator.onLine) flushOfflineQueue();
    }, delayMs);
  }

  async function enqueueOfflineDelivered(client, options = { commitAfter: 0, scheduleRetry: true }) {
    const info = getActiveDeliveryInfo(client);
    await window.OfflineDB.enqueueDeliveredAction({
      cliente_id: client.id,
      cliente_nombre: client.nombre,
      destino_etiqueta: info.etiqueta,
      expected_mensajero: state.courierName,
      expected_turno: client.turno || null,
      expected_destino_lat: info.hasLocation ? info.lat : null,
      expected_destino_lng: info.hasLocation ? info.lng : null,
      expected_destino_etiqueta: client.destino_etiqueta || null,
      commit_after: Number(options.commitAfter) || 0,
      queued_at: new Date().toISOString(),
      attempts: 0
    });

    await refreshOfflineQueueState();
    renderCourierListAndMap();
    if (options.scheduleRetry && navigator.onLine) {
      const waitMs =
        options.commitAfter && options.commitAfter > Date.now()
          ? options.commitAfter - Date.now() + 150
          : 5_000;
      scheduleQueueRetry(waitMs);
    }
  }

  function extractServerDeliveryCoords(serverRow) {
    const hasExplicitDestLabel =
      serverRow.destino_etiqueta !== null &&
      serverRow.destino_etiqueta !== undefined &&
      String(serverRow.destino_etiqueta).trim() !== "";
    if (hasCoords(serverRow.destino_lat, serverRow.destino_lng)) {
      return { lat: Number(serverRow.destino_lat), lng: Number(serverRow.destino_lng) };
    }
    if (!hasExplicitDestLabel && hasCoords(serverRow.lat, serverRow.lng)) {
      return { lat: Number(serverRow.lat), lng: Number(serverRow.lng) };
    }
    return { lat: null, lng: null };
  }

  async function flushOfflineQueue() {
    if (state.role !== "mensajero" || !window.OfflineDB || !state.sb) return;
    if (!navigator.onLine || state.isFlushingQueue) return;

    // Bloqueo síncrono ANTES de cualquier await para impedir duplicados
    state.isFlushingQueue = true;
    let syncedCount = 0;
    let syncedLocCount = 0;
    let shouldRetryLater = false;
    let maxAttempts = 0;
    let deferredDelayMs = null;

    try {
      const endShiftRetry = await flushPendingEndShift();
      if (endShiftRetry) shouldRetryLater = true;

      const { deliveryQueue, locQueue } = await refreshOfflineQueueState();
      if (!deliveryQueue.length && !locQueue.length) return;

      const now = Date.now();
      const readyItems = [];
      for (const item of deliveryQueue) {
        if (item.commit_after && item.commit_after > now) {
          const rem = item.commit_after - now + 150;
          deferredDelayMs = deferredDelayMs === null ? rem : Math.min(deferredDelayMs, rem);
        } else {
          readyItems.push(item);
        }
      }

      if (!locQueue.length && !readyItems.length) {
        if (deferredDelayMs !== null) scheduleQueueRetry(deferredDelayMs);
        return;
      }

      state.isSyncing = true;
      updateCourierSyncBar();
      await state.sb.auth.getSession();

      // 1) Sincronizar primero ubicaciones agregadas offline (ANTES de marcar "Entregado")
      const blockedByLocRetry = new Set();
      for (const locItem of locQueue) {
        if (!navigator.onLine) {
          shouldRetryLater = true;
          blockedByLocRetry.add(locItem.cliente_id);
          break;
        }

        const { error: rpcErr } = await state.sb.rpc("guardar_ubicacion_entrega", {
          p_cliente_id: locItem.cliente_id,
          p_direccion_id: locItem.direccion_id || null,
          p_lat: Number(locItem.lat),
          p_lng: Number(locItem.lng),
          p_precision_m: Number.isFinite(Number(locItem.precision_m))
            ? Number(locItem.precision_m)
            : null
        });

        if (rpcErr) {
          if (isLikelyNetworkError(rpcErr)) {
            const nextAttempts = (locItem.attempts || 0) + 1;
            maxAttempts = Math.max(maxAttempts, nextAttempts);
            await window.OfflineDB.updateQueuedLocationAction({
              ...locItem,
              attempts: nextAttempts,
              last_error: rpcErr.message || "Error de red"
            });
            shouldRetryLater = true;
            blockedByLocRetry.add(locItem.cliente_id);
            break;
          }

          // Error permanente de validación/estado/permiso: limpiar cola y avisar sin reintentar en bucle
          await window.OfflineDB.removeQueuedLocationAction(locItem.cliente_id);
          addCourierSyncNotice(
            `No se pudo sincronizar la ubicación de "${locItem.cliente_nombre}": ${rpcErr.message || "el servidor la rechazó"}.`
          );
          continue;
        }

        await window.OfflineDB.removeQueuedLocationAction(locItem.cliente_id);
        syncedLocCount += 1;
      }

      // 2) Sincronizar entregas marcadas como "Entregado"
      for (const item of readyItems) {
        if (blockedByLocRetry.has(item.cliente_id)) {
          shouldRetryLater = true;
          continue;
        }
        if (!navigator.onLine) {
          shouldRetryLater = true;
          break;
        }

        const { data: serverRow, error: fetchErr } = await state.sb
          .from("clientes")
          .select(
            "id, nombre, estado, mensajero, turno, lat, lng, destino_etiqueta, destino_referencia, destino_lat, destino_lng"
          )
          .eq("id", item.cliente_id)
          .maybeSingle();

        if (fetchErr) {
          const nextAttempts = (item.attempts || 0) + 1;
          maxAttempts = Math.max(maxAttempts, nextAttempts);
          await window.OfflineDB.updateQueuedAction({
            ...item,
            attempts: nextAttempts,
            last_error: fetchErr.message || "Error de red"
          });
          shouldRetryLater = true;
          if (isLikelyNetworkError(fetchErr)) break;
          continue;
        }

        if (!serverRow) {
          await window.OfflineDB.removeQueuedAction(item.cliente_id);
          addCourierSyncNotice(
            `La entrega de "${item.cliente_nombre}" fue eliminada por la farmacia mientras estabas sin conexión.`
          );
          continue;
        }

        if (serverRow.estado !== "pendiente") {
          await window.OfflineDB.removeQueuedAction(item.cliente_id);
          addCourierSyncNotice(
            `La entrega de "${item.cliente_nombre}" ya figuraba como cerrada en el servidor.`
          );
          continue;
        }

        if (serverRow.mensajero !== item.expected_mensajero) {
          await window.OfflineDB.removeQueuedAction(item.cliente_id);
          addCourierSyncNotice(
            `Conflicto: la entrega de "${item.cliente_nombre}" fue reasignada a "${serverRow.mensajero || "otro mensajero"}" mientras estabas sin conexión. No se sobrescribió.`
          );
          continue;
        }

        const serverCoords = extractServerDeliveryCoords(serverRow);
        const destCoordsChanged = !deliveryCoordsMatch(
          serverCoords.lat,
          serverCoords.lng,
          item.expected_destino_lat,
          item.expected_destino_lng
        );
        const destLabelChanged =
          (serverRow.destino_etiqueta || "") !== (item.expected_destino_etiqueta || "");

        if (destCoordsChanged || destLabelChanged) {
          await window.OfflineDB.removeQueuedAction(item.cliente_id);
          addCourierSyncNotice(
            `Conflicto: la farmacia cambió el destino de "${item.cliente_nombre}" a "${serverRow.destino_etiqueta || "otra ubicación"}" mientras estabas sin conexión. No se sobrescribió; revisa la entrega.`
          );
          continue;
        }

        const { data: updatedRows, error: updErr } = await state.sb
          .from("clientes")
          .update({
            estado: "guardado",
            turno: null,
            mensajero: null,
            destino_etiqueta: null,
            destino_referencia: null,
            destino_lat: null,
            destino_lng: null,
            ...EMPTY_PAYMENT_FIELDS
          })
          .eq("id", item.cliente_id)
          .eq("estado", "pendiente")
          .eq("mensajero", item.expected_mensajero)
          .select("id");

        if (updErr) {
          const nextAttempts = (item.attempts || 0) + 1;
          maxAttempts = Math.max(maxAttempts, nextAttempts);
          await window.OfflineDB.updateQueuedAction({
            ...item,
            attempts: nextAttempts,
            last_error: updErr.message || "Error al actualizar"
          });
          shouldRetryLater = true;
          if (isLikelyNetworkError(updErr)) break;
          continue;
        }

        await window.OfflineDB.removeQueuedAction(item.cliente_id);
        if (updatedRows && updatedRows.length > 0) {
          syncedCount += 1;
        } else {
          addCourierSyncNotice(
            `La entrega de "${item.cliente_nombre}" cambió justo al sincronizar y no se sobrescribió.`
          );
        }
      }
    } finally {
      state.isFlushingQueue = false;
      state.isSyncing = false;
      await refreshOfflineQueueState();
    }

    if (syncedLocCount > 0) {
      showToast(
        syncedLocCount === 1
          ? "1 ubicación offline sincronizada correctamente."
          : `${syncedLocCount} ubicaciones offline sincronizadas correctamente.`,
        "success",
        4000
      );
    }

    if (syncedCount > 0) {
      showToast(
        syncedCount === 1
          ? "1 entrega offline sincronizada correctamente."
          : `${syncedCount} entregas offline sincronizadas correctamente.`,
        "success",
        4000
      );
    }

    if (shouldRetryLater && navigator.onLine) {
      scheduleQueueRetry(Math.min(30_000, 5_000 * Math.max(1, maxAttempts)));
    } else if (deferredDelayMs !== null && navigator.onLine) {
      scheduleQueueRetry(deferredDelayMs);
    }
  }

  function setupCourierControls() {
    // Iniciar turno directamente en 1 toque (sin diálogo previo)
    $("btn-shift-toggle").addEventListener("click", () => {
      if (!state.tracking.active) {
        startShiftTracking({ resumed: false });
      }
    });

    // Al tocar el aviso discreto de GPS, reintentar watchPosition sin apagar el turno
    $("tracking-error").addEventListener("click", () => {
      if (state.tracking.active) {
        setTrackingError("");
        ensureGeoWatchRunning(true);
      }
    });

    // Menú ⋮ superior del mensajero (Terminar turno + Cerrar sesión)
    const menuBtn = $("btn-courier-menu");
    const menuDrop = $("courier-menu-dropdown");

    menuBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const willOpen = menuDrop.classList.contains("hidden");
      menuDrop.classList.toggle("hidden", !willOpen);
      menuBtn.setAttribute("aria-expanded", willOpen ? "true" : "false");
    });

    $("btn-menu-offline-map").addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (!state.offlineMapDownloaded) {
        downloadOfflineMap({ silent: false });
      }
    });

    $("btn-menu-reset-cash")?.addEventListener("click", () => {
      resetCourierCashWithUndo();
    });

    $("btn-menu-end-shift").addEventListener("click", () => {
      closeCourierMenu();
      stopShiftTracking({ keepError: false, notify: true });
    });

    $("courier-cash-bar")?.addEventListener("click", openCourierCashModal);
    $("btn-close-cash-modal")?.addEventListener("click", closeCourierCashModal);
    $("btn-cash-modal-close")?.addEventListener("click", closeCourierCashModal);
    $("courier-cash-modal")?.addEventListener("click", (ev) => {
      if (ev.target === $("courier-cash-modal")) closeCourierCashModal();
    });

    $("btn-menu-logout").addEventListener("click", () => {
      closeCourierMenu();
      performLogout();
    });

    document.addEventListener("click", (ev) => {
      const wrap = $("courier-menu-wrap");
      if (wrap && !wrap.contains(ev.target)) closeCourierMenu();
    });

    document.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") {
        closeCourierMenu();
        if (state.addLocModal.open) closeCourierAddLocationModal();
        if (state.cashModalOpen) closeCourierCashModal();
      }
    });

    // Controles del modal "Agregar ubicación" del mensajero
    $("btn-close-add-loc-modal")?.addEventListener("click", closeCourierAddLocationModal);
    $("btn-cancel-courier-loc")?.addEventListener("click", closeCourierAddLocationModal);
    $("courier-loc-modal")?.addEventListener("click", (ev) => {
      if (ev.target === $("courier-loc-modal")) closeCourierAddLocationModal();
    });
    $("btn-add-loc-gps")?.addEventListener("click", requestCourierAddLocGps);
    $("btn-add-loc-retry-gps")?.addEventListener("click", requestCourierAddLocGps);
    $("btn-add-loc-pin")?.addEventListener("click", activateCourierAddLocPinMode);
    $("btn-save-courier-loc")?.addEventListener("click", handleCourierSaveLocation);
    $("btn-add-loc-zoom-in")?.addEventListener("click", () => {
      state.addLocModal.mapCtrl?.map.zoomIn();
    });
    $("btn-add-loc-zoom-out")?.addEventListener("click", () => {
      state.addLocModal.mapCtrl?.map.zoomOut();
    });
    $("btn-add-loc-layer-toggle")?.addEventListener("click", () => {
      toggleCourierLayerMode(state.addLocModal.mapCtrl);
    });
    $("btn-add-loc-compass")?.addEventListener("click", () => {
      state.addLocModal.mapCtrl?.resetNorth();
      updateCompassButton($("btn-add-loc-compass"), state.addLocModal.mapCtrl);
    });

    // Controles táctiles de zoom, capas, brújula y modos Libre / Seguir / Rumbo en el mapa del mensajero
    $("btn-courier-zoom-in")?.addEventListener("click", () => {
      state.map?.zoomIn();
    });
    $("btn-courier-zoom-out")?.addEventListener("click", () => {
      state.map?.zoomOut();
    });
    $("btn-courier-layer-toggle")?.addEventListener("click", () => {
      toggleCourierLayerMode(state.mainMapCtrl);
    });
    $("btn-courier-compass")?.addEventListener("click", () => {
      if (state.nav.mode === "rumbo") {
        // En Rumbo, pulsar la brújula vuelve a Norte arriba y mantiene el seguimiento en "Seguir"
        setCourierNavMode("seguir", { fromUserGesture: false });
      } else {
        resetNorthProgrammatic({ animate: true, duration: 0.3 });
      }
    });
    $("btn-courier-follow-mode")?.addEventListener("click", cycleCourierNavMode);
    $("btn-courier-recenter")?.addEventListener("click", recenterCourierMap);

    // Aviso opcional tras 30 min sin entregas
    $("btn-idle-end-shift").addEventListener("click", () => {
      stopShiftTracking({ keepError: false, notify: true });
    });

    $("btn-idle-dismiss").addEventListener("click", () => {
      state.tracking.idleDismissed = true;
      $("courier-idle-banner")?.classList.add("hidden");
    });

    $("btn-courier-fit").addEventListener("click", () => fitCourierBounds());

    document.addEventListener("visibilitychange", () => {
      if (state.role !== "mensajero") return;

      if (document.visibilityState === "hidden") {
        clearAutoRecenterTimer();
        if (state.nav.cameraThrottleTimer) {
          clearTimeout(state.nav.cameraThrottleTimer);
          state.nav.cameraThrottleTimer = null;
        }
        // Detener seguimiento local y brújula al ocultarse la app para cuidar batería
        stopLocalNavWatch();
        stopCompassListeners();
        return;
      }

      if (document.visibilityState === "visible") {
        if (state.tracking.active) {
          if (!state.tracking.wakeLock) {
            requestWakeLock();
          }
          // Comprobar si watchPosition se detuvo o quedó congelado en segundo plano y reanudarlo
          const staleFix =
            state.tracking.lastGeoFixAt > 0 &&
            Date.now() - state.tracking.lastGeoFixAt > TRACKING_MAX_HEARTBEAT_MS;
          if (state.tracking.watchId === null || staleFix) {
            ensureGeoWatchRunning(true);
          }
        } else if (state.nav.mode !== "libre") {
          startLocalNavWatch();
        }

        if (state.nav.mode !== "libre" && state.nav.compassPermission === "granted") {
          startCompassListeners();
        }
        if (state.nav.mode !== "libre" && state.nav.followPaused) {
          scheduleAutoRecenter();
        }
      }
    });
  }

  function getMyDeliveries() {
    return state.clients.filter(
      (c) =>
        c.estado === "pendiente" &&
        c.mensajero === state.courierName &&
        !state.offlineQueueIds.has(c.id) &&
        !state.pendingUndoMap.has(c.id) &&
        !state.inFlightDeliveries.has(c.id)
    );
  }

  function fitCourierBounds() {
    if (!state.map) return;
    if (state.role === "mensajero" && state.nav.mode !== "libre") {
      detachFollowModeToFree();
    }
    const coords = getMyDeliveries()
      .map((d) => getActiveDeliveryInfo(d))
      .filter((info) => info.hasLocation)
      .map((info) => [info.lat, info.lng]);
    if (!coords.length) {
      state.map.setView(CONFIG.MAP_CENTER, CONFIG.MAP_ZOOM);
      return;
    }
    state.map.fitBounds(L.latLngBounds(coords), { maxZoom: 16, padding: [36, 36] });
  }

  function showUndoDeliveryToast(clientId, onUndo) {
    const container = $("toast-container");
    if (!container) return null;

    const undoBtn = el("button", {
      type: "button",
      className: "toast-undo-btn",
      textContent: "Deshacer",
      onClick: () => onUndo()
    });

    const toast = el(
      "div",
      { className: "toast toast-undo", dataset: { undoClientId: clientId } },
      el("span", { textContent: "Entrega marcada" }),
      undoBtn
    );

    container.append(toast);
    return toast;
  }

  async function commitDeliveryToServer(client, info) {
    if (state.role !== "mensajero") return;
    if (state.inFlightDeliveries.has(client.id)) return;
    state.inFlightDeliveries.add(client.id);

    try {
      // Si se perdió la conexión durante la ventana de 6 s, encolar en IndexedDB
      if (!navigator.onLine && window.OfflineDB) {
        await enqueueOfflineDelivered(client, { commitAfter: 0, scheduleRetry: false });
        return;
      }

      // Verificar estado actual en el servidor para no sobrescribir si fue reasignada o cambiada
      const { data: serverRow, error: checkErr } = await state.sb
        .from("clientes")
        .select(
          "id, nombre, estado, mensajero, turno, lat, lng, destino_etiqueta, destino_lat, destino_lng"
        )
        .eq("id", client.id)
        .maybeSingle();

      if (checkErr) {
        if (window.OfflineDB && isLikelyNetworkError(checkErr)) {
          await enqueueOfflineDelivered(client, { commitAfter: 0, scheduleRetry: true });
          return;
        }
        console.error("Error verificando entrega:", checkErr);
        showToast(formatSupabaseError("No se pudo guardar la entrega", checkErr), "error", 5000);
        await loadAllData();
        return;
      }

      if (!serverRow || serverRow.estado !== "pendiente") {
        showToast(`La entrega de "${client.nombre}" ya había sido cerrada.`, "info", 3500);
        await loadAllData();
        return;
      }

      if (serverRow.mensajero !== state.courierName) {
        addCourierSyncNotice(
          `La entrega de "${client.nombre}" fue reasignada a "${serverRow.mensajero || "otro mensajero"}". No se sobrescribió.`
        );
        await loadAllData();
        return;
      }

      const serverCoords = extractServerDeliveryCoords(serverRow);
      const destCoordsChanged = !deliveryCoordsMatch(
        serverCoords.lat,
        serverCoords.lng,
        info.hasLocation ? info.lat : null,
        info.hasLocation ? info.lng : null
      );
      const destLabelChanged =
        (serverRow.destino_etiqueta || "") !== (client.destino_etiqueta || "");

      if (destCoordsChanged || destLabelChanged) {
        addCourierSyncNotice(
          `La farmacia cambió el destino de "${client.nombre}" a "${serverRow.destino_etiqueta || "otra ubicación"}". No se sobrescribió.`
        );
        await loadAllData();
        return;
      }

      const { data: updatedRows, error: updErr } = await state.sb
        .from("clientes")
        .update({
          estado: "guardado",
          turno: null,
          mensajero: null,
          destino_etiqueta: null,
          destino_referencia: null,
          destino_lat: null,
          destino_lng: null,
          ...EMPTY_PAYMENT_FIELDS
        })
        .eq("id", client.id)
        .eq("estado", "pendiente")
        .eq("mensajero", state.courierName)
        .select("id");

      if (updErr) {
        if (window.OfflineDB && isLikelyNetworkError(updErr)) {
          await enqueueOfflineDelivered(client, { commitAfter: 0, scheduleRetry: true });
          return;
        }
        console.error("Error marcando entrega:", updErr);
        showToast(formatSupabaseError("No se pudo marcar como entregado", updErr), "error", 5000);
        await loadAllData();
        return;
      }

      if (!updatedRows || !updatedRows.length) {
        addCourierSyncNotice(
          `La entrega de "${client.nombre}" cambió en el servidor y no se sobrescribió.`
        );
      }

      await loadAllData();
    } catch (err) {
      if (window.OfflineDB && isLikelyNetworkError(err)) {
        await enqueueOfflineDelivered(client, { commitAfter: 0, scheduleRetry: true });
      } else {
        console.error("Error marcando entrega:", err);
        showToast("No se pudo guardar la entrega.", "error", 5000);
        await loadAllData();
      }
    } finally {
      state.inFlightDeliveries.delete(client.id);
    }
  }

  async function finalizePendingUndo(clientId) {
    const entry = state.pendingUndoMap.get(clientId);
    if (!entry) return;

    clearTimeout(entry.timerId);
    state.pendingUndoMap.delete(clientId);
    entry.toastEl?.remove();

    if (entry.queuedOffline && window.OfflineDB) {
      // Quitar el retardo commit_after en IndexedDB y sincronizar si ya volvió la señal
      const queue = await window.OfflineDB.getQueuedActions();
      const queuedItem = queue.find((q) => q.cliente_id === clientId);
      if (queuedItem) {
        await window.OfflineDB.updateQueuedAction({ ...queuedItem, commit_after: 0 });
      }
      await refreshOfflineQueueState();
      if (navigator.onLine) {
        await flushOfflineQueue();
        await loadAllData();
      }
      return;
    }

    await commitDeliveryToServer(entry.client, entry.info);
  }

  async function undoPendingDelivery(clientId) {
    const entry = state.pendingUndoMap.get(clientId);
    if (!entry) return;

    clearTimeout(entry.timerId);
    state.pendingUndoMap.delete(clientId);
    entry.toastEl?.remove();

    // Si estaba en la cola offline, cancelarla directamente sin enviar dos operaciones contrarias
    if (entry.queuedOffline && window.OfflineDB) {
      await window.OfflineDB.removeQueuedAction(clientId);
      await refreshOfflineQueueState();
    }

    removeCashForDelivery(clientId);
    renderCourierListAndMap();
  }

  async function finalizeAllPendingUndos() {
    const ids = [...state.pendingUndoMap.keys()];
    for (const id of ids) {
      await finalizePendingUndo(id);
    }
  }

  async function markAsDelivered(client) {
    if (state.role !== "mensajero") return;
    // Evitar doble toque sobre la misma entrega
    if (
      state.pendingUndoMap.has(client.id) ||
      state.offlineQueueIds.has(client.id) ||
      state.inFlightDeliveries.has(client.id)
    ) {
      return;
    }

    const info = getActiveDeliveryInfo(client);
    const isOfflineNow = !navigator.onLine && Boolean(window.OfflineDB);
    const commitAfter = Date.now() + UNDO_WINDOW_MS;

    // Cerrar ventana emergente abierta en el mapa
    state.map?.closePopup();

    const entry = {
      client: { ...client },
      info,
      queuedOffline: isOfflineNow,
      timerId: null,
      toastEl: null
    };

    // Registrar síncronamente antes de cualquier await (protección anti doble toque)
    state.pendingUndoMap.set(client.id, entry);

    // Guardar efectivo cobrado localmente ANTES de limpiar los campos de pago
    recordCashForDelivery(entry.client);

    if (isOfflineNow) {
      await enqueueOfflineDelivered(client, { commitAfter, scheduleRetry: false });
    } else {
      renderCourierListAndMap();
    }

    entry.toastEl = showUndoDeliveryToast(client.id, () => {
      undoPendingDelivery(client.id);
    });

    entry.timerId = window.setTimeout(() => {
      finalizePendingUndo(client.id);
    }, UNDO_WINDOW_MS);
  }

  // Ventana emergente EXCLUSIVA del Mensajero para sus entregas pendientes
  function buildCourierDeliveryPopup(client, dest, cleanPhone) {
    if (state.role !== "mensajero") return el("div");
    const box = el("div", { className: "courier-popup-box" });

    box.append(el("h4", { className: "courier-popup-title", textContent: client.nombre }));
    box.append(
      el("span", {
        className: `courier-popup-dest${dest.isDifferent ? " alt" : ""}`,
        textContent: `Destino: ${dest.etiqueta}`
      })
    );

    if (dest.isDifferent) {
      box.append(
        el("div", {
          className: "courier-popup-alert",
          textContent: "⚠️ Dirección diferente a la habitual"
        })
      );
    }

    if (dest.referencia) {
      box.append(el("span", { className: "courier-popup-ref", textContent: dest.referencia }));
    }

    const paymentEl = buildPaymentSummaryElement(client);
    if (paymentEl) box.append(paymentEl);

    const actions = el("div", {
      className: `courier-popup-actions has-apple-maps${cleanPhone ? "" : " no-phone"}`
    });

    actions.append(
      el("a", {
        className: "btn btn-primary popup-btn popup-btn-nav",
        href: window.MapKit.buildGoogleMapsUrl(dest.lat, dest.lng),
        target: "_blank",
        rel: "noopener noreferrer",
        textContent: "🧭 Navegar"
      }),
      el("a", {
        className: "btn btn-apple-maps popup-btn popup-btn-apple",
        href: window.MapKit.buildAppleMapsUrl(dest.lat, dest.lng),
        target: "_blank",
        rel: "noopener noreferrer",
        textContent: "🗺️ Apple Maps"
      })
    );

    if (cleanPhone) {
      actions.append(
        el("a", {
          className: "btn btn-accent popup-btn popup-btn-full",
          href: `tel:${cleanPhone}`,
          textContent: "📞 Llamar"
        })
      );
    }

    actions.append(
      el("button", {
        type: "button",
        className: "btn btn-success popup-btn popup-btn-full popup-btn-delivered",
        textContent: "✅ Entregado",
        onClick: () => markAsDelivered(client)
      })
    );

    box.append(actions);
    return box;
  }

  function updateAddLocZoomButtonsState() {
    const map = state.addLocModal.mapCtrl?.map;
    if (!map) return;
    const zoom = map.getZoom();
    const inBtn = $("btn-add-loc-zoom-in");
    const outBtn = $("btn-add-loc-zoom-out");
    if (inBtn) inBtn.disabled = zoom >= map.getMaxZoom();
    if (outBtn) outBtn.disabled = zoom <= map.getMinZoom();
  }

  // ---- Modal Mensajero: Agregar ubicación faltante en la calle ----

  function setCourierAddLocError(message) {
    const errEl = $("add-loc-error");
    if (!errEl) return;
    if (message) {
      errEl.textContent = message;
      errEl.classList.remove("hidden");
    } else {
      errEl.textContent = "";
      errEl.classList.add("hidden");
    }
  }

  function destroyCourierAddLocMap() {
    const m = state.addLocModal;
    if (m.marker) {
      m.marker.remove();
      m.marker = null;
    }
    if (m.accuracyCircle) {
      m.accuracyCircle.remove();
      m.accuracyCircle = null;
    }
    if (m.mapCtrl) {
      m.mapCtrl.destroy();
      m.mapCtrl = null;
    }
  }

  function closeCourierAddLocationModal() {
    if (!state.addLocModal.open) return;
    state.addLocModal.open = false;
    state.addLocModal.clientId = null;
    state.addLocModal.direccionId = null;
    state.addLocModal.coords = null;
    state.addLocModal.precisionM = null;
    state.addLocModal.source = null;
    state.addLocModal.isFetchingGps = false;
    state.addLocModal.isSaving = false;
    destroyCourierAddLocMap();
    $("courier-loc-modal")?.classList.add("hidden");
  }

  function setCourierAddLocPosition(lat, lng, options = { source: "pin", accuracy: null, pan: true }) {
    const m = state.addLocModal;
    if (!m.open || !m.mapCtrl || !hasCoords(lat, lng)) return;

    const numLat = Number(lat);
    const numLng = Number(lng);
    const acc =
      options.source === "gps" && Number.isFinite(Number(options.accuracy))
        ? Math.round(Number(options.accuracy))
        : null;

    m.coords = [numLat, numLng];
    m.source = options.source || "pin";
    m.precisionM = acc;
    setCourierAddLocError("");

    if (!m.marker) {
      m.marker = L.marker([numLat, numLng], {
        draggable: true,
        icon: window.MapKit.createPinIcon("dest", "★")
      }).addTo(m.mapCtrl.map);

      m.marker.on("dragend", () => {
        const pos = m.marker.getLatLng();
        setCourierAddLocPosition(pos.lat, pos.lng, { source: "pin", accuracy: null, pan: false });
      });
    } else {
      m.marker.setLatLng([numLat, numLng]);
    }

    if (m.accuracyCircle) {
      m.accuracyCircle.remove();
      m.accuracyCircle = null;
    }
    if (acc !== null && acc > 0 && acc < 1500) {
      m.accuracyCircle = L.circle([numLat, numLng], {
        radius: acc,
        color: acc > GPS_LOW_ACCURACY_M ? "#d97706" : "#0f766e",
        fillColor: acc > GPS_LOW_ACCURACY_M ? "#f59e0b" : "#14b8a6",
        fillOpacity: 0.14,
        weight: 1.5,
        interactive: false
      }).addTo(m.mapCtrl.map);
    }

    if (options.pan) {
      const targetZoom = Math.min(
        COURIER_MAP_MAX_ZOOM,
        Math.max(m.mapCtrl.map.getZoom(), COURIER_STREET_ZOOM)
      );
      m.mapCtrl.map.setView([numLat, numLng], targetZoom, {
        animate: false
      });
    }

    const precEl = $("add-loc-precision");
    const warnEl = $("add-loc-warn");
    if (acc !== null) {
      precEl.textContent = `Precisión: ${acc} m`;
      precEl.classList.remove("hidden");
      precEl.classList.toggle("is-low", acc > GPS_LOW_ACCURACY_M);
      warnEl.classList.toggle("hidden", acc <= GPS_LOW_ACCURACY_M);
    } else {
      precEl.textContent = "Ubicación marcada en el mapa (puedes arrastrar el pin)";
      precEl.classList.remove("hidden", "is-low");
      warnEl.classList.add("hidden");
    }

    $("btn-save-courier-loc").disabled = false;
  }

  function requestCourierAddLocGps() {
    const m = state.addLocModal;
    if (!m.open || m.isFetchingGps) return;
    if (!("geolocation" in navigator)) {
      setCourierAddLocError('Tu navegador no soporta GPS. Usa "Marcar en el mapa".');
      return;
    }

    m.isFetchingGps = true;
    const gpsBtn = $("btn-add-loc-gps");
    const retryBtn = $("btn-add-loc-retry-gps");
    if (gpsBtn) {
      gpsBtn.disabled = true;
      gpsBtn.textContent = "📡 Obteniendo GPS...";
    }
    if (retryBtn) retryBtn.disabled = true;
    setCourierAddLocError("");

    navigator.geolocation.getCurrentPosition(
      (pos) => {
        m.isFetchingGps = false;
        if (gpsBtn) {
          gpsBtn.disabled = false;
          gpsBtn.textContent = "📡 Usar mi ubicación actual";
        }
        if (retryBtn) retryBtn.disabled = false;
        if (!m.open) return;

        const { latitude, longitude, accuracy } = pos.coords;
        if (!hasCoords(latitude, longitude)) {
          setCourierAddLocError('No se obtuvieron coordenadas válidas. Usa "Marcar en el mapa".');
          return;
        }
        setCourierAddLocPosition(latitude, longitude, {
          source: "gps",
          accuracy,
          pan: true
        });
      },
      (err) => {
        m.isFetchingGps = false;
        if (gpsBtn) {
          gpsBtn.disabled = false;
          gpsBtn.textContent = "📡 Usar mi ubicación actual";
        }
        if (retryBtn) retryBtn.disabled = false;
        if (!m.open) return;

        if (err.code === 1) {
          setCourierAddLocError(
            'Permiso de ubicación denegado. Actívalo o usa "Marcar en el mapa".'
          );
        } else if (err.code === 2) {
          setCourierAddLocError(
            'GPS sin señal. Activa la ubicación del celular o usa "Marcar en el mapa".'
          );
        } else {
          setCourierAddLocError(
            'No se pudo obtener tu GPS a tiempo. Intenta de nuevo o usa "Marcar en el mapa".'
          );
        }
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 }
    );
  }

  function activateCourierAddLocPinMode() {
    const m = state.addLocModal;
    if (!m.open || !m.mapCtrl) return;
    setCourierAddLocError("");
    const center = m.coords
      ? { lat: m.coords[0], lng: m.coords[1] }
      : m.mapCtrl.map.getCenter();
    setCourierAddLocPosition(center.lat, center.lng, {
      source: "pin",
      accuracy: null,
      pan: false
    });
    $("add-loc-hint").textContent =
      "Toca el mapa o arrastra el pin morado hasta el frente de la casa y pulsa Guardar ubicación.";
  }

  function openCourierAddLocationModal(client) {
    if (state.role !== "mensajero" || !client) return;
    const dest = getActiveDeliveryInfo(client);
    // Regla estricta: si la entrega ya tiene ubicación, el mensajero no puede modificarla
    if (dest.hasLocation) {
      showToast("Esta entrega ya tiene ubicación y no puede modificarse.", "info", 3000);
      return;
    }

    const m = state.addLocModal;
    destroyCourierAddLocMap();
    m.open = true;
    m.clientId = client.id;
    m.direccionId = findTargetUnlocatedAddressId(client);
    m.coords = null;
    m.precisionM = null;
    m.source = null;
    m.isFetchingGps = false;
    m.isSaving = false;

    $("add-loc-modal-title").textContent = client.nombre;
    $("add-loc-client-ref").textContent = dest.referencia
      ? `Referencia: ${dest.referencia}`
      : `Destino: ${dest.etiqueta}`;
    $("add-loc-precision").textContent = "";
    $("add-loc-precision").classList.add("hidden");
    $("add-loc-precision").classList.remove("is-low");
    $("add-loc-warn").classList.add("hidden");
    $("add-loc-hint").textContent =
      'Elige "Usar mi ubicación actual" o toca el mapa para colocar el pin antes de guardar.';
    setCourierAddLocError("");
    const saveBtn = $("btn-save-courier-loc");
    saveBtn.disabled = true;
    saveBtn.textContent = "Guardar ubicación";

    $("courier-loc-modal").classList.remove("hidden");

    const selfPos = state.tracking.lastKnownPos;
    const hasSelfInArea = selfPos && isWithinDajabonBounds(selfPos.lat, selfPos.lng);
    const initialCenter = hasSelfInArea ? [selfPos.lat, selfPos.lng] : CONFIG.MAP_CENTER;
    const initialZoom = hasSelfInArea ? COURIER_STREET_ZOOM : 17;

    m.mapCtrl = window.MapKit.createMapInstance("add-loc-map", CONFIG, {
      center: initialCenter,
      zoom: initialZoom,
      minZoom: COURIER_MAP_MIN_ZOOM,
      maxZoom: COURIER_MAP_MAX_ZOOM,
      zoomSnap: 0.5,
      zoomDelta: 1,
      zoomControl: false,
      touchZoom: true,
      doubleClickZoom: true,
      bounceAtZoomLimits: false,
      rotate: true,
      touchRotate: true
    });

    m.mapCtrl.map.on("zoomend", updateAddLocZoomButtonsState);
    m.mapCtrl.map.on("rotate", () =>
      updateCompassButton($("btn-add-loc-compass"), m.mapCtrl)
    );
    const preferredLayer = readPreferredMapLayer();
    if (preferredLayer === "satellite" && navigator.onLine && window.MapKit.hasArcgisApiKey()) {
      m.mapCtrl.setLayerMode("satellite");
    }
    updateAddLocZoomButtonsState();
    updateAllCourierMapControlStates();

    m.mapCtrl.map.on("click", (ev) => {
      setCourierAddLocPosition(ev.latlng.lat, ev.latlng.lng, {
        source: "pin",
        accuracy: null,
        pan: false
      });
    });

    window.setTimeout(() => {
      m.mapCtrl?.map.invalidateSize();
    }, 80);
  }

  async function applyCourierLocationLocally(clientId, direccionId, lat, lng, precisionM) {
    const numLat = Number(lat);
    const numLng = Number(lng);
    const client = getClientById(clientId);
    if (client) {
      client.destino_lat = numLat;
      client.destino_lng = numLng;
      if (!hasCoords(client.lat, client.lng)) {
        client.lat = numLat;
        client.lng = numLng;
      }
    }

    const addrs = state.addressesByClient.get(clientId) || [];
    const targetAddr =
      (direccionId && addrs.find((a) => a.id === direccionId)) ||
      addrs.find((a) => !hasCoords(a.lat, a.lng));
    if (targetAddr) {
      targetAddr.lat = numLat;
      targetAddr.lng = numLng;
      targetAddr.ubicacion_origen = "mensajero";
      targetAddr.ubicacion_verificada = false;
      targetAddr.precision_m = Number.isFinite(Number(precisionM)) ? Number(precisionM) : null;
    }

    await saveCourierSnapshotToOfflineDB(false);
  }

  async function handleCourierSaveLocation() {
    if (state.role !== "mensajero") return;
    const m = state.addLocModal;
    if (!m.open || m.isSaving || !m.coords || !m.clientId) return;

    const client = getClientById(m.clientId);
    if (!client) {
      closeCourierAddLocationModal();
      return;
    }

    if (getActiveDeliveryInfo(client).hasLocation) {
      showToast("Esta entrega ya tiene ubicación y no puede modificarse.", "info", 3000);
      closeCourierAddLocationModal();
      return;
    }

    const [lat, lng] = m.coords;
    if (!isWithinDajabonBounds(lat, lng)) {
      setCourierAddLocError(
        "La ubicación marcada está fuera del área de Dajabón. Ajusta el pin dentro de la zona."
      );
      return;
    }

    const direccionId = m.direccionId || findTargetUnlocatedAddressId(client);
    const precisionM = Number.isFinite(Number(m.precisionM)) ? Number(m.precisionM) : null;

    m.isSaving = true;
    const saveBtn = $("btn-save-courier-loc");
    saveBtn.disabled = true;
    saveBtn.textContent = "Guardando...";
    setCourierAddLocError("");

    const queueOfflineLocation = async (scheduleRetry) => {
      if (!window.OfflineDB) {
        setCourierAddLocError("Sin conexión y sin almacenamiento local disponible.");
        return false;
      }
      await window.OfflineDB.enqueueLocationAction({
        cliente_id: client.id,
        cliente_nombre: client.nombre,
        direccion_id: direccionId || null,
        lat,
        lng,
        precision_m: precisionM,
        queued_at: new Date().toISOString(),
        attempts: 0
      });
      await applyCourierLocationLocally(client.id, direccionId, lat, lng, precisionM);
      await refreshOfflineQueueState();
      closeCourierAddLocationModal();
      renderCourierListAndMap();
      showToast("Ubicación guardada sin conexión. Se sincronizará al volver la señal.", "success", 3600);
      if (scheduleRetry && navigator.onLine) scheduleQueueRetry(5_000);
      return true;
    };

    try {
      if (!navigator.onLine) {
        await queueOfflineLocation(false);
        return;
      }

      const { error } = await state.sb.rpc("guardar_ubicacion_entrega", {
        p_cliente_id: client.id,
        p_direccion_id: direccionId || null,
        p_lat: lat,
        p_lng: lng,
        p_precision_m: precisionM
      });

      if (error) {
        if (isLikelyNetworkError(error)) {
          await queueOfflineLocation(true);
          return;
        }
        console.error("Error guardando ubicación de entrega:", error);
        setCourierAddLocError(error.message || "No se pudo guardar la ubicación.");
        showToast(formatSupabaseError("No se pudo guardar la ubicación", error), "error", 5000);
        return;
      }

      await applyCourierLocationLocally(client.id, direccionId, lat, lng, precisionM);
      closeCourierAddLocationModal();
      renderCourierListAndMap();
      showToast("Ubicación guardada.", "success", 2800);
      await loadAllData();
    } catch (err) {
      if (isLikelyNetworkError(err)) {
        await queueOfflineLocation(true);
      } else {
        console.error("Error inesperado guardando ubicación:", err);
        setCourierAddLocError("No se pudo guardar la ubicación. Intenta de nuevo.");
      }
    } finally {
      m.isSaving = false;
      if (saveBtn) {
        saveBtn.disabled = !m.coords;
        saveBtn.textContent = "Guardar ubicación";
      }
    }
  }

  function renderCourierListAndMap() {
    const listEl = $("courier-list");
    listEl.replaceChildren();
    state.markersLayer?.clearLayers();
    clearPreviewLayer();
    state.markersById.clear();

    const deliveries = getMyDeliveries();
    $("courier-pending-count").textContent = String(deliveries.length);
    checkCourierIdleReminder();

    if (!deliveries.length) {
      listEl.append(
        el(
          "div",
          { className: "empty-state" },
          el("strong", { textContent: "Sin entregas pendientes" }),
          el("span", {
            textContent:
              "Cuando la farmacia te asigne un pedido aparecerá aquí automáticamente."
          })
        )
      );
      return;
    }

    let mapStopNumber = 0;

    deliveries.forEach((client) => {
      const dest = getActiveDeliveryInfo(client);
      const stopLabel = dest.hasLocation ? String(++mapStopNumber) : "?";
      const cleanPhone = sanitizePhoneForTel(client.telefono);

      const badges = el(
        "div",
        { className: "delivery-badges" },
        el("span", {
          className: `delivery-dest-chip${dest.isDifferent ? " alt" : ""}`,
          textContent: `Destino: ${dest.etiqueta}`
        }),
        !dest.hasLocation
          ? el("span", { className: "tag no-loc", textContent: "Sin ubicación" })
          : null
      );

      const info = el(
        "div",
        { className: "delivery-info" },
        el("h3", { className: "delivery-name", textContent: client.nombre }),
        badges
      );

      if (dest.referencia) {
        info.append(el("p", { className: "delivery-ref", textContent: dest.referencia }));
      }
      if (client.telefono) {
        info.append(el("p", { className: "delivery-phone", textContent: `Tel: ${client.telefono}` }));
      }

      const paymentEl = buildPaymentSummaryElement(client);
      if (paymentEl) info.append(paymentEl);

      const headProps = dest.hasLocation
        ? {
            className: "delivery-head",
            title: "Tocar para ubicar el destino en el mapa",
            onClick: () => focusCoordsOnMap(dest.lat, dest.lng, client.id)
          }
        : {
            className: "delivery-head no-click"
          };

      const head = el(
        "div",
        headProps,
        el("span", {
          className: `delivery-num${dest.hasLocation ? "" : " no-loc"}`,
          textContent: stopLabel
        }),
        info
      );

      const cardChildren = [head];
      if (dest.isDifferent) {
        cardChildren.push(
          el("div", {
            className: "alt-address-alert",
            textContent: "⚠️ Dirección diferente a la habitual"
          })
        );
      }

      const actions = el("div", {
        className: `delivery-actions${dest.hasLocation ? " has-apple-maps" : ""}${cleanPhone ? "" : " no-phone"}`
      });

      if (dest.hasLocation) {
        actions.append(
          el("a", {
            className: "btn btn-primary btn-xl btn-nav",
            href: window.MapKit.buildGoogleMapsUrl(dest.lat, dest.lng),
            target: "_blank",
            rel: "noopener noreferrer",
            textContent: "🧭 Navegar"
          }),
          el("a", {
            className: "btn btn-apple-maps btn-xl btn-apple-nav",
            href: window.MapKit.buildAppleMapsUrl(dest.lat, dest.lng),
            target: "_blank",
            rel: "noopener noreferrer",
            textContent: "🗺️ Apple Maps"
          })
        );
      } else {
        actions.append(
          el("button", {
            type: "button",
            className: "btn btn-primary btn-xl btn-nav btn-add-loc",
            textContent: "📍 Agregar ubicación",
            onClick: () => openCourierAddLocationModal(client)
          })
        );
      }

      if (cleanPhone) {
        actions.append(
          el("a", {
            className: `btn btn-accent btn-xl${dest.hasLocation ? " btn-call-full" : ""}`,
            href: `tel:${cleanPhone}`,
            textContent: "📞 Llamar"
          })
        );
      }

      actions.append(
        el("button", {
          type: "button",
          className: "btn btn-success btn-xl btn-delivered",
          textContent: "✅ Entregado",
          onClick: () => markAsDelivered(client)
        })
      );

      cardChildren.push(actions);
      listEl.append(
        el("article", { className: `delivery-card${dest.hasLocation ? "" : " no-loc"}` }, ...cardChildren)
      );

      if (dest.hasLocation) {
        const marker = L.marker([dest.lat, dest.lng], {
          icon: window.MapKit.createPinIcon(dest.isDifferent ? "dest" : "pending", stopLabel)
        })
          .addTo(state.markersLayer)
          .bindPopup(buildCourierDeliveryPopup(client, dest, cleanPhone), {
            minWidth: 230,
            maxWidth: 280
          });

        state.markersById.set(client.id, marker);
      }
    });

    if (!state.hasFittedCourierOnce) {
      state.hasFittedCourierOnce = true;
      window.setTimeout(() => fitCourierBounds(), 80);
    }
  }

  // =============================================================
  // CAMBIO DE VISTA EN PANTALLAS PEQUEÑAS
  // =============================================================

  function setMobileViewMode(mode) {
    const appView = $("app-view");
    appView.classList.remove("mobile-mode-split", "mobile-mode-list", "mobile-mode-map");
    appView.classList.add(`mobile-mode-${mode}`);

    document.querySelectorAll(".tab-btn").forEach((btn) => {
      const active = btn.dataset.view === mode;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    });

    if (state.map && mode !== "list") {
      window.setTimeout(() => state.map.invalidateSize(), 60);
    }
  }

  function setupMobileTabs() {
    document.querySelectorAll(".tab-btn").forEach((btn) => {
      btn.addEventListener("click", () => setMobileViewMode(btn.dataset.view || "split"));
    });
  }

  // =============================================================
  // FLUJO DE SESIÓN Y ARRANQUE
  // =============================================================

  function renderCurrentRole() {
    if (state.role === "farmacia") {
      if (state.pharmacyTab === "clientes") {
        renderClientsTab();
        if (state.modalOpen && state.modalClientId) renderModalAddressesList();
      } else {
        renderLogisticsView();
      }
    } else if (state.role === "mensajero") {
      renderCourierListAndMap();
    }
  }

  function readSavedEmail() {
    try {
      return String(localStorage.getItem(STORAGE_KEYS.LAST_EMAIL) || "")
        .trim()
        .toLowerCase();
    } catch {
      return "";
    }
  }

  function saveLastEmail(email) {
    const clean = String(email || "").trim().toLowerCase();
    if (!clean) return;
    try {
      localStorage.setItem(STORAGE_KEYS.LAST_EMAIL, clean);
    } catch {
      // Ignorar si localStorage no está disponible
    }
  }

  function clearLastEmail() {
    try {
      localStorage.removeItem(STORAGE_KEYS.LAST_EMAIL);
    } catch {
      // Ignorar
    }
  }

  function applySavedEmailToLoginForm() {
    const emailInput = $("login-email");
    const passwordInput = $("login-password");
    const otherBtn = $("btn-use-other-account");
    if (!emailInput || !passwordInput) return;

    const saved = readSavedEmail();
    if (saved) {
      emailInput.value = saved;
      otherBtn?.classList.remove("hidden");
      window.setTimeout(() => passwordInput.focus(), 0);
    } else {
      otherBtn?.classList.add("hidden");
    }
  }

  function showLoginView() {
    closeClientModal();
    closeCourierAddLocationModal();
    closeCourierCashModal();
    cancelPendingCashResetUndo();
    resetCourierNavState();
    closeCourierMenu();
    $("config-warning").classList.add("hidden");
    $("app-view").classList.add("hidden");
    $("clients-view").classList.add("hidden");
    $("pharmacy-nav-tabs").classList.add("hidden");
    $("btn-logout").classList.add("hidden");
    $("courier-menu-wrap").classList.add("hidden");
    $("courier-cash-bar")?.classList.add("hidden");
    $("btn-menu-reset-cash")?.classList.add("hidden");
    $("courier-map-top-controls")?.classList.add("hidden");
    $("courier-map-controls")?.classList.add("hidden");
    $("btn-courier-follow-mode")?.classList.add("hidden");
    $("btn-courier-recenter")?.classList.add("hidden");
    $("role-badge").classList.add("hidden");
    $("realtime-badge").classList.add("hidden");
    $("login-view").classList.remove("hidden");
    applySavedEmailToLoginForm();
  }

  let pharmacyWired = false;
  let courierWired = false;

  async function rejectSessionWithMessage(message) {
    if (state.channel && state.sb) {
      await state.sb.removeChannel(state.channel);
      state.channel = null;
    }
    if (state.sb) await state.sb.auth.signOut().catch(() => {});
    state.userId = null;
    state.role = null;
    state.courierName = "";
    state.courierTurno = "";
    state.clients = [];
    state.addresses = [];
    state.addressesByClient.clear();
    state.courierLocations.clear();
    clearCourierMarkers();
    stopPharmacyLiveTick();
    showLoginView();
    const errEl = $("login-error");
    errEl.textContent = message;
    errEl.classList.remove("hidden");
    showToast(message, "error", 6000);
  }

  async function enterApp(session) {
    const appMeta = session.user?.app_metadata || {};
    const userRole = appMeta.rol;
    if (userRole !== "farmacia" && userRole !== "mensajero") {
      await rejectSessionWithMessage(
        "Tu cuenta no tiene un rol asignado. Contacta al administrador."
      );
      return;
    }

    let courierName = "";
    let courierTurno = "";
    if (userRole === "mensajero") {
      courierName = String(appMeta.nombre || "").trim();
      courierTurno = String(appMeta.turno || "").trim();
      if (!courierName) {
        await rejectSessionWithMessage(
          "Tu cuenta de mensajero no tiene un nombre asignado. Contacta al administrador."
        );
        return;
      }
    }

    state.userId = session.user.id;
    state.role = userRole;
    state.courierName = courierName;
    state.courierTurno = courierTurno;
    state.selectedCourierFilter = null;
    state.hasFittedCourierOnce = false;
    state.logisticsSubView = "main";

    $("config-warning").classList.add("hidden");
    $("login-view").classList.add("hidden");

    const roleBadge = $("role-badge");
    roleBadge.textContent = userRole === "farmacia" ? "Farmacia" : courierName;
    roleBadge.classList.remove("hidden");

    if (userRole === "farmacia") {
      closeCourierCashModal();
      cancelPendingCashResetUndo();
      resetCourierNavState();
      state.cashEntries = [];
      $("btn-logout").classList.remove("hidden");
      $("courier-menu-wrap").classList.add("hidden");
      $("courier-cash-bar")?.classList.add("hidden");
      $("btn-menu-reset-cash")?.classList.add("hidden");
      $("courier-map-top-controls")?.classList.add("hidden");
      $("courier-map-controls")?.classList.add("hidden");
      $("btn-courier-follow-mode")?.classList.add("hidden");
      $("btn-courier-recenter")?.classList.add("hidden");
      $("pharmacy-nav-tabs").classList.remove("hidden");
      if (state.deferredInstallPrompt) $("btn-install").classList.remove("hidden");
      if (!pharmacyWired) {
        setupPharmacyControls();
        pharmacyWired = true;
      }
      const initialTab = getPharmacyTabFromHash();
      await setPharmacyTab(initialTab, { updateHash: true, reload: true });
      subscribeRealtime();
    } else {
      // Comprobar turno_activo ANTES de mostrar la interfaz (sin parpadeo)
      const shouldResumeShift = hasActiveShiftForUser(session.user.id);
      if (shouldResumeShift) {
        state.tracking.active = true;
        await loadCourierCashEntries();
      } else {
        state.tracking.active = false;
        state.cashEntries = [];
      }
      setTrackingError("");
      updateShiftToggleUI();

      // Mensajero: menú compacto ⋮ arriba, sin botón Salir duplicado ni avisos de instalación
      $("btn-logout").classList.add("hidden");
      $("btn-install").classList.add("hidden");
      $("courier-menu-wrap").classList.remove("hidden");
      closeCourierMenu();
      $("pharmacy-nav-tabs").classList.add("hidden");
      $("clients-view").classList.add("hidden");
      $("app-view").classList.remove("hidden");
      $("app-view").classList.remove("is-logistics");
      $("app-view").classList.add("is-courier");
      $("logistics-panel").classList.add("hidden");
      $("courier-panel").classList.remove("hidden");
      $("mobile-view-tabs").classList.remove("hidden");
      $("courier-map-top-controls")?.classList.remove("hidden");
      $("courier-map-controls")?.classList.remove("hidden");
      resetCourierNavState();
      $("btn-courier-follow-mode")?.classList.remove("hidden");

      stopPharmacyLiveTick();
      clearCourierMarkers();
      initMainMap();
      setMobileViewMode("map");

      if (!courierWired) {
        setupCourierControls();
        courierWired = true;
      }

      $("courier-identity-name").textContent = courierName;
      const turnoPill = $("courier-identity-turno");
      if (courierTurno) {
        turnoPill.textContent = `Turno ${courierTurno}`;
        turnoPill.classList.remove("hidden");
      } else {
        turnoPill.textContent = "";
        turnoPill.classList.add("hidden");
      }

      if (window.OfflineDB) {
        await window.OfflineDB.setMeta("courier_session", {
          userId: session.user.id,
          courierName,
          courierTurno,
          updatedAt: Date.now()
        });
      }

      // Retomar automáticamente GPS + Wake Lock si existía turno_activo para este usuario
      if (shouldResumeShift) {
        startShiftTracking({ resumed: true });
      }

      const hasOfflineMap = await checkOfflineMapStatus();
      await refreshOfflineQueueState();

      if (navigator.onLine) {
        await flushOfflineQueue();
        await loadAllData({ notifyNewDeliveries: true });
        subscribeRealtime();
        // Descarga automática silenciosa solo si el navegador confirma WiFi
        if (!hasOfflineMap && isWifiConnection()) {
          downloadOfflineMap({ silent: true });
        }
      } else {
        setRealtimeStatus(false);
        await loadCourierFromOfflineDB();
      }

      window.setTimeout(() => {
        if (state.map) state.map.invalidateSize();
      }, 100);
    }
  }

  async function performLogout() {
    if (state.role === "farmacia") {
      await finalizeAllPharmacyPendingUndos();
    }
    if (state.role === "mensajero") {
      await finalizeAllPendingUndos();
    }
    if (state.role === "mensajero" && state.offlineQueueCount > 0) {
      const proceed = window.confirm(
        `Tienes ${state.offlineQueueCount} cambio(s) pendiente(s) por sincronizar. Si cierras sesión ahora se perderán. ¿Deseas salir igualmente?`
      );
      if (!proceed) return;
    }

    if (state.role === "mensajero") {
      resetCourierNavState();
      await stopShiftTracking({ keepError: false, notify: false, clearPersisted: true });
      if (window.OfflineDB) await window.OfflineDB.clearAllOfflineData();
    }
    if (state.queueRetryTimer) {
      clearTimeout(state.queueRetryTimer);
      state.queueRetryTimer = null;
    }
    stopPharmacyLiveTick();
    closeClientModal();
    closeCourierAddLocationModal();
    closeCourierCashModal();
    cancelPendingCashResetUndo();
    closeCourierMenu();
    if (state.channel && state.sb) {
      await state.sb.removeChannel(state.channel);
      state.channel = null;
    }
    if (state.sb) await state.sb.auth.signOut().catch(() => {});

    state.dispatchPicker?.clear();
    clearPreviewLayer();
    clearCourierMarkers();
    clearCourierSelfGpsOnMap();
    state.userId = null;
    state.role = null;
    state.courierName = "";
    state.courierTurno = "";
    state.selectedCourierFilter = null;
    state.clients = [];
    state.addresses = [];
    state.addressesByClient.clear();
    state.courierLocations.clear();
    state.offlineQueueIds.clear();
    state.offlineLocationQueueIds.clear();
    state.offlineLocationQueueCount = 0;
    state.offlineQueueCount = 0;
    state.cashEntries = [];
    $("clients-list")?.replaceChildren();
    $("logistics-pending-list")?.replaceChildren();
    $("courier-list")?.replaceChildren();
    showLoginView();
  }

  function setupAuthEvents() {
    $("btn-use-other-account")?.addEventListener("click", () => {
      clearLastEmail();
      $("login-email").value = "";
      $("login-password").value = "";
      $("login-error").classList.add("hidden");
      $("login-error").textContent = "";
      $("btn-use-other-account").classList.add("hidden");
      $("login-email").focus();
    });

    $("login-form").addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const email = $("login-email").value.trim().toLowerCase();
      const password = $("login-password").value;
      const errEl = $("login-error");
      const btn = $("btn-login");

      $("login-email").value = email;
      errEl.classList.add("hidden");
      errEl.textContent = "";

      if (!email || !password) {
        errEl.textContent = "Ingresa tu correo y contraseña.";
        errEl.classList.remove("hidden");
        return;
      }

      if (!navigator.onLine) {
        errEl.textContent = "Necesitas conexión a internet para iniciar sesión por primera vez.";
        errEl.classList.remove("hidden");
        return;
      }

      btn.disabled = true;
      btn.textContent = "Ingresando...";

      const { data, error } = await state.sb.auth.signInWithPassword({ email, password });

      btn.disabled = false;
      btn.textContent = "Entrar";

      if (error || !data?.session) {
        errEl.textContent = "Correo o contraseña incorrectos.";
        errEl.classList.remove("hidden");
        return;
      }

      saveLastEmail(email);
      $("login-password").value = "";
      await enterApp(data.session);
    });

    $("btn-logout").addEventListener("click", performLogout);
  }

  // =============================================================
  // PWA: SERVICE WORKER, AVISO DE NUEVA VERSIÓN E INSTALACIÓN
  // =============================================================

  function showSwUpdateBanner(worker) {
    state.waitingSw = worker;
    $("sw-update-banner")?.classList.remove("hidden");
  }

  function setupPwa() {
    const updateBtn = $("btn-sw-update");
    if (updateBtn) {
      updateBtn.addEventListener("click", () => {
        if (state.waitingSw) {
          updateBtn.disabled = true;
          updateBtn.textContent = "Actualizando...";
          state.waitingSw.postMessage({ type: "SKIP_WAITING" });
        } else {
          window.location.reload();
        }
      });
    }

    if ("serviceWorker" in navigator) {
      let refreshing = false;
      navigator.serviceWorker.addEventListener("controllerchange", () => {
        if (refreshing) return;
        refreshing = true;
        window.location.reload();
      });

      window.addEventListener("load", async () => {
        try {
          const reg = await navigator.serviceWorker.register("./sw.js");
          if (reg.waiting) showSwUpdateBanner(reg.waiting);
          reg.addEventListener("updatefound", () => {
            const newWorker = reg.installing;
            if (!newWorker) return;
            newWorker.addEventListener("statechange", () => {
              if (newWorker.state === "installed" && navigator.serviceWorker.controller) {
                showSwUpdateBanner(newWorker);
              }
            });
          });
        } catch (err) {
          console.warn("No se pudo registrar el Service Worker:", err);
        }
      });
    }

    const installBtn = $("btn-install");

    window.addEventListener("beforeinstallprompt", (ev) => {
      ev.preventDefault();
      state.deferredInstallPrompt = ev;
      // En la vista del mensajero no se muestran avisos ni botones de instalación
      if (state.role !== "mensajero") {
        installBtn.classList.remove("hidden");
      }
    });

    installBtn.addEventListener("click", async () => {
      if (!state.deferredInstallPrompt) return;
      state.deferredInstallPrompt.prompt();
      await state.deferredInstallPrompt.userChoice;
      state.deferredInstallPrompt = null;
      installBtn.classList.add("hidden");
    });

    window.addEventListener("appinstalled", () => {
      state.deferredInstallPrompt = null;
      installBtn.classList.add("hidden");
      showToast("App instalada en tu dispositivo.", "success");
    });
  }

  // =============================================================
  // INICIALIZACIÓN
  // =============================================================

  async function boot() {
    $("app-title").textContent = CONFIG.APP_NAME;
    document.title = CONFIG.APP_NAME;

    setupPwa();
    setupMobileTabs();

    if (!hasValidEnv()) {
      $("config-warning").classList.remove("hidden");
      return;
    }

    if (!window.supabase?.createClient) {
      showToast("No se pudo cargar la librería de Supabase.", "error", 6000);
      return;
    }

    state.sb = window.supabase.createClient(
      window.ENV.SUPABASE_URL.trim(),
      window.ENV.SUPABASE_ANON_KEY.trim(),
      {
        auth: {
          persistSession: true,
          autoRefreshToken: true
        }
      }
    );

    setupAuthEvents();

    window.addEventListener("online", async () => {
      if (!state.role) return;

      if (state.role === "mensajero") {
        updateCourierSyncBar();
        updateAllCourierMapControlStates();
        showToast("Conexión restablecida. Sincronizando...", "info", 2400);
        await flushOfflineQueue();
        await loadAllData({ notifyNewDeliveries: true });
        subscribeRealtime();
        if (state.tracking.active) {
          ensureGeoWatchRunning(false);
          if (state.tracking.lastKnownPos) {
            const { lat, lng, accuracy } = state.tracking.lastKnownPos;
            sendLocationUpsert(lat, lng, accuracy);
          } else {
            syncShiftActiveFlagOnline();
          }
        }
      } else {
        showToast("Conexión restablecida. Actualizando...", "info", 2000);
        await loadAllData();
        subscribeRealtime();
      }
    });

    window.addEventListener("offline", () => {
      setRealtimeStatus(false);
      if (state.role === "mensajero") {
        const fellBackFromSatellite = handleCourierMapsOfflineFallback();
        updateCourierSyncBar();
        updateTrackingMetaUI();
        showToast(
          fellBackFromSatellite
            ? "Sin conexión: volviendo al mapa normal. Puedes seguir viendo tus entregas."
            : "Sin conexión. Puedes seguir viendo tus entregas y marcarlas.",
          "info",
          3500
        );
      }
    });

    let session = null;
    try {
      const { data } = await state.sb.auth.getSession();
      session = data?.session || null;

      // Si hay conexión y la sesión está expirada o por expirar, intentar renovarla
      if (session && navigator.onLine) {
        const expMs = Number(session.expires_at || 0) * 1000;
        if (expMs > 0 && expMs <= Date.now() + 60_000) {
          const { data: refreshed, error: refErr } = await state.sb.auth.refreshSession();
          if (!refErr && refreshed?.session) {
            session = refreshed.session;
          } else {
            // No borrar turno_activo: al iniciar sesión de nuevo el mismo usuario retomará su turno
            session = null;
          }
        }
      }
    } catch (err) {
      console.warn("getSession falló sin conexión:", err);
    }

    if (session) {
      await enterApp(session);
      return;
    }

    // Fallback offline SOLO para mensajero previamente autenticado
    if (!navigator.onLine && window.OfflineDB) {
      const savedCourier = await window.OfflineDB.getMeta("courier_session");
      if (savedCourier?.userId && savedCourier?.courierName) {
        await enterApp({
          user: {
            id: savedCourier.userId,
            app_metadata: {
              rol: "mensajero",
              nombre: savedCourier.courierName,
              turno: savedCourier.courierTurno || ""
            }
          }
        });
        return;
      }
    }

    showLoginView();
  }

  boot();
})();
