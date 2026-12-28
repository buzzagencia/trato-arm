import Fastify from "fastify";
import PgBoss from "pg-boss";
import { config } from "./config.js";
import { db } from "./db.js";
import { verifySignature, parseWebhook } from "./whatsapp.js";
import { ingestMessage, applyStatus } from "./inbound.js";
import { runAgent } from "./agent.js";
import { registerConsole } from "./console.js";
import { registerPanel } from "./panel.js";

const QUEUE = "agent-reply";

async function main() {
  const pool = db();
  const boss = new PgBoss({ connectionString: config.databaseUrl, ssl: { rejectUnauthorized: false } });
  boss.on("error", (e) => console.error("[pg-boss]", e));
  await boss.start();
  await boss.createQueue(QUEUE);

  await boss.work(QUEUE, { batchSize: 1, pollingIntervalSeconds: 1 }, async (jobs) => {
    for (const job of jobs) {
      await runAgent(pool, job.data as { conversationId: string; messageId: string; brandId: string });
    }
  });

  const app = Fastify({ logger: true, bodyLimit: 1_000_000 });

  // Guardamos el cuerpo crudo: la firma de Meta se valida sobre los bytes exactos.
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (_req, body, done) => done(null, body));

  const enqueue = async (job: { conversationId: string; messageId: string; brandId: string }, key: string) => {
    await boss.send(QUEUE, job, { singletonKey: key, retryLimit: 3, retryDelay: 10, retryBackoff: true });
  };

  app.get("/health", async () => ({ ok: true }));

  // Paginas de prueba (landing, consola de chat y prototipo visual) en el mismo servidor.
  registerConsole(app, pool, enqueue);
  registerPanel(app, pool, enqueue);

  // Verificacion inicial del webhook (Meta llama con GET)
  app.get("/webhooks/whatsapp", async (req, reply) => {
    const q = req.query as Record<string, string>;
    if (q["hub.mode"] === "subscribe" && q["hub.verify_token"] === config.verifyToken) {
      return reply.type("text/plain").send(q["hub.challenge"] ?? "");
    }
    return reply.code(403).send("forbidden");
  });

  app.post("/webhooks/whatsapp", async (req, reply) => {
    const raw = req.body as Buffer;
    if (!verifySignature(raw, req.headers["x-hub-signature-256"] as string | undefined, config.metaAppSecret)) {
      return reply.code(401).send("invalid signature");
    }
    let payload: any;
    try { payload = JSON.parse(raw.toString("utf8")); } catch { return reply.code(400).send("bad json"); }

    const { messages, statuses } = parseWebhook(payload);
    try {
      for (const m of messages) {
        const r = await ingestMessage(pool, m, enqueue);
        if (r === "unknown_number") req.log.warn({ phoneNumberId: m.phoneNumberId }, "numero no registrado");
      }
      for (const s of statuses) await applyStatus(pool, s);
    } catch (e) {
      req.log.error(e);
      return reply.code(500).send("error"); // Meta reintenta; el guardado es idempotente
    }
    return reply.code(200).send("ok");
  });

  const stop = async () => { await app.close(); await boss.stop(); await pool.end(); process.exit(0); };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);

  await app.listen({ port: config.port, host: "0.0.0.0" });
}

main().catch((e) => { console.error(e); process.exit(1); });
