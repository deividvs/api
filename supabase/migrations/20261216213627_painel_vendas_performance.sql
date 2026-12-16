-- 2026-12-16: o painel dava "canceling statement due to statement timeout" (limite de 8 s do authenticated).
-- Causa: a view painel_vendas levava ~2 s (as funções nome_da_utm/id_da_utm têm SET search_path, não são
-- inlined, e eram chamadas para cada linha de meta_ad_spend dentro das subconsultas), e painel_diario lia a
-- view 2 vezes por dia do período (30 dias = ~120 s).
-- Correção: calcular as funções uma vez por venda (CTEs MATERIALIZED) e painel_diario lê a view uma vez só.
-- Resultado idêntico (conferido com EXCEPT ALL nos dois sentidos); view ~2083 ms -> ~100 ms.

CREATE OR REPLACE VIEW tracking.painel_vendas AS
WITH e0 AS MATERIALIZED (
  SELECT e.*,
    tracking.origem_de(e.atribuicao, e.src_raw, e.sck_raw) AS origem_propria,
    tracking.id_da_utm(e.utm_campaign) AS id_c, tracking.nome_da_utm(e.utm_campaign) AS nm_c,
    tracking.id_da_utm(e.utm_medium)   AS id_s, tracking.nome_da_utm(e.utm_medium)   AS nm_s,
    tracking.id_da_utm(e.utm_content)  AS id_a, tracking.nome_da_utm(e.utm_content)  AS nm_a,
    (e.src_raw ~ '^\d{10,25}$') AS src_numerico
  FROM tracking.tracking_events e WHERE e.platform = 'hotmart'
), base AS MATERIALIZED (
  SELECT b.*,
    COALESCE(b.meta_campaign_id,
      (SELECT s.campaign_id FROM tracking.meta_ad_spend s WHERE b.src_numerico AND s.campaign_id = b.src_raw LIMIT 1),
      b.id_c,
      (SELECT s.campaign_id FROM tracking.meta_ad_spend s WHERE s.campaign_name = b.nm_c ORDER BY s.date DESC LIMIT 1)) AS camp,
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

CREATE OR REPLACE FUNCTION public.painel_diario(de date, ate date)
 RETURNS TABLE(dia date, vendas bigint, faturamento numeric, gasto numeric)
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO ''
AS $function$
#variable_conflict use_column
begin
  perform tracking.painel_checar();
  return query
  select d::date, coalesce(v.vendas, 0)::bigint, coalesce(v.fat, 0)::numeric, coalesce(g.gasto, 0)::numeric
  from generate_series(de, ate, interval '1 day') d
  left join (select p.dia, count(*) vendas, sum(p.valor) fat from tracking.painel_vendas p
             where p.dia between de and ate and p.status in ('approved','completed') group by p.dia) v on v.dia = d::date
  left join (select s.date, sum(s.spend) gasto from tracking.meta_ad_spend s
             where s.date between de and ate group by s.date) g on g.date = d::date
  order by 1;
end;
$function$;
