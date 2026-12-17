import { handlePublishMeta } from "./handler.ts";
import {
  assert,
  assertEquals,
  assertStringIncludes,
  clock,
  INTERNAL_KEY,
  jsonResponse,
  mockFetch,
  type RecordedCall,
  abortedBody,
  abortInFlight,
  TEST_ENV, TEST_ACCOUNT_ROW, TEST_IG_USER_ID, TEST_FB_PAGE_ID } from "../_shared/lotus-social/testing.ts";

const IG = TEST_IG_USER_ID;
const FB = TEST_FB_PAGE_ID;
const RUN = "11111111-1111-4111-8111-111111111111";
const OWNER = "22222222-2222-4222-8222-222222222222";
const START = "2026-11-27T12:00:00Z";
const FAR = "2027-06-01T00:00:00Z"; // longe do limite de renovação
const NEAR = "2026-11-29T00:00:00Z"; // dentro de 10 dias: renova o Instagram

interface Scenario {
  publicationType?: "imagem" | "carrossel" | "reel" | "reel_teste" | "story_imagem" | "story_video";
  assetCount?: number;
  channel?: "instagram" | "facebook";
  requiredChannels?: string[];
  /** Validade do token na credencial; null = nunca expira. Ausente = FAR. */
  expires?: string | null;
  /** Token devolvido pela credencial; ausente = "token-atual". */
  token?: string;
  /** Metadados da credencial (r_meta); ausente = null. */
  meta?: Record<string, unknown> | null;
  dryRun?: boolean;
  taskId?: number;
  /** Resposta forçada para uma chamada Meta; null = segue o roteamento normal. */
  override?: (call: RecordedCall, tick: (ms: number) => void) => Response | Promise<Response> | null;
  /** Milissegundos que cada chamada consome do relógio (prova do prazo do timeout_ms). */
  stepMs?: number;
  /** platform_results do agendamento (ex.: container de vídeo pendente de rodada anterior). */
  platformResults?: Record<string, unknown>;
}

function scheduler(s: Scenario) {
  const count = s.assetCount ?? 1;
  return {
    version: 8,
    project_id: 96,
    account_key: "marca",
    publication_type: s.publicationType ?? "imagem",
    required_channels: s.requiredChannels ?? ["instagram", "facebook"],
    platform_results: s.platformResults ?? {},
    caption: "Legenda da publicação",
    user_tags: [],
    collaborators: [],
    media_snapshot: {
      bucket: "lotus-social-media",
      assets: Array.from({ length: count }, (_, i) => ({
        storage_path: `p/${i}.jpg`,
        asset_url: `https://cdn.test/${i}.jpg`,
        asset_index: i,
        asset_page: i + 1,
      })),
      reel_cover_url: null,
      reel_cover_storage_path: null,
    },
  };
}

function scenario(s: Scenario = {}) {
  let containerSeq = 0;
  const { fetch, calls } = mockFetch(async (call) => {
    const u = call.url;
    if (s.stepMs) time.sleep(s.stepMs);
    const forced = await s.override?.(call, time.sleep);
    if (forced) return forced;
    if (u.includes("/rest/v1/lotus_accounts")) return jsonResponse([TEST_ACCOUNT_ROW]);
    if (u.includes("/rest/v1/lotus_posts")) {
      return jsonResponse([{ id: 1, metadata: { social_scheduler: scheduler(s) } }]);
    }
    if (u.endsWith("/rpc/lotus_social_get_credentials")) {
      return jsonResponse([
        {
          r_access_token: s.token ?? "token-atual",
          r_access_token_expires_at: s.expires === undefined ? FAR : s.expires,
          r_meta: s.meta ?? null,
        },
      ]);
    }
    if (u.endsWith("/rpc/lotus_social_acquire_refresh_lease")) return jsonResponse(true);
    if (u.endsWith("/rpc/lotus_social_release_refresh_lease")) return jsonResponse(null);
    if (u.endsWith("/rpc/lotus_social_save_meta_token")) return jsonResponse(true);
    if (u.endsWith("/rpc/lotus_social_dispatch_channel_publishing")) return jsonResponse(true);
    if (u.includes("refresh_access_token")) {
      return jsonResponse({ access_token: "token-novo", expires_in: 5184000 });
    }
    if (call.method === "POST" && u.endsWith(`/${IG}/media`)) return jsonResponse({ id: `c${++containerSeq}` });
    if (call.method === "POST" && u.endsWith(`/${IG}/media_publish`)) return jsonResponse({ id: "m1" });
    if (call.method === "GET" && /\/c\d+\?/.test(u)) {
      return jsonResponse({ id: "c", status_code: "FINISHED", status: "FINISHED" });
    }
    if (call.method === "GET" && u.includes("/m1?")) {
      return jsonResponse({ id: "m1", permalink: "https://www.instagram.com/p/abc/" });
    }
    if (call.method === "POST" && u.endsWith(`/${FB}/photos`)) return jsonResponse({ id: "fb1" });
    return jsonResponse({ error: { message: `rota não mockada: ${call.method} ${u}` } }, 500);
  });
  const time = clock(START);
  let uuidSeq = 0;
  const handle = (body: unknown, key = INTERNAL_KEY) =>
    handlePublishMeta(
      new Request("https://fn.test/lotus-publish-meta", {
        method: "POST",
        headers: { "content-type": "application/json", "x-lotus-social-key": key },
        body: JSON.stringify(body),
      }),
      {
        env: TEST_ENV,
        fetch,
        sleep: time.sleep,
        now: time.now,
        randomUUID: () => (uuidSeq++ === 0 ? OWNER : `33333333-3333-4333-8333-${String(uuidSeq).padStart(12, "0")}`),
      },
    );
  const body = (channel: "instagram" | "facebook", extra: Record<string, unknown> = {}) => ({
    task_id: s.taskId ?? 1,
    run_id: RUN,
    owner: OWNER,
    channel,
    ...extra,
  });
  return { handle, body, calls };
}

const metaCalls = (calls: RecordedCall[]) => calls.filter((c) => c.url.includes("graph."));

Deno.test("timeout_ms: sem restante para o passo irreversível, nada é marcado nem publicado", async () => {
  // Cada chamada gasta 2 s. Leitura, credencial e container gastam 6 s; a sondagem chega a 8 s.
  // Com timeout_ms de 10 s restam 2 s, abaixo da margem de 5 s: não marca 'publishing' nem publica.
  const s = scenario({ stepMs: 2_000 });
  const res = await s.handle(s.body("instagram", { timeout_ms: 10_000 }));
  const data = (await res.json()) as { ok: boolean; stage: string; marked_publishing: boolean };
  assertEquals(data.ok, false);
  assertEquals(data.stage, "before");
  assertEquals(data.marked_publishing, false);
  assertEquals(s.calls.filter((c) => c.url.endsWith("/rpc/lotus_social_dispatch_channel_publishing")).length, 0);
  assertEquals(s.calls.filter((c) => c.url.endsWith("/media_publish")).length, 0);
});

Deno.test("timeout_ms: prazo esgotado antes de qualquer chamada à Meta, sem nenhum POST depois dele", async () => {
  // Com timeout_ms de 6 s, o container (criado aos 6 s) é o último instante; a sondagem não sai do fetch.
  const s = scenario({ stepMs: 2_000 });
  const res = await s.handle(s.body("instagram", { timeout_ms: 6_000 }));
  const data = (await res.json()) as { ok: boolean; stage: string; marked_publishing: boolean; code?: string };
  assertEquals(data.ok, false);
  assertEquals(data.marked_publishing, false);
  assertEquals(data.code, "deadline");
  assertEquals(s.calls.filter((c) => c.url.endsWith("/media_publish")).length, 0);
  assertEquals(s.calls.filter((c) => c.url.includes("/media")).length <= 1, true);
});

Deno.test("timeout_ms folgado: a publicação acontece normalmente", async () => {
  const s = scenario({ stepMs: 1_000 });
  const res = await s.handle(s.body("instagram", { timeout_ms: 60_000 }));
  const data = (await res.json()) as { ok: boolean; marked_publishing: boolean };
  assertEquals(data.ok, true);
  assertEquals(data.marked_publishing, true);
  assertEquals(s.calls.filter((c) => c.url.endsWith("/media_publish")).length, 1);
});
const indexOf = (calls: RecordedCall[], pred: (c: RecordedCall) => boolean) => calls.findIndex(pred);

Deno.test("rejeita chamada sem a chave interna", async () => {
  const s = scenario();
  const res = await s.handle(s.body("instagram"), "chave-errada");
  assertEquals(res.status, 401);
  assertEquals(s.calls.length, 0);
});

Deno.test("rejeita canal YouTube e corpo sem run_id", async () => {
  const s = scenario();
  const yt = await s.handle(s.body("youtube" as "instagram"));
  assertEquals(yt.status, 400);
  const noRun = await s.handle({ task_id: 1, owner: OWNER, channel: "instagram" });
  const data = (await noRun.json()) as { stage: string; ok: boolean };
  assertEquals(noRun.status, 400);
  assertEquals(data.stage, "validation");
  assertEquals(data.ok, false);
});

Deno.test("dry_run lê o agendamento sem chamar a Meta nem marcar o canal", async () => {
  const s = scenario();
  const res = await s.handle(s.body("instagram", { dry_run: true }));
  const data = (await res.json()) as { ok: boolean; dry_run: boolean; marked_publishing: boolean };
  assertEquals(data.ok, true);
  assertEquals(data.dry_run, true);
  assertEquals(data.marked_publishing, false);
  assertEquals(metaCalls(s.calls).length, 0);
  assertEquals(s.calls.filter((c) => c.url.includes("channel_publishing")).length, 0);
});

Deno.test("canal não exigido pela tarefa é recusado antes de qualquer chamada", async () => {
  const s = scenario({ requiredChannels: ["facebook"] });
  const res = await s.handle(s.body("instagram"));
  const data = (await res.json()) as { stage: string };
  assertEquals(data.stage, "validation");
  assertEquals(metaCalls(s.calls).length, 0);
});

Deno.test("imagem no Instagram: marca publishing antes de media_publish, uma única vez", async () => {
  const s = scenario();
  const res = await s.handle(s.body("instagram"));
  const data = (await res.json()) as { ok: boolean; marked_publishing: boolean; result: { platform_id: string; permalink: string } };
  assertEquals(data.ok, true);
  assertEquals(data.marked_publishing, true);
  assertEquals(data.result.platform_id, "m1");
  assertEquals(data.result.permalink, "https://www.instagram.com/p/abc/");
  const mark = indexOf(s.calls, (c) => c.url.includes("channel_publishing"));
  const publish = indexOf(s.calls, (c) => c.url.endsWith(`/${IG}/media_publish`));
  assert(mark >= 0 && publish > mark, "publishing deve vir antes de media_publish");
  assertEquals(s.calls.filter((c) => c.url.endsWith("/media_publish")).length, 1);
  const container = s.calls.find((c) => c.url.endsWith(`/${IG}/media`));
  assertStringIncludes(container?.body ?? "", "image_url=https%3A%2F%2Fcdn.test%2F0.jpg");
});

Deno.test("falha em media_publish é 'after', marcada, e não sofre retry", async () => {
  let publishTries = 0;
  const s = scenario({
    override: (call) => {
      if (call.method === "POST" && call.url.endsWith(`/${IG}/media_publish`)) {
        publishTries++;
        return jsonResponse({ error: { message: "erro transitório" } }, 500);
      }
      return null;
    },
  });
  const res = await s.handle(s.body("instagram"));
  const data = (await res.json()) as { ok: boolean; stage: string; marked_publishing: boolean };
  assertEquals(data.ok, false);
  assertEquals(data.stage, "after");
  assertEquals(data.marked_publishing, true);
  assertEquals(publishTries, 1);
});

Deno.test("falha antes da marcação (criação do container) é 'before' e não marca", async () => {
  const s = scenario({
    override: (call) =>
      call.method === "POST" && call.url.endsWith(`/${IG}/media`)
        ? jsonResponse({ error: { message: "Parâmetro inválido" } }, 400)
        : null,
  });
  const res = await s.handle(s.body("instagram"));
  const data = (await res.json()) as { ok: boolean; stage: string; marked_publishing: boolean };
  assertEquals(data.ok, false);
  assertEquals(data.stage, "before");
  assertEquals(data.marked_publishing, false);
  assertEquals(s.calls.filter((c) => c.url.includes("channel_publishing")).length, 0);
});

Deno.test("carrossel: um container por imagem, pai CAROUSEL com os filhos, sem publicar antes do pai", async () => {
  const s = scenario({ publicationType: "carrossel", assetCount: 3 });
  const res = await s.handle(s.body("instagram"));
  const data = (await res.json()) as { ok: boolean };
  assertEquals(data.ok, true);
  const containers = s.calls.filter((c) => c.method === "POST" && c.url.endsWith(`/${IG}/media`));
  assertEquals(containers.length, 4);
  const parent = containers[3];
  assertStringIncludes(parent.body ?? "", "media_type=CAROUSEL");
  assertStringIncludes(parent.body ?? "", "children=c1%2Cc2%2Cc3");
  assertStringIncludes(parent.body ?? "", "caption=Legenda");
});

Deno.test("carrossel fora do limite de 2 a 10 é recusado antes de publicar", async () => {
  const s = scenario({ publicationType: "carrossel", assetCount: 1 });
  const res = await s.handle(s.body("instagram"));
  const data = (await res.json()) as { stage: string; marked_publishing: boolean };
  assertEquals(data.stage, "validation");
  assertEquals(data.marked_publishing, false);
  assertEquals(s.calls.filter((c) => c.url.endsWith("/media_publish")).length, 0);
});

Deno.test("imagem no Facebook: /photos com url e message, depois de publishing", async () => {
  const s = scenario();
  const res = await s.handle(s.body("facebook"));
  const data = (await res.json()) as { ok: boolean; result: { platform: string; platform_id: string } };
  assertEquals(data.ok, true);
  assertEquals(data.result.platform, "facebook");
  assertEquals(data.result.platform_id, "fb1");
  const mark = indexOf(s.calls, (c) => c.url.includes("channel_publishing"));
  const photo = indexOf(s.calls, (c) => c.url.endsWith(`/${FB}/photos`));
  assert(mark >= 0 && photo > mark, "publishing deve vir antes do /photos");
  assertStringIncludes(s.calls[photo].body ?? "", "message=Legenda");
});

Deno.test("token do Instagram perto do vencimento é renovado com lease e CAS antes de publicar", async () => {
  const s = scenario({ expires: NEAR });
  const res = await s.handle(s.body("instagram"));
  const data = (await res.json()) as { ok: boolean };
  assertEquals(data.ok, true);
  const names = s.calls.map((c) => c.url);
  const acquire = names.findIndex((u) => u.endsWith("/rpc/lotus_social_acquire_refresh_lease"));
  const refresh = names.findIndex((u) => u.includes("refresh_access_token"));
  const save = names.findIndex((u) => u.endsWith("/rpc/lotus_social_save_meta_token"));
  const release = names.findIndex((u) => u.endsWith("/rpc/lotus_social_release_refresh_lease"));
  assert(acquire >= 0 && refresh > acquire && save > refresh && release > save, "ordem lease → refresh → save → release");
  const saveBody = JSON.parse(s.calls[save].body ?? "{}") as Record<string, unknown>;
  assertEquals(saveBody.p_expected_access_token, "token-atual");
  assertEquals(saveBody.p_new_access_token, "token-novo");
  // a publicação usa o token novo
  const publish = s.calls.find((c) => c.url.endsWith(`/${IG}/media_publish`));
  assertStringIncludes(publish?.headers.get("authorization") ?? "", "token-novo");
});

Deno.test("token vencido não publica e não chama a Meta", async () => {
  const s = scenario({ expires: "2026-11-01T00:00:00Z" });
  const res = await s.handle(s.body("facebook"));
  const data = (await res.json()) as { stage: string; marked_publishing: boolean };
  assertEquals(data.stage, "token");
  assertEquals(data.marked_publishing, false);
  assertEquals(metaCalls(s.calls).length, 0);
});

Deno.test("Reel no Facebook: start, upload, marca publishing e só então finish (sem retry)", async () => {
  const s = scenario({
    publicationType: "reel",
    override: (call) => {
      if (call.url.endsWith(`/${FB}/video_reels`) && call.body?.includes("upload_phase=start")) {
        return jsonResponse({ video_id: "v1", upload_url: "https://rupload.test/v1" });
      }
      if (call.url === "https://rupload.test/v1") return jsonResponse({ success: true });
      if (call.url.endsWith(`/${FB}/video_reels`) && call.body?.includes("upload_phase=finish")) {
        return jsonResponse({ success: true });
      }
      if (call.url.includes("/v1?")) return jsonResponse({ status: { video_status: "ready" }, permalink_url: "https://fb.test/v1" });
      return null;
    },
  });
  const res = await s.handle(s.body("facebook"));
  const data = (await res.json()) as { ok: boolean; result: { platform_id: string } };
  assertEquals(data.ok, true);
  assertEquals(data.result.platform_id, "v1");
  const mark = indexOf(s.calls, (c) => c.url.includes("channel_publishing"));
  const upload = indexOf(s.calls, (c) => c.url === "https://rupload.test/v1");
  const finish = indexOf(s.calls, (c) => (c.body ?? "").includes("upload_phase=finish"));
  assert(upload >= 0 && mark > upload, "upload do vídeo antes de marcar publishing");
  assert(finish > mark, "finish (publica) só depois de marcar publishing");
  assertEquals(s.calls.filter((c) => (c.body ?? "").includes("upload_phase=finish")).length, 1);
});

Deno.test("não há retry de media_publish mesmo com 'publicado sem ID'", async () => {
  const s = scenario({
    override: (call) =>
      call.method === "POST" && call.url.endsWith(`/${IG}/media_publish`) ? jsonResponse({}) : null,
  });
  const res = await s.handle(s.body("instagram"));
  const data = (await res.json()) as { ok: boolean; stage: string; marked_publishing: boolean };
  assertEquals(data.ok, false);
  assertEquals(data.marked_publishing, true);
  assertEquals(s.calls.filter((c) => c.url.endsWith("/media_publish")).length, 1);
});

Deno.test("deadline_at: prazo absoluto mais curto que o timeout_ms vale; nada é marcado nem publicado", async () => {
  // timeout_ms de 60 s, mas deadline_at só 4 s após o início: o prazo efetivo é o menor (4 s).
  const s = scenario();
  const res = await s.handle(s.body("instagram", { timeout_ms: 60_000, deadline_at: Date.parse(START) + 4_000 }));
  const data = (await res.json()) as { ok: boolean; stage: string; marked_publishing: boolean; code?: string };
  assertEquals(data.ok, false);
  assertEquals(data.code, "deadline");
  assertEquals(data.marked_publishing, false);
  assertEquals(s.calls.filter((c) => c.url.endsWith("/rpc/lotus_social_dispatch_channel_publishing")).length, 0);
  assertEquals(s.calls.filter((c) => c.url.endsWith("/media_publish")).length, 0);
});

Deno.test("deadline_at inválido é recusado com 400, sem chamadas", async () => {
  const s = scenario();
  const res = await s.handle(s.body("instagram", { deadline_at: "amanhã" }));
  assertEquals(res.status, 400);
  assertEquals(s.calls.length, 0);
});

// ---------- abort em voo: prazo absoluto x timeout individual (rework R5) ----------

const isAbortedBy = (data: { code?: string }) => data.code === "deadline";

Deno.test("abort em voo na criação do container com prazo vencido: code deadline, nada marcado", async () => {
  // A chamada à Meta é abortada e o relógio passa do prazo durante ela (10 s de timeout_ms).
  const s = scenario({
    override: (call, tick) =>
      call.method === "POST" && call.url.endsWith(`/${IG}/media`) ? abortInFlight(tick, 10_000) : null,
  });
  const res = await s.handle(s.body("instagram", { timeout_ms: 10_000 }));
  const data = (await res.json()) as { ok: boolean; code?: string; stage: string; marked_publishing: boolean };
  assertEquals(data.ok, false);
  assert(isAbortedBy(data), "deve responder code deadline");
  assertEquals(data.marked_publishing, false);
  assertEquals(s.calls.filter((c) => c.url.endsWith("/rpc/lotus_social_dispatch_channel_publishing")).length, 0);
  assertEquals(metaCalls(s.calls).filter((c) => c.url.endsWith("/media_publish")).length, 0);
});

Deno.test("abort em voo do media_publish (após marcar): marked true, stage after, sem code deadline", async () => {
  const s = scenario({
    override: (call, tick) =>
      call.method === "POST" && call.url.endsWith(`/${IG}/media_publish`) ? abortInFlight(tick, 10_000) : null,
  });
  const res = await s.handle(s.body("instagram", { timeout_ms: 10_000 }));
  const data = (await res.json()) as { ok: boolean; code?: string; stage: string; marked_publishing: boolean };
  assertEquals(data.ok, false);
  assertEquals(data.marked_publishing, true);
  assertEquals(data.stage, "after");
  assertEquals(data.code, undefined, "depois de marcar, nunca code deadline (publicação pode ter ocorrido)");
  assertEquals(s.calls.filter((c) => c.url.endsWith("/rpc/lotus_social_dispatch_channel_publishing")).length, 1);
});

Deno.test("timeout individual com prazo absoluto sobrando: erro comum, sem code deadline", async () => {
  // A chamada falha com TimeoutError sem o relógio avançar: o prazo de 10 s ainda sobra.
  const s = scenario({
    override: (call) =>
      call.method === "POST" && call.url.endsWith(`/${IG}/media`)
        ? Promise.reject(new DOMException("The operation timed out.", "TimeoutError"))
        : null,
  });
  const res = await s.handle(s.body("instagram", { timeout_ms: 10_000 }));
  const data = (await res.json()) as { ok: boolean; code?: string; stage: string; marked_publishing: boolean };
  assertEquals(data.ok, false);
  assertEquals(data.code, undefined);
  assertEquals(data.marked_publishing, false);
  assertEquals(data.stage, "before");
});

Deno.test("leitura da tarefa abortada com prazo vencido: code deadline, nada marcado", async () => {
  const s = scenario({
    override: (call, tick) => (call.url.includes("/rest/v1/lotus_posts") ? abortInFlight(tick, 10_000) : null),
  });
  const res = await s.handle(s.body("instagram", { timeout_ms: 10_000 }));
  const data = (await res.json()) as { ok: boolean; code?: string; marked_publishing: boolean };
  assertEquals(data.ok, false);
  assert(isAbortedBy(data), "deve responder code deadline");
  assertEquals(data.marked_publishing, false);
});

Deno.test("credencial abortada com prazo vencido: code deadline, nada marcado", async () => {
  const s = scenario({
    override: (call, tick) =>
      call.url.endsWith("/rpc/lotus_social_get_credentials") ? abortInFlight(tick, 10_000) : null,
  });
  const res = await s.handle(s.body("facebook", { timeout_ms: 10_000 }));
  const data = (await res.json()) as { ok: boolean; code?: string; marked_publishing: boolean };
  assert(isAbortedBy(data), "deve responder code deadline");
  assertEquals(data.marked_publishing, false);
});

// ---------- abort na leitura do corpo da resposta (rework R6) ----------

Deno.test("poll do container com corpo abortado pelo prazo vencido: code deadline, nada marcado", async () => {
  const s = scenario({
    override: (call, tick) =>
      call.method === "GET" && /\/c\d+\?/.test(call.url) ? abortedBody(200, () => tick(10_000)) : null,
  });
  const res = await s.handle(s.body("instagram", { timeout_ms: 10_000 }));
  const data = (await res.json()) as { ok: boolean; code?: string; marked_publishing: boolean };
  assertEquals(data.ok, false);
  assert(isAbortedBy(data), "deve responder code deadline");
  assertEquals(data.marked_publishing, false);
  assertEquals(s.calls.filter((c) => c.url.endsWith("/rpc/lotus_social_dispatch_channel_publishing")).length, 0);
  assertEquals(metaCalls(s.calls).filter((c) => c.url.endsWith("/media_publish")).length, 0);
});

Deno.test("renovação do token do Instagram com corpo abortado pelo prazo: token atual segue, publicação para antes de marcar", async () => {
  // O token atual ainda vale: a renovação falha sem derrubar a publicação; o próximo passo vê o prazo vencido.
  const s = scenario({
    expires: NEAR,
    override: (call, tick) =>
      call.url.includes("refresh_access_token") ? abortedBody(200, () => tick(10_000)) : null,
  });
  const res = await s.handle(s.body("instagram", { timeout_ms: 10_000 }));
  const data = (await res.json()) as { ok: boolean; code?: string; marked_publishing: boolean };
  assert(s.calls.some((c) => c.url.includes("refresh_access_token")), "a renovação foi tentada");
  assertEquals(s.calls.filter((c) => c.url.endsWith("/rpc/lotus_social_save_meta_token")).length, 0);
  assert(isAbortedBy(data), "deve responder code deadline");
  assertEquals(data.marked_publishing, false);
});

Deno.test("media_publish com corpo abortado pelo prazo (após marcar): marked true, stage after, sem code deadline", async () => {
  const s = scenario({
    override: (call, tick) =>
      call.method === "POST" && call.url.endsWith(`/${IG}/media_publish`) ? abortedBody(200, () => tick(10_000)) : null,
  });
  const res = await s.handle(s.body("instagram", { timeout_ms: 10_000 }));
  const data = (await res.json()) as { ok: boolean; code?: string; stage: string; marked_publishing: boolean };
  assertEquals(data.ok, false);
  assertEquals(data.marked_publishing, true);
  assertEquals(data.stage, "after");
  assertEquals(data.code, undefined, "depois de marcar, nunca code deadline");
});

Deno.test("poll com corpo abortado e prazo absoluto sobrando: erro comum, sem code deadline", async () => {
  // Sem o relógio avançar, o prazo de 60 s ainda sobra: o aborto é do timeout individual.
  const s = scenario({
    override: (call) =>
      call.method === "GET" && /\/c\d+\?/.test(call.url) ? abortedBody(200) : null,
  });
  const res = await s.handle(s.body("instagram", { timeout_ms: 60_000 }));
  const data = (await res.json()) as { ok: boolean; code?: string; stage: string; marked_publishing: boolean };
  assertEquals(data.ok, false);
  assertEquals(data.code, undefined);
  assertEquals(data.marked_publishing, false);
  assertEquals(data.stage, "before");
});

Deno.test("leitura da tarefa com corpo de erro abortado pelo prazo vencido: code deadline, nada marcado", async () => {
  // Erro do banco (HTTP 500) cujo corpo aborta na leitura: o aborto sobe e vira code deadline antes de marcar.
  const s = scenario({
    override: (call, tick) =>
      call.url.includes("/rest/v1/lotus_posts") ? abortedBody(500, () => tick(10_000)) : null,
  });
  const res = await s.handle(s.body("instagram", { timeout_ms: 10_000 }));
  const data = (await res.json()) as { ok: boolean; code?: string; marked_publishing: boolean };
  assertEquals(data.ok, false);
  assert(isAbortedBy(data), "deve responder code deadline");
  assertEquals(data.marked_publishing, false);
});

// ---------- Instagram Unified Login (SUAT) e Facebook Page Token sem validade ----------

const GRAPH_FB_BASE = "https://graph.facebook.com/v25.0";
const GRAPH_IG_BASE = "https://graph.instagram.com/v25.0";
const SUAT_META = { token_type: "system_user_unified_login", graph_host: GRAPH_FB_BASE, ig_user_id: IG };
const renewalCalls = (calls: RecordedCall[]) =>
  calls.filter((c) =>
    c.url.includes("refresh_access_token") ||
    c.url.endsWith("/rpc/lotus_social_acquire_refresh_lease") ||
    c.url.endsWith("/rpc/lotus_social_save_meta_token")
  );

Deno.test("IG SUAT (EAA, expires null, meta Unified Login): as 4 chamadas à Meta vão para graph.facebook.com, zero renovação", async () => {
  const s = scenario({ token: "EAAGsuat", expires: null, meta: SUAT_META });
  const res = await s.handle(s.body("instagram"));
  const data = (await res.json()) as { ok: boolean; marked_publishing: boolean; result: { platform_id: string } };
  assertEquals(data.ok, true);
  assertEquals(data.marked_publishing, true);
  assertEquals(data.result.platform_id, "m1");
  const graph = metaCalls(s.calls);
  assertEquals(graph.length, 4, "container, poll, media_publish e permalink");
  for (const c of graph) assert(c.url.startsWith(`${GRAPH_FB_BASE}/`), `host inesperado: ${c.url}`);
  assertEquals(renewalCalls(s.calls).length, 0, "SUAT não renova nem pede lease");
  const publish = s.calls.find((c) => c.url.endsWith(`/${IG}/media_publish`));
  assertStringIncludes(publish?.headers.get("authorization") ?? "", "Bearer EAAGsuat");
});

Deno.test("IG SUAT sem meta (fallback por prefixo EAA, expires null): graph.facebook.com em todas as chamadas, zero renovação", async () => {
  const s = scenario({ token: "EAAGsuat", expires: null, meta: null });
  const res = await s.handle(s.body("instagram"));
  const data = (await res.json()) as { ok: boolean; marked_publishing: boolean };
  assertEquals(data.ok, true);
  assertEquals(data.marked_publishing, true);
  const graph = metaCalls(s.calls);
  assertEquals(graph.length, 4);
  for (const c of graph) assert(c.url.startsWith(`${GRAPH_FB_BASE}/`), `host inesperado: ${c.url}`);
  assertEquals(renewalCalls(s.calls).length, 0);
});

Deno.test("IG com graph_host não permitido: ignora o host (nada vai a evil.example) e segue SUAT no graph.facebook.com", async () => {
  const s = scenario({
    token: "EAAGsuat",
    expires: null,
    meta: { token_type: "system_user_unified_login", graph_host: "https://evil.example/v25.0" },
  });
  const res = await s.handle(s.body("instagram"));
  const data = (await res.json()) as { ok: boolean };
  assertEquals(data.ok, true);
  assertEquals(s.calls.filter((c) => c.url.includes("evil.example")).length, 0, "Bearer não pode sair para host arbitrário");
  const graph = metaCalls(s.calls);
  assertEquals(graph.length, 4);
  for (const c of graph) assert(c.url.startsWith(`${GRAPH_FB_BASE}/`), `host inesperado: ${c.url}`);
  assertEquals(renewalCalls(s.calls).length, 0);
});

Deno.test("IG legado (IG..., expira em 10 dias): usa graph.instagram.com e renova com lease e CAS", async () => {
  const s = scenario({ token: "IGQVJlegado", expires: NEAR, meta: null });
  const res = await s.handle(s.body("instagram"));
  const data = (await res.json()) as { ok: boolean; marked_publishing: boolean };
  assertEquals(data.ok, true);
  assertEquals(data.marked_publishing, true);
  assert(s.calls.some((c) => c.url.includes("refresh_access_token")), "renovação deve ocorrer no legado");
  const save = s.calls.find((c) => c.url.endsWith("/rpc/lotus_social_save_meta_token"));
  assertStringIncludes(save?.body ?? "", "IGQVJlegado");
  const graph = metaCalls(s.calls);
  assert(graph.length >= 5, "refresh + 4 chamadas de publicação");
  for (const c of graph) assert(c.url.startsWith(`${GRAPH_IG_BASE}/`), `host inesperado: ${c.url}`);
  const publish = s.calls.find((c) => c.url.endsWith(`/${IG}/media_publish`));
  assertStringIncludes(publish?.headers.get("authorization") ?? "", "token-novo");
});

Deno.test("Facebook Page Token sem validade (expires null, never_expires): publica sem renovação em graph.facebook.com", async () => {
  const s = scenario({
    channel: "facebook",
    token: "EAAPaginaPermanente",
    expires: null,
    meta: { token_type: "page_access_token_never_expires", graph_host: GRAPH_FB_BASE },
  });
  const res = await s.handle(s.body("facebook"));
  const data = (await res.json()) as { ok: boolean; marked_publishing: boolean; result: { platform: string; platform_id: string } };
  assertEquals(data.ok, true);
  assertEquals(data.marked_publishing, true);
  assertEquals(data.result.platform, "facebook");
  assertEquals(data.result.platform_id, "fb1");
  assertEquals(renewalCalls(s.calls).length, 0, "Página não renova");
  const photo = s.calls.find((c) => c.url.endsWith(`/${FB}/photos`));
  assert(photo?.url.startsWith(`${GRAPH_FB_BASE}/`), "Página usa graph.facebook.com");
  assertStringIncludes(photo?.headers.get("authorization") ?? "", "Bearer EAAPaginaPermanente");
});

Deno.test("conflito SUAT EAA com graph_host = GRAPH_IG: prefixo manda, graph.facebook.com sem renovar", async () => {
  const s = scenario({ token: "EAAGsuat", expires: null, meta: { token_type: "system_user_unified_login", graph_host: GRAPH_IG_BASE } });
  const res = await s.handle(s.body("instagram"));
  const data = (await res.json()) as { ok: boolean; marked_publishing: boolean };
  assertEquals(data.ok, true);
  assertEquals(data.marked_publishing, true);
  const graph = metaCalls(s.calls);
  assertEquals(graph.length, 4);
  for (const c of graph) assert(c.url.startsWith(`${GRAPH_FB_BASE}/`), `host inesperado: ${c.url}`);
  assertEquals(renewalCalls(s.calls).length, 0, "SUAT não renova nem pede lease");
  assertEquals(s.calls.filter((c) => c.url.startsWith(GRAPH_IG_BASE)).length, 0, "nada vai a graph.instagram.com");
});

Deno.test("conflito legado IG... com graph_host = GRAPH_FB e token vencendo: prefixo manda, renova e publica em graph.instagram.com", async () => {
  const s = scenario({ token: "IGQVJlegado", expires: NEAR, meta: { token_type: "long_lived", graph_host: GRAPH_FB_BASE } });
  const res = await s.handle(s.body("instagram"));
  const data = (await res.json()) as { ok: boolean; marked_publishing: boolean };
  assertEquals(data.ok, true);
  assertEquals(data.marked_publishing, true);
  assert(s.calls.some((c) => c.url.includes("refresh_access_token")), "renovação deve ocorrer no legado");
  const graph = metaCalls(s.calls);
  assert(graph.length >= 5, "refresh + 4 chamadas de publicação");
  for (const c of graph) assert(c.url.startsWith(`${GRAPH_IG_BASE}/`), `host inesperado: ${c.url}`);
  assertEquals(s.calls.filter((c) => c.url.startsWith(GRAPH_FB_BASE)).length, 0, "nada vai a graph.facebook.com");
  const publish = s.calls.find((c) => c.url.endsWith(`/${IG}/media_publish`));
  assertStringIncludes(publish?.headers.get("authorization") ?? "", "token-novo");
});

// ---------- Reel/story de vídeo: container pendente (Lotus V8, prazo entre rodadas) ----------

const VIDEO_CONTAINER = "5001";
const CREATED_AT = "2026-11-27T12:00:00.000Z";

/** Container de vídeo 5001: cria com esse id; `status(n)` responde à n-ésima consulta (a partir de 1). */
function videoContainer(status: (n: number) => Record<string, unknown>) {
  let polls = 0;
  return (call: RecordedCall): Response | null => {
    if (call.method === "POST" && call.url.endsWith(`/${IG}/media`)) return jsonResponse({ id: VIDEO_CONTAINER });
    if (call.method === "GET" && call.url.includes(`/${VIDEO_CONTAINER}?`)) return jsonResponse(status(++polls));
    return null;
  };
}
const pollsOf = (calls: RecordedCall[]) => calls.filter((c) => c.method === "GET" && c.url.includes(`/${VIDEO_CONTAINER}?`));

Deno.test("Reel de teste cria o container com compartilhamento manual", async () => {
  const s = scenario({
    publicationType: "reel_teste",
    override: videoContainer(() => ({ status_code: "FINISHED" })),
  });
  const res = await s.handle(s.body("instagram"));
  assertEquals((await res.json()).ok, true);
  const create = s.calls.find((c) => c.method === "POST" && c.url.endsWith(`/${IG}/media`));
  const params = new URLSearchParams(create?.body ?? "");
  assertEquals(params.get("trial_params"), '{"graduation_strategy":"MANUAL"}');
  assertEquals(params.has("share_to_feed"), false);
});

Deno.test("Reel IG: mais de 20 consultas numa rodada (45 tentativas) e publica", async () => {
  const stub = videoContainer((n) => ({ status_code: n >= 25 ? "FINISHED" : "IN_PROGRESS" }));
  const s = scenario({ publicationType: "reel", override: (call) => stub(call) });
  const res = await s.handle(s.body("instagram"));
  const data = (await res.json()) as { ok: boolean; marked_publishing: boolean; result?: { platform_id: string } };
  assertEquals(data.ok, true);
  assertEquals(data.result?.platform_id, "m1");
  assertEquals(pollsOf(s.calls).length, 25, "25 consultas até FINISHED, sem parar na 20ª");
  assertEquals(metaCalls(s.calls).filter((c) => c.url.endsWith("/media_publish")).length, 1);
});

Deno.test("Reel IG: prazo antes de a Meta terminar devolve deferred_state com o container, sem marcar", async () => {
  const stub = videoContainer(() => ({ status_code: "IN_PROGRESS" }));
  const s = scenario({ publicationType: "reel", override: (call) => stub(call) });
  const res = await s.handle(s.body("instagram", { timeout_ms: 30_000 }));
  const data = (await res.json()) as { ok: boolean; code?: string; marked_publishing: boolean; deferred_state?: unknown };
  assertEquals(data.ok, false);
  assertEquals(data.code, "deadline");
  assertEquals(data.marked_publishing, false);
  assertEquals(data.deferred_state, { pending_container_id: VIDEO_CONTAINER, pending_container_created_at: CREATED_AT });
  assertEquals(s.calls.filter((c) => c.url.endsWith("/rpc/lotus_social_dispatch_channel_publishing")).length, 0);
  assertEquals(metaCalls(s.calls).filter((c) => c.url.endsWith("/media_publish")).length, 0);
});

Deno.test("Reel IG: GET lento que estoura a fatia antes da reserva adia com o container guardado, sem marcar", async () => {
  // Prazo de 20 s. Criado o container (janela cabe), a 1ª consulta gasta 15 s: a fatia antes da reserva
  // de 8 s acabou, então a consulta é abortada como DeadlineError. Nada marcado, container guardado.
  const stub = videoContainer(() => ({ status_code: "FINISHED" }));
  const s = scenario({
    publicationType: "reel",
    override: (call, tick) =>
      call.method === "GET" && call.url.includes(`/${VIDEO_CONTAINER}?`) ? abortInFlight(tick, 15_000) : stub(call),
  });
  const res = await s.handle(s.body("instagram", { timeout_ms: 20_000 }));
  const data = (await res.json()) as { ok: boolean; code?: string; marked_publishing: boolean; deferred_state?: unknown };
  assertEquals(data.ok, false);
  assertEquals(data.code, "deadline");
  assertEquals(data.marked_publishing, false);
  assertEquals(data.deferred_state, { pending_container_id: VIDEO_CONTAINER, pending_container_created_at: CREATED_AT });
  assertEquals(metaCalls(s.calls).filter((c) => c.url.endsWith("/media_publish")).length, 0);
});

Deno.test("Reel IG: RPC de marcação que estoura o teto não envia o POST de publicação", async () => {
  // A RPC de marcação tem teto de 2 s. Se ela falha, nada foi enviado à Meta: sem media_publish.
  const stub = videoContainer(() => ({ status_code: "FINISHED" }));
  const s = scenario({
    publicationType: "reel",
    override: (call, tick) =>
      call.url.endsWith("/rpc/lotus_social_dispatch_channel_publishing") ? abortInFlight(tick, 2_000) : stub(call),
  });
  const res = await s.handle(s.body("instagram", { timeout_ms: 20_000 }));
  const data = (await res.json()) as { ok: boolean; marked_publishing: boolean };
  assertEquals(data.ok, false);
  assertEquals(metaCalls(s.calls).filter((c) => c.url.endsWith("/media_publish")).length, 0);
});

Deno.test("Reel IG: RPC de marcação dentro do teto deixa janela e o POST de publicação segue", async () => {
  const stub = videoContainer(() => ({ status_code: "FINISHED" }));
  const s = scenario({
    publicationType: "reel",
    override: (call, tick) => {
      if (call.url.endsWith("/rpc/lotus_social_dispatch_channel_publishing")) tick(1_500);
      return stub(call);
    },
  });
  const res = await s.handle(s.body("instagram", { timeout_ms: 20_000 }));
  const data = (await res.json()) as { ok: boolean; marked_publishing: boolean };
  assertEquals(data.ok, true);
  assertEquals(data.marked_publishing, true);
  assertEquals(metaCalls(s.calls).filter((c) => c.url.endsWith("/media_publish")).length, 1);
});

Deno.test("Reel IG: janela curta (abaixo da mínima de vídeo) não cria container: adia sem POST /media nem deferred_state", async () => {
  // 12 s de prazo: menos que a janela mínima de vídeo (preparo + consulta + reserva). Nada é criado.
  const stub = videoContainer(() => ({ status_code: "FINISHED" }));
  const s = scenario({ publicationType: "reel", override: (call) => stub(call) });
  const res = await s.handle(s.body("instagram", { timeout_ms: 12_000 }));
  const data = (await res.json()) as { ok: boolean; code?: string; marked_publishing: boolean; deferred_state?: unknown };
  assertEquals(data.ok, false);
  assertEquals(data.code, "deadline");
  assertEquals(data.marked_publishing, false);
  assertEquals(data.deferred_state, undefined);
  assertEquals(metaCalls(s.calls).filter((c) => c.method === "POST" && c.url.endsWith(`/${IG}/media`)).length, 0);
});

Deno.test("Reel IG retomado com data no futuro (além de 1 min): falha limpa, sem consultar o container", async () => {
  const stub = videoContainer(() => ({ status_code: "FINISHED" }));
  const s = scenario({
    publicationType: "reel",
    platformResults: { instagram: { pending_container_id: VIDEO_CONTAINER, pending_container_created_at: "2026-11-27T13:00:00.000Z" } },
    override: (call) => stub(call),
  });
  const res = await s.handle(s.body("instagram"));
  const data = (await res.json()) as { ok: boolean; marked_publishing: boolean };
  assertEquals(data.ok, false);
  assertEquals(data.marked_publishing, false);
  assertEquals(pollsOf(s.calls).length, 0);
  assertEquals(metaCalls(s.calls).filter((c) => c.url.endsWith("/media_publish")).length, 0);
});

Deno.test("Reel IG retomado com data até 1 min à frente (folga de relógio): aceito e publica", async () => {
  const stub = videoContainer(() => ({ status_code: "FINISHED" }));
  const s = scenario({
    publicationType: "reel",
    platformResults: { instagram: { pending_container_id: VIDEO_CONTAINER, pending_container_created_at: "2026-11-27T12:00:30.000Z" } },
    override: (call) => stub(call),
  });
  const res = await s.handle(s.body("instagram"));
  const data = (await res.json()) as { ok: boolean };
  assertEquals(data.ok, true);
  assertEquals(pollsOf(s.calls).length >= 1, true);
});

Deno.test("Reel IG: falha depois de marcar publishing nunca devolve deferred_state", async () => {
  const stub = videoContainer(() => ({ status_code: "FINISHED" }));
  const s = scenario({
    publicationType: "reel",
    override: (call, tick) => {
      if (call.method === "POST" && call.url.endsWith(`/${IG}/media_publish`)) return abortedBody(200, () => tick(200_000));
      return stub(call);
    },
  });
  const res = await s.handle(s.body("instagram"));
  const data = (await res.json()) as { ok: boolean; code?: string; marked_publishing: boolean; deferred_state?: unknown };
  assertEquals(data.ok, false);
  assertEquals(data.marked_publishing, true);
  assertEquals(data.code, undefined, "depois de marcar, sem code deadline");
  assertEquals(data.deferred_state, undefined);
});

Deno.test("Reel IG retomado: reaproveita o container pendente, pula POST /media e publica", async () => {
  const stub = videoContainer(() => ({ status_code: "FINISHED" }));
  const s = scenario({
    publicationType: "reel",
    platformResults: { instagram: { pending_container_id: VIDEO_CONTAINER, pending_container_created_at: "2026-11-27T11:50:00.000Z" } },
    override: (call) => stub(call),
  });
  const res = await s.handle(s.body("instagram"));
  const data = (await res.json()) as { ok: boolean; marked_publishing: boolean; result?: { platform_id: string } };
  assertEquals(data.ok, true);
  assertEquals(data.result?.platform_id, "m1");
  assertEquals(s.calls.filter((c) => c.method === "POST" && c.url.endsWith(`/${IG}/media`)).length, 0, "sem criar container de novo");
  assert(pollsOf(s.calls).length >= 1, "consulta o container retomado");
  assertEquals(metaCalls(s.calls).filter((c) => c.url.endsWith("/media_publish")).length, 1);
});

Deno.test("Reel IG retomado com container de mais de 30 min: falha limpa, sem criar nem publicar", async () => {
  const stub = videoContainer(() => ({ status_code: "FINISHED" }));
  const s = scenario({
    publicationType: "reel",
    platformResults: { instagram: { pending_container_id: VIDEO_CONTAINER, pending_container_created_at: "2026-11-27T11:29:59.000Z" } },
    override: (call) => stub(call),
  });
  const res = await s.handle(s.body("instagram"));
  const data = (await res.json()) as { ok: boolean; marked_publishing: boolean; error?: string; code?: string; deferred_state?: unknown };
  assertEquals(data.ok, false);
  assertEquals(data.marked_publishing, false);
  assertStringIncludes(data.error ?? "", "Tempo esgotado");
  assertEquals(data.code, undefined);
  assertEquals(data.deferred_state, undefined);
  assertEquals(s.calls.filter((c) => c.method === "POST" && c.url.endsWith(`/${IG}/media`)).length, 0);
  assertEquals(metaCalls(s.calls).filter((c) => c.url.endsWith("/media_publish")).length, 0);
});

Deno.test("Reel IG retomado com data inválida: falha limpa, sem consultar o container", async () => {
  const stub = videoContainer(() => ({ status_code: "FINISHED" }));
  const s = scenario({
    publicationType: "reel",
    platformResults: { instagram: { pending_container_id: VIDEO_CONTAINER, pending_container_created_at: "não é data" } },
    override: (call) => stub(call),
  });
  const res = await s.handle(s.body("instagram"));
  const data = (await res.json()) as { ok: boolean; marked_publishing: boolean };
  assertEquals(data.ok, false);
  assertEquals(data.marked_publishing, false);
  assertEquals(pollsOf(s.calls).length, 0);
  assertEquals(metaCalls(s.calls).filter((c) => c.url.endsWith("/media_publish")).length, 0);
});

Deno.test("Reel IG retomado: container ERROR ou EXPIRED falha limpo, sem publicar", async () => {
  for (const code of ["ERROR", "EXPIRED"]) {
    const stub = videoContainer(() => ({ status_code: code }));
    const s = scenario({
      publicationType: "reel",
      platformResults: { instagram: { pending_container_id: VIDEO_CONTAINER, pending_container_created_at: "2026-11-27T11:55:00.000Z" } },
      override: (call) => stub(call),
    });
    const res = await s.handle(s.body("instagram"));
    const data = (await res.json()) as { ok: boolean; marked_publishing: boolean; error?: string };
    assertEquals(data.ok, false, code);
    assertEquals(data.marked_publishing, false, code);
    assertStringIncludes(data.error ?? "", code);
    assertEquals(metaCalls(s.calls).filter((c) => c.url.endsWith("/media_publish")).length, 0, code);
  }
});

Deno.test("story de vídeo IG usa a mesma retomada do Reel: 45 tentativas e deferred_state no prazo", async () => {
  const stub = videoContainer(() => ({ status_code: "IN_PROGRESS" }));
  const s = scenario({ publicationType: "story_video", override: (call) => stub(call) });
  const res = await s.handle(s.body("instagram", { timeout_ms: 30_000 }));
  const data = (await res.json()) as { code?: string; deferred_state?: unknown };
  assertEquals(data.code, "deadline");
  assertEquals(data.deferred_state, { pending_container_id: VIDEO_CONTAINER, pending_container_created_at: CREATED_AT });
});

Deno.test("imagem IG não guarda container pendente: prazo na sondagem segue sem deferred_state", async () => {
  const s = scenario({
    override: (call) =>
      call.method === "GET" && /\/c\d+\?/.test(call.url) ? jsonResponse({ status_code: "IN_PROGRESS" }) : null,
  });
  const res = await s.handle(s.body("instagram", { timeout_ms: 30_000 }));
  const data = (await res.json()) as { ok: boolean; code?: string; deferred_state?: unknown };
  assertEquals(data.ok, false);
  assertEquals(data.deferred_state, undefined);
});

/** Preparo (carregar agendamento, credencial, host) consome `prepMs` antes da checagem da janela. */
function prepScenario(prepMs: number) {
  let first = true;
  const stub = videoContainer(() => ({ status_code: "FINISHED" }));
  return scenario({
    publicationType: "reel",
    override: (call, tick) => {
      if (first) {
        first = false;
        tick(prepMs);
      }
      return stub(call);
    },
  });
}

Deno.test("Reel IG: preparo de 1 ms com o mínimo do dispatcher (18 s) prossegue e publica, sem adiar em loop", async () => {
  const s = prepScenario(1);
  const res = await s.handle(s.body("instagram", { timeout_ms: 18_000 }));
  const data = (await res.json()) as { ok: boolean; marked_publishing: boolean };
  assertEquals(data.ok, true);
  assertEquals(data.marked_publishing, true);
  assertEquals(metaCalls(s.calls).filter((c) => c.method === "POST" && c.url.endsWith(`/${IG}/media`)).length, 1);
  assertEquals(metaCalls(s.calls).filter((c) => c.url.endsWith("/media_publish")).length, 1);
});

Deno.test("Reel IG: preparo de 1 s com o mínimo do dispatcher (18 s) prossegue e publica, sem adiar em loop", async () => {
  const s = prepScenario(1_000);
  const res = await s.handle(s.body("instagram", { timeout_ms: 18_000 }));
  const data = (await res.json()) as { ok: boolean; marked_publishing: boolean };
  assertEquals(data.ok, true);
  assertEquals(data.marked_publishing, true);
  assertEquals(metaCalls(s.calls).filter((c) => c.method === "POST" && c.url.endsWith(`/${IG}/media`)).length, 1);
});

Deno.test("Reel IG: POST /media lento é cortado no teto (restante - 11 s): 9 s em prazo de 20 s, sem container e sem GET", async () => {
  // Prazo 20 s: teto do POST = 20 - 3 (sondagem mínima) - 8 (reserva) = 9 s. O POST é cortado nesse instante.
  const s = scenario({
    publicationType: "reel",
    override: (call, tick) =>
      call.method === "POST" && call.url.endsWith(`/${IG}/media`) ? abortInFlight(tick, 9_000) : null,
  });
  const res = await s.handle(s.body("instagram", { timeout_ms: 20_000 }));
  const data = (await res.json()) as { ok: boolean; code?: string; marked_publishing: boolean; deferred_state?: unknown };
  assertEquals(data.ok, false);
  assertEquals(data.code, "deadline");
  assertEquals(data.marked_publishing, false);
  assertEquals(data.deferred_state, undefined, "sem id de container, nada a retomar");
  assertEquals(pollsOf(s.calls).length, 0);
  assertEquals(metaCalls(s.calls).filter((c) => c.url.endsWith("/media_publish")).length, 0);
});

Deno.test("Reel IG: criação dentro do teto (5 s de 20 s) deixa a sondagem executar pelo menos um GET na rodada", async () => {
  // Após o POST de 5 s, restam 15 s: a sondagem tem 15 - 8 = 7 s de fatia útil. Pelo menos um GET acontece.
  let polls = 0;
  const s = scenario({
    publicationType: "reel",
    override: (call, tick) => {
      if (call.method === "POST" && call.url.endsWith(`/${IG}/media`)) {
        tick(5_000);
        return jsonResponse({ id: VIDEO_CONTAINER });
      }
      if (call.method === "GET" && call.url.includes(`/${VIDEO_CONTAINER}?`)) {
        polls++;
        return jsonResponse({ status_code: "IN_PROGRESS" });
      }
      return null;
    },
  });
  const res = await s.handle(s.body("instagram", { timeout_ms: 20_000 }));
  const data = (await res.json()) as { ok: boolean; code?: string; marked_publishing: boolean; deferred_state?: unknown };
  assertEquals(polls >= 1, true, "a sondagem roda ao menos uma consulta");
  assertEquals(data.marked_publishing, false);
  // createdAt é o instante da criação: 5 s depois do início.
  assertEquals(data.deferred_state, { pending_container_id: VIDEO_CONTAINER, pending_container_created_at: "2026-11-27T12:00:05.000Z" });
  assertEquals(metaCalls(s.calls).filter((c) => c.url.endsWith("/media_publish")).length, 0);
});
