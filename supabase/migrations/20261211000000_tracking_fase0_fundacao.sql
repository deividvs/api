-- Fase 0: fundação do tracking server-side (CAPI + GA4).
-- Três tabelas no schema `tracking` do projeto CENTRAL:
--   sessions        -> o que a página captura (chave: event_id gerado no browser)
--   webhook_inbox   -> cada entrega de webhook, SEM dados pessoais (idempotente por entrega)
--   tracking_events -> uma linha por venda (idempotente por plataforma + transação)
-- Segurança: RLS ligado e sem policies; anon/authenticated sem acesso.
-- Só as Edge Functions (conexão do servidor) leem e gravam. Schema não exposto na API REST.

create schema if not exists tracking;
comment on schema tracking is 'Tracking server-side: sessões da página, inbox de webhooks e vendas enviadas para Meta CAPI e GA4.';

revoke all on schema tracking from public, anon, authenticated;
grant usage on schema tracking to service_role;

-- ---------------------------------------------------------------------------
-- updated_at automático
create or replace function tracking.set_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

-- ---------------------------------------------------------------------------
-- 1) Sessões capturadas na página
create table tracking.sessions (
  event_id          uuid primary key,
  created_at        timestamptz not null default now(),
  pixel_event_name  text check (char_length(pixel_event_name) <= 64),
  page_url          text check (char_length(page_url) <= 2048),
  referrer          text check (char_length(referrer) <= 2048),
  fbp               text check (char_length(fbp) <= 255),
  fbc               text check (char_length(fbc) <= 512),
  ga_client_id      text check (char_length(ga_client_id) <= 128),
  client_ip         inet,
  client_ua         text check (char_length(client_ua) <= 1024),
  utm_source        text check (char_length(utm_source) <= 500),
  utm_medium        text check (char_length(utm_medium) <= 500),
  utm_campaign      text check (char_length(utm_campaign) <= 500),
  utm_content       text check (char_length(utm_content) <= 500),
  utm_term          text check (char_length(utm_term) <= 500)
);
comment on table tracking.sessions is 'Dados do browser (fbp, fbc, _ga, IP, UA, UTMs crus) gravados pela página junto do event_id. O webhook não traz IP/UA do comprador, por isso vêm daqui.';
create index sessions_created_at_idx on tracking.sessions (created_at desc);

-- ---------------------------------------------------------------------------
-- 2) Inbox de webhooks (payload sem PII)
create table tracking.webhook_inbox (
  id                bigint generated always as identity primary key,
  platform          text not null check (platform in ('hotmart', 'kiwify', 'eduzz', 'shopify')),
  delivery_id       text not null check (char_length(delivery_id) between 1 and 255),
  event_type        text not null check (char_length(event_type) <= 100),
  transaction_id    text check (char_length(transaction_id) <= 255),
  payload_redacted  jsonb not null,
  received_at       timestamptz not null default now(),
  processed_at      timestamptz,
  process_error     text,
  unique (platform, delivery_id)
);
comment on table tracking.webhook_inbox is 'Toda entrega de webhook, idempotente por (platform, delivery_id). Payload gravado sem email, telefone, documento, nome e endereço.';
create index webhook_inbox_tx_idx on tracking.webhook_inbox (platform, transaction_id);
create index webhook_inbox_received_idx on tracking.webhook_inbox (received_at desc);

-- ---------------------------------------------------------------------------
-- 3) Vendas (uma linha por transação)
create table tracking.tracking_events (
  id                 uuid primary key default gen_random_uuid(),
  event_id           uuid,
  event_id_origem    text check (event_id_origem in ('src', 'gerado_servidor')),
  event_name         text not null default 'Purchase' check (char_length(event_name) <= 64),
  occurred_at        timestamptz not null,
  platform           text not null check (platform in ('hotmart', 'kiwify', 'eduzz', 'shopify')),
  transaction_id     text not null check (char_length(transaction_id) between 1 and 255),
  product_id         text check (char_length(product_id) <= 255),
  status             text not null check (status in ('approved', 'completed', 'refunded', 'chargeback', 'canceled', 'disputed', 'expired', 'pending')),
  value              numeric(12, 2) check (value >= 0),
  currency           char(3) check (currency ~ '^[A-Z]{3}$'),

  -- PII só em hash SHA-256 (hex minúsculo) depois de normalizar
  email_hash         text check (email_hash   ~ '^[0-9a-f]{64}$'),
  phone_hash         text check (phone_hash   ~ '^[0-9a-f]{64}$'),
  fn_hash            text check (fn_hash      ~ '^[0-9a-f]{64}$'),
  ln_hash            text check (ln_hash      ~ '^[0-9a-f]{64}$'),
  ct_hash            text check (ct_hash      ~ '^[0-9a-f]{64}$'),
  st_hash            text check (st_hash      ~ '^[0-9a-f]{64}$'),
  zp_hash            text check (zp_hash      ~ '^[0-9a-f]{64}$'),
  country_hash       text check (country_hash ~ '^[0-9a-f]{64}$'),

  -- Sinais do browser (sem hash, como a Meta exige)
  fbp                text check (char_length(fbp) <= 255),
  fbc                text check (char_length(fbc) <= 512),
  client_ip          inet,
  client_ua          text check (char_length(client_ua) <= 1024),
  ga_client_id       text check (char_length(ga_client_id) <= 128),
  event_source_url   text check (char_length(event_source_url) <= 2048),

  -- UTMs crus (fonte de verdade) + quebra derivada best-effort
  utm_source         text check (char_length(utm_source) <= 500),
  utm_medium         text check (char_length(utm_medium) <= 500),
  utm_campaign       text check (char_length(utm_campaign) <= 500),
  utm_content        text check (char_length(utm_content) <= 500),
  utm_term           text check (char_length(utm_term) <= 500),
  campaign_name      text check (char_length(campaign_name) <= 500),
  adset_name         text check (char_length(adset_name) <= 500),
  ad_name            text check (char_length(ad_name) <= 500),
  utm_split_ambiguo  boolean,

  src_raw            text check (char_length(src_raw) <= 1024),
  atribuicao         text check (atribuicao in ('ok', 'sem_src', 'src_sem_sessao')),

  -- Envio
  capi_status        text not null default 'pendente' check (capi_status in ('pendente', 'enviado', 'erro', 'ignorado')),
  capi_sent_at       timestamptz,
  capi_response      jsonb,
  ga4_status         text not null default 'pendente' check (ga4_status in ('pendente', 'enviado', 'erro', 'ignorado')),
  ga4_sent_at        timestamptz,
  ga4_response       jsonb,
  dedup_ok           boolean,
  tentativas         integer not null default 0 check (tentativas >= 0),
  ultimo_erro        text,

  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),

  unique (platform, transaction_id)
);
comment on table tracking.tracking_events is 'Uma linha por venda. Reembolso/chargeback atualizam status. dedup_ok = event_id veio do browser e a CAPI aceitou (confirmação final é no Test Events da Meta).';
comment on column tracking.tracking_events.utm_content is 'Cru: adset.name + "_" + ad.name. Split é ambíguo; adset_name/ad_name são derivados.';

create index tracking_events_event_id_idx    on tracking.tracking_events (event_id);
create index tracking_events_occurred_idx    on tracking.tracking_events (occurred_at desc);
create index tracking_events_campaign_idx    on tracking.tracking_events (utm_campaign);
create index tracking_events_atribuicao_idx  on tracking.tracking_events (atribuicao);
create index tracking_events_capi_status_idx on tracking.tracking_events (capi_status) where capi_status <> 'enviado';

create trigger tracking_events_updated_at
  before update on tracking.tracking_events
  for each row execute function tracking.set_updated_at();

-- ---------------------------------------------------------------------------
-- RLS ligado em tudo, sem policies (nega tudo para anon/authenticated)
alter table tracking.sessions        enable row level security;
alter table tracking.webhook_inbox   enable row level security;
alter table tracking.tracking_events enable row level security;

revoke all on all tables    in schema tracking from public, anon, authenticated;
revoke all on all sequences in schema tracking from public, anon, authenticated;
revoke all on all functions in schema tracking from public, anon, authenticated;
alter default privileges in schema tracking revoke all on tables    from public, anon, authenticated;
alter default privileges in schema tracking revoke all on sequences from public, anon, authenticated;
alter default privileges in schema tracking revoke all on functions from public, anon, authenticated;

grant all on all tables    in schema tracking to service_role;
grant all on all sequences in schema tracking to service_role;
