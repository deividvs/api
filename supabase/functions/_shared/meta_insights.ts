// Fase 5: gasto diário por anúncio vindo da Meta Marketing API.
// Doc lida em 2026-12-13 (developers.facebook.com/docs/marketing-api/insights e reference/ad-account/insights):
//   Versão atual: v27.0 (04/11/2026). GET /act_{id}/insights?level=ad&time_increment=1&time_range={"since","until"}
//   spend vem como texto, na moeda da conta (unidade cheia, não centavos). Datas no fuso da conta.
//   Números podem mudar por até 28 dias ("do not change after 28 days"). Paginação: paging.next.
//   Permissão: ads_read. Erros de limite: code 4/17/613 (e 80004 para conta de anúncios).

export const CAMPOS = [
  "account_id", "account_currency", "campaign_id", "campaign_name", "adset_id", "adset_name",
  "ad_id", "ad_name", "spend", "impressions", "clicks", "date_start",
  // Fase 7a (doc reference/ad-account/insights e ads-action-stats, lida em 2026-12-18):
  "inline_link_clicks", "actions", "video_p75_watched_actions",
];

export interface LinhaGasto {
  account_id: string;
  date: string;
  campaign_id: string | null;
  campaign_name: string | null;
  adset_id: string | null;
  adset_name: string | null;
  ad_id: string;
  ad_name: string | null;
  spend: number;
  impressions: number;
  clicks: number;
  currency: string | null;
  link_clicks: number;
  page_views: number;
  checkouts: number;
  compras_pixel: number;
  video_p75: number;
}

const ID = /^\d{5,25}$/;
const DATA = /^\d{4}-\d{2}-\d{2}$/;
const txt = (v: unknown, max = 500) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
const num = (v: unknown) => {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : 0;
};
const id = (v: unknown) => {
  const s = typeof v === "number" ? String(v) : txt(v, 25);
  return s && ID.test(s) ? s : null;
};

/** Valor de um action_type numa lista de AdsActionStats ({action_type, value}); 0 se não vier. */
export function acao(lista: unknown, tipo: string): number {
  if (!Array.isArray(lista)) return 0;
  const a = lista.find((x) => x && typeof x === "object" && (x as Record<string, unknown>).action_type === tipo);
  return a ? Math.round(num((a as Record<string, unknown>).value)) : 0;
}

/** Soma de uma lista de AdsActionStats (vídeo 75% costuma vir com um item só, video_view). */
const somaAcoes = (lista: unknown) =>
  Array.isArray(lista) ? lista.reduce((t, x) => t + Math.round(num((x as Record<string, unknown>)?.value)), 0) : 0;

/** Primeiro tipo presente (os tipos "omni" já agrupam os outros; somar contaria em dobro). */
const primeira = (lista: unknown, tipos: string[]) => {
  for (const t of tipos) {
    const v = acao(lista, t);
    if (v > 0) return v;
  }
  return 0;
};

/** Converte uma linha da API; null se faltar o essencial (conta, data, anúncio). */
export function normalizar(r: Record<string, unknown>): LinhaGasto | null {
  const account_id = id(r.account_id);
  const ad_id = id(r.ad_id);
  const date = txt(r.date_start, 10);
  if (!account_id || !ad_id || !date || !DATA.test(date)) return null;
  const cur = txt(r.account_currency, 3)?.toUpperCase() ?? null;
  return {
    account_id,
    date,
    campaign_id: id(r.campaign_id),
    campaign_name: txt(r.campaign_name),
    adset_id: id(r.adset_id),
    adset_name: txt(r.adset_name),
    ad_id,
    ad_name: txt(r.ad_name),
    spend: Math.round(num(r.spend) * 100) / 100,
    impressions: Math.round(num(r.impressions)),
    clicks: Math.round(num(r.clicks)),
    currency: cur && /^[A-Z]{3}$/.test(cur) ? cur : null,
    link_clicks: Math.round(num(r.inline_link_clicks)),
    page_views: acao(r.actions, "landing_page_view"),
    checkouts: primeira(r.actions, ["omni_initiated_checkout", "offsite_conversion.fb_pixel_initiate_checkout"]),
    compras_pixel: primeira(r.actions, ["omni_purchase", "offsite_conversion.fb_pixel_purchase"]),
    video_p75: somaAcoes(r.video_p75_watched_actions),
  };
}

/** Janela [desde, ate] em datas de São Paulo: `dias` para trás até hoje (máx. 90). */
export function janela(dias: number, agora = new Date()): { desde: string; ate: string } {
  const d = Math.min(Math.max(Math.floor(dias) || 1, 1), 90);
  const fmt = (t: Date) => t.toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
  return { desde: fmt(new Date(agora.getTime() - (d - 1) * 864e5)), ate: fmt(agora) };
}

export interface MetaAdsConfig {
  token: string;
  version: string;
  contas: string[];
}

export function metaAdsConfig(): MetaAdsConfig | null {
  // Token próprio (ads_read); se não houver, tenta o da CAPI (mesmo usuário do sistema, se tiver ads_read).
  const token = (Deno.env.get("META_ADS_TOKEN") || Deno.env.get("META_CAPI_TOKEN") || "").trim();
  const contas = (Deno.env.get("META_AD_ACCOUNT_IDS") ?? "")
    .split(",").map((c) => c.trim().replace(/^act_/, "")).filter((c) => ID.test(c));
  if (!token || !contas.length) return null;
  const v = Deno.env.get("META_GRAPH_VERSION")?.trim() || "v27.0";
  return { token, contas, version: /^v\d+\.\d+$/.test(v) ? v : "v27.0" };
}

export function urlInsights(cfg: MetaAdsConfig, conta: string, desde: string, ate: string): string {
  const p = new URLSearchParams({
    level: "ad",
    time_increment: "1",
    time_range: JSON.stringify({ since: desde, until: ate }),
    fields: CAMPOS.join(","),
    limit: "500",
    access_token: cfg.token,
  });
  return `https://graph.facebook.com/${cfg.version}/act_${conta}/insights?${p}`;
}

/** Busca todas as páginas de uma conta. Nunca devolve o token em mensagens de erro. */
export async function buscarConta(
  cfg: MetaAdsConfig, conta: string, desde: string, ate: string, fetcher = fetch,
): Promise<{ linhas: LinhaGasto[]; descartadas: number }> {
  let url: string | null = urlInsights(cfg, conta, desde, ate);
  const linhas: LinhaGasto[] = [];
  let descartadas = 0, paginas = 0;
  while (url && paginas < 50) {
    paginas++;
    const res = await fetcher(url, { signal: AbortSignal.timeout(30_000) });
    let json: Record<string, unknown> = {};
    try {
      json = await res.json();
    } catch { /* corpo não-JSON */ }
    if (!res.ok || json.error) {
      const e = (json.error ?? {}) as Record<string, unknown>;
      throw new Error(`conta ${conta}: HTTP ${res.status} code ${e.code ?? "?"} ${String(e.message ?? "").slice(0, 200)}`);
    }
    for (const r of (json.data as Record<string, unknown>[] | undefined) ?? []) {
      const l = normalizar(r);
      if (l) linhas.push(l);
      else descartadas++;
    }
    const next = ((json.paging ?? {}) as Record<string, unknown>).next;
    url = typeof next === "string" && next.startsWith("https://graph.facebook.com/") ? next : null;
  }
  return { linhas, descartadas };
}

/**
 * Sincroniza a janela de todas as contas: apaga o que havia na janela de cada conta e grava de novo
 * (assim anúncios que deixaram de gastar zeram). Uma transação por conta.
 */
// deno-lint-ignore no-explicit-any
export async function sincronizar(sql: any, dias: number, fetcher = fetch) {
  const cfg = metaAdsConfig();
  if (!cfg) return { configurado: false };
  const { desde, ate } = janela(dias);
  const contas: Record<string, unknown>[] = [];
  for (const conta of cfg.contas) {
    try {
      const { linhas, descartadas } = await buscarConta(cfg, conta, desde, ate, fetcher);
      // deno-lint-ignore no-explicit-any
      await sql.begin(async (tx: any) => {
        await tx`delete from tracking.meta_ad_spend where account_id = ${conta} and date between ${desde} and ${ate}`;
        for (let i = 0; i < linhas.length; i += 500) {
          await tx`insert into tracking.meta_ad_spend ${tx(linhas.slice(i, i + 500))}
                   on conflict (account_id, date, ad_id) do update set
                     spend = excluded.spend, impressions = excluded.impressions, clicks = excluded.clicks,
                     link_clicks = excluded.link_clicks, page_views = excluded.page_views, checkouts = excluded.checkouts,
                     compras_pixel = excluded.compras_pixel, video_p75 = excluded.video_p75,
                     campaign_id = excluded.campaign_id, campaign_name = excluded.campaign_name,
                     adset_id = excluded.adset_id, adset_name = excluded.adset_name, ad_name = excluded.ad_name,
                     currency = excluded.currency, updated_at = now()`;
        }
      });
      contas.push({ conta, linhas: linhas.length, descartadas, gasto: linhas.reduce((s, l) => s + l.spend, 0) });
    } catch (e) {
      const msg = (e as Error).message.replaceAll(cfg.token, "***").slice(0, 300);
      console.error("meta-insights:", msg);
      contas.push({ conta, erro: msg });
    }
  }
  return { configurado: true, desde, ate, contas };
}
