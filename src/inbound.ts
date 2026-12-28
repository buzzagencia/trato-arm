import type pg from "pg";
import { InboundMessage, StatusUpdate, mapMsgType } from "./whatsapp.js";

export type Enqueue = (job: { conversationId: string; messageId: string; brandId: string }, singletonKey: string) => Promise<void>;

/**
 * Guarda un mensaje entrante (idempotente) y devuelve si fue nuevo.
 * La unicidad (brand_id, wa_message_id) evita procesar dos veces un reintento de Meta.
 */
export async function ingestMessage(pool: pg.Pool, m: InboundMessage, enqueue: Enqueue): Promise<"new" | "duplicate" | "unknown_number"> {
  const acc = await pool.query(
    "select id, brand_id from whatsapp_accounts where phone_number_id = $1 and status = 'active'",
    [m.phoneNumberId],
  );
  const account = acc.rows[0];
  if (!account) return "unknown_number";
  const brandId: string = account.brand_id;
  const phone = "+" + m.from.replace(/\D/g, "");

  const client = await pool.connect();
  try {
    await client.query("begin");

    const c = await client.query(
      `insert into contacts (brand_id, phone, name, source)
       values ($1, $2, $3, 'whatsapp')
       on conflict (brand_id, phone) do update set name = coalesce(contacts.name, excluded.name)
       returning id`,
      [brandId, phone, m.name],
    );
    const contactId: string = c.rows[0].id;

    await client.query(
      `insert into conversations (brand_id, contact_id, whatsapp_account_id, channel)
       values ($1, $2, $3, 'whatsapp')
       on conflict (brand_id, contact_id, channel) where status = 'open' do nothing`,
      [brandId, contactId, account.id],
    );
    const conv = await client.query(
      "select id from conversations where brand_id = $1 and contact_id = $2 and channel = 'whatsapp' and status = 'open'",
      [brandId, contactId],
    );
    const conversationId: string = conv.rows[0].id;

    const ins = await client.query(
      `insert into messages (brand_id, conversation_id, direction, sender_type, msg_type, body, wa_message_id, status)
       values ($1, $2, 'in', 'contact', $3, $4, $5, 'received')
       on conflict (brand_id, wa_message_id) where wa_message_id is not null do nothing
       returning id`,
      [brandId, conversationId, mapMsgType(m.type), m.text, m.id],
    );
    if (ins.rows.length === 0) {
      // Reintento de Meta: el mensaje ya esta guardado. Se vuelve a encolar por si la
      // primera vez fallo el encolado; el agente ignora el trabajo si ya respondio.
      await client.query("rollback");
      const prev = await pool.query(
        "select id, conversation_id from messages where brand_id = $1 and wa_message_id = $2",
        [brandId, m.id],
      );
      if (prev.rows[0]) await enqueue({ conversationId: prev.rows[0].conversation_id, messageId: prev.rows[0].id, brandId }, m.id);
      return "duplicate";
    }
    const messageId: string = ins.rows[0].id;

    await client.query(
      "update conversations set last_inbound_at = now(), last_message_at = now() where id = $1",
      [conversationId],
    );

    // Primer contacto: crear un negocio en la primera etapa del pipeline por defecto
    const open = await client.query("select 1 from deals where contact_id = $1 and status = 'open' limit 1", [contactId]);
    if (open.rows.length === 0) {
      await client.query(
        `insert into deals (brand_id, contact_id, pipeline_id, stage_id, title)
         select $1, $2, p.id, s.id, $3
         from pipelines p join stages s on s.pipeline_id = p.id
         where p.brand_id = $1 and p.is_default
         order by s.position asc limit 1`,
        [brandId, contactId, `Consulta de ${m.name ?? phone}`],
      );
    }

    await client.query("commit");
    await enqueue({ conversationId, messageId, brandId }, m.id);
    return "new";
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

export async function applyStatus(pool: pg.Pool, s: StatusUpdate): Promise<void> {
  const map: Record<string, string> = { sent: "sent", delivered: "delivered", read: "read", failed: "failed" };
  const st = map[s.status];
  if (!st) return;
  await pool.query(
    "update messages set status = $1, error = coalesce($2, error) where wa_message_id = $3 and direction = 'out'",
    [st, s.error ?? null, s.id],
  );
}
