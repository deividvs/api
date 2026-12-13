-- Fase 5: nomes dos produtos no painel.
-- As vendas antigas chegaram sem product_name (a chave vinha mascarada no inbox). Este catálogo
-- guarda o nome por product_id (lista de produtos da Hotmart em 2026-12-13) e o painel usa
-- catálogo > nome da venda > "Produto <id>". Vendas novas trazem o nome e alimentam o catálogo.

create table if not exists tracking.produtos (
  product_id text primary key,
  nome text not null,
  atualizado_em timestamptz not null default now()
);
alter table tracking.produtos enable row level security;
revoke all on tracking.produtos from anon, authenticated;

insert into tracking.produtos (product_id, nome) values
  ('7339002','BONUS RENOVACAO'), ('6467970','Combo Manual + JPL'), ('6305002','COMBO MENTORIA ESTEIO'),
  ('8309082','Consultoria Esteio'), ('8575051','CONSULTORIA INDIVIDUAL VD'), ('5275474','Do Zero ao Gado'),
  ('2087664','Engorda Flexível'), ('5815083','From Zero to Cattle'), ('6732548','Gado Lucrativo'),
  ('2004760','Guia de Suplementação - do A ao Z'), ('1714684','JORNADA PECUÁRIA LUCRATIVA (PROTOCOLO SDR)'),
  ('6287451','JPL + ENGORDA FLEXÍVEL 03 ANOS'), ('5590919','Livro Digital: Do Zero ao Gado'),
  ('4537379','MANUAL DO BOIADEIRO'), ('6304509','MENTORIA ESTEIO COM VICTOR DARIDO'),
  ('6590971','Pacote com aulas secretas'), ('2265621','Pacote exclusivo com todos os Cursos do VD'),
  ('2747509','Planilha de custo de produção'), ('8309066','Renovação Esteio'),
  ('7384129','SGF | Sistema Gestão de Fazenda'), ('6464806','T.R.I.2.0 (3 anos de acesso)'),
  ('3994682','T.R.I.2.0 + Engorda Flexível'), ('3559954','T.R.I.2.0 + ENGORDA FLEXÍVEL'),
  ('6296034','T.R.I.2.0 + JPL COM PROTOCOLO SDR (03 anos de acesso)'),
  ('4604999','Treinamento Recria Intensiva 2.0 [RENOVAÇÃO]'), ('1969746','Treinamento Recria Intensiva 2.0 [T.R.I 2.0]'),
  ('6885888','VDEX | Seu parceiro pra lida!')
on conflict (product_id) do update set nome = excluded.nome, atualizado_em = now();

-- Venda nova com nome atualiza o catálogo (produto novo ou renomeado).
create or replace function tracking.produto_do_evento() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.product_id is not null and new.product_id <> '0' and nullif(btrim(new.product_name), '') is not null then
    insert into tracking.produtos (product_id, nome) values (new.product_id, left(btrim(new.product_name), 300))
    on conflict (product_id) do update set nome = excluded.nome, atualizado_em = now()
    where tracking.produtos.nome is distinct from excluded.nome;
  end if;
  return new;
end;
$$;
revoke all on function tracking.produto_do_evento() from public, anon, authenticated;
drop trigger if exists produto_do_evento on tracking.tracking_events;
create trigger produto_do_evento after insert or update of product_name on tracking.tracking_events
  for each row execute function tracking.produto_do_evento();

create or replace function public.painel_produtos(de date, ate date)
returns table (produto text, vendas bigint, faturamento numeric)
language plpgsql stable security definer set search_path = ''
as $$
#variable_conflict use_column
begin
  perform tracking.painel_checar();
  return query
  select coalesce(max(p.nome), max(v.product_name), 'Produto ' || coalesce(v.product_id, '?')), count(*), sum(v.valor)
  from tracking.painel_vendas v
  left join tracking.produtos p on p.product_id = v.product_id
  where v.dia between de and ate and v.status in ('approved','completed')
  group by v.product_id
  order by 3 desc;
end;
$$;
revoke all on function public.painel_produtos(date,date) from public, anon;
grant execute on function public.painel_produtos(date,date) to authenticated;
