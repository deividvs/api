-- Fase 6: ID do visitante (external_id) e InitiateCheckout pela CAPI.
-- visitor_id: UUID v4 aleatório criado no navegador (cookie/localStorage, 1 ano). Não é dado pessoal.
-- Vai para a Meta só em SHA-256 (external_id: "hashing recommended", doc customer-information-parameters).

-- Sessão: quem é o visitante e quando clicou no checkout.
alter table tracking.sessions
  add column visitor_id       uuid,
  add column checkout_at      timestamptz,
  -- Fila do InitiateCheckout na CAPI (null = não clicou; só entra quando o clique chega).
  add column ic_capi_status   text check (ic_capi_status in ('pendente', 'enviado', 'erro', 'ignorado')),
  add column ic_capi_sent_at  timestamptz,
  add column ic_capi_response jsonb,
  add column ic_tentativas    integer not null default 0 check (ic_tentativas >= 0),
  add column ic_ultimo_erro   text,
  add column ic_updated_at    timestamptz;

-- O send-capi lê só os pendentes: índice parcial pequeno.
create index sessions_ic_pendente_idx on tracking.sessions (checkout_at)
  where ic_capi_status = 'pendente';

-- Venda: hash do visitor_id da sessão, para mandar junto no external_id da Compra.
alter table tracking.tracking_events
  add column visitor_hash text check (visitor_hash ~ '^[0-9a-f]{64}$');
