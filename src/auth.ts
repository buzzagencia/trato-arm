// Cuentas del panel: registro, login y sesion. Sin dependencias externas.
// Claves con scrypt (formato "s1$salt$hash"). Sesion = token firmado con HMAC.
import { createHmac, randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type pg from "pg";
import { config } from "./config.js";
import { encrypt } from "./crypto.js";

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;
const TOKEN_HOURS = 12;
export const TRIAL_DAYS = 14;

export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const h = await scrypt(pw, salt, 64);
  return `s1$${salt.toString("base64url")}$${h.toString("base64url")}`;
}
export async function checkPassword(pw: string, stored: string): Promise<boolean> {
  const [v, s, h] = stored.split("$");
  if (v !== "s1" || !s || !h) return false;
  const want = Buffer.from(h, "base64url");
  const got = await scrypt(pw, Buffer.from(s, "base64url"), want.length);
  return got.length === want.length && timingSafeEqual(got, want);
}

// ---------- sesion firmada ----------
export type Session = { uid: string; admin: boolean };
const sign = (payload: string) => createHmac("sha256", config.encryptionKey).update(payload).digest("base64url");
export function makeToken(s: Session): string {
  const p = Buffer.from(JSON.stringify({ u: s.uid, a: s.admin ? 1 : 0, exp: Date.now() + TOKEN_HOURS * 3_600_000 })).toString("base64url");
  return `${p}.${sign(p)}`;
}
export function readToken(token: string): Session | null {
  const [p, s] = token.split(".");
  if (!p || !s) return null;
  const a = Buffer.from(s), b = Buffer.from(sign(p));
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const j = JSON.parse(Buffer.from(p, "base64url").toString("utf8"));
    if (!(j.exp > Date.now()) || typeof j.u !== "string") return null;
    return { uid: j.u, admin: j.a === 1 };
  } catch { return null; }
}

// ---------- validaciones ----------
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,}$/;
export const validEmail = (e: string) => e.length <= 254 && EMAIL.test(e);
export function slugify(name: string): string {
  const s = name.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return s || "marca";
}

// ---------- registro ----------
export type SignupResult = { ok: true; uid: string; brandId: string; slug: string } | { ok: false; error: string; code: number };
export async function signup(pool: pg.Pool, input: { email: string; password: string; name: string; brand: string }): Promise<SignupResult> {
  const email = input.email.trim().toLowerCase(), brand = input.brand.trim().slice(0, 80), name = input.name.trim().slice(0, 80);
  if (!validEmail(email)) return { ok: false, error: "Ese correo no parece válido.", code: 400 };
  if (input.password.length < 8 || input.password.length > 200) return { ok: false, error: "La contraseña debe tener al menos 8 caracteres.", code: 400 };
  if (brand.length < 2) return { ok: false, error: "Escribe el nombre de tu marca.", code: 400 };
  const hash = await hashPassword(input.password);
  const client = await pool.connect();
  try {
    await client.query("begin");
    const dup = await client.query("select 1 from app_users where lower(email) = $1", [email]);
    if (dup.rows.length) { await client.query("rollback"); return { ok: false, error: "Ya existe una cuenta con ese correo. Ingresa con tu contraseña.", code: 409 }; }
    const u = (await client.query("insert into app_users (email, pass_hash, name) values ($1,$2,$3) returning id", [email, hash, name || null])).rows[0];
    const base = slugify(brand);
    let slug = base;
    for (let i = 2; (await client.query("select 1 from brands where slug = $1", [slug])).rows.length; i++) slug = `${base}-${i}`;
    const b = (await client.query(
      "insert into brands (name, slug, tone_prompt) values ($1,$2,$3) returning id",
      [brand, slug, "Cercano, claro y amable. Trata de tú. Mensajes cortos."])).rows[0];
    await client.query("insert into app_members (user_id, brand_id, role) values ($1,$2,'owner')", [u.id, b.id]);
    await client.query(
      "insert into memberships (brand_id, plan, status, trial_ends_at) values ($1,'trial','trial', now() + ($2 || ' days')::interval)",
      [b.id, String(TRIAL_DAYS)]);
    await client.query("select seed_brand_pipeline($1)", [b.id]);
    // Simulador de WhatsApp para probar el agente antes de conectar el numero real
    await client.query(
      "insert into whatsapp_accounts (brand_id, phone_number_id, display_phone, access_token_enc) values ($1,$2,'Simulador (sin WhatsApp real)',$3)",
      [b.id, "sim-" + b.id, encrypt("simulador", config.encryptionKey)]);
    await client.query("commit");
    return { ok: true, uid: u.id, brandId: b.id, slug };
  } catch (e) {
    try { await client.query("rollback"); } catch {}
    throw e;
  } finally { client.release(); }
}

export async function login(pool: pg.Pool, emailIn: string, password: string): Promise<{ uid: string; name: string | null } | null> {
  const email = emailIn.trim().toLowerCase();
  const r = (await pool.query("select id, pass_hash, name from app_users where lower(email) = $1", [email])).rows[0];
  // Siempre hacemos el calculo para no revelar si el correo existe por el tiempo de respuesta
  const ok = await checkPassword(password, r?.pass_hash ?? "s1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
  return r && ok ? { uid: r.id, name: r.name } : null;
}

// ---------- acceso por marca ----------
export async function brandIdsFor(pool: pg.Pool, s: Session): Promise<string[]> {
  const r = s.admin
    ? await pool.query("select id from brands")
    : await pool.query("select brand_id as id from app_members where user_id = $1", [s.uid]);
  return r.rows.map((x) => x.id);
}

// Estado de membresia: 'ok' puede operar, 'expired' solo lectura
export async function membershipState(pool: pg.Pool, brandId: string): Promise<"ok" | "expired"> {
  const m = (await pool.query("select status, trial_ends_at, current_period_end from memberships where brand_id = $1", [brandId])).rows[0];
  if (!m) return "expired";
  const now = Date.now();
  if (m.status === "trial") return m.trial_ends_at && new Date(m.trial_ends_at).getTime() > now ? "ok" : "expired";
  if (m.status === "active") return !m.current_period_end || new Date(m.current_period_end).getTime() > now ? "ok" : "expired";
  if (m.status === "past_due") return m.current_period_end && new Date(m.current_period_end).getTime() > now - 3 * 86_400_000 ? "ok" : "expired";
  return "expired";
}
