import {
  chunkRanges,
  committedFromRange,
  readBlocks,
  refreshYoutubeAccessToken,
  uploadShort,
  YT_CHUNK_BYTES,
  YT_UPLOAD_URL,
  YouTubeError,
} from "./youtube.ts";
import { abortedBody, assert, assertEquals, jsonResponse, mockFetch } from "./testing.ts";
import { DeadlineError, makeDeadline } from "./deadline.ts";

const SOURCE = "https://storage.test/v.mp4";
const SESSION = "https://upload.test/session";
const META = { snippet: { title: "t", description: "d", categoryId: "22" }, status: { privacyStatus: "public" as const, selfDeclaredMadeForKids: false as const, embeddable: true as const, publicStatsViewable: true as const } };

function streamOf(parts: number[][]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const p of parts) controller.enqueue(new Uint8Array(p));
      controller.close();
    },
  });
}

Deno.test("chunkRanges: blocos de 8 MiB com o último menor, faixas inclusivas", () => {
  const total = 20 * 1024 * 1024;
  assertEquals(chunkRanges(total), [
    { start: 0, end: YT_CHUNK_BYTES - 1 },
    { start: YT_CHUNK_BYTES, end: 2 * YT_CHUNK_BYTES - 1 },
    { start: 2 * YT_CHUNK_BYTES, end: total - 1 },
  ]);
});

Deno.test("chunkRanges recusa tamanho inválido e bloco fora do alinhamento de 256 KiB", () => {
  let a = false;
  try { chunkRanges(0); } catch (e) { a = e instanceof YouTubeError; }
  let b = false;
  try { chunkRanges(1000, 1000); } catch (e) { b = e instanceof YouTubeError; }
  assert(a && b);
});

Deno.test("readBlocks: junta partes irregulares em blocos exatos sem perder bytes", async () => {
  const blocks: number[][] = [];
  for await (const block of readBlocks(streamOf([[1, 2, 3], [4, 5, 6, 7, 8, 9, 10]]), 4)) {
    blocks.push(Array.from(block));
  }
  assertEquals(blocks, [[1, 2, 3, 4], [5, 6, 7, 8], [9, 10]]);
});

Deno.test("committedFromRange lê bytes=0-N e ignora cabeçalho ausente", () => {
  assertEquals(committedFromRange("bytes=0-99"), 100);
  assertEquals(committedFromRange(null), null);
});

Deno.test("uploadShort: envia por blocos, retoma do byte confirmado (308) e devolve o ID", async () => {
  const chunk = 256 * 1024;
  const total = 2 * chunk;
  const video = new Uint8Array(total).fill(7);
  const puts: string[] = [];
  let putN = 0;
  const { fetch } = mockFetch((call) => {
    if (call.url === SOURCE) {
      return new Response(video, { headers: { "content-length": String(total) } });
    }
    if (call.url.startsWith(YT_UPLOAD_URL)) return new Response(null, { status: 200, headers: { location: SESSION } });
    if (call.method === "PUT") {
      puts.push(call.headers.get("content-range") ?? "");
      putN++;
      if (putN === 1) return new Response(null, { status: 308, headers: { range: "bytes=0-99999" } });
      if (putN === 2) return new Response(null, { status: 308, headers: { range: `bytes=0-${chunk - 1}` } });
      return jsonResponse({ id: "vid-1" });
    }
    return jsonResponse({}, 500);
  });
  let marked = 0;
  const result = await uploadShort({ fetch, sleep: () => Promise.resolve() }, {
    accessToken: "t",
    sourceUrl: SOURCE,
    metadata: META,
    beforeFirstByte: async () => { marked++; },
    chunkBytes: chunk,
  });
  assertEquals(result.videoId, "vid-1");
  assertEquals(result.permalink, "https://www.youtube.com/shorts/vid-1");
  assertEquals(marked, 1);
  assertEquals(puts, [`bytes 0-${chunk - 1}/${total}`, `bytes 100000-${chunk - 1}/${total}`, `bytes ${chunk}-${total - 1}/${total}`]);
});

Deno.test("uploadShort: 5xx transitório é repetido após consultar o que já foi guardado", async () => {
  const total = 256 * 1024;
  let first = true;
  const { fetch, calls } = mockFetch((call) => {
    if (call.url === SOURCE) return new Response(new Uint8Array(total), { headers: { "content-length": String(total) } });
    if (call.url.startsWith(YT_UPLOAD_URL)) return new Response(null, { status: 200, headers: { location: SESSION } });
    if (call.method === "PUT" && call.headers.get("content-range") === `bytes */${total}`) {
      return new Response(null, { status: 308 });
    }
    if (first) {
      first = false;
      return jsonResponse({}, 503);
    }
    return jsonResponse({ id: "vid-2" });
  });
  const result = await uploadShort({ fetch, sleep: () => Promise.resolve() }, {
    accessToken: "t",
    sourceUrl: SOURCE,
    metadata: META,
    beforeFirstByte: async () => {},
    chunkBytes: total,
  });
  assertEquals(result.videoId, "vid-2");
  assertEquals(calls.filter((c) => c.method === "PUT" && c.url === SESSION).length, 3);
});

Deno.test("uploadShort: cada chamada em voo recebe min(timeout, prazo restante) e nada inicia após o prazo", async () => {
  const chunk = 256 * 1024;
  const total = 2 * chunk;
  let clock = 0;
  const timeouts: number[] = [];
  let puts = 0;
  const { fetch } = mockFetch((call) => {
    clock += 50_000; // cada chamada de rede consome 50 s do relógio da sessão
    if (call.url === SOURCE) return new Response(new Uint8Array(total), { headers: { "content-length": String(total) } });
    if (call.url.startsWith(YT_UPLOAD_URL)) return new Response(null, { status: 200, headers: { location: SESSION } });
    puts++;
    return new Response(null, { status: 308, headers: { range: `bytes=0-${chunk - 1}` } });
  });
  let failure: YouTubeError | null = null;
  try {
    await uploadShort({
      fetch,
      sleep: () => Promise.resolve(),
      now: () => clock,
      timeoutSignal: (ms) => {
        timeouts.push(ms);
        return AbortSignal.timeout(ms);
      },
    }, {
      accessToken: "t",
      sourceUrl: SOURCE,
      metadata: META,
      beforeFirstByte: async () => undefined,
      chunkBytes: chunk,
    });
  } catch (err) {
    if (err instanceof YouTubeError) failure = err;
  }
  // origem: min(90 s, 120 s); sessão começa em 50 s: min(30 s, 70 s); 1º bloco começa em 100 s: min(60 s, 20 s).
  assertEquals(timeouts, [90_000, 30_000, 20_000]);
  // o 2º bloco começaria em 150 s, depois do prazo de 120 s: nenhum fetch é feito.
  assertEquals(puts, 1);
  assert(failure !== null);
  assertEquals(failure?.stage, "upload");
});

Deno.test("uploadShort: aborta na 3ª resposta 308 seguida sem avanço (não na 4ª)", async () => {
  const chunk = 256 * 1024;
  const video = new Uint8Array(chunk).fill(1);
  let puts = 0;
  const { fetch } = mockFetch((call) => {
    if (call.url === SOURCE) return new Response(video, { headers: { "content-length": String(chunk) } });
    if (call.url.startsWith(YT_UPLOAD_URL)) return new Response(null, { status: 200, headers: { location: SESSION } });
    puts++;
    return new Response(null, { status: 308 }); // sem Range: nada confirmado, nenhum avanço
  });
  let stage: string | null = null;
  try {
    await uploadShort({ fetch, sleep: () => Promise.resolve() }, {
      accessToken: "t",
      sourceUrl: SOURCE,
      metadata: META,
      beforeFirstByte: async () => undefined,
      chunkBytes: chunk,
    });
  } catch (err) {
    if (err instanceof YouTubeError) stage = err.stage;
  }
  assertEquals(puts, 3);
  assertEquals(stage, "upload");
});

Deno.test("uploadShort: dois 308 sem avanço seguidos de 200 ainda concluem", async () => {
  const chunk = 256 * 1024;
  const video = new Uint8Array(chunk).fill(1);
  let puts = 0;
  const { fetch } = mockFetch((call) => {
    if (call.url === SOURCE) return new Response(video, { headers: { "content-length": String(chunk) } });
    if (call.url.startsWith(YT_UPLOAD_URL)) return new Response(null, { status: 200, headers: { location: SESSION } });
    puts++;
    if (puts <= 2) return new Response(null, { status: 308 });
    return jsonResponse({ id: "vid-3" });
  });
  const result = await uploadShort({ fetch, sleep: () => Promise.resolve() }, {
    accessToken: "t",
    sourceUrl: SOURCE,
    metadata: META,
    beforeFirstByte: async () => undefined,
    chunkBytes: chunk,
  });
  assertEquals(result.videoId, "vid-3");
  assertEquals(puts, 3);
});

// ---------- abort por prazo absoluto em voo (rework R5) ----------


/** Relógio fixo e prazo de 500 ms: toda chamada tem o prazo como limite (cappedByDeadline). */
function tightDeps(fetchImpl: typeof fetch, tick?: { now: number }) {
  const t = tick ?? { now: 1_000 };
  return {
    fetch: fetchImpl,
    sleep: () => Promise.resolve(),
    now: () => t.now,
    timeoutSignal: () => AbortSignal.abort(),
    deadlineMs: 1_500,
  };
}

const sourceOk = () => new Response(streamOf([[1, 2, 3]]), { headers: { "content-length": "3" } });

Deno.test("uploadShort: abort em voo da leitura do Storage com prazo vencido vira DeadlineError", async () => {
  const { fetch } = mockFetch(() => {
    throw new DOMException("t", "TimeoutError");
  });
  let error: unknown = null;
  try {
    await uploadShort(tightDeps(fetch), { accessToken: "at", sourceUrl: SOURCE, metadata: META, beforeFirstByte: () => Promise.resolve() });
  } catch (err) {
    error = err;
  }
  assert(error instanceof DeadlineError, "deve lançar DeadlineError (nada marcado)");
});

Deno.test("uploadShort: abort em voo da abertura da sessão vira DeadlineError e não marca o envio", async () => {
  const { fetch } = mockFetch((call) => {
    if (call.url === SOURCE) return sourceOk();
    throw new DOMException("t", "TimeoutError");
  });
  let marked = false;
  let error: unknown = null;
  try {
    await uploadShort(tightDeps(fetch), {
      accessToken: "at",
      sourceUrl: SOURCE,
      metadata: META,
      beforeFirstByte: () => {
        marked = true;
        return Promise.resolve();
      },
    });
  } catch (err) {
    error = err;
  }
  assert(error instanceof DeadlineError, "deve lançar DeadlineError");
  assertEquals(marked, false);
});

Deno.test("uploadShort: abort em voo depois do primeiro byte é YouTubeError de upload, nunca DeadlineError", async () => {
  const tick = { now: 1_000 };
  const { fetch } = mockFetch((call) => {
    if (call.url === SOURCE) return sourceOk();
    if (call.method === "POST") return new Response(null, { status: 200, headers: { location: SESSION } });
    // Primeiro PUT do bloco: o prazo acaba durante a chamada.
    tick.now = 2_000;
    throw new DOMException("t", "TimeoutError");
  });
  let marked = false;
  let error: unknown = null;
  try {
    // Prazo de 10 s: sobra a margem mínima antes do primeiro byte; o abort vem no primeiro PUT.
    await uploadShort({ ...tightDeps(fetch, tick), deadlineMs: 10_000 }, {
      accessToken: "at",
      sourceUrl: SOURCE,
      metadata: META,
      beforeFirstByte: () => {
        marked = true;
        return Promise.resolve();
      },
    });
  } catch (err) {
    error = err;
  }
  assertEquals(marked, true);
  assert(error instanceof YouTubeError, "deve lançar YouTubeError");
  assertEquals(error instanceof DeadlineError, false);
  assertEquals((error as YouTubeError).stage, "upload");
});

Deno.test("refreshYoutubeAccessToken: abort em voo com prazo absoluto vira DeadlineError", async () => {
  const { fetch } = mockFetch(() => {
    throw new DOMException("t", "TimeoutError");
  });
  const deadline = makeDeadline(() => 0, 500, () => AbortSignal.abort());
  let error: unknown = null;
  try {
    await refreshYoutubeAccessToken(fetch, { clientId: "c", clientSecret: "s", refreshToken: "r" }, 15_000, deadline);
  } catch (err) {
    error = err;
  }
  assert(error instanceof DeadlineError, "deve lançar DeadlineError");
});

Deno.test("refreshYoutubeAccessToken: falha de rede sem prazo absoluto continua YouTubeError de token", async () => {
  const { fetch } = mockFetch(() => {
    throw new TypeError("network down");
  });
  let error: unknown = null;
  try {
    await refreshYoutubeAccessToken(fetch, { clientId: "c", clientSecret: "s", refreshToken: "r" });
  } catch (err) {
    error = err;
  }
  assert(error instanceof YouTubeError && error.stage === "token");
});

// ---------- leitura do corpo da renovação (rework R6) ----------

Deno.test("refreshYoutubeAccessToken: corpo abortado pelo prazo absoluto na leitura vira DeadlineError", async () => {
  let now = 0;
  const deadline = makeDeadline(() => now, 500, () => AbortSignal.abort());
  const { fetch } = mockFetch(() =>
    abortedBody(200, () => {
      now = 500; // o prazo vence enquanto o JSON é lido
    })
  );
  let error: unknown = null;
  try {
    await refreshYoutubeAccessToken(fetch, { clientId: "c", clientSecret: "s", refreshToken: "r" }, 15_000, deadline);
  } catch (err) {
    error = err;
  }
  assert(error instanceof DeadlineError, "deve lançar DeadlineError");
});

Deno.test("refreshYoutubeAccessToken: JSON inválido com prazo sobrando é YouTubeError de token, sem DeadlineError", async () => {
  const deadline = makeDeadline(() => 0, 1_000_000, () => new AbortController().signal);
  const { fetch } = mockFetch(() => new Response("<html>erro</html>", { status: 200 }));
  let error: unknown = null;
  try {
    await refreshYoutubeAccessToken(fetch, { clientId: "c", clientSecret: "s", refreshToken: "r" }, 15_000, deadline);
  } catch (err) {
    error = err;
  }
  assert(error instanceof YouTubeError && error.stage === "token", "deve ser YouTubeError de token");
  assert(!(error instanceof DeadlineError), "não é prazo");
});
