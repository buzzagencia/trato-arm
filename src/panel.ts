// API del panel (el front de /app). Todo bajo /api/panel y detras de un login.
// Credenciales: PANEL_USER / PANEL_PASSWORD (por defecto buzz / buzz mientras se prueba).
// OJO: con esas credenciales por defecto cualquiera que conozca la URL entra. Cambialas antes de usar datos reales.
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import { config } from "./config.js";
import { decrypt } from "./crypto.js";
import { sendText } from "./whatsapp.js";
import { ingestMessage, type Enqueue } from "./inbound.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_HOURS = 12;

// ---------- sesion firmada (sin dependencias) ----------
const sign = (payload: string) => createHmac("sha256", config.encryptionKey).update(payload).digest("base64url");
function makeToken(user: string): string {
  const p = Buffer.from(JSON.stringify({ u: user, exp: Date.now() + TOKEN_HOURS * 3_600_000 })).toString("base64url");
  return `${p}.${sign(p)}`;
}
function tokenOk(token: string): boolean {
  const [p, s] = token.split(".");
  if (!p || !s) return false;
  const a = Buffer.from(s), b = Buffer.from(sign(p));
  if (a.length !== b.length || !timingSafeEqual(a, b)) return false;
  try { return JSON.parse(Buffer.from(p, "base64url").toString("utf8")).exp > Date.now(); } catch { return false; }
}
function same(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

const fails: number[] = [];   // intentos de login fallidos (limite global)
const simSent: number[] = []; // mensajes de cliente simulado por hora (cada uno llama a Claude)
const hourWindow = (list: number[], ms: number) => { const now = Date.now(); while (list.length && now - (list[0] ?? now) > ms) list.shift(); };

const handoffType = (reason: string) =>
  reason === "payment_verification" ? "verify" : reason.startsWith("approval") ? "action" : "handoff";
const handoffTitle = (reason: string, name: string) => ({
  paid: `Traspaso: pago confirmado de ${name}`,
  payment_verification: `Verificar pago de ${name}`,
  customer_request: `${name} pidió hablar con una persona`,
  agent_escalation: `El agente escaló la conversación de ${name}`,
} as Record<string, string>)[reason] ?? `Traspaso: ${name}`;

export function registerPanel(app: FastifyInstance, pool: pg.Pool, enqueue: Enqueue) {
  const body = (req: FastifyRequest): any => {
    try { return JSON.parse((req.body as Buffer).toString("utf8")); } catch { return null; }
  };
  const authed = (req: FastifyRequest) => {
    const h = String(req.headers.authorization ?? "");
    return h.startsWith("Bearer ") && tokenOk(h.slice(7));
  };
  const guard = (fn: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>) =>
    async (req: FastifyRequest, reply: FastifyReply) => {
      if (!authed(req)) return reply.code(401).send({ error: "sesion vencida" });
      try { return await fn(req, reply); } catch (e: any) {
        req.log.error(e);
        return reply.code(500).send({ error: "error del servidor" });
      }
    };

  app.post("/api/panel/login", async (req, reply) => {
    hourWindow(fails, 600_000);
    if (fails.length >= 10) return reply.code(429).send({ error: "demasiados intentos, espera unos minutos" });
    const b = body(req) ?? {};
    const user = process.env.PANEL_USER || "buzz", pass = process.env.PANEL_PASSWORD || "buzz";
    if (same(String(b.user ?? "").trim().toLowerCase(), user.toLowerCase()) && same(String(b.password ?? ""), pass)) {
      return { token: makeToken(user) };
    }
    fails.push(Date.now());
    return reply.code(401).send({ error: "Usuario o contraseña incorrectos." });
  });

  // ---------- estado completo para pintar el panel ----------
  app.get("/api/panel/estado", guard(async () => {
    const brands = (await pool.query("select id, slug, name, tone_prompt, timezone from brands order by name")).rows;
    const marcas = [];
    for (const b of brands) {
      const [st, cv, hf, kb, wa] = await Promise.all([
        pool.query(
          `select s.id, s.name, s.semantic, s.zone, s.position from stages s join pipelines p on p.id = s.pipeline_id
           where p.brand_id = $1 and p.is_default order by s.position`, [b.id]),
        pool.query(
          `select c.id, c.handler, c.last_inbound_at, ct.name, ct.phone, ct.tags, ct.agent_summary, ct.source,
                  d.id as deal_id, d.amount, st.name as stage
           from conversations c
           join contacts ct on ct.id = c.contact_id
           left join lateral (select * from deals x where x.contact_id = c.contact_id and x.status = 'open'
                              order by x.created_at desc limit 1) d on true
           left join stages st on st.id = d.stage_id
           where c.brand_id = $1 and c.status = 'open'
           order by c.last_message_at desc nulls last limit 60`, [b.id]),
        pool.query(
          `select id, conversation_id, reason, summary, status from handoffs where brand_id = $1
           order by created_at desc limit 40`, [b.id]),
        pool.query("select source, content from knowledge_chunks where brand_id = $1 order by source, created_at", [b.id]),
        pool.query("select phone_number_id, display_phone from whatsapp_accounts where brand_id = $1 and status = 'active' limit 1", [b.id]),
      ]);
      const ids = cv.rows.map((r) => r.id);
      const ms = ids.length ? (await pool.query(
        `select * from (
           select m.conversation_id, m.direction, m.sender_type, m.body, m.status, m.error, m.created_at,
                  to_char(m.created_at at time zone $2,
                    case when (m.created_at at time zone $2)::date = (now() at time zone $2)::date then 'HH24:MI' else 'DD/MM HH24:MI' end) as h,
                  row_number() over (partition by m.conversation_id order by m.created_at desc) as rn
           from messages m where m.conversation_id = any($1::uuid[])) x
         where rn <= 60 order by created_at`, [ids, b.timezone])).rows : [];
      const byConv = new Map<string, any[]>();
      for (const m of ms) {
        const f = m.direction === "in" ? "client" : m.sender_type === "human" ? "human" : m.sender_type === "system" ? "system" : "agent";
        const text = m.status === "failed" ? `${m.body ?? ""} (no se pudo enviar: ${m.error ?? "error"})` : (m.body ?? "");
        (byConv.get(m.conversation_id) ?? byConv.set(m.conversation_id, []).get(m.conversation_id)!).push({ f, t: text, h: m.h });
      }
      const nameOf = new Map<string, string>();
      const convs = cv.rows.map((r) => {
        const msgs = byConv.get(r.id) ?? [];
        let unread = 0;
        for (let i = msgs.length - 1; i >= 0 && msgs[i].f === "client"; i--) unread++;
        const name = r.name || r.phone;
        nameOf.set(r.id, name);
        return {
          id: r.id, name, phone: r.phone, handler: r.handler === "agent" ? "agent" : "human", paused: r.handler === "paused",
          stage: r.stage ?? "", value: Number(r.amount ?? 0), discount: 0, tags: r.tags ?? [], unread,
          summary: r.agent_summary || "Todavía sin resumen del agente.", origen: r.source || "Directo", ch: "wa",
          hrs: r.last_inbound_at ? Math.floor((Date.now() - new Date(r.last_inbound_at).getTime()) / 3_600_000) : 0,
          dealId: r.deal_id, msgs,
        };
      });
      const docs = new Map<string, string[]>();
      for (const r of kb.rows) (docs.get(r.source) ?? docs.set(r.source, []).get(r.source)!).push(r.content);
      marcas.push({
        slug: b.slug, name: b.name, tone: b.tone_prompt ?? "",
        whatsapp: wa.rows[0] ? { phoneNumberId: wa.rows[0].phone_number_id, display: wa.rows[0].display_phone } : null,
        stages: st.rows.map((s, i) => ({
          id: s.id, name: s.name, zone: s.zone === "team" ? "h" : "a",
          role: s.semantic === "open" ? (i === 0 ? "nuevo" : i === 1 ? "calif" : "") :
                s.semantic === "payment_pending" ? "pago" : s.semantic === "verification" ? "verif" : s.semantic === "paid" ? "pagado" : "",
        })),
        convs,
        appr: hf.rows.map((h) => ({
          id: h.id, type: handoffType(h.reason), cid: h.conversation_id, st: h.status === "pending" ? "p" : h.status === "accepted" ? "ok" : "no",
          title: handoffTitle(h.reason, nameOf.get(h.conversation_id) ?? "un cliente"), det: h.summary,
        })),
        kb: [...docs].map(([name, chunks]) => ({
          id: "src:" + name, name, topic: "Sin clasificar", vig: "Sin vencimiento", on: true,
          meta: chunks.length + (chunks.length === 1 ? " fragmento" : " fragmentos"),
          chunks: chunks.map((t) => ({ p: 1, t, k: "" })),
        })),
      });
    }
    return { marcas, dryRun: config.waDryRun };
  }));

  // ---------- el equipo escribe ----------
  app.post("/api/panel/mensaje", guard(async (req, reply) => {
    const b = body(req) ?? {};
    const texto = typeof b.texto === "string" ? b.texto.trim() : "";
    if (!UUID.test(String(b.conversacion)) || !texto || texto.length > 2000) return reply.code(400).send({ error: "mensaje invalido" });
    const q = await pool.query(
      `select c.id, c.brand_id, ct.phone, wa.phone_number_id, wa.access_token_enc
       from conversations c join contacts ct on ct.id = c.contact_id
       left join whatsapp_accounts wa on wa.id = c.whatsapp_account_id where c.id = $1`, [b.conversacion]);
    const conv = q.rows[0];
    if (!conv) return reply.code(404).send({ error: "conversacion no encontrada" });
    let waId = "", status = "sent", error: string | null = null;
    try {
      if (!conv.access_token_enc) throw new Error("la conversacion no tiene un numero de WhatsApp conectado");
      const token = decrypt(conv.access_token_enc, config.encryptionKey);
      waId = await sendText({ phoneNumberId: conv.phone_number_id, token, to: String(conv.phone).replace(/\D/g, ""), body: texto });
    } catch (e: any) { status = "failed"; error = String(e?.message ?? e); }
    await pool.query(
      `insert into messages (brand_id, conversation_id, direction, sender_type, msg_type, body, wa_message_id, status, error)
       values ($1,$2,'out','human','text',$3,$4,$5,$6)`, [conv.brand_id, conv.id, texto, waId || null, status, error]);
    await pool.query("update conversations set last_message_at = now(), handler = 'human', updated_at = now() where id = $1", [conv.id]);
    return { ok: status === "sent", error };
  }));

  // ---------- tomar / devolver el control ----------
  app.post("/api/panel/handler", guard(async (req, reply) => {
    const b = body(req) ?? {};
    if (!UUID.test(String(b.conversacion)) || !["human", "agent"].includes(b.handler)) return reply.code(400).send({ error: "datos invalidos" });
    const r = await pool.query(
      "update conversations set handler = $2, updated_at = now() where id = $1 returning brand_id", [b.conversacion, b.handler]);
    if (!r.rows[0]) return reply.code(404).send({ error: "conversacion no encontrada" });
    await pool.query(
      `insert into messages (brand_id, conversation_id, direction, sender_type, msg_type, body, status)
       values ($1,$2,'out','system','text',$3,'sent')`,
      [r.rows[0].brand_id, b.conversacion, b.handler === "human" ? "Una persona tomó el control. El agente deja de responder." : "Conversación devuelta al agente."]);
    return { ok: true };
  }));

  // ---------- mover un negocio de etapa ----------
  app.post("/api/panel/etapa", guard(async (req, reply) => {
    const b = body(req) ?? {};
    if (!UUID.test(String(b.conversacion)) || typeof b.etapa !== "string") return reply.code(400).send({ error: "datos invalidos" });
    const c = (await pool.query("select brand_id, contact_id from conversations where id = $1", [b.conversacion])).rows[0];
    if (!c) return reply.code(404).send({ error: "conversacion no encontrada" });
    const s = (await pool.query(
      `select s.id, s.pipeline_id, s.semantic from stages s join pipelines p on p.id = s.pipeline_id
       where p.brand_id = $1 and p.is_default and s.name = $2`, [c.brand_id, b.etapa])).rows[0];
    if (!s) return reply.code(404).send({ error: "esa etapa no existe" });
    const won = s.semantic === "won", lost = s.semantic === "lost";
    const d = await pool.query(
      `update deals set stage_id = $2, status = $3, closed_at = case when $3 = 'open' then null else now() end, updated_at = now()
       where id = (select id from deals where contact_id = $1 and status = 'open' order by created_at desc limit 1) returning id`,
      [c.contact_id, s.id, won ? "won" : lost ? "lost" : "open"]);
    if (!d.rows[0]) {
      await pool.query(
        `insert into deals (brand_id, contact_id, pipeline_id, stage_id, title) values ($1,$2,$3,$4,'Negocio nuevo')`,
        [c.brand_id, c.contact_id, s.pipeline_id, s.id]);
    }
    return { ok: true };
  }));

  // ---------- traspasos / aprobaciones ----------
  app.post("/api/panel/handoff", guard(async (req, reply) => {
    const b = body(req) ?? {};
    if (!UUID.test(String(b.id)) || typeof b.ok !== "boolean") return reply.code(400).send({ error: "datos invalidos" });
    await pool.query(
      b.ok ? "update handoffs set status = 'accepted', accepted_at = now() where id = $1"
           : "update handoffs set status = 'done', done_at = now() where id = $1", [b.id]);
    return { ok: true };
  }));

  // ---------- conocimiento de la marca ----------
  const brandId = async (slug: unknown) =>
    typeof slug === "string" ? (await pool.query("select id from brands where slug = $1", [slug])).rows[0]?.id as string | undefined : undefined;

  app.post("/api/panel/conocimiento", guard(async (req, reply) => {
    const b = body(req) ?? {};
    const id = await brandId(b.marca);
    const fuente = typeof b.fuente === "string" ? b.fuente.trim().slice(0, 120) : "";
    const texto = typeof b.texto === "string" ? b.texto : "";
    if (!id || !fuente || !texto.trim() || texto.length > 100_000) return reply.code(400).send({ error: "datos invalidos" });
    let chunks: string[] = texto.split(/\n\s*\n/).map((s: string) => s.trim()).filter(Boolean);
    if (chunks.length < 2) chunks = texto.split(/\n+/).map((s: string) => s.trim()).filter((s: string) => s.length > 12);
    if (!chunks.length) chunks = [texto.trim()];
    chunks = chunks.slice(0, 300);
    await pool.query("delete from knowledge_chunks where brand_id = $1 and source = $2", [id, fuente]);
    for (const c of chunks) await pool.query("insert into knowledge_chunks (brand_id, source, content) values ($1,$2,$3)", [id, fuente, c]);
    return { ok: true, fragmentos: chunks.length };
  }));

  app.post("/api/panel/conocimiento/borrar", guard(async (req, reply) => {
    const b = body(req) ?? {};
    const id = await brandId(b.marca);
    if (!id || typeof b.fuente !== "string") return reply.code(400).send({ error: "datos invalidos" });
    await pool.query("delete from knowledge_chunks where brand_id = $1 and source = $2", [id, b.fuente]);
    return { ok: true };
  }));

  // ---------- cliente simulado (escribe como si fuera WhatsApp) ----------
  app.post("/api/panel/cliente", guard(async (req, reply) => {
    const b = body(req) ?? {};
    const texto = typeof b.texto === "string" ? b.texto.trim() : "";
    const phone = String(b.phone ?? "").replace(/\D/g, "");
    if (!texto || texto.length > 500 || phone.length < 8 || phone.length > 15) return reply.code(400).send({ error: "mensaje o telefono invalido" });
    hourWindow(simSent, 3_600_000);
    if (simSent.length >= 60) return reply.code(429).send({ error: "limite de pruebas por hora alcanzado" });
    const acc = typeof b.marca === "string"
      ? (await pool.query(
          `select wa.phone_number_id from whatsapp_accounts wa join brands br on br.id = wa.brand_id
           where br.slug = $1 and wa.status = 'active' limit 1`, [b.marca])).rows[0] : undefined;
    if (!acc) return reply.code(409).send({ error: "esta marca no tiene un numero de WhatsApp registrado" });
    simSent.push(Date.now());
    const r = await ingestMessage(pool, {
      phoneNumberId: acc.phone_number_id, from: phone, name: b.nombre ? String(b.nombre).slice(0, 60) : "Cliente de prueba",
      id: "wamid.PANEL-" + randomUUID(), type: "text", text: texto, timestamp: Math.floor(Date.now() / 1000),
    }, enqueue);
    return { ok: r !== "unknown_number" };
  }));
}
