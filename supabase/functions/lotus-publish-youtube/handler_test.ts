import { handlePublishYoutube } from "./handler.ts";
import { YT_TOKEN_URL, YT_UPLOAD_URL } from "../_shared/lotus-social/youtube.ts";
import {
  assert,
  assertEquals,
  clock,
  INTERNAL_KEY,
  jsonResponse,
  mockFetch,
  type RecordedCall,
  abortedBody,
  abortInFlight,
  TEST_ENV, TEST_ACCOUNT_ROW, TEST_IG_USER_ID, TEST_FB_PAGE_ID } from "../_shared/lotus-social/testing.ts";

const RUN = "11111111-1111-4111-8111-111111111111";
const OWNER = "22222222-2222-4222-8222-222222222222";
const START = "2026-11-27T12:00:00Z";
const FAR = "2027-06-01T00:00:00Z";
const EXPIRED = "2026-11-01T00:00:00Z";
const VIDEO: Uint8Array<ArrayBuffer> = new Uint8Array([1, 2, 3, 4]);
const SESSION = "https://upload.test/session";

/** Corpo do vídeo: qualquer leitura integral (arrayBuffer/blob/text) é erro de teste. */
function streamOnly(bytes: Uint8Array<ArrayBuffer>): Response {
  const res = new Response(bytes, { status: 200, headers: { "content-length": String(bytes.length) } });
  for (const method of ["arrayBuffer", "blob", "text"] as const) {
    Object.defineProperty(res, method, {
      value: () => {
        throw new Error(`${method} proibido no corpo do vídeo`);
      },
    });
  }
  return res;
}

interface Scenario {
  shorts?: boolean;
  publicationType?: string;
  title?: string;
  expires?: string;
  leaseGranted?: boolean;
  dryRun?: boolean;
  override?: (call: RecordedCall, tick: (ms: number) => void) => Response | Promise<Response> | null;
  /** Sequência de respostas do PUT de envio do vídeo (último valor repete). */
  putStatuses?: number[];
  /** Milissegundos que cada chamada consome do relógio (prova do prazo do timeout_ms). */
  stepMs?: number;
}

function scenario(s: Scenario = {}) {
  const schedulerDoc = {
    version: 8,
    project_id: 96,
    account_key: "marca",
    publication_type: s.publicationType ?? "reel",
    publish_youtube_shorts: s.shorts ?? true,
    youtube_title: s.title ?? "Título do Short",
    required_channels: ["youtube"],
    caption: "Descrição do Short",
    media_snapshot: {
      bucket: "lotus-social-media",
      assets: [{ storage_path: "v/0.mp4", asset_url: "https://cdn.test/v/0.mp4", asset_index: 0, asset_page: 1 }],
      reel_cover_url: null,
      reel_cover_storage_path: null,
    },
  };
  let putSeq = 0;
  const { fetch, calls } = mockFetch(async (call) => {
    const u = call.url;
    if (s.stepMs) time.sleep(s.stepMs);
    const forced = await s.override?.(call, time.sleep);
    if (forced) return forced;
    if (u.includes("/rest/v1/lotus_accounts")) return jsonResponse([TEST_ACCOUNT_ROW]);
    if (u.includes("/rest/v1/lotus_posts")) return jsonResponse([{ id: 1, metadata: { social_scheduler: schedulerDoc } }]);
    if (u.endsWith("/rpc/lotus_social_get_credentials")) {
      return jsonResponse([
        {
          r_client_id: "cid",
          r_client_secret: "csec",
          r_refresh_token: "rt-atual",
          r_access_token: "at-atual",
          r_access_token_expires_at: s.expires ?? FAR,
        },
      ]);
    }
    if (u.endsWith("/rpc/lotus_social_acquire_refresh_lease")) return jsonResponse(s.leaseGranted ?? true);
    if (u.endsWith("/rpc/lotus_social_release_refresh_lease")) return jsonResponse(null);
    if (u.endsWith("/rpc/lotus_social_save_tokens")) return jsonResponse(true);
    if (u.endsWith("/rpc/lotus_social_dispatch_channel_publishing")) return jsonResponse(true);
    if (u === YT_TOKEN_URL) return jsonResponse({ access_token: "at-novo", expires_in: 3599 });
    if (u.includes("/v/0.mp4")) return streamOnly(VIDEO);
    if (call.method === "POST" && u.startsWith(YT_UPLOAD_URL)) {
      return new Response(null, { status: 200, headers: { location: SESSION } });
    }
    if (call.method === "PUT" && u === SESSION) {
      const status = s.putStatuses?.[Math.min(putSeq, (s.putStatuses?.length ?? 1) - 1)] ?? 200;
      putSeq++;
      if (status === 200) return jsonResponse({ id: "abc123" });
      if (status === 308) return new Response(null, { status: 308, headers: { range: "bytes=0-1" } });
      return jsonResponse({ error: { message: "falha" } }, status);
    }
    return jsonResponse({ error: { message: `rota não mockada: ${call.method} ${u}` } }, 500);
  });
  const time = clock(START);
  const handle = (body: unknown, key = INTERNAL_KEY) =>
    handlePublishYoutube(
      new Request("https://fn.test/lotus-publish-youtube", {
        method: "POST",
        headers: { "content-type": "application/json", "x-lotus-social-key": key },
        body: JSON.stringify(body),
      }),
      { env: TEST_ENV, fetch, sleep: time.sleep, now: time.now, randomUUID: () => OWNER },
    );
  const body = (extra: Record<string, unknown> = {}) => ({
    task_id: 1,
    run_id: RUN,
    owner: OWNER,
    channel: "youtube",
    ...extra,
  });
  return { handle, body, calls };
}

const indexOf = (calls: RecordedCall[], pred: (c: RecordedCall) => boolean) => calls.findIndex(pred);

Deno.test("timeout_ms: sessão aberta sem margem para o primeiro byte não marca publishing nem envia bloco", async () => {
  // Cada chamada gasta 2 s: leitura, credencial, Storage (6 s) e sessão (8 s). Com timeout_ms de 10 s
  // restam 2 s, abaixo da margem de 5 s: não marca 'publishing' e não envia o vídeo.
  const s = scenario({ stepMs: 2_000 });
  const res = await s.handle(s.body({ timeout_ms: 10_000 }));
  const data = (await res.json()) as { ok: boolean; stage: string; marked_publishing: boolean };
  assertEquals(data.ok, false);
  assertEquals(data.stage, "before");
  assertEquals(data.marked_publishing, false);
  assertEquals(s.calls.filter((c) => c.url.endsWith("/rpc/lotus_social_dispatch_channel_publishing")).length, 0);
  assertEquals(s.calls.filter((c) => c.method === "PUT").length, 0);
});

Deno.test("timeout_ms: prazo esgotado antes da sessão de upload: nenhuma sessão aberta", async () => {
  // Com timeout_ms de 6 s, a leitura do Storage consome o prazo; a sessão nem é pedida ao YouTube.
  const s = scenario({ stepMs: 2_000 });
  const res = await s.handle(s.body({ timeout_ms: 6_000 }));
  const data = (await res.json()) as { ok: boolean; marked_publishing: boolean };
  assertEquals(data.ok, false);
  assertEquals(data.marked_publishing, false);
  assertEquals(s.calls.filter((c) => c.method === "POST" && c.url.startsWith(YT_UPLOAD_URL)).length, 0);
  assertEquals(s.calls.filter((c) => c.method === "PUT").length, 0);
});

Deno.test("rejeita chave interna errada sem chamadas", async () => {
  const s = scenario();
  const res = await s.handle(s.body(), "errada");
  assertEquals(res.status, 401);
  assertEquals(s.calls.length, 0);
});

Deno.test("dry_run não chama o Google nem o Storage nem marca o canal", async () => {
  const s = scenario();
  const res = await s.handle(s.body({ dry_run: true }));
  const data = (await res.json()) as { ok: boolean; dry_run: boolean; marked_publishing: boolean };
  assertEquals(data.ok, true);
  assertEquals(data.dry_run, true);
  assertEquals(data.marked_publishing, false);
  assertEquals(s.calls.filter((c) => !c.url.includes("/rest/v1/")).length, 0);
});

Deno.test("tarefa sem pedido de Shorts ou que não é Reel é recusada antes de qualquer envio", async () => {
  const noShorts = scenario({ shorts: false });
  const r1 = (await (await noShorts.handle(noShorts.body())).json()) as { stage: string };
  assertEquals(r1.stage, "validation");
  const notReel = scenario({ publicationType: "imagem" });
  const r2 = (await (await notReel.handle(notReel.body())).json()) as { stage: string };
  assertEquals(r2.stage, "validation");
  assertEquals(noShorts.calls.filter((c) => !c.url.includes("/rest/v1/")).length, 0);
});

Deno.test("título vazio é recusado antes de marcar publishing", async () => {
  const s = scenario({ title: "   " });
  const res = await s.handle(s.body());
  const data = (await res.json()) as { ok: boolean; marked_publishing: boolean };
  assertEquals(data.ok, false);
  assertEquals(data.marked_publishing, false);
  assertEquals(s.calls.filter((c) => c.url.includes("channel_publishing")).length, 0);
});

Deno.test("Short feliz: sessão, marca publishing antes do primeiro byte, envia e devolve o link", async () => {
  const s = scenario();
  const res = await s.handle(s.body());
  const data = (await res.json()) as {
    ok: boolean;
    marked_publishing: boolean;
    result: { platform: string; platform_id: string; permalink: string };
  };
  assertEquals(data.ok, true);
  assertEquals(data.marked_publishing, true);
  assertEquals(data.result.platform_id, "abc123");
  assertEquals(data.result.permalink, "https://www.youtube.com/shorts/abc123");
  const session = indexOf(s.calls, (c) => c.url.startsWith(YT_UPLOAD_URL));
  const mark = indexOf(s.calls, (c) => c.url.includes("channel_publishing"));
  const send = indexOf(s.calls, (c) => c.method === "PUT" && c.url === SESSION);
  assert(session >= 0 && mark > session && send > mark, "sessão → publishing → envio");
  const metaBody = JSON.parse(s.calls[session].body ?? "{}") as { snippet: { categoryId: string }; status: { privacyStatus: string } };
  assertEquals(metaBody.snippet.categoryId, "22");
  assertEquals(metaBody.status.privacyStatus, "public");
});

Deno.test("token expirado é renovado sob lease, gravado com CAS e liberado", async () => {
  const s = scenario({ expires: EXPIRED });
  const res = await s.handle(s.body());
  const data = (await res.json()) as { ok: boolean };
  assertEquals(data.ok, true);
  const urls = s.calls.map((c) => c.url);
  const lease = urls.findIndex((u) => u.endsWith("/rpc/lotus_social_acquire_refresh_lease"));
  const refresh = urls.findIndex((u) => u === YT_TOKEN_URL);
  const save = urls.findIndex((u) => u.endsWith("/rpc/lotus_social_save_tokens"));
  const release = urls.findIndex((u) => u.endsWith("/rpc/lotus_social_release_refresh_lease"));
  assert(lease >= 0 && refresh > lease && save > refresh && release > save, "lease → refresh → save → release");
  const saveBody = JSON.parse(s.calls[save].body ?? "{}") as Record<string, unknown>;
  assertEquals(saveBody.p_expected_refresh_token, "rt-atual");
  assertEquals(saveBody.p_access_token, "at-novo");
  const session = s.calls.find((c) => c.url.startsWith(YT_UPLOAD_URL));
  assertEquals(session?.headers.get("authorization"), "Bearer at-novo");
});

Deno.test("sem lease disponível não envia nada e falha como 'before'", async () => {
  const s = scenario({ expires: EXPIRED, leaseGranted: false });
  const res = await s.handle(s.body());
  const data = (await res.json()) as { ok: boolean; stage: string; marked_publishing: boolean };
  assertEquals(data.ok, false);
  assertEquals(data.stage, "token");
  assertEquals(data.marked_publishing, false);
  assertEquals(s.calls.filter((c) => c.url.startsWith(YT_UPLOAD_URL)).length, 0);
});

Deno.test("sessão recusada pelo YouTube é 'before' e não marca publishing", async () => {
  const s = scenario({
    override: (call) => (call.url.startsWith(YT_UPLOAD_URL) ? jsonResponse({ error: { message: "quota" } }, 403) : null),
  });
  const res = await s.handle(s.body());
  const data = (await res.json()) as { ok: boolean; stage: string; marked_publishing: boolean };
  assertEquals(data.ok, false);
  assertEquals(data.stage, "before");
  assertEquals(data.marked_publishing, false);
  assertEquals(s.calls.filter((c) => c.url.includes("channel_publishing")).length, 0);
});

Deno.test("falha de envio depois de publishing é 'after' e o Short não é reenviado do zero", async () => {
  const s = scenario({ putStatuses: [500] });
  const res = await s.handle(s.body());
  const data = (await res.json()) as { ok: boolean; stage: string; marked_publishing: boolean };
  assertEquals(data.ok, false);
  assertEquals(data.stage, "after");
  assertEquals(data.marked_publishing, true);
  assertEquals(s.calls.filter((c) => c.url.startsWith(YT_UPLOAD_URL)).length, 1);
});

Deno.test("envio com 308 retoma do byte confirmado e conclui", async () => {
  const s = scenario({ putStatuses: [308, 200] });
  const res = await s.handle(s.body());
  const data = (await res.json()) as { ok: boolean; result: { platform_id: string } };
  assertEquals(data.ok, true);
  assertEquals(data.result.platform_id, "abc123");
  const puts = s.calls.filter((c) => c.method === "PUT" && c.url === SESSION);
  assertEquals(puts.length, 2);
  assertEquals(puts[1].headers.get("content-range"), "bytes 2-3/4");
});

Deno.test("deadline_at: prazo absoluto mais curto que o timeout_ms vale; nenhuma sessão de upload", async () => {
  // timeout_ms de 60 s, deadline_at só 4 s após o início: a leitura do Storage já consome o prazo efetivo.
  const s = scenario({ stepMs: 2_000 });
  const res = await s.handle(s.body({ timeout_ms: 60_000, deadline_at: Date.parse(START) + 4_000 }));
  const data = (await res.json()) as { ok: boolean; code?: string; marked_publishing: boolean };
  assertEquals(data.ok, false);
  assertEquals(data.code, "deadline");
  assertEquals(data.marked_publishing, false);
  assertEquals(s.calls.filter((c) => c.method === "POST" && c.url.startsWith(YT_UPLOAD_URL)).length, 0);
  assertEquals(s.calls.filter((c) => c.method === "PUT").length, 0);
});

Deno.test("deadline_at inválido é recusado com 400, sem chamadas", async () => {
  const s = scenario();
  const res = await s.handle(s.body({ deadline_at: -5 }));
  assertEquals(res.status, 400);
  assertEquals(s.calls.length, 0);
});

// ---------- abort em voo: prazo absoluto x timeout individual (rework R5) ----------

Deno.test("abort em voo da leitura do vídeo no Storage com prazo vencido: code deadline, sem sessão", async () => {
  const s = scenario({
    override: (call, tick) => (call.url.includes("/v/0.mp4") ? abortInFlight(tick, 10_000) : null),
  });
  const res = await s.handle(s.body({ timeout_ms: 10_000 }));
  const data = (await res.json()) as { ok: boolean; code?: string; marked_publishing: boolean };
  assertEquals(data.ok, false);
  assertEquals(data.code, "deadline");
  assertEquals(data.marked_publishing, false);
  assertEquals(s.calls.filter((c) => c.url.startsWith(YT_UPLOAD_URL)).length, 0);
});

Deno.test("abort em voo da sessão de upload com prazo vencido: code deadline, nada marcado", async () => {
  const s = scenario({
    override: (call, tick) => (call.url.startsWith(YT_UPLOAD_URL) ? abortInFlight(tick, 10_000) : null),
  });
  const res = await s.handle(s.body({ timeout_ms: 10_000 }));
  const data = (await res.json()) as { ok: boolean; code?: string; marked_publishing: boolean };
  assertEquals(data.code, "deadline");
  assertEquals(data.marked_publishing, false);
  assertEquals(s.calls.filter((c) => c.method === "PUT").length, 0);
});

Deno.test("abort em voo da renovação do token com prazo vencido: code deadline, nada marcado", async () => {
  const s = scenario({
    expires: EXPIRED,
    override: (call, tick) => (call.url === YT_TOKEN_URL ? abortInFlight(tick, 10_000) : null),
  });
  const res = await s.handle(s.body({ timeout_ms: 10_000 }));
  const data = (await res.json()) as { ok: boolean; code?: string; marked_publishing: boolean };
  assertEquals(data.code, "deadline");
  assertEquals(data.marked_publishing, false);
});

Deno.test("corpo da renovação do token abortado pelo prazo vencido: code deadline, nada marcado", async () => {
  const s = scenario({
    expires: EXPIRED,
    override: (call, tick) => (call.url === YT_TOKEN_URL ? abortedBody(200, () => tick(10_000)) : null),
  });
  const res = await s.handle(s.body({ timeout_ms: 10_000 }));
  const data = (await res.json()) as { ok: boolean; code?: string; marked_publishing: boolean };
  assertEquals(data.code, "deadline");
  assertEquals(data.marked_publishing, false);
  assertEquals(s.calls.filter((c) => c.url.startsWith(YT_UPLOAD_URL)).length, 0, "sem sessão de upload");
});

Deno.test("JSON inválido na renovação com prazo sobrando: erro comum de token, sem code deadline", async () => {
  const s = scenario({
    expires: EXPIRED,
    override: (call) => (call.url === YT_TOKEN_URL ? new Response("<html>erro</html>", { status: 200 }) : null),
  });
  const res = await s.handle(s.body({ timeout_ms: 60_000 }));
  const data = (await res.json()) as { ok: boolean; code?: string; stage: string; marked_publishing: boolean };
  assertEquals(data.ok, false);
  assertEquals(data.code, undefined);
  assertEquals(data.marked_publishing, false);
  assertEquals(data.stage, "before");
});

Deno.test("abort em voo depois do primeiro byte: marked true, sem code deadline", async () => {
  // Bloco do vídeo abortado com o prazo vencendo: o envio já foi marcado, então o resultado é incerto.
  const s = scenario({
    override: (call, tick) =>
      call.method === "PUT" && call.url === SESSION ? abortInFlight(tick, 10_000) : null,
  });
  const res = await s.handle(s.body({ timeout_ms: 10_000 }));
  const data = (await res.json()) as { ok: boolean; code?: string; stage: string; marked_publishing: boolean };
  assertEquals(data.ok, false);
  assertEquals(data.marked_publishing, true);
  assertEquals(data.stage, "after");
  assertEquals(data.code, undefined);
});

Deno.test("timeout individual com prazo sobrando na leitura do Storage: sem code deadline", async () => {
  const s = scenario({
    override: (call) =>
      call.url.includes("/v/0.mp4") ? Promise.reject(new DOMException("t", "TimeoutError")) : null,
  });
  const res = await s.handle(s.body({ timeout_ms: 10_000 }));
  const data = (await res.json()) as { ok: boolean; code?: string; marked_publishing: boolean };
  assertEquals(data.ok, false);
  assertEquals(data.code, undefined);
  assertEquals(data.marked_publishing, false);
});
