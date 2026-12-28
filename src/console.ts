// Consola de pruebas: permite chatear con el agente desde el navegador, en el mismo servidor.
// Entra por la misma ruta que un mensaje de WhatsApp (ingestMessage), asi se prueba el flujo real.
// Protegida con TEST_CONSOLE_KEY: si la variable no existe, la API de pruebas queda apagada.
import { readFileSync } from "node:fs";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import type pg from "pg";
import { config } from "./config.js";
import { ingestMessage, type Enqueue } from "./inbound.js";

const here = dirname(fileURLToPath(import.meta.url));
// Compilado: dist/src/console.js -> ../../public. En desarrollo: src/console.ts -> ../public.
const page = (name: string) => {
  for (const dir of [resolve(here, "..", "..", "public"), resolve(here, "..", "public")]) {
    try { return readFileSync(resolve(dir, name), "utf8"); } catch { /* probar el siguiente */ }
  }
  return null;
};

const sent: number[] = []; // limite global: 40 mensajes de prueba por hora (cada uno llama a Claude)
const MAX_PER_HOUR = 40;

function keyOk(req: FastifyRequest): boolean {
  const expected = config.consoleKey;
  if (!expected) return false;
  const got = String(req.headers["x-test-key"] ?? "");
  const a = Buffer.from(got), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function deny(reply: FastifyReply) {
  if (!config.consoleKey) return reply.code(404).send({ error: "consola de pruebas apagada" });
  return reply.code(401).send({ error: "clave incorrecta" });
}

export function registerConsole(app: FastifyInstance, pool: pg.Pool, enqueue: Enqueue) {
  const serve = (route: string, file: string, type = "text/html; charset=utf-8") =>
    app.get(route, async (_req, reply) => {
      const html = page(file);
      if (!html) return reply.code(404).send("no encontrado");
      return reply.type(type).header("x-robots-tag", "noindex").header("cache-control", "no-store").send(html);
    });
  serve("/", "index.html");
  serve("/probar", "probar.html");
  serve("/demo", "demo.html");
  serve("/app", "app.html");
  serve("/registro", "registro.html");
  serve("/live.js", "live.js", "application/javascript; charset=utf-8");

  app.post("/api/probar/enviar", async (req, reply) => {
    if (!keyOk(req)) return deny(reply);
    let body: any;
    try { body = JSON.parse((req.body as Buffer).toString("utf8")); } catch { return reply.code(400).send({ error: "json invalido" }); }
    const text = typeof body?.text === "string" ? body.text.trim() : "";
    const phone = String(body?.phone ?? "").replace(/\D/g, "");
    if (!text || text.length > 500) return reply.code(400).send({ error: "escribe un mensaje de hasta 500 caracteres" });
    if (phone.length < 8 || phone.length > 15) return reply.code(400).send({ error: "telefono invalido" });

    const now = Date.now();
    while (sent.length && now - (sent[0] ?? now) > 3_600_000) sent.shift();
    if (sent.length >= MAX_PER_HOUR) return reply.code(429).send({ error: "limite de pruebas por hora alcanzado" });
    sent.push(now);

    const r = await ingestMessage(pool, {
      phoneNumberId: config.testPhoneNumberId, from: phone, name: "Prueba (consola)",
      id: "wamid.CONSOLA-" + randomUUID(), type: "text", text, timestamp: Math.floor(now / 1000),
    }, enqueue);
    if (r === "unknown_number") return reply.code(409).send({ error: "no hay un numero de prueba registrado (TEST_PHONE_NUMBER_ID)" });
    return { ok: true };
  });

  app.get("/api/probar/mensajes", async (req, reply) => {
    if (!keyOk(req)) return deny(reply);
    const phone = "+" + String((req.query as any)?.phone ?? "").replace(/\D/g, "");
    const q = await pool.query(
      `select m.direction, m.sender_type, m.body, m.status, m.error, m.created_at, c.handler
       from messages m
       join conversations c on c.id = m.conversation_id
       join contacts ct on ct.id = c.contact_id
       join whatsapp_accounts wa on wa.brand_id = m.brand_id and wa.phone_number_id = $1
       where ct.phone = $2
       order by m.created_at limit 100`,
      [config.testPhoneNumberId, phone],
    );
    return { mensajes: q.rows, handler: q.rows.length ? q.rows[q.rows.length - 1].handler : null };
  });
}
