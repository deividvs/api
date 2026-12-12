// deno test --allow-env supabase/functions/_shared/  — sem rede: o fetch da Meta é simulado.
// deno-lint-ignore-file no-explicit-any
import { assert, assertEquals } from "jsr:@std/assert@1";
import { decidir, enviarMeta, metaConfig, podeTentar } from "./capi.ts";

const H = "a".repeat(64);
const AGORA = Date.parse("2026-12-12T12:00:00Z");
const base = {
  id: 1,
  event_id: "3f2b8c1e-5d4a-4b7e-9c2d-1a2b3c4d5e6f",
  event_name: "Purchase",
  occurred_at: "2026-12-12T10:00:00Z",
  transaction_id: "HP0001",
  product_id: "4242",
  status: "approved",
  value: "497.90",
  currency: "BRL",
  email_hash: H, phone_hash: H, fn_hash: H, ln_hash: null, ct_hash: H, st_hash: H, zp_hash: H, country_hash: H,
  client_ip: "200.100.50.25",
  client_ua: "Mozilla/5.0",
  fbp: "fb.1.1797000000000.123456789",
  fbc: null,
  event_source_url: "https://tri.victordarido.com.br/",
  tentativas: 0,
  updated_at: "2026-12-12T11:59:00Z",
};

Deno.test("aprovada com sessão: evento website completo", () => {
  const d = decidir(base, AGORA);
  assertEquals(d.tipo, "enviar");
  if (d.tipo !== "enviar") return;
  const e = d.evento as Record<string, any>;
  assertEquals(e.event_name, "Purchase");
  assertEquals(e.event_time, Date.parse(base.occurred_at) / 1000);
  assertEquals(e.event_id, base.event_id);
  assertEquals(e.action_source, "website");
  assertEquals(e.event_source_url, base.event_source_url);
  assertEquals(e.user_data.em, [H]);
  assertEquals(e.user_data.external_id, [H]);
  assertEquals(e.user_data.client_ip_address, "200.100.50.25"); // sem hash
  assertEquals(e.user_data.fbp, base.fbp); // sem hash
  assert(!("ln" in e.user_data) && !("fbc" in e.user_data)); // nulos não vão
  assertEquals(e.custom_data, { value: 497.9, currency: "BRL", order_id: "HP0001", content_ids: ["4242"], content_type: "product" });
});

Deno.test("sem sessão da página: system_generated, sem event_source_url", () => {
  const d = decidir({ ...base, event_source_url: null, client_ua: null, client_ip: null, fbp: null }, AGORA);
  assertEquals(d.tipo, "enviar");
  if (d.tipo !== "enviar") return;
  assertEquals((d.evento as any).action_source, "system_generated");
  assert(!("event_source_url" in d.evento));
});

Deno.test("reembolso, chargeback, cancelada e expirada são ignoradas", () => {
  for (const status of ["refunded", "chargeback", "canceled", "expired"]) {
    assertEquals(decidir({ ...base, status }, AGORA).tipo, "ignorar");
  }
});

Deno.test("pendente e disputa esperam", () => {
  assertEquals(decidir({ ...base, status: "pending" }, AGORA).tipo, "esperar");
  assertEquals(decidir({ ...base, status: "disputed" }, AGORA).tipo, "esperar");
});

Deno.test("mais de 7 dias, sem valor ou sem comprador: ignora", () => {
  assertEquals(decidir({ ...base, occurred_at: "2026-12-01T00:00:00Z" }, AGORA).tipo, "ignorar");
  assertEquals(decidir({ ...base, value: null }, AGORA).tipo, "ignorar");
  const vazio = { ...base, email_hash: null, phone_hash: null, fn_hash: null, ct_hash: null, st_hash: null,
    zp_hash: null, country_hash: null, client_ip: null, client_ua: null, fbp: null };
  assertEquals(decidir(vazio, AGORA).tipo, "ignorar");
});

Deno.test("espera crescente entre tentativas", () => {
  assert(podeTentar({ tentativas: 0, updated_at: "2026-12-12T11:59:59Z" }, AGORA));
  assert(!podeTentar({ tentativas: 3, updated_at: "2026-12-12T11:57:00Z" }, AGORA)); // precisa 4 min
  assert(podeTentar({ tentativas: 3, updated_at: "2026-12-12T11:55:00Z" }, AGORA));
});

Deno.test("config: sem pixel ou token não envia; versão padrão v27.0", () => {
  Deno.env.delete("META_PIXEL_ID");
  Deno.env.delete("META_CAPI_TOKEN");
  assertEquals(metaConfig(), null);
  Deno.env.set("META_PIXEL_ID", "123456789");
  Deno.env.set("META_CAPI_TOKEN", "tok");
  Deno.env.delete("META_GRAPH_VERSION");
  assertEquals(metaConfig()?.version, "v27.0");
  Deno.env.set("META_PIXEL_ID", "abc");
  assertEquals(metaConfig(), null);
  Deno.env.delete("META_PIXEL_ID");
  Deno.env.delete("META_CAPI_TOKEN");
});

Deno.test("envio: URL, corpo e test_event_code", async () => {
  let url = "", body: any = null;
  const fake = ((u: string, init: RequestInit) => {
    url = u;
    body = JSON.parse(String(init.body));
    return Promise.resolve(new Response(JSON.stringify({ events_received: 1, fbtrace_id: "x" }), { status: 200 }));
  }) as unknown as typeof fetch;
  const r = await enviarMeta({ pixelId: "123", token: "t/k", version: "v27.0", testCode: "TEST1" }, { a: 1 }, fake);
  assertEquals(url, "https://graph.facebook.com/v27.0/123/events?access_token=t%2Fk");
  assertEquals(body, { data: [{ a: 1 }], test_event_code: "TEST1" });
  assert(r.ok && r.teste);
  assertEquals(r.json.events_received, 1);
});
