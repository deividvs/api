# CLAUDE.md: tracking-capi

Tracking server-side com deduplicação: Meta Conversions API + GA4 Measurement Protocol, com o mesmo `event_id` do Pixel do navegador e Advanced Matching (SHA-256). Objetivo: EMQ alto e nenhuma venda sem origem.

## Regras de trabalho (inegociáveis)

- **Trabalhar em fases.** No início de cada fase, mostrar o plano (arquivos que vai tocar e o que cada um faz). **Não escrever código antes da aprovação.**
- **Commit no fim de cada fase**, com mensagem clara. Se quebrar, volta uma fase.
- **Antes de qualquer integração, ler a documentação oficial atual** e informar a versão da API. Não confiar na memória para payload, nomes de campo ou versão de endpoint (Meta CAPI, GA4 MP, webhooks Hotmart/hottok, Supabase Edge Functions/RLS/secrets).
- **Segurança desde a fase 0:**
  - RLS ligado em toda tabela.
  - Service role e tokens só no servidor (Supabase secrets), nunca no código nem no front.
  - Validar e normalizar tudo que vem de fora.
  - Nunca logar PII em texto puro, só o hash.
- Falar em português e explicar cada decisão técnica em uma linha.
- Projeto em `~/dev` (fora do iCloud).

## Stack

- **Hub:** Supabase **CENTRAL** (`kcpbemdzalwzvdjgpjlg`, us-east-1), schema `tracking`.
- **Checkout:** Hotmart (hottok). Parsers isolados por plataforma em `supabase/functions/_shared/parsers/`, para depois entrar Kiwify, Eduzz e Shopify.
- **Painel:** cruzar com o pipeline diário já existente (Hotmart + Meta Ads), sem duplicar.
- **Ferramentas locais:** Supabase CLI e deno não estão instalados. Migrations são aplicadas pelo conector MCP do Supabase e o SQL fica versionado em `supabase/migrations/`.

## Arquitetura (aprovada)

1. A página gera o `event_id` (UUID v4), dispara o Pixel com `eventID` e faz POST de uma sessão na edge function `track-session`. A sessão leva fbp, fbc, `_ga`, UTMs, IP e UA.
2. O link do checkout leva **só o `event_id`** em `src`/`xcod`. Não usar o SCK da Hotmart, que é estático.
3. O webhook da Hotmart grava em `webhook_inbox` (idempotente) e faz join com `sessions` pelo `event_id`.
4. O resultado vai para `tracking_events`, que é a base dos envios para CAPI e GA4.

Motivo: o webhook não traz IP nem UA do comprador, e o `src` não comporta fbp, fbc, `_ga` e UTMs.

## Tabelas (schema `tracking`)

Todas têm RLS ligado e 0 policies. `anon` e `authenticated` não têm acesso; só `service_role`.

- **`sessions`**
  - Chave: `event_id` (PK).
  - Sinais do navegador: fbp, fbc, ga_client_id, IP, UA.
  - Página: page_url, referrer.
  - UTMs crus.
- **`webhook_inbox`**
  - `UNIQUE(platform, delivery_id)`.
  - Guarda só o payload redigido, sem PII.
- **`tracking_events`**
  - Uma linha por venda: `UNIQUE(platform, transaction_id)`.
  - Hashes: `em`, `ph`, `fn`, `ln`, `ct`, `st`, `zp`, `country`.
  - Status de envio: `capi_status` e `ga4_status` (pendente / enviado / erro / ignorado).
  - `dedup_ok`.
  - `atribuicao`: `ok`, `sem_src` ou `src_sem_sessao`.

## Regras de dados

- **Normalizar antes do hash:**
  - Geral: lowercase e trim.
  - Telefone: só dígitos, em E.164 (sem 0 à esquerda, com 55 quando faltar).
  - fn/ln: sem pontuação.
- **Não fazer hash** de fbp, fbc, IP e UA.
- **`utm_content` sempre gravado cru.** A quebra em campaign/adset/ad é derivada best-effort, nunca fonte de verdade.
- **Padrão de UTM:**
  `utm_source={{site_source_name}}&utm_medium=paidsocial&utm_campaign={{campaign.name}}&utm_content={{adset.name}}_{{ad.name}}&utm_term={{placement}}`

## APIs (confirmadas na doc em 2026-12-11)

- **Meta CAPI**
  - Graph **v27.0**, configurável pelo secret `META_GRAPH_VERSION`.
  - Endpoint: `POST https://graph.facebook.com/{ver}/{PIXEL_ID}/events`.
  - Até 1000 eventos por request. Um `event_time` com mais de 7 dias falha o request inteiro.
  - Dedup: mesmo `event_id` + `event_name` em até 48h.
- **GA4 MP**
  - Endpoint: `POST https://www.google-analytics.com/mp/collect?measurement_id=&api_secret=`.
  - Backdate de até 72h. Até 25 eventos por request.
  - `purchase` exige transaction_id, value, currency e items.
  - Não reenviar o mesmo request.
- **Hotmart**
  - Webhook 2.0.0. O hottok vem no header `x-hotmart-hottok` ou no `body.hottok` e é comparado em tempo constante.
  - A doc de desenvolvedor da Hotmart dá 403 para fetch automático.
- **Supabase**
  - Chaves novas: `sb_secret_` e `SUPABASE_SECRET_KEYS`.
  - Functions com `verify_jwt=false` e autenticação no código.

## Secrets (criar pelo painel)

O conector MCP está com a gravação de secrets pausada pelo Supabase. Criar em:
https://supabase.com/dashboard/project/kcpbemdzalwzvdjgpjlg/functions/secrets

| Secret | Valor |
|---|---|
| `HOTMART_HOTTOK` | |
| `META_PIXEL_ID` | |
| `META_CAPI_TOKEN` | |
| `META_GRAPH_VERSION` | `v27.0` |
| `META_TEST_EVENT_CODE` | |
| `GA4_MEASUREMENT_ID` | |
| `GA4_API_SECRET` | |
| `TRACKING_ALLOWED_ORIGINS` | |
| `META_AD_ACCOUNT_IDS` | `493467099297778,8571584806199942` (criado em 2026-12-13) |
| `META_ADS_TOKEN` | criado em 2026-12-13 (usuário do sistema, `ads_read`) |

Usar `PENDENTE` nas chaves que ainda não existirem.

## Não mexer

- Edge function `carimbo-hotmart` no CENTRAL: é de outro produto (Carimbo Inglês). Serve só de referência:
  - padrão do hottok;
  - `normalizarTelefone` e `telefoneDoComprador` em `_shared/whatsapp.ts`.
- Problemas antigos do CENTRAL (144 tabelas sem RLS, funções SECURITY DEFINER expostas etc.) não fazem parte deste projeto.

## Status das fases

- [x] **0. Fundação:** schema, RLS e README. Commit `14f6aeb`. Pendente: confirmar os secrets no painel.
- [x] 1. Snippet de captura na página + edge function `track-session`.
- [x] 2. Receptor de webhook idempotente (ainda sem envio).
- [x] 3. Hashing + Meta CAPI com dedup. Em produção desde 2026-12-13 (código de teste apagado).
- [x] 3b. Captura das vendas sem sessão (2026-12-13): `src` na URL da página, sessão no load, `sistema.` no GTM, IDs da Meta do `sck`.
- [x] 4. GA4 MP (código no ar em 2026-12-13; envia só depois que os secrets `GA4_MEASUREMENT_ID` e `GA4_API_SECRET` forem criados).
  - Propriedade: `G-LHH17LDG52` (a tag do Google ativa no GTM). Snippet captura `session_id` (gtag ou cookie `_ga_LHH17LDG52`), versão 43 do GTM.
  - `send-ga4` (verify_jwt) + pg_cron `tracking-send-ga4` a cada minuto; o webhook também tenta na hora.
  - Venda sem sessão: `client_id` derivado do hash do e-mail (decisão do usuário). Mais de 72 h: ignorada (limite do GA4).
  - Status diferente de 2xx não é reenviado (a doc pede); validação pela rota de debug: `POST send-ga4 {"validar": true}`.
  - `product_name` só existe a partir de 13/12: o `name` do produto é apagado do inbox pelo redact, então não dá para preencher as antigas.
- [ ] 5. Painel (em andamento, 2026-12-13):
  - [x] Banco: `tracking.meta_ad_spend`, `tracking.painel_acesso`, view `tracking.painel_vendas` e funções `public.painel_*` (só `authenticated` com e-mail liberado). Testado: anon e e-mail fora da lista dão 42501.
  - [x] Função `meta-insights-sync` (Marketing API v27.0, `level=ad`, `time_increment=1`). No ar com `META_ADS_TOKEN` (2026-12-13): 07 - CAMINHO ok (28 dias carregados); AGIO SGF (ca01, portfólio "Pecuária Lucrativa") compartilhada como parceira com o portfólio Victor Darido e atribuída ao usuário do sistema `app` (Ver desempenho) em 2026-12-13: ok.
  - [x] Sync agendado: `tracking-meta-gasto-hora` (:17, 3 dias) e `tracking-meta-gasto-dia` (06:20 BRT, 28 dias).
  - [ ] App `~/dev/painel-atribuicao` (Next 16, cópia do `claude_code/dashboard`), lendo só as funções `painel_*`.
- [ ] 6. Validador + modo "SOS quebrou", que diz onde o evento parou.

## Riscos em aberto

1. ~~`src` no webhook não confirmado~~: confirmado em 2026-12-12 com vendas reais (`data.purchase.origin.src` e `.sck`).
2. ~~Tabela-fonte do pipeline diário~~: resolvido na Fase 5. O pipeline antigo está parado (`hot_vendas` desde 2026-05, `meta_ad_spend_insights` desde 2026-09); o painel usa as vendas do próprio tracking e o gasto da `meta-insights-sync`. Nota antiga: `dashboard.sales` e `facebook_dashboard.hot_vendas` estão vazias no CENTRAL. Os dados devem estar nos projetos `facebook_dashboard` (`skiaacfaotarkxtsltag`) ou `Dashboard` (`iagtckuhdltywdtftkjo`). Necessário na Fase 5.
