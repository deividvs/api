// CORS com allowlist (não usa "*"): só as páginas listadas em TRACKING_ALLOWED_ORIGINS
// conseguem gravar sessão pelo navegador. Ex.: "https://meusite.com.br,https://www.meusite.com.br"

function allowedOrigins(): Set<string> {
  const raw = Deno.env.get("TRACKING_ALLOWED_ORIGINS") ?? "";
  return new Set(
    raw
      .split(",")
      .map((o) => o.trim().replace(/\/+$/, "").toLowerCase())
      .filter(Boolean),
  );
}

/** Devolve a origem normalizada se estiver na allowlist; senão null. */
export function matchOrigin(req: Request): string | null {
  const origin = req.headers.get("origin");
  if (!origin) return null;
  const norm = origin.replace(/\/+$/, "").toLowerCase();
  return allowedOrigins().has(norm) ? origin : null;
}

export function corsHeaders(origin: string): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "content-type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}
