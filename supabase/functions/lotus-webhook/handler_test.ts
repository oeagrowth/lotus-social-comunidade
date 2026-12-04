import { assertEquals, jsonResponse, mockFetch, TEST_ENV } from "../_shared/lotus-social/testing.ts";
import { handleWebhook } from "./handler.ts";

const BODY = {
  account_key: "marca",
  source_ref: "notion-1",
  publication_type: "imagem",
  scheduled_at: "2027-01-15T12:00:00-03:00",
  caption: "Legenda",
  media_urls: ["https://x.test/a.jpg"],
};

function req(body: unknown, key = "wk"): Request {
  return new Request("https://supa.test/functions/v1/lotus-webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-lotus-key": key },
    body: JSON.stringify(body),
  });
}

function world(existing: unknown[] = []) {
  return mockFetch((call) => {
    if (call.url.includes("/rest/v1/lotus_posts?select=")) return jsonResponse(existing);
    if (call.url.includes("/rest/v1/lotus_posts?on_conflict=")) return jsonResponse([{ id: 11 }], 201);
    if (call.url.includes("/functions/v1/lotus-social-intake")) return jsonResponse({ ok: true }, 202);
    return jsonResponse({}, 500);
  });
}

Deno.test("webhook: chave errada responde 401", async () => {
  const m = world();
  const res = await handleWebhook(req(BODY, "errada"), { env: TEST_ENV, webhookKey: "wk", fetch: m.fetch });
  assertEquals(res.status, 401);
  assertEquals(m.calls.length, 0);
});

Deno.test("webhook: sem chave configurada nada é aceito", async () => {
  const m = world();
  const res = await handleWebhook(req(BODY, ""), { env: TEST_ENV, webhookKey: "", fetch: m.fetch });
  assertEquals(res.status, 401);
});

Deno.test("webhook: grava o post e chama o intake com post_id", async () => {
  const m = world();
  const res = await handleWebhook(req(BODY), { env: TEST_ENV, webhookKey: "wk", fetch: m.fetch });
  assertEquals(res.status, 202);
  assertEquals((await res.json()).post_id, 11);
  const intake = m.calls.find((c) => c.url.includes("lotus-social-intake"))!;
  assertEquals(JSON.parse(intake.body!), { post_id: 11 });
});

Deno.test("webhook: post já publicado responde 409 sem gravar", async () => {
  const m = world([{ id: 11, completed_at: "2027-01-15T15:00:00Z" }]);
  const res = await handleWebhook(req(BODY), { env: TEST_ENV, webhookKey: "wk", fetch: m.fetch });
  assertEquals(res.status, 409);
  assertEquals(m.calls.filter((c) => c.method === "POST").length, 0);
});

Deno.test("webhook: campos inválidos respondem 400", async () => {
  for (const bad of [
    { ...BODY, publication_type: "video" },
    { ...BODY, scheduled_at: "amanhã" },
    { ...BODY, media_urls: undefined },
    { ...BODY, account_key: "Com Espaço" },
  ]) {
    const res = await handleWebhook(req(bad), { env: TEST_ENV, webhookKey: "wk", fetch: world().fetch });
    assertEquals(res.status, 400);
  }
});
