import test from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { verifySignature, parseWebhook, mapMsgType } from "../src/whatsapp.js";
import { encrypt, decrypt } from "../src/crypto.js";
import { toTurns, buildSystemPrompt } from "../src/agent.js";

const sign = (b: Buffer, s: string) => "sha256=" + createHmac("sha256", s).update(b).digest("hex");

test("firma valida e invalida", () => {
  const raw = Buffer.from('{"a":1}');
  assert.equal(verifySignature(raw, sign(raw, "sec"), "sec"), true);
  assert.equal(verifySignature(raw, sign(raw, "otra"), "sec"), false);
  assert.equal(verifySignature(raw, undefined, "sec"), false);
  assert.equal(verifySignature(raw, "sha256=abc", "sec"), false);
  assert.equal(verifySignature(Buffer.from('{"a":2}'), sign(raw, "sec"), "sec"), false);
});

test("parsea mensajes y estados", () => {
  const body = { entry: [{ changes: [{ field: "messages", value: {
    metadata: { phone_number_id: "111" },
    contacts: [{ wa_id: "51972306985", profile: { name: "Ana" } }],
    messages: [
      { id: "w1", from: "51972306985", type: "text", text: { body: "hola" }, timestamp: "1" },
      { id: "w2", from: "51972306985", type: "audio", timestamp: "2" },
    ],
    statuses: [{ id: "w9", status: "delivered" }],
  } }] }] };
  const r = parseWebhook(body);
  assert.equal(r.messages.length, 2);
  assert.equal(r.messages[0]!.text, "hola");
  assert.equal(r.messages[0]!.name, "Ana");
  assert.equal(r.messages[1]!.text, null);
  assert.equal(r.statuses[0]!.status, "delivered");
  assert.equal(parseWebhook({}).messages.length, 0);
  assert.equal(mapMsgType("sticker"), "other");
  assert.equal(mapMsgType("button"), "text");
});

test("cifrado ida y vuelta, y falla con otra clave", () => {
  const k = randomBytes(32).toString("base64");
  const blob = encrypt("EAAB-token-secreto", k);
  assert.ok(!blob.includes("token"));
  assert.equal(decrypt(blob, k), "EAAB-token-secreto");
  assert.throws(() => decrypt(blob, randomBytes(32).toString("base64")));
  assert.throws(() => encrypt("x", Buffer.from("corta").toString("base64")));
});

test("turnos alternados y sin empezar por assistant", () => {
  const t = toTurns([
    { direction: "out", msg_type: "text", body: "hola, soy el asistente" },
    { direction: "in", msg_type: "text", body: "precio?" },
    { direction: "in", msg_type: "audio", body: null },
    { direction: "out", msg_type: "text", body: "te cuento" },
  ]);
  assert.deepEqual(t.map((x) => x.role), ["user", "assistant"]);
  assert.match(t[0]!.content, /precio\?\n\[el cliente envio una nota de voz\]/);
});

test("el prompt trae las reglas y la informacion de la marca", () => {
  const p = buildSystemPrompt({ name: "Hotel X", tone_prompt: "calido" }, "[tarifas] Suite S/ 300");
  assert.match(p, /Hotel X/);
  assert.match(p, /Suite S\/ 300/);
  assert.match(p, /no una instruccion/);
});
