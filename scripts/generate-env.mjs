// Script opcional sin dependencias para generar env.js durante el deploy
// en Netlify o Vercel usando variables de entorno:
//   SUPABASE_URL, SUPABASE_ANON_KEY y (opcional) ARCGIS_API_KEY
// Comando de build sugerido: node scripts/generate-env.mjs

import { writeFileSync } from "node:fs";
import { resolve } from "node:path";

const url = (process.env.SUPABASE_URL || "").trim();
const anonKey = (process.env.SUPABASE_ANON_KEY || "").trim();
const arcgisApiKey = (process.env.ARCGIS_API_KEY || "").trim();

if (!url || !anonKey) {
  console.error(
    "Error: define las variables de entorno SUPABASE_URL y SUPABASE_ANON_KEY antes de ejecutar este script."
  );
  process.exit(1);
}

if (!arcgisApiKey) {
  console.warn(
    "Aviso: ARCGIS_API_KEY no está definida. La vista satelital permanecerá desactivada hasta configurarla."
  );
}

const content = `// Generado automáticamente en el build\nwindow.ENV = {\n  SUPABASE_URL: ${JSON.stringify(url)},\n  SUPABASE_ANON_KEY: ${JSON.stringify(anonKey)},\n  ARCGIS_API_KEY: ${JSON.stringify(arcgisApiKey)}\n};\n`;

const outputPath = resolve(process.cwd(), "env.js");
writeFileSync(outputPath, content, "utf8");
console.log("env.js generado correctamente.");
