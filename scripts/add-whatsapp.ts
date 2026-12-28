// Registra el numero de WhatsApp de una marca (cifra el token antes de guardarlo).
// Uso:  WA_TOKEN=... npm run add-whatsapp -- <slug-marca> <phone_number_id> <waba_id> <telefono-visible>
// El token se pasa por variable de entorno, nunca como argumento ni por chat.
import { config } from "../src/config.js";
import { db, closeDb } from "../src/db.js";
import { encrypt } from "../src/crypto.js";

const [slug, phoneNumberId, wabaId, display] = process.argv.slice(2);
const token = process.env.WA_TOKEN;
if (!slug || !phoneNumberId || !token) {
  console.error("Uso: WA_TOKEN=... npm run add-whatsapp -- <slug> <phone_number_id> [waba_id] [telefono]");
  process.exit(1);
}
const pool = db();
const b = await pool.query("select id from brands where slug = $1", [slug]);
if (!b.rows[0]) { console.error(`No existe la marca '${slug}'`); process.exit(1); }
await pool.query(
  `insert into whatsapp_accounts (brand_id, phone_number_id, waba_id, display_phone, access_token_enc)
   values ($1,$2,$3,$4,$5)
   on conflict (phone_number_id) do update set access_token_enc = excluded.access_token_enc,
     waba_id = excluded.waba_id, display_phone = excluded.display_phone, status = 'active'`,
  [b.rows[0].id, phoneNumberId, wabaId ?? null, display ?? null, encrypt(token, config.encryptionKey)],
);
console.log(`Listo: ${slug} conectado al numero ${phoneNumberId}`);
await closeDb();
