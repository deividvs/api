// Parser do webhook Hotmart 2.0.0 -> formato neutro de venda.
// Campos conferidos nos payloads guardados em carimbo.eventos (2026-12-12):
//   id, event, version, creation_date; data.purchase.{transaction,status,price,approved_date,order_date};
//   data.product.id; data.buyer.{email,first_name,last_name,name,checkout_phone,address.{city,state,zipcode,country_iso}}.
// data.purchase.origin.{src,sck,xcod} NÃO aparece nos payloads de teste: leitura defensiva, a confirmar com compra real.

export type SaleStatus =
  | "approved" | "completed" | "refunded" | "chargeback" | "canceled" | "disputed" | "expired" | "pending";

// Status pelo nome do evento (mais estável que purchase.status).
const EVENT_STATUS: Record<string, SaleStatus> = {
  PURCHASE_APPROVED: "approved",
  PURCHASE_COMPLETE: "completed",
  PURCHASE_REFUNDED: "refunded",
  PURCHASE_CHARGEBACK: "chargeback",
  PURCHASE_CANCELED: "canceled",
  PURCHASE_PROTEST: "disputed",
  PURCHASE_EXPIRED: "expired",
  PURCHASE_DELAYED: "pending",
  PURCHASE_BILLET_PRINTED: "pending",
};

export interface Delivery {
  deliveryId: string;
  eventType: string;
  transactionId: string | null;
}

export interface Sale {
  transactionId: string;
  status: SaleStatus;
  productId: string | null;
  productName: string | null;
  value: number | null;
  currency: string | null;
  occurredAt: Date;
  srcRaw: string | null;
  sckRaw: string | null;
  buyer: {
    email: unknown; firstName: unknown; lastName: unknown; fullName: unknown;
    phone: unknown; city: unknown; state: unknown; zip: unknown; country: unknown;
  };
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? v as Obj : {});
const s = (v: unknown): string | null =>
  (typeof v === "string" && v.trim()) ? v.trim() : (typeof v === "number" ? String(v) : null);

export function readDelivery(payload: unknown): Delivery | null {
  const p = obj(payload);
  const deliveryId = s(p.id);
  const eventType = s(p.event);
  if (!deliveryId || !eventType) return null;
  return {
    deliveryId: deliveryId.slice(0, 255),
    eventType: eventType.slice(0, 100),
    transactionId: s(obj(obj(p.data).purchase).transaction)?.slice(0, 255) ?? null,
  };
}

/** hottok vem no header x-hotmart-hottok ou, em alguns eventos, no corpo. */
export function readHottok(req: Request, payload: unknown): string | null {
  return req.headers.get("x-hotmart-hottok")?.trim() || s(obj(payload).hottok);
}

function msToDate(v: unknown): Date | null {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v) ? Number(v) : NaN;
  if (!Number.isFinite(n) || n <= 0) return null;
  const d = new Date(n < 1e12 ? n * 1000 : n); // aceita segundos ou milissegundos
  return isNaN(d.getTime()) ? null : d;
}

/** Venda a partir do payload; null se não for evento de compra ou faltar a transação. */
export function readSale(payload: unknown): Sale | null {
  const p = obj(payload);
  const status = EVENT_STATUS[s(p.event) ?? ""];
  if (!status) return null;
  const data = obj(p.data);
  const purchase = obj(data.purchase);
  const transactionId = s(purchase.transaction);
  if (!transactionId) return null;

  const price = obj(purchase.price);
  const value = typeof price.value === "number" && price.value >= 0 ? Math.round(price.value * 100) / 100 : null;
  const cur = s(price.currency_value)?.toUpperCase() ?? null;
  const origin = obj(purchase.origin);
  const buyer = obj(data.buyer);
  const addr = obj(buyer.address);

  return {
    transactionId: transactionId.slice(0, 255),
    status,
    productId: s(obj(data.product).id),
    productName: s(obj(data.product).name)?.slice(0, 100) ?? null,
    value,
    currency: cur && /^[A-Z]{3}$/.test(cur) ? cur : null,
    occurredAt: msToDate(purchase.approved_date) ?? msToDate(purchase.order_date) ??
      msToDate(p.creation_date) ?? new Date(),
    srcRaw: (s(origin.src) ?? s(origin.xcod) ?? s(origin.sck))?.slice(0, 1024) ?? null,
    sckRaw: s(origin.sck)?.slice(0, 1024) ?? null,
    buyer: {
      email: buyer.email,
      firstName: buyer.first_name,
      lastName: buyer.last_name,
      fullName: buyer.name,
      phone: buyer.checkout_phone ?? buyer.phone,
      city: addr.city,
      state: addr.state,
      zip: addr.zipcode,
      country: addr.country_iso ?? obj(purchase.checkout_country).iso,
    },
  };
}

/** Separa "Nome Sobrenome" quando first_name/last_name não vierem. */
export function splitName(full: unknown): { first: string | null; last: string | null } {
  const parts = (typeof full === "string" ? full : "").trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return { first: null, last: null };
  return { first: parts[0], last: parts.length > 1 ? parts[parts.length - 1] : null };
}

/** utm_content = adset.name + "_" + ad.name. Split no último "_"; ambíguo se houver mais de um. */
export function splitUtmContent(v: string | null): { adset: string | null; ad: string | null; ambiguo: boolean | null } {
  if (!v) return { adset: null, ad: null, ambiguo: null };
  const i = v.lastIndexOf("_");
  if (i <= 0 || i === v.length - 1) return { adset: null, ad: null, ambiguo: true };
  return { adset: v.slice(0, i), ad: v.slice(i + 1), ambiguo: v.indexOf("_") !== i };
}

/**
 * sck dos anúncios da Meta: "fb|{{campaign.id}}|{{adset.id}}|{{ad.id}}|{{placement}}" (url_tags dos criativos).
 * Devolve os IDs só se o formato bater (IDs numéricos); senão, tudo null.
 */
export function parseSck(v: string | null): {
  campaignId: string | null; adsetId: string | null; adId: string | null; placement: string | null;
} {
  const vazio = { campaignId: null, adsetId: null, adId: null, placement: null };
  if (!v) return vazio;
  const p = v.split("|");
  if (p[0] !== "fb" || p.length < 4) return vazio;
  const id = (x: string | undefined) => (x && /^\d{5,25}$/.test(x) ? x : null);
  const campaignId = id(p[1]);
  if (!campaignId) return vazio;
  const placement = p[4] && /^[A-Za-z0-9_ .-]{1,64}$/.test(p[4]) ? p[4] : null;
  return { campaignId, adsetId: id(p[2]), adId: id(p[3]), placement };
}
