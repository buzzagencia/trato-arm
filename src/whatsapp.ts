import { createHmac, timingSafeEqual } from "node:crypto";
import { config } from "./config.js";

/** Valida X-Hub-Signature-256 sobre el cuerpo CRUDO. */
export function verifySignature(raw: Buffer, header: string | undefined, appSecret: string): boolean {
  if (!header || !header.startsWith("sha256=")) return false;
  const expected = createHmac("sha256", appSecret).update(raw).digest("hex");
  const got = header.slice(7);
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(got, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface InboundMessage {
  phoneNumberId: string;
  from: string;          // wa_id sin "+"
  name: string | null;
  id: string;            // wa message id
  type: string;
  text: string | null;
  timestamp: number;
}
export interface StatusUpdate { id: string; status: string; error?: string }

type Json = Record<string, any>;

export function parseWebhook(body: Json): { messages: InboundMessage[]; statuses: StatusUpdate[] } {
  const messages: InboundMessage[] = [];
  const statuses: StatusUpdate[] = [];
  for (const entry of body?.entry ?? []) {
    for (const change of entry?.changes ?? []) {
      if (change?.field !== "messages") continue;
      const v = change.value ?? {};
      const phoneNumberId: string | undefined = v.metadata?.phone_number_id;
      if (!phoneNumberId) continue;
      const names = new Map<string, string>();
      for (const c of v.contacts ?? []) if (c?.wa_id) names.set(c.wa_id, c.profile?.name ?? null);
      for (const m of v.messages ?? []) {
        if (!m?.id || !m?.from) continue;
        messages.push({
          phoneNumberId,
          from: String(m.from),
          name: names.get(m.from) ?? null,
          id: String(m.id),
          type: String(m.type ?? "other"),
          text: m.type === "text" ? (m.text?.body ?? null) : m.type === "button" ? (m.button?.text ?? null) : m.type === "interactive" ? (m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title ?? null) : null,
          timestamp: Number(m.timestamp ?? 0),
        });
      }
      for (const s of v.statuses ?? []) {
        if (!s?.id || !s?.status) continue;
        statuses.push({ id: String(s.id), status: String(s.status), error: s.errors?.[0]?.title });
      }
    }
  }
  return { messages, statuses };
}

/** Tipos de WhatsApp -> msg_type de la tabla messages. */
export function mapMsgType(t: string): string {
  if (t === "text" || t === "button") return "text";
  if (t === "interactive") return "interactive";
  if (["image", "audio", "video", "document", "location"].includes(t)) return t;
  return "other";
}

export async function sendText(opts: { phoneNumberId: string; token: string; to: string; body: string }): Promise<string> {
  // Numeros "simulador" (cuentas nuevas sin WhatsApp real): nunca salen a Meta.
  if (opts.phoneNumberId.startsWith("sim-")) return `sim_${Date.now()}`;
  if (config.waDryRun) {
    console.log(`[WA_DRY_RUN] -> ${opts.to}: ${opts.body}`);
    return `dryrun_${Date.now()}`;
  }
  const url = `https://graph.facebook.com/${config.waApiVersion}/${opts.phoneNumberId}/messages`;
  const res = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${opts.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", to: opts.to, type: "text", text: { body: opts.body, preview_url: false } }),
  });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`WhatsApp ${res.status}: ${data?.error?.message ?? "error"}`);
  return String(data?.messages?.[0]?.id ?? "");
}
