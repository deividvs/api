-- Fase 5: "Outra origem" detalhada.
-- HOTMART_* (vitrine/página do produto na Hotmart) vira origem própria; v3_* é o código do player VTurb
-- (o botão do vídeo leva ao checkout com o src dele); src legível (ex.: DZG) vira "link nomeado" e o painel
-- mostra o valor. comunidade/grupo/telegram entram como orgânico.

create or replace function tracking.origem_de(atribuicao text, src text, sck text) returns text
language sql immutable set search_path = '' as $$
  select case
    when atribuicao = 'ok' then 'site'
    when src ~ '^\d{10,25}$' or sck like 'fb|%' then 'meta_checkout'
    when lower(src) like 'awsales%' then 'awsales'
    when lower(src) like 'afiliado%' then 'afiliado'
    when lower(src) like 'ckt%' then 'checkout'
    when upper(src) like 'HOTMART\_%' then 'hotmart'
    when src like 'v3\_%' then 'vturb'
    when lower(src) in ('area_de_membros', 'areademembros') or upper(coalesce(sck, '')) like '%CLUB%' then 'area_membros'
    when lower(src) ~ '^(stories|story|bio|instagram|ig|reels|direct|whatsapp|wpp|email|e-mail|youtube|yt|manychat|organico|comunidade|grupo|telegram)([-_].*)?$' then 'organico'
    when nullif(btrim(coalesce(src, '')), '') is null or lower(src) in ('undefined', 'null') then 'sem_origem'
    when src ~ '^[A-Za-z][A-Za-z0-9_.-]{1,40}$' then 'link'
    else 'outro'
  end;
$$;
revoke all on function tracking.origem_de(text, text, text) from public, anon, authenticated;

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
  m.transaction_id is not null as origem_herdada,
  b.src_raw as src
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

create or replace function public.painel_origens(de date, ate date)
returns table (origem text, vendas bigint, faturamento numeric, com_campanha bigint)
language plpgsql stable security definer set search_path = ''
as $$
#variable_conflict use_column
begin
  perform tracking.painel_checar();
  return query
  select case when v.origem = 'link' then 'link:' || left(v.src, 40) else v.origem end,
         count(*), sum(v.valor), count(*) filter (where v.meta_campaign_id is not null)
  from tracking.painel_vendas v
  where v.dia between de and ate and v.status in ('approved','completed')
  group by 1
  order by 2 desc;
end;
$$;
revoke all on function public.painel_origens(date,date) from public, anon;
grant execute on function public.painel_origens(date,date) to authenticated;
