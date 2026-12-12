// Normalização + SHA-256 (hex minúsculo) dos dados pessoais, como a Meta pede para Advanced Matching.
// Regras (CLAUDE.md do projeto): lowercase e trim; telefone só dígitos em E.164 sem "+";
// nome sem pontuação; fbp/fbc/IP/UA NÃO passam por aqui.

export async function sha256Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

const str = (v: unknown) => (typeof v === "string" || typeof v === "number" ? String(v) : "");

export function normEmail(v: unknown): string | null {
  const s = str(v).trim().toLowerCase().replace(/\s+/g, "");
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s) ? s : null;
}

/**
 * Telefone em E.164 só com dígitos (ex.: 5511987654321).
 * Hotmart manda checkout_phone (com ou sem DDD/DDI) e checkout_phone_code.
 * Sem DDI e país BR (ou desconhecido) com 10–11 dígitos: prefixa 55.
 */
export function normPhone(phone: unknown, country?: unknown): string | null {
  let d = str(phone).replace(/\D/g, "").replace(/^0+/, "");
  if (!d) return null;
  const c = str(country).trim().toUpperCase();
  if ((c === "" || c === "BR") && (d.length === 10 || d.length === 11)) d = "55" + d;
  return d.length >= 8 && d.length <= 15 ? d : null;
}

/** Nome: minúsculo, sem pontuação nem dígitos; mantém acentos (UTF-8) e espaços internos simples. */
export function normName(v: unknown): string | null {
  const s = str(v).toLowerCase().normalize("NFC").replace(/[^\p{L}\s]/gu, "").replace(/\s+/g, " ").trim();
  return s || null;
}

/** Cidade: minúsculo, sem espaços nem pontuação. */
export function normCity(v: unknown): string | null {
  const s = str(v).toLowerCase().normalize("NFC").replace(/[^\p{L}]/gu, "");
  return s || null;
}

/** Estado: sigla de 2 letras minúscula (ex.: "sp"); outro formato é descartado. */
export function normState(v: unknown): string | null {
  const s = str(v).trim().toLowerCase();
  return /^[a-z]{2}$/.test(s) ? s : null;
}

/** CEP: só dígitos/letras, minúsculo, sem espaço ou hífen. */
export function normZip(v: unknown): string | null {
  const s = str(v).toLowerCase().replace(/[^a-z0-9]/g, "");
  return s || null;
}

/** País: ISO-3166 alfa-2 minúsculo. */
export function normCountry(v: unknown): string | null {
  const s = str(v).trim().toLowerCase();
  return /^[a-z]{2}$/.test(s) ? s : null;
}

export async function hashOrNull(v: string | null): Promise<string | null> {
  return v ? await sha256Hex(v) : null;
}
