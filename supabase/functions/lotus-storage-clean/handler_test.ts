import { assertEquals, assertStringIncludes } from "../_shared/lotus-social/testing.ts";
import { handleStorageClean } from "./handler.ts";
import { clock, INTERNAL_KEY, jsonResponse, mockFetch, TEST_ENV } from "../_shared/lotus-social/testing.ts";

const { now } = clock("2026-12-31T12:00:00Z");

const expired = [{
  r_task_id: 555,
  r_project_id: "96",
  r_published_at: "2026-11-01T12:00:00.000Z",
  r_storage_paths: ["96/555/snap/asset-01.jpg", "96/555/snap/asset-02.jpg", "96/555/snap/reel-cover.jpg"],
}];

function request(body: string | null, withKey = true) {
  return new Request("https://supa.test/functions/v1/lotus-storage-clean", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(withKey ? { "x-lotus-social-key": INTERNAL_KEY } : {}),
    },
    body,
  });
}

function happyMock(markResult: boolean = true) {
  return mockFetch((call) => {
    if (call.url.endsWith("/rest/v1/rpc/lotus_social_list_expired_snapshots")) return jsonResponse(expired);
    if (call.url.endsWith("/rest/v1/rpc/lotus_social_mark_snapshot_deleted")) return jsonResponse(markResult);
    if (call.url.includes("/storage/v1/object/")) return new Response(null, { status: 200 });
    if (call.url.endsWith("/functions/v1/lotus-sos")) return jsonResponse({ ok: true });
    return new Response(null, { status: 500 });
  });
}

Deno.test("storage-clean: sem autorização responde 401 e não lê nada", async () => {
  const mock = happyMock();
  const res = await handleStorageClean(request("{}", false), { env: TEST_ENV, fetch: mock.fetch, now });
  assertEquals(res.status, 401);
  assertEquals(mock.calls.length, 0);
});

Deno.test("storage-clean: corpo com JSON inválido responde 400 sem tocar no banco", async () => {
  const mock = happyMock();
  const res = await handleStorageClean(request("{não é json"), { env: TEST_ENV, fetch: mock.fetch, now });
  assertEquals(res.status, 400);
  assertEquals(mock.calls.length, 0);
});

Deno.test("storage-clean: corpo vazio vale {} e corpo array é rejeitado", async () => {
  const empty = happyMock();
  const ok = await handleStorageClean(request(""), { env: TEST_ENV, fetch: empty.fetch, now });
  assertEquals(ok.status, 200);

  const array = happyMock();
  const bad = await handleStorageClean(request("[1,2]"), { env: TEST_ENV, fetch: array.fetch, now });
  assertEquals(bad.status, 400);
});

Deno.test("storage-clean: dry_run lista candidatos sem remover nem marcar", async () => {
  const mock = happyMock();
  const res = await handleStorageClean(request('{"dry_run":true}'), { env: TEST_ENV, fetch: mock.fetch, now });
  const body = await res.json();
  assertEquals(body.candidates, [555]);
  assertEquals(mock.calls.filter((c) => c.method !== "POST" || c.url.includes("/storage/")).length, 0);
});

Deno.test("storage-clean: remove os arquivos e marca pela RPC com os mesmos caminhos", async () => {
  const mock = happyMock(true);
  const res = await handleStorageClean(request("{}"), { env: TEST_ENV, fetch: mock.fetch, now });
  const body = await res.json();
  assertEquals(body.cleaned, [555]);
  assertEquals(body.ok, true);

  const del = mock.calls.find((c) => c.method === "DELETE");
  assertEquals(del?.url, "https://supa.test/storage/v1/object/lotus-social-snapshots");
  assertEquals(JSON.parse(del?.body ?? "{}").prefixes.length, 3);

  const mark = mock.calls.find((c) => c.url.endsWith("/rpc/lotus_social_mark_snapshot_deleted"));
  const markBody = JSON.parse(mark?.body ?? "{}");
  assertEquals(markBody.p_task_id, 555);
  assertEquals(markBody.p_published_at, "2026-11-01T12:00:00.000Z");
  assertEquals(markBody.p_retention_days, 30);
  assertEquals(markBody.p_storage_paths.length, 3);
  // Nenhuma escrita direta na tarefa: só a RPC altera o metadata.
  assertEquals(mock.calls.some((c) => c.method === "PATCH"), false);
  // Remoção antes da marcação.
  const order = mock.calls.map((c) => c.method === "DELETE" ? "delete" : c.url.endsWith("mark_snapshot_deleted") ? "mark" : "");
  assertEquals(order.indexOf("delete") < order.indexOf("mark"), true);
});

Deno.test("storage-clean: marcação recusada vira falha e aciona o SOS", async () => {
  const mock = happyMock(false);
  const res = await handleStorageClean(request("{}"), { env: TEST_ENV, fetch: mock.fetch, now });
  const body = await res.json();
  assertEquals(body.ok, false);
  assertEquals(body.failed, [555]);
  const sos = mock.calls.find((c) => c.url.endsWith("/functions/v1/lotus-sos"));
  assertEquals(sos !== undefined, true);
  assertStringIncludes(sos?.body ?? "", "Tarefa 555");
});

Deno.test("storage-clean: limite acima de 200 é reduzido a 200 na RPC", async () => {
  const mock = happyMock();
  await handleStorageClean(request('{"limit":9999}'), { env: TEST_ENV, fetch: mock.fetch, now });
  const list = mock.calls.find((c) => c.url.endsWith("/rpc/lotus_social_list_expired_snapshots"));
  assertEquals(JSON.parse(list?.body ?? "{}").p_limit, 200);
  assertEquals(JSON.parse(list?.body ?? "{}").p_retention_days, 30);
});
