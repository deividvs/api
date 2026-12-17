// Validação e normalização de tudo que vem do navegador. Campo inválido vira null
// (não derruba a sessão inteira), exceto o event_id, que é obrigatório.

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// Formatos da doc da Meta (parameters/fbp-and-fbc): fb.{subdomainIndex}.{creationTime ms}.{random|fbclid}
// O Pixel/Parameter Builder atual acrescenta um 5º segmento (sufixo) — visto em produção na tri. em 2026-12-12.
// Aceito opcional e guardo o valor inteiro, sem alterar (a Meta pede o cookie como está).
const SUFIXO = "(\\.[A-Za-z0-9_\\-]{1,64})?";
const FBP = new RegExp("^fb\\.\\d\\.\\d{10,13}\\.\\d{1,20}" + SUFIXO + "$");
const FBC = new RegExp("^fb\\.\\d\\.\\d{10,13}\\.[A-Za-z0-9_\\-]{1,480}" + SUFIXO + "$");
// client_id do GA4 = "<número>.<timestamp>"
const GA_CLIENT_ID = /^\d{1,20}\.\d{1,20}$/;
const EVENT_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const IPV6 = /^[0-9a-f:]{2,39}$/i;

// deno-lint-ignore no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/g;

export function isUuidV4(v: unknown): v is string {
  return typeof v === "string" && UUID_V4.test(v);
}

/** Texto livre: remove caracteres de controle, apara e corta no limite. */
export function text(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  const s = v.replace(CONTROL, "").trim();
  return s ? s.slice(0, max) : null;
}

export function match(v: unknown, re: RegExp, max: number): string | null {
  const s = text(v, max);
  return s && re.test(s) ? s : null;
}

/** URL http(s) com no máximo `max` caracteres. */
export function httpUrl(v: unknown, max = 2048): string | null {
  const s = text(v, max + 1);
  if (!s || s.length > max) return null;
  try {
    const u = new URL(s);
    return u.protocol === "https:" || u.protocol === "http:" ? u.toString().slice(0, max) : null;
  } catch {
    return null;
  }
}

export const fbp = (v: unknown) => match(v, FBP, 255);
export const fbc = (v: unknown) => match(v, FBC, 512);
export const gaClientId = (v: unknown) => match(v, GA_CLIENT_ID, 128);
/** session_id do GA4: número positivo (doc do Measurement Protocol: ^\d+$). */
export const gaSessionId = (v: unknown) => match(v, /^[1-9]\d{0,19}$/, 20);
export const eventName = (v: unknown) => match(v, EVENT_NAME, 64);
/** Fase 6: ID do visitante (UUID v4 do navegador), sempre minúsculo. Inválido vira null. */
export const visitorId = (v: unknown) => (isUuidV4(v) ? v.toLowerCase() : null);

/** Primeiro IP do x-forwarded-for (o do visitante). Só aceita IPv4/IPv6 bem formado. */
export function clientIp(req: Request): string | null {
  const raw = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    req.headers.get("x-real-ip")?.trim() || "";
  if (IPV4.test(raw)) return raw;
  if (raw.includes(":") && IPV6.test(raw)) return raw.toLowerCase();
  return null;
}
