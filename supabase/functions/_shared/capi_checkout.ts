// Fase 6: InitiateCheckout pela Meta CAPI, com o mesmo event_id do Pixel do navegador.
// Doc lida em 2026-12-17 (developers.facebook.com):
//   - deduplicate-pixel-and-server-events: eventID do Pixel = event_id da CAPI e mesmo event_name;
//     só desduplica se chegar em até 48 h do primeiro evento com aquele event_id.
//   - customer-information-parameters: external_id "string or list<string>", "Hashing recommended".
// O Pixel continua disparando no clique (snippet). Aqui vai a cópia do servidor, com external_id,
// IP, user-agent, fbp e fbc da sessão. Sem dado pessoal: o visitor_id é um UUID aleatório.
import { enviarMeta, MAX_TENTATIVAS, metaConfig, podeTentar, type Row } from "./capi.ts";
import { sha256Hex } from "./hash.ts";

const SETE_DIAS_S = 7 * 24 * 3600;
const PADRAO = "InitiateCheckout";

export type DecisaoCheckout =
  | { tipo: "enviar"; evento: Record<string, unknown> }
  | { tipo: "ignorar"; motivo: string };

/**
 * Monta o InitiateCheckout de uma sessão que clicou no checkout.
 * `visitorHash`: SHA-256 do visitor_id (o mesmo que vai no external_id da Compra).
 */
export function decidirCheckout(r: Row, visitorHash: string | null, agora = Date.now()): DecisaoCheckout {
  const t = r.checkout_at ? Math.floor(new Date(r.checkout_at).getTime() / 1000) : NaN;
  if (!Number.isFinite(t)) return { tipo: "ignorar", motivo: "sem checkout_at" };
  if (Math.floor(agora / 1000) - t > SETE_DIAS_S) return { tipo: "ignorar", motivo: "mais de 7 dias (limite da Meta)" };
  // action_source "website" exige event_source_url e client_user_agent.
  if (!r.page_url || !r.client_ua) return { tipo: "ignorar", motivo: "sem página ou user-agent" };
  // Sem cookie da Meta não há como casar nem desduplicar com o Pixel (e barra envio forjado sem navegador).
  if (!r.fbp && !r.fbc) return { tipo: "ignorar", motivo: "sem fbp/fbc" };

  const user_data: Record<string, unknown> = {
    client_ip_address: r.client_ip ? String(r.client_ip) : undefined,
    client_user_agent: r.client_ua,
    fbp: r.fbp ?? undefined,
    fbc: r.fbc ?? undefined,
    external_id: visitorHash ? [visitorHash] : undefined,
  };
  for (const k of Object.keys(user_data)) if (user_data[k] === undefined) delete user_data[k];

  return {
    tipo: "enviar",
    evento: {
      // Mesmo nome do Pixel (data-pixel-event no snippet), senão não desduplica.
      event_name: r.pixel_event_name || PADRAO,
      event_time: t,
      event_id: String(r.event_id),
      action_source: "website",
      event_source_url: r.page_url,
      user_data,
    },
  };
}

/** Hash do visitor_id como o webhook grava para a Compra: SHA-256 do UUID em minúsculas. */
export async function hashVisitante(v: unknown): Promise<string | null> {
  return typeof v === "string" && v ? await sha256Hex(v.toLowerCase()) : null;
}

/**
 * Envia até `limite` InitiateCheckout pendentes. Mesma lógica de trava e reenvio do Purchase.
 * Sem config da Meta, não faz nada.
 */
// deno-lint-ignore no-explicit-any
export async function processarCheckouts(sql: any, limite = 50, fetcher = fetch) {
  const cfg = metaConfig();
  if (!cfg) return { configurado: false, enviados: 0, ignorados: 0, erros: 0 };
  let enviados = 0, ignorados = 0, erros = 0;

  // deno-lint-ignore no-explicit-any
  await sql.begin(async (tx: any) => {
    const rows: Row[] = await tx`
      select * from tracking.sessions
      where ic_capi_status = 'pendente'
      order by checkout_at
      limit ${limite}
      for update skip locked`;
    for (const r of rows) {
      if (!podeTentar({ tentativas: r.ic_tentativas, updated_at: r.ic_updated_at })) continue;
      const d = decidirCheckout(r, await hashVisitante(r.visitor_id));
      if (d.tipo === "ignorar") {
        await tx`update tracking.sessions set ic_capi_status = 'ignorado', ic_ultimo_erro = ${d.motivo},
                 ic_updated_at = now() where event_id = ${r.event_id}`;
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
        await tx`update tracking.sessions set ic_capi_status = 'enviado', ic_capi_sent_at = now(),
                 ic_capi_response = ${tx.json({ ...resp.json, http: resp.status, teste: resp.teste })},
                 ic_ultimo_erro = null, ic_updated_at = now() where event_id = ${r.event_id}`;
        enviados++;
      } else {
        const n = Number(r.ic_tentativas ?? 0) + 1;
        const msg = JSON.stringify(resp.json).slice(0, 500);
        await tx`update tracking.sessions set ic_tentativas = ${n},
                 ic_capi_status = ${n >= MAX_TENTATIVAS ? "erro" : "pendente"},
                 ic_capi_response = ${tx.json({ ...resp.json, http: resp.status })},
                 ic_ultimo_erro = ${`HTTP ${resp.status}: ${msg}`}, ic_updated_at = now()
                 where event_id = ${r.event_id}`;
        console.error("capi-ic: falha", r.event_id, resp.status);
        erros++;
      }
    }
  });
  return { configurado: true, enviados, ignorados, erros };
}
