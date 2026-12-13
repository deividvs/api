// deno test supabase/functions/_shared/  — dados 100% sintéticos (estrutura igual à do webhook 2.0.0).
import { assert, assertEquals } from "jsr:@std/assert@1";
import { parseSck, readDelivery, readHottok, readSale, splitName, splitUtmContent } from "./parsers/hotmart.ts";
import { redact } from "./redact.ts";
import * as h from "./hash.ts";

const EVENT_ID = "3f2b8c1e-5d4a-4b7e-9c2d-1a2b3c4d5e6f";
const payload = (event: string, extra: Record<string, unknown> = {}) => ({
  id: "entrega-123",
  event,
  version: "2.0.0",
  creation_date: 1797000000000,
  data: {
    product: { id: 4242, name: "Curso Teste" },
    buyer: {
      email: "  Fulano.Teste@Exemplo.COM ",
      first_name: "Fulano",
      last_name: "da Silva-Teste",
      name: "Fulano da Silva-Teste",
      checkout_phone: "(11) 98765-4321",
      document: "00000000000",
      address: { city: "São Paulo", state: "SP", zipcode: "01310-100", country_iso: "BR", address: "Rua X" },
    },
    purchase: {
      transaction: "HP0000000001",
      status: "APPROVED",
      approved_date: 1797000123000,
      order_date: 1797000000000,
      price: { value: 497.9, currency_value: "brl" },
      origin: { src: EVENT_ID },
      ...extra,
    },
  },
});

Deno.test("delivery: id, evento e transação", () => {
  assertEquals(readDelivery(payload("PURCHASE_APPROVED")), {
    deliveryId: "entrega-123", eventType: "PURCHASE_APPROVED", transactionId: "HP0000000001",
  });
  assertEquals(readDelivery({ event: "X" }), null);
});

Deno.test("hottok: header ou corpo", () => {
  const r1 = new Request("https://x", { headers: { "x-hotmart-hottok": " abc " } });
  assertEquals(readHottok(r1, {}), "abc");
  assertEquals(readHottok(new Request("https://x"), { hottok: "def" }), "def");
  assertEquals(readHottok(new Request("https://x"), {}), null);
});

Deno.test("venda: campos principais", () => {
  const s = readSale(payload("PURCHASE_APPROVED"))!;
  assertEquals(s.transactionId, "HP0000000001");
  assertEquals(s.status, "approved");
  assertEquals(s.productId, "4242");
  assertEquals(s.value, 497.9);
  assertEquals(s.currency, "BRL");
  assertEquals(s.occurredAt.getTime(), 1797000123000);
  assertEquals(s.srcRaw, EVENT_ID);
});

Deno.test("venda: status pelo evento; não-compra devolve null", () => {
  assertEquals(readSale(payload("PURCHASE_REFUNDED"))!.status, "refunded");
  assertEquals(readSale(payload("PURCHASE_BILLET_PRINTED"))!.status, "pending");
  assertEquals(readSale(payload("CLUB_FIRST_ACCESS")), null);
  assertEquals(readSale(payload("PURCHASE_OUT_OF_SHOPPING_CART")), null);
});

Deno.test("venda: src com reserva em xcod/sck; sem origem = null", () => {
  assertEquals(readSale(payload("PURCHASE_APPROVED", { origin: { xcod: "x1" } }))!.srcRaw, "x1");
  assertEquals(readSale(payload("PURCHASE_APPROVED", { origin: { sck: "s1" } }))!.srcRaw, "s1");
  assertEquals(readSale(payload("PURCHASE_APPROVED", { origin: undefined }))!.srcRaw, null);
});

Deno.test("redact: nada pessoal sobra no inbox", () => {
  const p = payload("PURCHASE_APPROVED");
  (p.data.product as Record<string, unknown>).support_email = "suporte@produtor.com";
  const r = JSON.stringify(redact({ ...p, hottok: "segredo" }));
  for (const pii of ["produtor.com", "Fulano", "Exemplo", "98765", "00000000000", "01310", "São Paulo", "Rua X", "segredo"]) {
    assert(!r.includes(pii), `vazou: ${pii}`);
  }
  assert(r.includes("HP0000000001") && r.includes("497.9") && r.includes(EVENT_ID));
});

Deno.test("normalização antes do hash", () => {
  assertEquals(h.normEmail("  Fulano.Teste@Exemplo.COM "), "fulano.teste@exemplo.com");
  assertEquals(h.normEmail("sem-arroba"), null);
  assertEquals(h.normPhone("(11) 98765-4321", "BR"), "5511987654321");
  assertEquals(h.normPhone("+55 11 98765-4321", "BR"), "5511987654321");
  assertEquals(h.normPhone("011 98765-4321"), "5511987654321");
  assertEquals(h.normName("da Silva-Teste"), "da silvateste");
  assertEquals(h.normName("José"), "josé");
  assertEquals(h.normCity("São Paulo"), "sãopaulo");
  assertEquals(h.normState("SP"), "sp");
  assertEquals(h.normState("São Paulo"), null);
  assertEquals(h.normZip("01310-100"), "01310100");
  assertEquals(h.normCountry("BR"), "br");
});

Deno.test("sha256 hex conhecido", async () => {
  // sha256("test")
  assertEquals(await h.sha256Hex("test"), "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08");
  assertEquals(await h.hashOrNull(null), null);
});

Deno.test("nome completo e utm_content", () => {
  assertEquals(splitName("Fulano de Tal"), { first: "Fulano", last: "Tal" });
  assertEquals(splitName(""), { first: null, last: null });
  assertEquals(splitUtmContent("conjunto1_anuncio2"), { adset: "conjunto1", ad: "anuncio2", ambiguo: false });
  assertEquals(splitUtmContent("conj_um_anuncio"), { adset: "conj_um", ad: "anuncio", ambiguo: true });
  assertEquals(splitUtmContent(null), { adset: null, ad: null, ambiguo: null });
});

Deno.test("sck: guarda o sck mesmo com src e separa os IDs da Meta", () => {
  const sale = readSale(payload("PURCHASE_APPROVED", {
    origin: { src: EVENT_ID, sck: "fb|120247990402900390|120248999129060390|120249790818740390|Instagram_Feed" },
  }))!;
  assertEquals(sale.srcRaw, EVENT_ID);
  assertEquals(parseSck(sale.sckRaw), {
    campaignId: "120247990402900390", adsetId: "120248999129060390",
    adId: "120249790818740390", placement: "Instagram_Feed",
  });
});

Deno.test("sck: formatos que não são da Meta viram null", () => {
  const vazio = { campaignId: null, adsetId: null, adId: null, placement: null };
  assertEquals(parseSck(null), vazio);
  assertEquals(parseSck("ckt_cross_white"), vazio);
  assertEquals(parseSck("v3_24321e7f-0daa-4344-a53d-db07f7a4cd2b_6ae519cacede0556eb8918bf_0"), vazio);
  assertEquals(parseSck("fb|{{campaign.id}}|x|y|z"), vazio);
  assertEquals(parseSck("fb|123456|abc|789012|<script>").placement, null);
});
