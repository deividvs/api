// deno test supabase/functions/_shared/
import { assertEquals } from "jsr:@std/assert@1";
import * as v from "./validate.ts";
import { matchOrigin } from "./cors.ts";

Deno.test("event_id: só UUID v4", () => {
  assertEquals(v.isUuidV4("3f2b8c1e-5d4a-4b7e-9c2d-1a2b3c4d5e6f"), true);
  assertEquals(v.isUuidV4("3f2b8c1e-5d4a-1b7e-9c2d-1a2b3c4d5e6f"), false); // versão 1
  assertEquals(v.isUuidV4("nao-e-uuid"), false);
  assertEquals(v.isUuidV4(123), false);
});

Deno.test("fbp e fbc no formato da Meta", () => {
  assertEquals(v.fbp("fb.1.1596403881668.1116446470"), "fb.1.1596403881668.1116446470");
  assertEquals(v.fbp("fb.1.abc.1"), null);
  const fbc = "fb.1.1554763741205.AbCdEfGhIjKlMnOpQrStUvWxYz1234567890";
  assertEquals(v.fbc(fbc), fbc); // preserva maiúsculas
  assertEquals(v.fbc("fb.1.1554763741205.<script>"), null);
  // 5º segmento (sufixo do Pixel atual)
  assertEquals(v.fbp("fb.1.1796000000000.123456789012345678.AQABAQAB"), "fb.1.1796000000000.123456789012345678.AQABAQAB");
  assertEquals(v.fbc("fb.1.1554763741205.IwAR3xYz.AQABAQAB"), "fb.1.1554763741205.IwAR3xYz.AQABAQAB");
  assertEquals(v.fbp("fb.1.1796000000000.1.a.b"), null);
});

Deno.test("client_id do GA4", () => {
  assertEquals(v.gaClientId("1234567890.1700000000"), "1234567890.1700000000");
  assertEquals(v.gaClientId("GA1.1.123.456"), null);
});

Deno.test("texto: tira controle, apara e corta", () => {
  assertEquals(v.text("  a\u0000b\n ", 10), "ab");
  assertEquals(v.text("x".repeat(600), 500)?.length, 500);
  assertEquals(v.text("   ", 10), null);
  assertEquals(v.text(5, 10), null);
});

Deno.test("URL: só http(s)", () => {
  assertEquals(v.httpUrl("https://site.com/p?utm_source=fb"), "https://site.com/p?utm_source=fb");
  assertEquals(v.httpUrl("javascript:alert(1)"), null);
  assertEquals(v.httpUrl("https://site.com/" + "a".repeat(3000)), null);
});

Deno.test("IP do x-forwarded-for", () => {
  const req = (h: Record<string, string>) => new Request("https://x", { headers: h });
  assertEquals(v.clientIp(req({ "x-forwarded-for": "177.10.20.30, 10.0.0.1" })), "177.10.20.30");
  assertEquals(v.clientIp(req({ "x-forwarded-for": "2804:14C::1" })), "2804:14c::1");
  assertEquals(v.clientIp(req({ "x-forwarded-for": "999.1.1.1" })), null);
  assertEquals(v.clientIp(req({})), null);
});

Deno.test("CORS: só origens da allowlist", () => {
  Deno.env.set("TRACKING_ALLOWED_ORIGINS", "https://meusite.com.br, https://www.meusite.com.br/");
  const req = (o?: string) => new Request("https://x", { headers: o ? { origin: o } : {} });
  assertEquals(matchOrigin(req("https://www.meusite.com.br")), "https://www.meusite.com.br");
  assertEquals(matchOrigin(req("https://MEUSITE.com.br")), "https://MEUSITE.com.br");
  assertEquals(matchOrigin(req("https://outro.com")), null);
  assertEquals(matchOrigin(req()), null);
});
