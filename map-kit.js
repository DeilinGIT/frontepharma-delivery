// =============================================================
// FRONTEPHARMA DELIVERY - Módulo reutilizable de mapa (MapKit)
// Compartido por:
//   - Pestaña Logística (Farmacia)
//   - Modal de direcciones (Pestaña Clientes)
//   - Vista del Mensajero
// Usa Leaflet + protomaps-leaflet + PMTiles y popups 100% textContent.
// =============================================================

(() => {
  "use strict";

  const COORD_EPSILON = 0.00005; // ~5 metros
  const DEFAULT_PMTILES_MAX_NATIVE_ZOOM = 15;
  const ESRI_WORLD_IMAGERY_ATTRIBUTION =
    'Tiles &copy; <a href="https://www.esri.com" target="_blank" rel="noopener noreferrer">Esri</a> &mdash; Source: Esri, Maxar, Earthstar Geographics, i-cubed, USDA, USGS, AEX, GeoEye, Getmapping, Aerogrid, IGN, IGP, UPR-EGP, and the GIS User Community';
  const pmtilesMaxZoomCache = new Map();

  function getPmtilesAbsoluteUrl(config) {
    return new URL(config?.PMTILES_URL || "./maps/dajabon.pmtiles", window.location.href).href;
  }

  function getArcgisApiKey() {
    const raw = String(window.ENV?.ARCGIS_API_KEY || "").trim();
    if (!raw || raw.includes("PEGA_AQUI")) return "";
    return raw;
  }

  function hasArcgisApiKey() {
    return Boolean(getArcgisApiKey());
  }

  function createSatelliteLayer(options = {}) {
    const apiKey = getArcgisApiKey();
    if (!apiKey) return null;
    const url = `https://ibasemaps-api.arcgis.com/arcgis/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}?token=${encodeURIComponent(apiKey)}`;
    const layerOpts = {
      // En Dajabón y alrededores las imágenes satelitales reales de Esri llegan hasta z=18
      // (z=19 devuelve tile "Map data not yet available"); overzoom hasta z=20 evita que desaparezca.
      maxNativeZoom: 18,
      maxZoom: options.maxZoom ?? 20,
      crossOrigin: true,
      attribution: ESRI_WORLD_IMAGERY_ATTRIBUTION
    };
    if (options.minZoom !== undefined) layerOpts.minZoom = options.minZoom;
    return L.tileLayer(url, layerOpts);
  }

  async function readPmtilesNativeMaxZoom(config) {
    const pmtilesUrl = getPmtilesAbsoluteUrl(config);
    if (pmtilesMaxZoomCache.has(pmtilesUrl)) {
      return pmtilesMaxZoomCache.get(pmtilesUrl);
    }
    if (!window.pmtiles?.PMTiles) return DEFAULT_PMTILES_MAX_NATIVE_ZOOM;
    try {
      const archive = new window.pmtiles.PMTiles(pmtilesUrl);
      const header = await archive.getHeader();
      const nativeMaxZoom = Number.isFinite(Number(header?.maxZoom))
        ? Number(header.maxZoom)
        : DEFAULT_PMTILES_MAX_NATIVE_ZOOM;
      pmtilesMaxZoomCache.set(pmtilesUrl, nativeMaxZoom);
      return nativeMaxZoom;
    } catch {
      return DEFAULT_PMTILES_MAX_NATIVE_ZOOM;
    }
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

  function buildGoogleMapsUrl(lat, lng) {
    const numLat = Number(lat);
    const numLng = Number(lng);
    return `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(numLat)},${encodeURIComponent(numLng)}`;
  }

  function buildAppleMapsUrl(lat, lng) {
    const numLat = Number(lat);
    const numLng = Number(lng);
    return `https://maps.apple.com/?daddr=${encodeURIComponent(numLat)},${encodeURIComponent(numLng)}&dirflg=d`;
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

  function createPinIcon(variant, safeSymbol) {
    // safeSymbol solo admite dígitos o símbolos fijos controlados por la app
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
    const box = document.createElement("div");
    box.className = "popup-box";

    const strong = document.createElement("strong");
    strong.textContent = title || "";
    box.append(strong);

    if (subtitle) {
      const sub = document.createElement("span");
      sub.textContent = subtitle;
      box.append(sub);
    }

    extraLines.forEach((line) => {
      if (!line) return;
      const span = document.createElement("span");
      span.textContent = line;
      box.append(span);
    });

    const link = document.createElement("a");
    link.className = "popup-link";
    link.href = buildGoogleMapsUrl(lat, lng);
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = "Abrir en Google Maps";
    box.append(link);

    return box;
  }

  function createBasemapLayer(config, options = {}) {
    const pmtilesUrl = getPmtilesAbsoluteUrl(config);
    const maxZoom = options.maxZoom ?? config?.MAP_MAX_ZOOM ?? 16;
    const minZoom = options.minZoom;
    const maxDataZoom =
      options.maxDataZoom ??
      pmtilesMaxZoomCache.get(pmtilesUrl) ??
      DEFAULT_PMTILES_MAX_NATIVE_ZOOM;

    if (window.protomapsL?.leafletLayer && window.pmtiles?.PMTiles) {
      const archive = new window.pmtiles.PMTiles(pmtilesUrl);
      const layerOpts = {
        url: archive,
        flavor: "light",
        lang: "es",
        // maxDataZoom actúa como el zoom nativo vectorial de PMTiles: por encima de este
        // nivel, protomaps-leaflet hace overzoom vectorial nítido (sin pixelar como un raster)
        maxDataZoom,
        maxZoom,
        attribution:
          '<a href="https://protomaps.com" target="_blank" rel="noopener noreferrer">Protomaps</a> · <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">© OpenStreetMap contributors</a>'
      };
      if (minZoom !== undefined) layerOpts.minZoom = minZoom;
      const layer = window.protomapsL.leafletLayer(layerOpts);
      layer._pmtilesMaxNativeZoom = maxDataZoom;
      return layer;
    }
    return null;
  }

  /**
   * Crea una instancia reutilizable de Leaflet con capa PMTiles de Protomaps.
   */
  function createMapInstance(containerOrId, config, options = {}) {
    const maxZoom = options.maxZoom ?? config?.MAP_MAX_ZOOM ?? 16;
    const minZoom = options.minZoom;
    const center = options.center || config?.MAP_CENTER || [19.5499, -71.7083];
    const zoom = Math.min(options.zoom ?? config?.MAP_ZOOM ?? 14, maxZoom);
    const pmtilesUrl = getPmtilesAbsoluteUrl(config);

    const mapOptions = {
      zoomControl: options.zoomControl !== undefined ? Boolean(options.zoomControl) : true,
      maxZoom,
      touchZoom: options.touchZoom !== undefined ? options.touchZoom : true,
      doubleClickZoom: options.doubleClickZoom !== undefined ? options.doubleClickZoom : true
    };
    if (minZoom !== undefined) mapOptions.minZoom = minZoom;
    if (options.zoomSnap !== undefined) mapOptions.zoomSnap = options.zoomSnap;
    if (options.zoomDelta !== undefined) mapOptions.zoomDelta = options.zoomDelta;
    if (options.bounceAtZoomLimits !== undefined) {
      mapOptions.bounceAtZoomLimits = options.bounceAtZoomLimits;
    }
    if (options.rotate && typeof L.Map.prototype.setBearing === "function") {
      mapOptions.rotate = true;
      mapOptions.bearing = 0;
      mapOptions.touchRotate = options.touchRotate !== undefined ? Boolean(options.touchRotate) : true;
      mapOptions.rotateControl = false;
      mapOptions.touchPitch = false;
      mapOptions.pitchDrag = false;
      mapOptions.pitchControl = false;
    }

    const map = L.map(containerOrId, mapOptions).setView(center, zoom);
    const containerEl = map.getContainer();
    let basemapLayer = null;
    let satelliteLayer = null;
    let layerMode = "map"; // "map" | "satellite"
    let destroyed = false;
    let activeMaxDataZoom =
      options.maxDataZoom ??
      pmtilesMaxZoomCache.get(pmtilesUrl) ??
      DEFAULT_PMTILES_MAX_NATIVE_ZOOM;

    const remountBasemap = () => {
      if (destroyed) return null;
      if (basemapLayer) {
        map.removeLayer(basemapLayer);
        basemapLayer = null;
      }
      if (layerMode !== "map") return null;
      basemapLayer = createBasemapLayer(config, {
        maxZoom,
        minZoom,
        maxDataZoom: activeMaxDataZoom
      });
      if (basemapLayer) {
        basemapLayer.addTo(map);
      }
      return basemapLayer;
    };

    const setLayerMode = (mode) => {
      if (destroyed) return "map";
      const target = mode === "satellite" ? "satellite" : "map";

      if (target === "satellite") {
        if (!navigator.onLine || !hasArcgisApiKey()) {
          return setLayerMode("map");
        }
        if (layerMode === "satellite" && satelliteLayer && map.hasLayer(satelliteLayer)) {
          return "satellite";
        }
        if (basemapLayer) {
          map.removeLayer(basemapLayer);
          basemapLayer = null;
        }
        if (!satelliteLayer) {
          satelliteLayer = createSatelliteLayer({ maxZoom, minZoom });
        }
        if (!satelliteLayer) {
          return setLayerMode("map");
        }
        layerMode = "satellite";
        satelliteLayer.addTo(map);
        containerEl?.classList.add("is-satellite");
        containerEl?.parentElement?.classList.add("has-satellite");
        return "satellite";
      }

      // Modo "map" (PMTiles normal, funciona online y offline)
      if (satelliteLayer) {
        map.removeLayer(satelliteLayer);
        satelliteLayer = null;
      }
      layerMode = "map";
      containerEl?.classList.remove("is-satellite");
      containerEl?.parentElement?.classList.remove("has-satellite");
      if (!basemapLayer || !map.hasLayer(basemapLayer)) {
        remountBasemap();
      }
      return "map";
    };

    remountBasemap();

    // Leer el maxZoom real del header del archivo PMTiles y aplicarlo si difiere del valor inicial
    if (options.maxDataZoom === undefined) {
      readPmtilesNativeMaxZoom(config).then((headerMaxZoom) => {
        if (!destroyed && headerMaxZoom !== activeMaxDataZoom) {
          activeMaxDataZoom = headerMaxZoom;
          if (layerMode === "map") {
            remountBasemap();
          }
        }
      });
    }

    const destroy = () => {
      destroyed = true;
      try {
        map.stop();
      } catch {
        // Ignorar
      }
      if (basemapLayer) {
        map.removeLayer(basemapLayer);
        basemapLayer = null;
      }
      if (satelliteLayer) {
        map.removeLayer(satelliteLayer);
        satelliteLayer = null;
      }
      containerEl?.classList.remove("is-satellite");
      containerEl?.parentElement?.classList.remove("has-satellite");
      map.remove();
    };

    return {
      map,
      getBasemapLayer: () => basemapLayer,
      getNativeMaxZoom: () => activeMaxDataZoom,
      getLayerMode: () => layerMode,
      setLayerMode,
      getBearing: () => (typeof map.getBearing === "function" ? map.getBearing() : 0),
      setBearing: (deg, opts) => {
        if (typeof map.setBearing === "function") {
          map.setBearing(deg, opts);
        }
      },
      resetNorth: (opts) => {
        if (opts && opts.animate && typeof map.resetNorth === "function") {
          map.resetNorth(opts);
        } else if (typeof map.setBearing === "function") {
          map.setBearing(0);
        }
      },
      remountBasemap,
      destroy
    };
  }

  /**
   * Controlador reutilizable para seleccionar una ubicación en cualquier mapa:
   * clic en el mapa, pin arrastrable, pegar coordenadas/link de Google Maps y GPS.
   */
  function createLocationPicker({
    getMap,
    inputEl,
    statusEl,
    parseBtn,
    gpsBtn,
    pinVariant = "pick",
    pinSymbol = "+",
    defaultStatus = "Toca un punto en el mapa para marcar la ubicación.",
    activeStatus = "Ubicación marcada. Puedes arrastrar el pin para afinarla.",
    onMessage = () => {},
    onPick = () => {}
  }) {
    let marker = null;
    let coords = null;
    let enabled = true;

    const setCoords = (ll, opts = { pan: true }) => {
      const [lat, lng] = ll;
      if (!isValidCoords(lat, lng)) return;

      coords = [lat, lng];
      if (inputEl) inputEl.value = `${lat.toFixed(6)}, ${lng.toFixed(6)}`;
      if (statusEl) {
        statusEl.textContent = activeStatus;
        statusEl.classList.add("ok");
      }

      const map = getMap();
      if (marker) {
        marker.remove();
        marker = null;
      }

      if (map) {
        marker = L.marker([lat, lng], {
          draggable: true,
          icon: createPinIcon(pinVariant, pinSymbol)
        }).addTo(map);

        marker.on("dragend", () => {
          const pos = marker.getLatLng();
          coords = [pos.lat, pos.lng];
          if (inputEl) inputEl.value = `${pos.lat.toFixed(6)}, ${pos.lng.toFixed(6)}`;
          onPick(coords);
        });

        if (opts.pan) {
          map.setView([lat, lng], Math.min(16, Math.max(map.getZoom(), 15)));
        }
      }

      onPick(coords);
    };

    const clear = () => {
      coords = null;
      if (marker) {
        marker.remove();
        marker = null;
      }
      if (statusEl) {
        statusEl.textContent = defaultStatus;
        statusEl.classList.remove("ok");
      }
    };

    const parseInput = (notifyIfInvalid = true) => {
      if (!inputEl) return null;
      const result = parseLocationInput(inputEl.value);
      if (result.coords) {
        setCoords(result.coords, { pan: true });
        onMessage("Ubicación detectada en el mapa.", "success", 2000);
        return result.coords;
      }
      if (result.reason === "short_url") {
        onMessage(
          "Los enlaces cortos de Google Maps no traen coordenadas. Abre el enlace y copia las coordenadas o el enlace largo.",
          "error",
          5000
        );
      } else if (notifyIfInvalid && result.reason === "invalid") {
        onMessage("No se encontraron coordenadas válidas (ej. 19.5499, -71.7083).", "error", 3500);
      }
      return null;
    };

    const onParseClick = () => parseInput(true);
    const onInputChange = () => parseInput(false);
    const onInputPaste = () => window.setTimeout(() => parseInput(true), 40);

    const onGpsClick = () => {
      if (!navigator.geolocation) {
        onMessage("Tu navegador no soporta geolocalización.", "error");
        return;
      }
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          setCoords([pos.coords.latitude, pos.coords.longitude], { pan: true });
          onMessage("Ubicación actual aplicada.", "success", 2000);
        },
        () => {
          onMessage("No se pudo obtener tu ubicación actual.", "error");
        },
        { enableHighAccuracy: true, timeout: 10000 }
      );
    };

    parseBtn?.addEventListener("click", onParseClick);
    inputEl?.addEventListener("change", onInputChange);
    inputEl?.addEventListener("paste", onInputPaste);
    gpsBtn?.addEventListener("click", onGpsClick);

    const handleMapClick = (latlng) => {
      if (!enabled) return;
      setCoords([latlng.lat, latlng.lng], { pan: false });
    };

    const detach = () => {
      clear();
      parseBtn?.removeEventListener("click", onParseClick);
      inputEl?.removeEventListener("change", onInputChange);
      inputEl?.removeEventListener("paste", onInputPaste);
      gpsBtn?.removeEventListener("click", onGpsClick);
    };

    return {
      setCoords,
      getCoords: () => coords,
      clear,
      parseInput,
      handleMapClick,
      setEnabled: (flag) => {
        enabled = Boolean(flag);
      },
      detach
    };
  }

  window.MapKit = Object.freeze({
    COORD_EPSILON,
    ESRI_WORLD_IMAGERY_ATTRIBUTION,
    getPmtilesAbsoluteUrl,
    readPmtilesNativeMaxZoom,
    hasArcgisApiKey,
    createSatelliteLayer,
    isValidCoords,
    coordsMatch,
    buildGoogleMapsUrl,
    buildAppleMapsUrl,
    parseLocationInput,
    createPinIcon,
    buildSafePopup,
    createBasemapLayer,
    createMapInstance,
    createLocationPicker
  });
})();
