# Frontepharma Delivery

Aplicación web instalable (**PWA**) para gestionar las entregas a domicilio de **Farmacia Frontepharma** en **Dajabón, República Dominicana**.

- **Farmacia (PC, con conexión):** registra clientes con dirección principal y múltiples direcciones guardadas (`Casa`, `Trabajo`, `Casa de mamá`, etc.), busca clientes, envía pedidos eligiendo el destino y ve en el panel **Mensajeros** y en el mapa PMTiles la ubicación en tiempo real de cada mensajero activo.
- **Mensajeros (Celular, con soporte offline completo):** cada mensajero inicia sesión con su cuenta individual (`app_metadata`), puede descargar el mapa PMTiles de Dajabón para usarlo sin internet, ver sus entregas y su punto GPS sin conexión, llamar, abrir Google Maps y marcar **Entregado** offline (con sincronización automática y detección de conflictos al recuperar la señal).
- **Mapa propio sin CDNs ni tiles externos:** usa **Leaflet + `protomaps-leaflet` + `pmtiles`** con un archivo PMTiles propio de Dajabón (`maps/dajabon.pmtiles`) y todas las librerías servidas localmente desde `vendor/`.
- **Tiempo real y privacidad:** todos los cambios se sincronizan al instante con **Supabase Realtime**. Nunca se guardan medicamentos ni historial de recorridos (solo la última posición del mensajero mientras su turno está activo).

---

## Estructura del proyecto

```text
delivery_fast/
├── index.html                  # Interfaz principal (sin CDNs externos)
├── styles.css                  # Estilos limpios y mobile-first
├── app.js                      # Lógica de la app, mapa PMTiles, GPS/Wake Lock, cola offline y Realtime
├── offline-db.js               # Almacenamiento IndexedDB (copia de entregas y cola offline del mensajero)
├── config.js                   # Constantes editables: turnos, mensajeros, centro y ruta PMTiles
├── env.example.js              # Plantilla para las credenciales de Supabase
├── env.js                      # Claves locales de Supabase (ignorado por Git)
├── manifest.json               # Manifiesto PWA
├── sw.js                       # Service Worker (caché versionada, Range requests para PMTiles y aviso de actualización)
├── setup.sql                   # Script SQL completo para instalación nueva
├── migration_direcciones.sql   # Migración segura: múltiples direcciones y destinos por entrega
├── migration_ubicaciones.sql   # Migración segura: seguimiento en vivo de mensajeros
├── maps/
│   └── dajabon.pmtiles         # Mapa vectorial offline de Dajabón y alrededores (~3.2 MB)
├── vendor/                     # Librerías locales (Leaflet, Supabase JS, PMTiles y Protomaps-Leaflet)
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
Ejecuta en **SQL Editor → New query → Run**, en este orden (si ya ejecutaste `migration_direcciones.sql` antes, solo ejecuta el paso 2):
1. [`migration_direcciones.sql`](migration_direcciones.sql) — agrega múltiples direcciones y destinos por entrega sin borrar clientes.
2. [`migration_ubicaciones.sql`](migration_ubicaciones.sql) — agrega la tabla `ubicaciones_mensajeros`, sus políticas RLS y Realtime sin tocar las tablas existentes.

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

---

## Nota sobre el seguimiento en vivo y el modo offline del mensajero (PWA)

### Modo sin conexión (solo mensajeros)
- La parte de **Farmacia** siempre requiere conexión a internet.
- La parte de **Mensajero** funciona sin conexión a internet:
  1. **Mapa offline:** pulsa **Descargar mapa para usar sin internet** una vez con Wi-Fi o datos. El archivo `maps/dajabon.pmtiles` (~3.2 MB) queda guardado en la caché del celular y el Service Worker responde peticiones HTTP `Range` (`206 Partial Content`) localmente.
  2. **Entregas en IndexedDB:** cada vez que el mensajero abre la app con señal, se sincronizan sus entregas pendientes, se guarda una copia local en IndexedDB y se avisa si llegaron entregas nuevas.
  3. **Cola local de "Entregado":** marcar una entrega como completada sin conexión guarda la acción en una cola local (sin duplicados). Al volver la conexión se envía automáticamente a Supabase con reintentos. Si la farmacia reasignó o cambió el destino mientras tanto, **no se sobrescribe** y se muestra un aviso al mensajero.
  4. **Seguimiento GPS en vivo:** solo funciona con la app abierta en pantalla (usa **Screen Wake Lock** para evitar que se apague). Sin señal, el envío a Supabase se pausa automáticamente sin acumular historial de recorridos, pero el punto azul de GPS sigue visible en el mapa offline; al volver la conexión se retoma enviando solo la ubicación actual.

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

## 4. Configurar las claves de Supabase

1. En Supabase ve a **Project Settings** → **API** (o **Data API / API Keys**).
2. Copia:
   - **Project URL** (`https://xxxx.supabase.co`)
   - **anon / public key** (clave pública para navegador; la seguridad real la aplican Supabase Auth y las políticas RLS de `setup.sql`).
3. Para probar en tu PC, abre `env.js` (o copia `env.example.js` como `env.js`) y pega ambos valores:

```js
window.ENV = {
  SUPABASE_URL: "https://tu-proyecto.supabase.co",
  SUPABASE_ANON_KEY: "tu-anon-key"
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
5. Haz clic en **Deploy site**.

### Opción B: Vercel (con variables de entorno)
1. En [vercel.com](https://vercel.com), importa tu repositorio de GitHub.
2. En **Build & Output Settings**:
   - **Framework Preset:** `Other`
   - **Build Command:** `node scripts/generate-env.mjs`
   - **Output Directory:** `.`
3. En **Environment Variables**, agrega `SUPABASE_URL` y `SUPABASE_ANON_KEY`.
4. Haz clic en **Deploy**.

### Opción C: GitHub Pages
1. Como GitHub Pages sirve archivos estáticos directos, puedes publicar mediante un workflow de GitHub Actions que ejecute `node scripts/generate-env.mjs` usando **Repository Secrets** (`SUPABASE_URL` y `SUPABASE_ANON_KEY`) antes de subir el sitio, o subir `env.js` en una rama de publicación (recuerda que la `anon key` es pública por diseño y la seguridad depende de RLS).

---

## 7. Instalar la PWA en el celular del mensajero

- **Android (Chrome):** abre la URL publicada → pulsa el botón **Instalar app** en la barra superior (o menú `⋮` → **Agregar a la pantalla principal**).
- **iPhone (Safari):** abre la URL publicada → pulsa el botón **Compartir** → **Agregar a inicio**.

---

## Uso rápido del día a día

1. **Farmacia:** inicia sesión en la PC → en el panel **Mensajeros** ves quién está en línea, sin señal o desconectado y al tocar un mensajero el mapa se centra en él y muestra sus entregas pendientes → registra clientes/direcciones y pulsa **Enviar a delivery** eligiendo el destino, turno y mensajero.
2. **Mensajero:** abre la app instalada en el celular con su cuenta individual → pulsa **▶ Iniciar turno** para comenzar a compartir su ubicación (y **⏹ Terminar turno** al finalizar) → revisa la etiqueta/referencia del destino (con alerta si es una **dirección diferente a la habitual**) → toca **🧭 Navegar**, **📞 Llamar** y **✅ Entregado**.
