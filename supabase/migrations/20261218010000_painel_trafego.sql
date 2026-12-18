-- Fase 7b: seção "Tráfego · Meta Ads" do painel.
-- Funil da Meta (impressões → cliques no link → page views → checkouts) + compras da Hotmart
-- atribuídas a campanhas da Meta. Respeita o filtro de linha (tracking.linha_filtro).

-- Tipo da campanha pelo nome: RMKT → Remarketing, [LEADS] → Captação, [CONVERSAO] → Conversão.
create or replace function tracking.tipo_campanha(nome text)
 returns text language sql immutable set search_path to ''
as $$
  select case
    when nome ~* 'RMKT' then 'Remarketing'
    when nome ~* '\[LEADS\]' then 'Captação'
    when nome ~* '\[CONVERS[AÃ]O\]' then 'Conversão'
    else 'Outros' end
$$;

-- Totais do período e do período anterior de mesmo tamanho (para a variação).
create or replace function public.painel_trafego_resumo(de date, ate date, linha text default null)
 returns table(periodo text, gasto numeric, impressoes bigint, link_clicks bigint, page_views bigint,
               checkouts bigint, compras_pixel bigint, video_p75 bigint, compras bigint, faturamento numeric)
 language plpgsql stable security definer set search_path to ''
as $function$
#variable_conflict use_column
declare pids text[]; rx text; dias int := (ate - de) + 1;
begin
  perform tracking.painel_checar();
  select f.product_ids, f.campanha_regex into pids, rx from tracking.linha_filtro(linha) f;
  return query
  with p(periodo, i, f) as (values ('atual', de, ate), ('anterior', de - dias, de - 1))
  select p.periodo,
    coalesce(g.gasto, 0), coalesce(g.imp, 0), coalesce(g.lc, 0), coalesce(g.pv, 0),
    coalesce(g.ck, 0), coalesce(g.cp, 0), coalesce(g.v75, 0),
    coalesce(v.compras, 0), coalesce(v.fat, 0)
  from p
  left join lateral (
    select sum(s.spend) gasto, sum(s.impressions)::bigint imp, sum(s.link_clicks)::bigint lc,
           sum(s.page_views)::bigint pv, sum(s.checkouts)::bigint ck, sum(s.compras_pixel)::bigint cp,
           sum(s.video_p75)::bigint v75
    from tracking.meta_ad_spend s
    where s.date between p.i and p.f and (rx is null or s.campaign_name ~ rx)) g on true
  left join lateral (
    select count(*)::bigint compras, sum(x.valor) fat
    from tracking.painel_vendas x
    where x.dia between p.i and p.f and x.status in ('approved','completed') and x.meta_campaign_id is not null
      and (pids is null or x.product_id = any(pids))) v on true
  order by p.i desc;
end;
$function$;

-- Gasto por dia e tipo de campanha.
create or replace function public.painel_trafego_diario(de date, ate date, linha text default null)
 returns table(dia date, tipo text, gasto numeric)
 language plpgsql stable security definer set search_path to ''
as $function$
#variable_conflict use_column
declare pids text[]; rx text;
begin
  perform tracking.painel_checar();
  select f.product_ids, f.campanha_regex into pids, rx from tracking.linha_filtro(linha) f;
  return query
  select s.date, tracking.tipo_campanha(s.campaign_name), sum(s.spend)
  from tracking.meta_ad_spend s
  where s.date between de and ate and (rx is null or s.campaign_name ~ rx)
  group by 1, 2 order by 1, 2;
end;
$function$;

-- Funil por campanha ou anúncio, com as compras da Hotmart atribuídas a cada um.
create or replace function public.painel_trafego_nivel(de date, ate date, nivel text default 'campanha', linha text default null)
 returns table(id text, nome text, campanha text, tipo text, gasto numeric, impressoes bigint, link_clicks bigint,
               page_views bigint, checkouts bigint, compras_pixel bigint, video_p75 bigint, compras bigint, faturamento numeric)
 language plpgsql stable security definer set search_path to ''
as $function$
#variable_conflict use_column
declare pids text[]; rx text;
begin
  perform tracking.painel_checar();
  if nivel not in ('campanha','anuncio') then
    raise exception 'nivel inválido' using errcode = '22023';
  end if;
  select f.product_ids, f.campanha_regex into pids, rx from tracking.linha_filtro(linha) f;
  return query
  with g as (
    select case nivel when 'campanha' then s.campaign_id else s.ad_id end as id,
           max(case nivel when 'campanha' then s.campaign_name else s.ad_name end) nome,
           max(s.campaign_name) campanha,
           sum(s.spend) gasto, sum(s.impressions)::bigint imp, sum(s.link_clicks)::bigint lc,
           sum(s.page_views)::bigint pv, sum(s.checkouts)::bigint ck, sum(s.compras_pixel)::bigint cp,
           sum(s.video_p75)::bigint v75
    from tracking.meta_ad_spend s
    where s.date between de and ate and (rx is null or s.campaign_name ~ rx)
    group by 1
  ), v as (
    select case nivel when 'campanha' then x.meta_campaign_id else x.meta_ad_id end as id,
           count(*)::bigint compras, sum(x.valor) fat
    from tracking.painel_vendas x
    where x.dia between de and ate and x.status in ('approved','completed') and (pids is null or x.product_id = any(pids))
    group by 1
  )
  select g.id, g.nome, g.campanha, tracking.tipo_campanha(g.campanha),
         g.gasto, g.imp, g.lc, g.pv, g.ck, g.cp, g.v75,
         coalesce(v.compras, 0), coalesce(v.fat, 0)
  from g left join v on v.id = g.id
  where g.gasto > 0 or coalesce(v.compras, 0) > 0
  order by g.gasto desc;
end;
$function$;

revoke all on function public.painel_trafego_resumo(date, date, text) from public, anon;
revoke all on function public.painel_trafego_diario(date, date, text) from public, anon;
revoke all on function public.painel_trafego_nivel(date, date, text, text) from public, anon;
revoke all on function tracking.tipo_campanha(text) from public, anon, authenticated;
grant execute on function public.painel_trafego_resumo(date, date, text) to authenticated, service_role;
grant execute on function public.painel_trafego_diario(date, date, text) to authenticated, service_role;
grant execute on function public.painel_trafego_nivel(date, date, text, text) to authenticated, service_role;

notify pgrst, 'reload schema';
