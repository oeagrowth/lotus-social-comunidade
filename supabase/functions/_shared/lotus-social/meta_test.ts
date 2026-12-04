import {
  fbFeedBody,
  GRAPH_FB,
  GRAPH_IG,
  graphRequest,
  igCarouselItemParams,
  igCarouselParentParams,
  igContainerUrl,
  igReelParams,
  igStoryParams,
  isNonExpiringInstagramToken,
  META_VIDEO_POLL_ATTEMPTS,
  MetaError,
  type MetaDeps,
  pollIgContainer,
  pollUntil,
  refreshInstagramToken,
  resolveInstagramGraphBase,
  sanitizeMessage,
} from "./meta.ts";
import { abortedBody, assert, assertEquals, assertStringIncludes, jsonResponse, mockFetch } from "./testing.ts";
import { DeadlineError, makeDeadline } from "./deadline.ts";

const noSleep = { sleep: () => Promise.resolve(), fetch: globalThis.fetch };

Deno.test("parâmetros de carrossel: item marcado, tags só na primeira, pai com children", () => {
  const first = igCarouselItemParams("https://cdn/0.jpg", 0, [{ username: "a" }]);
  const second = igCarouselItemParams("https://cdn/1.jpg", 1, [{ username: "a" }]);
  assertEquals(first.is_carousel_item, "true");
  assert(first.user_tags !== undefined && second.user_tags === undefined, "tags só na primeira imagem");
  assertEquals(igCarouselParentParams(["1", "2"], "legenda"), { media_type: "CAROUSEL", children: "1,2", caption: "legenda" });
});

Deno.test("Reel: colaboradores e capa só quando existem", () => {
  const full = igReelParams("https://cdn/v.mp4", "c", ["alguem"], "https://cdn/cover.jpg");
  assertEquals(full.media_type, "REELS");
  assertEquals(full.share_to_feed, "true");
  assertEquals(full.cover_url, "https://cdn/cover.jpg");
  const bare = igReelParams("https://cdn/v.mp4", "c", [], null);
  assertEquals(bare.collaborators, undefined);
  assertEquals(bare.cover_url, undefined);
});

Deno.test("Story: vídeo usa video_url, imagem usa image_url, ambos STORIES", () => {
  assertEquals(igStoryParams("video", "u"), { media_type: "STORIES", video_url: "u" });
  assertEquals(igStoryParams("imagem", "u"), { media_type: "STORIES", image_url: "u" });
});

Deno.test("feed do Facebook: message e attached_media com media_fbid", () => {
  assertEquals(fbFeedBody("oi", ["1", "2"]), {
    message: "oi",
    attached_media: [{ media_fbid: "1" }, { media_fbid: "2" }],
  });
});

Deno.test("erro da Meta não vaza o token na mensagem", () => {
  const cleaned = sanitizeMessage("falhou access_token=SEGREDO123 fim");
  assertEquals(cleaned.includes("SEGREDO123"), false);
});

Deno.test("graphRequest: erro da Meta vira MetaError com a etapa, sem o token", async () => {
  const { fetch, calls } = mockFetch(() => jsonResponse({ error: { message: "token inválido" } }, 400));
  let caught: unknown = null;
  try {
    await graphRequest({ fetch, sleep: noSleep.sleep }, "GET", `${GRAPH_IG}/x`, "TOKEN-SECRETO", {}, { stage: "graph" });
  } catch (err) {
    caught = err;
  }
  assert(caught instanceof MetaError, "deveria lançar MetaError");
  assertEquals((caught as MetaError).stage, "graph");
  assertEquals(String((caught as Error).message).includes("TOKEN-SECRETO"), false);
  assertEquals(calls[0].headers.get("authorization"), "Bearer TOKEN-SECRETO");
});

Deno.test("pollUntil: devolve assim que pronto e espera entre tentativas", async () => {
  let n = 0;
  const { fetch } = mockFetch(() => jsonResponse({ status_code: ++n >= 3 ? "FINISHED" : "IN_PROGRESS" }));
  let slept = 0;
  const deps: MetaDeps = { fetch, sleep: (ms) => { slept += ms; return Promise.resolve(); } };
  const json = await pollIgContainer(deps, "c1", "t");
  assertEquals(json.status_code, "FINISHED");
  assertEquals(n, 3);
  assertEquals(slept, 6000);
});

Deno.test("pollUntil: status de erro encerra na hora; tempo esgotado vira MetaError de poll", async () => {
  const deps = (n: { v: number }) => {
    const { fetch } = mockFetch(() => {
      n.v++;
      return jsonResponse({ status_code: "ERROR" });
    });
    return { fetch, sleep: noSleep.sleep } as MetaDeps;
  };
  const counter = { v: 0 };
  let err: unknown = null;
  try {
    await pollIgContainer(deps(counter), "c1", "t");
  } catch (e) {
    err = e;
  }
  assert(err instanceof MetaError);
  assertEquals(counter.v, 1);

  const never = mockFetch(() => jsonResponse({ status_code: "IN_PROGRESS" }));
  let timeout: unknown = null;
  try {
    await pollUntil({ fetch: never.fetch, sleep: noSleep.sleep }, `${GRAPH_IG}/c`, "t", {}, () => false, () => null, 3, 1);
  } catch (e) {
    timeout = e;
  }
  assert(timeout instanceof MetaError);
  assertEquals(never.calls.length, 3);
  assertStringIncludes((timeout as Error).message, "Tempo esgotado");
});

// ---------- abort por prazo absoluto em voo (rework R5) ----------

Deno.test("graphRequest: abort em voo limitado pelo prazo absoluto vira DeadlineError antes da Meta responder", async () => {
  // O prazo (1 s) é menor que o timeout individual (30 s): o sinal é o do prazo. O fetch é abortado.
  const aborted = AbortSignal.abort();
  const deadline = makeDeadline(() => 0, 1_000, () => aborted);
  const { fetch } = mockFetch(() => {
    throw new DOMException("The operation timed out.", "TimeoutError");
  });
  let error: unknown = null;
  try {
    await graphRequest({ ...noSleep, fetch, deadline }, "GET", `${GRAPH_IG}/c1`, "tok", {});
  } catch (err) {
    error = err;
  }
  assert(error instanceof DeadlineError, "deve lançar DeadlineError");
});

Deno.test("graphRequest: timeout individual com prazo absoluto sobrando segue como MetaError", async () => {
  const aborted = AbortSignal.abort();
  const deadline = makeDeadline(() => 0, 1_000_000, () => aborted);
  const { fetch } = mockFetch(() => {
    throw new DOMException("The operation timed out.", "TimeoutError");
  });
  let error: unknown = null;
  try {
    await graphRequest({ ...noSleep, fetch, deadline }, "GET", `${GRAPH_IG}/c1`, "tok", {});
  } catch (err) {
    error = err;
  }
  assert(error instanceof MetaError, "deve lançar MetaError");
  assert(!(error instanceof DeadlineError), "não é prazo");
});

Deno.test("graphRequest: falha de rede comum com prazo sobrando é MetaError", async () => {
  const deadline = makeDeadline(() => 0, 1_000_000, () => new AbortController().signal);
  const { fetch } = mockFetch(() => {
    throw new TypeError("network down");
  });
  let error: unknown = null;
  try {
    await graphRequest({ ...noSleep, fetch, deadline }, "GET", `${GRAPH_IG}/c1`, "tok", {});
  } catch (err) {
    error = err;
  }
  assert(error instanceof MetaError && !(error instanceof DeadlineError));
});

// ---------- abort na leitura do corpo da resposta (rework R6) ----------

Deno.test("graphRequest: corpo abortado pelo prazo absoluto durante a leitura vira DeadlineError", async () => {
  let now = 0;
  const deadline = makeDeadline(() => now, 1_000, () => AbortSignal.abort());
  const { fetch } = mockFetch(() =>
    abortedBody(200, () => {
      now = 1_000; // o prazo vence enquanto o corpo é lido
    })
  );
  let error: unknown = null;
  try {
    await graphRequest({ ...noSleep, fetch, deadline }, "GET", `${GRAPH_IG}/c1`, "tok", {}, { stage: "poll" });
  } catch (err) {
    error = err;
  }
  assert(error instanceof DeadlineError, "deve lançar DeadlineError");
});

Deno.test("graphRequest: corpo abortado com prazo absoluto sobrando é MetaError, não DeadlineError", async () => {
  const deadline = makeDeadline(() => 0, 1_000_000, () => AbortSignal.abort());
  const { fetch } = mockFetch(() => abortedBody(200));
  let error: unknown = null;
  try {
    await graphRequest({ ...noSleep, fetch, deadline }, "GET", `${GRAPH_IG}/c1`, "tok", {}, { stage: "poll" });
  } catch (err) {
    error = err;
  }
  assert(error instanceof MetaError && !(error instanceof DeadlineError), "deve ser MetaError comum");
});

Deno.test("graphRequest: corpo abortado sem prazo absoluto é MetaError de rede, com a etapa", async () => {
  const { fetch } = mockFetch(() => abortedBody(200));
  let error: unknown = null;
  try {
    await graphRequest({ ...noSleep, fetch }, "GET", `${GRAPH_IG}/c1`, "tok", {}, { stage: "poll" });
  } catch (err) {
    error = err;
  }
  assert(error instanceof MetaError, "deve ser MetaError");
  assertEquals((error as MetaError).stage, "poll");
  assertStringIncludes((error as MetaError).message, "ler resposta da Meta");
});

Deno.test("refreshInstagramToken: corpo abortado pelo prazo absoluto vira DeadlineError", async () => {
  let now = 0;
  const deadline = makeDeadline(() => now, 1_000, () => AbortSignal.abort());
  const { fetch } = mockFetch(() =>
    abortedBody(200, () => {
      now = 1_000;
    })
  );
  let error: unknown = null;
  try {
    await refreshInstagramToken({ ...noSleep, fetch, deadline }, "tok");
  } catch (err) {
    error = err;
  }
  assert(error instanceof DeadlineError, "deve lançar DeadlineError");
});

// ---------- Instagram Unified Login (SUAT, não expira) e hosts da Graph ----------

const SUAT = { token_type: "system_user_unified_login", graph_host: GRAPH_FB, ig_user_id: "1784100000000001" };

Deno.test("resolveInstagramGraphBase: SUAT com meta do Unified Login vai para graph.facebook.com", () => {
  assertEquals(resolveInstagramGraphBase(SUAT, "EAAGxyz"), GRAPH_FB);
  assertEquals(GRAPH_FB, "https://graph.facebook.com/v25.0");
});

Deno.test("resolveInstagramGraphBase: sem meta, token EAA... ainda vai para graph.facebook.com", () => {
  assertEquals(resolveInstagramGraphBase(null, "EAAGxyz"), GRAPH_FB);
  assertEquals(resolveInstagramGraphBase(undefined, "EAAGxyz"), GRAPH_FB);
  assertEquals(resolveInstagramGraphBase({}, "EAAGxyz"), GRAPH_FB);
});

Deno.test("resolveInstagramGraphBase: legado IG... com token expirável vai para graph.instagram.com", () => {
  assertEquals(resolveInstagramGraphBase(null, "IGQVJxyz"), GRAPH_IG);
  assertEquals(resolveInstagramGraphBase({ token_type: "long_lived" }, "IGQVJxyz"), GRAPH_IG);
});

Deno.test("resolveInstagramGraphBase: prefixo EAA manda no host mesmo com graph_host = GRAPH_IG (SUAT nunca vai a graph.instagram.com)", () => {
  assertEquals(resolveInstagramGraphBase({ graph_host: GRAPH_IG }, "EAAGxyz"), GRAPH_FB);
  assertEquals(resolveInstagramGraphBase({ token_type: "system_user_unified_login", graph_host: GRAPH_IG }, "EAAGxyz"), GRAPH_FB);
});

Deno.test("resolveInstagramGraphBase: prefixo IG manda no host mesmo com graph_host = GRAPH_FB (legado nunca vai a graph.facebook.com)", () => {
  assertEquals(resolveInstagramGraphBase({ graph_host: GRAPH_FB }, "IGQVJxyz"), GRAPH_IG);
  assertEquals(resolveInstagramGraphBase({ token_type: "system_user_unified_login", graph_host: GRAPH_FB }, "IGQVJxyz"), GRAPH_IG);
});

Deno.test("resolveInstagramGraphBase: prefixo desconhecido usa graph_host só se estiver na allowlist", () => {
  assertEquals(resolveInstagramGraphBase({ graph_host: GRAPH_IG }, "TOKENX"), GRAPH_IG);
  assertEquals(resolveInstagramGraphBase({ graph_host: GRAPH_FB }, "TOKENX"), GRAPH_FB);
  assertEquals(resolveInstagramGraphBase({ graph_host: GRAPH_FB }, ""), GRAPH_FB);
});

Deno.test("resolveInstagramGraphBase: graph_host fora da allowlist é ignorado (Bearer não vai a URL arbitrária)", () => {
  const evil = { token_type: "system_user_unified_login", graph_host: "https://evil.example/v25.0" };
  assertEquals(resolveInstagramGraphBase(evil, "EAAGxyz"), GRAPH_FB);
  assertEquals(resolveInstagramGraphBase(evil, "TOKENX"), GRAPH_FB, "SUAT por meta, fallback GRAPH_FB");
  assertEquals(resolveInstagramGraphBase({ graph_host: "https://evil.example/v25.0" }, "IGQVJxyz"), GRAPH_IG);
  assertEquals(resolveInstagramGraphBase({ graph_host: "https://evil.example/v25.0" }, "TOKENX"), GRAPH_IG);
  assertEquals(resolveInstagramGraphBase({ graph_host: "https://graph.facebook.com/v99.0" }, "TOKENX"), GRAPH_IG);
});

Deno.test("isNonExpiringInstagramToken: SUAT sem validade é não expirável", () => {
  assertEquals(isNonExpiringInstagramToken(null, SUAT, "EAAGxyz"), true);
  assertEquals(isNonExpiringInstagramToken(null, null, "EAAGxyz"), true);
});

Deno.test("isNonExpiringInstagramToken: com validade, ou token legado IG..., não é não expirável", () => {
  assertEquals(isNonExpiringInstagramToken("2027-01-27T00:00:00Z", SUAT, "EAAGxyz"), false);
  assertEquals(isNonExpiringInstagramToken(null, { token_type: "long_lived" }, "IGQVJxyz"), false);
  assertEquals(isNonExpiringInstagramToken(null, null, "IGQVJxyz"), false);
});

Deno.test("igContainerUrl e pollIgContainer usam o host informado (padrão graph.instagram.com)", async () => {
  assertEquals(igContainerUrl("1784"), `${GRAPH_IG}/1784/media`);
  assertEquals(igContainerUrl("1784", GRAPH_FB), `${GRAPH_FB}/1784/media`);
  const { fetch, calls } = mockFetch(() => jsonResponse({ status_code: "FINISHED" }));
  await pollIgContainer({ fetch, sleep: noSleep.sleep }, "c9", "t", GRAPH_FB);
  assert(calls[0].url.startsWith(`${GRAPH_FB}/c9?`), `URL inesperada: ${calls[0].url}`);
});

Deno.test("pollIgContainer: vídeo consulta até 45 vezes e não desiste antes (Reel com processamento longo)", async () => {
  let n = 0;
  const { fetch, calls } = mockFetch(() => jsonResponse({ status_code: ++n >= 30 ? "FINISHED" : "IN_PROGRESS" }));
  let slept = 0;
  const deps: MetaDeps = { fetch, sleep: (ms) => { slept += ms; return Promise.resolve(); } };
  const json = await pollIgContainer(deps, "c1", "t", GRAPH_IG, { attempts: META_VIDEO_POLL_ATTEMPTS });
  assertEquals(json.status_code, "FINISHED");
  assertEquals(calls.length, 30);
  assertEquals(slept, 29 * 3000);
});

Deno.test("pollIgContainer: sem attempts, continua em 20 tentativas (imagem)", async () => {
  const { fetch, calls } = mockFetch(() => jsonResponse({ status_code: "IN_PROGRESS" }));
  const deps: MetaDeps = { fetch, sleep: noSleep.sleep };
  let err: unknown = null;
  try {
    await pollIgContainer(deps, "c1", "t");
  } catch (e) {
    err = e;
  }
  assert(err instanceof MetaError && err.stage === "poll", "deve esgotar com MetaError de poll");
  assertEquals(calls.length, 20);
});

Deno.test("pollUntil: stopBeforeDeadlineMs lança DeadlineError antes de consultar, sem nova chamada", async () => {
  // Relógio: cada consulta consome 1 s. Prazo em 10 s; parada com 8 s de margem.
  let time = 0;
  const { fetch, calls } = mockFetch(() => {
    time += 1000;
    return jsonResponse({ status_code: "IN_PROGRESS" });
  });
  const deadline = makeDeadline(() => time, 10_000, () => AbortSignal.timeout(60_000));
  const deps: MetaDeps = { fetch, sleep: (ms) => { time += ms; return Promise.resolve(); }, deadline };
  let err: unknown = null;
  try {
    await pollIgContainer(deps, "c1", "t", GRAPH_IG, { attempts: 45, stopBeforeDeadlineMs: 8_000 });
  } catch (e) {
    err = e;
  }
  assert(err instanceof DeadlineError, "deve lançar DeadlineError, não MetaError");
  assert(calls.length < 45, "não pode esgotar as tentativas");
  assert(deadline.remainingMs() <= 8_000 + 3_000, "parou perto do prazo");
  assertEquals(calls.length, 1, "com 10 s e margem de 8 s, só a primeira consulta cabe");
});

Deno.test("pollUntil: GET lento que consome a reserva para sem nova consulta e espera zero", async () => {
  // Prazo 10 s, reserva 8 s: a fatia útil acaba em 2 s. A 1ª consulta leva 3 s, então a reserva já foi.
  let time = 0;
  const sleeps: number[] = [];
  const { fetch, calls } = mockFetch(() => {
    time += 3000;
    return jsonResponse({ status_code: "IN_PROGRESS" });
  });
  const deadline = makeDeadline(() => time, 10_000, () => AbortSignal.timeout(60_000));
  const deps: MetaDeps = {
    fetch,
    sleep: (ms) => {
      sleeps.push(ms);
      time += ms;
      return Promise.resolve();
    },
    deadline,
  };
  let err: unknown = null;
  try {
    await pollIgContainer(deps, "c1", "t", GRAPH_IG, { attempts: 45, stopBeforeDeadlineMs: 8_000 });
  } catch (e) {
    err = e;
  }
  assert(err instanceof DeadlineError, "deve lançar DeadlineError");
  assertEquals(calls.length, 1, "nenhuma consulta depois da reserva");
  assertEquals(sleeps, [0], "a espera fica limitada à fatia restante (zero)");
});

Deno.test("pollUntil: com prazo sobrando, esgotar as tentativas segue como MetaError de poll", async () => {
  let time = 0;
  const { fetch } = mockFetch(() => jsonResponse({ status_code: "IN_PROGRESS" }));
  const deadline = makeDeadline(() => time, 10 * 60 * 1000, () => AbortSignal.timeout(60_000));
  const deps: MetaDeps = { fetch, sleep: (ms) => { time += ms; return Promise.resolve(); }, deadline };
  let err: unknown = null;
  try {
    await pollIgContainer(deps, "c1", "t", GRAPH_IG, { attempts: 3, stopBeforeDeadlineMs: 8_000 });
  } catch (e) {
    err = e;
  }
  assert(err instanceof MetaError && err.stage === "poll", "esgotado com prazo sobrando é MetaError");
});
