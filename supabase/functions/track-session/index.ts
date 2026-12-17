// Fase 1: recebe a sessão do navegador (event_id + fbp, fbc, _ga, UTMs) e grava em tracking.sessions.
// IP e user-agent vêm dos headers da requisição, nunca do corpo (o navegador não pode forjar).
// Idempotente por event_id: reenvio não duplica; só preenche campos de sinal que ainda estavam vazios.
import { corsHeaders, matchOrigin } from "../_shared/cors.ts";
import { db } from "../_shared/db.ts";
import * as v from "../_shared/validate.ts";

const MAX_BODY = 8 * 1024; // a sessão real tem < 2 KB

Deno.serve(async (req) => {
  const origin = matchOrigin(req);
  if (!origin) return new Response(null, { status: 403 });
  const headers = corsHeaders(origin);

  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (req.method !== "POST") return new Response(null, { status: 405, headers });

  const raw = await req.text();
  if (raw.length > MAX_BODY) return new Response(null, { status: 413, headers });

  let body: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
    body = parsed;
  } catch {
    return Response.json({ error: "json_invalido" }, { status: 400, headers });
  }

  if (!v.isUuidV4(body.event_id)) {
    return Response.json({ error: "event_id_invalido" }, { status: 400, headers });
  }

  // A página que envia tem que ser da mesma origem do header Origin.
  const pageUrl = v.httpUrl(body.page_url);
  if (pageUrl && new URL(pageUrl).origin.toLowerCase() !== origin.toLowerCase()) {
    return Response.json({ error: "page_url_fora_da_origem" }, { status: 400, headers });
  }

  const row = {
    event_id: (body.event_id as string).toLowerCase(),
    pixel_event_name: v.eventName(body.pixel_event_name),
    page_url: pageUrl,
    referrer: v.httpUrl(body.referrer),
    fbp: v.fbp(body.fbp),
    fbc: v.fbc(body.fbc),
    ga_client_id: v.gaClientId(body.ga_client_id),
    ga_session_id: v.gaSessionId(body.ga_session_id),
    client_ip: v.clientIp(req),
    client_ua: v.text(req.headers.get("user-agent"), 1024),
    utm_source: v.text(body.utm_source, 500),
    utm_medium: v.text(body.utm_medium, 500),
    utm_campaign: v.text(body.utm_campaign, 500),
    utm_content: v.text(body.utm_content, 500),
    utm_term: v.text(body.utm_term, 500),
    visitor_id: v.visitorId(body.visitor_id),
    // Fase 6: clique no checkout. A hora é a do servidor (o navegador não escolhe) e entra na fila da CAPI.
    checkout_at: body.checkout === true ? new Date() : null,
    ic_capi_status: body.checkout === true ? "pendente" : null,
  };

  try {
    const sql = db();
    // Reenvio com checkout: true marca o clique uma vez só (coalesce): não duplica o InitiateCheckout.
    await sql`
      insert into tracking.sessions ${sql(row)}
      on conflict (event_id) do update set
        visitor_id   = coalesce(tracking.sessions.visitor_id, excluded.visitor_id),
        checkout_at  = coalesce(tracking.sessions.checkout_at, excluded.checkout_at),
        ic_capi_status = coalesce(tracking.sessions.ic_capi_status, excluded.ic_capi_status),
        fbp          = coalesce(tracking.sessions.fbp, excluded.fbp),
        fbc          = coalesce(tracking.sessions.fbc, excluded.fbc),
        ga_client_id = coalesce(tracking.sessions.ga_client_id, excluded.ga_client_id),
        ga_session_id = coalesce(tracking.sessions.ga_session_id, excluded.ga_session_id),
        client_ip    = coalesce(tracking.sessions.client_ip, excluded.client_ip),
        client_ua    = coalesce(tracking.sessions.client_ua, excluded.client_ua)
    `;
  } catch (e) {
    // Só a mensagem do erro, nunca o corpo (pode ter IP/UA).
    console.error("track-session: falha ao gravar", (e as Error).message);
    return Response.json({ error: "falha_ao_gravar" }, { status: 500, headers });
  }

  return new Response(null, { status: 204, headers });
});
