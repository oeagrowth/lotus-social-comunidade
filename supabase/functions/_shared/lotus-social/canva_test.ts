// Testes do OAuth do Canva: rotação do refresh_token (CAS), lease, timeout e erros transitórios.
// Sem rede: fetch e banco simulados.

import { assert, assertEquals, assertStringIncludes, clock, jsonResponse } from "./testing.ts";
import { CANVA_TOKEN_URL, CanvaError, getCanvaAccessToken } from "./canva.ts";
import type { Db } from "./db.ts";

const OWNER = "a0000000-0000-4000-8000-000000000002";
const START = "2026-11-27T12:00:00.000Z";
const EXPIRED = "2020-01-01T00:00:00.000Z";
const FAR_FUTURE = "2099-01-01T00:00:00.000Z";

function creds(overrides: Record<string, unknown> = {}) {
  return {
    r_account_key: "canva",
    r_platform: "canva",
    r_client_id: "client",
    r_client_secret: "secret",
    r_access_token: "access-antigo",
    r_refresh_token: "refresh-antigo",
    r_access_token_expires_at: EXPIRED,
    r_refresh_lease_owner: null,
    r_refresh_lease_expires_at: null,
    r_meta: null,
    ...overrides,
  };
}

interface RpcCall {
  name: string;
  args: Record<string, unknown>;
}

/** Banco simulado: só RPC, com handlers por nome. Uma RPC sem handler falha o teste. */
function fakeDb(handlers: Record<string, (args: Record<string, unknown>) => unknown>) {
  const calls: RpcCall[] = [];
  const db = {
    rpc(name: string, args: Record<string, unknown>) {
      calls.push({ name, args });
      const handler = handlers[name];
      if (!handler) return Promise.reject(new Error(`rpc não prevista no teste: ${name}`));
      return Promise.resolve(handler(args));
    },
  } as unknown as Db;
  return { db, calls };
}

/** fetch simulado que guarda init (corpo, headers e signal) de cada chamada. */
function captureFetch(respond: (init: RequestInit | undefined) => Response | Promise<Response>) {
  const seen: Array<{ url: string; init: RequestInit | undefined }> = [];
  const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    seen.push({ url, init });
    return Promise.resolve(respond(init));
  }) as typeof fetch;
  return { fetch: fetchImpl, seen };
}

function depsFor(db: Db, fetchImpl: typeof fetch, time = clock(START)) {
  return { db, fetch: fetchImpl, now: time.now, sleep: time.sleep, owner: OWNER };
}

Deno.test("canva: token válido é reutilizado sem chamar o Canva nem pegar lease", async () => {
  const { db, calls } = fakeDb({
    lotus_social_get_credentials: () => [creds({ r_access_token_expires_at: FAR_FUTURE })],
  });
  const cap = captureFetch(() => jsonResponse({}));
  const token = await getCanvaAccessToken(depsFor(db, cap.fetch));

  assertEquals(token, "access-antigo");
  assertEquals(cap.seen.length, 0);
  assertEquals(calls.filter((c) => c.name === "lotus_social_acquire_refresh_lease").length, 0);
});

Deno.test("canva: rotação grava o refresh_token novo com CAS sobre o atual e libera o lease", async () => {
  const { db, calls } = fakeDb({
    lotus_social_get_credentials: () => [creds()],
    lotus_social_acquire_refresh_lease: () => true,
    lotus_social_save_tokens: () => true,
    lotus_social_release_refresh_lease: () => null,
  });
  const cap = captureFetch(() =>
    jsonResponse({ access_token: "access-novo", refresh_token: "refresh-novo", expires_in: 3600 })
  );
  const token = await getCanvaAccessToken(depsFor(db, cap.fetch));

  assertEquals(token, "access-novo");
  assertEquals(cap.seen[0].url, CANVA_TOKEN_URL);
  const headers = new Headers(cap.seen[0].init?.headers);
  assert(headers.get("authorization")?.startsWith("Basic "), "deve usar Basic");
  assertStringIncludes(String(cap.seen[0].init?.body), "refresh_token=refresh-antigo");

  const save = calls.find((c) => c.name === "lotus_social_save_tokens")?.args ?? {};
  assertEquals(save.p_expected_refresh_token, "refresh-antigo");
  assertEquals(save.p_refresh_token, "refresh-novo");
  assertEquals(save.p_access_token, "access-novo");
  assertEquals(save.p_owner, OWNER);
  assert(calls.some((c) => c.name === "lotus_social_release_refresh_lease"), "lease deve ser liberado");
});

Deno.test("canva: CAS perdido (refresh_token trocado por outra execução) lança erro e libera o lease", async () => {
  const { db, calls } = fakeDb({
    lotus_social_get_credentials: () => [creds()],
    lotus_social_acquire_refresh_lease: () => true,
    lotus_social_save_tokens: () => false,
    lotus_social_release_refresh_lease: () => null,
  });
  const cap = captureFetch(() => jsonResponse({ access_token: "access-novo", refresh_token: "refresh-novo" }));

  let caught: unknown = null;
  try {
    await getCanvaAccessToken(depsFor(db, cap.fetch));
  } catch (error) {
    caught = error;
  }
  assert(caught instanceof CanvaError, "deve lançar CanvaError");
  assertStringIncludes((caught as Error).message, "outra execução");
  assert(calls.some((c) => c.name === "lotus_social_release_refresh_lease"), "lease deve ser liberado mesmo assim");
});

Deno.test("canva: lease nunca obtido após 5 tentativas não chama o Canva", async () => {
  const time = clock(START);
  const { db, calls } = fakeDb({
    lotus_social_get_credentials: () => [creds()],
    lotus_social_acquire_refresh_lease: () => false,
  });
  const cap = captureFetch(() => jsonResponse({}));

  let caught: unknown = null;
  try {
    await getCanvaAccessToken(depsFor(db, cap.fetch, time));
  } catch (error) {
    caught = error;
  }
  assert(caught instanceof CanvaError, "deve lançar CanvaError");
  assertStringIncludes((caught as Error).message, "Outra execução");
  assertEquals(cap.seen.length, 0);
  assertEquals(calls.filter((c) => c.name === "lotus_social_acquire_refresh_lease").length, 5);
  assertEquals(time.elapsedMs(time.startMs), 5000, "uma espera de 1 s entre tentativas");
});

Deno.test("canva: lease perdido após espera reaproveita o token que a outra execução renovou", async () => {
  let reads = 0;
  const { db, calls } = fakeDb({
    lotus_social_get_credentials: () => {
      reads += 1;
      return reads === 1 ? [creds()] : [creds({ r_access_token: "access-de-outra", r_access_token_expires_at: FAR_FUTURE })];
    },
    lotus_social_acquire_refresh_lease: () => false,
  });
  const cap = captureFetch(() => jsonResponse({}));
  const token = await getCanvaAccessToken(depsFor(db, cap.fetch));

  assertEquals(token, "access-de-outra");
  assertEquals(cap.seen.length, 0);
  assertEquals(calls.filter((c) => c.name === "lotus_social_acquire_refresh_lease").length, 1);
});

Deno.test("canva: timeout de 20 s vira erro transitório e a chamada leva AbortSignal", async () => {
  const { db, calls } = fakeDb({
    lotus_social_get_credentials: () => [creds()],
    lotus_social_acquire_refresh_lease: () => true,
    lotus_social_release_refresh_lease: () => null,
  });
  const cap = captureFetch(() => {
    throw new DOMException("O tempo esgotou.", "TimeoutError");
  });

  let caught: unknown = null;
  try {
    await getCanvaAccessToken(depsFor(db, cap.fetch));
  } catch (error) {
    caught = error;
  }
  assert(caught instanceof CanvaError, "deve lançar CanvaError");
  assertEquals((caught as CanvaError).transient, true);
  assertStringIncludes((caught as Error).message, "20 s");
  assert(cap.seen[0].init?.signal instanceof AbortSignal, "a chamada deve levar AbortSignal");
  assert(calls.some((c) => c.name === "lotus_social_release_refresh_lease"), "lease liberado após timeout");
});

Deno.test("canva: 429 e 5xx são transitórios; 400 é definitivo", async () => {
  const run = async (status: number) => {
    const { db } = fakeDb({
      lotus_social_get_credentials: () => [creds()],
      lotus_social_acquire_refresh_lease: () => true,
      lotus_social_release_refresh_lease: () => null,
    });
    const cap = captureFetch(() => new Response("{}", { status }));
    try {
      await getCanvaAccessToken(depsFor(db, cap.fetch));
      return null;
    } catch (error) {
      return error as CanvaError;
    }
  };
  assertEquals((await run(429))?.transient, true);
  assertEquals((await run(503))?.transient, true);
  assertEquals((await run(400))?.transient, false);
});

Deno.test("canva: credenciais incompletas falham antes de chamar o Canva", async () => {
  const { db } = fakeDb({
    lotus_social_get_credentials: () => [creds({ r_refresh_token: null })],
    lotus_social_acquire_refresh_lease: () => true,
    lotus_social_release_refresh_lease: () => null,
  });
  const cap = captureFetch(() => jsonResponse({}));
  let caught: unknown = null;
  try {
    await getCanvaAccessToken(depsFor(db, cap.fetch));
  } catch (error) {
    caught = error;
  }
  assert(caught instanceof CanvaError);
  assertEquals(cap.seen.length, 0);
});
