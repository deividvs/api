-- Fase 7a: funil do Meta Ads por anúncio/dia (Marketing API v27.0, /act_{id}/insights, level=ad).
-- Campos: inline_link_clicks; actions (list<AdsActionStats>): landing_page_view, checkout e compra;
-- video_p75_watched_actions. Ações na janela padrão da conta ("default" = 7d_click + 1d_view).
-- Checkout e compra: um só tipo por linha (omni_* se vier, senão offsite_conversion.fb_pixel_*), sem somar os dois.
alter table tracking.meta_ad_spend
  add column if not exists link_clicks   bigint not null default 0,
  add column if not exists page_views    bigint not null default 0,
  add column if not exists checkouts     bigint not null default 0,
  add column if not exists compras_pixel bigint not null default 0,
  add column if not exists video_p75     bigint not null default 0;
