// Carga informacion de una marca (tarifas, politicas, FAQ) desde un archivo de texto o markdown.
// Cada bloque separado por una linea en blanco se guarda como un fragmento.
// Uso:  npm run add-knowledge -- <slug-marca> <fuente> <archivo> [--reemplazar]
import { readFileSync } from "node:fs";
import { db, closeDb } from "../src/db.js";

const args = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const replace = process.argv.includes("--reemplazar");
const [slug, source, file] = args;
if (!slug || !source || !file) {
  console.error("Uso: npm run add-knowledge -- <slug> <fuente> <archivo> [--reemplazar]");
  process.exit(1);
}
const pool = db();
const b = await pool.query("select id from brands where slug = $1", [slug]);
if (!b.rows[0]) { console.error(`No existe la marca '${slug}'`); process.exit(1); }
const chunks = readFileSync(file, "utf8").split(/\n\s*\n/).map((s) => s.trim()).filter(Boolean);
if (replace) await pool.query("delete from knowledge_chunks where brand_id = $1 and source = $2", [b.rows[0].id, source]);
for (const c of chunks) {
  await pool.query("insert into knowledge_chunks (brand_id, source, content) values ($1,$2,$3)", [b.rows[0].id, source, c]);
}
console.log(`${chunks.length} fragmentos guardados en '${source}' de ${slug}`);
await closeDb();
