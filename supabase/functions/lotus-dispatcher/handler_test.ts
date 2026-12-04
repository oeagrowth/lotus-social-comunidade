import { DispatchInputError, handleDispatch, parseDispatchBody } from "./handler.ts";
import { notifyLotusSos } from "../_shared/lotus-social/sos.ts";
import { SUPABASE_URL, INTERNAL_KEY, TEST_ENV, assert, assertEquals, assertStringIncludes, jsonResponse, mockFetch, type RecordedCall } from "../_shared/lotus-social/testing.ts";

const RUN = "11111111-1111-4111-8111-111111111111";
const LOCKED = (message = "Tarefa em execução por outra rodada.") => jsonResponse({ code: "P0409", message }, 409);
const PUBLISH_META = `${SUPABASE_URL}/functions/v1/lotus-publish-meta`;
const SOS = `${SUPABASE_URL}/functions/v1/lotus-sos`;

interface Pending {
  task_id: number;
  project_id: number | null;
  review_reason: string;
  review_channels: string[];
}

interface Opts {
  projectId?: number;
  accountKey?: string;
  required?: string[];
  /** Tipo da publicação no agendamento (padrão: imagem). 'reel' liga a janela mínima de vídeo. */
  publicationType?: string;
  platformResults?: Record<string, { status: string }>;
  startLocked?: boolean;
  beginLocked?: boolean;
  begin?: Record<string, string>;
  finishLocked?: boolean;
  taskStatus?: string;
  publisherFails?: "network" | "http" | null;
  /** O publicador para antes de marcar 'publishing' porque o prazo acabou (code deadline). */
  publisherDeadline?: boolean;
  /** deferred_state devolvido junto com code deadline (container de vídeo a retomar). */
  publisherDeferredState?: Record<string, unknown>;
  claimStatus?: number;
  /** Quantas tarefas o claim entrega, uma por chamada (depois, vazio). */
  tasks?: number;
  /** Tarefas em revisão com SOS pendente no banco. Marcar como enviada remove da lista. */
  reviewPending?: Pending[];
  sosFails?: boolean;
  /** Milissegundos que cada claim consome do relógio da rodada. */
  clockStep?: number;
  /** Milissegundos que cada chamada ao publicador consome do relógio da rodada. */
  publisherCostMs?: number;
  /** Milissegundos que channel_begin consome do relógio (o prazo é recalculado depois dele). */
  beginCostMs?: number;
  /** Envio de SOS injetado (registra o prazo recebido). Padrão: o envio real pelo fetch mockado. */
  sosNotify?: typeof notifyLotusSos;
}

/** Prazo pedido para cada sinal criado pelo dispatcher, para provar o teto de cada chamada. */
function recordingSignal(map: Map<AbortSignal, number>) {
  return (ms: number) => {
    const s = AbortSignal.timeout(ms);
    map.set(s, ms);
    return s;
  };
}

function scenario(o: Opts = {}) {
  const sched = {
    version: 8,
    project_id: o.projectId ?? 96,
    account_key: o.accountKey ?? "marca",
    publication_type: o.publicationType ?? "imagem",
    required_channels: o.required ?? ["instagram", "facebook"],
    platform_results: o.platformResults ?? {},
    caption: "x",
    media_snapshot: { bucket: "b", assets: [], reel_cover_url: null, reel_cover_storage_path: null },
  };
  const queue = Array.from({ length: o.tasks ?? 1 }, (_, i) => ({ id: i + 1, metadata: { social_scheduler: sched } }));
  const pending: Pending[] = [...(o.reviewPending ?? [])];
  let clock = 0;
  const publisherMs: number[] = [];
  const publisherBodies: Record<string, unknown>[] = [];
  const signalMs = new Map<AbortSignal, number>();
  const { fetch, calls } = mockFetch((call: RecordedCall, init?: RequestInit) => {
    const u = call.url;
    const body = call.body ? (JSON.parse(call.body) as Record<string, unknown>) : {};
    if (u === SOS) return o.sosFails ? jsonResponse({ ok: false }, 500) : jsonResponse({ ok: true });
    if (u === PUBLISH_META) {
      publisherMs.push(signalMs.get(init?.signal as AbortSignal) ?? -1);
      publisherBodies.push(body);
      clock += o.publisherCostMs ?? 0;
      if (o.publisherFails === "network") throw new Error("conexão caiu");
      if (o.publisherDeadline) {
        return jsonResponse({
          ok: false,
          stage: "before",
          code: "deadline",
          marked_publishing: false,
          error: "Prazo do publicador esgotado antes do passo irreversível; nada publicado.",
          ...(o.publisherDeferredState ? { deferred_state: o.publisherDeferredState } : {}),
        }, 200);
      }
      if (o.publisherFails === "http") return jsonResponse({ ok: false, stage: "before", error: "Meta recusou" }, 200);
      return jsonResponse({ ok: true, marked_publishing: true, result: { platform: body.channel, platform_id: "m1" } });
    }
    if (u.endsWith("/rpc/lotus_social_list_review_sos_pending")) return jsonResponse([...pending]);
    if (u.endsWith("/rpc/lotus_social_mark_review_sos_sent")) {
      const i = pending.findIndex((p) => p.task_id === body.p_task_id);
      if (i >= 0) pending.splice(i, 1);
      return jsonResponse(i >= 0);
    }
    if (u.endsWith("/rpc/lotus_social_claim_due_tasks")) {
      if (o.claimStatus) return jsonResponse({ code: "XX000", message: "falha" }, o.claimStatus);
      clock += o.clockStep ?? 0;
      const next = queue.shift();
      return jsonResponse(next ? [next] : []);
    }
    if (u.endsWith("/rpc/lotus_social_dispatch_start_run")) return o.startLocked ? LOCKED() : jsonResponse({});
    if (u.endsWith("/rpc/lotus_social_dispatch_channel_begin")) {
      clock += o.beginCostMs ?? 0;
      if (o.beginLocked) return LOCKED();
      return jsonResponse(o.begin?.[String(body.p_channel)] ?? "processing");
    }
    if (u.endsWith("/rpc/lotus_social_dispatch_channel_finish")) {
      if (o.finishLocked) return LOCKED("Canal fora de processamento.");
      // O banco grava review_sos_pending quando a tarefa vai para revisão.
      if (o.taskStatus === "needs_review") {
        pending.push({ task_id: Number(body.p_task_id), project_id: sched.project_id, review_reason: "publish_uncertain", review_channels: [String(body.p_channel)] });
      }
      return jsonResponse({ outcome: body.p_outcome, channel: body.p_channel, task_status: o.taskStatus ?? "processing" });
    }
    if (u.endsWith("/rpc/lotus_social_dispatch_release_run")) return jsonResponse(true);
    if (u.endsWith("/rpc/lotus_social_list_due_tasks")) return jsonResponse([{ task_id: 1, project_id: 96 }]);
    return jsonResponse({ error: { message: `rota não mockada: ${call.method} ${u}` } }, 500);
  });
  let seq = 0;
  const handle = (body: unknown, key = INTERNAL_KEY) =>
    handleDispatch(
      new Request("https://fn.test/lotus-dispatcher", {
        method: "POST",
        headers: { "content-type": "application/json", "x-lotus-social-key": key },
        body: body === undefined ? "" : JSON.stringify(body),
      }),
      {
        env: TEST_ENV,
        fetch,
        randomUUID: () => `aaaaaaaa-aaaa-4aaa-8aaa-${String(++seq).padStart(12, "0")}`,
        now: () => clock,
        timeoutSignal: recordingSignal(signalMs),
        sosNotify: o.sosNotify,
      },
    );
  return { handle, calls, pending, publisherMs, publisherBodies };
}

const rpcCalls = (calls: RecordedCall[], name: string) => calls.filter((c) => c.url.endsWith(`/rpc/${name}`));
const bodyOf = (c: RecordedCall) => JSON.parse(c.body ?? "{}") as Record<string, unknown>;

Deno.test("parseDispatchBody: padrões, limites, orçamento e projetos com rota", () => {
  assertEquals(parseDispatchBody(undefined), { dryRun: false, projectIds: null, limit: 5, budgetMs: 110_000 });
  assertEquals(parseDispatchBody({ dry_run: true, limit: 10, project_ids: [96], budget_ms: 30_000 }), {
    dryRun: true,
    projectIds: [96],
    limit: 10,
    budgetMs: 30_000,
  });
  for (const bad of [
    { limit: 0 },
    { limit: 11 },
    { limit: 1.5 },
    { budget_ms: 4_999 },
    { budget_ms: 120_001 },
    { project_ids: [0] },
    { project_ids: [] },
    { dry_run: "sim" },
    [] as unknown,
  ]) {
    let threw = false;
    try {
      parseDispatchBody(bad);
    } catch (err) {
      threw = err instanceof DispatchInputError;
    }
    assert(threw, `deveria recusar ${JSON.stringify(bad)}`);
  }
});

Deno.test("rejeita chave interna errada sem chamadas", async () => {
  const s = scenario();
  const res = await s.handle({}, "errada");
  assertEquals(res.status, 401);
  assertEquals(s.calls.length, 0);
});

Deno.test("corpo inválido vira 400 sem tocar no banco", async () => {
  const s = scenario();
  const res = await s.handle({ limit: 99 });
  assertEquals(res.status, 400);
  assertEquals(s.calls.length, 0);
});

Deno.test("dry_run só lista as vencidas: sem reclamar, sem canal, sem publicador", async () => {
  const s = scenario();
  const res = await s.handle({ dry_run: true, limit: 3 });
  const data = (await res.json()) as { ok: boolean; dry_run: boolean; due: unknown[] };
  assertEquals(data.ok, true);
  assertEquals(data.dry_run, true);
  assertEquals(data.due.length, 1);
  assertEquals(rpcCalls(s.calls, "lotus_social_list_due_tasks").length, 1);
  assertEquals(rpcCalls(s.calls, "lotus_social_claim_due_tasks").length, 0);
  assertEquals(rpcCalls(s.calls, "lotus_social_dispatch_channel_begin").length, 0);
  assertEquals(s.calls.filter((c) => c.url.startsWith(PUBLISH_META)).length, 0);
});

Deno.test("fluxo feliz: lease, begin → publicador → finish por canal, e release ao fim", async () => {
  const s = scenario();
  const res = await s.handle({});
  const data = (await res.json()) as { ok: boolean; claimed: number; tasks: Array<{ channels: Array<{ outcome: string }> }> };
  assertEquals(data.ok, true);
  assertEquals(data.claimed, 1);
  assertEquals(data.tasks[0].channels.map((c) => c.outcome), ["published", "published"]);
  const finishes = rpcCalls(s.calls, "lotus_social_dispatch_channel_finish").map(bodyOf);
  assertEquals(finishes.map((f) => [f.p_channel, f.p_outcome]), [
    ["instagram", "published"],
    ["facebook", "published"],
  ]);
  assertEquals(rpcCalls(s.calls, "lotus_social_dispatch_release_run").length, 1);
  assertEquals(s.calls.filter((c) => c.url === SOS).length, 0);
});

Deno.test("o publicador recebe só ids e a chave interna no cabeçalho", async () => {
  const s = scenario({ required: ["instagram"] });
  await s.handle({});
  const call = s.calls.find((c) => c.url === PUBLISH_META);
  assertEquals(call?.headers.get("x-lotus-social-key"), INTERNAL_KEY);
  const sent = bodyOf(call!);
  assertEquals(Object.keys(sent).sort(), ["channel", "deadline_at", "dry_run", "owner", "run_id", "task_id", "timeout_ms"]);
  assertEquals(sent.dry_run, false);
});

Deno.test("canal já publicado em platform_results não é reenviado", async () => {
  const s = scenario({ required: ["instagram"], platformResults: { instagram: { status: "published" } } });
  await s.handle({});
  assertEquals(rpcCalls(s.calls, "lotus_social_dispatch_channel_begin").length, 0);
  assertEquals(s.calls.filter((c) => c.url === PUBLISH_META).length, 0);
});

Deno.test("begin devolve 'published': não chama o publicador", async () => {
  const s = scenario({ required: ["instagram"], begin: { instagram: "published" } });
  const res = await s.handle({});
  const data = (await res.json()) as { tasks: Array<{ channels: Array<{ outcome: string }> }> };
  assertEquals(data.tasks[0].channels[0].outcome, "already_published");
  assertEquals(s.calls.filter((c) => c.url === PUBLISH_META).length, 0);
});

Deno.test("tarefa já em execução (P0409 no start_run) é pulada sem lease", async () => {
  const s = scenario({ startLocked: true });
  const res = await s.handle({});
  const data = (await res.json()) as { tasks: Array<{ status: string }> };
  assertEquals(data.tasks[0].status, "locked");
  assertEquals(rpcCalls(s.calls, "lotus_social_dispatch_channel_begin").length, 0);
  assertEquals(rpcCalls(s.calls, "lotus_social_dispatch_release_run").length, 0);
});

Deno.test("P0409 no channel_begin pula o canal sem publicar", async () => {
  const s = scenario({ required: ["instagram"], beginLocked: true });
  const res = await s.handle({});
  const data = (await res.json()) as { tasks: Array<{ channels: Array<{ outcome: string }> }> };
  assertEquals(data.tasks[0].channels[0].outcome, "skipped_locked");
  assertEquals(s.calls.filter((c) => c.url === PUBLISH_META).length, 0);
});

Deno.test("publicador sem resposta vira finish 'error' e o banco decide o estado", async () => {
  const s = scenario({ required: ["instagram"], publisherFails: "network" });
  await s.handle({});
  const finish = bodyOf(rpcCalls(s.calls, "lotus_social_dispatch_channel_finish")[0]);
  assertEquals(finish.p_outcome, "error");
  assertStringIncludes(String(finish.p_error), "estado decidido pelo banco");
  assertEquals(finish.p_result, null);
});

Deno.test("publicador que recusa grava o erro sanitizado no finish", async () => {
  const s = scenario({ required: ["instagram"], publisherFails: "http" });
  await s.handle({});
  const finish = bodyOf(rpcCalls(s.calls, "lotus_social_dispatch_channel_finish")[0]);
  assertEquals(finish.p_outcome, "error");
  assertEquals(finish.p_error, "Meta recusou");
});

Deno.test("outra conta (252): aceita project_ids 252 e publica só no Instagram", async () => {
  assertEquals(parseDispatchBody({ project_ids: [252] }).projectIds, [252]);
  const s = scenario({ projectId: 252, accountKey: "outra", required: ["instagram"] });
  await s.handle({});
  assertEquals(s.calls.filter((c) => c.url === PUBLISH_META).length, 1);
  const finish = bodyOf(rpcCalls(s.calls, "lotus_social_dispatch_channel_finish")[0]);
  assertEquals(finish.p_outcome, "published");
});

Deno.test("finish P0409 não derruba a rodada: canal vira skipped_locked", async () => {
  const s = scenario({ required: ["instagram"], finishLocked: true });
  const res = await s.handle({});
  const data = (await res.json()) as { ok: boolean; tasks: Array<{ channels: Array<{ outcome: string }> }> };
  assertEquals(data.ok, true);
  assertEquals(data.tasks[0].channels[0].outcome, "skipped_locked");
});

Deno.test("falha no banco ao reclamar vira 500 genérico, sem vazar a chave", async () => {
  const s = scenario({ claimStatus: 503 });
  const res = await s.handle({});
  const text = await res.text();
  assertEquals(res.status, 500);
  assertEquals(text.includes(INTERNAL_KEY), false);
});
Deno.test("tarefa que vai para revisão: SOS sai uma vez, pela flag gravada no banco", async () => {
  const s = scenario({ required: ["instagram"], publisherFails: "network", taskStatus: "needs_review" });
  const res = await s.handle({});
  const data = (await res.json()) as { review_sos: { sent: number; failed: number; deferred: number } };
  assertEquals(data.review_sos, { sent: 1, failed: 0, deferred: 0 });
  const sosCalls = s.calls.filter((c) => c.url === SOS);
  assertEquals(sosCalls.length, 1);
  const sent = bodyOf(sosCalls[0]);
  assertStringIncludes(String(sent.title), "revisão");
  assertEquals(sent.source, "lotus-dispatcher");
  assertEquals(sent.task_id, 1);
  assertEquals(sent.project_id, 96);
  assertEquals(String(sent.message).includes("n8n"), false);
  assertEquals(rpcCalls(s.calls, "lotus_social_mark_review_sos_sent").map(bodyOf).map((b) => b.p_task_id), [1]);
});

Deno.test("SOS pendente de rodada anterior é enviada e marcada, sem reenvio de publicação", async () => {
  const s = scenario({
    tasks: 0,
    reviewPending: [{ task_id: 5, project_id: 96, review_reason: "publish_uncertain", review_channels: ["instagram"] }],
  });
  const res = await s.handle({});
  const data = (await res.json()) as { claimed: number; review_sos: { sent: number; failed: number; deferred: number } };
  assertEquals(data.claimed, 0);
  assertEquals(data.review_sos, { sent: 1, failed: 0, deferred: 0 });
  assertEquals(bodyOf(rpcCalls(s.calls, "lotus_social_mark_review_sos_sent")[0]).p_task_id, 5);
  assertEquals(s.calls.filter((c) => c.url === PUBLISH_META).length, 0);
  assertEquals(s.pending.length, 0);
});

Deno.test("SOS que falha fica pendente: não marca como enviada", async () => {
  const s = scenario({
    tasks: 0,
    sosFails: true,
    reviewPending: [{ task_id: 5, project_id: 96, review_reason: "publish_uncertain", review_channels: ["instagram"] }],
  });
  const res = await s.handle({});
  const data = (await res.json()) as { review_sos: { sent: number; failed: number; deferred: number } };
  assertEquals(data.review_sos, { sent: 0, failed: 2, deferred: 0 });
  assertEquals(rpcCalls(s.calls, "lotus_social_mark_review_sos_sent").length, 0);
  assertEquals(s.pending.length, 1);
});

Deno.test("um claim por tarefa, até o limite", async () => {
  const s = scenario({ tasks: 3 });
  const res = await s.handle({ limit: 3 });
  const data = (await res.json()) as { claimed: number; budget_stopped: boolean };
  assertEquals(data.claimed, 3);
  assertEquals(data.budget_stopped, false);
  const claims = rpcCalls(s.calls, "lotus_social_claim_due_tasks").map(bodyOf);
  assertEquals(claims.map((c) => c.p_limit), [1, 1, 1]);
});

Deno.test("orçamento de tempo esgotado para antes do próximo claim", async () => {
  // Após o 1º claim sobram 9 s do prazo de 15 s: abaixo do mínimo por tarefa (10 s), então não reclama a 2ª.
  const s = scenario({ tasks: 3, clockStep: 6_000 });
  const res = await s.handle({ limit: 3, budget_ms: 15_000 });
  const data = (await res.json()) as { claimed: number; budget_stopped: boolean };
  assertEquals(data.claimed, 1);
  assertEquals(data.budget_stopped, true);
  assertEquals(rpcCalls(s.calls, "lotus_social_claim_due_tasks").length, 1);
});

Deno.test("prazo absoluto: o publicador recebe o restante menos a margem; canal sem tempo fica pendente", async () => {
  // Prazo 45 s, margem 5 s. Instagram: 40 s (teto = 45 - 0 - 5). Ao fim dele sobram 5 s: Facebook não cabe
  // (restante - margem = 0 < 2 s mínimo), então não há begin nem publicador para ele.
  const s = scenario({ required: ["instagram", "facebook"], publisherCostMs: 40_000 });
  const res = await s.handle({ budget_ms: 45_000 });
  const data = (await res.json()) as {
    budget_stopped: boolean;
    tasks: Array<{ channels: Array<{ channel: string }>; deferred_channels: number }>;
  };
  assertEquals(s.publisherMs, [40_000]);
  assertEquals(data.tasks[0].channels.map((c) => c.channel), ["instagram"]);
  assertEquals(data.tasks[0].deferred_channels, 1);
  assertEquals(data.budget_stopped, true);
  assertEquals(rpcCalls(s.calls, "lotus_social_dispatch_channel_begin").length, 1);
  assertEquals(rpcCalls(s.calls, "lotus_social_dispatch_channel_finish").length, 1);
  assertEquals(rpcCalls(s.calls, "lotus_social_dispatch_release_run").length, 1);
});

Deno.test("prazo absoluto: nenhum publicador recebe mais que o teto de 150 s", async () => {
  const s = scenario({ required: ["instagram"] });
  await s.handle({ budget_ms: 120_000 });
  assertEquals(s.publisherMs, [115_000]);
});

Deno.test("prazo absoluto: drenagem SOS do fim com 12 s restantes chama o aviso com 10 s integrais", async () => {
  const timeouts: number[] = [];
  const spy: typeof notifyLotusSos = async (_env, _input, _fetch, timeoutMs) => {
    timeouts.push(timeoutMs ?? -1);
    return true;
  };
  // Publicador consome 33 s: sobram 12 s (janela mínima: 10 s do chamador + 2 s de confirmação no banco).
  const s = scenario({ required: ["instagram"], publisherCostMs: 33_000, taskStatus: "needs_review", sosNotify: spy });
  const res = await s.handle({ budget_ms: 45_000 });
  const data = (await res.json()) as { review_sos: { sent: number } };
  assertEquals(timeouts, [10_000]);
  assertEquals(data.review_sos.sent, 1);
});

Deno.test("prazo absoluto: drenagem SOS com 11 s restantes é adiada, sem chamada com timeout reduzido", async () => {
  let sosCalls = 0;
  const spy: typeof notifyLotusSos = async () => {
    sosCalls += 1;
    return true;
  };
  // Publicador consome 34 s: sobram 11 s, abaixo da janela de 12 s. O aviso fica pendente.
  const s = scenario({ required: ["instagram"], publisherCostMs: 34_000, taskStatus: "needs_review", sosNotify: spy });
  const res = await s.handle({ budget_ms: 45_000 });
  const data = (await res.json()) as { review_sos: { sent: number; deferred: number } };
  assertEquals(sosCalls, 0);
  assertEquals(data.review_sos, { sent: 0, failed: 0, deferred: 0 });
  assertEquals(s.pending.length, 1);
});

Deno.test("prazo absoluto: drenagem SOS no início com menos de 12 s é adiada e nenhum claim roda", async () => {
  const timeouts: number[] = [];
  const spy: typeof notifyLotusSos = async (_env, _input, _fetch, timeoutMs) => {
    timeouts.push(timeoutMs ?? -1);
    return true;
  };
  const s = scenario({
    tasks: 1,
    sosNotify: spy,
    reviewPending: [{ task_id: 5, project_id: 96, review_reason: "publish_uncertain", review_channels: ["instagram"] }],
  });
  const res = await s.handle({ budget_ms: 5_000 });
  const data = (await res.json()) as { claimed: number; budget_stopped: boolean };
  assertEquals(timeouts, []);
  assertEquals(data.claimed, 0);
  assertEquals(data.budget_stopped, true);
  assertEquals(s.calls.filter((c) => c.url.endsWith("/rpc/lotus_social_claim_due_tasks")).length, 0);
  assertEquals(s.pending.length, 1);
});

Deno.test("prazo absoluto: drenagem SOS do início com 12 s integrais usa 10 s e segue para o claim", async () => {
  const timeouts: number[] = [];
  const spy: typeof notifyLotusSos = async (_env, _input, _fetch, timeoutMs) => {
    timeouts.push(timeoutMs ?? -1);
    return true;
  };
  const s = scenario({
    tasks: 1,
    required: ["instagram"],
    sosNotify: spy,
    reviewPending: [{ task_id: 5, project_id: 96, review_reason: "publish_uncertain", review_channels: ["instagram"] }],
  });
  const res = await s.handle({ budget_ms: 12_000 });
  const data = (await res.json()) as { claimed: number; review_sos: { sent: number } };
  assertEquals(timeouts, [10_000]);
  assertEquals(data.review_sos.sent, 1);
  assertEquals(data.claimed, 1);
});

Deno.test("prazo recalculado após channel_begin: prazo perdido na RPC adia o canal sem chamar o publicador", async () => {
  // Prazo 20 s. Antes do begin a janela existe (13 s de HTTP). O begin consome 12 s: sobram 8 s,
  // e a janela some (8 - 5 = 3 s, abaixo do mínimo). O canal volta a pending ('deferred'), sem falha.
  const s = scenario({ required: ["instagram"], beginCostMs: 12_000 });
  const res = await s.handle({ budget_ms: 20_000 });
  const data = (await res.json()) as { budget_stopped: boolean; tasks: Array<{ deferred_channels: number }> };
  assertEquals(s.publisherMs, []);
  const finish = rpcCalls(s.calls, "lotus_social_dispatch_channel_finish").map(bodyOf);
  assertEquals(finish.length, 1);
  assertEquals(finish[0].p_outcome, "deferred");
  assertEquals(finish[0].p_error, null);
  assertEquals(data.tasks[0].deferred_channels, 1);
  assertEquals(data.budget_stopped, true);
  assertEquals(rpcCalls(s.calls, "lotus_social_dispatch_release_run").length, 1);
});

Deno.test("publicador com code deadline antes de marcar publishing: canal adiado, demais não começam", async () => {
  const s = scenario({ required: ["instagram", "facebook"], publisherDeadline: true });
  const res = await s.handle({ budget_ms: 60_000 });
  const data = (await res.json()) as { budget_stopped: boolean; tasks: Array<{ channels: Array<{ channel: string; outcome: string }>; deferred_channels: number }> };
  assertEquals(data.tasks[0].channels.map((c) => [c.channel, c.outcome]), [["instagram", "deferred"]]);
  // deferred_channels conta os canais que ficaram pendentes: instagram (adiado) + facebook (não iniciado).
  assertEquals(data.tasks[0].deferred_channels, 2);
  assertEquals(data.budget_stopped, true);
  assertEquals(rpcCalls(s.calls, "lotus_social_dispatch_channel_begin").length, 1, "facebook não recebe begin");
  const finish = rpcCalls(s.calls, "lotus_social_dispatch_channel_finish").map(bodyOf);
  assertEquals(finish.map((f) => f.p_outcome), ["deferred"]);
  assertEquals(rpcCalls(s.calls, "lotus_social_dispatch_release_run").length, 1);
});

Deno.test("timeout_ms enviado ao publicador é menor que o abort HTTP do dispatcher (margem de 3 s)", async () => {
  // Prazo 20 s, begin consome 2 s: restam 18 s. Abort HTTP = 18 - 5 = 13 s; timeout_ms = 13 - 3 = 10 s.
  const s = scenario({ required: ["instagram"], beginCostMs: 2_000 });
  await s.handle({ budget_ms: 20_000 });
  assertEquals(s.publisherMs, [13_000]);
  assertEquals(s.publisherBodies[0].timeout_ms, 10_000);
  // deadline_at = agora (2 s, depois do begin) + timeout_ms: o publicador fecha no mesmo instante.
  assertEquals(s.publisherBodies[0].deadline_at, 12_000);
});

Deno.test("prazo absoluto: drenagem SOS pulada quando não sobra o mínimo; avisos seguem pendentes", async () => {
  let sosCalls = 0;
  const spy: typeof notifyLotusSos = async () => {
    sosCalls += 1;
    return true;
  };
  // Publicador consome 44 s: sobra 1 s, abaixo do mínimo de 2 s; a SOS do fim não é tentada.
  const s = scenario({ required: ["instagram"], publisherCostMs: 44_000, taskStatus: "needs_review", sosNotify: spy });
  const res = await s.handle({ budget_ms: 45_000 });
  const data = (await res.json()) as { budget_stopped: boolean; review_sos: { sent: number; deferred: number } };
  assertEquals(sosCalls, 0);
  assertEquals(data.budget_stopped, true);
  assertEquals(data.review_sos, { sent: 0, failed: 0, deferred: 0 });
  assertEquals(s.pending.length, 1);
});


Deno.test("deferred_state do publicador vai como p_result do channel_finish, com outcome deferred", async () => {
  const state = { pending_container_id: "5001", pending_container_created_at: "2026-11-27T12:00:00.000Z" };
  const s = scenario({ required: ["instagram"], publisherDeadline: true, publisherDeferredState: state });
  await s.handle({ budget_ms: 60_000 });
  const finish = rpcCalls(s.calls, "lotus_social_dispatch_channel_finish").map(bodyOf);
  assertEquals(finish.map((f) => f.p_outcome), ["deferred"]);
  assertEquals(finish[0].p_result, state);
  assertEquals(finish[0].p_error, null);
});

Deno.test("adiamento sem deferred_state (ex.: prazo antes de criar o container) passa p_result nulo", async () => {
  const s = scenario({ required: ["instagram"], publisherDeadline: true });
  await s.handle({ budget_ms: 60_000 });
  const finish = rpcCalls(s.calls, "lotus_social_dispatch_channel_finish").map(bodyOf);
  assertEquals(finish.map((f) => f.p_outcome), ["deferred"]);
  assertEquals(finish[0].p_result, null);
});

Deno.test("Reel IG com orçamento baixo (janela de 12 s, abaixo dos 18 s de vídeo): adia sem chamar o publicador", async () => {
  // Orçamento 20 s: janela do publicador = 20 - 5 (reserva) - 3 (margem) = 12 s < 18 s. Nenhum POST /media.
  const s = scenario({ required: ["instagram"], publicationType: "reel" });
  const res = await s.handle({ budget_ms: 20_000 });
  const data = (await res.json()) as { budget_stopped: boolean; tasks: Array<{ deferred_channels: number }> };
  assertEquals(s.publisherMs, []);
  assertEquals(data.tasks[0].deferred_channels, 1);
  assertEquals(rpcCalls(s.calls, "lotus_social_dispatch_channel_begin").length, 0, "o canal nem começa");
  assertEquals(rpcCalls(s.calls, "lotus_social_dispatch_channel_finish").length, 0);
});

Deno.test("Reel IG logo abaixo da janela mínima (25 s = 17 s de janela): adia sem chamar o publicador", async () => {
  const s = scenario({ required: ["instagram"], publicationType: "reel" });
  await s.handle({ budget_ms: 25_000 });
  assertEquals(s.publisherMs, []);
});

Deno.test("Reel IG com janela de exatamente 18 s (26 s de orçamento): entra no publicador", async () => {
  // Janela = 26 - 5 - 3 = 18 s = META_VIDEO_DISPATCH_MIN_MS. Chamada com o teto HTTP de 21 s.
  const s = scenario({ required: ["instagram"], publicationType: "reel" });
  await s.handle({ budget_ms: 26_000 });
  assertEquals(s.publisherMs, [21_000]);
});

Deno.test("imagem com o mesmo orçamento de 20 s: não usa a mínima de vídeo e chama o publicador", async () => {
  const s = scenario({ required: ["instagram"], publicationType: "imagem" });
  await s.handle({ budget_ms: 20_000 });
  assertEquals(s.publisherMs, [15_000]);
});
