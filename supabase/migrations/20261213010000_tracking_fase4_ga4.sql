-- Fase 4: GA4 Measurement Protocol (aprovada pelo usuário em 2026-12-13).
-- session_id do GA4 (para a compra herdar a origem da visita) e reenvio próprio do GA4.
alter table tracking.sessions
  add column if not exists ga_session_id text check (ga_session_id ~ '^\d{1,20}$');

alter table tracking.tracking_events
  add column if not exists ga_session_id text check (ga_session_id ~ '^\d{1,20}$'),
  add column if not exists product_name text check (char_length(product_name) <= 100),
  add column if not exists ga4_tentativas integer not null default 0,
  add column if not exists ga4_ultimo_erro text;

-- Reenvio para o GA4 a cada minuto (aplicado na CENTRAL em 2026-12-13): mesma chave anon do tracking-send-capi.
select cron.schedule(
  'tracking-send-ga4',
  '* * * * *',
  $$select net.http_post(
      url := 'https://kcpbemdzalwzvdjgpjlg.supabase.co/functions/v1/send-ga4',
      headers := jsonb_build_object('Content-Type','application/json','Authorization','Bearer <SUPABASE_ANON_KEY>'),
      body := '{}'::jsonb,
      timeout_milliseconds := 30000
  )$$
);
-- Para desligar: select cron.unschedule('tracking-send-ga4');
