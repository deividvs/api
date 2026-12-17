# tracking-capi

Tracking server-side com deduplicação: o evento de compra vai pelo servidor (Meta Conversions API + GA4 Measurement Protocol) com o **mesmo `event_id`** que o Pixel disparou no browser.

## Fluxo

```
Página ── gera event_id (UUID v4) ── fbq(..., {eventID}) ──► Meta (browser)
   │  grava sessão (fbp, fbc, _ga, IP, UA, UTMs) ──► Edge Function track-session ──► tracking.sessions
   └─ link do checkout com src=<event_id>
Checkout (Hotmart) ── webhook ──► Edge Function webhook
   valida hottok → tracking.webhook_inbox (sem PII) → junta com a sessão pelo event_id
   → hash SHA-256 da PII → tracking.tracking_events → Meta CAPI (mesmo event_id) + GA4 MP
```

## Banco (Supabase CENTRAL, `kcpbemdzalwzvdjgpjlg`, schema `tracking`)

| Tabela | Chave de idempotência | Conteúdo |
|---|---|---|
| `sessions` | `event_id` | Sinais do browser. O webhook não traz o IP nem o UA do comprador. |
| `webhook_inbox` | `(platform, delivery_id)` | Toda entrega de webhook, payload **sem** dados pessoais. |
| `tracking_events` | `(platform, transaction_id)` | Uma linha por venda, com atribuição, hashes e status de envio. |

RLS ligado nas três, sem policies; `anon` e `authenticated` sem nenhum privilégio. O acesso é só pelo servidor (Edge Functions). Migrations em `supabase/migrations/`.

Regras de dados:
- PII só como SHA-256 (hex) depois de normalizar: email em minúsculo e sem espaços; telefone só dígitos com DDI e sem zeros à esquerda; nome em minúsculo e sem pontuação.
- `fbp`, `fbc`, IP e UA **não** levam hash (é o que a Meta pede).
- `utm_content` = `adset.name + "_" + ad.name` é gravado **cru**. `adset_name` e `ad_name` são derivados best-effort (`utm_split_ambiguo` marca os casos duvidosos).

## Versões de API

| Integração | Versão |
|---|---|
| Meta Conversions API | Graph **v27.0**, configurável em `META_GRAPH_VERSION` |
| GA4 Measurement Protocol | `https://www.google-analytics.com/mp/collect` |
| Hotmart | Webhook **2.0.0** (hottok no header `x-hotmart-hottok` ou no campo `hottok` do corpo) |
| Supabase | Chaves novas (`SUPABASE_SECRET_KEYS`), funções com `verify_jwt=false` e autenticação no código |

## Secrets (Edge Functions do projeto CENTRAL)

Criar no painel: **Edge Functions → Secrets** (https://supabase.com/dashboard/project/kcpbemdzalwzvdjgpjlg/functions/secrets). Nunca no código nem no front.

| Nome | Para quê | Fase |
|---|---|---|
| `HOTMART_HOTTOK` | Validar o webhook | 2 |
| `META_PIXEL_ID` | Endpoint `/{pixel_id}/events` | 3 |
| `META_CAPI_TOKEN` | Token de acesso da CAPI | 3 |
| `META_GRAPH_VERSION` | `v27.0` | 3 |
| `META_TEST_EVENT_CODE` | Só durante o teste (apagar em produção) | 3 |
| `GA4_MEASUREMENT_ID` | `G-XXXXXXX` | 4 |
| `GA4_API_SECRET` | Secret do Measurement Protocol | 4 |
| `TRACKING_ALLOWED_ORIGINS` | Domínios das páginas (CORS do `track-session`), separados por vírgula | 1 |

`SUPABASE_URL`, `SUPABASE_DB_URL` e `SUPABASE_SECRET_KEYS` já existem por padrão.

## Pendências conhecidas

- **`src` no webhook ainda não confirmado.** Os payloads de teste da Hotmart guardados em `carimbo.eventos` não trazem `data.purchase.origin`. Validar com uma compra real usando `?src=<uuid>` antes da Fase 3.
- **Dedup do Purchase: decidido em 2026-12-12: manter os dois.** O Pixel de compra da Hotmart continua ligado e a CAPI também envia `Purchase`. Como os IDs não batem, a Meta deduplica pelo método alternativo (fbp + event_name), que é menos preciso: na Fase 3 mandar sempre `fbp`/`fbc`/`external_id` e acompanhar no Gerenciador de Eventos se há contagem em dobro.
- **IP do visitante** vem do primeiro valor de `x-forwarded-for` na Edge Function; a doc do Supabase não descreve esse header. Conferir em produção que não é o IP do proxy.
- **`track-session` no ar** na CENTRAL desde 2026-12-12 (versão 1, `verify_jwt=false`). Secret `TRACKING_ALLOWED_ORIGINS` = `https://victordarido.com.br,https://www.victordarido.com.br,https://lp.victordarido.com.br,https://tri.victordarido.com.br` (o tráfego entra por `lp.` e `tri.`). Teste de ponta a ponta ok (204, linha gravada com IP/UA; registro de teste apagado). Tag GTM `tracking-capi - captura sessao (Fase 1)` + acionador `tracking-capi - lp e tri (DOM pronto)` (Page Hostname RegEx `^(lp|tri)\.victordarido\.com\.br$`) criados e **publicados** em 2026-12-12 no GTM-P83M3DV (versão 41 do container, aprovada pelo usuário). Conferido ao vivo: snippet carrega em `tri.` (9 links de checkout com `src`) e em `lp.` (página sem links da Hotmart). Testado no modo de visualização na `tri.`: links da Hotmart e `hotm.art` recebem `src`, sessão grava com fbp/IP/UA. UTMify só existe no site principal (sem conflito em lp./tri.). Pendente: confirmar se o `hotm.art` repassa o `src` (Fase 2, compra real).

## Fase 2: webhook da Hotmart

- Edge function `hotmart-webhook` no ar na CENTRAL desde 2026-12-12 (versão 1, `verify_jwt=false`). URL: `https://kcpbemdzalwzvdjgpjlg.supabase.co/functions/v1/hotmart-webhook`.
- Enquanto o secret `HOTMART_HOTTOK` não existir, responde `500 nao_configurado` (de propósito: a Hotmart reenvia depois).
- Fluxo: valida o `hottok` (header `x-hotmart-hottok` ou corpo, comparação em tempo constante) → grava em `webhook_inbox` sem PII (`_shared/redact.ts`), idempotente por `delivery_id` → evento de compra vira uma linha por transação em `tracking_events`, com hash SHA-256 da PII (`_shared/hash.ts`) e atribuição pelo `src` (`ok`, `sem_src`, `src_sem_sessao`). `capi_status`/`ga4_status` ficam pendentes (Fases 3 e 4).
- Status só avança (pending → approved → completed → disputed → refunded → chargeback); o `event_id` não muda depois de gravado.
- **Ligado em 2026-12-12:** secret `HOTMART_HOTTOK` criado; webhook `TRACKING CAPI | Supabase` cadastrado na Hotmart (2.0.0, todos os produtos, 9 eventos de compra). Teste da Hotmart: 9/9 entregas processadas, 0 erros, nenhum `@` no inbox (o `product.support_email` também é removido, versão 3 da função). Registros de teste apagados.
- Passos que foram seguidos para ligar: (1) criar o secret `HOTMART_HOTTOK` no painel; (2) cadastrar a URL acima na Hotmart (Ferramentas → Webhook, versão 2.0.0), sem mexer no webhook da `carimbo-hotmart`; (3) fazer uma compra real a partir da `tri.` e conferir `atribuicao='ok'`.

## Fase 3: Meta Conversions API (Graph v27.0)

- Doc lida em 2026-12-12. `POST https://graph.facebook.com/v27.0/{META_PIXEL_ID}/events?access_token=…`, corpo `{"data":[evento], "test_event_code"?}`.
- `_shared/capi.ts`: monta o `Purchase` (event_id, event_time em segundos, em/ph/fn/ln/ct/st/zp/country já em hash, `external_id` = hash do e-mail, IP/UA/fbp/fbc sem hash, `value`/`currency`/`order_id`/`content_ids`). Com sessão da página: `action_source=website` + `event_source_url`; sem sessão: `system_generated`.
- Envia só `approved`/`completed`; `pending`/`disputed` esperam; reembolso, chargeback, cancelada, expirada e vendas com mais de 7 dias viram `ignorado`. Erro: até 5 tentativas com espera de 1, 2, 4, 8, 16 min; depois `capi_status='erro'`.
- O `hotmart-webhook` tenta enviar logo depois de gravar a venda (sem atrasar a resposta). `send-capi` (exige a chave do projeto) reprocessa pendentes; agendada a cada minuto pelo pg_cron (job `tracking-send-capi`, desde 2026-12-12; desligar com `select cron.unschedule('tracking-send-capi')`).
- Sem `META_PIXEL_ID` e `META_CAPI_TOKEN`, nada é enviado (as vendas ficam `pendente`). Em 2026-12-12: `META_PIXEL_ID` = pixel **pxRecria** (o que carrega na `tri.`) e `META_TEST_EVENT_CODE` criados; `META_CAPI_TOKEN` criado pelo usuário às 05:30 UTC. Teste com venda fictícia (apagada depois): Meta respondeu HTTP 200, `events_received: 1`. Como o envio sem URL/UA sai como `system_generated`, o código de teste não casa com a sessão "Site" da aba Eventos de teste e o evento não aparece lá; a Meta trata como tráfego de teste. **Antes da produção, apagar `META_TEST_EVENT_CODE`.**
- **Risco de dedup (decisão do usuário: manter Pixel da Hotmart + CAPI):** pela doc, o dedup alternativo só funciona com o mesmo `fbp`/`external_id` nos dois eventos e o do navegador chegando primeiro. O Pixel da Hotmart roda em `pay.hotmart.com`, com outro cookie `_fbp`, então a Meta provavelmente vai contar a compra duas vezes. Conferir no Gerenciador de Eventos depois do teste.

## Captura das vendas sem sessão (2026-12-13)

Diagnóstico: em 12/12, só 1 de 9 vendas tinha sessão. Os anúncios usam `src={{campaign.id}}&sck=fb|{{campaign.id}}|{{adset.id}}|{{ad.id}}|{{placement}}` e mandam para páginas onde o snippet não agia:
- `sistema.victordarido.com.br` (SGF): fora do acionador do GTM e da allowlist.
- `lp.victordarido.com.br` (TRI): sem links de checkout; a compra sai do pop-up do GreatPages (formulário com `gpc-link` para `pay.hotmart.com`), que copia os parâmetros da URL da página (`CamposUTM(true)` 200 ms depois do clique em `.link_popup`).

Mudanças:
- `snippet/tracking.js`: troca o `?src=` da própria URL pelo `event_id` (`history.replaceState`), para quem repassa parâmetros (pop-up do GreatPages, player) levar o nosso código; envia a sessão 1,5 s depois do `load` (e no `pagehide`), sem depender de clique. O Pixel `InitiateCheckout` continua só no clique em link de checkout.
- GTM versão 42 (2026-12-13, aprovada pelo usuário): código novo na tag e acionador `^(lp|tri|sistema)\.victordarido\.com\.br$`.
- Secret `TRACKING_ALLOWED_ORIGINS` + `https://sistema.victordarido.com.br`.
- Webhook (versão 8): guarda o `sck` e separa `meta_campaign_id`, `meta_adset_id`, `meta_ad_id`, `meta_placement` (migração `20261213000000`). Vendas antigas preenchidas a partir do inbox.
- Conferido ao vivo: `sistema.` (4 links de checkout com o nosso `src`, `sck` intacto, sessão com fbp/IP/UA) e `lp.` (URL com o nosso `src`; o GreatPages lê `src` novo e `sck` decodificado). Sessões de teste apagadas.
- Efeito: o `src` que chega à Hotmart deixa de ser o ID da campanha; o ID continua no `sck`.
- Custo: uma chamada à `track-session` por visualização de página nas três páginas (antes, só no clique).

## Fases

0. Fundação (schema, RLS, secrets) ✅
1. Captura na página ✅ (`snippet/tracking.js` + edge function `track-session`)
2. Receiver do webhook ✅ (`hotmart-webhook` ligado na Hotmart em 2026-12-12; falta só a compra real para confirmar o `src`)
3. Hash + Meta CAPI ✅ em produção (secrets criados; `META_TEST_EVENT_CODE` apagado em 2026-12-13 e as 9 vendas de 12/12 reenviadas como produção)
3b. Captura das vendas sem sessão ✅ (2026-12-13, ver abaixo)
4. GA4 Measurement Protocol ✅ (2026-12-13)
5. Painel ✅ (dashboard.cienciadaconversao.com, repo painel-atribuicao)
6. ID do visitante + InitiateCheckout pela CAPI (2026-12-17, ver abaixo)
7. Validador

### Fase 6: ID do visitante (external_id)

- O snippet cria um `visitor_id` (UUID v4 aleatório, 1 ano) no cookie `_tc_vid`, no domínio mais largo aceito (lp., tri. e sistema. compartilham), com cópia no localStorage `tc_vid`. Não é dado pessoal.
- `track-session` grava o `visitor_id` na sessão. No clique no checkout, o snippet manda a sessão de novo com `checkout: true`: o servidor grava `checkout_at` (hora do servidor) e põe o InitiateCheckout na fila (`ic_capi_status = 'pendente'`).
- `send-capi` (cron a cada minuto) envia o InitiateCheckout com o **mesmo `event_id` e nome do Pixel** (desduplica com o navegador em até 48 h), `action_source = website`, IP, user-agent, fbp, fbc e `external_id = [sha256(visitor_id)]`. Ignora sessão sem fbp/fbc, sem UA/página ou com mais de 7 dias.
- Compra: `external_id = [hash do e-mail, sha256(visitor_id)]` quando a venda tem sessão (`tracking_events.visitor_hash`).
- O Pixel não muda: a doc não cobre chamar `fbq('init')` de novo depois do GTM, então o visitante vai só pela CAPI.
- Ordem de publicação: migração `20261217000000_tracking_fase6_visitante.sql` → `track-session`, `hotmart-webhook`, `send-capi` → snippet no GTM → teste em "Eventos de teste" do Meta.
