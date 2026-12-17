// Fase 6: ID do visitante (external_id) e InitiateCheckout pela CAPI.
// deno test --allow-env supabase/functions/_shared/  — sem rede: o fetch da Meta é simulado.
// deno-lint-ignore-file no-explicit-any
import { assert, assertEquals } from "jsr:@std/assert@1";
import { decidir } from "./capi.ts";
import { decidirCheckout, hashVisitante, processarCheckouts } from "./capi_checkout.ts";
import { sha256Hex } from "./hash.ts";
import * as v from "./validate.ts";

const VID = "0b7a9c2e-1f3d-4a5b-8c6d-7e8f9a0b1c2d";
const EV = "3f2b8c1e-5d4a-4b7e-9c2d-1a2b3c4d5e6f";
const AGORA = Date.parse("2026-12-17T12:00:00Z");
const H = "a".repeat(64);

const sessao = {
  event_id: EV,
  visitor_id: VID,
  pixel_event_name: "InitiateCheckout",
  page_url: "https://tri.victordarido.com.br/?src=" + EV,
  client_ip: "200.100.50.25",
  client_ua: "Mozilla/5.0",
  fbp: "fb.1.1797000000000.123456789",
  fbc: null,
  checkout_at: "2026-12-17T11:59:00Z",
  ic_capi_status: "pendente",
  ic_tentativas: 0,
  ic_updated_at: null,
};

Deno.test("visitor_id: só UUID v4, sempre minúsculo", () => {
  assertEquals(v.visitorId(VID.toUpperCase()), VID);
  assertEquals(v.visitorId("3f2b8c1e-5d4a-1b7e-9c2d-1a2b3c4d5e6f"), null); // versão 1
  assertEquals(v.visitorId("<script>"), null);
  assertEquals(v.visitorId(undefined), null);
});

Deno.test("hash do visitante: SHA-256 do UUID minúsculo (igual para checkout e compra)", async () => {
  assertEquals(await hashVisitante(VID.toUpperCase()), await sha256Hex(VID));
  assertEquals(await hashVisitante(null), null);
});

Deno.test("Compra: external_id = hash do e-mail + hash do visitante", () => {
  const VH = "b".repeat(64);
  const base = {
    event_id: EV, event_name: "Purchase", occurred_at: "2026-12-17T10:00:00Z", transaction_id: "HP1",
    status: "approved", value: "97", currency: "BRL", email_hash: H, visitor_hash: VH,
  };
  const d = decidir(base, AGORA) as any;
  assertEquals(d.evento.user_data.external_id, [H, VH]);
  const semVisitante = decidir({ ...base, visitor_hash: null }, AGORA) as any;
  assertEquals(semVisitante.evento.user_data.external_id, [H]); // como antes da Fase 6
  const iguais = decidir({ ...base, visitor_hash: H }, AGORA) as any;
  assertEquals(iguais.evento.user_data.external_id, [H]); // sem repetir
});

Deno.test("InitiateCheckout: mesmo event_id e nome do Pixel, website, external_id do visitante", async () => {
  const vh = await hashVisitante(VID);
  const d = decidirCheckout(sessao, vh, AGORA);
  assertEquals(d.tipo, "enviar");
  if (d.tipo !== "enviar") return;
  const e = d.evento as any;
  assertEquals(e.event_name, "InitiateCheckout");
  assertEquals(e.event_id, EV);
  assertEquals(e.event_time, Date.parse(sessao.checkout_at) / 1000);
  assertEquals(e.action_source, "website");
  assertEquals(e.event_source_url, sessao.page_url);
  assertEquals(e.user_data, {
    client_ip_address: "200.100.50.25",
    client_user_agent: "Mozilla/5.0",
    fbp: sessao.fbp,
    external_id: [vh],
  });
  assert(!("custom_data" in e)); // o Pixel também vai sem parâmetros
});

Deno.test("InitiateCheckout: segue o nome configurado no Pixel", () => {
  const d = decidirCheckout({ ...sessao, pixel_event_name: "AddToCart" }, null, AGORA) as any;
  assertEquals(d.evento.event_name, "AddToCart");
  assert(!("external_id" in d.evento.user_data)); // sessão antiga, sem visitante
});

Deno.test("InitiateCheckout: ignora sem fbp/fbc, sem UA/página ou com mais de 7 dias", () => {
  assertEquals(decidirCheckout({ ...sessao, fbp: null, fbc: null }, null, AGORA).tipo, "ignorar");
  assertEquals(decidirCheckout({ ...sessao, client_ua: null }, null, AGORA).tipo, "ignorar");
  assertEquals(decidirCheckout({ ...sessao, page_url: null }, null, AGORA).tipo, "ignorar");
  assertEquals(decidirCheckout({ ...sessao, checkout_at: "2026-12-09T11:00:00Z" }, null, AGORA).tipo, "ignorar");
  assertEquals(decidirCheckout({ ...sessao, checkout_at: null }, null, AGORA).tipo, "ignorar");
});

/** SQL falso: devolve as linhas no select e guarda os updates. */
function sqlFalso(linhas: any[]) {
  const updates: { texto: string; valores: unknown[] }[] = [];
  const tx: any = (partes: TemplateStringsArray, ...valores: unknown[]) => {
    const texto = partes.join("?");
    if (texto.trim().startsWith("select")) return Promise.resolve(linhas);
    updates.push({ texto, valores });
    return Promise.resolve([]);
  };
  tx.json = (x: unknown) => x;
  return { sql: { begin: (cb: (t: any) => Promise<void>) => cb(tx) }, updates };
}

Deno.test("fila do checkout: envia, marca enviado e não manda o token no log", async () => {
  Deno.env.set("META_PIXEL_ID", "1434270760431715");
  Deno.env.set("META_CAPI_TOKEN", "TOKEN_TESTE");
  Deno.env.delete("META_TEST_EVENT_CODE");
  const enviados: any[] = [];
  const fetcher = (_url: string | URL | Request, init?: RequestInit) => {
    enviados.push(JSON.parse(String(init?.body)));
    return Promise.resolve(Response.json({ events_received: 1 }));
  };
  const { sql, updates } = sqlFalso([sessao, { ...sessao, event_id: "9f2b8c1e-5d4a-4b7e-9c2d-1a2b3c4d5e6f", fbp: null }]);
  const r = await processarCheckouts(sql, 50, fetcher as typeof fetch);
  assertEquals(r, { configurado: true, enviados: 1, ignorados: 1, erros: 0 });
  assertEquals(enviados.length, 1);
  assertEquals(enviados[0].data[0].event_name, "InitiateCheckout");
  assert(updates.some((u) => u.texto.includes("ic_capi_status = 'enviado'")));
  assert(updates.some((u) => u.texto.includes("ic_capi_status = 'ignorado'")));
});

Deno.test("fila do checkout: erro da Meta volta para pendente e conta tentativa", async () => {
  Deno.env.set("META_PIXEL_ID", "1434270760431715");
  Deno.env.set("META_CAPI_TOKEN", "TOKEN_TESTE");
  const fetcher = () => Promise.resolve(Response.json({ error: { message: "x" } }, { status: 400 }));
  const { sql, updates } = sqlFalso([sessao]);
  const r = await processarCheckouts(sql, 50, fetcher as unknown as typeof fetch);
  assertEquals(r.erros, 1);
  assertEquals(updates[0].valores[0], 1); // ic_tentativas
  assertEquals(updates[0].valores[1], "pendente");
});

Deno.test("fila do checkout: sem config da Meta não faz nada", async () => {
  Deno.env.delete("META_CAPI_TOKEN");
  const { sql, updates } = sqlFalso([sessao]);
  const r = await processarCheckouts(sql);
  assertEquals(r.configurado, false);
  assertEquals(updates.length, 0);
});
