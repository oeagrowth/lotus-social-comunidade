import { assertEquals, assertStringIncludes } from "./testing.ts";
import { isAuthorized, timingSafeEqual, unauthorizedResponse } from "./auth.ts";
import { INTERNAL_KEY, SERVICE_KEY, TEST_ENV } from "./testing.ts";

const URL_ = "https://supa.test/functions/v1/x";

Deno.test("chave interna no header autoriza", () => {
  const req = new Request(URL_, { headers: { "x-lotus-social-key": INTERNAL_KEY } });
  assertEquals(isAuthorized(req, TEST_ENV), true);
});

Deno.test("service role em Bearer autoriza", () => {
  const req = new Request(URL_, { headers: { Authorization: `Bearer ${SERVICE_KEY}` } });
  assertEquals(isAuthorized(req, TEST_ENV), true);
});

Deno.test("chave errada ou ausente não autoriza", () => {
  assertEquals(isAuthorized(new Request(URL_), TEST_ENV), false);
  assertEquals(
    isAuthorized(new Request(URL_, { headers: { "x-lotus-social-key": "errada" } }), TEST_ENV),
    false,
  );
  assertEquals(
    isAuthorized(new Request(URL_, { headers: { Authorization: "Bearer errada" } }), TEST_ENV),
    false,
  );
});

Deno.test("falha fechada: sem segredo configurado ninguém entra, nem com chave vazia", () => {
  const empty = { supabaseUrl: "https://supa.test", serviceRoleKey: "", internalKey: "" };
  assertEquals(isAuthorized(new Request(URL_, { headers: { "x-lotus-social-key": "" } }), empty), false);
  assertEquals(isAuthorized(new Request(URL_, { headers: { Authorization: "Bearer " } }), empty), false);
});

Deno.test("timingSafeEqual compara strings de tamanhos diferentes", () => {
  assertEquals(timingSafeEqual("abc", "abc"), true);
  assertEquals(timingSafeEqual("abc", "abcd"), false);
  assertEquals(timingSafeEqual("", "a"), false);
});

Deno.test("resposta 401 é JSON sem detalhes do segredo", async () => {
  const res = unauthorizedResponse();
  assertEquals(res.status, 401);
  const text = await res.text();
  assertEquals(text.includes(INTERNAL_KEY), false);
  assertEquals(JSON.parse(text).ok, false);
});
