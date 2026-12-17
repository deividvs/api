// Fase 3: envio do Purchase para a Meta Conversions API.
// Doc lida em 2026-12-12 (developers.facebook.com/docs/marketing-api/conversions-api):
//   POST https://graph.facebook.com/{versão}/{pixel_id}/events?access_token=...  body {"data":[...], "test_event_code"?}
//   event_time em segundos, no máximo 7 dias atrás (evento mais velho derruba a requisição inteira).
//   em/ph/fn/ln/ct/st/zp/country: SHA-256 (já gravados assim). external_id: hash recomendado.
//   client_ip_address, client_user_agent, fbp, fbc: NUNCA com hash.
//   Purchase: custom_data.value e currency obrigatórios.
// Dedup decidido pelo usuário (2026-12-12): Pixel da Hotmart + CAPI, sem event_id compartilhado.

export const MAX_TENTATIVAS = 5;
const SETE_DIAS_S = 7 * 24 * 3600;
const ENVIAVEIS = new Set(["approved", "completed"]);
const DESCARTADOS = new Set(["refunded", "chargeback", "canceled", "expired"]);

// deno-lint-ignore no-explicit-any
export type Row = Record<string, any>;

export type Decisao =
  | { tipo: "enviar"; evento: Record<string, unknown> }
  | { tipo: "ignorar"; motivo: string }
  | { tipo: "esperar" };

const arr = (v: unknown) => (typeof v === "string" && v ? [v] : undefined);
/** Lista sem vazios nem repetidos; undefined se não sobrar nada. */
const ids = (...v: unknown[]) => {
  const l = [...new Set(v.filter((x): x is string => typeof x === "string" && x !== ""))];
  return l.length ? l : undefined;
};

/** Decide o que fazer com uma venda e, se for enviar, monta o evento no formato da CAPI. */
export function decidir(r: Row, agora = Date.now()): Decisao {
  if (DESCARTADOS.has(r.status)) return { tipo: "ignorar", motivo: `status ${r.status}` };
  if (!ENVIAVEIS.has(r.status)) return { tipo: "esperar" }; // pending/disputed: aguarda aprovação
  const t = Math.floor(new Date(r.occurred_at).getTime() / 1000);
  if (!Number.isFinite(t)) return { tipo: "ignorar", motivo: "occurred_at inválido" };
  if (Math.floor(agora / 1000) - t > SETE_DIAS_S) return { tipo: "ignorar", motivo: "mais de 7 dias (limite da Meta)" };
  const value = r.value == null ? NaN : Number(r.value);
  if (!Number.isFinite(value) || !r.currency) return { tipo: "ignorar", motivo: "sem valor ou moeda" };

  const user_data: Record<string, unknown> = {
    em: arr(r.email_hash),
    ph: arr(r.phone_hash),
    fn: arr(r.fn_hash),
    ln: arr(r.ln_hash),
    ct: arr(r.ct_hash),
    st: arr(r.st_hash),
    zp: arr(r.zp_hash),
    country: arr(r.country_hash),
    // id estável do comprador (hash do e-mail) + hash do visitante da página (Fase 6). A doc aceita lista.
    external_id: ids(r.email_hash, r.visitor_hash),
    client_ip_address: r.client_ip ? String(r.client_ip) : undefined,
    client_user_agent: r.client_ua ?? undefined,
    fbp: r.fbp ?? undefined,
    fbc: r.fbc ?? undefined,
  };
  for (const k of Object.keys(user_data)) if (user_data[k] === undefined) delete user_data[k];
  if (!Object.keys(user_data).length) return { tipo: "ignorar", motivo: "sem dados do comprador" };

  // "website" exige event_source_url e client_user_agent; sem sessão da página, a venda vai como system_generated.
  const website = Boolean(r.event_source_url && r.client_ua);
  const evento: Record<string, unknown> = {
    event_name: r.event_name ?? "Purchase",
    event_time: t,
    event_id: r.event_id,
    action_source: website ? "website" : "system_generated",
    user_data,
    custom_data: {
      value: Math.round(value * 100) / 100,
      currency: String(r.currency).toUpperCase(),
      order_id: r.transaction_id,
      ...(r.product_id ? { content_ids: [String(r.product_id)], content_type: "product" } : {}),
    },
  };
  if (website) evento.event_source_url = r.event_source_url;
  return { tipo: "enviar", evento };
}

/** Espera entre tentativas: 1, 2, 4, 8, 16 min. */
export function podeTentar(r: Row, agora = Date.now()): boolean {
  const n = Number(r.tentativas ?? 0);
  if (n === 0) return true;
  const ultima = new Date(r.updated_at).getTime();
  return agora - ultima >= Math.pow(2, n - 1) * 60_000;
}

export interface MetaConfig {
  pixelId: string;
  token: string;
  version: string;
  testCode?: string;
}

export function metaConfig(): MetaConfig | null {
  const pixelId = Deno.env.get("META_PIXEL_ID")?.trim();
  const token = Deno.env.get("META_CAPI_TOKEN")?.trim();
  if (!pixelId || !token || !/^\d+$/.test(pixelId)) return null;
  const version = Deno.env.get("META_GRAPH_VERSION")?.trim() || "v27.0";
  const testCode = Deno.env.get("META_TEST_EVENT_CODE")?.trim() || undefined;
  return { pixelId, token, version: /^v\d+\.\d+$/.test(version) ? version : "v27.0", testCode };
}

/** Envia um evento. Nunca devolve nem loga o token. */
export async function enviarMeta(cfg: MetaConfig, evento: Record<string, unknown>, fetcher = fetch) {
  const url = `https://graph.facebook.com/${cfg.version}/${cfg.pixelId}/events?access_token=${encodeURIComponent(cfg.token)}`;
  const body: Record<string, unknown> = { data: [evento] };
  if (cfg.testCode) body.test_event_code = cfg.testCode;
  const res = await fetcher(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  let json: Record<string, unknown> = {};
  try {
    json = await res.json();
  } catch { /* corpo não-JSON */ }
  return { ok: res.ok, status: res.status, json, teste: Boolean(cfg.testCode) };
}

/**
 * Processa até `limite` vendas pendentes. Trava as linhas (skip locked) para duas execuções
 * simultâneas não enviarem a mesma venda. Sem config da Meta, não faz nada.
 */
// deno-lint-ignore no-explicit-any
export async function processarPendentes(sql: any, limite = 20, fetcher = fetch) {
  const cfg = metaConfig();
  if (!cfg) return { configurado: false, enviados: 0, ignorados: 0, erros: 0 };
  let enviados = 0, ignorados = 0, erros = 0;

  // deno-lint-ignore no-explicit-any
  await sql.begin(async (tx: any) => {
    const rows: Row[] = await tx`
      select * from tracking.tracking_events
      where platform = 'hotmart' and capi_status = 'pendente'
        -- só o que dá para resolver agora: venda não paga (pending) só espera e, se entrasse aqui,
        -- ocupava o lote e travava as aprovadas mais novas (aconteceu em 2026-12-16 com 58 pendentes).
        and status in ('approved','completed','refunded','chargeback','canceled','expired')
      order by occurred_at
      limit ${limite}
      for update skip locked`;
    for (const r of rows) {
      if (!podeTentar(r)) continue;
      const d = decidir(r);
      if (d.tipo === "esperar") continue;
      if (d.tipo === "ignorar") {
        await tx`update tracking.tracking_events set capi_status = 'ignorado', ultimo_erro = ${d.motivo},
                 updated_at = now() where id = ${r.id}`;
        ignorados++;
        continue;
      }
      let resp;
      try {
        resp = await enviarMeta(cfg, d.evento, fetcher);
      } catch (e) {
        resp = { ok: false, status: 0, json: { erro: (e as Error).message.slice(0, 300) }, teste: Boolean(cfg.testCode) };
      }
      if (resp.ok) {
        await tx`update tracking.tracking_events set capi_status = 'enviado', capi_sent_at = now(),
                 capi_response = ${tx.json({ ...resp.json, http: resp.status, teste: resp.teste })},
                 ultimo_erro = null, updated_at = now() where id = ${r.id}`;
        enviados++;
      } else {
        const n = Number(r.tentativas ?? 0) + 1;
        const msg = JSON.stringify(resp.json).slice(0, 500);
        await tx`update tracking.tracking_events set tentativas = ${n},
                 capi_status = ${n >= MAX_TENTATIVAS ? "erro" : "pendente"},
                 capi_response = ${tx.json({ ...resp.json, http: resp.status })},
                 ultimo_erro = ${`HTTP ${resp.status}: ${msg}`}, updated_at = now() where id = ${r.id}`;
        console.error("capi: falha", r.id, resp.status);
        erros++;
      }
    }
  });
  return { configurado: true, enviados, ignorados, erros };
}
