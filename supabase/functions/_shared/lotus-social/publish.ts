// Parte comum dos publicadores (lotus-publish-meta e lotus-publish-youtube), Onda 3.
// Lê o agendamento do banco (nunca confia no corpo além de ids), valida a rota e marca 'publishing'
// pela RPC lotus_social_dispatch_channel_publishing antes do passo irreversível.

import { isDispatchChannel, type DispatchChannel } from "./dispatch.ts";
import { loadRoutes, type LotusSocialRoute, routeForProject, SOCIAL_CONFIG } from "./config.ts";
import type { Db } from "./db.ts";
import { DeadlineError, type Deadline, expiredAbort, IRREVERSIBLE_MIN_MS, isAbortLikeError } from "./deadline.ts";

/** Teto interno do publicador: nenhuma execução passa disso, mesmo que o dispatcher peça mais. */
export const PUBLISH_MAX_TIMEOUT_MS = 148_000;
/** Menor timeout aceito no corpo; abaixo disso não há tempo útil para nada. */
export const PUBLISH_MIN_TIMEOUT_MS = 2_000;

/** Mídia congelada no agendamento (metadata.social_scheduler.media_snapshot). */
export interface MediaAsset {
  storage_path: string;
  asset_url: string;
  asset_index: number;
  asset_page?: number | null;
}

export interface MediaSnapshot {
  bucket: string;
  assets: MediaAsset[];
  reel_cover_url?: string | null;
  reel_cover_storage_path?: string | null;
}

export type PublishStage = "validation" | "load" | "token" | "before" | "after";

export class PublishError extends Error {
  override readonly name = "PublishError";
  readonly stage: PublishStage;
  constructor(stage: PublishStage, message: string) {
    super(message.replace(/(access_token=|token=|Bearer\s+)[^&\s"',]+/gi, "$1[redacted]").slice(0, 300));
    this.stage = stage;
  }
}

export interface PublishRequest {
  taskId: number;
  runId: string;
  owner: string;
  channel: DispatchChannel;
  dryRun: boolean;
  /** Prazo desta execução em ms (contado a partir do recebimento). Sempre <= PUBLISH_MAX_TIMEOUT_MS. */
  timeoutMs: number;
  /** Prazo absoluto do dispatcher (epoch ms, relógio UTC). Null quando não enviado. */
  deadlineAt: number | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Valida o corpo do publicador. Só ids e flags: o conteúdo é lido do banco. */
export function parsePublishRequest(body: unknown): PublishRequest {
  if (!body || typeof body !== "object") throw new PublishError("validation", "Corpo inválido.");
  const b = body as Record<string, unknown>;
  const taskId = b.task_id;
  if (typeof taskId !== "number" || !Number.isSafeInteger(taskId) || taskId <= 0) {
    throw new PublishError("validation", "task_id inválido.");
  }
  if (typeof b.run_id !== "string" || !UUID.test(b.run_id)) throw new PublishError("validation", "run_id inválido.");
  if (typeof b.owner !== "string" || !UUID.test(b.owner)) throw new PublishError("validation", "owner inválido.");
  if (!isDispatchChannel(b.channel)) throw new PublishError("validation", "Canal inválido para este publicador.");
  if (b.dry_run !== undefined && typeof b.dry_run !== "boolean") {
    throw new PublishError("validation", "dry_run deve ser booleano.");
  }
  // timeout_ms é opcional: ausente vale o teto interno; presente é limitado ao teto (nunca o estende).
  let timeoutMs = PUBLISH_MAX_TIMEOUT_MS;
  if (b.timeout_ms !== undefined) {
    if (typeof b.timeout_ms !== "number" || !Number.isSafeInteger(b.timeout_ms) || b.timeout_ms < PUBLISH_MIN_TIMEOUT_MS) {
      throw new PublishError("validation", `timeout_ms deve ser inteiro de pelo menos ${PUBLISH_MIN_TIMEOUT_MS}.`);
    }
    timeoutMs = Math.min(b.timeout_ms, PUBLISH_MAX_TIMEOUT_MS);
  }
  // deadline_at é opcional: epoch ms (finito e positivo) do prazo absoluto do dispatcher.
  let deadlineAt: number | null = null;
  if (b.deadline_at !== undefined) {
    if (typeof b.deadline_at !== "number" || !Number.isFinite(b.deadline_at) || b.deadline_at <= 0) {
      throw new PublishError("validation", "deadline_at deve ser epoch em ms (número finito e positivo).");
    }
    deadlineAt = b.deadline_at;
  }
  return {
    taskId,
    runId: b.run_id,
    owner: b.owner,
    channel: b.channel,
    dryRun: b.dry_run === true,
    timeoutMs,
    deadlineAt,
  };
}

/**
 * Antes de qualquer passo irreversível: exige a margem mínima. Sem ela, lança 'before' (nada foi
 * marcado nem enviado), e o dispatcher grava failed_before_publish, sem publish_uncertain.
 */
export function assertIrreversibleWindow(deadline: Deadline): void {
  if (deadline.remainingMs() < IRREVERSIBLE_MIN_MS) {
    throw new DeadlineError("Prazo do publicador esgotado antes do passo irreversível; nada publicado.");
  }
}

/** Agendamento V8 gravado em metadata.social_scheduler (campos usados pelos publicadores). */
export interface SchedulerDoc {
  version: number;
  project_id: number;
  account_key: string;
  publication_type: "imagem" | "carrossel" | "reel" | "reel_teste" | "story_imagem" | "story_video";
  publish_youtube_shorts?: boolean;
  youtube_title?: string | null;
  required_channels: string[];
  caption: string;
  user_tags?: unknown[];
  collaborators?: string[];
  media_snapshot: MediaSnapshot | null;
  /** Estado por canal gravado pelo dispatcher. Lido aqui só para o container pendente do Instagram. */
  platform_results?: Record<string, PlatformChannelState | undefined>;
}

/** Campos de um canal usados pelo publicador (o resto do canal é do dispatcher). */
export interface PlatformChannelState {
  pending_container_id?: unknown;
  pending_container_created_at?: unknown;
  [key: string]: unknown;
}

/**
 * Container de vídeo do Instagram deixado para a próxima rodada (prazo acabou antes de a Meta terminar).
 * Gravado pelo dispatcher em platform_results.instagram só com id numérico e data de criação.
 */
export interface DeferredState {
  pending_container_id: string;
  pending_container_created_at: string;
}

export interface LoadedPost {
  scheduler: SchedulerDoc;
  route: LotusSocialRoute;
}

/** Lê o agendamento da tarefa e confere versão, rota e canal exigido. */
export async function loadPost(db: Db, req: PublishRequest): Promise<LoadedPost> {
  let rows: Array<{ id: number; metadata: Record<string, unknown> | null }>;
  try {
    rows = await db.select("lotus_posts", `id=eq.${req.taskId}&select=id,metadata`);
    await loadRoutes(db);
  } catch (err) {
    // Abort (prazo ou timeout de banco) sobe como está: o chamador decide entre DeadlineError e falha.
    if (isAbortLikeError(err) || err instanceof DeadlineError) throw err;
    throw new PublishError("load", "Falha ao ler a tarefa.");
  }
  const scheduler = rows[0]?.metadata?.social_scheduler as SchedulerDoc | undefined;
  if (!scheduler || scheduler.version !== SOCIAL_CONFIG.schedulerVersion) {
    throw new PublishError("load", "Tarefa sem agendamento V8.");
  }
  const route = routeForProject(scheduler.project_id);
  if (!route || route.accountKey !== scheduler.account_key) {
    throw new PublishError("load", "Projeto sem rota do Lotus Social.");
  }
  if (!Array.isArray(scheduler.required_channels) || !scheduler.required_channels.includes(req.channel)) {
    throw new PublishError("validation", "Canal não exigido por esta tarefa.");
  }
  if (!scheduler.media_snapshot || !Array.isArray(scheduler.media_snapshot.assets)) {
    throw new PublishError("load", "Tarefa sem mídia congelada.");
  }
  return { scheduler, route };
}

/**
 * Marca o canal como 'publishing' sob lock. Deve ser chamado IMEDIATAMENTE antes do passo
 * irreversível. Se o banco recusar (P0409, outra execução ou canal fora de processing), lança.
 */
export async function markPublishing(db: Db, req: PublishRequest): Promise<void> {
  const ok = await db.rpc<boolean>("lotus_social_dispatch_channel_publishing", {
    p_task_id: req.taskId,
    p_run_id: req.runId,
    p_owner: req.owner,
    p_channel: req.channel,
  });
  if (ok !== true) throw new PublishError("before", "Canal não pôde entrar em publicação.");
}

/** Resultado devolvido ao dispatcher. O banco decide o estado final pelo que foi marcado. */
export interface PublisherResponse {
  ok: boolean;
  dry_run?: boolean;
  plan?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: string;
  stage?: PublishStage;
  /** 'deadline' quando o prazo acabou antes de qualquer passo irreversível (nada marcado nem enviado). */
  code?: "deadline";
  marked_publishing: boolean;
  /** Só com code 'deadline' antes de marcar 'publishing' e com container de vídeo já criado. */
  deferred_state?: DeferredState;
}

/**
 * Falha de chamada preparatória (antes de marcar 'publishing'): abort com o prazo esgotado vira
 * DeadlineError, e abort sem prazo esgotado vira PublishError 'before'. Depois de marcar, devolve o erro
 * original (a conversão não se aplica ao passo irreversível).
 */
export function preparatoryError(err: unknown, deadline: Deadline, markedPublishing: boolean): unknown {
  if (markedPublishing) return err;
  if (err instanceof DeadlineError) return err;
  if (expiredAbort(err, deadline)) {
    return new DeadlineError("Prazo esgotado durante a leitura preparatória; nada publicado.");
  }
  if (isAbortLikeError(err)) {
    return new PublishError("before", "Tempo esgotado ao falar com o banco antes da publicação; nada publicado.");
  }
  return err;
}

export function failureResponse(err: unknown, markedPublishing: boolean): PublisherResponse {
  const stage: PublishStage = err instanceof PublishError ? err.stage : markedPublishing ? "after" : "before";
  const message = err instanceof Error ? err.message : "Falha inesperada no publicador.";
  const response: PublisherResponse = {
    ok: false,
    error: message.replace(/(access_token=|token=|Bearer\s+)[^&\s"',]+/gi, "$1[redacted]").slice(0, 300),
    stage,
    marked_publishing: markedPublishing,
  };
  // Só antes de marcar 'publishing': depois, o dispatcher não pode tratar como adiável (marked=true).
  if (!markedPublishing && err instanceof DeadlineError) response.code = "deadline";
  return response;
}

export function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}
