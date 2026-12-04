import { createDb, DbError } from "./db.ts";
import { abortedBody, assert, assertEquals, mockFetch, TEST_ENV } from "./testing.ts";

Deno.test("ensureOk: abort durante a leitura do erro do banco sobe como abort, não vira DbError", async () => {
  const { fetch } = mockFetch(() => abortedBody(500));
  const db = createDb(TEST_ENV, fetch);
  let error: unknown = null;
  try {
    await db.select("lotus_posts", "id=eq.1");
  } catch (err) {
    error = err;
  }
  assert(!(error instanceof DbError), "não deve ser DbError");
  assertEquals((error as { name?: string }).name, "TimeoutError");
});

Deno.test("ensureOk: falha de leitura que não é abort vira DbError genérico, sem detalhe do corpo", async () => {
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.error(new TypeError("corpo corrompido"));
    },
  });
  const { fetch } = mockFetch(() => new Response(body, { status: 500 }));
  const db = createDb(TEST_ENV, fetch);
  let error: unknown = null;
  try {
    await db.rpc("lotus_social_claim_due_tasks", {});
  } catch (err) {
    error = err;
  }
  assert(error instanceof DbError, "deve ser DbError");
  assertEquals((error as DbError).status, 500);
  assertEquals((error as DbError).code, null);
  assertEquals((error as DbError).message, "Falha ao executar lotus_social_claim_due_tasks (HTTP 500).");
});
