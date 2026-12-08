# Frontepharma Delivery

Aplicación web instalable (**PWA**) para gestionar las entregas a domicilio de **Farmacia Frontepharma** en **Dajabón, República Dominicana**.

- **Farmacia (PC, con conexión):** organizada en dos pestañas en la barra superior (recordadas en el hash de la URL):
  - **Logística (`#logistica`):** mapa casi a pantalla completa con panel lateral estrecho y 3 secciones plegables (**Nuevo pedido**, **Mensajeros** en vivo y **Entregas pendientes** numeradas). En este mapa solo aparecen los mensajeros activos y las entregas pendientes.
  - **Clientes (`#clientes`):** pantalla de gestión sin mapa grande con buscador, tabla de clientes con sus direcciones, botón **Hacer pedido** (lleva a Logística con el cliente ya seleccionado) y ventana modal con mapa embebido para crear/editar clientes y direcciones.
- **Mensajeros (Celular, con soporte offline completo):** cada mensajero inicia sesión con su cuenta individual (`app_metadata`), puede descargar el mapa PMTiles de Dajabón para usarlo sin internet, ver sus entregas y su punto GPS sin conexión, llamar, abrir Google Maps y marcar **Entregado** offline (con sincronización automática y detección de conflictos al recuperar la señal).
- **Mapa propio sin CDNs ni tiles externos:** usa **Leaflet + `protomaps-leaflet` + `pmtiles`** con un archivo PMTiles propio de Dajabón (`maps/dajabon.pmtiles`) y todas las librerías servidas localmente desde `vendor/`.
- **Tiempo real y privacidad:** todos los cambios se sincronizan al instante con **Supabase Realtime**. Nunca se guardan medicamentos ni historial de recorridos (solo la última posición del mensajero mientras su turno está activo).

---

## Estructura del proyecto

```text
delivery_fast/
├── index.html                  # Interfaz principal (sin CDNs externos)
├── styles.css                  # Estilos limpios y mobile-first
├── app.js                      # Lógica de la app (Logística, Clientes, Mensajero, GPS/Wake Lock y Realtime)
├── map-kit.js                  # Módulo reutilizable de mapa (Leaflet + protomaps-leaflet + PMTiles + selector de ubicación)
├── offline-db.js               # Almacenamiento IndexedDB (entregas, colas offline y efectivo cobrado en el turno del mensajero)
├── config.js                   # Constantes editables: turnos, mensajeros, centro y ruta PMTiles
├── env.example.js              # Plantilla para las credenciales de Supabase
├── env.js                      # Claves locales de Supabase (ignorado por Git)
├── manifest.json               # Manifiesto PWA
├── sw.js                       # Service Worker (caché versionada, Range requests para PMTiles y aviso de actualización)
├── setup.sql                   # Script SQL completo para instalación nueva
├── migration_direcciones.sql   # Migración segura: múltiples direcciones y destinos por entrega
├── migration_ubicaciones.sql   # Migración segura: seguimiento en vivo de mensajeros
├── migration_ubicacion_mensajero.sql # Migración segura: pedidos sin ubicación y RPC de captura del mensajero
├── migration_pago_entrega.sql  # Migración segura: información de pago opcional en RD$ y protección RLS
├── maps/
│   └── dajabon.pmtiles         # Mapa vectorial offline de Dajabón y alrededores (~3.2 MB)
├── vendor/                     # Librerías locales (Leaflet, leaflet-rotate, Supabase JS, PMTiles y Protomaps-Leaflet)
├── scripts/
│   └── generate-env.mjs        # Script para generar env.js con variables de entorno en Netlify/Vercel
└── icons/
    ├── icon.svg
    ├── icon-192.png
    ├── icon-512.png
    └── icon-maskable-512.png
```

---

## 1. Crear el proyecto en Supabase (o migrar uno existente)

### Si es una instalación nueva
1. Entra a [supabase.com](https://supabase.com) e inicia sesión (plan gratuito).
2. Haz clic en **New project**, elige un nombre (por ejemplo `frontepharma-delivery`), define una contraseña segura para la base de datos y selecciona la región más cercana (por ejemplo `East US`).
3. Espera a que termine de crearse el proyecto.
4. En el menú lateral ve a **SQL Editor** → **New query**.
5. Abre [`setup.sql`](setup.sql), copia todo su contenido, pégalo en el editor y haz clic en **Run**.

Esto creará automáticamente:
- Las tablas `public.clientes`, `public.direcciones` y `public.ubicaciones_mensajeros`.
- Políticas de **Row Level Security (RLS)** basadas en `app_metadata.rol`.
- La publicación de **Realtime** sobre las tres tablas.

### Si ya tenías la app funcionando (migraciones sin perder datos)
Ejecuta en **SQL Editor → New query → Run**, en este orden (si ya ejecutaste las anteriores, ejecuta solo las que te falten):
1. [`migration_direcciones.sql`](migration_direcciones.sql) — agrega múltiples direcciones y destinos por entrega sin borrar clientes.
2. [`migration_ubicaciones.sql`](migration_ubicaciones.sql) — agrega la tabla `ubicaciones_mensajeros`, sus políticas RLS y Realtime sin tocar las tablas existentes.
3. [`migration_ubicacion_mensajero.sql`](migration_ubicacion_mensajero.sql) — permite crear clientes/pedidos sin ubicación, agrega campos de origen/verificación en `direcciones` y crea el RPC seguro `guardar_ubicacion_entrega` para que el mensajero capture la ubicación en la calle sin editar otros datos.
4. [`migration_pago_entrega.sql`](migration_pago_entrega.sql) — agrega los campos opcionales `pago_metodo`, `pago_total`, `pago_efectivo_recibido` y `pago_transferencia_confirmada` en `clientes` (en `RD$`, sin números de tarjeta ni datos bancarios) y refuerza la política RLS para que el mensajero solo los lea y los limpie al marcar la entrega como entregada.

---

## 2. Crear las cuentas (Farmacia y Mensajeros individuales)

Los roles y datos de cada cuenta se guardan en **`app_metadata`**, porque solo un administrador desde Supabase puede modificarlos. Ninguna cuenta puede entrar sin rol asignado (`"farmacia"` o `"mensajero"`), y cada mensajero necesita su **`nombre`** exacto (coincidiendo con [`config.js`](config.js)) y su **`turno`**.

En Supabase ve a **Authentication** → **Users** → **Add user** → **Create new user** (marcando **Auto Confirm User** en todas las cuentas):

### Cuenta de Farmacia (PC)
1. Crea el usuario (por ejemplo `farmacia@frontepharma.com`).
2. En **SQL Editor** ejecuta:

```sql
update auth.users
set raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) || '{"rol":"farmacia"}'::jsonb
where email = 'farmacia@frontepharma.com';
```

### Cuentas individuales de Mensajeros (Celular)
Crea **una cuenta por cada mensajero** (por ejemplo `mensajero1@frontepharma.com`, `mensajero2@frontepharma.com`, `mensajero3@frontepharma.com`, `mensajero4@frontepharma.com`) y luego asigna `rol`, `nombre` y `turno` en **SQL Editor** (los nombres deben coincidir exactamente con [`config.js`](config.js)):

```sql
update auth.users
set raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) || '{"rol":"mensajero","nombre":"Mensajero 1","turno":"Mañana"}'::jsonb
where email = 'mensajero1@frontepharma.com';

update auth.users
set raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) || '{"rol":"mensajero","nombre":"Mensajero 2","turno":"Mañana"}'::jsonb
where email = 'mensajero2@frontepharma.com';

update auth.users
set raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) || '{"rol":"mensajero","nombre":"Mensajero 3","turno":"Tarde"}'::jsonb
where email = 'mensajero3@frontepharma.com';

update auth.users
set raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) || '{"rol":"mensajero","nombre":"Mensajero 4","turno":"Tarde"}'::jsonb
where email = 'mensajero4@frontepharma.com';
```

> **Importante:** después de asignar o cambiar el rol, nombre o turno de un usuario, ese usuario **debe cerrar sesión y volver a entrar** para que su token JWT se actualice y el cambio se aplique.

> **Privacidad del inicio de sesión:** por comodidad, la app guarda únicamente el último correo utilizado localmente en el dispositivo (`localStorage`, clave `ultimo_correo`). La contraseña nunca se guarda en la app (si el usuario lo desea, puede usar el gestor de contraseñas propio de su navegador). Para borrar el correo recordado, pulsa **Usar otra cuenta** debajo del formulario de acceso o limpia los datos del sitio en el navegador.

---

## Nota sobre el seguimiento en vivo y el modo offline del mensajero (PWA)

### Modo sin conexión (solo mensajeros)
- La parte de **Farmacia** siempre requiere conexión a internet.
- La parte de **Mensajero** funciona sin conexión a internet:
  1. **Mapa offline:** pulsa **Descargar mapa para usar sin internet** una vez con Wi-Fi o datos. El archivo `maps/dajabon.pmtiles` (~3.2 MB) queda guardado en la caché del celular y el Service Worker responde peticiones HTTP `Range` (`206 Partial Content`) localmente.
  2. **Entregas en IndexedDB:** cada vez que el mensajero abre la app con señal, se sincronizan sus entregas pendientes, se guarda una copia local en IndexedDB y se avisa si llegaron entregas nuevas.
  3. **Cola local de "Entregado" y ubicaciones en la calle:** marcar una entrega como completada o agregar la ubicación faltante de una entrega sin conexión guarda la acción en colas locales de IndexedDB (`location_queue` y `delivery_queue`, sin duplicados). Al volver la conexión se sincronizan automáticamente en orden (primero la ubicación por RPC `guardar_ubicacion_entrega` y luego las entregas) con detección de conflictos.
  4. **Seguimiento GPS en vivo:** solo funciona con la app abierta en pantalla (usa **Screen Wake Lock** para evitar que se apague). Sin señal, el envío a Supabase se pausa automáticamente sin acumular historial de recorridos, pero el punto azul de GPS sigue visible en el mapa offline; al volver la conexión se retoma enviando solo la ubicación actual.

### Pedidos sin ubicación y verificación
- **Farmacia:** puedes registrar clientes/direcciones solo con referencia (sin ubicación) o elegir **Sin ubicación todavía** al crear un pedido. Esas entregas aparecen en **Logística** marcadas como **Sin ubicación** (sin pin en el mapa) y se convierten automáticamente en marcadores numerados cuando el mensajero captura la ubicación. Las ubicaciones agregadas por un mensajero aparecen en **Clientes** como **Agregada por mensajero · por verificar**, con botones **Verificar** y **Corregir en mapa**.
- **Mensajero:** las entregas sin ubicación muestran **Sin ubicación** y el botón **📍 Agregar ubicación** (en lugar de **Navegar**), permitiendo usar GPS de alta precisión (con aviso si la precisión supera 50 m) o colocar un pin arrastrable en el mapa. Si la entrega ya tiene ubicación, el mensajero no puede modificarla.

### Información de pago opcional por pedido (RD$)
- **Farmacia:** en **Nuevo pedido** o al editar un pedido pendiente puedes indicar de forma opcional y por separado el método (**Efectivo**, **Tarjeta** o **Transferencia**), el **Total a cobrar (RD$)** y, si es efectivo, el billete para la devuelta (con botones rápidos **Sin Devuelta**, **500**, **1,000**, **2,000** y cálculo de devuelta en vivo). En transferencias pendientes puedes pulsar **Marcar transferencia confirmada** para actualizar al mensajero al instante. Nunca se almacenan números de tarjeta ni cuentas bancarias.
- **Mensajero:** ve solo los datos cargados (sin espacios vacíos) en la lista, en la ventana emergente del mapa y también **sin conexión** (guardados en IndexedDB). No puede editar los campos de pago; al marcar **Entregado** (un solo toque), los campos `pago_*` se limpian junto con `destino_*`.

### Efectivo por entregar (solo informativo en el celular del mensajero)
- **Cálculo 100 % local (IndexedDB):** cada vez que el mensajero marca como entregada una entrega en **efectivo** durante su turno activo (desde la lista o desde el mapa, con o sin internet), la app guarda un registro local en `cash_collected` (`entrega_id`, cliente, monto `pago_total` y hora) antes de limpiar los campos de pago. No se crea ninguna tabla ni columna en Supabase y la farmacia no tiene pestañas ni botones para esto.
- **Reglas de suma:** suma únicamente el `pago_total` de entregas en **efectivo** con monto (la devuelta se queda con el cliente y no se resta). Tarjeta, transferencia y pedidos sin método de pago no suman. Las entregas en efectivo sin monto no suman, pero se cuentan aparte en el detalle como *"N entregas en efectivo sin monto (no incluidas)"*. Pulsar **Deshacer** elimina el registro y la clave `entrega_id` evita duplicados incluso al sincronizar sin conexión.
- **Franja discreta y detalle:** con el turno activo, aparece siempre visible la franja **Efectivo por entregar: RD$ X** (oculta cuando el turno no está activo). Al tocarla se abre el detalle con la lista de entregas en efectivo del turno (cliente, hora, monto) y el total.
- **Reinicio:** el contador se conserva aunque se recargue la página o se reinicie el celular durante el turno, vuelve automáticamente a `RD$ 0` al iniciar un turno nuevo, y ofrece en el menú **⋮** la opción **Reiniciar efectivo cobrado** (sin ventana de confirmación, con aviso **Deshacer** durante 6 segundos).

### Navegación sin señal en Google Maps (paso obligatorio en cada celular)
El botón **🧭 Navegar** abre Google Maps con las coordenadas del destino. Para que la navegación giro a giro funcione incluso en zonas sin señal en Dajabón, cada mensajero debe descargar el área en Google Maps:
1. Abre **Google Maps** en el celular (con Wi-Fi).
2. Toca tu **foto de perfil** (arriba a la derecha) → **Mapas sin conexión**.
3. Pulsa **Selecciona tu propio mapa**.
4. Encuadra **Dajabón y alrededores** y toca **Descargar**.

---

## Mapa offline propio con PMTiles (Protomaps)

El proyecto ya incluye `maps/dajabon.pmtiles` generado desde los *daily builds* oficiales de Protomaps (OpenStreetMap). Cuando quieras actualizar el mapa con calles nuevas o cambiar el área, sigue estos pasos basados en la documentación actual de Protomaps:

1. **Descarga la herramienta oficial `pmtiles` (CLI):**
   - Ve a [github.com/protomaps/go-pmtiles/releases](https://github.com/protomaps/go-pmtiles/releases) y descarga el binario para tu sistema (en Windows, el `.zip` de `Windows_x86_64`, que trae `pmtiles.exe`).
   - En macOS también puedes instalarlo con `brew install pmtiles`.
2. **Busca la fecha del último build diario de Protomaps:**
   - Entra a [maps.protomaps.com/builds](https://maps.protomaps.com/builds) y anota la URL del build más reciente con formato `https://build.protomaps.com/YYYYMMDD.pmtiles` (por ejemplo `https://build.protomaps.com/20261201.pmtiles`).
3. **Extrae solo el área de Dajabón y alrededores con `pmtiles extract`:**
   - El formato de `--bbox` es `MIN_LON,MIN_LAT,MAX_LON,MAX_LAT` (Oeste, Sur, Este, Norte).
   - Ejecuta desde la carpeta del proyecto:

```bash
pmtiles extract https://build.protomaps.com/20261201.pmtiles maps/dajabon.pmtiles --bbox=-71.90,19.35,-71.45,19.70 --maxzoom=16
```

   *(Los daily builds de Protomaps incluyen tiles vectoriales nativos hasta zoom 15 y `protomaps-leaflet` los renderiza con nitidez hasta zoom 16 sin necesidad de fuentes ni sprites externos.)*

4. **Coloca el archivo en `maps/dajabon.pmtiles`:**
   - La app lee la ruta desde `PMTILES_URL` en [`config.js`](config.js) (`"./maps/dajabon.pmtiles"`).
5. **Cuida el límite de tamaño del hosting:**
   - **GitHub / GitHub Pages:** máximo **100 MB** por archivo (advertencia desde 50 MB).
   - **Cloudflare Pages:** máximo **25 MB** por archivo.
   - **Netlify / Vercel:** permiten archivos más grandes, pero conviene mantener el `.pmtiles` por debajo de **15–20 MB** para que los mensajeros lo descarguen rápido en el celular.
   - Con el bbox de Dajabón (`-71.90,19.35,-71.45,19.70`), el archivo pesa solo **~3.2 MB**. Si amplías mucho el área y crece demasiado, ajusta el `--bbox` o baja `--maxzoom=14` o `15`.

> **Atribución obligatoria:** la app ya muestra automáticamente la atribución **Protomaps** y **© OpenStreetMap contributors** en la esquina inferior del mapa.

---

## 3. Editar turnos y nombres de mensajeros

Abre [`config.js`](config.js) y cambia los nombres en la constante `TURNOS`:

```js
TURNOS: {
  "Mañana": ["Carlos", "Luis"],
  "Tarde": ["Pedro", "Miguel"]
}
```

Los cambios se reflejan automáticamente tanto en la vista de Farmacia como en el selector de los mensajeros.

---

### Orientación, modo Rumbo, rotación y vista satelital (Mensajero)
- **Flecha de dirección GPS y modos de seguimiento (solo mapa principal del mensajero):**
  - El punto azul del GPS se muestra como una **flecha SVG** orientada con el círculo de precisión. Usa `coords.heading` en movimiento (≥ 1 m/s) y recurre a la última dirección válida o a la brújula del dispositivo (`deviceorientationabsolute` / `deviceorientation`, solicitando `DeviceOrientationEvent.requestPermission()` al tocar el botón en iPhone) con suavizado angular que maneja el cruce de `359°` a `0°`.
  - Un botón táctil (≥ 48 px) en la esquina inferior izquierda cicla entre **Libre** (por defecto), **Seguir** (centra en tu posición con norte arriba) y **Rumbo** (centra y rota el mapa con tu dirección arriba y la flecha apuntando arriba; pulsar la brújula vuelve a norte arriba).
  - Arrastrar o girar el mapa con los dedos vuelve automáticamente a **Libre** y muestra el botón **Recentrar**.
  - **Batería y privacidad:** en **Seguir** y **Rumbo** se usa un `watchPosition` local aunque el turno no esté activo (nunca envía ubicación al servidor si el turno no está activo), se detiene al salir del modo o al ocultarse la app, y limita los ajustes de cámara a ~2 veces por segundo.
- **Rotación con dos dedos:** el mapa del mensajero y el modal **Agregar ubicación** permiten girar el mapa con dos dedos (`vendor/leaflet-rotate.js`, servido localmente sin CDN). Al rotar aparece un botón brújula pequeño en la esquina superior derecha para volver a **Norte arriba** con un toque. Al abrir la app el mapa siempre inicia con el norte arriba (no se guarda la rotación).
- **Vista satelital (Esri World Imagery):** botón discreto de capas en la esquina superior derecha para alternar entre **Mapa** (por defecto) y **Satélite**, recordando la última capa elegida en `localStorage`.
  - Requiere conexión a internet y una clave `ARCGIS_API_KEY` en las variables de entorno. Sin internet el botón queda desactivado con **"Satélite requiere internet"** y, si se pierde la señal estando en satélite, vuelve automáticamente al mapa normal sin errores.
  - El Service Worker (`sw.js`) **nunca intercepta ni almacena en caché** los tiles satelitales de Esri/ArcGIS.

---

## 4. Configurar las claves de Supabase y ArcGIS (Satélite)

### Supabase (obligatorio)
1. En Supabase ve a **Project Settings** → **API** (o **Data API / API Keys**).
2. Copia:
   - **Project URL** (`https://xxxx.supabase.co`)
   - **anon / public key** (clave pública para navegador; la seguridad real la aplican Supabase Auth y las políticas RLS de `setup.sql`).

### ArcGIS Developers — Vista satelital Esri World Imagery (opcional)
1. Crea una cuenta gratuita en [developers.arcgis.com](https://developers.arcgis.com) (**Sign up for a free ArcGIS Developer account**).
2. Entra al **Dashboard** → **API Keys** → **New API Key** (o **Credentials** → **New item** → **API key credentials**).
3. Asigna un nombre (por ejemplo `Frontepharma Delivery`), habilita únicamente el permiso **Basemaps** (mapas base / `World Imagery`) y restringe el **Referer** a tu dominio publicado (por ejemplo `https://tu-sitio.netlify.app/*` y `http://localhost:8080/*` para pruebas locales).
4. Copia la clave generada (`ARCGIS_API_KEY`) y **nunca la escribas directamente en el código fuente**.

> **Aviso sobre los términos de uso de Esri:** antes de activar la vista satelital en producción, revisa los [términos de uso de ArcGIS Platform / Esri](https://developers.arcgis.com/documentation/mapping-apis-and-services/deployment/terms-of-use/) para verificar los límites gratuitos mensuales de tiles, el uso permitido en aplicaciones comerciales y los requisitos de atribución. La app muestra automáticamente la atribución completa de Esri y sus proveedores de datos y no guarda en caché los tiles satelitales.

### Archivo local `env.js`
Para probar en tu PC, abre `env.js` (o copia `env.example.js` como `env.js`) y pega los valores:

```js
window.ENV = {
  SUPABASE_URL: "https://tu-proyecto.supabase.co",
  SUPABASE_ANON_KEY: "tu-anon-key",
  ARCGIS_API_KEY: "tu-arcgis-api-key"
};
```

> `env.js` está incluido en `.gitignore` para evitar subir tus credenciales al repositorio.

---

## 5. Probar localmente

Por seguridad de los navegadores (Service Worker y PWA), abre la app con un servidor HTTP local en lugar de doble clic al archivo:

```bash
# Con Python
python -m http.server 8080

# O con Node.js
npx serve .
```

Luego abre `http://localhost:8080` en tu navegador.

---

## 6. Publicar gratis (Netlify, Vercel o GitHub Pages)

### Opción A: Netlify (recomendada con variables de entorno)
1. Sube el repositorio a GitHub (sin `env.js`, ya está en `.gitignore`).
2. En [netlify.com](https://www.netlify.com), haz clic en **Add new site → Import an existing project** y selecciona tu repositorio.
3. Configura:
   - **Build command:** `node scripts/generate-env.mjs`
   - **Publish directory:** `.`
4. En **Site configuration → Environment variables**, agrega:
   - `SUPABASE_URL` = tu Project URL
   - `SUPABASE_ANON_KEY` = tu anon public key
   - `ARCGIS_API_KEY` = tu clave de API de ArcGIS Developers *(opcional, para habilitar la vista satelital)*
5. Haz clic en **Deploy site**.

### Opción B: Vercel (con variables de entorno)
1. En [vercel.com](https://vercel.com), importa tu repositorio de GitHub.
2. En **Build & Output Settings**:
   - **Framework Preset:** `Other`
   - **Build Command:** `node scripts/generate-env.mjs`
   - **Output Directory:** `.`
3. En **Environment Variables**, agrega `SUPABASE_URL`, `SUPABASE_ANON_KEY` y (opcional) `ARCGIS_API_KEY`.
4. Haz clic en **Deploy**.

### Opción C: GitHub Pages
1. Como GitHub Pages sirve archivos estáticos directos, puedes publicar mediante un workflow de GitHub Actions que ejecute `node scripts/generate-env.mjs` usando **Repository Secrets** (`SUPABASE_URL` y `SUPABASE_ANON_KEY`) antes de subir el sitio, o subir `env.js` en una rama de publicación (recuerda que la `anon key` es pública por diseño y la seguridad depende de RLS).

---

## 7. Instalar la PWA en el celular del mensajero

La app sigue siendo totalmente instalable (`manifest.json` y `sw.js` activos), pero no muestra avisos ni botones de instalación dentro de la pantalla del mensajero para mantener la interfaz limpia. Para instalarla en cada teléfono:

- **Android (Chrome):**
  1. Abre la URL publicada directamente en **Google Chrome** *(si te pasaron el enlace por WhatsApp, toca el menú `⋮` arriba a la derecha → **Abrir en Chrome**)*.
  2. Toca el menú **`⋮`** arriba a la derecha → **Instalar aplicación** (o **Agregar a la pantalla principal**).
  3. Confirma **Instalar** y se creará el ícono **Frontepharma** en el inicio del celular.
- **iPhone / iPad (Safari):**
  1. Abre la URL publicada en **Safari**.
  2. Toca el botón **Compartir** (cuadrado con flecha hacia arriba) en la barra inferior.
  3. Selecciona **Agregar a inicio** y confirma **Agregar**.

---

## Uso rápido del día a día

1. **Farmacia — Pestaña Logística (`#logistica`):** consulta en tiempo real qué mensajeros están en línea, sin señal o desconectados (al tocar uno el mapa se centra en él), revisa las entregas pendientes numeradas (**Reasignar** / **Quitar ruta**) y usa **+ Nuevo pedido** para buscar un cliente, elegir su destino (guardado u otra ubicación) y asignarlo a un turno y mensajero.
2. **Farmacia — Pestaña Clientes (`#clientes`):** busca, registra, edita o borra clientes y sus múltiples direcciones desde el modal con mapa embebido, o pulsa **Hacer pedido** para saltar directo a Logística con ese cliente seleccionado.
3. **Mensajero:** abre la app instalada con su cuenta individual → pulsa **▶ Iniciar turno** (empieza de inmediato y muestra el indicador compacto **Compartiendo ubicación**) → revisa sus entregas y toca **🧭 Navegar**, **📞 Llamar** y **✅ Entregado**. Para finalizar el turno o cerrar sesión, toca el menú **`⋮`** en la esquina superior derecha (**Terminar turno** o **Cerrar sesión**; al cerrar sesión el seguimiento siempre se detiene automáticamente). Si pasa 30 minutos sin entregas pendientes con el turno activo, aparece un aviso discreto opcional para terminar el turno.
