// Fase 2: recebe o webhook da Hotmart (2.0.0).
// 1. Valida o hottok (comparação em tempo constante) contra o secret HOTMART_HOTTOK.
// 2. Grava a entrega em tracking.webhook_inbox SEM dados pessoais (idempotente por platform+delivery_id).
// 3. Evento de compra: junta com tracking.sessions pelo src (event_id), faz hash da PII e
//    grava/atualiza tracking.tracking_events (uma linha por transação). Envio CAPI/GA4 é a Fase 3.
// Nunca loga PII: só ids e mensagens de erro.
import { db } from "../_shared/db.ts";
import { redact } from "../_shared/redact.ts";
import { parseSck, readDelivery, readHottok, readSale, splitName, splitUtmContent } from "../_shared/parsers/hotmart.ts";
import * as h from "../_shared/hash.ts";
import { isUuidV4 } from "../_shared/validate.ts";
import { processarPendentes } from "../_shared/capi.ts";
import { processarPendentesGa4 } from "../_shared/ga4.ts";

// Disponível no runtime das Edge Functions: mantém a tarefa viva depois da resposta.
declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void } | undefined;

const MAX_BODY = 256 * 1024;

async function sameSecret(a: string, b: string): Promise<boolean> {
  // Compara os hashes para não vazar tamanho/conteúdo por tempo de resposta.
  const [x, y] = await Promise.all([h.sha256Hex(a), h.sha256Hex(b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

const json = (status: number, body: Record<string, unknown>) => Response.json(body, { status });

Deno.serve(async (req) => {
  if (req.method !== "POST") return json(405, { error: "metodo" });

  const expected = Deno.env.get("HOTMART_HOTTOK");
  if (!expected) {
    console.error("hotmart-webhook: HOTMART_HOTTOK não configurado");
    return json(500, { error: "nao_configurado" });
  }

  const raw = await req.text();
  if (raw.length > MAX_BODY) return json(413, { error: "grande_demais" });

  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return json(400, { error: "json_invalido" });
  }

  const hottok = readHottok(req, payload);
  if (!hottok || !(await sameSecret(hottok, expected))) return json(401, { error: "hottok_invalido" });

  const delivery = readDelivery(payload);
  if (!delivery) return json(400, { error: "payload_sem_id_ou_evento" });

  const sql = db();

  // 1) Inbox (idempotente). Reentrega já processada: só confirma.
  let inboxId: number;
  try {
    const [row] = await sql`
      insert into tracking.webhook_inbox (platform, delivery_id, event_type, transaction_id, payload_redacted)
      values ('hotmart', ${delivery.deliveryId}, ${delivery.eventType}, ${delivery.transactionId},
              ${sql.json(redact(payload) as Parameters<typeof sql.json>[0])})
      on conflict (platform, delivery_id) do update set received_at = tracking.webhook_inbox.received_at
      returning id, processed_at`;
    if (row.processed_at) return json(200, { ok: true, duplicado: true });
    inboxId = Number(row.id);
  } catch (e) {
    console.error("hotmart-webhook: falha no inbox", delivery.deliveryId, (e as Error).message);
    return json(500, { error: "falha_ao_gravar" }); // a Hotmart reenvia
  }

  // 2) Venda
  try {
    const sale = readSale(payload);
    if (sale) await gravarVenda(sql, sale);
    await sql`update tracking.webhook_inbox set processed_at = now(), process_error = null where id = ${inboxId}`;
  } catch (e) {
    const msg = (e as Error).message.slice(0, 500);
    console.error("hotmart-webhook: falha ao processar", delivery.deliveryId, msg);
    await sql`update tracking.webhook_inbox set process_error = ${msg} where id = ${inboxId}`.catch(() => {});
    return json(500, { error: "falha_ao_processar" }); // reentrega tenta de novo
  }

  // 3) Fase 3: tenta enviar já para a Meta, sem atrasar a resposta à Hotmart. Falha fica pendente para o send-capi.
  const envio = processarPendentes(sql, 5).catch((e) => console.error("capi:", (e as Error).message));
  // Fase 4: o mesmo para o GA4.
  const envioGa4 = processarPendentesGa4(sql, 5, h.sha256Hex).catch((e) => console.error("ga4:", (e as Error).message));
  if (typeof EdgeRuntime !== "undefined") EdgeRuntime.waitUntil(Promise.all([envio, envioGa4]));

  return json(200, { ok: true });
});

// deno-lint-ignore no-explicit-any
async function gravarVenda(sql: any, sale: NonNullable<ReturnType<typeof readSale>>) {
  // Atribuição pelo src = event_id gerado na página.
  const src = sale.srcRaw && isUuidV4(sale.srcRaw) ? sale.srcRaw.toLowerCase() : null;
  const [sess] = src ? await sql`select * from tracking.sessions where event_id = ${src}` : [];
  const atribuicao = !sale.srcRaw ? "sem_src" : sess ? "ok" : "src_sem_sessao";

  const b = sale.buyer;
  const nome = splitName(b.fullName);
  const country = h.normCountry(b.country);
  const utm = splitUtmContent(sess?.utm_content ?? null);
  const meta = parseSck(sale.sckRaw);

  const row = {
    event_id: src ?? crypto.randomUUID(),
    event_id_origem: src ? "src" : "gerado_servidor",
    event_name: "Purchase",
    occurred_at: sale.occurredAt,
    platform: "hotmart",
    transaction_id: sale.transactionId,
    product_id: sale.productId,
    status: sale.status,
    value: sale.value,
    currency: sale.currency,
    email_hash: await h.hashOrNull(h.normEmail(b.email)),
    phone_hash: await h.hashOrNull(h.normPhone(b.phone, b.country)),
    fn_hash: await h.hashOrNull(h.normName(b.firstName ?? nome.first)),
    ln_hash: await h.hashOrNull(h.normName(b.lastName ?? nome.last)),
    ct_hash: await h.hashOrNull(h.normCity(b.city)),
    st_hash: await h.hashOrNull(h.normState(b.state)),
    zp_hash: await h.hashOrNull(h.normZip(b.zip)),
    country_hash: await h.hashOrNull(country),
    // Fase 6: o mesmo hash do visitante que vai no InitiateCheckout (external_id).
    visitor_hash: await h.hashOrNull(sess?.visitor_id ? String(sess.visitor_id).toLowerCase() : null),
    fbp: sess?.fbp ?? null,
    fbc: sess?.fbc ?? null,
    client_ip: sess?.client_ip ?? null,
    client_ua: sess?.client_ua ?? null,
    ga_client_id: sess?.ga_client_id ?? null,
    ga_session_id: sess?.ga_session_id ?? null,
    product_name: sale.productName,
    event_source_url: sess?.page_url ?? null,
    utm_source: sess?.utm_source ?? null,
    utm_medium: sess?.utm_medium ?? null,
    utm_campaign: sess?.utm_campaign ?? null,
    utm_content: sess?.utm_content ?? null,
    utm_term: sess?.utm_term ?? null,
    campaign_name: sess?.utm_campaign ?? null,
    adset_name: utm.adset,
    ad_name: utm.ad,
    utm_split_ambiguo: utm.ambiguo,
    src_raw: sale.srcRaw,
    sck_raw: sale.sckRaw,
    meta_campaign_id: meta.campaignId,
    meta_adset_id: meta.adsetId,
    meta_ad_id: meta.adId,
    meta_placement: meta.placement,
    atribuicao,
  };

  // Status só avança (eventos podem chegar fora de ordem); reembolso/chargeback prevalecem.
  // event_id não muda depois de gravado (é o que vai para a CAPI).
  await sql`
    insert into tracking.tracking_events ${sql(row)}
    on conflict (platform, transaction_id) do update set
      status = case
        when array_position(array['pending','expired','canceled','approved','completed','disputed','refunded','chargeback'], excluded.status)
          >= array_position(array['pending','expired','canceled','approved','completed','disputed','refunded','chargeback'], tracking.tracking_events.status)
        then excluded.status else tracking.tracking_events.status end,
      occurred_at = case when tracking.tracking_events.status = 'pending' and excluded.status in ('approved','completed')
        then excluded.occurred_at else tracking.tracking_events.occurred_at end,
      value        = coalesce(excluded.value, tracking.tracking_events.value),
      currency     = coalesce(excluded.currency, tracking.tracking_events.currency),
      product_id   = coalesce(tracking.tracking_events.product_id, excluded.product_id),
      email_hash   = coalesce(tracking.tracking_events.email_hash, excluded.email_hash),
      phone_hash   = coalesce(tracking.tracking_events.phone_hash, excluded.phone_hash),
      fn_hash      = coalesce(tracking.tracking_events.fn_hash, excluded.fn_hash),
      ln_hash      = coalesce(tracking.tracking_events.ln_hash, excluded.ln_hash),
      ct_hash      = coalesce(tracking.tracking_events.ct_hash, excluded.ct_hash),
      st_hash      = coalesce(tracking.tracking_events.st_hash, excluded.st_hash),
      zp_hash      = coalesce(tracking.tracking_events.zp_hash, excluded.zp_hash),
      country_hash = coalesce(tracking.tracking_events.country_hash, excluded.country_hash),
      visitor_hash = coalesce(tracking.tracking_events.visitor_hash, excluded.visitor_hash),
      src_raw     = coalesce(tracking.tracking_events.src_raw, excluded.src_raw),
      sck_raw          = coalesce(tracking.tracking_events.sck_raw, excluded.sck_raw),
      meta_campaign_id = coalesce(tracking.tracking_events.meta_campaign_id, excluded.meta_campaign_id),
      meta_adset_id    = coalesce(tracking.tracking_events.meta_adset_id, excluded.meta_adset_id),
      meta_ad_id       = coalesce(tracking.tracking_events.meta_ad_id, excluded.meta_ad_id),
      meta_placement   = coalesce(tracking.tracking_events.meta_placement, excluded.meta_placement),
      product_name     = coalesce(tracking.tracking_events.product_name, excluded.product_name)
  `;
}
