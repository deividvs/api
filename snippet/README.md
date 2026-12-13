# Snippet da página (Fase 1)

`tracking.js` vai em toda página que tem botão para o checkout. Sem dependências, ~4 KB.

## Instalação

Depois do código do Pixel da Meta (e do gtag/GTM, se houver):

```html
<script
  src="https://SEU-DOMINIO/tracking.js"
  data-endpoint="https://kcpbemdzalwzvdjgpjlg.supabase.co/functions/v1/track-session"
  data-pixel-event="InitiateCheckout"
  data-ga-id="G-XXXXXXX"
  data-checkout-hosts="pay.hotmart.com,hotm.art"
  defer></script>
```

**No GTM** (tag HTML personalizado), defina a configuração antes, porque lá o `<script>` não tem atributos:

```html
<script>
  window.TRACKING_CAPI_CONFIG = {
    endpoint: "https://kcpbemdzalwzvdjgpjlg.supabase.co/functions/v1/track-session",
    pixelEvent: "InitiateCheckout",
    gaId: "G-XXXXXXX",
    checkoutHosts: "pay.hotmart.com,hotm.art"
  };
</script>
<script src="https://SEU-DOMINIO/tracking.js"></script>
```

O domínio da página precisa estar no secret `TRACKING_ALLOWED_ORIGINS` da função (ex.: `https://meusite.com.br,https://www.meusite.com.br`). Origem fora da lista recebe 403.

## O que acontece

1. Ao carregar: gera o `event_id`, troca o `?src=` da própria URL da página por ele (`history.replaceState`) e acrescenta `?src=<event_id>` em todo link para o checkout. Assim, pop-ups e players que repassam os parâmetros da página também levam o `event_id`.
2. 1,5 s depois do `load` (ou ao sair da página): POST para `track-session` com fbp, fbc, client_id do GA4, UTMs, URL e referrer (uma vez por `event_id`), sem depender de clique.
3. No clique num link de checkout (inclusive botão do meio e "abrir em nova aba"): `fbq('track', 'InitiateCheckout', {}, { eventID: event_id })`.
4. A função grava em `tracking.sessions` com IP e user-agent tirados dos headers.

Botão que não é `<a>`: `location.href = TrackingCapi.checkoutUrl("https://pay.hotmart.com/XXXX")`.

## Detalhes

- **fbc**: usa o cookie `_fbc`; sem ele, monta `fb.1.<ms>.<fbclid>` com o `fbclid` da URL, sem mudar maiúsculas (regra da Meta). Guarda por 90 dias.
- **client_id do GA4**: `gtag('get', G-XXX, 'client_id')` (método oficial); o cookie `_ga` é só reserva.
- **UTMs**: as da URL atual; se a página não tiver, as da primeira página com UTM nesta aba.
- Não lê nem envia email, telefone ou nome.
