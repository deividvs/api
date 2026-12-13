// deno test --allow-env supabase/functions/_shared/  — sem rede: o fetch do GA4 é simulado.
// deno-lint-ignore-file no-explicit-any
import { assert, assertEquals } from "jsr:@std/assert@1";
import { clientIdDerivado, decidirGa4, enviarGa4, ga4Config, podeTentarGa4, temSessionId } from "./ga4.ts";
import { gaSessionId } from "./validate.ts";

const H = "0123456789abcdef".repeat(4);
const AGORA = Date.parse("2026-12-13T12:00:00Z");
const base = {
  id: 1,
  occurred_at: "2026-12-13T10:00:00Z",
  transaction_id: "HP0001",
  product_id: "1969746",
  product_name: "Treinamento Recria Intensiva 2.0",
  status: "approved",
  value: "497.90",
  currency: "brl",
  email_hash: H,
  ga_client_id: "1234567890.1797000000",
  ga_session_id: "1797050000",
  ga4_tentativas: 0,
  updated_at: "2026-12-13T11:59:00Z",
};

Deno.test("ga4: compra com sessão leva client_id, session_id e engagement_time_msec", () => {
  const d = decidirGa4(base, AGORA);
  assertEquals(d.tipo, "enviar");
  if (d.tipo !== "enviar") return;
  const c = d.corpo as any;
  assertEquals(c.client_id, base.ga_client_id);
  assertEquals(c.timestamp_micros, Date.parse(base.occurred_at) * 1000);
  assertEquals(c.events.length, 1);
  assertEquals(c.events[0].name, "purchase");
  const p = c.events[0].params;
  assertEquals(p.transaction_id, "HP0001");
  assertEquals(p.currency, "BRL");
  assertEquals(p.value, 497.9);
  assertEquals(p.items, [{ item_id: "1969746", price: 497.9, quantity: 1, item_name: "Treinamento Recria Intensiva 2.0" }]);
  assertEquals(p.session_id, 1797050000);
  assertEquals(p.engagement_time_msec, 1);
  assert(temSessionId(c));
});

Deno.test("ga4: sem sessão usa client_id derivado do e-mail, estável e sem session_id", () => {
  const r = { ...base, ga_client_id: null, ga_session_id: null };
  const d1 = decidirGa4(r, AGORA), d2 = decidirGa4(r, AGORA);
  if (d1.tipo !== "enviar" || d2.tipo !== "enviar") throw new Error("deveria enviar");
  const c = d1.corpo as any;
  assertEquals(c.client_id, clientIdDerivado(H));
  assertEquals(c.client_id, (d2.corpo as any).client_id);
  assert(/^\d{1,20}\.\d{10}$/.test(c.client_id));
  assertEquals(c.events[0].params.session_id, undefined);
  assert(!temSessionId(c));
});

Deno.test("ga4: session_id sem client_id da sessão não é enviado", () => {
  const d = decidirGa4({ ...base, ga_client_id: null }, AGORA);
  if (d.tipo !== "enviar") throw new Error("deveria enviar");
  assertEquals((d.corpo as any).events[0].params.session_id, undefined);
});

Deno.test("ga4: sem e-mail usa o hash da transação; sem nada, ignora", () => {
  const r = { ...base, ga_client_id: null, email_hash: null };
  assertEquals(decidirGa4(r, AGORA).tipo, "ignorar");
  const d = decidirGa4(r, AGORA, "f".repeat(64));
  assertEquals(d.tipo, "enviar");
});

Deno.test("ga4: regras de status, idade e valor", () => {
  assertEquals(decidirGa4({ ...base, status: "pending" }, AGORA).tipo, "esperar");
  assertEquals(decidirGa4({ ...base, status: "refunded" }, AGORA).tipo, "ignorar");
  assertEquals(decidirGa4({ ...base, occurred_at: "2026-12-10T11:00:00Z" }, AGORA).tipo, "ignorar"); // > 72 h
  assertEquals(decidirGa4({ ...base, occurred_at: "2026-12-10T13:00:00Z" }, AGORA).tipo, "enviar"); // < 72 h
  assertEquals(decidirGa4({ ...base, value: null }, AGORA).tipo, "ignorar");
});

Deno.test("ga4: espera crescente entre tentativas", () => {
  assert(podeTentarGa4({ ga4_tentativas: 0, updated_at: base.updated_at }, AGORA));
  assert(podeTentarGa4({ ga4_tentativas: 1, updated_at: "2026-12-13T11:59:00Z" }, AGORA));
  assert(!podeTentarGa4({ ga4_tentativas: 2, updated_at: "2026-12-13T11:59:00Z" }, AGORA));
});

Deno.test("ga4: config exige measurement_id G- e api_secret", () => {
  Deno.env.delete("GA4_MEASUREMENT_ID");
  Deno.env.delete("GA4_API_SECRET");
  assertEquals(ga4Config(), null);
  Deno.env.set("GA4_MEASUREMENT_ID", "UA-123");
  Deno.env.set("GA4_API_SECRET", "s3cr3t");
  assertEquals(ga4Config(), null);
  Deno.env.set("GA4_MEASUREMENT_ID", "G-LHH17LDG52");
  assertEquals(ga4Config(), { measurementId: "G-LHH17LDG52", apiSecret: "s3cr3t" });
  Deno.env.delete("GA4_MEASUREMENT_ID");
  Deno.env.delete("GA4_API_SECRET");
});

Deno.test("ga4: URL de envio e de validação; corpo JSON", async () => {
  const urls: string[] = [];
  let corpo = "";
  const fake = ((url: string, init: RequestInit) => {
    urls.push(url);
    corpo = String(init.body);
    return Promise.resolve(new Response(JSON.stringify({ validationMessages: [] }), { status: 200 }));
  }) as unknown as typeof fetch;
  const cfg = { measurementId: "G-LHH17LDG52", apiSecret: "abc" };
  await enviarGa4(cfg, { client_id: "1.2", events: [] }, false, fake);
  const r = await enviarGa4(cfg, { client_id: "1.2", events: [] }, true, fake);
  assertEquals(urls[0], "https://www.google-analytics.com/mp/collect?measurement_id=G-LHH17LDG52&api_secret=abc");
  assertEquals(urls[1], "https://www.google-analytics.com/debug/mp/collect?measurement_id=G-LHH17LDG52&api_secret=abc");
  assertEquals(JSON.parse(corpo).client_id, "1.2");
  assertEquals(r.json, { validationMessages: [] });
});

Deno.test("validação: session_id do GA4 só número positivo", () => {
  assertEquals(gaSessionId("1797050000"), "1797050000");
  assertEquals(gaSessionId("0"), null);
  assertEquals(gaSessionId("s1797050000"), null);
  assertEquals(gaSessionId(1797050000), null); // vem como texto do navegador
});
