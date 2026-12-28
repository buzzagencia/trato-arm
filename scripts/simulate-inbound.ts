// Simula un mensaje entrante de WhatsApp (firmado) contra tu servidor local.
// Uso:  npm run simulate -- <phone_number_id> <telefono-cliente> "texto del mensaje"
// Para probar un servidor desplegado: BASE_URL=https://tu-app.up.railway.app
import { createHmac, randomUUID } from "node:crypto";

const [phoneNumberId, from, text] = process.argv.slice(2);
const secret = process.env.META_APP_SECRET;
if (!phoneNumberId || !from || !text || !secret) {
  console.error('Uso: META_APP_SECRET=... npm run simulate -- <phone_number_id> <telefono> "mensaje"');
  process.exit(1);
}
const body = JSON.stringify({
  object: "whatsapp_business_account",
  entry: [{ id: "0", changes: [{ field: "messages", value: {
    messaging_product: "whatsapp",
    metadata: { display_phone_number: "0", phone_number_id: phoneNumberId },
    contacts: [{ profile: { name: "Cliente de prueba" }, wa_id: from }],
    messages: [{ from, id: "wamid." + randomUUID(), timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: text } }],
  } }] }],
});
const sig = "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
const res = await fetch(`${process.env.BASE_URL ?? "http://localhost:" + (process.env.PORT ?? 3000)}/webhooks/whatsapp`, {
  method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": sig }, body,
});
console.log(res.status, await res.text());
