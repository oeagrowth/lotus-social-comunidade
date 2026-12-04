import {
  assert,
  assertEquals,
  assertStringIncludes,
  clock,
  INTERNAL_KEY,
  jsonResponse,
  mockFetch,
  type RecordedCall,
  TEST_ACCOUNT_ROW,
  TEST_ENV,
} from "../_shared/lotus-social/testing.ts";
import { handleIntake } from "./handler.ts";

const OWNER = "a0000000-0000-4000-8000-000000000001";
const FAR_FUTURE = "2099-01-01T00:00:00.000Z";
const START = "2026-11-27T12:00:00.000Z";
const CANVA_EXPORTS = "https://api.canva.com/rest/v1/exports";

const CREDS = {
  r_account_key: "canva",
  r_platform: "canva",
  r_client_id: "client",
  r_client_secret: "secret",
  r_access_token: "access-token",
  r_refresh_token: "refresh-token",
  r_access_token_expires_at: FAR_FUTURE,
  r_refresh_lease_owner: null,
  r_refresh_lease_expires_at: null,
  r_meta: null,
};

interface World {
  taskMetadata: Record<string, unknown> | null;
  post: Record<string, unknown> | null;
  reserved: Record<string, unknown>;
  reserveError: { status: number; code: string } | null;
  claimRows: unknown[];
  listIds: number[];
  exportStatus: "in_progress" | "success" | "failed";
  exportThrows: boolean;
  saveJobConflict: boolean;
  failOutcome: "retry" | "needs_review";
  finalizeOk: boolean;
}

function defaultWorld(overrides: Partial<World> = {}): World {
  return {
    taskMetadata: null,
    post: postRow(),
    reserved: {
      reused: false,
      intake_run_id: "run-1",
      export_jobs: [],
      effective_repost_number: null,
      force_repost: false,
    },
    reserveError: null,
    claimRows: [],
    listIds: [],
    exportStatus: "success",
    exportThrows: false,
    saveJobConflict: false,
    failOutcome: "retry",
    finalizeOk: true,
    ...overrides,
  };
}

function world(overrides: Partial<World> = {}) {
  const w = defaultWorld(overrides);
  const counter = { posts: 0 };
  return mockFetch((call) => route(call, w, counter));
}

function route(call: RecordedCall, w: World, counter: { posts: number }): Response {
  const url = call.url;
  if (url.includes("/rest/v1/rpc/")) return rpcRoute(url.split("/rest/v1/rpc/")[1], w, call);
  if (url.includes("/rest/v1/lotus_accounts?")) return jsonResponse([TEST_ACCOUNT_ROW]);
  if (url.includes("/rest/v1/lotus_posts?")) {
    return jsonResponse(w.post ? [{ ...w.post, metadata: w.taskMetadata }] : []);
  }
  if (url.startsWith("https://midia.test/")) return fileResponse("conteudo");
  if (url === CANVA_EXPORTS && call.method === "POST") {
    if (w.exportThrows) throw new DOMException("O tempo esgotou.", "TimeoutError");
    counter.posts += 1;
    return jsonResponse({ job: { id: `job-${counter.posts}`, status: "in_progress", urls: [] } });
  }
  if (url.startsWith(`${CANVA_EXPORTS}/`)) {
    const id = decodeURIComponent(url.split("/exports/")[1]);
    const done = w.exportStatus === "success";
    return jsonResponse({
      job: { id, status: w.exportStatus, urls: done ? [`https://canva.test/${id}.jpg`] : [] },
    });
  }
  if (url.startsWith("https://canva.test/")) return fileResponse("conteudo");
  if (url.includes("/storage/v1/object/")) return jsonResponse({ Key: "ok" });
  if (url.includes("/functions/v1/lotus-sos")) return jsonResponse({ ok: true });
  return jsonResponse({ message: "rota não prevista no teste" }, 500);
}

function rpcRoute(name: string, w: World, call: RecordedCall): Response {
  switch (name) {
    case "lotus_social_get_credentials":
      return jsonResponse([CREDS]);
    case "lotus_social_reserve_intake":
      return w.reserveError
        ? jsonResponse({ code: w.reserveError.code, message: "Execução obsoleta." }, w.reserveError.status)
        : jsonResponse(w.reserved);
    case "lotus_social_list_exporting_tasks":
      return jsonResponse(w.listIds);
    case "lotus_social_claim_exporting_tasks": {
      // Como o SQL: entrega no máximo p_limit linhas e as tira da fila (não são reivindicadas de novo).
      const n = Number(bodyOf(call).p_limit);
      return jsonResponse(w.claimRows.splice(0, n));
    }
    case "lotus_social_save_export_job":
      return w.saveJobConflict
        ? jsonResponse({ code: "P0409", message: "Já há job de export para este papel nesta execução." }, 409)
        : jsonResponse(true);
    case "lotus_social_renew_export_lease":
    case "lotus_social_release_export_lease":
      return jsonResponse(true);
    case "lotus_social_finalize_intake":
      return jsonResponse(w.finalizeOk);
    case "lotus_social_fail_export":
      return jsonResponse(w.failOutcome);
    default:
      return jsonResponse({ code: "PGRST202", message: "rpc desconhecida" }, 404);
  }
}

/** Corpo em stream sem arrayBuffer/text: qualquer leitura inteira é erro. */
function fileResponse(text: string): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
  return {
    ok: true,
    status: 200,
    body: stream,
    arrayBuffer() {
      throw new Error("arrayBuffer proibido no caminho de upload");
    },
    text() {
      throw new Error("text proibido no caminho de upload");
    },
  } as unknown as Response;
}

/** Linha de public.lotus_posts: Reel do Canva na conta de teste. */
function postRow(extra: Record<string, unknown> = {}) {
  return {
    id: 4242,
    account_key: "marca",
    title: "Post teste",
    caption: "Legenda do post",
    publication_type: "reel",
    scheduled_at: "2026-11-28T14:30:00-03:00",
    canva_url: "https://www.canva.com/design/DAFabc123/view",
    canva_pages: [1],
    reel_cover_page: null,
    media_urls: null,
    youtube_title: null,
    collaborators: null,
    ...extra,
  };
}

function request(body: unknown, rawText?: string): Request {
  return new Request("https://supa.test/functions/v1/lotus-social-intake", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-lotus-social-key": INTERNAL_KEY },
    body: rawText ?? JSON.stringify(body),
  });
}

function run(req: Request, m: ReturnType<typeof mockFetch>, time: ReturnType<typeof clock>) {
  return handleIntake(req, {
    env: TEST_ENV,
    fetch: m.fetch,
    now: time.now,
    sleep: time.sleep,
    owner: OWNER,
  });
}

function rpcCalls(calls: RecordedCall[], name: string): RecordedCall[] {
  return calls.filter((c) => c.url.endsWith(`/rest/v1/rpc/${name}`));
}

function bodyOf(call: RecordedCall): Record<string, unknown> {
  return JSON.parse(call.body ?? "{}") as Record<string, unknown>;
}

function canvaPosts(calls: RecordedCall[]): RecordedCall[] {
  return calls.filter((c) => c.url === CANVA_EXPORTS && c.method === "POST");
}

function storageUploads(calls: RecordedCall[]): RecordedCall[] {
  return calls.filter((c) => c.url.includes("/storage/v1/object/") && c.method === "POST");
}

/** Execução do worker: reel com capa na página 2, sem jobs ainda. */
function claimRow(extra: Record<string, unknown> = {}, jobs: unknown[] = []) {
  return {
    id: 4242,
    metadata: {
      social_scheduler: {
        version: 8,
        status: "exporting",
        intake_run_id: "run-9",
        export_jobs: jobs,
        project_id: 96,
        publication_type: "reel",
        canva_pages: [1],
        canva_design_id: "DAFabc123",
        reel_cover_page: 2,
        scheduled_at: "2026-11-28T14:30:00-03:00",
        ...extra,
      },
    },
  };
}

function resumeRequest(extra: Record<string, unknown> = {}) {
  return request({ action: "resume_exports", ...extra });
}

// ---------------------------------------------------------------------------
// Validação (sem chamadas)
// ---------------------------------------------------------------------------

Deno.test("intake: dry_run valida o post sem reservar nem chamar Canva", async () => {
  const m = world();
  const res = await run(request({ post_id: 4242, dry_run: true }), m, clock(START));
  assertEquals(res.status, 200);
  assertEquals((await res.json()).post.account_key, "marca");
  assertEquals(rpcCalls(m.calls, "lotus_social_reserve_intake").length, 0);
  assertEquals(canvaPosts(m.calls).length, 0);
});

Deno.test("intake: JSON inválido responde 400 sem nenhuma chamada", async () => {
  const m = world();
  const res = await run(request(null, "{ não é json"), m, clock(START));
  assertEquals(res.status, 400);
  assertEquals((await res.json()).error, "Corpo JSON inválido.");
  assertEquals(m.calls.length, 0);
});

Deno.test("intake: corpo JSON que não é objeto responde 400", async () => {
  const m = world();
  const res = await run(request(null, "[1,2,3]"), m, clock(START));
  assertEquals(res.status, 400);
  assertEquals(m.calls.length, 0);
});

Deno.test("intake: sem post_id responde 400", async () => {
  const m = world();
  const res = await run(request({}), m, clock(START));
  assertEquals(res.status, 400);
  assertStringIncludes((await res.json()).error, "post_id");
});

Deno.test("intake: post inexistente ou concluído responde 404", async () => {
  const m = world({ post: null });
  const res = await run(request({ post_id: 4242 }), m, clock(START));
  assertEquals(res.status, 404);
  assertEquals(rpcCalls(m.calls, "lotus_social_reserve_intake").length, 0);
});

Deno.test("intake: conta inexistente é rejeitada antes de reservar", async () => {
  const m = world({ post: postRow({ account_key: "nao_existe" }) });
  const res = await run(request({ post_id: 4242 }), m, clock(START));
  assertEquals(res.status, 400);
  assertStringIncludes((await res.json()).error, "nao_existe");
  assertEquals(rpcCalls(m.calls, "lotus_social_reserve_intake").length, 0);
});

Deno.test("intake: sem Canva e sem mídias é rejeitado", async () => {
  const m = world({ post: postRow({ canva_url: null, canva_pages: null }) });
  const res = await run(request({ post_id: 4242 }), m, clock(START));
  assertEquals(res.status, 400);
  assertStringIncludes((await res.json()).error, "Canva");
});

Deno.test("intake: sem chave interna responde 401 e não toca nada", async () => {
  const m = world();
  const req = new Request("https://supa.test/functions/v1/lotus-social-intake", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ post_id: 4242 }),
  });
  const res = await run(req, m, clock(START));
  assertEquals(res.status, 401);
  assertEquals(m.calls.length, 0);
});

// ---------------------------------------------------------------------------
// Reserva: 202, sem Canva, OAuth ou Storage
// ---------------------------------------------------------------------------

Deno.test("reserva: responde 202 após reservar; sem Canva, Storage, OAuth nem espera", async () => {
  const m = world();
  const time = clock(START);
  const res = await run(request({ post_id: 4242 }), m, time);
  const payload = await res.json();

  assertEquals(res.status, 202);
  assertEquals(payload.status, "exporting");
  assertEquals(payload.intake_run_id, "run-1");
  assertEquals(time.elapsedMs(time.startMs), 0, "não deve esperar");
  assertEquals(m.calls.filter((c) => c.url.includes("api.canva.com")).length, 0);
  assertEquals(storageUploads(m.calls).length, 0);
  assertEquals(rpcCalls(m.calls, "lotus_social_get_credentials").length, 0);
});

Deno.test("reserva: agendamento leva project_id da conta e sem platform_results", async () => {
  const m = world();
  await run(request({ post_id: 4242 }), m, clock(START));
  const reserve = bodyOf(rpcCalls(m.calls, "lotus_social_reserve_intake")[0]);
  const scheduler = reserve.p_scheduler as Record<string, unknown>;
  assertEquals(scheduler.project_id, 96);
  assertEquals(scheduler.account_key, "marca");
  assertEquals("platform_results" in scheduler, false);
  assertEquals(scheduler.canva_design_id, "DAFabc123");
});

Deno.test("reserva: modo sem Canva grava media_urls e design vazio", async () => {
  const m = world({
    post: postRow({ publication_type: "imagem", canva_url: null, canva_pages: null, media_urls: ["https://midia.test/a.jpg"] }),
  });
  const res = await run(request({ post_id: 4242 }), m, clock(START));
  assertEquals(res.status, 202);
  const scheduler = bodyOf(rpcCalls(m.calls, "lotus_social_reserve_intake")[0]).p_scheduler as Record<string, unknown>;
  assertEquals(scheduler.canva_design_id, "");
  assertEquals(scheduler.media_urls, ["https://midia.test/a.jpg"]);
});

Deno.test("reserva: canal 'publishing' responde 409 antes de reservar", async () => {
  const m = world({
    taskMetadata: {
      social_scheduler: { platform_results: { instagram: { status: "publishing" } } },
    },
  });
  const res = await run(request({ post_id: 4242 }), m, clock(START));
  assertEquals(res.status, 409);
  assertEquals(rpcCalls(m.calls, "lotus_social_reserve_intake").length, 0);
});

Deno.test("reserva: execução obsoleta (P0409 do banco) responde 409 e não inicia export", async () => {
  const m = world({ reserveError: { status: 409, code: "P0409" } });
  const res = await run(request({ post_id: 4242 }), m, clock(START));
  assertEquals(res.status, 409);
  assertEquals(canvaPosts(m.calls).length, 0);
});

// ---------------------------------------------------------------------------
// Worker: resume_exports
// ---------------------------------------------------------------------------

Deno.test("worker: claim usa o lease deste worker (owner e 120 s) e reivindica 1 por vez", async () => {
  const m = world({ claimRows: [] });
  const res = await run(resumeRequest({ limit: 3 }), m, clock(START));
  assertEquals(res.status, 200);
  const claim = bodyOf(rpcCalls(m.calls, "lotus_social_claim_exporting_tasks")[0]);
  assertEquals(claim.p_limit, 1, "cada reivindicação pega uma tarefa só");
  assertEquals(claim.p_lease_seconds, 120);
  assertEquals(claim.p_lease_owner, OWNER);
});

Deno.test("worker: cria o job principal, grava antes do poll e finaliza com run e owner", async () => {
  const m = world({ claimRows: [claimRow()] });
  const res = await run(resumeRequest(), m, clock(START));
  const payload = await res.json();

  assertEquals(res.status, 200);
  assertEquals(payload.results, [{ task_id: 4242, outcome: "pending" }]);

  // Ordem: criar job -> gravar job -> consultar (GET) -> upload -> finalize.
  const posts = m.calls.findIndex((c) => c.url === CANVA_EXPORTS && c.method === "POST");
  const save = m.calls.findIndex((c) => c.url.endsWith("/rest/v1/rpc/lotus_social_save_export_job"));
  const poll = m.calls.findIndex((c) => c.url.startsWith(`${CANVA_EXPORTS}/`));
  const finalize = m.calls.findIndex((c) => c.url.endsWith("/rest/v1/rpc/lotus_social_finalize_intake"));
  assert(posts >= 0 && save > posts && poll > save && finalize > poll, "ordem de chamadas errada");

  const saved = bodyOf(rpcCalls(m.calls, "lotus_social_save_export_job")[0]);
  assertEquals(saved.p_task_id, 4242);
  assertEquals(saved.p_intake_run_id, "run-9");
  assertEquals(saved.p_lease_owner, OWNER);
  assertEquals(saved.p_job, { role: "main", id: "job-1" });

  const fin = bodyOf(rpcCalls(m.calls, "lotus_social_finalize_intake")[0]);
  assertEquals(fin.p_intake_run_id, "run-9");
  assertEquals(fin.p_lease_owner, OWNER);
  assertEquals((fin.p_media_snapshot as { assets: unknown[] }).assets.length, 1);
  assertEquals(canvaPosts(m.calls).length, 2, "principal e capa do Reel");
});

Deno.test("worker: upload em streaming, upsert e caminho por run", async () => {
  const m = world({ claimRows: [claimRow({ reel_cover_page: null })] });
  await run(resumeRequest(), m, clock(START));
  const uploads = storageUploads(m.calls);
  assertEquals(uploads.length, 1);
  assert(uploads[0].hasStreamBody, "upload deve ser streaming");
  assertEquals(uploads[0].headers.get("x-upsert"), "true");
  assertStringIncludes(uploads[0].url, "/96/4242/run-9/asset-01");
});

Deno.test("worker: retomada parcial não recria o job principal que já existe", async () => {
  const m = world({ claimRows: [claimRow({}, [{ role: "main", id: "job-old" }])] });
  const res = await run(resumeRequest(), m, clock(START));
  assertEquals((await res.json()).results, [{ task_id: 4242, outcome: "pending" }]);

  const posts = canvaPosts(m.calls);
  assertEquals(posts.length, 1, "só a capa deve ser criada");
  const saved = rpcCalls(m.calls, "lotus_social_save_export_job").map(bodyOf);
  assertEquals(saved.length, 1);
  assertEquals(saved[0].p_job, { role: "cover", id: "job-1" });
  assert(m.calls.some((c) => c.url.endsWith("/exports/job-old")), "deve consultar o job existente");
});

Deno.test("worker: orçamento esgotado após poll solta o lease com defer de 15 s e não finaliza", async () => {
  const m = world({ claimRows: [claimRow({}, [{ role: "main", id: "job-old" }])], exportStatus: "in_progress" });
  const res = await run(resumeRequest(), m, clock(START));
  assertEquals((await res.json()).results, [{ task_id: 4242, outcome: "exporting" }]);

  const released = rpcCalls(m.calls, "lotus_social_release_export_lease").map(bodyOf);
  assertEquals(released.length, 1);
  assertEquals(released[0].p_defer_seconds, 15, "poll em andamento adia 15 s");
  assertEquals(rpcCalls(m.calls, "lotus_social_finalize_intake").length, 0);
  assertEquals(rpcCalls(m.calls, "lotus_social_fail_export").length, 0, "fim de orçamento não conta tentativa");
});

Deno.test("worker: orçamento já vencido antes da reivindicação não reivindica nada nem toca o Canva", async () => {
  const queue = [
    claimRow({}, [{ role: "main", id: "job-a" }]),
    { ...claimRow({}, [{ role: "main", id: "job-b" }]), id: 4343 },
  ];
  const m = world({ claimRows: queue, exportStatus: "in_progress" });
  // A primeira leitura de tempo define o início da execução; depois o orçamento (8 s) já venceu.
  let reads = 0;
  const late = Date.parse(START) + 9_000;
  const time = {
    now: () => new Date(reads++ === 0 ? Date.parse(START) : late),
    sleep: (_ms: number) => Promise.resolve(),
    elapsedMs: (startMs: number) => late - startMs,
    startMs: Date.parse(START),
  };
  const res = await run(resumeRequest({ limit: 2 }), m, time);
  assertEquals((await res.json()).results, []);
  assertEquals(rpcCalls(m.calls, "lotus_social_claim_exporting_tasks").length, 0, "sem orçamento, nem claim");
  assertEquals(queue.length, 2, "nenhuma tarefa foi tirada da fila");
  assertEquals(m.calls.filter((c) => c.url.startsWith(CANVA_EXPORTS)).length, 0);
});

Deno.test("worker: limit 5 com a tarefa 1 esgotando o orçamento para no primeiro claim e não carimba as seguintes", async () => {
  const queue = [
    claimRow({}, [{ role: "main", id: "job-a" }]),
    { ...claimRow({}, [{ role: "main", id: "job-b" }]), id: 4343 },
    { ...claimRow({}, [{ role: "main", id: "job-c" }]), id: 4444 },
  ];
  const m = world({ claimRows: queue, exportStatus: "in_progress" });
  const res = await run(resumeRequest({ limit: 5 }), m, clock(START));
  assertEquals((await res.json()).results, [{ task_id: 4242, outcome: "exporting" }]);

  const claims = rpcCalls(m.calls, "lotus_social_claim_exporting_tasks").map(bodyOf);
  assertEquals(claims.map((c) => c.p_limit), [1], "um único claim, com p_limit 1");
  assertEquals(queue.map((r) => r.id), [4343, 4444], "as seguintes continuam na fila, sem claim nem carimbo");
  const released = rpcCalls(m.calls, "lotus_social_release_export_lease").map(bodyOf);
  assertEquals(released.map((r) => [r.p_task_id, r.p_defer_seconds]), [[4242, 15]]);
  assertEquals(m.calls.filter((c) => c.url.includes("job-b") || c.url.includes("job-c")).length, 0);
});

Deno.test("worker: limit 5 com tarefas rápidas avança dentro do orçamento, uma reivindicação por vez", async () => {
  const queue = [
    claimRow({}, [{ role: "main", id: "job-a" }]),
    { ...claimRow({}, [{ role: "main", id: "job-b" }]), id: 4343 },
  ];
  const m = world({ claimRows: queue, exportStatus: "success" });
  const res = await run(resumeRequest({ limit: 5 }), m, clock(START));
  assertEquals((await res.json()).results, [
    { task_id: 4242, outcome: "pending" },
    { task_id: 4343, outcome: "pending" },
  ]);
  const claims = rpcCalls(m.calls, "lotus_social_claim_exporting_tasks").map(bodyOf);
  assertEquals(claims.map((c) => c.p_limit), [1, 1, 1], "duas reivindicações e uma última que volta vazia");
  assertEquals(queue.length, 0);
});

Deno.test("worker: prazo terminal de 15 min vai para revisão, avisa SOS e não chama o Canva", async () => {
  const started = new Date(Date.parse(START) - 16 * 60 * 1000).toISOString();
  const m = world({
    claimRows: [claimRow({ export_started_at: started }, [{ role: "main", id: "job-old" }])],
    exportStatus: "in_progress",
    failOutcome: "needs_review",
  });
  const res = await run(resumeRequest(), m, clock(START));
  assertEquals((await res.json()).results, [{ task_id: 4242, outcome: "needs_review" }]);

  const canvaCalls = m.calls.filter((c) => c.url.startsWith(CANVA_EXPORTS));
  assertEquals(canvaCalls.length, 0, "prazo vencido não pode consultar o Canva");
  const failed = rpcCalls(m.calls, "lotus_social_fail_export").map(bodyOf);
  assertEquals(failed.length, 1);
  assertEquals(failed[0].p_transient, false, "prazo vencido é falha definitiva");
  assertEquals(m.calls.filter((c) => c.url.includes("/functions/v1/lotus-sos")).length, 1);
});

Deno.test("worker: a tarefa reivindicada que não termina recebe release do próprio lease", async () => {
  const m = world({
    claimRows: [claimRow({}, [{ role: "main", id: "job-a" }])],
    exportStatus: "in_progress",
  });
  const res = await run(resumeRequest({ limit: 2 }), m, clock(START));
  const payload = await res.json();
  assertEquals(payload.results, [{ task_id: 4242, outcome: "exporting" }]);
  const released = rpcCalls(m.calls, "lotus_social_release_export_lease").map(bodyOf);
  assertEquals(released.map((r) => r.p_task_id), [4242]);
  assertEquals(released.every((r) => r.p_lease_owner === OWNER), true);
});

Deno.test("worker: timeout do Canva é transitório: fail_export com owner, retry e sem finalizar", async () => {
  const m = world({ claimRows: [claimRow({}, [])], exportThrows: true, failOutcome: "retry" });
  const res = await run(resumeRequest(), m, clock(START));
  assertEquals((await res.json()).results, [{ task_id: 4242, outcome: "retry" }]);

  const fail = bodyOf(rpcCalls(m.calls, "lotus_social_fail_export")[0]);
  assertEquals(fail.p_transient, true);
  assertEquals(fail.p_intake_run_id, "run-9");
  assertEquals(fail.p_lease_owner, OWNER);
  assertStringIncludes(String(fail.p_reason), "20 s");
  assertEquals(rpcCalls(m.calls, "lotus_social_finalize_intake").length, 0);
});

Deno.test("worker: export com falha definitiva vai para revisão, avisa SOS", async () => {
  const m = world({ claimRows: [claimRow({}, [{ role: "main", id: "job-old" }])], exportStatus: "failed", failOutcome: "needs_review" });
  const res = await run(resumeRequest(), m, clock(START));
  assertEquals((await res.json()).results, [{ task_id: 4242, outcome: "needs_review" }]);

  const fail = bodyOf(rpcCalls(m.calls, "lotus_social_fail_export")[0]);
  assertEquals(fail.p_transient, false);
  assert(m.calls.some((c) => c.url.includes("/functions/v1/lotus-sos")), "deveria avisar o SOS");
});

Deno.test("worker: lease perdido (P0409 ao gravar job) responde stale e não finaliza nem registra falha", async () => {
  const m = world({ claimRows: [claimRow()], saveJobConflict: true });
  const res = await run(resumeRequest(), m, clock(START));
  assertEquals((await res.json()).results, [{ task_id: 4242, outcome: "stale" }]);
  assertEquals(rpcCalls(m.calls, "lotus_social_finalize_intake").length, 0);
  assertEquals(rpcCalls(m.calls, "lotus_social_fail_export").length, 0);
});

Deno.test("worker: execução sem dados de export vai para revisão sem chamar o Canva", async () => {
  const bad = claimRow({ canva_design_id: "" });
  const m = world({ claimRows: [bad], failOutcome: "needs_review" });
  const res = await run(resumeRequest(), m, clock(START));
  assertEquals((await res.json()).results, [{ task_id: 4242, outcome: "needs_review" }]);
  assertEquals(canvaPosts(m.calls).length, 0);
});

Deno.test("worker: dry_run lista pelo mesmo predicado do claim e não reivindica", async () => {
  const m = world({ listIds: [4242, 4343] });
  const res = await run(request({ action: "resume_exports", dry_run: true, limit: 4 }), m, clock(START));
  assertEquals(res.status, 200);
  assertEquals((await res.json()).would_resume, [4242, 4343]);
  assertEquals(rpcCalls(m.calls, "lotus_social_list_exporting_tasks").length, 1);
  assertEquals(rpcCalls(m.calls, "lotus_social_claim_exporting_tasks").length, 0);
  assertEquals(m.calls.filter((c) => c.url.includes("api.canva.com")).length, 0);
});

Deno.test("worker: limit fora de 1..10 responde 400 sem claim", async () => {
  const m = world();
  const res = await run(resumeRequest({ limit: 99 }), m, clock(START));
  assertEquals(res.status, 400);
  assertEquals(rpcCalls(m.calls, "lotus_social_claim_exporting_tasks").length, 0);
});

Deno.test("worker: modo sem Canva copia as URLs para o Storage e finaliza sem chamar o Canva", async () => {
  const row = claimRow({
    publication_type: "carrossel",
    canva_design_id: "",
    canva_pages: [],
    reel_cover_page: null,
    media_urls: ["https://midia.test/a.jpg", "https://midia.test/b.jpg"],
  });
  const m = world({ claimRows: [row] });
  const res = await run(resumeRequest(), m, clock(START));
  assertEquals((await res.json()).results, [{ task_id: 4242, outcome: "pending" }]);
  assertEquals(canvaPosts(m.calls).length, 0);
  assertEquals(storageUploads(m.calls).length, 2);
  const fin = bodyOf(rpcCalls(m.calls, "lotus_social_finalize_intake")[0]);
  const snap = fin.p_media_snapshot as { source: string; assets: unknown[] };
  assertEquals(snap.source, "media_urls");
  assertEquals(snap.assets.length, 2);
});
