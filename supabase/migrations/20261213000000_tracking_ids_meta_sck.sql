-- Captura das vendas sem sessão (2026-12-13, aprovada pelo usuário): IDs do anúncio vindos do sck.
-- Os anúncios usam sck=fb|{{campaign.id}}|{{adset.id}}|{{ad.id}}|{{placement}}.
alter table tracking.tracking_events
  add column if not exists sck_raw text,
  add column if not exists meta_campaign_id text,
  add column if not exists meta_adset_id text,
  add column if not exists meta_ad_id text,
  add column if not exists meta_placement text;

create index if not exists tracking_events_meta_campaign_idx on tracking.tracking_events (meta_campaign_id);
