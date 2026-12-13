-- Fase 5: painel (aprovado pelo usuário em 2026-12-13: app Next.js ~/dev/painel-atribuicao + gasto da Meta via token).
-- 1) tracking.meta_ad_spend: gasto diário por anúncio (Marketing API v27.0, /act_{id}/insights, level=ad, time_increment=1).
--    Datas no fuso da conta de anúncios (doc da Meta). Valores mudam até 28 dias depois: a sync reescreve a janela.
-- 2) tracking.painel_acesso: e-mails que podem ver o painel (login do Supabase Auth do CENTRAL).
-- 3) Funções public.painel_*: security definer, só leitura, só agregados e IDs (sem PII). Executáveis só por
--    `authenticated` e só retornam dados se o e-mail do login estiver em painel_acesso. O schema tracking continua fechado.

create table if not exists tracking.meta_ad_spend (
  account_id    text not null check (account_id ~ '^\d{5,25}$'),
  date          date not null,
  campaign_id   text,
  campaign_name text check (char_length(campaign_name) <= 500),
  adset_id      text,
  adset_name    text check (char_length(adset_name) <= 500),
  ad_id         text not null check (ad_id ~ '^\d{5,25}$'),
  ad_name       text check (char_length(ad_name) <= 500),
  spend         numeric(14,2) not null default 0,
  impressions   bigint not null default 0,
  clicks        bigint not null default 0,
  currency      text check (currency ~ '^[A-Z]{3}$'),
  updated_at    timestamptz not null default now(),
  primary key (account_id, date, ad_id)
);
create index if not exists meta_ad_spend_date_idx on tracking.meta_ad_spend (date);
create index if not exists meta_ad_spend_campaign_idx on tracking.meta_ad_spend (campaign_id, date);
alter table tracking.meta_ad_spend enable row level security;
revoke all on tracking.meta_ad_spend from anon, authenticated;

create table if not exists tracking.painel_acesso (
  email      text primary key check (email = lower(email) and email ~ '^[^@\s]+@[^@\s]+$'),
  created_at timestamptz not null default now()
);
alter table tracking.painel_acesso enable row level security;
revoke all on tracking.painel_acesso from anon, authenticated;

-- Quem está logado pode ver o painel?
create or replace function tracking.painel_autorizado() returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from tracking.painel_acesso a
    where a.email = lower(coalesce(auth.jwt() ->> 'email', ''))
  );
$$;
revoke all on function tracking.painel_autorizado() from public, anon, authenticated;

-- Vendas por dia (fuso de São Paulo, o mesmo da conta de anúncios).
create or replace view tracking.painel_vendas as
select
  (e.occurred_at at time zone 'America/Sao_Paulo')::date as dia,
  e.status,
  coalesce(e.value, 0) as valor,
  e.product_id,
  e.product_name,
  e.meta_campaign_id,
  e.meta_adset_id,
  e.meta_ad_id,
  e.atribuicao,
  e.fbp is not null as tem_fbp,
  e.client_ip is not null as tem_ip,
  e.ga_session_id is not null as tem_ga_sessao,
  e.capi_status,
  e.ga4_status
from tracking.tracking_events e
where e.platform = 'hotmart';
revoke all on tracking.painel_vendas from anon, authenticated;

create or replace function tracking.painel_checar() returns void
language plpgsql stable security definer set search_path = ''
as $$
begin
  if not tracking.painel_autorizado() then
    raise exception 'sem acesso ao painel' using errcode = '42501';
  end if;
end;
$$;
revoke all on function tracking.painel_checar() from public, anon, authenticated;

-- Resumo do período.
create or replace function public.painel_resumo(de date, ate date)
returns table (
  vendas bigint, faturamento numeric, ticket_medio numeric,
  pendentes bigint, pendentes_valor numeric,
  reembolsos bigint, reembolsos_valor numeric, chargebacks bigint,
  gasto numeric, roas numeric, cpa numeric
)
language plpgsql stable security definer set search_path = ''
as $$
#variable_conflict use_column
begin
  perform tracking.painel_checar();
  return query
  with v as (select * from tracking.painel_vendas where dia between de and ate),
       g as (select coalesce(sum(spend), 0) gasto from tracking.meta_ad_spend where date between de and ate)
  select
    count(*) filter (where v.status in ('approved','completed')),
    coalesce(sum(v.valor) filter (where v.status in ('approved','completed')), 0),
    round(avg(v.valor) filter (where v.status in ('approved','completed')), 2),
    count(*) filter (where v.status = 'pending'),
    coalesce(sum(v.valor) filter (where v.status = 'pending'), 0),
    count(*) filter (where v.status = 'refunded'),
    coalesce(sum(v.valor) filter (where v.status = 'refunded'), 0),
    count(*) filter (where v.status = 'chargeback'),
    (select g.gasto from g),
    round(coalesce(sum(v.valor) filter (where v.status in ('approved','completed')), 0) / nullif((select g.gasto from g), 0), 2),
    round((select g.gasto from g) / nullif(count(*) filter (where v.status in ('approved','completed')), 0), 2)
  from v;
end;
$$;

-- Série diária: vendas, faturamento e gasto.
create or replace function public.painel_diario(de date, ate date)
returns table (dia date, vendas bigint, faturamento numeric, gasto numeric)
language plpgsql stable security definer set search_path = ''
as $$
#variable_conflict use_column
begin
  perform tracking.painel_checar();
  return query
  select d::date,
    (select count(*) from tracking.painel_vendas v where v.dia = d::date and v.status in ('approved','completed')),
    (select coalesce(sum(v.valor), 0) from tracking.painel_vendas v where v.dia = d::date and v.status in ('approved','completed')),
    (select coalesce(sum(s.spend), 0) from tracking.meta_ad_spend s where s.date = d::date)
  from generate_series(de, ate, interval '1 day') d
  order by 1;
end;
$$;

-- Por campanha / conjunto / anúncio (nivel = 'campanha' | 'conjunto' | 'anuncio').
-- Vendas casadas pelo ID do sck; nome vem do gasto. Linha com id nulo = vendas sem campanha da Meta.
create or replace function public.painel_por_nivel(de date, ate date, nivel text default 'campanha')
returns table (id text, nome text, campanha text, gasto numeric, impressoes bigint, cliques bigint,
               vendas bigint, faturamento numeric, roas numeric, cpa numeric)
language plpgsql stable security definer set search_path = ''
as $$
#variable_conflict use_column
begin
  perform tracking.painel_checar();
  if nivel not in ('campanha','conjunto','anuncio') then
    raise exception 'nivel inválido' using errcode = '22023';
  end if;
  return query
  with g as (
    select case nivel when 'campanha' then s.campaign_id when 'conjunto' then s.adset_id else s.ad_id end as id,
           max(case nivel when 'campanha' then s.campaign_name when 'conjunto' then s.adset_name else s.ad_name end) as nome,
           max(s.campaign_name) as campanha,
           sum(s.spend) gasto, sum(s.impressions)::bigint impressoes, sum(s.clicks)::bigint cliques
    from tracking.meta_ad_spend s where s.date between de and ate
    group by 1
  ), v as (
    select case nivel when 'campanha' then p.meta_campaign_id when 'conjunto' then p.meta_adset_id else p.meta_ad_id end as id,
           count(*) vendas, sum(p.valor) faturamento
    from tracking.painel_vendas p
    where p.dia between de and ate and p.status in ('approved','completed')
    group by 1
  ), nomes as (  -- nome de quem vendeu fora do período de gasto
    select distinct on (x.id) x.id, x.nome, x.campanha from (
      select case nivel when 'campanha' then s.campaign_id when 'conjunto' then s.adset_id else s.ad_id end as id,
             case nivel when 'campanha' then s.campaign_name when 'conjunto' then s.adset_name else s.ad_name end as nome,
             s.campaign_name as campanha, s.date
      from tracking.meta_ad_spend s) x
    order by x.id, x.date desc
  )
  select coalesce(g.id, v.id), coalesce(g.nome, n.nome), coalesce(g.campanha, n.campanha),
         coalesce(g.gasto, 0), coalesce(g.impressoes, 0), coalesce(g.cliques, 0),
         coalesce(v.vendas, 0), coalesce(v.faturamento, 0),
         round(coalesce(v.faturamento, 0) / nullif(g.gasto, 0), 2),
         round(g.gasto / nullif(v.vendas, 0), 2)
  from g full join v on v.id = g.id
  left join nomes n on n.id = coalesce(g.id, v.id)
  order by coalesce(v.faturamento, 0) desc, coalesce(g.gasto, 0) desc;
end;
$$;

-- Por produto.
create or replace function public.painel_produtos(de date, ate date)
returns table (produto text, vendas bigint, faturamento numeric)
language plpgsql stable security definer set search_path = ''
as $$
#variable_conflict use_column
begin
  perform tracking.painel_checar();
  return query
  select coalesce(max(v.product_name), 'Produto ' || coalesce(v.product_id, '?')), count(*), sum(v.valor)
  from tracking.painel_vendas v
  where v.dia between de and ate and v.status in ('approved','completed')
  group by v.product_id
  order by 3 desc;
end;
$$;

-- Saúde do tracking: ligação com a sessão, sinais e envios.
create or replace function public.painel_saude(de date, ate date)
returns table (
  vendas bigint, com_sessao bigint, sem_src bigint, src_sem_sessao bigint, com_campanha_meta bigint,
  com_fbp bigint, com_ip bigint, com_ga_sessao bigint,
  capi_enviado bigint, capi_pendente bigint, capi_erro bigint, capi_ignorado bigint,
  ga4_enviado bigint, ga4_pendente bigint, ga4_erro bigint, ga4_ignorado bigint,
  ultimo_webhook timestamptz, ultima_sync_gasto timestamptz
)
language plpgsql stable security definer set search_path = ''
as $$
#variable_conflict use_column
begin
  perform tracking.painel_checar();
  return query
  with v as (select * from tracking.painel_vendas p where p.dia between de and ate and p.status in ('approved','completed'))
  select count(*),
    count(*) filter (where v.atribuicao = 'ok'),
    count(*) filter (where v.atribuicao = 'sem_src'),
    count(*) filter (where v.atribuicao = 'src_sem_sessao'),
    count(*) filter (where v.meta_campaign_id is not null),
    count(*) filter (where v.tem_fbp), count(*) filter (where v.tem_ip), count(*) filter (where v.tem_ga_sessao),
    count(*) filter (where v.capi_status = 'enviado'), count(*) filter (where v.capi_status = 'pendente'),
    count(*) filter (where v.capi_status = 'erro'), count(*) filter (where v.capi_status = 'ignorado'),
    count(*) filter (where v.ga4_status = 'enviado'), count(*) filter (where v.ga4_status = 'pendente'),
    count(*) filter (where v.ga4_status = 'erro'), count(*) filter (where v.ga4_status = 'ignorado'),
    (select max(w.received_at) from tracking.webhook_inbox w),
    (select max(s.updated_at) from tracking.meta_ad_spend s)
  from v;
end;
$$;

-- Últimas falhas de envio (só IDs da transação e motivo, sem PII).
create or replace function public.painel_falhas(limite int default 20)
returns table (transaction_id text, quando timestamptz, status text, destino text, motivo text)
language plpgsql stable security definer set search_path = ''
as $$
#variable_conflict use_column
begin
  perform tracking.painel_checar();
  return query
  select * from (
    select e.transaction_id, e.occurred_at, e.status, 'Meta'::text, left(coalesce(e.ultimo_erro, e.capi_status), 200)
    from tracking.tracking_events e where e.capi_status = 'erro'
    union all
    select e.transaction_id, e.occurred_at, e.status, 'GA4'::text, left(coalesce(e.ga4_ultimo_erro, e.ga4_status), 200)
    from tracking.tracking_events e where e.ga4_status = 'erro'
  ) f
  order by 2 desc
  limit least(greatest(limite, 1), 100);
end;
$$;

-- Permissões: só usuário logado chama; a checagem de e-mail é dentro de cada função.
do $$
declare f text;
begin
  foreach f in array array[
    'public.painel_resumo(date,date)', 'public.painel_diario(date,date)',
    'public.painel_por_nivel(date,date,text)', 'public.painel_produtos(date,date)',
    'public.painel_saude(date,date)', 'public.painel_falhas(int)'
  ] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;

-- Agendamento (aplicado quando o token META_ADS_TOKEN existir): de hora em hora os últimos 3 dias;
-- uma vez por dia (06:20 BRT) os últimos 28 dias, prazo em que a Meta ainda ajusta os números.
-- select cron.schedule('tracking-meta-gasto-hora', '17 * * * *', $$select net.http_post(
--   url := 'https://kcpbemdzalwzvdjgpjlg.supabase.co/functions/v1/meta-insights-sync',
--   headers := jsonb_build_object('Content-Type','application/json','Authorization','Bearer <SUPABASE_ANON_KEY>'),
--   body := '{"dias":3}'::jsonb, timeout_milliseconds := 60000)$$);
-- select cron.schedule('tracking-meta-gasto-dia', '20 9 * * *', $$select net.http_post(
--   url := 'https://kcpbemdzalwzvdjgpjlg.supabase.co/functions/v1/meta-insights-sync',
--   headers := jsonb_build_object('Content-Type','application/json','Authorization','Bearer <SUPABASE_ANON_KEY>'),
--   body := '{"dias":28}'::jsonb, timeout_milliseconds := 120000)$$);
