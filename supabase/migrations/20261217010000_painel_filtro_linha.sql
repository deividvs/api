-- 2026-12-17: painel com filtro por linha de produto (TRI, SGF) e atribuição das vendas pelo código da campanha.
--
-- 1) tracking.painel_linhas: cada linha tem os product_id da Hotmart (vendas) e um padrão no nome da campanha
--    (gasto). Convenção de nomes das campanhas: "[CPnn] [RI] ..." = TRI, "[CPnn] [SGF] ..." = SGF.
-- 2) As funções do painel ganham o parâmetro opcional `linha` (null = tudo, como antes).
-- 3) painel_vendas: quando a UTM traz o nome da campanha com outra variação (ex.: "[CP09] ... [PQ] [CKT] RMKT")
--    ou o nome veio no utm_source, a venda é ligada pelo código [CPnn], que é único por campanha.

create table if not exists tracking.painel_linhas (
  linha text primary key check (linha ~ '^[A-Z0-9]{2,10}$'),
  rotulo text not null,
  product_ids text[] not null,
  campanha_regex text not null,
  ordem int not null default 0
);
alter table tracking.painel_linhas enable row level security;
revoke all on tracking.painel_linhas from anon, authenticated;

insert into tracking.painel_linhas (linha, rotulo, product_ids, campanha_regex, ordem) values
  ('TRI', 'TRI', array['1969746'], '\[RI\]', 1),
  ('SGF', 'SGF', array['7384129'], '\[SGF\]', 2)
on conflict (linha) do nothing;

-- Filtro da linha: (null, null) quando linha é null; erro se a linha não existe.
create or replace function tracking.linha_filtro(p text, out product_ids text[], out campanha_regex text)
 language plpgsql stable security definer set search_path to ''
as $function$
begin
  if p is null then return; end if;
  select l.product_ids, l.campanha_regex into product_ids, campanha_regex from tracking.painel_linhas l where l.linha = p;
  if not found then raise exception 'linha inválida' using errcode = '22023'; end if;
end;
$function$;
revoke all on function tracking.linha_filtro(text) from public, anon, authenticated;

-- 3) View com o código [CPnn] como último recurso para achar a campanha.
CREATE OR REPLACE VIEW tracking.painel_vendas AS
WITH e0 AS MATERIALIZED (
  SELECT e.*,
    tracking.origem_de(e.atribuicao, e.src_raw, e.sck_raw) AS origem_propria,
    tracking.id_da_utm(e.utm_campaign) AS id_c, tracking.nome_da_utm(e.utm_campaign) AS nm_c,
    tracking.id_da_utm(e.utm_medium)   AS id_s, tracking.nome_da_utm(e.utm_medium)   AS nm_s,
    tracking.id_da_utm(e.utm_content)  AS id_a, tracking.nome_da_utm(e.utm_content)  AS nm_a,
    (e.src_raw ~ '^\d{10,25}$') AS src_numerico,
    substring(coalesce(e.utm_campaign, '') || ' ' || coalesce(e.utm_source, '') from '\[CP\d+\]') AS cod_c
  FROM tracking.tracking_events e WHERE e.platform = 'hotmart'
), base AS MATERIALIZED (
  SELECT b.*,
    COALESCE(b.meta_campaign_id,
      (SELECT s.campaign_id FROM tracking.meta_ad_spend s WHERE b.src_numerico AND s.campaign_id = b.src_raw LIMIT 1),
      b.id_c,
      (SELECT s.campaign_id FROM tracking.meta_ad_spend s WHERE s.campaign_name = b.nm_c ORDER BY s.date DESC LIMIT 1),
      (SELECT s.campaign_id FROM tracking.meta_ad_spend s
        WHERE b.cod_c IS NOT NULL AND left(s.campaign_name, length(b.cod_c) + 1) = b.cod_c || ' '
        ORDER BY s.date DESC LIMIT 1)) AS camp,
    COALESCE(b.meta_adset_id, b.id_s,
      (SELECT s.adset_id FROM tracking.meta_ad_spend s WHERE s.adset_name = b.nm_s ORDER BY s.date DESC LIMIT 1)) AS conj,
    COALESCE(b.meta_ad_id, b.id_a,
      (SELECT s.ad_id FROM tracking.meta_ad_spend s WHERE s.ad_name = b.nm_a ORDER BY s.date DESC LIMIT 1)) AS anuncio
  FROM e0 b
)
SELECT (b.occurred_at AT TIME ZONE 'America/Sao_Paulo')::date AS dia, b.status, COALESCE(b.value, 0::numeric) AS valor,
  b.product_id, b.product_name,
  COALESCE(b.camp, m.camp) AS meta_campaign_id, COALESCE(b.conj, m.conj) AS meta_adset_id, COALESCE(b.anuncio, m.anuncio) AS meta_ad_id,
  b.atribuicao, b.fbp IS NOT NULL AS tem_fbp, b.client_ip IS NOT NULL AS tem_ip, b.ga_session_id IS NOT NULL AS tem_ga_sessao,
  b.capi_status, b.ga4_status, COALESCE(m.origem_propria, b.origem_propria) AS origem,
  m.transaction_id IS NOT NULL AS origem_herdada, b.src_raw AS src
FROM base b
LEFT JOIN LATERAL (
  SELECT p.transaction_id, p.origem_propria, p.camp, p.conj, p.anuncio FROM base p
  WHERE b.origem_propria = 'checkout' AND b.email_hash IS NOT NULL AND p.email_hash = b.email_hash
    AND p.transaction_id IS DISTINCT FROM b.transaction_id
    AND p.origem_propria <> ALL (ARRAY['checkout','sem_origem','outro'])
    AND abs(EXTRACT(epoch FROM p.occurred_at - b.occurred_at)) <= 7200
  ORDER BY abs(EXTRACT(epoch FROM p.occurred_at - b.occurred_at)) LIMIT 1) m ON true;

-- 2) Funções com o parâmetro `linha`. A assinatura muda, então as antigas saem.
drop function if exists public.painel_resumo(date, date);
drop function if exists public.painel_diario(date, date);
drop function if exists public.painel_por_nivel(date, date, text);
drop function if exists public.painel_produtos(date, date);
drop function if exists public.painel_saude(date, date);
drop function if exists public.painel_origens(date, date);

create function public.painel_linhas()
 returns table(linha text, rotulo text)
 language plpgsql stable security definer set search_path to ''
as $function$
#variable_conflict use_column
begin
  perform tracking.painel_checar();
  return query select l.linha, l.rotulo from tracking.painel_linhas l order by l.ordem, l.linha;
end;
$function$;

create function public.painel_resumo(de date, ate date, linha text default null)
 returns table(vendas bigint, faturamento numeric, ticket_medio numeric, pendentes bigint, pendentes_valor numeric, reembolsos bigint, reembolsos_valor numeric, chargebacks bigint, gasto numeric, roas numeric, cpa numeric)
 language plpgsql stable security definer set search_path to ''
as $function$
#variable_conflict use_column
declare pids text[]; rx text;
begin
  perform tracking.painel_checar();
  select f.product_ids, f.campanha_regex into pids, rx from tracking.linha_filtro(linha) f;
  return query
  with v as (select * from tracking.painel_vendas p where p.dia between de and ate and (pids is null or p.product_id = any(pids))),
       g as (select coalesce(sum(s.spend), 0) gasto from tracking.meta_ad_spend s
             where s.date between de and ate and (rx is null or s.campaign_name ~ rx))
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
$function$;

create function public.painel_diario(de date, ate date, linha text default null)
 returns table(dia date, vendas bigint, faturamento numeric, gasto numeric)
 language plpgsql stable security definer set search_path to ''
as $function$
#variable_conflict use_column
declare pids text[]; rx text;
begin
  perform tracking.painel_checar();
  select f.product_ids, f.campanha_regex into pids, rx from tracking.linha_filtro(linha) f;
  return query
  select d::date, coalesce(v.vendas, 0)::bigint, coalesce(v.fat, 0)::numeric, coalesce(g.gasto, 0)::numeric
  from generate_series(de, ate, interval '1 day') d
  left join (select p.dia, count(*) vendas, sum(p.valor) fat from tracking.painel_vendas p
             where p.dia between de and ate and p.status in ('approved','completed')
               and (pids is null or p.product_id = any(pids)) group by p.dia) v on v.dia = d::date
  left join (select s.date, sum(s.spend) gasto from tracking.meta_ad_spend s
             where s.date between de and ate and (rx is null or s.campaign_name ~ rx) group by s.date) g on g.date = d::date
  order by 1;
end;
$function$;

create function public.painel_por_nivel(de date, ate date, nivel text default 'campanha', linha text default null)
 returns table(id text, nome text, campanha text, gasto numeric, impressoes bigint, cliques bigint, vendas bigint, faturamento numeric, roas numeric, cpa numeric)
 language plpgsql stable security definer set search_path to ''
as $function$
#variable_conflict use_column
declare pids text[]; rx text;
begin
  perform tracking.painel_checar();
  if nivel not in ('campanha','conjunto','anuncio') then
    raise exception 'nivel inválido' using errcode = '22023';
  end if;
  select f.product_ids, f.campanha_regex into pids, rx from tracking.linha_filtro(linha) f;
  return query
  with g as (
    select case nivel when 'campanha' then s.campaign_id when 'conjunto' then s.adset_id else s.ad_id end as id,
           max(case nivel when 'campanha' then s.campaign_name when 'conjunto' then s.adset_name else s.ad_name end) as nome,
           max(s.campaign_name) as campanha,
           sum(s.spend) gasto, sum(s.impressions)::bigint impressoes, sum(s.clicks)::bigint cliques
    from tracking.meta_ad_spend s where s.date between de and ate and (rx is null or s.campaign_name ~ rx)
    group by 1
  ), v as (
    select case nivel when 'campanha' then p.meta_campaign_id when 'conjunto' then p.meta_adset_id else p.meta_ad_id end as id,
           count(*) vendas, sum(p.valor) faturamento
    from tracking.painel_vendas p
    where p.dia between de and ate and p.status in ('approved','completed') and (pids is null or p.product_id = any(pids))
    group by 1
  ), nomes as (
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
$function$;

create function public.painel_produtos(de date, ate date, linha text default null)
 returns table(produto text, vendas bigint, faturamento numeric)
 language plpgsql stable security definer set search_path to ''
as $function$
#variable_conflict use_column
declare pids text[]; rx text;
begin
  perform tracking.painel_checar();
  select f.product_ids, f.campanha_regex into pids, rx from tracking.linha_filtro(linha) f;
  return query
  select coalesce(max(p.nome), max(v.product_name), 'Produto ' || coalesce(v.product_id, '?')), count(*), sum(v.valor)
  from tracking.painel_vendas v
  left join tracking.produtos p on p.product_id = v.product_id
  where v.dia between de and ate and v.status in ('approved','completed') and (pids is null or v.product_id = any(pids))
  group by v.product_id
  order by 3 desc;
end;
$function$;

create function public.painel_saude(de date, ate date, linha text default null)
 returns table(vendas bigint, com_sessao bigint, sem_src bigint, src_sem_sessao bigint, com_campanha_meta bigint, com_fbp bigint, com_ip bigint, com_ga_sessao bigint, capi_enviado bigint, capi_pendente bigint, capi_erro bigint, capi_ignorado bigint, ga4_enviado bigint, ga4_pendente bigint, ga4_erro bigint, ga4_ignorado bigint, ultimo_webhook timestamp with time zone, ultima_sync_gasto timestamp with time zone)
 language plpgsql stable security definer set search_path to ''
as $function$
#variable_conflict use_column
declare pids text[]; rx text;
begin
  perform tracking.painel_checar();
  select f.product_ids, f.campanha_regex into pids, rx from tracking.linha_filtro(linha) f;
  return query
  with v as (select * from tracking.painel_vendas p where p.dia between de and ate and p.status in ('approved','completed')
             and (pids is null or p.product_id = any(pids)))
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
$function$;

create function public.painel_origens(de date, ate date, linha text default null)
 returns table(origem text, vendas bigint, faturamento numeric, com_campanha bigint)
 language plpgsql stable security definer set search_path to ''
as $function$
#variable_conflict use_column
declare pids text[]; rx text;
begin
  perform tracking.painel_checar();
  select f.product_ids, f.campanha_regex into pids, rx from tracking.linha_filtro(linha) f;
  return query
  select case when v.origem = 'link' then 'link:' || left(v.src, 40) else v.origem end,
         count(*), sum(v.valor), count(*) filter (where v.meta_campaign_id is not null)
  from tracking.painel_vendas v
  where v.dia between de and ate and v.status in ('approved','completed') and (pids is null or v.product_id = any(pids))
  group by 1
  order by 2 desc;
end;
$function$;

revoke all on function public.painel_linhas() from public, anon;
revoke all on function public.painel_resumo(date, date, text) from public, anon;
revoke all on function public.painel_diario(date, date, text) from public, anon;
revoke all on function public.painel_por_nivel(date, date, text, text) from public, anon;
revoke all on function public.painel_produtos(date, date, text) from public, anon;
revoke all on function public.painel_saude(date, date, text) from public, anon;
revoke all on function public.painel_origens(date, date, text) from public, anon;
grant execute on function public.painel_linhas() to authenticated, service_role;
grant execute on function public.painel_resumo(date, date, text) to authenticated, service_role;
grant execute on function public.painel_diario(date, date, text) to authenticated, service_role;
grant execute on function public.painel_por_nivel(date, date, text, text) to authenticated, service_role;
grant execute on function public.painel_produtos(date, date, text) to authenticated, service_role;
grant execute on function public.painel_saude(date, date, text) to authenticated, service_role;
grant execute on function public.painel_origens(date, date, text) to authenticated, service_role;

notify pgrst, 'reload schema';
