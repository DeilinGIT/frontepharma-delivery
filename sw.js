const APP_CACHE_VERSION = "v31";
const APP_CACHE_NAME = `frontepharma-app-${APP_CACHE_VERSION}`;
const MAP_CACHE_NAME = "frontepharma-map-v1";

const APP_SHELL = [
  "./",
  "./index.html",
  "./styles.css",
  "./config.js",
  "./offline-db.js",
  "./map-kit.js",
  "./app.js",
  "./manifest.json",
  "./vendor/leaflet.css",
  "./vendor/leaflet.js",
  "./vendor/leaflet-rotate.js",
  "./vendor/images/marker-icon.png",
  "./vendor/images/marker-icon-2x.png",
  "./vendor/images/marker-shadow.png",
  "./vendor/supabase.min.js",
  "./vendor/pmtiles.js",
  "./vendor/protomaps-leaflet.js",
  "./icons/icon.svg",
  "./icons/icon-192.png",
  "./icons/icon-512.png"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(APP_CACHE_NAME).then(async (cache) => {
      await cache.addAll(APP_SHELL);
      // Cachear env.js si existe (no fallar el install si aún no fue creado)
      try {
        const envResp = await fetch("./env.js", { cache: "no-store" });
        if (envResp.ok) {
          await cache.put("./env.js", envResp.clone());
        }
      } catch {
        // Ignorar si no está disponible aún
      }
    })
  );
  // No llamamos skipWaiting() automáticamente para mostrar el aviso
  // "Hay una versión nueva, actualizar" al usuario.
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k !== APP_CACHE_NAME && k !== MAP_CACHE_NAME)
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

/**
 * Construye una respuesta HTTP 206 Partial Content válida a partir de un
 * Response completo guardado en caché (necesario para archivos PMTiles).
 */
async function buildRangeResponse(fullResponse, rangeHeader) {
  const blob = await fullResponse.blob();
  const totalSize = blob.size;
  const etag = fullResponse.headers.get("etag") || `"pmtiles-cache-${totalSize}"`;

  const match = /^bytes=(\d*)-(\d*)$/i.exec(String(rangeHeader || "").trim());
  if (!match) {
    return new Response(null, {
      status: 416,
      statusText: "Range Not Satisfiable",
      headers: { "Content-Range": `bytes */${totalSize}` }
    });
  }

  let start;
  let end;
  if (match[1] === "" && match[2] !== "") {
    // Suffix byte range: bytes=-N
    const suffixLen = Number.parseInt(match[2], 10);
    start = Math.max(0, totalSize - suffixLen);
    end = totalSize - 1;
  } else {
    start = Number.parseInt(match[1], 10);
    end = match[2] !== "" ? Number.parseInt(match[2], 10) : totalSize - 1;
  }

  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 0 ||
    start >= totalSize ||
    end < start
  ) {
    return new Response(null, {
      status: 416,
      statusText: "Range Not Satisfiable",
      headers: { "Content-Range": `bytes */${totalSize}` }
    });
  }

  end = Math.min(end, totalSize - 1);
  const sliced = blob.slice(start, end + 1);

  return new Response(sliced, {
    status: 206,
    statusText: "Partial Content",
    headers: {
      "Content-Type": "application/octet-stream",
      "Accept-Ranges": "bytes",
      "Content-Range": `bytes ${start}-${end}/${totalSize}`,
      "Content-Length": String(end - start + 1),
      "ETag": etag,
      "Cache-Control": "no-cache"
    }
  });
}

async function handlePmtilesRequest(request, url) {
  const mapCache = await caches.open(MAP_CACHE_NAME);
  const cacheKey = new Request(url.origin + url.pathname, { method: "GET" });
  const cachedFull = await mapCache.match(cacheKey);

  if (cachedFull) {
    if (request.method === "HEAD") {
      const blob = await cachedFull.blob();
      const etag = cachedFull.headers.get("etag") || `"pmtiles-cache-${blob.size}"`;
      return new Response(null, {
        status: 200,
        headers: {
          "Content-Type": "application/octet-stream",
          "Accept-Ranges": "bytes",
          "Content-Length": String(blob.size),
          "ETag": etag
        }
      });
    }

    const rangeHeader = request.headers.get("range");
    if (rangeHeader) {
      return buildRangeResponse(cachedFull, rangeHeader);
    }

    return cachedFull;
  }

  // Si aún no está descargado en caché, solicitar normalmente a la red
  return fetch(request);
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET" && request.method !== "HEAD") return;

  const url = new URL(request.url);

  // Nunca interceptar ni guardar en caché tiles satelitales (Esri/ArcGIS) ni orígenes externos
  if (
    url.hostname.endsWith("arcgis.com") ||
    url.hostname.endsWith("arcgisonline.com") ||
    url.origin !== self.location.origin
  ) {
    return;
  }

  // Soporte completo de Range requests para archivos .pmtiles en caché
  if (url.pathname.endsWith(".pmtiles")) {
    event.respondWith(handlePmtilesRequest(request, url));
    return;
  }

  if (request.method !== "GET") return;

  // Network-first para HTML, config.js y env.js (con fallback offline)
  const isDynamicShell =
    request.mode === "navigate" ||
    url.pathname.endsWith(".html") ||
    url.pathname.endsWith("/env.js") ||
    url.pathname.endsWith("/config.js");

  if (isDynamicShell) {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(APP_CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return response;
        })
        .catch(() =>
          caches
            .open(APP_CACHE_NAME)
            .then((cache) => cache.match(request).then((hit) => hit || cache.match("./index.html")))
        )
    );
    return;
  }

  // Cache-first para los activos estáticos propios y librerías en vendor/
  event.respondWith(
    caches.open(APP_CACHE_NAME).then((cache) =>
      cache.match(request).then((cached) => {
        if (cached) return cached;
        return fetch(request).then((response) => {
          if (response.ok) {
            cache.put(request, response.clone());
          }
          return response;
        });
      })
    )
  );
});
