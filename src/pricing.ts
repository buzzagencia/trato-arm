// Costo del modelo y eleccion de modelo por turno.
// Precios en US$ por millon de tokens. Entrada, salida y cache (lectura y escritura de 5 min).
// Fuente: platform.claude.com/docs/en/about-claude/pricing. La escritura de cache (1.25x la entrada) es el valor
// estandar de la API: reviselo si Anthropic cambia precios.

export interface Usage { input: number; output: number; cacheRead: number; cacheWrite: number }

const PRICES: Record<string, { in: number; out: number; cacheRead: number; cacheWrite: number }> = {
  "claude-haiku-5-5": { in: 0.1, out: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  "claude-sonnet-5-5": { in: 2, out: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  "claude-opus-5-5": { in: 4, out: 20, cacheRead: 0.4, cacheWrite: 5 },
};

/** Costo en US$ de un uso, o null si el modelo no esta en la tabla. */
export function costUsd(model: string, u: Usage): number | null {
  const p = PRICES[model];
  if (!p) return null;
  return (u.input * p.in + u.output * p.out + u.cacheRead * p.cacheRead + u.cacheWrite * p.cacheWrite) / 1_000_000;
}

const norm = (s: string) => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");

// Solo intencion clara de pagar o reservar ya. Preguntar precio, cotizacion o descuento NO activa el modelo fuerte:
// eso lo resuelve Haiku (y los descuentos los decide una persona).
const CLOSING = new RegExp([
  "quiero (pagar|reservar|separar|depositar|comprar)",
  "(voy a|vamos a|puedo|podria|puedes|como) (pagar|pago|reservar|separar|depositar|transferir)",
  "como (hago|hacemos|realizo) (el |la )?(pago|reserva|deposito|transferencia)",
  "(numero|nro|datos) de (cuenta|yape|plin)",
  "(cuenta|cci|yape|plin) para (pagar|depositar|transferir)",
  "(ya )?(pague|deposite|transferi|yapee|plinee|hice (el|la) (pago|deposito|transferencia|yape))",
  "te (envio|mando|paso) (el )?(comprobante|voucher|captura)",
  "(aqui|adjunto) (esta )?(el )?(comprobante|voucher)",
  "(reservame|separame|apartame)",
  "(lo|la) (reservo|separo|tomo|compro|llevo)",
  "me (lo|la) (quedo|llevo)",
].join("|"));

/** Haiku para la charla normal; el modelo fuerte cuando el cliente va a cerrar, pagar o pedir descuento. */
export function pickModel(
  turns: { role: string; content: string }[],
  fast: string,
  strong: string,
): string {
  if (fast === strong) return strong;
  const lastUser = [...turns].reverse().find((t) => t.role === "user");
  if (!lastUser) return fast;
  return CLOSING.test(norm(lastUser.content)) ? strong : fast;
}
