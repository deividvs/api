-- Fase 3: reenvio para a Meta CAPI a cada minuto (aplicada na CENTRAL em 2026-12-12, aprovada pelo usuário).
-- Usa a chave anon (pública por natureza): send-capi só processa vendas pendentes e é idempotente.
create extension if not exists pg_cron;
create extension if not exists pg_net;

select cron.schedule(
  'tracking-send-capi',
  '* * * * *',
  $$select net.http_post(
      url := 'https://kcpbemdzalwzvdjgpjlg.supabase.co/functions/v1/send-capi',
      headers := jsonb_build_object('Content-Type','application/json','Authorization','Bearer <SUPABASE_ANON_KEY>'),
      body := '{}'::jsonb,
      timeout_milliseconds := 30000
  )$$
);
-- Para desligar: select cron.unschedule('tracking-send-capi');
