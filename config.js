// =============================================================
// CONFIGURACIÓN DE FRONTEPHARMA DELIVERY
// Edita aquí los turnos, los mensajeros y el centro del mapa.
// =============================================================

window.APP_CONFIG = Object.freeze({
  APP_NAME: "Frontepharma Delivery",

  // Coordenadas por defecto: Dajabón, República Dominicana
  MAP_CENTER: [19.5499, -71.7083],
  MAP_ZOOM: 14,
  MAP_MAX_ZOOM: 16,

  // Archivo PMTiles propio de Dajabón y alrededores (sin tiles externos)
  PMTILES_URL: "./maps/dajabon.pmtiles",
  MAP_CACHE_NAME: "frontepharma-map-v1",

  // Segundos sin tocar el mapa antes de volver a centrar en modos "Seguir" y "Rumbo"
  FOLLOW_RECENTER_SECONDS: 2,

  // 2 turnos, máximo 2 mensajeros por turno.
  // Cambia los nombres aquí y se actualizarán en toda la app.
  TURNOS: {
    "Mañana": ["Noel", "Maxwell"],
    "Tarde": ["Hector", "Kevin"]
  }
});
