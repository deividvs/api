/*!
 * tracking-capi — captura na página (Fase 1)
 *
 * O que faz:
 * 1. Gera um event_id (UUID v4) por visualização de página.
 * 2. Coloca o event_id no link do checkout (?src=<event_id>), que é o único dado que volta no webhook.
 * 3. Troca o ?src= da própria URL da página pelo event_id (history.replaceState, sem recarregar).
 *    Assim botões que repassam os parâmetros da página (player vturb, GreatPages, launcher da
 *    Hotmart) levam o nosso event_id ao checkout. O ID da campanha continua no ?sck= do anúncio.
 * 4. Envia a sessão (fbp, fbc, client_id e session_id do GA4, UTMs, URL) para a edge function track-session
 *    logo depois do carregamento (o botão de compra pode não ser um link que dê para ouvir).
 *    IP e user-agent são lidos pelo servidor, não por aqui.
 * 5. No clique num link de checkout: dispara o Pixel com { eventID: event_id } e avisa o servidor
 *    (checkout: true), que manda o mesmo InitiateCheckout pela CAPI (Fase 6, desduplica pelo event_id).
 * 6. Fase 6: ID do visitante (UUID aleatório, 1 ano, cookie _tc_vid + localStorage tc_vid). O servidor
 *    manda o hash dele como external_id no InitiateCheckout e na Compra.
 *
 * Configuração (atributos no <script> OU window.TRACKING_CAPI_CONFIG antes do script, útil no GTM):
 *   data-endpoint        URL da função: https://<ref>.supabase.co/functions/v1/track-session  (obrigatório)
 *   data-pixel-event     evento do Pixel no clique (padrão: InitiateCheckout)
 *   data-ga-id           Measurement ID do GA4 (G-XXXX), para pegar o client_id via gtag
 *   data-checkout-hosts  domínios do checkout, separados por vírgula (padrão: pay.hotmart.com,hotm.art)
 *   data-src-param       nome do parâmetro (padrão: src)
 *
 * Sem dependências. Não lê nem envia dados pessoais (email, telefone, nome).
 */
(function () {
  "use strict";
  if (window.TrackingCapi) return; // evita rodar duas vezes

  var script = document.currentScript;
  var cfg = window.TRACKING_CAPI_CONFIG || {};
  function opt(key, attr, def) {
    if (cfg[key] != null && cfg[key] !== "") return String(cfg[key]);
    var a = script && script.getAttribute(attr);
    return a != null && a !== "" ? a : def;
  }

  var ENDPOINT = opt("endpoint", "data-endpoint", "");
  var PIXEL_EVENT = opt("pixelEvent", "data-pixel-event", "InitiateCheckout");
  var GA_ID = opt("gaId", "data-ga-id", "");
  var SRC_PARAM = opt("srcParam", "data-src-param", "src");
  var CHECKOUT_HOSTS = opt("checkoutHosts", "data-checkout-hosts", "pay.hotmart.com,hotm.art")
    .split(",").map(function (h) { return h.trim().toLowerCase(); }).filter(Boolean);
  var UTM_KEYS = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"];

  if (!ENDPOINT) {
    if (window.console) console.warn("[tracking-capi] data-endpoint não configurado; nada será enviado.");
  }

  // ---------- utilidades ----------
  function uuidv4() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    var b = new Uint8Array(16);
    crypto.getRandomValues(b);
    b[6] = (b[6] & 0x0f) | 0x40; // versão 4
    b[8] = (b[8] & 0x3f) | 0x80; // variante RFC 4122
    var h = Array.prototype.map.call(b, function (x) { return (x + 0x100).toString(16).slice(1); }).join("");
    return h.slice(0, 8) + "-" + h.slice(8, 12) + "-" + h.slice(12, 16) + "-" + h.slice(16, 20) + "-" + h.slice(20);
  }
  function cookie(name) {
    var m = document.cookie.match(new RegExp("(?:^|; )" + name.replace(/[.$?*|{}()[\]\\/+^]/g, "\\$&") + "=([^;]*)"));
    return m ? decodeURIComponent(m[1]) : null;
  }
  function store(kind) {
    try { var s = window[kind]; s.setItem("__tc", "1"); s.removeItem("__tc"); return s; } catch (e) { return null; }
  }
  var ss = store("sessionStorage");
  var ls = store("localStorage");
  var params = new URLSearchParams(location.search);

  // ---------- UTMs: as da URL atual; se não houver, as da entrada nesta aba ----------
  function utms() {
    var fromUrl = {}, any = false;
    UTM_KEYS.forEach(function (k) { var v = params.get(k); if (v) { fromUrl[k] = v; any = true; } });
    if (any) { if (ss) ss.setItem("tc_utms", JSON.stringify(fromUrl)); return fromUrl; }
    try { return (ss && JSON.parse(ss.getItem("tc_utms") || "null")) || {}; } catch (e) { return {}; }
  }

  // ---------- fbc: cookie _fbc; se faltar e houver fbclid, monta fb.1.<ms>.<fbclid> (doc da Meta) ----------
  function fbc() {
    var c = cookie("_fbc");
    if (c) return c;
    var fbclid = params.get("fbclid"); // sem mudar maiúsculas/minúsculas (a Meta exige)
    var saved = null;
    try { saved = ls && JSON.parse(ls.getItem("tc_fbc") || "null"); } catch (e) {}
    if (fbclid) {
      if (saved && saved.fbclid === fbclid) return saved.fbc;
      var built = "fb.1." + Date.now() + "." + fbclid;
      if (ls) ls.setItem("tc_fbc", JSON.stringify({ fbclid: fbclid, fbc: built, at: Date.now() }));
      return built;
    }
    // fbclid de uma visita anterior (até 90 dias, como o cookie da Meta)
    if (saved && Date.now() - saved.at < 90 * 864e5) return saved.fbc;
    return null;
  }

  // ---------- client_id e session_id do GA4: gtag('get') (doc oficial); cookies como reserva ----------
  var gaClientId = null;
  var gaSessionId = null;
  function gaFromCookie() {
    var c = cookie("_ga"); // formato usual GA1.1.<número>.<timestamp> (não documentado oficialmente)
    var m = c && c.match(/^GA\d\.\d+\.(\d+\.\d+)$/);
    return m ? m[1] : null;
  }
  /**
   * session_id pelo cookie _ga_<ID sem "G-"> (não documentado oficialmente; só reserva).
   * Formatos vistos: "GS1.1.<session_id>.<n>..." e "GS2.1.s<session_id>$o<n>$...".
   * Sem GA_ID configurado, só usa o cookie se houver exatamente um _ga_<ID>.
   */
  function gaSessionFromCookie() {
    var name = null;
    if (GA_ID) name = "_ga_" + GA_ID.replace(/^G-/, "");
    else {
      var found = document.cookie.match(/(?:^|; )(_ga_[A-Z0-9]+)=/g) || [];
      if (found.length === 1) name = found[0].replace(/^(?:; )?/, "").replace(/=$/, "");
    }
    var c = name && cookie(name);
    if (!c) return null;
    var m = c.match(/^GS1\.\d+\.(\d+)\./) || c.match(/^GS2\.\d+\.s(\d+)/);
    return m ? m[1] : null;
  }
  function loadGaClientId() {
    if (GA_ID && typeof window.gtag === "function") {
      try { window.gtag("get", GA_ID, "client_id", function (id) { if (id) gaClientId = String(id); }); } catch (e) {}
      try { window.gtag("get", GA_ID, "session_id", function (id) { if (id) gaSessionId = String(id); }); } catch (e) {}
    }
  }

  // ---------- ID do visitante (Fase 6): UUID aleatório, fixo por navegador ----------
  // Vai para a Meta só em hash (external_id), pelo servidor. Não é dado pessoal.
  // Cookie no domínio mais largo que o navegador aceitar (lp., tri. e sistema. compartilham) + localStorage.
  var UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  var VID_COOKIE = "_tc_vid";
  var UM_ANO_S = 365 * 24 * 3600;
  function saveVidCookie(v) {
    var base = "=" + v + "; path=/; max-age=" + UM_ANO_S + "; SameSite=Lax" + (location.protocol === "https:" ? "; Secure" : "");
    var parts = location.hostname.split(".");
    // Do mais largo (ex.: victordarido.com.br) ao host inteiro; o navegador recusa sufixos públicos (com.br).
    for (var i = Math.max(parts.length - 2, 0); i >= 0; i--) {
      var dom = parts.slice(i).join(".");
      try { document.cookie = VID_COOKIE + base + "; domain=" + dom; } catch (e) {}
      if (cookie(VID_COOKIE) === v) return;
    }
    try { document.cookie = VID_COOKIE + base; } catch (e) {} // sem domain: só este host
  }
  function visitorId() {
    var v = cookie(VID_COOKIE);
    if (!v || !UUID_RE.test(v)) { try { v = ls && ls.getItem("tc_vid"); } catch (e) { v = null; } }
    if (!v || !UUID_RE.test(v)) v = uuidv4();
    v = v.toLowerCase();
    saveVidCookie(v); // renova o prazo a cada visita
    try { if (ls) ls.setItem("tc_vid", v); } catch (e) {}
    return v;
  }
  var visitor = visitorId();

  // ---------- event_id e links do checkout ----------
  var eventId = uuidv4();
  var sent = false;         // sessão enviada
  var checkoutSent = false; // clique no checkout avisado ao servidor
  var pixelSent = false;    // InitiateCheckout disparado

  /** Coloca ?src=<event_id> na URL da própria página (mantém os outros parâmetros e o #). */
  function stampPageUrl() {
    try {
      if (!window.history || !history.replaceState) return;
      var u = new URL(location.href);
      if (u.searchParams.get(SRC_PARAM) === eventId) return;
      u.searchParams.set(SRC_PARAM, eventId);
      history.replaceState(history.state, "", u.toString());
    } catch (e) {}
  }
  stampPageUrl(); // o mais cedo possível, antes de outros scripts lerem a URL no clique

  function isCheckout(url) {
    try {
      var host = new URL(url, location.href).hostname.toLowerCase();
      return CHECKOUT_HOSTS.some(function (h) { return host === h || host.slice(-(h.length + 1)) === "." + h; });
    } catch (e) { return false; }
  }
  /** Devolve a URL do checkout com ?src=<event_id> (mantém os outros parâmetros). */
  function decorate(url) {
    try {
      var u = new URL(url, location.href);
      u.searchParams.set(SRC_PARAM, eventId);
      return u.toString();
    } catch (e) { return url; }
  }
  function decorateLinks(root) {
    var links = (root || document).querySelectorAll("a[href]");
    for (var i = 0; i < links.length; i++) {
      if (isCheckout(links[i].href)) links[i].href = decorate(links[i].href);
    }
  }

  function payload() {
    var u = utms();
    return {
      event_id: eventId,
      visitor_id: visitor,
      pixel_event_name: PIXEL_EVENT,
      page_url: location.href.slice(0, 2048),
      referrer: document.referrer ? document.referrer.slice(0, 2048) : null,
      fbp: cookie("_fbp"),
      fbc: fbc(),
      ga_client_id: gaClientId || gaFromCookie(),
      ga_session_id: gaSessionId || gaSessionFromCookie(),
      utm_source: u.utm_source || null,
      utm_medium: u.utm_medium || null,
      utm_campaign: u.utm_campaign || null,
      utm_content: u.utm_content || null,
      utm_term: u.utm_term || null
    };
  }

  /** Envia a sessão uma única vez por event_id. */
  function sendSession() {
    if (sent || !ENDPOINT) return;
    sent = true;
    post(payload());
  }

  /**
   * Fase 6: avisa o clique no checkout (uma vez por event_id). Leva a sessão inteira, então
   * também serve de envio da sessão se o clique vier antes do load. O servidor manda o
   * InitiateCheckout para a CAPI com o mesmo event_id do Pixel (desduplica).
   */
  function sendCheckout() {
    if (checkoutSent || !ENDPOINT) return;
    checkoutSent = true;
    sent = true;
    var p = payload();
    p.checkout = true;
    post(p);
  }

  function post(data) {
    // text/plain = requisição "simples" (sem preflight); keepalive garante o envio mesmo saindo da página.
    var body = JSON.stringify(data);
    try {
      fetch(ENDPOINT, {
        method: "POST", mode: "cors", keepalive: true, credentials: "omit",
        headers: { "content-type": "text/plain;charset=UTF-8" }, body: body
      }).catch(function () {});
    } catch (e) {
      if (navigator.sendBeacon) navigator.sendBeacon(ENDPOINT, new Blob([body], { type: "text/plain" }));
    }
  }

  /** Clique no checkout: Pixel uma vez por event_id e garante que a sessão foi enviada. */
  function track() {
    if (!pixelSent) {
      pixelSent = true;
      if (typeof window.fbq === "function") {
        try { window.fbq("track", PIXEL_EVENT, {}, { eventID: eventId }); } catch (e) {}
      }
    }
    sendCheckout();
  }

  // Clique (esquerdo, do meio ou "abrir em nova aba") em qualquer link de checkout.
  function onClick(ev) {
    var a = ev.target && ev.target.closest ? ev.target.closest("a[href]") : null;
    if (!a || !isCheckout(a.href)) return;
    a.href = decorate(a.href);
    if (ev.type !== "contextmenu") track();
  }
  document.addEventListener("click", onClick, true);
  document.addEventListener("auxclick", onClick, true);
  document.addEventListener("contextmenu", onClick, true);

  function init() {
    stampPageUrl(); // de novo: algum script pode ter reescrito a URL
    decorateLinks();
    loadGaClientId();
    // Links que aparecem depois (popups, conteúdo carregado por JS).
    if (window.MutationObserver) {
      new MutationObserver(function (muts) {
        muts.forEach(function (m) {
          m.addedNodes.forEach(function (n) { if (n.nodeType === 1) decorateLinks(n.parentNode || n); });
        });
      }).observe(document.documentElement, { childList: true, subtree: true });
    }
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();

  // Sessão: 1,5 s depois do load (tempo para o Pixel criar o _fbp); antes disso, se a pessoa sair.
  function sendSoon() { setTimeout(sendSession, 1500); }
  if (document.readyState === "complete") sendSoon();
  else window.addEventListener("load", sendSoon);
  window.addEventListener("pagehide", sendSession);

  // Para botões que não são <a> (ex.: redirecionamento por JS):
  //   location.href = TrackingCapi.checkoutUrl("https://pay.hotmart.com/XXXX");
  window.TrackingCapi = {
    eventId: eventId,
    checkoutUrl: function (url) { track(); return decorate(url); },
    track: track
  };
})();
