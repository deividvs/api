-- Fase 5: campanha pela UTM e origem das vendas.
-- 1) Vendas que passam pela página chegam com UTMs no formato "nome|id" (utm_campaign = campanha,
--    utm_medium = conjunto, utm_content = anúncio), mas o ID da Meta só era lido do sck. Agora a view
--    usa: sck > "|id" da UTM > nome da UTM casado com o gasto da Meta.
-- 2) Origem de cada venda, para o painel separar canal (AwSales, afiliado, checkout) de falha de tracking.

create or replace function tracking.id_da_utm(v text) returns text
language sql immutable set search_path = '' as $$
  select (regexp_match(coalesce(v, ''), '\|\s*(\d{6,25})\s*$'))[1];
$$;

create or replace function tracking.nome_da_utm(v text) returns text
language sql immutable set search_path = '' as $$
  select nullif(btrim(regexp_replace(coalesce(v, ''), '\|\s*\d{6,25}\s*$', '')), '');
$$;

create or replace view tracking.painel_vendas as
select
  (e.occurred_at at time zone 'America/Sao_Paulo')::date as dia,
  e.status,
  coalesce(e.value, 0) as valor,
  e.product_id,
  e.product_name,
  coalesce(e.meta_campaign_id, tracking.id_da_utm(e.utm_campaign),
    (select s.campaign_id from tracking.meta_ad_spend s
      where s.campaign_name = tracking.nome_da_utm(e.utm_campaign) order by s.date desc limit 1)) as meta_campaign_id,
  coalesce(e.meta_adset_id, tracking.id_da_utm(e.utm_medium),
    (select s.adset_id from tracking.meta_ad_spend s
      where s.adset_name = tracking.nome_da_utm(e.utm_medium) order by s.date desc limit 1)) as meta_adset_id,
  coalesce(e.meta_ad_id, tracking.id_da_utm(e.utm_content),
    (select s.ad_id from tracking.meta_ad_spend s
      where s.ad_name = tracking.nome_da_utm(e.utm_content) order by s.date desc limit 1)) as meta_ad_id,
  e.atribuicao,
  e.fbp is not null as tem_fbp,
  e.client_ip is not null as tem_ip,
  e.ga_session_id is not null as tem_ga_sessao,
  e.capi_status,
  e.ga4_status,
  case
    when e.atribuicao = 'ok' then 'site'
    when e.src_raw ~ '^\d{10,25}$' or e.sck_raw like 'fb|%' then 'meta_checkout'
    when lower(e.src_raw) like 'awsales%' then 'awsales'
    when lower(e.src_raw) like 'afiliado%' then 'afiliado'
    when lower(e.src_raw) like 'ckt%' then 'checkout'
    when nullif(btrim(e.src_raw), '') is null then 'sem_origem'
    else 'outro'
  end as origem
from tracking.tracking_events e
where e.platform = 'hotmart';
revoke all on tracking.painel_vendas from anon, authenticated;

create or replace function public.painel_origens(de date, ate date)
returns table (origem text, vendas bigint, faturamento numeric, com_campanha bigint)
language plpgsql stable security definer set search_path = ''
as $$
#variable_conflict use_column
begin
  perform tracking.painel_checar();
  return query
  select v.origem, count(*), sum(v.valor), count(*) filter (where v.meta_campaign_id is not null)
  from tracking.painel_vendas v
  where v.dia between de and ate and v.status in ('approved','completed')
  group by v.origem
  order by 2 desc;
end;
$$;
revoke all on function public.painel_origens(date,date) from public, anon;
grant execute on function public.painel_origens(date,date) to authenticated;
