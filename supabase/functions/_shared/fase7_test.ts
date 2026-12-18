// Fase 7a: funil do Meta (cliques no link, page views, checkouts, compras do pixel, vídeo 75%).
import { assertEquals } from "jsr:@std/assert@1";
import { acao, CAMPOS, normalizar } from "./meta_insights.ts";

const BASE = {
  account_id: "493467099297778", account_currency: "BRL", campaign_id: "120229070349610164",
  ad_id: "120229070349610166", spend: "10", impressions: "1000", clicks: "40", date_start: "2026-12-17",
};

Deno.test("fase7: pede os campos do funil", () => {
  for (const c of ["inline_link_clicks", "actions", "video_p75_watched_actions"]) assertEquals(CAMPOS.includes(c), true);
});

Deno.test("fase7: lê cliques no link, page views, checkout e compra (omni tem prioridade, sem somar)", () => {
  const l = normalizar({
    ...BASE,
    inline_link_clicks: "31",
    actions: [
      { action_type: "link_click", value: "31" },
      { action_type: "landing_page_view", value: "12" },
      { action_type: "offsite_conversion.fb_pixel_initiate_checkout", value: "5" },
      { action_type: "omni_initiated_checkout", value: "5" },
      { action_type: "offsite_conversion.fb_pixel_purchase", value: "2" },
      { action_type: "omni_purchase", value: "2" },
    ],
    video_p75_watched_actions: [{ action_type: "video_view", value: "88" }],
  })!;
  assertEquals([l.link_clicks, l.page_views, l.checkouts, l.compras_pixel, l.video_p75], [31, 12, 5, 2, 88]);
});

Deno.test("fase7: sem omni, usa o tipo do pixel", () => {
  const l = normalizar({ ...BASE, actions: [{ action_type: "offsite_conversion.fb_pixel_initiate_checkout", value: "3" }] })!;
  assertEquals(l.checkouts, 3);
});

Deno.test("fase7: sem actions (ou lixo) vira zero e não derruba a linha", () => {
  const l = normalizar({ ...BASE, actions: "x", video_p75_watched_actions: null, inline_link_clicks: "-2" })!;
  assertEquals([l.link_clicks, l.page_views, l.checkouts, l.compras_pixel, l.video_p75], [0, 0, 0, 0, 0]);
  assertEquals(acao([{ action_type: "landing_page_view", value: "abc" }], "landing_page_view"), 0);
});
