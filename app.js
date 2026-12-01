(() => {
  "use strict";

  const CONFIG = window.APP_CONFIG || {
    APP_NAME: "Frontepharma Delivery",
    MAP_CENTER: [19.5499, -71.7083],
    MAP_ZOOM: 14,
    TURNOS: {
      "Mañana": ["Mensajero 1", "Mensajero 2"],
      "Tarde": ["Mensajero 3", "Mensajero 4"]
    }
  };

  const STORAGE_KEYS = {
    LAST_TURNO: "frontepharma_ultimo_turno",
    LAST_MENSAJERO: "frontepharma_ultimo_mensajero"
  };

  const COORD_EPSILON = 0.00005; // ~5 metros
  const TRACKING_MIN_INTERVAL_MS = 10_000; // Máximo 1 envío cada 10 s
  const TRACKING_MIN_DISTANCE_M = 15; // Solo si se movió > 15 m
  const TRACKING_MAX_HEARTBEAT_MS = 60_000; // O si pasaron 60 s
  const COURIER_STALE_MS = 120_000; // > 2 min sin actualizar = "sin señal"

  const $ = (id) => document.getElementById(id);

  // Estado global en memoria
  const state = {
    sb: null,
    userId: null,
    role: null, // "farmacia" | "mensajero"
    courierName: "",
    courierTurno: "",
    clients: [],
    addresses: [],
    addressesByClient: new Map(),
    courierLocations: new Map(), // mensajero_id -> fila ubicaciones_mensajeros
    courierMarkers: new Map(), // mensajero_id -> { marker, lat, lng, animFrame }
    markersById: new Map(),
    map: null,
    basemapLayer: null,
    markersLayer: null,
    previewLayer: null,
    courierMarkersLayer: null,
    courierSelfMarker: null,
    courierSelfAccuracyCircle: null,
    pickMarker: null,
    pickedCoords: null, // [lat, lng] del formulario activo
    pharmacySubView: "main", // "main" | "addresses" | "dispatch"
    selectedCourierFilter: null, // nombre del mensajero seleccionado en el panel de farmacia
    pharmacyTickTimer: null,
    editingId: null,
    activeAddressClientId: null,
    editingAddressId: null,
    dispatchClientId: null,
    dispatchSelection: "", // "addr:<id>" | "custom_once" | "custom_save"
    searchQuery: "",
    statusFilter: "todos", // "todos" | "pendiente" | "guardado"
    channel: null,
    deferredInstallPrompt: null,
    waitingSw: null,
    hasFittedCourierOnce: false,
    offlineQueueIds: new Set(),
    offlineQueueCount: 0,
    isSyncing: false,
    isFlushingQueue: false,
    queueRetryTimer: null,
    lastSyncAt: null,
    mapDownloadInProgress: false,
    tracking: {
      active: false,
      watchId: null,
      heartbeatTimer: null,
      uiTickTimer: null,
      wakeLock: null,
      lastSentAt: 0,
      lastSentCoords: null,
      lastKnownPos: null,
      isSending: false
    }
  };

  // =============================================================
  // UTILIDADES SEGURAS (SIN INYECCIÓN DE HTML)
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
    window.setTimeout(() => {
      toast.remove();
    }, durationMs);
  }

  function formatSupabaseError(fallback, error) {
    if (!error) return fallback;
    const parts = [error.code, error.message].filter(Boolean);
    return parts.length ? `${fallback} (${parts.join(": ")})` : fallback;
  }

  function sanitizePhoneForTel(phone) {
    return String(phone || "").replace(/[^\d+]/g, "");
  }

  function buildGoogleMapsUrl(lat, lng) {
    const numLat = Number(lat);
    const numLng = Number(lng);
    return `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(numLat)},${encodeURIComponent(numLng)}`;
  }

  function isValidCoords(lat, lng) {
    return (
      Number.isFinite(lat) &&
      Number.isFinite(lng) &&
      lat >= -90 &&
      lat <= 90 &&
      lng >= -180 &&
      lng <= 180
    );
  }

  function coordsMatch(latA, lngA, latB, lngB) {
    return (
      Math.abs(Number(latA) - Number(latB)) <= COORD_EPSILON &&
      Math.abs(Number(lngA) - Number(lngB)) <= COORD_EPSILON
    );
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
      return {
        status: "stale",
        label: "Sin señal",
        timeText: formatTimeAgo(ts)
      };
    }
    return {
      status: "online",
      label: "En línea",
      timeText: formatTimeAgo(ts)
    };
  }

  /**
   * Extrae [lat, lng] de coordenadas escritas o enlaces de Google Maps.
   */
  function parseLocationInput(raw) {
    const text = String(raw || "").trim();
    if (!text) return { coords: null, reason: "empty" };

    let decoded = text;
    try {
      decoded = decodeURIComponent(text);
    } catch {
      decoded = text;
    }

    const patterns = [
      /!3d(-?\d{1,2}\.\d+)!4d(-?\d{1,3}\.\d+)/,
      /[?&](?:q|ll|destination|query)=(-?\d{1,2}\.\d+)\s*,\s*(-?\d{1,3}\.\d+)/i,
      /@(-?\d{1,2}\.\d+)\s*,\s*(-?\d{1,3}\.\d+)/,
      /(-?\d{1,2}\.\d+)\s*,\s*(-?\d{1,3}\.\d+)/
    ];

    for (const regex of patterns) {
      const match = decoded.match(regex);
      if (match) {
        const lat = Number.parseFloat(match[1]);
        const lng = Number.parseFloat(match[2]);
        if (isValidCoords(lat, lng)) {
          return { coords: [lat, lng], reason: "ok" };
        }
      }
    }

    if (/maps\.app\.goo\.gl|goo\.gl\/maps/i.test(text)) {
      return { coords: null, reason: "short_url" };
    }

    return { coords: null, reason: "invalid" };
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

  // =============================================================
  // HELPERS DE DIRECCIONES Y DESTINOS
  // =============================================================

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
      lat: client.lat,
      lng: client.lng,
      principal: true
    };
  }

  function getActiveDeliveryInfo(client) {
    const principal = getPrincipalAddress(client);
    const hasDestCoords =
      client.destino_lat !== null &&
      client.destino_lat !== undefined &&
      client.destino_lng !== null &&
      client.destino_lng !== undefined;

    const lat = hasDestCoords ? Number(client.destino_lat) : Number(principal.lat);
    const lng = hasDestCoords ? Number(client.destino_lng) : Number(principal.lng);
    const etiqueta = (client.destino_etiqueta || principal.etiqueta || "Casa").trim();
    const referencia =
      client.destino_referencia !== null && client.destino_referencia !== undefined
        ? client.destino_referencia
        : principal.referencia || client.referencia || "";

    const sameCoords = coordsMatch(lat, lng, principal.lat, principal.lng);
    const normDestLabel = etiqueta.toLowerCase();
    const normPrincipalLabel = (principal.etiqueta || "Casa").trim().toLowerCase();
    const isDifferent = !sameCoords || (Boolean(client.destino_etiqueta) && normDestLabel !== normPrincipalLabel);

    return { lat, lng, etiqueta, referencia, isDifferent, principal };
  }

  // =============================================================
  // ICONOS Y POPUPS SEGUROS PARA LEAFLET
  // =============================================================

  function createPinIcon(variant, safeSymbol) {
    // safeSymbol solo permite dígitos o símbolos fijos controlados por la app
    const label = String(safeSymbol || "").replace(/[^0-9+•★]/g, "").slice(0, 3);
    return L.divIcon({
      className: `custom-pin pin-${variant}`,
      html: `<div class="pin-bubble"><span>${label}</span></div>`,
      iconSize: [30, 30],
      iconAnchor: [15, 30],
      popupAnchor: [0, -28]
    });
  }

  function buildSafePopup({ title, subtitle, extraLines = [], lat, lng }) {
    const box = el("div", { className: "popup-box" });
    box.append(el("strong", { textContent: title }));

    if (subtitle) {
      box.append(el("span", { textContent: subtitle }));
    }
    extraLines.forEach((line) => {
      if (line) box.append(el("span", { textContent: line }));
    });

    const link = el("a", {
      className: "popup-link",
      href: buildGoogleMapsUrl(lat, lng),
      target: "_blank",
      rel: "noopener noreferrer",
      textContent: "Abrir en Google Maps"
    });
    box.append(link);
    return box;
  }

  // =============================================================
  // MAPA Y PIN ACTIVO
  // =============================================================

  function getPmtilesAbsoluteUrl() {
    return new URL(CONFIG.PMTILES_URL || "./maps/dajabon.pmtiles", window.location.href).href;
  }

  function getMapCacheName() {
    return CONFIG.MAP_CACHE_NAME || "frontepharma-map-v1";
  }

  function formatBytesMB(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  function mountBasemapLayer() {
    if (!state.map) return;

    if (state.basemapLayer) {
      state.map.removeLayer(state.basemapLayer);
      state.basemapLayer = null;
    }

    const pmtilesUrl = getPmtilesAbsoluteUrl();
    const maxZoom = CONFIG.MAP_MAX_ZOOM || 16;

    if (window.protomapsL?.leafletLayer && window.pmtiles?.PMTiles) {
      const archive = new window.pmtiles.PMTiles(pmtilesUrl);
      state.basemapLayer = window.protomapsL.leafletLayer({
        url: archive,
        flavor: "light",
        lang: "es",
        maxDataZoom: 15,
        maxZoom,
        attribution:
          '<a href="https://protomaps.com" target="_blank" rel="noopener noreferrer">Protomaps</a> · <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">© OpenStreetMap contributors</a>'
      });
      state.basemapLayer.addTo(state.map);
    } else {
      showToast("No se pudo inicializar la capa PMTiles del mapa.", "error", 5000);
    }
  }

  function initMap() {
    if (state.map) {
      state.map.invalidateSize();
      return;
    }

    const maxZoom = CONFIG.MAP_MAX_ZOOM || 16;
    state.map = L.map("map", { zoomControl: true, maxZoom }).setView(
      CONFIG.MAP_CENTER,
      Math.min(CONFIG.MAP_ZOOM, maxZoom)
    );

    mountBasemapLayer();

    state.markersLayer = L.layerGroup().addTo(state.map);
    state.previewLayer = L.layerGroup().addTo(state.map);
    state.courierMarkersLayer = L.layerGroup().addTo(state.map);

    state.map.on("click", (ev) => {
      if (state.role !== "farmacia") return;
      const ll = [ev.latlng.lat, ev.latlng.lng];

      if (state.pharmacySubView === "main") {
        setActivePick(ll, {
          inputId: "client-loc",
          statusId: "loc-status",
          statusText: "Ubicación principal marcada. Puedes arrastrar el pin rojo para afinarla.",
          pinVariant: "pick",
          pinSymbol: "+",
          pan: false
        });
      } else if (state.pharmacySubView === "addresses") {
        setActivePick(ll, {
          inputId: "addr-loc",
          statusId: "addr-loc-status",
          statusText: "Ubicación marcada. Puedes arrastrar el pin rojo para afinarla.",
          pinVariant: "pick",
          pinSymbol: "+",
          pan: false
        });
      } else if (state.pharmacySubView === "dispatch") {
        if (state.dispatchSelection === "custom_once" || state.dispatchSelection === "custom_save") {
          setActivePick(ll, {
            inputId: "dispatch-custom-loc",
            statusId: "dispatch-loc-status",
            statusText: "Destino marcado. Puedes arrastrar el pin morado para afinarlo.",
            pinVariant: "dest",
            pinSymbol: "★",
            pan: false
          });
        } else {
          showToast(
            'Para marcar un punto nuevo en el mapa, elige "Otra ubicación".',
            "info",
            2800
          );
        }
      }
    });

    $("btn-center-map").addEventListener("click", () => {
      state.map.setView(CONFIG.MAP_CENTER, CONFIG.MAP_ZOOM);
    });
  }

  function setActivePick(coords, opts) {
    const [lat, lng] = coords;
    if (!isValidCoords(lat, lng)) return;

    state.pickedCoords = [lat, lng];
    const input = $(opts.inputId);
    if (input) input.value = `${lat.toFixed(6)}, ${lng.toFixed(6)}`;

    const statusEl = $(opts.statusId);
    if (statusEl) {
      statusEl.textContent = opts.statusText;
      statusEl.classList.add("ok");
    }

    if (state.pickMarker) {
      state.pickMarker.remove();
      state.pickMarker = null;
    }

    if (state.map) {
      state.pickMarker = L.marker([lat, lng], {
        draggable: true,
        icon: createPinIcon(opts.pinVariant || "pick", opts.pinSymbol || "+")
      }).addTo(state.map);

      state.pickMarker.on("dragend", () => {
        const pos = state.pickMarker.getLatLng();
        state.pickedCoords = [pos.lat, pos.lng];
        const targetInput = $(opts.inputId);
        if (targetInput) {
          targetInput.value = `${pos.lat.toFixed(6)}, ${pos.lng.toFixed(6)}`;
        }
      });

      if (opts.pan) {
        state.map.setView([lat, lng], Math.max(state.map.getZoom(), 16));
      }
    }
  }

  function clearActivePick(statusId, defaultText) {
    state.pickedCoords = null;
    if (state.pickMarker) {
      state.pickMarker.remove();
      state.pickMarker = null;
    }
    if (statusId) {
      const statusEl = $(statusId);
      if (statusEl) {
        statusEl.textContent = defaultText || "";
        statusEl.classList.remove("ok");
      }
    }
  }

  function clearPreviewLayer() {
    if (state.previewLayer) state.previewLayer.clearLayers();
  }

  function focusCoordsOnMap(lat, lng, markerKey = null) {
    if (!state.map) return;

    const appView = $("app-view");
    if (appView.classList.contains("mobile-mode-list")) {
      setMobileViewMode("split");
    }

    window.setTimeout(() => {
      state.map.invalidateSize();
      state.map.setView([lat, lng], Math.min(16, CONFIG.MAP_MAX_ZOOM || 16));
      if (markerKey) {
        const marker = state.markersById.get(markerKey);
        if (marker) marker.openPopup();
      }
    }, 60);
  }

  // =============================================================
  // DATOS Y REALTIME (SUPABASE)
  // =============================================================

  function setRealtimeStatus(connected) {
    const badge = $("realtime-badge");
    const text = $("realtime-text");
    badge.classList.remove("hidden");
    badge.classList.toggle("offline", !connected);
    text.textContent = connected ? "En vivo" : "Reconectando...";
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

  async function refreshOfflineQueueState() {
    if (!window.OfflineDB) return [];
    try {
      const queue = await window.OfflineDB.getQueuedActions();
      state.offlineQueueIds = new Set(queue.map((q) => q.cliente_id));
      state.offlineQueueCount = queue.length;
      updateCourierSyncBar();
      return queue;
    } catch (err) {
      console.warn("No se pudo leer la cola offline:", err);
      return [];
    }
  }

  function updateCourierSyncBar() {
    if (state.role !== "mensajero") return;
    const bar = $("courier-sync-bar");
    const label = $("courier-sync-label");
    const sub = $("courier-sync-sub");
    if (!bar || !label || !sub) return;

    bar.classList.remove("is-online", "is-offline", "is-syncing");

    const pending = state.offlineQueueCount;
    const pendingSuffix = pending > 0 ? ` (${pending} ${pending === 1 ? "pendiente" : "pendientes"})` : "";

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
          if (!container.children.length) {
            container.classList.add("hidden");
          }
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
          return {
            id: client.id,
            nombre: client.nombre,
            telefono: client.telefono,
            referencia: client.referencia,
            lat: client.lat,
            lng: client.lng,
            estado: client.estado,
            turno: client.turno,
            mensajero: client.mensajero,
            destino_etiqueta: client.destino_etiqueta,
            destino_referencia: client.destino_referencia,
            destino_lat: client.destino_lat,
            destino_lng: client.destino_lng,
            principal_etiqueta: principal.etiqueta,
            principal_referencia: principal.referencia,
            principal_lat: principal.lat,
            principal_lng: principal.lng
          };
        });

      const prevIds = await window.OfflineDB.getMeta(`known_ids:${state.courierName}`);
      const currentIds = myPending.map((d) => d.id);

      if (notifyNewDeliveries && Array.isArray(prevIds)) {
        const prevSet = new Set(prevIds);
        const added = myPending.filter((d) => !prevSet.has(d.id) && !state.offlineQueueIds.has(d.id));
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
      await refreshOfflineQueueState();
      const cached = await window.OfflineDB.getCourierDeliveries(state.courierName);
      const lastSync = await window.OfflineDB.getMeta("last_sync_at");
      if (lastSync) state.lastSyncAt = lastSync;

      state.clients = cached;
      const byClient = new Map();
      cached.forEach((item) => {
        byClient.set(item.id, [
          {
            id: `offline-principal-${item.id}`,
            cliente_id: item.id,
            etiqueta: item.principal_etiqueta || "Casa",
            referencia: item.principal_referencia ?? item.referencia ?? "",
            lat: item.principal_lat ?? item.lat,
            lng: item.principal_lng ?? item.lng,
            principal: true
          }
        ]);
      });
      state.addressesByClient = byClient;
      updateCourierSyncBar();
      renderCurrentRole();
    } catch (err) {
      console.error("Error leyendo copia offline:", err);
    }
  }

  async function loadAllData(options = { notifyNewDeliveries: false }) {
    if (!state.sb) return;

    // Solo el mensajero opera sin conexión; farmacia siempre requiere conexión.
    if (state.role === "mensajero" && !navigator.onLine) {
      await loadCourierFromOfflineDB();
      return;
    }

    if (state.role === "mensajero") {
      state.isSyncing = true;
      updateCourierSyncBar();
    }

    try {
      const queries = [
        state.sb
          .from("clientes")
          .select(
            "id, nombre, telefono, referencia, lat, lng, estado, turno, mensajero, destino_etiqueta, destino_referencia, destino_lat, destino_lng, created_at"
          )
          .order("nombre", { ascending: true }),
        state.sb
          .from("direcciones")
          .select("id, cliente_id, etiqueta, referencia, lat, lng, principal, created_at")
          .order("principal", { ascending: false })
          .order("created_at", { ascending: true })
      ];

      if (state.role === "farmacia") {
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
        showToast(formatSupabaseError("No se pudieron cargar los clientes", clientsRes.error), "error", 6000);
        return;
      }

      if (addrRes.error) {
        console.error("Error al cargar direcciones:", addrRes.error);
        if (state.role === "farmacia") {
          showToast(formatSupabaseError("No se pudieron cargar las direcciones", addrRes.error), "error", 6000);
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

      if (state.role === "farmacia" && locRes) {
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
        await refreshOfflineQueueState();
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
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "clientes" },
        () => {
          loadAllData();
        }
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "direcciones" },
        () => {
          loadAllData();
        }
      );

    if (state.role === "farmacia") {
      channel = channel.on(
        "postgres_changes",
        { event: "*", schema: "public", table: "ubicaciones_mensajeros" },
        (payload) => {
          handleCourierLocationRealtime(payload);
        }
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

    if (state.role === "farmacia") {
      syncCourierMarkersOnMap();
      renderPharmacyCouriersPanel();
    }
  }

  // =============================================================
  // UTILIDAD DE PARSEO + GPS REUTILIZABLE EN LOS 3 FORMULARIOS
  // =============================================================

  function wireLocationHelpers({ inputId, parseBtnId, gpsBtnId, statusId, statusText, pinVariant, pinSymbol }) {
    const handleParse = (notifyIfInvalid = true) => {
      const result = parseLocationInput($(inputId).value);
      if (result.coords) {
        setActivePick(result.coords, {
          inputId,
          statusId,
          statusText,
          pinVariant,
          pinSymbol,
          pan: true
        });
        showToast("Ubicación detectada en el mapa.", "success", 2000);
      } else if (result.reason === "short_url") {
        showToast(
          "Los enlaces cortos de Google Maps no traen coordenadas. Abre el enlace y copia las coordenadas o el enlace largo.",
          "error",
          5000
        );
      } else if (notifyIfInvalid && result.reason === "invalid") {
        showToast("No se encontraron coordenadas válidas (ej. 19.5499, -71.7083).", "error", 3500);
      }
    };

    $(parseBtnId).addEventListener("click", () => handleParse(true));
    $(inputId).addEventListener("change", () => handleParse(false));
    $(inputId).addEventListener("paste", () => {
      window.setTimeout(() => handleParse(true), 40);
    });

    $(gpsBtnId).addEventListener("click", () => {
      if (!navigator.geolocation) {
        showToast("Tu navegador no soporta geolocalización.", "error");
        return;
      }
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          setActivePick([pos.coords.latitude, pos.coords.longitude], {
            inputId,
            statusId,
            statusText,
            pinVariant,
            pinSymbol,
            pan: true
          });
          showToast("Ubicación actual aplicada.", "success", 2000);
        },
        () => {
          showToast("No se pudo obtener tu ubicación actual.", "error");
        },
        { enableHighAccuracy: true, timeout: 10000 }
      );
    });
  }

  // =============================================================
  // CAMBIO DE SUBVISTAS EN FARMACIA
  // =============================================================

  function setPharmacySubView(view) {
    state.pharmacySubView = view;
    $("pharmacy-main").classList.toggle("hidden", view !== "main");
    $("addresses-panel").classList.toggle("hidden", view !== "addresses");
    $("dispatch-panel").classList.toggle("hidden", view !== "dispatch");

    clearActivePick();
    clearPreviewLayer();

    if (view === "main") {
      state.activeAddressClientId = null;
      state.editingAddressId = null;
      state.dispatchClientId = null;
      renderPharmacyListAndMap();
    } else if (view === "addresses") {
      renderAddressesPanel();
    } else if (view === "dispatch") {
      renderDispatchPanel();
    }

    $("sidebar").scrollTo({ top: 0, behavior: "smooth" });
  }

  // =============================================================
  // VISTA FARMACIA: FORMULARIO PRINCIPAL Y LISTA
  // =============================================================

  function setupPharmacyControls() {
    // Selectores de turno y mensajero dentro del panel de envío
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

    // Helpers de ubicación para los 3 formularios
    wireLocationHelpers({
      inputId: "client-loc",
      parseBtnId: "btn-parse-loc",
      gpsBtnId: "btn-my-loc",
      statusId: "loc-status",
      statusText: "Ubicación principal marcada. Puedes arrastrar el pin rojo para afinarla.",
      pinVariant: "pick",
      pinSymbol: "+"
    });

    wireLocationHelpers({
      inputId: "addr-loc",
      parseBtnId: "btn-addr-parse-loc",
      gpsBtnId: "btn-addr-my-loc",
      statusId: "addr-loc-status",
      statusText: "Ubicación marcada. Puedes arrastrar el pin rojo para afinarla.",
      pinVariant: "pick",
      pinSymbol: "+"
    });

    wireLocationHelpers({
      inputId: "dispatch-custom-loc",
      parseBtnId: "btn-dispatch-parse-loc",
      gpsBtnId: "btn-dispatch-my-loc",
      statusId: "dispatch-loc-status",
      statusText: "Destino marcado. Puedes arrastrar el pin morado para afinarlo.",
      pinVariant: "dest",
      pinSymbol: "★"
    });

    // Formulario de cliente principal
    $("btn-cancel-edit").addEventListener("click", resetClientForm);
    $("client-form").addEventListener("submit", handleClientFormSubmit);

    // Buscador y filtros
    $("pharmacy-search").addEventListener("input", (ev) => {
      state.searchQuery = ev.target.value.trim().toLowerCase();
      renderPharmacyListAndMap();
    });

    document.querySelectorAll(".pill-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.statusFilter = btn.dataset.filter || "todos";
        document.querySelectorAll(".pill-btn").forEach((b) => {
          b.classList.toggle("active", b === btn);
        });
        renderPharmacyListAndMap();
      });
    });

    // Limpiar filtro de mensajero seleccionado
    $("btn-clear-courier-filter").addEventListener("click", () => {
      state.selectedCourierFilter = null;
      renderPharmacyCouriersPanel();
      renderPharmacyListAndMap();
    });

    // Subpanel de direcciones
    $("btn-addr-back").addEventListener("click", () => setPharmacySubView("main"));
    $("btn-addr-cancel-edit").addEventListener("click", resetAddressForm);
    $("addr-form").addEventListener("submit", handleAddressFormSubmit);

    // Subpanel de envío a delivery
    $("btn-dispatch-back").addEventListener("click", () => setPharmacySubView("main"));
    $("dispatch-form").addEventListener("submit", handleDispatchFormSubmit);
  }

  async function handleClientFormSubmit(ev) {
    ev.preventDefault();

    const nombre = $("client-name").value.trim();
    const telefono = $("client-phone").value.trim();
    const etiqueta = $("client-label").value.trim() || "Casa";
    const referencia = $("client-ref").value.trim();

    if (!state.pickedCoords && $("client-loc").value.trim()) {
      const parsed = parseLocationInput($("client-loc").value);
      if (parsed.coords) {
        setActivePick(parsed.coords, {
          inputId: "client-loc",
          statusId: "loc-status",
          statusText: "Ubicación principal marcada.",
          pinVariant: "pick",
          pinSymbol: "+",
          pan: true
        });
      }
    }

    if (!nombre) {
      showToast("Escribe el nombre del cliente.", "error");
      $("client-name").focus();
      return;
    }
    if (!state.pickedCoords) {
      showToast("Marca la ubicación principal en el mapa o pega coordenadas.", "error");
      $("client-loc").focus();
      return;
    }

    const saveBtn = $("btn-save-client");
    saveBtn.disabled = true;

    const payload = {
      nombre,
      telefono: telefono || null,
      referencia: referencia || null,
      lat: state.pickedCoords[0],
      lng: state.pickedCoords[1]
    };

    try {
      if (state.editingId) {
        const clientId = state.editingId;
        const { error: updErr } = await state.sb
          .from("clientes")
          .update(payload)
          .eq("id", clientId);

        if (updErr) throw updErr;

        // Sincronizar también la dirección principal en tabla direcciones
        const existingAddrs = getClientAddresses(clientId);
        const principalAddr = existingAddrs.find((a) => a.principal);

        if (principalAddr) {
          const { error: addrErr } = await state.sb
            .from("direcciones")
            .update({
              etiqueta,
              referencia: referencia || null,
              lat: payload.lat,
              lng: payload.lng
            })
            .eq("id", principalAddr.id);
          if (addrErr) throw addrErr;
        } else {
          const { error: addrInsErr } = await state.sb.from("direcciones").insert({
            cliente_id: clientId,
            etiqueta,
            referencia: referencia || null,
            lat: payload.lat,
            lng: payload.lng,
            principal: true
          });
          if (addrInsErr) throw addrInsErr;
        }

        resetClientForm();
        showToast("Cliente y dirección principal actualizados.", "success");
      } else {
        const { data: created, error: insErr } = await state.sb
          .from("clientes")
          .insert({ ...payload, estado: "guardado" })
          .select("id")
          .single();

        if (insErr) throw insErr;

        const { error: addrErr } = await state.sb.from("direcciones").insert({
          cliente_id: created.id,
          etiqueta,
          referencia: referencia || null,
          lat: payload.lat,
          lng: payload.lng,
          principal: true
        });

        if (addrErr) throw addrErr;

        resetClientForm();
        showToast("Cliente registrado correctamente.", "success");
      }

      await loadAllData();
    } catch (error) {
      console.error("Error guardando cliente:", error);
      showToast(formatSupabaseError("Error al guardar el cliente", error), "error", 7000);
    } finally {
      saveBtn.disabled = false;
    }
  }

  function startEditClient(client) {
    const principal = getPrincipalAddress(client);
    state.editingId = client.id;
    $("form-heading").textContent = "Editar cliente";
    $("btn-save-client").textContent = "Guardar cambios";
    $("btn-cancel-edit").classList.remove("hidden");

    $("client-name").value = client.nombre || "";
    $("client-phone").value = client.telefono || "";
    $("client-label").value = principal.etiqueta || "Casa";
    $("client-ref").value = principal.referencia || client.referencia || "";

    setActivePick([principal.lat, principal.lng], {
      inputId: "client-loc",
      statusId: "loc-status",
      statusText: "Ubicación principal marcada. Puedes arrastrar el pin rojo para afinarla.",
      pinVariant: "pick",
      pinSymbol: "+",
      pan: true
    });

    $("sidebar").scrollTo({ top: 0, behavior: "smooth" });
    $("client-name").focus();
  }

  function resetClientForm() {
    state.editingId = null;
    $("form-heading").textContent = "Registrar cliente";
    $("btn-save-client").textContent = "Guardar cliente";
    $("btn-cancel-edit").classList.add("hidden");
    $("client-form").reset();
    $("client-label").value = "Casa";
    clearActivePick("loc-status", "Toca un punto en el mapa para marcar la dirección principal.");
  }

  async function cancelClientDelivery(client) {
    const { error } = await state.sb
      .from("clientes")
      .update({
        estado: "guardado",
        turno: null,
        mensajero: null,
        destino_etiqueta: null,
        destino_referencia: null,
        destino_lat: null,
        destino_lng: null
      })
      .eq("id", client.id);

    if (error) {
      console.error("Error cancelando envío:", error);
      showToast(formatSupabaseError("No se pudo quitar de delivery", error), "error", 6000);
      return;
    }

    showToast("El cliente volvió a estado guardado.", "success");
    await loadAllData();
  }

  async function deleteClient(client) {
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

    if (state.editingId === client.id) {
      resetClientForm();
    }

    showToast("Cliente eliminado.", "success");
    await loadAllData();
  }

  // =============================================================
  // VISTA FARMACIA: PANEL MENSAJEROS Y MARCADORES ANIMADOS EN VIVO
  // =============================================================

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

    // Incluir cualquier mensajero activo en BD cuyo nombre no esté en config.js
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
    if (state.courierMarkersLayer) {
      state.courierMarkersLayer.clearLayers();
    }
  }

  function animateMarkerTo(entry, targetLat, targetLng, durationMs = 800) {
    if (entry.animFrame) {
      cancelAnimationFrame(entry.animFrame);
      entry.animFrame = null;
    }

    const startLat = entry.lat;
    const startLng = entry.lng;

    if (coordsMatch(startLat, startLng, targetLat, targetLng)) {
      entry.lat = targetLat;
      entry.lng = targetLng;
      entry.marker.setLatLng([targetLat, targetLng]);
      return;
    }

    const startTime = performance.now();

    const step = (now) => {
      const t = Math.min(1, (now - startTime) / durationMs);
      const eased = 1 - Math.pow(1 - t, 3);
      const curLat = startLat + (targetLat - startLat) * eased;
      const curLng = startLng + (targetLng - startLng) * eased;
      entry.lat = curLat;
      entry.lng = curLng;
      entry.marker.setLatLng([curLat, curLng]);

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

  function buildCourierMarkerPopup(loc, live) {
    const pendingCount = state.clients.filter(
      (c) => c.estado === "pendiente" && c.mensajero === loc.nombre
    ).length;

    const extras = [
      `Actualizado: ${live.timeText}`,
      pendingCount === 1 ? "1 entrega pendiente" : `${pendingCount} entregas pendientes`
    ];
    if (Number.isFinite(Number(loc.precision_m))) {
      extras.push(`Precisión aprox.: ${Math.round(Number(loc.precision_m))} m`);
    }

    return buildSafePopup({
      title: `🏍 ${loc.nombre}`,
      subtitle: `Estado: ${live.label}`,
      extraLines: extras,
      lat: loc.lat,
      lng: loc.lng
    });
  }

  function syncCourierMarkersOnMap() {
    if (state.role !== "farmacia" || !state.map || !state.courierMarkersLayer) return;

    const activeIds = new Set();

    for (const loc of state.courierLocations.values()) {
      if (!loc.activo || !isValidCoords(Number(loc.lat), Number(loc.lng))) continue;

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
        existing.marker.setPopupContent(buildCourierMarkerPopup(loc, live));
      } else {
        // HTML 100% estático; el nombre se asigna después con textContent
        const icon = L.divIcon({
          className: "courier-map-pin-wrapper",
          html: '<div class="courier-map-pin"><span class="courier-map-label"></span><div class="courier-map-badge">🏍</div></div>',
          iconSize: [0, 0],
          iconAnchor: [0, 0],
          popupAnchor: [0, -56]
        });

        const marker = L.marker([lat, lng], {
          icon,
          zIndexOffset: 600
        }).addTo(state.courierMarkersLayer);

        applyCourierMarkerDomState(marker, loc.nombre, isStale);
        marker.on("add", () => applyCourierMarkerDomState(marker, loc.nombre, isStale));
        marker.bindPopup(buildCourierMarkerPopup(loc, live));

        state.courierMarkers.set(loc.mensajero_id, {
          marker,
          lat,
          lng,
          animFrame: null,
          isStale
        });
      }
    }

    // Quitar marcadores de mensajeros desconectados
    for (const [id, entry] of state.courierMarkers.entries()) {
      if (!activeIds.has(id)) {
        if (entry.animFrame) cancelAnimationFrame(entry.animFrame);
        entry.marker.remove();
        state.courierMarkers.delete(id);
      }
    }
  }

  function selectCourierInPharmacy(courierName) {
    if (state.selectedCourierFilter === courierName) {
      state.selectedCourierFilter = null;
      renderPharmacyCouriersPanel();
      renderPharmacyListAndMap();
      return;
    }

    state.selectedCourierFilter = courierName;
    if (state.pharmacySubView !== "main") {
      setPharmacySubView("main");
    } else {
      renderPharmacyCouriersPanel();
      renderPharmacyListAndMap();
    }

    const loc = findLocationByCourierName(courierName);
    if (loc && loc.activo && isValidCoords(Number(loc.lat), Number(loc.lng)) && state.map) {
      const appView = $("app-view");
      if (appView.classList.contains("mobile-mode-list")) {
        setMobileViewMode("split");
      }
      window.setTimeout(() => {
        state.map.invalidateSize();
        state.map.flyTo([Number(loc.lat), Number(loc.lng)], 16, { duration: 0.6 });
        const markerEntry = state.courierMarkers.get(loc.mensajero_id);
        if (markerEntry) markerEntry.marker.openPopup();
      }, 60);
    } else {
      // Si no tiene ubicación en vivo, encuadrar sus entregas pendientes si tiene
      const pending = state.clients.filter(
        (c) => c.estado === "pendiente" && c.mensajero === courierName
      );
      if (pending.length && state.map) {
        const bounds = L.latLngBounds(
          pending.map((c) => {
            const d = getActiveDeliveryInfo(c);
            return [d.lat, d.lng];
          })
        );
        state.map.fitBounds(bounds, { maxZoom: 16, padding: [40, 40] });
      }
    }
  }

  function renderPharmacyCouriersPanel() {
    if (state.role !== "farmacia") return;
    const listEl = $("pharmacy-couriers-list");
    if (!listEl) return;
    listEl.replaceChildren();

    const directory = buildConfiguredCouriersDirectory();
    let onlineCount = 0;

    directory.forEach(({ nombre, turno }) => {
      const loc = findLocationByCourierName(nombre);
      const live = getCourierLiveStatus(loc);
      if (live.status === "online") onlineCount += 1;

      const pendingCount = state.clients.filter(
        (c) => c.estado === "pendiente" && c.mensajero === nombre
      ).length;

      const subParts = [];
      if (turno) subParts.push(`Turno ${turno}`);
      subParts.push(pendingCount === 1 ? "1 entrega" : `${pendingCount} entregas`);

      const row = el(
        "button",
        {
          type: "button",
          className: `courier-row${state.selectedCourierFilter === nombre ? " selected" : ""}`,
          onClick: () => selectCourierInPharmacy(nombre)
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
    if (onlineEl) {
      onlineEl.textContent = `${onlineCount} en línea`;
    }
  }

  function renderPharmacyListAndMap() {
    const listEl = $("pharmacy-list");
    listEl.replaceChildren();
    state.markersLayer.clearLayers();
    state.markersById.clear();

    renderPharmacyCouriersPanel();
    syncCourierMarkersOnMap();

    const filterBanner = $("courier-filter-banner");
    const filterText = $("courier-filter-text");
    if (state.selectedCourierFilter) {
      filterText.textContent = `Entregas pendientes de ${state.selectedCourierFilter}`;
      filterBanner.classList.remove("hidden");
    } else {
      filterBanner.classList.add("hidden");
    }

    const totalPending = state.clients.filter((c) => c.estado === "pendiente").length;
    const totalSaved = state.clients.length - totalPending;

    document.querySelectorAll(".pill-btn").forEach((btn) => {
      const f = btn.dataset.filter;
      if (f === "todos") btn.textContent = `Todos (${state.clients.length})`;
      if (f === "pendiente") btn.textContent = `Pendientes (${totalPending})`;
      if (f === "guardado") btn.textContent = `Guardados (${totalSaved})`;
    });

    const filtered = state.clients.filter((c) => {
      if (state.selectedCourierFilter) {
        if (c.estado !== "pendiente" || c.mensajero !== state.selectedCourierFilter) {
          return false;
        }
      } else if (state.statusFilter !== "todos" && c.estado !== state.statusFilter) {
        return false;
      }
      if (!state.searchQuery) return true;
      const addrText = getClientAddresses(c.id)
        .map((a) => `${a.etiqueta} ${a.referencia || ""}`)
        .join(" ");
      const haystack = `${c.nombre || ""} ${c.telefono || ""} ${c.referencia || ""} ${c.destino_etiqueta || ""} ${addrText}`.toLowerCase();
      return haystack.includes(state.searchQuery);
    });

    $("pharmacy-count").textContent = String(filtered.length);

    if (!filtered.length) {
      listEl.append(
        el(
          "div",
          { className: "empty-state" },
          el("strong", { textContent: "Sin resultados" }),
          el("span", {
            textContent: state.clients.length
              ? "Ningún cliente coincide con tu búsqueda o filtro."
              : "Registra tu primer cliente usando el formulario de arriba."
          })
        )
      );
      return;
    }

    filtered.forEach((client) => {
      const isPending = client.estado === "pendiente";
      const addresses = getClientAddresses(client.id);
      const principal = getPrincipalAddress(client);
      const delivery = isPending ? getActiveDeliveryInfo(client) : null;

      const tagText = isPending
        ? `Pendiente · ${client.mensajero || "Sin asignar"}${client.turno ? ` (${client.turno})` : ""}`
        : "Guardado";

      const head = el(
        "div",
        { className: "client-card-head" },
        el("h3", { className: "client-name", textContent: client.nombre }),
        el("span", {
          className: `tag${isPending ? " pending" : ""}`,
          textContent: tagText
        })
      );

      const meta = el("div", { className: "client-meta" });
      if (client.telefono) {
        meta.append(el("span", { textContent: `Tel: ${client.telefono}` }));
      }
      const principalSummary = principal.referencia
        ? `${principal.etiqueta}: ${principal.referencia}`
        : principal.etiqueta;
      meta.append(el("span", { className: "client-ref", textContent: principalSummary }));

      if (addresses.length > 1) {
        meta.append(
          el("span", { textContent: `${addresses.length} direcciones guardadas` })
        );
      }

      const cardChildren = [head, meta];

      // Mostrar claramente a qué destino va una entrega pendiente
      if (isPending && delivery) {
        const destBox = el(
          "div",
          { className: `dest-line${delivery.isDifferent ? " alt" : ""}` },
          el("span", {
            textContent: `En camino a: ${delivery.etiqueta}${delivery.isDifferent ? " (distinta a la habitual)" : ""}`
          })
        );
        if (delivery.referencia) {
          destBox.append(el("small", { textContent: delivery.referencia }));
        }
        cardChildren.push(destBox);
      }

      const actions = el("div", { className: "card-actions" });

      actions.append(
        el("button", {
          type: "button",
          className: "btn btn-secondary btn-sm",
          textContent: "Ver",
          onClick: () => {
            if (isPending && delivery) {
              focusCoordsOnMap(delivery.lat, delivery.lng, client.id);
            } else {
              focusCoordsOnMap(principal.lat, principal.lng, client.id);
            }
          }
        })
      );

      actions.append(
        el("button", {
          type: "button",
          className: "btn btn-primary btn-sm",
          textContent: isPending ? "Reasignar" : "Enviar a delivery",
          onClick: () => openDispatchPanel(client)
        })
      );

      actions.append(
        el("button", {
          type: "button",
          className: "btn btn-ghost btn-sm",
          textContent: `Direcciones (${Math.max(addresses.length, 1)})`,
          onClick: () => openAddressesPanel(client)
        })
      );

      if (isPending) {
        actions.append(
          el("button", {
            type: "button",
            className: "btn btn-ghost btn-sm",
            textContent: "Quitar ruta",
            onClick: () => cancelClientDelivery(client)
          })
        );
      }

      actions.append(
        el("button", {
          type: "button",
          className: "btn btn-ghost btn-sm",
          textContent: "Editar",
          onClick: () => startEditClient(client)
        })
      );

      actions.append(
        el("button", {
          type: "button",
          className: "btn btn-danger btn-sm",
          textContent: "Borrar",
          onClick: () => deleteClient(client)
        })
      );

      cardChildren.push(actions);

      const card = el(
        "article",
        { className: `client-card${isPending ? " pending" : ""}` },
        ...cardChildren
      );
      listEl.append(card);

      // Marcadores en el mapa de la farmacia
      if (isPending && delivery && delivery.isDifferent) {
        // Dirección habitual del cliente
        L.marker([principal.lat, principal.lng], {
          icon: createPinIcon("saved", "•")
        })
          .addTo(state.markersLayer)
          .bindPopup(
            buildSafePopup({
              title: `${client.nombre} (${principal.etiqueta})`,
              subtitle: "Dirección habitual",
              extraLines: [principal.referencia, client.telefono ? `Tel: ${client.telefono}` : ""],
              lat: principal.lat,
              lng: principal.lng
            })
          );

        // Línea punteada conectando habitual con destino alterno
        L.polyline(
          [
            [principal.lat, principal.lng],
            [delivery.lat, delivery.lng]
          ],
          { color: "#7c3aed", weight: 2, dashArray: "6 6", opacity: 0.7 }
        ).addTo(state.markersLayer);

        // Marcador distinto (morado ★) para el destino de la entrega
        const destMarker = L.marker([delivery.lat, delivery.lng], {
          icon: createPinIcon("dest", "★")
        })
          .addTo(state.markersLayer)
          .bindPopup(
            buildSafePopup({
              title: `${client.nombre} · Destino: ${delivery.etiqueta}`,
              subtitle: `En camino con ${client.mensajero || "mensajero"}${client.turno ? ` (${client.turno})` : ""}`,
              extraLines: [
                "Dirección diferente a la habitual",
                delivery.referencia,
                client.telefono ? `Tel: ${client.telefono}` : ""
              ],
              lat: delivery.lat,
              lng: delivery.lng
            })
          );

        state.markersById.set(client.id, destMarker);
      } else {
        const lat = isPending && delivery ? delivery.lat : principal.lat;
        const lng = isPending && delivery ? delivery.lng : principal.lng;
        const marker = L.marker([lat, lng], {
          icon: createPinIcon(isPending ? "pending" : "saved", "•")
        })
          .addTo(state.markersLayer)
          .bindPopup(
            buildSafePopup({
              title: client.nombre,
              subtitle: isPending && delivery
                ? `En camino a: ${delivery.etiqueta} · ${client.mensajero || ""}${client.turno ? ` (${client.turno})` : ""}`
                : principal.etiqueta,
              extraLines: [
                isPending && delivery ? delivery.referencia : principal.referencia,
                client.telefono ? `Tel: ${client.telefono}` : ""
              ],
              lat,
              lng
            })
          );

        state.markersById.set(client.id, marker);
      }
    });
  }

  // =============================================================
  // VISTA FARMACIA: GESTOR DE DIRECCIONES DEL CLIENTE
  // =============================================================

  function openAddressesPanel(client) {
    state.activeAddressClientId = client.id;
    resetAddressForm();
    setPharmacySubView("addresses");
  }

  function resetAddressForm() {
    state.editingAddressId = null;
    $("addr-form-heading").textContent = "Agregar dirección";
    $("btn-save-addr").textContent = "Guardar dirección";
    $("btn-addr-cancel-edit").classList.add("hidden");
    $("addr-form").reset();
    clearActivePick("addr-loc-status", "Toca un punto en el mapa para ubicar esta dirección.");
  }

  function startEditAddress(addr) {
    state.editingAddressId = addr.id;
    $("addr-form-heading").textContent = "Editar dirección";
    $("btn-save-addr").textContent = "Guardar cambios";
    $("btn-addr-cancel-edit").classList.remove("hidden");

    $("addr-label").value = addr.etiqueta || "";
    $("addr-ref").value = addr.referencia || "";
    $("addr-principal").checked = Boolean(addr.principal);

    setActivePick([addr.lat, addr.lng], {
      inputId: "addr-loc",
      statusId: "addr-loc-status",
      statusText: "Ubicación marcada. Puedes arrastrar el pin rojo para afinarla.",
      pinVariant: "pick",
      pinSymbol: "+",
      pan: true
    });

    $("addr-label").focus();
  }

  async function syncClientPrincipalColumns(clientId, addr) {
    const { error } = await state.sb
      .from("clientes")
      .update({
        referencia: addr.referencia || null,
        lat: addr.lat,
        lng: addr.lng
      })
      .eq("id", clientId);
    if (error) throw error;
  }

  async function setAddressAsPrincipal(addr) {
    try {
      const { error: unsetErr } = await state.sb
        .from("direcciones")
        .update({ principal: false })
        .eq("cliente_id", addr.cliente_id)
        .eq("principal", true);
      if (unsetErr) throw unsetErr;

      const { error: setErr } = await state.sb
        .from("direcciones")
        .update({ principal: true })
        .eq("id", addr.id);
      if (setErr) throw setErr;

      await syncClientPrincipalColumns(addr.cliente_id, addr);

      showToast(`"${addr.etiqueta}" ahora es la dirección principal.`, "success");
      await loadAllData();
    } catch (error) {
      console.error("Error cambiando dirección principal:", error);
      showToast(formatSupabaseError("No se pudo cambiar la dirección principal", error), "error", 6000);
    }
  }

  async function deleteAddress(addr) {
    const list = getClientAddresses(addr.cliente_id);
    if (list.length <= 1) {
      showToast("El cliente debe conservar al menos una dirección guardada.", "error", 4000);
      return;
    }

    const ok = window.confirm(`¿Borrar la dirección "${addr.etiqueta}"?`);
    if (!ok) return;

    try {
      const { error: delErr } = await state.sb
        .from("direcciones")
        .delete()
        .eq("id", addr.id);
      if (delErr) throw delErr;

      // Si se borró la principal, promover automáticamente la primera restante
      if (addr.principal) {
        const nextPrincipal = list.find((a) => a.id !== addr.id);
        if (nextPrincipal) {
          const { error: promErr } = await state.sb
            .from("direcciones")
            .update({ principal: true })
            .eq("id", nextPrincipal.id);
          if (promErr) throw promErr;

          await syncClientPrincipalColumns(addr.cliente_id, nextPrincipal);
        }
      }

      if (state.editingAddressId === addr.id) {
        resetAddressForm();
      }

      showToast("Dirección eliminada.", "success");
      await loadAllData();
    } catch (error) {
      console.error("Error borrando dirección:", error);
      showToast(formatSupabaseError("No se pudo borrar la dirección", error), "error", 6000);
    }
  }

  async function handleAddressFormSubmit(ev) {
    ev.preventDefault();
    const client = getClientById(state.activeAddressClientId);
    if (!client) return;

    const etiqueta = $("addr-label").value.trim();
    const referencia = $("addr-ref").value.trim();
    const wantPrincipal = $("addr-principal").checked;

    if (!state.pickedCoords && $("addr-loc").value.trim()) {
      const parsed = parseLocationInput($("addr-loc").value);
      if (parsed.coords) {
        setActivePick(parsed.coords, {
          inputId: "addr-loc",
          statusId: "addr-loc-status",
          statusText: "Ubicación marcada.",
          pinVariant: "pick",
          pinSymbol: "+",
          pan: true
        });
      }
    }

    if (!etiqueta) {
      showToast('Escribe una etiqueta (ej. "Trabajo", "Casa de mamá").', "error");
      $("addr-label").focus();
      return;
    }
    if (!state.pickedCoords) {
      showToast("Marca la ubicación en el mapa o pega coordenadas.", "error");
      $("addr-loc").focus();
      return;
    }

    const saveBtn = $("btn-save-addr");
    saveBtn.disabled = true;

    const existingList = getClientAddresses(client.id);
    const editingAddr = state.editingAddressId
      ? existingList.find((a) => a.id === state.editingAddressId)
      : null;

    // Si es la única dirección, debe seguir siendo principal
    const isOnlyAddress =
      existingList.length === 0 || (existingList.length === 1 && editingAddr);
    const finalPrincipal = isOnlyAddress ? true : wantPrincipal;

    try {
      if (finalPrincipal) {
        const { error: unsetErr } = await state.sb
          .from("direcciones")
          .update({ principal: false })
          .eq("cliente_id", client.id)
          .eq("principal", true);
        if (unsetErr) throw unsetErr;
      }

      const payload = {
        etiqueta,
        referencia: referencia || null,
        lat: state.pickedCoords[0],
        lng: state.pickedCoords[1],
        principal: finalPrincipal
      };

      if (state.editingAddressId) {
        const { error: updErr } = await state.sb
          .from("direcciones")
          .update(payload)
          .eq("id", state.editingAddressId);
        if (updErr) throw updErr;

        // Si desmarcó principal en la que era principal, promover otra automáticamente
        if (editingAddr?.principal && !finalPrincipal) {
          const fallback = existingList.find((a) => a.id !== editingAddr.id);
          if (fallback) {
            await state.sb
              .from("direcciones")
              .update({ principal: true })
              .eq("id", fallback.id);
            await syncClientPrincipalColumns(client.id, fallback);
          }
        }
      } else {
        const { error: insErr } = await state.sb.from("direcciones").insert({
          cliente_id: client.id,
          ...payload
        });
        if (insErr) throw insErr;
      }

      if (finalPrincipal) {
        await syncClientPrincipalColumns(client.id, payload);
      }

      const wasEdit = Boolean(state.editingAddressId);
      resetAddressForm();
      showToast(wasEdit ? "Dirección actualizada." : "Dirección agregada.", "success");
      await loadAllData();
    } catch (error) {
      console.error("Error guardando dirección:", error);
      showToast(formatSupabaseError("No se pudo guardar la dirección", error), "error", 7000);
    } finally {
      saveBtn.disabled = false;
    }
  }

  function renderAddressesPanel() {
    const client = getClientById(state.activeAddressClientId);
    if (!client) {
      setPharmacySubView("main");
      return;
    }

    $("addr-client-name").textContent = client.nombre;
    const listEl = $("addr-list");
    listEl.replaceChildren();

    state.markersLayer.clearLayers();
    state.markersById.clear();

    const list = getClientAddresses(client.id);

    if (!list.length) {
      listEl.append(
        el(
          "div",
          { className: "empty-state" },
          el("strong", { textContent: "Sin direcciones registradas" }),
          el("span", { textContent: "Agrega una dirección usando el formulario de abajo." })
        )
      );
      return;
    }

    list.forEach((addr) => {
      const head = el(
        "div",
        { className: "addr-card-head" },
        el("strong", { textContent: addr.etiqueta }),
        addr.principal
          ? el("span", { className: "tag principal", textContent: "Principal" })
          : null
      );

      const refEl = addr.referencia
        ? el("span", { className: "client-ref", textContent: addr.referencia })
        : el("span", { className: "helper-text", textContent: "Sin referencia escrita" });

      const actions = el("div", { className: "card-actions" });

      actions.append(
        el("button", {
          type: "button",
          className: "btn btn-secondary btn-sm",
          textContent: "Ver",
          onClick: () => focusCoordsOnMap(addr.lat, addr.lng, addr.id)
        })
      );

      if (!addr.principal) {
        actions.append(
          el("button", {
            type: "button",
            className: "btn btn-ghost btn-sm",
            textContent: "Hacer principal",
            onClick: () => setAddressAsPrincipal(addr)
          })
        );
      }

      actions.append(
        el("button", {
          type: "button",
          className: "btn btn-ghost btn-sm",
          textContent: "Editar",
          onClick: () => startEditAddress(addr)
        })
      );

      actions.append(
        el("button", {
          type: "button",
          className: "btn btn-danger btn-sm",
          textContent: "Borrar",
          onClick: () => deleteAddress(addr)
        })
      );

      const card = el(
        "article",
        { className: `addr-card${addr.principal ? " is-principal" : ""}` },
        head,
        refEl,
        actions
      );
      listEl.append(card);

      const marker = L.marker([addr.lat, addr.lng], {
        icon: createPinIcon(addr.principal ? "saved" : "dest", addr.principal ? "•" : "★")
      })
        .addTo(state.markersLayer)
        .bindPopup(
          buildSafePopup({
            title: `${client.nombre} · ${addr.etiqueta}`,
            subtitle: addr.principal ? "Dirección principal" : "Dirección adicional",
            extraLines: [addr.referencia],
            lat: addr.lat,
            lng: addr.lng
          })
        );

      state.markersById.set(addr.id, marker);
    });

    if (list.length && !state.pickedCoords && state.map) {
      const bounds = L.latLngBounds(list.map((a) => [a.lat, a.lng]));
      state.map.fitBounds(bounds, { maxZoom: 16, padding: [40, 40] });
    }
  }

  // =============================================================
  // VISTA FARMACIA: PASO DE ELECCIÓN DE DESTINO Y ENVÍO A DELIVERY
  // =============================================================

  function openDispatchPanel(client) {
    state.dispatchClientId = client.id;
    $("dispatch-custom-label").value = "";
    $("dispatch-custom-ref").value = "";
    $("dispatch-custom-loc").value = "";

    const addresses = getClientAddresses(client.id);
    const principal = getPrincipalAddress(client);

    // Preseleccionar turno/mensajero si se está reasignando
    if (client.estado === "pendiente" && client.turno && CONFIG.TURNOS[client.turno]) {
      const turnoSel = $("dispatch-turno");
      const mensSel = $("dispatch-mensajero");
      turnoSel.value = client.turno;
      turnoSel.dispatchEvent(new Event("change"));
      if (client.mensajero && CONFIG.TURNOS[client.turno].includes(client.mensajero)) {
        mensSel.value = client.mensajero;
      }
    }

    // Selección por defecto del destino
    if (client.estado === "pendiente") {
      const active = getActiveDeliveryInfo(client);
      const matched = addresses.find((a) => coordsMatch(a.lat, a.lng, active.lat, active.lng));
      if (matched) {
        state.dispatchSelection = `addr:${matched.id}`;
      } else if (client.destino_lat !== null && client.destino_lng !== null) {
        state.dispatchSelection = "custom_once";
        $("dispatch-custom-label").value = client.destino_etiqueta || "";
        $("dispatch-custom-ref").value = client.destino_referencia || "";
      } else if (principal.id) {
        state.dispatchSelection = `addr:${principal.id}`;
      } else {
        state.dispatchSelection = "custom_once";
      }
    } else if (principal.id) {
      state.dispatchSelection = `addr:${principal.id}`;
    } else {
      state.dispatchSelection = "custom_once";
    }

    setPharmacySubView("dispatch");

    // Si veníamos de reasignar un destino personalizado previo, colocar el pin
    if (
      client.estado === "pendiente" &&
      state.dispatchSelection === "custom_once" &&
      client.destino_lat !== null &&
      client.destino_lng !== null
    ) {
      setActivePick([client.destino_lat, client.destino_lng], {
        inputId: "dispatch-custom-loc",
        statusId: "dispatch-loc-status",
        statusText: "Destino actual cargado. Puedes arrastrar el pin morado para moverlo.",
        pinVariant: "dest",
        pinSymbol: "★",
        pan: true
      });
    }
  }

  function updateDispatchSelectionUI() {
    const client = getClientById(state.dispatchClientId);
    if (!client) return;

    const isCustom =
      state.dispatchSelection === "custom_once" || state.dispatchSelection === "custom_save";
    const customBox = $("dispatch-custom-box");
    customBox.classList.toggle("hidden", !isCustom);

    const labelTitle = $("dispatch-custom-label-title");
    const labelInput = $("dispatch-custom-label");
    if (state.dispatchSelection === "custom_save") {
      labelTitle.textContent = "Etiqueta para guardar en direcciones *";
      labelInput.placeholder = "Ej. Trabajo, Casa de mamá, Tienda...";
    } else {
      labelTitle.textContent = "Etiqueta breve del destino (opcional)";
      labelInput.placeholder = 'Ej. Parque central, Clínica... (por defecto "Otra ubicación")';
    }

    // Marcar tarjeta seleccionada
    document.querySelectorAll("#dispatch-dest-options .dest-option").forEach((optEl) => {
      const radio = optEl.querySelector('input[type="radio"]');
      const checked = radio && radio.value === state.dispatchSelection;
      if (radio) radio.checked = checked;
      optEl.classList.toggle("selected", Boolean(checked));
    });

    // Actualizar marcador de vista previa en el mapa
    clearPreviewLayer();
    const principal = getPrincipalAddress(client);

    if (!isCustom) {
      clearActivePick("dispatch-loc-status", "Toca el mapa para marcar el destino de esta entrega.");

      const addrId = state.dispatchSelection.replace(/^addr:/, "");
      const selectedAddr = getClientAddresses(client.id).find((a) => a.id === addrId) || principal;

      if (selectedAddr && state.map) {
        const isAlt = !selectedAddr.principal;
        if (isAlt) {
          // Mostrar dirección habitual + línea punteada + marcador distinto de destino
          L.marker([principal.lat, principal.lng], {
            icon: createPinIcon("saved", "•")
          })
            .addTo(state.previewLayer)
            .bindPopup(
              buildSafePopup({
                title: `${client.nombre} (${principal.etiqueta})`,
                subtitle: "Dirección habitual",
                extraLines: [principal.referencia],
                lat: principal.lat,
                lng: principal.lng
              })
            );

          L.polyline(
            [
              [principal.lat, principal.lng],
              [selectedAddr.lat, selectedAddr.lng]
            ],
            { color: "#7c3aed", weight: 2, dashArray: "6 6", opacity: 0.75 }
          ).addTo(state.previewLayer);

          const destPin = L.marker([selectedAddr.lat, selectedAddr.lng], {
            icon: createPinIcon("dest", "★")
          })
            .addTo(state.previewLayer)
            .bindPopup(
              buildSafePopup({
                title: `Destino seleccionado: ${selectedAddr.etiqueta}`,
                subtitle: "Dirección diferente a la habitual",
                extraLines: [selectedAddr.referencia],
                lat: selectedAddr.lat,
                lng: selectedAddr.lng
              })
            );

          state.map.setView([selectedAddr.lat, selectedAddr.lng], 16);
          destPin.openPopup();
        } else {
          const pin = L.marker([selectedAddr.lat, selectedAddr.lng], {
            icon: createPinIcon("pending", "•")
          })
            .addTo(state.previewLayer)
            .bindPopup(
              buildSafePopup({
                title: `Destino seleccionado: ${selectedAddr.etiqueta}`,
                subtitle: "Dirección principal",
                extraLines: [selectedAddr.referencia],
                lat: selectedAddr.lat,
                lng: selectedAddr.lng
              })
            );
          state.map.setView([selectedAddr.lat, selectedAddr.lng], 16);
          pin.openPopup();
        }
      }
    } else {
      // En modo personalizado, mostrar la dirección habitual como referencia en el mapa
      if (state.map) {
        L.marker([principal.lat, principal.lng], {
          icon: createPinIcon("saved", "•")
        })
          .addTo(state.previewLayer)
          .bindPopup(
            buildSafePopup({
              title: `${client.nombre} (${principal.etiqueta})`,
              subtitle: "Dirección habitual",
              extraLines: [principal.referencia],
              lat: principal.lat,
              lng: principal.lng
            })
          );
      }
    }
  }

  function renderDispatchPanel() {
    const client = getClientById(state.dispatchClientId);
    if (!client) {
      setPharmacySubView("main");
      return;
    }

    const isReassign = client.estado === "pendiente";
    $("dispatch-heading").textContent = isReassign ? "Reasignar entrega" : "Enviar a delivery";
    $("dispatch-client-name").textContent = client.nombre;
    $("btn-confirm-dispatch").textContent = isReassign
      ? "Confirmar reasignación"
      : "Confirmar envío a delivery";

    const optionsWrap = $("dispatch-dest-options");
    optionsWrap.replaceChildren();

    state.markersLayer.clearLayers();
    state.markersById.clear();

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
      const title = addr.principal ? `${addr.etiqueta} (Principal)` : addr.etiqueta;
      const val = addr.id ? `addr:${addr.id}` : "addr:fallback";
      appendRadioOption({
        value: val,
        title,
        subtitle: addr.referencia || "Ubicación guardada"
      });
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

    if (isCustom) {
      const customLabel = $("dispatch-custom-label").value.trim();
      const customRef = $("dispatch-custom-ref").value.trim();

      if (!state.pickedCoords && $("dispatch-custom-loc").value.trim()) {
        const parsed = parseLocationInput($("dispatch-custom-loc").value);
        if (parsed.coords) {
          setActivePick(parsed.coords, {
            inputId: "dispatch-custom-loc",
            statusId: "dispatch-loc-status",
            statusText: "Destino marcado.",
            pinVariant: "dest",
            pinSymbol: "★",
            pan: true
          });
        }
      }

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

      if (!state.pickedCoords) {
        showToast("Marca el destino en el mapa o pega coordenadas.", "error");
        $("dispatch-custom-loc").focus();
        return;
      }

      destEtiqueta = customLabel || "Otra ubicación";
      destReferencia = customRef;
      destLat = state.pickedCoords[0];
      destLng = state.pickedCoords[1];
    } else {
      const addrId = state.dispatchSelection.replace(/^addr:/, "");
      const chosen =
        getClientAddresses(client.id).find((a) => a.id === addrId) || getPrincipalAddress(client);

      destEtiqueta = chosen.etiqueta || "Casa";
      destReferencia = chosen.referencia || "";
      destLat = chosen.lat;
      destLng = chosen.lng;
    }

    const submitBtn = $("btn-confirm-dispatch");
    submitBtn.disabled = true;

    try {
      // Si eligió guardar para este cliente, insertar en tabla direcciones
      if (state.dispatchSelection === "custom_save") {
        const { error: saveAddrErr } = await state.sb.from("direcciones").insert({
          cliente_id: client.id,
          etiqueta: destEtiqueta,
          referencia: destReferencia || null,
          lat: destLat,
          lng: destLng,
          principal: false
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
          destino_lng: destLng
        })
        .eq("id", client.id);

      if (updErr) throw updErr;

      sessionStorage.setItem(STORAGE_KEYS.LAST_TURNO, turno);
      sessionStorage.setItem(STORAGE_KEYS.LAST_MENSAJERO, mensajero);

      showToast(`Enviado a ${mensajero} (${turno}) — Destino: ${destEtiqueta}.`, "success", 3600);
      setPharmacySubView("main");
      await loadAllData();
    } catch (error) {
      console.error("Error enviando a delivery:", error);
      showToast(formatSupabaseError("No se pudo enviar la entrega", error), "error", 7000);
    } finally {
      submitBtn.disabled = false;
    }
  }

  // =============================================================
  // VISTA MENSAJERO Y SEGUIMIENTO EN VIVO (GPS + WAKE LOCK)
  // =============================================================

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

  function updateCourierSelfGpsOnMap(lat, lng, accuracy) {
    if (state.role !== "mensajero" || !state.map || !isValidCoords(lat, lng)) return;

    if (!state.courierSelfMarker) {
      const selfIcon = L.divIcon({
        className: "self-gps-pin",
        html: '<div class="self-gps-dot"></div>',
        iconSize: [18, 18],
        iconAnchor: [9, 9]
      });
      state.courierSelfMarker = L.marker([lat, lng], {
        icon: selfIcon,
        zIndexOffset: 800,
        interactive: false
      }).addTo(state.map);
    } else {
      state.courierSelfMarker.setLatLng([lat, lng]);
    }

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
    if (Number.isFinite(acc)) {
      parts.push(`Precisión ~${Math.round(acc)} m`);
    }

    if (state.tracking.wakeLock) {
      parts.push("Pantalla activa");
    }

    metaEl.textContent = parts.join(" · ");
  }

  function updateShiftToggleUI() {
    const btn = $("btn-shift-toggle");
    const banner = $("tracking-banner");
    if (!btn || !banner) return;

    if (state.tracking.active) {
      btn.textContent = "⏹ Terminar turno";
      btn.classList.remove("btn-primary");
      btn.classList.add("btn-shift-active");
      banner.classList.remove("hidden");
      updateTrackingMetaUI();
    } else {
      btn.textContent = "▶ Iniciar turno";
      btn.classList.remove("btn-shift-active");
      btn.classList.add("btn-primary");
      banner.classList.add("hidden");
    }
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
    if (!state.sb || !state.userId || !state.courierName || state.tracking.isSending) return;
    // Sin conexión: pausar envíos sin acumular historial de recorridos
    if (!navigator.onLine) {
      updateTrackingMetaUI();
      return;
    }

    state.tracking.isSending = true;

    try {
      const nowIso = new Date().toISOString();
      const { error } = await state.sb.from("ubicaciones_mensajeros").upsert(
        {
          mensajero_id: state.userId,
          nombre: state.courierName,
          lat,
          lng,
          precision_m: Number.isFinite(accuracy) ? Math.round(accuracy) : null,
          actualizado_en: nowIso,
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
      if (!isLikelyNetworkError(err)) {
        console.error("Error enviando ubicación:", err);
      }
      updateTrackingMetaUI();
    } finally {
      state.tracking.isSending = false;
    }
  }

  function handleGeoPosition(position) {
    if (!state.tracking.active) return;

    const { latitude: lat, longitude: lng, accuracy } = position.coords;
    if (!isValidCoords(lat, lng)) return;

    state.tracking.lastKnownPos = { lat, lng, accuracy };
    updateCourierSelfGpsOnMap(lat, lng, accuracy);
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
      setTrackingError(
        "Permiso de ubicación denegado. Activa el permiso de ubicación para esta app en los ajustes de tu navegador y vuelve a iniciar turno."
      );
      stopShiftTracking({ keepError: true, notify: false });
    } else if (err.code === 2) {
      setTrackingError(
        "No se puede obtener señal GPS. Verifica que la ubicación/GPS de tu celular esté encendida."
      );
    } else if (err.code === 3) {
      setTrackingError("Sin señal GPS por el momento. Esperando conexión...");
    } else {
      setTrackingError("Ocurrió un problema al obtener tu ubicación GPS.");
    }
  }

  function startShiftTracking() {
    if (!("geolocation" in navigator)) {
      setTrackingError("Tu navegador no soporta seguimiento por GPS.");
      return;
    }

    setTrackingError("");
    state.tracking.active = true;
    state.tracking.lastSentAt = 0;
    state.tracking.lastSentCoords = null;
    state.tracking.lastKnownPos = null;
    updateShiftToggleUI();

    requestWakeLock();

    state.tracking.watchId = navigator.geolocation.watchPosition(
      handleGeoPosition,
      handleGeoError,
      {
        enableHighAccuracy: true,
        maximumAge: 5000,
        timeout: 20000
      }
    );

    // Latido cada 30 s para reenviar si pasaron 60 s sin movimiento (evita marcar "sin señal")
    state.tracking.heartbeatTimer = window.setInterval(() => {
      if (!state.tracking.active || !state.tracking.lastKnownPos) return;
      const elapsed = Date.now() - state.tracking.lastSentAt;
      if (elapsed >= TRACKING_MAX_HEARTBEAT_MS) {
        const { lat, lng, accuracy } = state.tracking.lastKnownPos;
        sendLocationUpsert(lat, lng, accuracy);
      }
    }, 30_000);

    state.tracking.uiTickTimer = window.setInterval(updateTrackingMetaUI, 5_000);
    showToast("Turno iniciado. Compartiendo ubicación en vivo.", "success");
  }

  async function stopShiftTracking(options = { keepError: false, notify: false }) {
    const wasActive = state.tracking.active;
    state.tracking.active = false;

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
    clearCourierSelfGpsOnMap();
    $("gps-consent-box")?.classList.add("hidden");
    if (!options.keepError) setTrackingError("");
    updateShiftToggleUI();

    if (state.sb && state.userId && navigator.onLine) {
      const { error } = await state.sb
        .from("ubicaciones_mensajeros")
        .update({
          activo: false,
          actualizado_en: new Date().toISOString()
        })
        .eq("mensajero_id", state.userId);

      if (error) {
        console.warn("No se pudo marcar turno como inactivo:", error);
      }
    }

    if (wasActive && options.notify) {
      showToast("Turno terminado. Dejaste de compartir tu ubicación.", "info");
    }
  }

  // =============================================================
  // DESCARGA DEL MAPA OFFLINE (PMTILES) CON BARRA DE PROGRESO
  // =============================================================

  async function checkOfflineMapStatus() {
    const statusEl = $("offline-map-status");
    const btn = $("btn-download-map");
    if (!statusEl || !btn) return;

    if (!("caches" in window)) {
      statusEl.textContent = "No compatible";
      statusEl.classList.remove("map-ready");
      btn.disabled = true;
      return;
    }

    try {
      const cache = await caches.open(getMapCacheName());
      const cacheKey = new Request(getPmtilesAbsoluteUrl(), { method: "GET" });
      const cached = await cache.match(cacheKey);

      if (cached) {
        const lenHeader = Number(cached.headers.get("content-length"));
        const sizeBytes = Number.isFinite(lenHeader) && lenHeader > 0
          ? lenHeader
          : (await cached.clone().blob()).size;
        statusEl.textContent = `Descargado (${formatBytesMB(sizeBytes)})`;
        statusEl.classList.add("map-ready");
        btn.textContent = "Actualizar mapa sin internet";
      } else {
        statusEl.textContent = "Sin descargar";
        statusEl.classList.remove("map-ready");
        btn.textContent = "Descargar mapa para usar sin internet";
      }
    } catch (err) {
      console.warn("Error comprobando caché del mapa:", err);
    }
  }

  async function downloadOfflineMap() {
    if (state.mapDownloadInProgress) return;
    if (!navigator.onLine) {
      showToast("Necesitas conexión a internet para descargar el mapa.", "error");
      return;
    }
    if (!("caches" in window)) {
      showToast("Tu navegador no soporta caché offline para mapas.", "error");
      return;
    }

    const btn = $("btn-download-map");
    const progressWrap = $("offline-map-progress-wrap");
    const progressBar = $("offline-map-progress-bar");
    const progressText = $("offline-map-progress-text");

    state.mapDownloadInProgress = true;
    btn.disabled = true;
    btn.textContent = "Descargando mapa...";
    progressWrap.classList.remove("hidden");
    progressBar.style.width = "0%";
    progressText.textContent = "Conectando...";

    try {
      const pmtilesUrl = getPmtilesAbsoluteUrl();
      const response = await fetch(pmtilesUrl, { cache: "no-store" });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} al descargar el mapa PMTiles.`);
      }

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
            progressBar.style.width = `${pct}%`;
            progressText.textContent = `${pct}% · ${formatBytesMB(received)} / ${formatBytesMB(totalBytes)}`;
          } else {
            progressBar.style.width = "60%";
            progressText.textContent = `Descargado: ${formatBytesMB(received)}`;
          }
        }

        blob = new Blob(chunks, { type: "application/octet-stream" });
      } else {
        blob = await response.blob();
      }

      progressBar.style.width = "100%";
      progressText.textContent = `Guardando mapa (${formatBytesMB(blob.size)})...`;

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

      // Recargar capa PMTiles para que use el archivo cacheado con ETag consistente
      mountBasemapLayer();
      await checkOfflineMapStatus();
      showToast("Mapa de Dajabón guardado para usar sin internet.", "success", 3500);
    } catch (err) {
      console.error("Error descargando mapa offline:", err);
      showToast(
        "No se pudo descargar el mapa offline. Verifica que exista maps/dajabon.pmtiles y tu conexión.",
        "error",
        6000
      );
    } finally {
      state.mapDownloadInProgress = false;
      btn.disabled = false;
      window.setTimeout(() => {
        progressWrap.classList.add("hidden");
      }, 900);
      await checkOfflineMapStatus();
    }
  }

  // =============================================================
  // COLA OFFLINE DE ENTREGAS Y DETECCIÓN DE CONFLICTOS
  // =============================================================

  function scheduleQueueRetry(delayMs = 10_000) {
    if (state.queueRetryTimer) {
      clearTimeout(state.queueRetryTimer);
      state.queueRetryTimer = null;
    }
    state.queueRetryTimer = window.setTimeout(() => {
      state.queueRetryTimer = null;
      if (state.role === "mensajero" && navigator.onLine) {
        flushOfflineQueue();
      }
    }, delayMs);
  }

  async function enqueueOfflineDelivered(client) {
    const info = getActiveDeliveryInfo(client);
    await window.OfflineDB.enqueueDeliveredAction({
      cliente_id: client.id,
      cliente_nombre: client.nombre,
      destino_etiqueta: info.etiqueta,
      expected_mensajero: state.courierName,
      expected_turno: client.turno || null,
      expected_destino_lat: info.lat,
      expected_destino_lng: info.lng,
      expected_destino_etiqueta: client.destino_etiqueta || null,
      queued_at: new Date().toISOString(),
      attempts: 0
    });

    await refreshOfflineQueueState();
    renderCourierListAndMap();
    if (navigator.onLine) {
      scheduleQueueRetry(5_000);
    }
  }

  async function flushOfflineQueue() {
    if (state.role !== "mensajero" || !window.OfflineDB || !state.sb) return;
    if (!navigator.onLine || state.isFlushingQueue) return;

    // Bloqueo síncrono ANTES de cualquier await para impedir duplicados
    state.isFlushingQueue = true;
    let syncedCount = 0;
    let shouldRetryLater = false;
    let maxAttempts = 0;

    try {
      const queue = await refreshOfflineQueueState();
      if (!queue.length) return;

      state.isSyncing = true;
      updateCourierSyncBar();

      // Asegurar sesión fresca al reconectar
      await state.sb.auth.getSession();

      for (const item of queue) {
        if (!navigator.onLine) {
          shouldRetryLater = true;
          break;
        }

        // 1. Verificar estado actual en el servidor antes de sobrescribir
        const { data: serverRow, error: fetchErr } = await state.sb
          .from("clientes")
          .select(
            "id, nombre, estado, mensajero, turno, lat, lng, destino_etiqueta, destino_referencia, destino_lat, destino_lng"
          )
          .eq("id", item.cliente_id)
          .maybeSingle();

        if (fetchErr) {
          if (isLikelyNetworkError(fetchErr)) {
            const nextAttempts = (item.attempts || 0) + 1;
            maxAttempts = Math.max(maxAttempts, nextAttempts);
            await window.OfflineDB.updateQueuedAction({
              ...item,
              attempts: nextAttempts,
              last_error: fetchErr.message || "Error de red"
            });
            shouldRetryLater = true;
            break;
          }
          console.error("Error consultando entrega en cola:", fetchErr);
          const nextAttempts = (item.attempts || 0) + 1;
          maxAttempts = Math.max(maxAttempts, nextAttempts);
          await window.OfflineDB.updateQueuedAction({
            ...item,
            attempts: nextAttempts,
            last_error: fetchErr.message || "Error de servidor"
          });
          shouldRetryLater = true;
          continue;
        }

        // Caso A: el cliente ya no existe
        if (!serverRow) {
          await window.OfflineDB.removeQueuedAction(item.cliente_id);
          addCourierSyncNotice(
            `La entrega de "${item.cliente_nombre}" fue eliminada por la farmacia mientras estabas sin conexión.`
          );
          continue;
        }

        // Caso B: ya no está pendiente en el servidor
        if (serverRow.estado !== "pendiente") {
          await window.OfflineDB.removeQueuedAction(item.cliente_id);
          addCourierSyncNotice(
            `La entrega de "${item.cliente_nombre}" ya figuraba como cerrada en el servidor.`
          );
          continue;
        }

        // Caso C: fue reasignada a otro mensajero -> NO sobrescribir
        if (serverRow.mensajero !== item.expected_mensajero) {
          await window.OfflineDB.removeQueuedAction(item.cliente_id);
          addCourierSyncNotice(
            `Conflicto: la entrega de "${item.cliente_nombre}" fue reasignada a "${serverRow.mensajero || "otro mensajero"}" mientras estabas sin conexión. No se sobrescribió.`
          );
          continue;
        }

        // Caso D: el destino fue cambiado por la farmacia -> NO sobrescribir
        const serverDestLat = serverRow.destino_lat ?? serverRow.lat;
        const serverDestLng = serverRow.destino_lng ?? serverRow.lng;
        const destCoordsChanged = !coordsMatch(
          serverDestLat,
          serverDestLng,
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

        // Caso E: sin conflictos -> aplicar actualización con guarda optimista
        const { data: updatedRows, error: updErr } = await state.sb
          .from("clientes")
          .update({
            estado: "guardado",
            turno: null,
            mensajero: null,
            destino_etiqueta: null,
            destino_referencia: null,
            destino_lat: null,
            destino_lng: null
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
      const backoffMs = Math.min(30_000, 5_000 * Math.max(1, maxAttempts));
      scheduleQueueRetry(backoffMs);
    }
  }

  function setupCourierControls() {
    $("btn-shift-toggle").addEventListener("click", () => {
      if (state.tracking.active) {
        stopShiftTracking({ keepError: false, notify: true });
      } else {
        setTrackingError("");
        $("gps-consent-box").classList.remove("hidden");
      }
    });

    $("btn-gps-cancel").addEventListener("click", () => {
      $("gps-consent-box").classList.add("hidden");
    });

    $("btn-gps-confirm").addEventListener("click", () => {
      $("gps-consent-box").classList.add("hidden");
      startShiftTracking();
    });

    $("btn-download-map").addEventListener("click", () => {
      downloadOfflineMap();
    });

    $("btn-courier-fit").addEventListener("click", () => {
      fitCourierBounds();
    });

    // Re-adquirir Screen Wake Lock al volver a primer plano si el turno sigue activo
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && state.tracking.active && !state.tracking.wakeLock) {
        requestWakeLock();
      }
    });
  }

  function getMyDeliveries() {
    return state.clients.filter(
      (c) =>
        c.estado === "pendiente" &&
        c.mensajero === state.courierName &&
        !state.offlineQueueIds.has(c.id)
    );
  }

  function fitCourierBounds() {
    if (!state.map) return;
    const deliveries = getMyDeliveries();
    if (!deliveries.length) {
      state.map.setView(CONFIG.MAP_CENTER, CONFIG.MAP_ZOOM);
      return;
    }
    const coords = deliveries.map((d) => {
      const info = getActiveDeliveryInfo(d);
      return [info.lat, info.lng];
    });
    const bounds = L.latLngBounds(coords);
    state.map.fitBounds(bounds, { maxZoom: 16, padding: [36, 36] });
  }

  async function markAsDelivered(client) {
    const info = getActiveDeliveryInfo(client);
    const ok = window.confirm(
      `¿Confirmar entrega completada para "${client.nombre}" en "${info.etiqueta}"?`
    );
    if (!ok) return;

    // Si el mensajero está sin conexión, encolar en IndexedDB sin duplicar
    if (!navigator.onLine && window.OfflineDB) {
      await enqueueOfflineDelivered(client);
      showToast(
        `Entrega de ${client.nombre} guardada sin conexión. Se sincronizará al volver la señal.`,
        "success",
        4000
      );
      return;
    }

    try {
      const { data: updatedRows, error } = await state.sb
        .from("clientes")
        .update({
          estado: "guardado",
          turno: null,
          mensajero: null,
          destino_etiqueta: null,
          destino_referencia: null,
          destino_lat: null,
          destino_lng: null
        })
        .eq("id", client.id)
        .eq("estado", "pendiente")
        .eq("mensajero", state.courierName)
        .select("id");

      if (error) {
        if (window.OfflineDB && isLikelyNetworkError(error)) {
          await enqueueOfflineDelivered(client);
          showToast(
            `Sin señal al enviar. "${client.nombre}" quedó en cola para sincronizar automáticamente.`,
            "info",
            4500
          );
          return;
        }
        console.error("Error marcando entrega:", error);
        showToast(formatSupabaseError("No se pudo marcar como entregado", error), "error", 6000);
        return;
      }

      if (!updatedRows || !updatedRows.length) {
        addCourierSyncNotice(
          `La entrega de "${client.nombre}" fue reasignada o modificada en el servidor. Se actualizó tu lista.`
        );
        await loadAllData();
        return;
      }

      showToast(`Entrega de ${client.nombre} completada.`, "success");
      await loadAllData();
    } catch (err) {
      if (window.OfflineDB && isLikelyNetworkError(err)) {
        await enqueueOfflineDelivered(client);
        showToast(
          `Sin señal al enviar. "${client.nombre}" quedó en cola para sincronizar automáticamente.`,
          "info",
          4500
        );
      } else {
        console.error("Error marcando entrega:", err);
        showToast("No se pudo marcar como entregado. Intenta de nuevo.", "error", 6000);
      }
    }
  }

  function renderCourierListAndMap() {
    const listEl = $("courier-list");
    listEl.replaceChildren();
    state.markersLayer.clearLayers();
    clearPreviewLayer();
    state.markersById.clear();

    const deliveries = getMyDeliveries();
    $("courier-pending-count").textContent = String(deliveries.length);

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

    deliveries.forEach((client, idx) => {
      const stopNumber = idx + 1;
      const dest = getActiveDeliveryInfo(client);
      const cleanPhone = sanitizePhoneForTel(client.telefono);

      const info = el(
        "div",
        { className: "delivery-info" },
        el("h3", { className: "delivery-name", textContent: client.nombre }),
        el("span", {
          className: `delivery-dest-chip${dest.isDifferent ? " alt" : ""}`,
          textContent: `Destino: ${dest.etiqueta}`
        })
      );

      if (dest.referencia) {
        info.append(el("p", { className: "delivery-ref", textContent: dest.referencia }));
      }
      if (client.telefono) {
        info.append(
          el("p", { className: "delivery-phone", textContent: `Tel: ${client.telefono}` })
        );
      }

      const head = el(
        "div",
        {
          className: "delivery-head",
          title: "Tocar para ubicar el destino en el mapa",
          onClick: () => focusCoordsOnMap(dest.lat, dest.lng, client.id)
        },
        el("span", { className: "delivery-num", textContent: String(stopNumber) }),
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
        className: `delivery-actions${cleanPhone ? "" : " no-phone"}`
      });

      actions.append(
        el("a", {
          className: "btn btn-primary btn-xl btn-nav",
          href: buildGoogleMapsUrl(dest.lat, dest.lng),
          target: "_blank",
          rel: "noopener noreferrer",
          textContent: "🧭 Navegar"
        })
      );

      if (cleanPhone) {
        actions.append(
          el("a", {
            className: "btn btn-accent btn-xl",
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

      const card = el("article", { className: "delivery-card" }, ...cardChildren);
      listEl.append(card);

      // Marcador siempre en las coordenadas del destino
      const marker = L.marker([dest.lat, dest.lng], {
        icon: createPinIcon(dest.isDifferent ? "dest" : "pending", String(stopNumber))
      })
        .addTo(state.markersLayer)
        .bindPopup(
          buildSafePopup({
            title: `${stopNumber}. ${client.nombre}`,
            subtitle: `Destino: ${dest.etiqueta}`,
            extraLines: [
              dest.isDifferent ? "⚠️ Dirección diferente a la habitual" : "",
              dest.referencia,
              client.telefono ? `Tel: ${client.telefono}` : ""
            ],
            lat: dest.lat,
            lng: dest.lng
          })
        );

      state.markersById.set(client.id, marker);
    });

    if (!state.hasFittedCourierOnce) {
      state.hasFittedCourierOnce = true;
      window.setTimeout(() => fitCourierBounds(), 80);
    }
  }

  // =============================================================
  // CAMBIO DE VISTA EN MÓVIL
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
      btn.addEventListener("click", () => {
        setMobileViewMode(btn.dataset.view || "split");
      });
    });
  }

  // =============================================================
  // FLUJO DE SESIÓN Y ARRANQUE
  // =============================================================

  function renderCurrentRole() {
    if (state.role === "farmacia") {
      syncCourierMarkersOnMap();
      if (state.pharmacySubView === "addresses") {
        renderAddressesPanel();
      } else if (state.pharmacySubView === "dispatch") {
        renderDispatchPanel();
      } else {
        renderPharmacyListAndMap();
      }
    } else if (state.role === "mensajero") {
      renderCourierListAndMap();
    }
  }

  function startPharmacyLiveTick() {
    stopPharmacyLiveTick();
    state.pharmacyTickTimer = window.setInterval(() => {
      if (state.role === "farmacia") {
        renderPharmacyCouriersPanel();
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

  function showLoginView() {
    $("config-warning").classList.add("hidden");
    $("app-view").classList.add("hidden");
    $("btn-logout").classList.add("hidden");
    $("role-badge").classList.add("hidden");
    $("realtime-badge").classList.add("hidden");
    $("login-view").classList.remove("hidden");
  }

  let pharmacyWired = false;
  let courierWired = false;

  async function rejectSessionWithMessage(message) {
    if (state.channel && state.sb) {
      await state.sb.removeChannel(state.channel);
      state.channel = null;
    }
    if (state.sb) {
      await state.sb.auth.signOut();
    }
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
    state.pharmacySubView = "main";

    $("config-warning").classList.add("hidden");
    $("login-view").classList.add("hidden");
    $("app-view").classList.remove("hidden");
    $("btn-logout").classList.remove("hidden");

    const roleBadge = $("role-badge");
    roleBadge.textContent = userRole === "farmacia" ? "Farmacia" : courierName;
    roleBadge.classList.remove("hidden");

    $("pharmacy-panel").classList.toggle("hidden", userRole !== "farmacia");
    $("courier-panel").classList.toggle("hidden", userRole !== "mensajero");
    $("mobile-view-tabs").classList.remove("hidden");

    initMap();
    setMobileViewMode("split");

    if (userRole === "farmacia") {
      if (!pharmacyWired) {
        setupPharmacyControls();
        pharmacyWired = true;
      }
      setPharmacySubView("main");
      startPharmacyLiveTick();
      await loadAllData();
      subscribeRealtime();
    } else {
      stopPharmacyLiveTick();
      clearCourierMarkers();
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
      $("gps-consent-box").classList.add("hidden");
      setTrackingError("");
      updateShiftToggleUI();

      // Persistir identidad verificada del mensajero para permitir abrir la PWA offline
      if (window.OfflineDB) {
        await window.OfflineDB.setMeta("courier_session", {
          userId: session.user.id,
          courierName,
          courierTurno,
          updatedAt: Date.now()
        });
      }

      await checkOfflineMapStatus();
      await refreshOfflineQueueState();

      if (navigator.onLine) {
        // Sincronizar cola pendiente y luego traer entregas avisando si hay nuevas
        await flushOfflineQueue();
        await loadAllData({ notifyNewDeliveries: true });
        subscribeRealtime();
      } else {
        setRealtimeStatus(false);
        await loadCourierFromOfflineDB();
      }
    }

    window.setTimeout(() => {
      if (state.map) state.map.invalidateSize();
    }, 100);
  }

  function setupAuthEvents() {
    $("login-form").addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const email = $("login-email").value.trim();
      const password = $("login-password").value;
      const errEl = $("login-error");
      const btn = $("btn-login");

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

      $("login-password").value = "";
      await enterApp(data.session);
    });

    $("btn-logout").addEventListener("click", async () => {
      if (state.role === "mensajero" && state.offlineQueueCount > 0) {
        const proceed = window.confirm(
          `Tienes ${state.offlineQueueCount} entrega(s) pendiente(s) por sincronizar. Si cierras sesión ahora se perderán. ¿Deseas salir igualmente?`
        );
        if (!proceed) return;
      }

      // Detener seguimiento y marcar activo = false ANTES de cerrar sesión
      if (state.role === "mensajero") {
        await stopShiftTracking({ keepError: false, notify: false });
        if (window.OfflineDB) {
          await window.OfflineDB.clearAllOfflineData();
        }
      }
      if (state.queueRetryTimer) {
        clearTimeout(state.queueRetryTimer);
        state.queueRetryTimer = null;
      }
      stopPharmacyLiveTick();
      if (state.channel && state.sb) {
        await state.sb.removeChannel(state.channel);
        state.channel = null;
      }
      if (state.sb) {
        await state.sb.auth.signOut().catch(() => {});
      }
      clearActivePick();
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
      state.offlineQueueCount = 0;
      showLoginView();
    });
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
          if (reg.waiting) {
            showSwUpdateBanner(reg.waiting);
          }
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
    const courierInstallBox = $("courier-install-box");
    const courierInstallBtn = $("btn-courier-install");
    const courierInstallHelp = $("courier-install-help");

    const isRunningStandalone = () =>
      window.matchMedia("(display-mode: standalone)").matches ||
      window.navigator.standalone === true;

    const getManualInstallTip = () => {
      const ua = navigator.userAgent || "";
      const isIos = /iPhone|iPad|iPod/i.test(ua);
      const isAndroid = /Android/i.test(ua);
      if (isIos) {
        return 'En Safari toca el botón Compartir (cuadrado con flecha hacia arriba) y selecciona "Agregar a inicio".';
      }
      if (isAndroid) {
        return 'En Chrome toca el menú ⋮ arriba a la derecha y elige "Instalar aplicación" o "Agregar a la pantalla principal". Si abriste el enlace desde WhatsApp, primero toca ⋮ → "Abrir en Chrome".';
      }
      return 'Abre el menú de tu navegador y elige "Instalar aplicación" o "Agregar a la pantalla de inicio".';
    };

    const refreshInstallControls = () => {
      if (isRunningStandalone()) {
        installBtn.classList.add("hidden");
        courierInstallBox?.classList.add("hidden");
        return;
      }

      if (state.deferredInstallPrompt) {
        installBtn.classList.remove("hidden");
        if (courierInstallBtn) courierInstallBtn.textContent = "📲 Instalar app en este celular";
      } else {
        installBtn.classList.add("hidden");
        if (courierInstallBtn) courierInstallBtn.textContent = "📲 Cómo instalar la app en este celular";
      }

      courierInstallBox?.classList.remove("hidden");
    };

    const triggerInstall = async () => {
      if (state.deferredInstallPrompt) {
        state.deferredInstallPrompt.prompt();
        await state.deferredInstallPrompt.userChoice;
        state.deferredInstallPrompt = null;
        refreshInstallControls();
        return;
      }

      if (courierInstallHelp) {
        courierInstallHelp.textContent = getManualInstallTip();
        courierInstallHelp.classList.remove("hidden");
      }
    };

    refreshInstallControls();

    window.addEventListener("beforeinstallprompt", (ev) => {
      ev.preventDefault();
      state.deferredInstallPrompt = ev;
      courierInstallHelp?.classList.add("hidden");
      refreshInstallControls();
    });

    installBtn.addEventListener("click", triggerInstall);
    courierInstallBtn?.addEventListener("click", triggerInstall);

    window.addEventListener("appinstalled", () => {
      state.deferredInstallPrompt = null;
      installBtn.classList.add("hidden");
      courierInstallBox?.classList.add("hidden");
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
      window.ENV.SUPABASE_ANON_KEY.trim()
    );

    setupAuthEvents();

    window.addEventListener("online", async () => {
      if (!state.role) return;

      if (state.role === "mensajero") {
        updateCourierSyncBar();
        showToast("Conexión restablecida. Sincronizando...", "info", 2400);
        await flushOfflineQueue();
        await loadAllData({ notifyNewDeliveries: true });
        subscribeRealtime();
        // Retomar seguimiento en vivo con la última posición actual (sin historial)
        if (state.tracking.active && state.tracking.lastKnownPos) {
          const { lat, lng, accuracy } = state.tracking.lastKnownPos;
          sendLocationUpsert(lat, lng, accuracy);
        }
      } else {
        showToast("Conexión restablecida. Actualizando entregas...", "info", 2000);
        await loadAllData();
        subscribeRealtime();
      }
    });

    window.addEventListener("offline", () => {
      setRealtimeStatus(false);
      if (state.role === "mensajero") {
        updateCourierSyncBar();
        updateTrackingMetaUI();
        showToast("Sin conexión. Puedes seguir viendo tus entregas y marcarlas.", "info", 3500);
      }
    });

    let session = null;
    try {
      const { data } = await state.sb.auth.getSession();
      session = data?.session || null;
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
