-- Fase 5: menos vendas sem origem.
-- 1) Canais orgânicos e área de membros passam a ser origens reconhecidas.
-- 2) src numérico (anúncio direto ao checkout) que é ID de campanha da Meta vira a campanha da venda.
-- 3) Order bump / cross-sell (src ckt_*) herdam origem e campanha da compra principal da mesma pessoa
--    (mesmo email_hash, até 2 h de diferença).

create or replace function tracking.origem_de(atribuicao text, src text, sck text) returns text
language sql immutable set search_path = '' as $$
  select case
    when atribuicao = 'ok' then 'site'
    when src ~ '^\d{10,25}$' or sck like 'fb|%' then 'meta_checkout'
    when lower(src) like 'awsales%' then 'awsales'
    when lower(src) like 'afiliado%' then 'afiliado'
    when lower(src) like 'ckt%' then 'checkout'
    when lower(src) in ('area_de_membros', 'areademembros') or upper(coalesce(sck, '')) like '%CLUB%' then 'area_membros'
    when lower(src) ~ '^(stories|story|bio|instagram|ig|reels|direct|whatsapp|wpp|email|e-mail|youtube|yt|manychat|organico)([-_].*)?$' then 'organico'
    when nullif(btrim(coalesce(src, '')), '') is null or lower(src) in ('undefined', 'null') then 'sem_origem'
    else 'outro'
  end;
$$;

create or replace view tracking.painel_vendas as
with base as (
  select e.*,
    tracking.origem_de(e.atribuicao, e.src_raw, e.sck_raw) as origem_propria,
    coalesce(e.meta_campaign_id,
      (select s.campaign_id from tracking.meta_ad_spend s where e.src_raw ~ '^\d{10,25}$' and s.campaign_id = e.src_raw limit 1),
      tracking.id_da_utm(e.utm_campaign),
      (select s.campaign_id from tracking.meta_ad_spend s
        where s.campaign_name = tracking.nome_da_utm(e.utm_campaign) order by s.date desc limit 1)) as camp,
    coalesce(e.meta_adset_id, tracking.id_da_utm(e.utm_medium),
      (select s.adset_id from tracking.meta_ad_spend s
        where s.adset_name = tracking.nome_da_utm(e.utm_medium) order by s.date desc limit 1)) as conj,
    coalesce(e.meta_ad_id, tracking.id_da_utm(e.utm_content),
      (select s.ad_id from tracking.meta_ad_spend s
        where s.ad_name = tracking.nome_da_utm(e.utm_content) order by s.date desc limit 1)) as anuncio
  from tracking.tracking_events e
  where e.platform = 'hotmart'
)
select
  (b.occurred_at at time zone 'America/Sao_Paulo')::date as dia,
  b.status,
  coalesce(b.value, 0) as valor,
  b.product_id,
  b.product_name,
  coalesce(b.camp, m.camp) as meta_campaign_id,
  coalesce(b.conj, m.conj) as meta_adset_id,
  coalesce(b.anuncio, m.anuncio) as meta_ad_id,
  b.atribuicao,
  b.fbp is not null as tem_fbp,
  b.client_ip is not null as tem_ip,
  b.ga_session_id is not null as tem_ga_sessao,
  b.capi_status,
  b.ga4_status,
  coalesce(m.origem_propria, b.origem_propria) as origem,
  m.transaction_id is not null as origem_herdada
from base b
left join lateral (
  select p.transaction_id, p.origem_propria, p.camp, p.conj, p.anuncio
  from base p
  where b.origem_propria = 'checkout'
    and b.email_hash is not null
    and p.email_hash = b.email_hash
    and p.transaction_id is distinct from b.transaction_id
    and p.origem_propria not in ('checkout', 'sem_origem', 'outro')
    and abs(extract(epoch from p.occurred_at - b.occurred_at)) <= 7200
  order by abs(extract(epoch from p.occurred_at - b.occurred_at))
  limit 1
) m on true;
revoke all on tracking.painel_vendas from anon, authenticated;
revoke all on function tracking.origem_de(text, text, text) from public, anon, authenticated;
