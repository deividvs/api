// deno test --allow-env supabase/functions/_shared/  — sem rede: o fetch da Meta é simulado.
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import { buscarConta, janela, metaAdsConfig, normalizar, urlInsights } from "./meta_insights.ts";

const LINHA = {
  account_id: "493467099297778", account_currency: "brl", campaign_id: "120229070349610164",
  campaign_name: "[CP63] TRI", adset_id: "120229070349610165", adset_name: "Conjunto", ad_id: "120229070349610166",
  ad_name: "Anúncio 1", spend: "123.456", impressions: "1000", clicks: "25", date_start: "2026-12-12", date_stop: "2026-12-12",
};

Deno.test("meta: normaliza linha (spend texto -> número com 2 casas, moeda maiúscula)", () => {
  const l = normalizar(LINHA)!;
  assertEquals(l.spend, 123.46);
  assertEquals(l.impressions, 1000);
  assertEquals(l.currency, "BRL");
  assertEquals(l.date, "2026-12-12");
  assertEquals(l.campaign_name, "[CP63] TRI");
});

Deno.test("meta: descarta linha sem anúncio ou com id/data inválidos", () => {
  assertEquals(normalizar({ ...LINHA, ad_id: undefined }), null);
  assertEquals(normalizar({ ...LINHA, account_id: "act_x" }), null);
  assertEquals(normalizar({ ...LINHA, date_start: "12/12/2026" }), null);
  assertEquals(normalizar({ ...LINHA, spend: "-5" })!.spend, 0);
});

Deno.test("meta: janela em datas de São Paulo, limitada a 1..90 dias", () => {
  const agora = new Date("2026-12-13T02:00:00Z"); // 12/12 23h em SP
  assertEquals(janela(1, agora), { desde: "2026-12-12", ate: "2026-12-12" });
  assertEquals(janela(3, agora), { desde: "2026-12-10", ate: "2026-12-12" });
  assertEquals(janela(500, agora).desde, "2026-09-14");
});

Deno.test("meta: config lê contas (com ou sem act_) e cai no token da CAPI", () => {
  Deno.env.delete("META_ADS_TOKEN");
  Deno.env.set("META_CAPI_TOKEN", "tok");
  Deno.env.set("META_AD_ACCOUNT_IDS", "act_493467099297778, 8571584806199942,lixo");
  assertEquals(metaAdsConfig(), { token: "tok", contas: ["493467099297778", "8571584806199942"], version: "v27.0" });
  Deno.env.delete("META_AD_ACCOUNT_IDS");
  assertEquals(metaAdsConfig(), null);
  Deno.env.delete("META_CAPI_TOKEN");
});

Deno.test("meta: URL de insights com level=ad e time_increment=1", () => {
  const u = new URL(urlInsights({ token: "t", contas: [], version: "v27.0" }, "493467099297778", "2026-12-10", "2026-12-12"));
  assertEquals(u.pathname, "/v27.0/act_493467099297778/insights");
  assertEquals(u.searchParams.get("level"), "ad");
  assertEquals(u.searchParams.get("time_increment"), "1");
  assertEquals(JSON.parse(u.searchParams.get("time_range")!), { since: "2026-12-10", until: "2026-12-12" });
});

Deno.test("meta: segue paginação e junta as páginas", async () => {
  const cfg = { token: "SEGREDO", contas: ["493467099297778"], version: "v27.0" };
  let chamadas = 0;
  const fake = ((url: string) => {
    chamadas++;
    const corpo = chamadas === 1
      ? { data: [LINHA], paging: { next: "https://graph.facebook.com/v27.0/next?after=x" } }
      : { data: [{ ...LINHA, ad_id: "120229070349610167" }, { lixo: 1 }] };
    assert(url.startsWith("https://graph.facebook.com/"));
    return Promise.resolve(new Response(JSON.stringify(corpo), { status: 200 }));
  }) as unknown as typeof fetch;
  const r = await buscarConta(cfg, "493467099297778", "2026-12-12", "2026-12-12", fake);
  assertEquals(chamadas, 2);
  assertEquals(r.linhas.length, 2);
  assertEquals(r.descartadas, 1);
});

Deno.test("meta: erro da API vira exceção sem o token", async () => {
  const cfg = { token: "SEGREDO", contas: ["493467099297778"], version: "v27.0" };
  const fake = (() => Promise.resolve(new Response(JSON.stringify({ error: { code: 200, message: "Requires ads_read" } }), { status: 403 }))) as unknown as typeof fetch;
  const e = await assertRejects(() => buscarConta(cfg, "493467099297778", "2026-12-12", "2026-12-12", fake));
  assert(!(e as Error).message.includes("SEGREDO"));
  assert((e as Error).message.includes("code 200"));
});
