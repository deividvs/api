// Fase 4: envio do purchase para o GA4 Measurement Protocol.
// Doc lida em 2026-12-13 (developers.google.com/analytics/devguides/collection/protocol/ga4):
//   POST https://www.google-analytics.com/mp/collect?measurement_id=G-...&api_secret=...  (a doc não mostra versão)
//   corpo: { client_id, timestamp_micros, events: [{ name, params }] }. Máx. 25 eventos, 25 params, valor <= 100 chars.
//   purchase: transaction_id, items (item_id ou item_name), currency + value.
//   session_id (número) + engagement_time_msec: a compra herda source/medium/campanha da visita
//     se chegar até 24 h depois do início da sessão. Sem eles, fica ligada só ao client_id.
//   Backdating até 72 h; mais velho é aceito com a data trocada, então aqui é ignorado.
//   /mp/collect responde 2xx mesmo com payload errado; a validação é em /debug/mp/collect (validationMessages).
// Decidido pelo usuário (2026-12-13): venda sem sessão vai com client_id derivado do hash do e-mail
//   (estável por comprador; aparece sem origem no GA4).

import type { Row } from "./capi.ts";

export const GA4_MAX_TENTATIVAS = 5;
const SETENTA_E_DUAS_H_MS = 72 * 3600 * 1000;
const ENVIAVEIS = new Set(["approved", "completed"]);
const DESCARTADOS = new Set(["refunded", "chargeback", "canceled", "expired"]);
const CLIENT_ID = /^\d{1,20}\.\d{1,20}$/;
const SESSION_ID = /^\d{1,20}$/;

export type DecisaoGa4 =
  | { tipo: "enviar"; corpo: Record<string, unknown> }
  | { tipo: "ignorar"; motivo: string }
  | { tipo: "esperar" };

/** client_id no formato do GA ("<número>.<número>") derivado de um hash hex. Estável para o mesmo comprador. */
export function clientIdDerivado(hashHex: string): string {
  const a = parseInt(hashHex.slice(0, 8), 16) % 2147483647 || 1;
  const b = 1000000000 + (parseInt(hashHex.slice(8, 16), 16) % 1000000000);
  return `${a}.${b}`;
}

const corta = (v: unknown, max = 100) => (v == null ? undefined : String(v).slice(0, max));

/**
 * Decide o que fazer com uma venda e monta o corpo do /mp/collect.
 * `hashTransacao` é usado como reserva do client_id quando não há e-mail.
 */
export function decidirGa4(r: Row, agora = Date.now(), hashTransacao?: string): DecisaoGa4 {
  if (DESCARTADOS.has(r.status)) return { tipo: "ignorar", motivo: `status ${r.status}` };
  if (!ENVIAVEIS.has(r.status)) return { tipo: "esperar" };
  const t = new Date(r.occurred_at).getTime();
  if (!Number.isFinite(t)) return { tipo: "ignorar", motivo: "occurred_at inválido" };
  if (agora - t > SETENTA_E_DUAS_H_MS) return { tipo: "ignorar", motivo: "mais de 72 h (limite do GA4)" };
  const value = r.value == null ? NaN : Number(r.value);
  if (!Number.isFinite(value) || !r.currency) return { tipo: "ignorar", motivo: "sem valor ou moeda" };

  const daSessao = typeof r.ga_client_id === "string" && CLIENT_ID.test(r.ga_client_id);
  const base = r.email_hash ?? hashTransacao;
  if (!daSessao && !base) return { tipo: "ignorar", motivo: "sem client_id nem e-mail" };
  const client_id = daSessao ? r.ga_client_id : clientIdDerivado(base);

  const v = Math.round(value * 100) / 100;
  const item: Record<string, unknown> = { item_id: corta(r.product_id ?? r.transaction_id), price: v, quantity: 1 };
  if (r.product_name) item.item_name = corta(r.product_name);

  const params: Record<string, unknown> = {
    transaction_id: corta(r.transaction_id),
    currency: String(r.currency).toUpperCase(),
    value: v,
    items: [item],
  };
  const sessao = daSessao && typeof r.ga_session_id === "string" && SESSION_ID.test(r.ga_session_id);
  if (sessao) {
    params.session_id = Number(r.ga_session_id);
    params.engagement_time_msec = 1; // a doc pede o parâmetro para a compra contar na sessão
  }

  return {
    tipo: "enviar",
    corpo: {
      client_id,
      timestamp_micros: t * 1000,
      events: [{ name: "purchase", params }],
    },
  };
}

export function origemClientId(r: Row): "sessao" | "derivado" {
  return typeof r.ga_client_id === "string" && CLIENT_ID.test(r.ga_client_id) ? "sessao" : "derivado";
}

export function temSessionId(corpo: Record<string, unknown>): boolean {
  const ev = (corpo.events as { params?: Record<string, unknown> }[] | undefined)?.[0];
  return ev?.params?.session_id !== undefined;
}

/** Espera entre tentativas: 1, 2, 4, 8, 16 min. */
export function podeTentarGa4(r: Row, agora = Date.now()): boolean {
  const n = Number(r.ga4_tentativas ?? 0);
  if (n === 0) return true;
  return agora - new Date(r.updated_at).getTime() >= Math.pow(2, n - 1) * 60_000;
}

export interface Ga4Config {
  measurementId: string;
  apiSecret: string;
}

export function ga4Config(): Ga4Config | null {
  const measurementId = Deno.env.get("GA4_MEASUREMENT_ID")?.trim();
  const apiSecret = Deno.env.get("GA4_API_SECRET")?.trim();
  if (!measurementId || !apiSecret || !/^G-[A-Z0-9]{4,20}$/.test(measurementId)) return null;
  return { measurementId, apiSecret };
}

/** Envia (ou valida, com debug=true). Nunca devolve nem loga o api_secret. */
export async function enviarGa4(cfg: Ga4Config, corpo: Record<string, unknown>, debug = false, fetcher = fetch) {
  const host = "https://www.google-analytics.com";
  const url = `${host}${debug ? "/debug" : ""}/mp/collect?measurement_id=${encodeURIComponent(cfg.measurementId)}` +
    `&api_secret=${encodeURIComponent(cfg.apiSecret)}`;
  const res = await fetcher(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(corpo),
    signal: AbortSignal.timeout(15_000),
  });
  let json: Record<string, unknown> = {};
  if (debug) {
    try {
      json = await res.json();
    } catch { /* sem corpo */ }
  }
  return { ok: res.ok, status: res.status, json };
}

/**
 * Processa até `limite` vendas com ga4_status pendente. Trava as linhas (skip locked).
 * Sem config do GA4, não faz nada. `hasher` gera o hash da transação para o client_id de reserva.
 */
// deno-lint-ignore no-explicit-any
export async function processarPendentesGa4(sql: any, limite = 20, hasher?: (s: string) => Promise<string>, fetcher = fetch) {
  const cfg = ga4Config();
  if (!cfg) return { configurado: false, enviados: 0, ignorados: 0, erros: 0 };
  let enviados = 0, ignorados = 0, erros = 0;

  // deno-lint-ignore no-explicit-any
  await sql.begin(async (tx: any) => {
    const rows: Row[] = await tx`
      select * from tracking.tracking_events
      where platform = 'hotmart' and ga4_status = 'pendente'
        -- só o que dá para resolver agora: venda não paga (pending) só espera e, se entrasse aqui,
        -- ocupava o lote e travava as aprovadas mais novas (aconteceu em 2026-12-16 com 58 pendentes).
        and status in ('approved','completed','refunded','chargeback','canceled','expired')
      order by occurred_at
      limit ${limite}
      for update skip locked`;
    for (const r of rows) {
      if (!podeTentarGa4(r)) continue;
      const hTx = !r.email_hash && hasher ? await hasher(`tx:${r.transaction_id}`) : undefined;
      const d = decidirGa4(r, Date.now(), hTx);
      if (d.tipo === "esperar") continue;
      if (d.tipo === "ignorar") {
        await tx`update tracking.tracking_events set ga4_status = 'ignorado', ga4_ultimo_erro = ${d.motivo},
                 updated_at = now() where id = ${r.id}`;
        ignorados++;
        continue;
      }
      let resp;
      try {
        resp = await enviarGa4(cfg, d.corpo, false, fetcher);
      } catch (e) {
        resp = { ok: false, status: 0, json: { erro: (e as Error).message.slice(0, 300) } };
      }
      if (resp.ok) {
        await tx`update tracking.tracking_events set ga4_status = 'enviado', ga4_sent_at = now(),
                 ga4_response = ${tx.json({ http: resp.status, client_id_origem: origemClientId(r),
                   session_id: temSessionId(d.corpo) })},
                 ga4_ultimo_erro = null, updated_at = now() where id = ${r.id}`;
        enviados++;
      } else {
        // A doc pede para não repetir a mesma requisição quando volta status diferente de 2xx.
        // Só falha de rede (status 0) é tentada de novo.
        const n = Number(r.ga4_tentativas ?? 0) + 1;
        const desiste = resp.status !== 0 || n >= GA4_MAX_TENTATIVAS;
        await tx`update tracking.tracking_events set ga4_tentativas = ${n},
                 ga4_status = ${desiste ? "erro" : "pendente"},
                 ga4_response = ${tx.json({ ...resp.json, http: resp.status })},
                 ga4_ultimo_erro = ${`HTTP ${resp.status}`}, updated_at = now() where id = ${r.id}`;
        console.error("ga4: falha", r.id, resp.status);
        erros++;
      }
    }
  });
  return { configurado: true, enviados, ignorados, erros };
}
