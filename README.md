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
- **Dedup do Purchase (decidir antes da Fase 3).** A Meta só deduplica quando `event_name` **e** `event_id` batem (janela de 48 h). O snippet dispara `InitiateCheckout` com o `event_id` no clique; o `Purchase` acontece no checkout da Hotmart, cujo Pixel usa outro ID. Opções: (a) CAPI envia `Purchase` e o Pixel de compra da Hotmart é desligado; (b) manter os dois e aceitar o dedup pelo método alternativo (fbp + event_name).
- **IP do visitante** vem do primeiro valor de `x-forwarded-for` na Edge Function; a doc do Supabase não descreve esse header. Conferir em produção que não é o IP do proxy.
- **`track-session` no ar** na CENTRAL desde 2026-12-12 (versão 1, `verify_jwt=false`). Secret `TRACKING_ALLOWED_ORIGINS` = `https://victordarido.com.br,https://www.victordarido.com.br,https://lp.victordarido.com.br,https://tri.victordarido.com.br` (o tráfego entra por `lp.` e `tri.`). Teste de ponta a ponta ok (204, linha gravada com IP/UA; registro de teste apagado). Tag GTM `tracking-capi - captura sessao (Fase 1)` + acionador `tracking-capi - lp e tri (DOM pronto)` (Page Hostname RegEx `^(lp|tri)\.victordarido\.com\.br$`) criados e **publicados** em 2026-12-12 no GTM-P83M3DV (versão 41 do container, aprovada pelo usuário). Conferido ao vivo: snippet carrega em `tri.` (9 links de checkout com `src`) e em `lp.` (página sem links da Hotmart). Testado no modo de visualização na `tri.`: links da Hotmart e `hotm.art` recebem `src`, sessão grava com fbp/IP/UA. UTMify só existe no site principal (sem conflito em lp./tri.). Pendente: confirmar se o `hotm.art` repassa o `src` (Fase 2, compra real).

## Fase 2: webhook da Hotmart

- Edge function `hotmart-webhook` no ar na CENTRAL desde 2026-12-12 (versão 1, `verify_jwt=false`). URL: `https://kcpbemdzalwzvdjgpjlg.supabase.co/functions/v1/hotmart-webhook`.
- Enquanto o secret `HOTMART_HOTTOK` não existir, responde `500 nao_configurado` (de propósito: a Hotmart reenvia depois).
- Fluxo: valida o `hottok` (header `x-hotmart-hottok` ou corpo, comparação em tempo constante) → grava em `webhook_inbox` sem PII (`_shared/redact.ts`), idempotente por `delivery_id` → evento de compra vira uma linha por transação em `tracking_events`, com hash SHA-256 da PII (`_shared/hash.ts`) e atribuição pelo `src` (`ok`, `sem_src`, `src_sem_sessao`). `capi_status`/`ga4_status` ficam pendentes (Fases 3 e 4).
- Status só avança (pending → approved → completed → disputed → refunded → chargeback); o `event_id` não muda depois de gravado.
- **Ligado em 2026-12-12:** secret `HOTMART_HOTTOK` criado; webhook `TRACKING CAPI | Supabase` cadastrado na Hotmart (2.0.0, todos os produtos, 9 eventos de compra). Teste da Hotmart: 9/9 entregas processadas, 0 erros, nenhum `@` no inbox (o `product.support_email` também é removido, versão 3 da função). Registros de teste apagados.
- Passos que foram seguidos para ligar: (1) criar o secret `HOTMART_HOTTOK` no painel; (2) cadastrar a URL acima na Hotmart (Ferramentas → Webhook, versão 2.0.0), sem mexer no webhook da `carimbo-hotmart`; (3) fazer uma compra real a partir da `tri.` e conferir `atribuicao='ok'`.

## Fases

0. Fundação (schema, RLS, secrets) ✅
1. Captura na página ✅ (`snippet/tracking.js` + edge function `track-session`)
2. Receiver do webhook ✅ (`hotmart-webhook` ligado na Hotmart em 2026-12-12; falta só a compra real para confirmar o `src`)
3. Hash + Meta CAPI com dedup
4. GA4 Measurement Protocol
5. Painel
6. Validador
