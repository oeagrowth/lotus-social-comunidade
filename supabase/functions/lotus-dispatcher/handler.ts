// lotus-dispatcher: orquestra a publicação das tarefas V8 (Lotus Social V8, Onda 4).
// Chamado por pg_cron (ver drafts/pg-cron-dispatcher.draft.sql, NÃO executado) ou manualmente.
//
// Corpo (opcional): { dry_run?, project_ids?: number[] (rotas válidas), limit?: 1..10 (padrão 5),
//                     budget_ms?: 5000..120000 (padrão 110000) }
// dry_run: só lista as tarefas vencidas (list_due_tasks), sem reclamar nem mudar nada.
// Real:
//   0. calcula um prazo ABSOLUTO (início + budget_ms). Todo passo recebe o tempo restante; nenhum
//      publicador começa sem margem para o desfecho (DISPATCH_RESERVE_MS) e nenhum sinal de timeout
//      passa do fim do prazo. A margem final faz o desfecho ser gravado mesmo depois do prazo.
//   1. envia SOS pendentes de execuções anteriores (list_review_sos_pending -> mark_review_sos_sent);
//   2. repete até `limit` vezes, enquanto há tempo: reclama UMA tarefa (claim_due_tasks com p_limit 1;
//      o claim também recupera canais parados em 'publishing' como publish_uncertain, sem reenvio);
//      por tarefa: start_run (lease), e por canal: channel_begin -> publicador (HTTP, chave interna) ->
//      channel_finish com o desfecho. Canal sem tempo para o publicador fica pendente para a próxima
//      rodada (não é iniciado). O banco decide failed_before_publish x publish_uncertain pelo estado real
//      do canal; este código não decide isso. release_run ao fim de cada tarefa;
//   3. envia de novo as SOS pendentes, se ainda houver tempo.
// Canal bloqueado pelo cadastro (ex.: LinkedIn, ainda sem publicador) é registrado como erro, sem chamar publicador.

import { isAuthorized, readEnv, type LotusEnv, unauthorizedResponse } from "../_shared/lotus-social/auth.ts";
import { DbError, createDb, type Db } from "../_shared/lotus-social/db.ts";
import { notifyLotusSos, SOS_CALLER_TIMEOUT_MS } from "../_shared/lotus-social/sos.ts";
import { planTask, type ChannelPlan, type DispatchChannel } from "../_shared/lotus-social/dispatch.ts";
import { META_VIDEO_DISPATCH_MIN_MS } from "../_shared/lotus-social/meta.ts";
import { jsonResponse } from "../_shared/lotus-social/publish.ts";

export interface DispatcherDeps {
  env: LotusEnv;
  fetch: typeof fetch;
  randomUUID: () => string;
  now: () => number;
  /** Cria o sinal de timeout de uma chamada (padrão AbortSignal.timeout). Injetável para teste. */
  timeoutSignal: (ms: number) => AbortSignal;
  /** Envio de SOS (padrão notifyLotusSos). Injetável para teste. */
  sosNotify: typeof notifyLotusSos;
}

export const DISPATCH_DEFAULT_LIMIT = 5;
export const DISPATCH_MAX_LIMIT = 10;
/** Orçamento padrão da rodada: abaixo do limite de 150 s da Edge Function (upload YouTube e polling Reel). */
export const DISPATCH_DEFAULT_BUDGET_MS = 110_000;
export const DISPATCH_MIN_BUDGET_MS = 5_000;
export const DISPATCH_MAX_BUDGET_MS = 120_000;
export const REVIEW_SOS_BATCH = 20;
/** Teto do abort HTTP de um publicador (limite de 150 s da Edge Function). */
export const PUBLISHER_CEILING_MS = 150_000;
/**
 * Margem entre o timeout_ms enviado ao publicador e o abort HTTP do dispatcher: o publicador encerra e
 * devolve JSON estruturado antes de a conexão ser abortada (sem publish_uncertain com publicador vivo).
 */
export const PUBLISHER_RESPONSE_MARGIN_MS = 3_000;
/** Margem reservada no fim do prazo para gravar o desfecho de um canal (channel_finish e release_run). */
export const DISPATCH_RESERVE_MS = 5_000;
/** Chamador SOS: Slack e webhook somam até 8 s; o chamador espera 10 s (ver sos.ts). */
const SOS_CALLER_WINDOW_MS = SOS_CALLER_TIMEOUT_MS;
/** Folga para confirmar no banco que o aviso foi enviado (mark_review_sos_sent). */
export const SOS_DB_CONFIRM_MS = 2_000;
/** Janela mínima para enviar um SOS: 10 s do chamador integrais + confirmação no banco. */
export const SOS_MIN_WINDOW_MS = SOS_CALLER_WINDOW_MS + SOS_DB_CONFIRM_MS;
/** Menor prazo útil para iniciar uma chamada externa; abaixo disso a chamada não começa. */
export const DISPATCH_MIN_STEP_MS = 2_000;
/**
 * Menor janela do publicador para Instagram de vídeo (Reel / story de vídeo): preparo, uma consulta do
 * container e a reserva de publicação, além da margem de preparo (META_VIDEO_DISPATCH_MIN_MS). Abaixo disso o canal é adiado, sem POST /media.
 */
export const DISPATCH_MIN_VIDEO_STEP_MS = META_VIDEO_DISPATCH_MIN_MS;
/** Prazo mínimo para reclamar uma tarefa: início da execução, um publicador e o desfecho. */
export const DISPATCH_MIN_TASK_MS = 10_000;
const LEASE_SECONDS = 900;

export class DispatchInputError extends Error {
  override readonly name = "DispatchInputError";
}

export interface DispatchBody {
  dryRun: boolean;
  projectIds: number[] | null;
  limit: number;
  budgetMs: number;
}

/** Valida o corpo. Corpo vazio vale como {}. Nada além de limite, orçamento, filtro de projeto e dry_run. */
export function parseDispatchBody(raw: unknown): DispatchBody {
  const b = raw === undefined || raw === null ? {} : raw;
  if (typeof b !== "object" || Array.isArray(b)) throw new DispatchInputError("Corpo deve ser um objeto JSON.");
  const body = b as Record<string, unknown>;
  const limit = body.limit === undefined ? DISPATCH_DEFAULT_LIMIT : body.limit;
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > DISPATCH_MAX_LIMIT) {
    throw new DispatchInputError(`limit deve ser inteiro entre 1 e ${DISPATCH_MAX_LIMIT}.`);
  }
  const budgetMs = body.budget_ms === undefined ? DISPATCH_DEFAULT_BUDGET_MS : body.budget_ms;
  if (
    typeof budgetMs !== "number" || !Number.isSafeInteger(budgetMs) ||
    budgetMs < DISPATCH_MIN_BUDGET_MS || budgetMs > DISPATCH_MAX_BUDGET_MS
  ) {
    throw new DispatchInputError(
      `budget_ms deve ser inteiro entre ${DISPATCH_MIN_BUDGET_MS} e ${DISPATCH_MAX_BUDGET_MS}.`,
    );
  }
  if (body.dry_run !== undefined && typeof body.dry_run !== "boolean") {
    throw new DispatchInputError("dry_run deve ser booleano.");
  }
  let projectIds: number[] | null = null;
  if (body.project_ids !== undefined) {
    if (!Array.isArray(body.project_ids) || body.project_ids.length === 0) {
      throw new DispatchInputError("project_ids deve ser uma lista não vazia.");
    }
    for (const id of body.project_ids) {
      if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) {
        throw new DispatchInputError("project_ids deve conter ids de lotus_accounts.");
      }
    }
    projectIds = body.project_ids as number[];
  }
  return { dryRun: body.dry_run === true, projectIds, limit, budgetMs };
}

interface ClaimedTask {
  id: number;
  metadata: { social_scheduler?: Record<string, unknown> } | null;
}

interface FinishResult {
  outcome: string;
  channel: string;
  task_status: string;
  completion?: unknown;
}

interface PublisherReply {
  ok: boolean;
  result?: Record<string, unknown>;
  error?: string;
  /** 'deadline': o prazo acabou antes do passo irreversível (com marked_publishing false). */
  code?: string;
  marked_publishing?: boolean;
  /** Container de vídeo do Instagram a retomar na próxima rodada (só com code 'deadline'). */
  deferred_state?: Record<string, unknown>;
}

export interface ChannelOutcome {
  channel: DispatchChannel;
  /** deferred: o canal voltou a pending (prazo acabou antes do passo irreversível; sem falha). */
  outcome: "published" | "error" | "deferred" | "already_published" | "skipped_locked";
  task_status?: string;
}

export interface TaskOutcome {
  task_id: number;
  status: "processed" | "locked";
  channels: ChannelOutcome[];
  /** Canais não iniciados por falta de tempo: continuam pendentes para a próxima rodada. */
  deferred_channels: number;
}

interface ReviewPending {
  task_id: number;
  project_id: number | null;
  review_reason: string | null;
  review_channels: unknown;
}

interface SosDrain {
  sent: number;
  failed: number;
  /** Avisos que não couberam no prazo; continuam pendentes. */
  deferred: number;
  /** Drenagem nem começou por falta de prazo (avisos seguem pendentes). */
  skipped: boolean;
}

function isLocked(err: unknown): boolean {
  return err instanceof DbError && err.code === "P0409";
}

/** Tempo restante do prazo absoluto da execução. */
function remainingMs(deps: DispatcherDeps, deadlineMs: number): number {
  return deadlineMs - deps.now();
}

export interface PublisherWindow {
  /** Abort HTTP do dispatcher para o publicador. */
  httpMs: number;
  /** timeout_ms enviado no corpo: sempre menor que httpMs (margem de resposta). */
  timeoutMs: number;
  /** deadline_at enviado no corpo: epoch ms = agora + timeoutMs (prazo absoluto do publicador). */
  deadlineAt: number;
}

/**
 * Janela do publicador a partir do restante do prazo absoluto, descontando a margem de finalização.
 * Lê o relógio uma vez. Null quando não sobra o mínimo útil; nesse caso o publicador não é chamado.
 */
export function publisherWindow(
  deps: DispatcherDeps,
  deadlineMs: number,
  minStepMs: number = DISPATCH_MIN_STEP_MS,
): PublisherWindow | null {
  const now = deps.now();
  const httpMs = Math.min(PUBLISHER_CEILING_MS, deadlineMs - now - DISPATCH_RESERVE_MS);
  const timeoutMs = httpMs - PUBLISHER_RESPONSE_MARGIN_MS;
  if (timeoutMs < minStepMs) return null;
  return { httpMs, timeoutMs, deadlineAt: now + timeoutMs };
}

/**
 * Envia a SOS de cada tarefa em revisão ainda não avisada (review_sos_pending) e marca como enviada
 * só depois do envio bem-sucedido. Quem falhar, ou não couber no prazo, fica pendente para a próxima rodada.
 */
async function drainReviewSos(db: Db, deps: DispatcherDeps, deadlineMs: number): Promise<SosDrain> {
  // Sem a janela completa (10 s do chamador + confirmação), a drenagem não roda: nada de timeout reduzido.
  if (remainingMs(deps, deadlineMs) < SOS_MIN_WINDOW_MS) return { sent: 0, failed: 0, deferred: 0, skipped: true };
  const pending = await db.rpc<ReviewPending[]>("lotus_social_list_review_sos_pending", {
    p_limit: REVIEW_SOS_BATCH,
  });
  let sent = 0;
  let failed = 0;
  let deferred = 0;
  for (const row of pending) {
    if (remainingMs(deps, deadlineMs) < SOS_MIN_WINDOW_MS) {
      deferred += 1;
      continue;
    }
    const channels = Array.isArray(row.review_channels)
      ? row.review_channels.filter((c): c is string => typeof c === "string").join(", ")
      : "";
    const ok = await deps.sosNotify(deps.env, {
      source: "lotus-dispatcher",
      title: "Publicação precisa de revisão",
      message:
        `Motivo: ${row.review_reason ?? "revisão"}. Canal(is): ${channels || "não informado"}. ` +
        "Tarefa em revisão; não houve reenvio automático. Confira na rede social antes de reagendar.",
      taskId: row.task_id,
      projectId: row.project_id,
      runId: null,
      dryRun: false,
    }, deps.fetch, SOS_CALLER_WINDOW_MS);
    if (ok) {
      await db.rpc("lotus_social_mark_review_sos_sent", { p_task_id: row.task_id });
      sent += 1;
    } else {
      failed += 1;
    }
  }
  return { sent, failed, deferred, skipped: false };
}

async function callPublisher(
  deps: DispatcherDeps,
  publisher: string,
  payload: Record<string, unknown>,
  window: PublisherWindow,
): Promise<PublisherReply> {
  let res: Response;
  try {
    res = await deps.fetch(`${deps.env.supabaseUrl}/functions/v1/${publisher}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-lotus-social-key": deps.env.internalKey },
      // timeout_ms e deadline_at: o publicador se limita a eles e responde antes do abort HTTP (httpMs).
      body: JSON.stringify({ ...payload, timeout_ms: window.timeoutMs, deadline_at: window.deadlineAt }),
      signal: deps.timeoutSignal(window.httpMs),
    });
  } catch {
    // Sem resposta: não se sabe se o canal chegou a publicar. O banco decide pelo estado gravado.
    return { ok: false, error: "Publicador não respondeu; estado decidido pelo banco." };
  }
  const json = (await res.json().catch(() => null)) as PublisherReply | null;
  if (json && json.ok === true && json.result) return { ok: true, result: json.result };
  const message = json && typeof json.error === "string" ? json.error : `Publicador respondeu HTTP ${res.status}.`;
  const deferredState = json?.deferred_state;
  return {
    ok: false,
    error: message.slice(0, 300),
    code: json?.code,
    marked_publishing: json?.marked_publishing,
    deferred_state: typeof deferredState === "object" && deferredState !== null && !Array.isArray(deferredState)
      ? (deferredState as Record<string, unknown>)
      : undefined,
  };
}

/** Janela mínima do publicador para o canal: vídeo do Instagram exige o mínimo do container de vídeo. */
function minStepFor(plan: ChannelPlan): number {
  return plan.videoContainer ? DISPATCH_MIN_VIDEO_STEP_MS : DISPATCH_MIN_STEP_MS;
}

async function processChannel(
  db: Db,
  deps: DispatcherDeps,
  task: { id: number; projectId: number | null },
  runId: string,
  owner: string,
  plan: ChannelPlan,
  deadlineMs: number,
): Promise<ChannelOutcome> {
  const channel = plan.channel;
  try {
    const begin = await db.rpc<string>("lotus_social_dispatch_channel_begin", {
      p_task_id: task.id,
      p_run_id: runId,
      p_owner: owner,
      p_channel: channel,
    });
    if (begin === "published") return { channel, outcome: "already_published" };
  } catch (err) {
    if (isLocked(err)) return { channel, outcome: "skipped_locked" };
    throw err;
  }

  let outcome: "published" | "error" | "deferred";
  let result: Record<string, unknown> | null = null;
  let deferredState: Record<string, unknown> | null = null;
  let error: string | null = null;
  // Recalcula o prazo DEPOIS do begin (o relógio pode ter andado na RPC). Sem janela, o publicador não é
  // chamado e o canal volta a pending ('deferred'): nada foi publicado, então não é falha.
  const pubWindow = publisherWindow(deps, deadlineMs, minStepFor(plan));
  if (plan.disabled) {
    outcome = "error";
    error = plan.disabled;
  } else if (pubWindow === null) {
    outcome = "deferred";
  } else {
    const reply = await callPublisher(deps, plan.publisher, {
      task_id: task.id,
      run_id: runId,
      owner,
      channel,
      dry_run: false,
    }, pubWindow);
    if (reply.ok && reply.result) {
      outcome = "published";
      result = reply.result;
    } else if (reply.code === "deadline" && reply.marked_publishing === false) {
      // Publicador parou antes de marcar 'publishing' (prazo acabou): adia, não é falha.
      // Leva o container de vídeo criado (se houver) para a próxima rodada retomar.
      outcome = "deferred";
      deferredState = reply.deferred_state ?? null;
    } else {
      outcome = "error";
      error = reply.error ?? "Publicador falhou.";
    }
  }

  let finish: FinishResult;
  try {
    finish = await db.rpc<FinishResult>("lotus_social_dispatch_channel_finish", {
      p_task_id: task.id,
      p_run_id: runId,
      p_owner: owner,
      p_channel: channel,
      p_outcome: outcome,
      p_result: result ?? deferredState,
      p_error: error,
    });
  } catch (err) {
    // Desfecho já aplicado por outra execução, ou perda de lease: registrado só no log.
    if (isLocked(err)) return { channel, outcome: "skipped_locked" };
    throw err;
  }

  // Tarefa em revisão: o banco grava review_sos_pending; o aviso sai em drainReviewSos.
  const final = finish.outcome === "published" ? "published" : finish.outcome === "deferred" ? "deferred" : "error";
  return { channel, outcome: final, task_status: finish.task_status };
}

async function processTask(db: Db, deps: DispatcherDeps, task: ClaimedTask, deadlineMs: number): Promise<TaskOutcome> {
  const sched = task.metadata?.social_scheduler;
  const projectId = typeof sched?.project_id === "number" ? sched.project_id : null;
  const runId = deps.randomUUID();
  const owner = deps.randomUUID();
  try {
    await db.rpc("lotus_social_dispatch_start_run", {
      p_task_id: task.id,
      p_run_id: runId,
      p_owner: owner,
      p_lease_seconds: LEASE_SECONDS,
    });
  } catch (err) {
    if (isLocked(err)) return { task_id: task.id, status: "locked", channels: [], deferred_channels: 0 };
    throw err;
  }

  try {
    const plan = planTask(task.id, sched ?? {});
    const channels: ChannelOutcome[] = [];
    let deferred = 0;
    for (const ch of plan.channels) {
      if (ch.alreadyPublished) continue;
      // Depois de um canal adiado, o prazo acabou: os seguintes também ficam pendentes, sem começar.
      if (deferred > 0 || publisherWindow(deps, deadlineMs, minStepFor(ch)) === null) {
        deferred += 1;
        continue;
      }
      const outcome = await processChannel(db, deps, { id: task.id, projectId }, runId, owner, ch, deadlineMs);
      channels.push(outcome);
      if (outcome.outcome === "deferred") deferred += 1;
    }
    return { task_id: task.id, status: "processed", channels, deferred_channels: deferred };
  } finally {
    await db
      .rpc("lotus_social_dispatch_release_run", { p_task_id: task.id, p_run_id: runId, p_owner: owner })
      .catch(() => undefined);
  }
}

export async function handleDispatch(req: Request, overrides?: Partial<DispatcherDeps>): Promise<Response> {
  const deps: DispatcherDeps = {
    env: overrides?.env ?? readEnv(),
    fetch: overrides?.fetch ?? fetch,
    randomUUID: overrides?.randomUUID ?? (() => crypto.randomUUID()),
    now: overrides?.now ?? (() => Date.now()),
    timeoutSignal: overrides?.timeoutSignal ?? ((ms) => AbortSignal.timeout(ms)),
    sosNotify: overrides?.sosNotify ?? notifyLotusSos,
  };
  if (req.method !== "POST") return jsonResponse(405, { ok: false, error: "Método não permitido." });
  if (!isAuthorized(req, deps.env)) return unauthorizedResponse();

  let raw: unknown;
  try {
    const text = await req.text();
    raw = text.trim() === "" ? {} : JSON.parse(text);
  } catch {
    return jsonResponse(400, { ok: false, error: "Corpo JSON inválido." });
  }

  let body: DispatchBody;
  try {
    body = parseDispatchBody(raw);
  } catch (err) {
    return jsonResponse(400, { ok: false, error: err instanceof Error ? err.message : "Corpo inválido." });
  }

  // Prazo absoluto da execução. Toda chamada usa no máximo o tempo restante (com piso da margem final,
  // para o desfecho ser gravado mesmo depois do prazo). Assim a execução nunca passa de budget + margem.
  const deadlineMs = deps.now() + body.budgetMs;
  const db = createDb(deps.env, deps.fetch, (ms) =>
    deps.timeoutSignal(Math.max(DISPATCH_RESERVE_MS, Math.min(ms, remainingMs(deps, deadlineMs)))));
  try {
    if (body.dryRun) {
      const due = await db.rpc<unknown[]>("lotus_social_list_due_tasks", {
        p_limit: body.limit,
        p_project_ids: body.projectIds,
      });
      return jsonResponse(200, { ok: true, dry_run: true, due });
    }

    const sosBefore = await drainReviewSos(db, deps, deadlineMs);
    const tasks: TaskOutcome[] = [];
    let budgetStopped = sosBefore.deferred > 0 || sosBefore.skipped;
    while (tasks.length < body.limit) {
      if (remainingMs(deps, deadlineMs) < DISPATCH_MIN_TASK_MS) {
        budgetStopped = true;
        break;
      }
      const claimed = await db.rpc<ClaimedTask[]>("lotus_social_claim_due_tasks", {
        p_limit: 1,
        p_project_ids: body.projectIds,
      });
      if (claimed.length === 0) break;
      const outcome = await processTask(db, deps, claimed[0], deadlineMs);
      tasks.push(outcome);
      if (outcome.deferred_channels > 0) {
        // Sem tempo para mais canais: para aqui; o restante fica pendente para a próxima rodada.
        budgetStopped = true;
        break;
      }
    }
    const sosAfter = await drainReviewSos(db, deps, deadlineMs);
    if (sosAfter.deferred > 0 || sosAfter.skipped) budgetStopped = true;
    return jsonResponse(200, {
      ok: true,
      dry_run: false,
      claimed: tasks.length,
      budget_stopped: budgetStopped,
      review_sos: {
        sent: sosBefore.sent + sosAfter.sent,
        failed: sosBefore.failed + sosAfter.failed,
        deferred: sosBefore.deferred + sosAfter.deferred,
      },
      tasks,
    });
  } catch (err) {
    // Sem detalhe interno: a chave, o corpo do banco e o erro bruto não saem daqui.
    const code = err instanceof DbError ? err.code : null;
    return jsonResponse(500, { ok: false, error: "Falha ao executar o dispatcher.", code });
  }
}
