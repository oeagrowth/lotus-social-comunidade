// lotus-social-intake: recebe { post_id }, lê o post em public.lotus_posts, valida e reserva a execução.
// Chamado pelo trigger da tabela de origem e pelo lotus-webhook.
//
// Webhook (POST { post_id }):
//   validate -> select (guarda de canal em publicação) -> lotus_social_reserve_intake -> 202.
//   Não chama Canva, OAuth nem Storage. A decisão de REPOST e o reuso da execução são
//   feitos no banco, sob lock. dry_run só valida (200, sem chamadas).
//
// Worker (action "resume_exports", chamado pelo pg_cron, ver drafts/):
//   claim (lease com owner) -> cria os jobs de export que faltam, gravando cada um logo após
//   criá-lo -> poll dentro do orçamento de 8 s -> renova lease -> copia para o Storage
//   -> finalize. Se o orçamento acabar, solta o lease e a execução segue 'exporting'.
//   Toda transição exige intake_run_id e lease_owner da posse atual; senão o banco responde P0409.
//   Erros passam por lotus_social_fail_export (retry com limite ou needs_review).

import { isAuthorized, readEnv, type LotusEnv, unauthorizedResponse } from "../_shared/lotus-social/auth.ts";
import {
  type CanvaDeps,
  CanvaError,
  type ExportFormat,
  type ExportJob,
  getCanvaAccessToken,
  getCanvaExport,
  startCanvaExport,
} from "../_shared/lotus-social/canva.ts";
import { loadRoutes, SOCIAL_CONFIG } from "../_shared/lotus-social/config.ts";
import { type Db, createDb, DbError } from "../_shared/lotus-social/db.ts";
import { notifyLotusSos } from "../_shared/lotus-social/sos.ts";
import {
  LotusValidationError,
  type LotusPostRow,
  type NormalizedPost,
  normalizeLotusPost,
  planReschedule,
  type PreviousScheduler,
  ScheduleBlockedError,
} from "../_shared/lotus-social/rules.ts";

export interface IntakeDeps {
  env: LotusEnv;
  fetch: typeof fetch;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  owner: string;
}

interface TaskRow {
  id: number;
  metadata: Record<string, unknown> | null;
}

/** Job de export guardado em social_scheduler.export_jobs. */
export interface StoredJob {
  role: "main" | "cover";
  id: string;
}

interface Reservation {
  reused: boolean;
  intake_run_id: string;
  export_jobs: unknown;
  effective_repost_number: number | null;
  force_repost: boolean;
}

/** Posse de uma execução: vale só com o intake_run_id e o lease_owner atuais. */
interface Lease {
  taskId: number;
  runId: string;
  owner: string;
}

/** O que o export precisa, lido do agendamento gravado no banco. */
interface ExportSpec {
  projectId: number;
  designId: string;
  publicationType: string;
  canvaPages: number[];
  /** Sem Canva: URLs https copiadas direto para o Storage. */
  mediaUrls: string[];
  reelCoverPage: number | null;
}

interface Runtime {
  env: LotusEnv;
  db: Db;
  fetch: typeof fetch;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  owner: string;
}

/** 'pending' publicado no snapshot; 'exporting' aguarda o Canva; 'retry' nova tentativa;
 *  'needs_review' revisão humana; 'stale' lease perdido (outro worker ou execução nova). */
// 'unrecorded': a falha não pôde ser gravada (banco indisponível); o lease expira e a execução volta a ser reivindicada.
type Outcome = "pending" | "exporting" | "retry" | "needs_review" | "stale" | "unrecorded" | "skipped";

type IntakeBody = { post_id?: unknown; dry_run?: unknown; action?: unknown };

interface IntakeState {
  taskId: number | null;
}

const VIDEO_TYPES: readonly string[] = ["reel", "reel_teste", "story_video"];
const DEFAULT_RESUME_LIMIT = 5;
const LEASE_SECONDS = 120;
const RETRY_SECONDS = 60;
/** Prazo terminal de uma execução 'exporting', contado de export_started_at. Passou disso: revisão. */
const TERMINAL_MS = 15 * 60 * 1000;
/** Tarefa consultada e ainda em andamento: fica fora do claim por esse prazo (evita girar sem avanço). */
const POLL_DEFER_SECONDS = 15;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function summarize(post: NormalizedPost) {
  return {
    task_id: post.taskId,
    project_id: post.projectId,
    account_key: post.accountKey,
    scheduled_at: post.scheduledAt,
    publication_type: post.publicationType,
    required_channels: post.requiredChannels,
    canva_pages: post.canvaPages,
    media_urls: post.mediaUrls,
    reel_cover_page: post.reelCoverPage,
    publish_youtube_shorts: post.publishYoutubeShorts,
    collaborators: post.collaborators,
    user_tags: post.userTags.map((tag) => tag.username),
    content_fingerprint: post.contentFingerprint,
    repost_number: post.repostNumber,
  };
}

/**
 * Agendamento enviado ao banco. Não traz platform_results, status nem intake_run_id:
 * o banco decide canais mantidos, REPOST efetivo (COALESCE com o valor gravado) e reuso.
 * repost_number vai bruto: só o [REPOST] recebido nesta chamada (ou null).
 */
function buildScheduler(post: NormalizedPost, now: Date): Record<string, unknown> {
  return {
    version: SOCIAL_CONFIG.schedulerVersion,
    project_id: post.projectId,
    account_key: post.accountKey,
    scheduled_column_id: post.scheduledColumnId,
    completed_column_id: post.completedColumnId,
    scheduled_at: post.scheduledAt,
    publication_type: post.publicationType,
    publish_youtube_shorts: post.publishYoutubeShorts,
    youtube_title: post.youtubeTitle,
    required_channels: post.requiredChannels,
    content_fingerprint: post.contentFingerprint,
    repost_number: post.repostNumber,
    canva_url: post.canvaUrl,
    canva_design_id: post.canvaDesignId,
    canva_pages: post.canvaPages,
    media_urls: post.mediaUrls,
    reel_cover_page: post.reelCoverPage,
    caption: post.caption,
    usernames: post.usernames,
    user_tags: post.userTags,
    collaborators: post.collaborators,
    task_title: post.taskTitle,
    task_url: post.taskUrl,
    updated_at: now.toISOString(),
  };
}

function parseJobs(value: unknown): StoredJob[] {
  if (!Array.isArray(value)) return [];
  const jobs: StoredJob[] = [];
  for (const entry of value) {
    if (!isPlainObject(entry)) continue;
    const role = entry.role;
    const id = entry.id;
    if ((role === "main" || role === "cover") && typeof id === "string" && id.length > 0) {
      jobs.push({ role, id });
    }
  }
  return jobs;
}

function numberArray(value: unknown): number[] {
  return Array.isArray(value) ? value.filter((entry): entry is number => typeof entry === "number") : [];
}

function specFromScheduler(sched: Record<string, unknown>): ExportSpec {
  return {
    projectId: Number(sched.project_id),
    designId: String(sched.canva_design_id ?? ""),
    publicationType: String(sched.publication_type ?? ""),
    canvaPages: numberArray(sched.canva_pages),
    mediaUrls: Array.isArray(sched.media_urls) ? sched.media_urls.filter((u): u is string => typeof u === "string") : [],
    reelCoverPage: typeof sched.reel_cover_page === "number" ? sched.reel_cover_page : null,
  };
}

function mainFormatFor(publicationType: string, pages: number[]): ExportFormat {
  return VIDEO_TYPES.includes(publicationType)
    ? { type: "mp4", quality: "vertical_1080p", pages }
    : { type: "jpg", quality: 95, pages };
}

function canvaDepsOf(rt: Runtime): CanvaDeps {
  return { db: rt.db, fetch: rt.fetch, now: rt.now, sleep: rt.sleep, owner: rt.owner };
}

/** Uma renovação de token por execução, mesmo com várias chamadas ao Canva. */
function memoToken(rt: Runtime): () => Promise<string> {
  let pending: Promise<string> | null = null;
  return () => {
    pending ??= getCanvaAccessToken(canvaDepsOf(rt));
    return pending;
  };
}

async function alertSos(
  rt: Runtime,
  title: string,
  message: string,
  ctx: { taskId: number | null; projectId: number | null; runId: string | null },
): Promise<void> {
  await notifyLotusSos(rt.env, {
    source: "lotus-social-intake",
    title,
    message,
    taskId: ctx.taskId,
    projectId: ctx.projectId,
    runId: ctx.runId,
  }, rt.fetch).catch(() => undefined);
}

/** Grava um job logo após o Canva criá-lo. Job já gravado para o papel -> P0409 no banco. */
async function saveJob(rt: Runtime, lease: Lease, job: StoredJob): Promise<void> {
  await rt.db.rpc<boolean>("lotus_social_save_export_job", {
    p_task_id: lease.taskId,
    p_intake_run_id: lease.runId,
    p_lease_owner: lease.owner,
    p_job: { role: job.role, id: job.id },
    p_lease_seconds: LEASE_SECONDS,
  });
}

/** Cria só os jobs que faltam (retomada parcial não recria o que já existe). */
async function ensureJobs(
  rt: Runtime,
  token: () => Promise<string>,
  lease: Lease,
  spec: ExportSpec,
  existing: StoredJob[],
): Promise<StoredJob[]> {
  const have = new Set(existing.map((job) => job.role));
  const wanted: Array<{ role: StoredJob["role"]; format: ExportFormat }> = [];
  if (!have.has("main")) {
    wanted.push({ role: "main", format: mainFormatFor(spec.publicationType, spec.canvaPages) });
  }
  if (spec.reelCoverPage !== null && !have.has("cover")) {
    wanted.push({ role: "cover", format: { type: "jpg", quality: 95, pages: [spec.reelCoverPage] } });
  }
  if (wanted.length === 0) return existing;

  const cd = canvaDepsOf(rt);
  const accessToken = await token();
  const jobs = [...existing];
  for (const item of wanted) {
    const started = await startCanvaExport(cd, accessToken, spec.designId, item.format);
    const job: StoredJob = { role: item.role, id: started.id };
    await saveJob(rt, lease, job);
    jobs.push(job);
  }
  return jobs;
}

/** Consulta os jobs. Lança erro se algum falhou; devolve true quando todos têm URL. */
async function checkJobs(
  rt: Runtime,
  token: () => Promise<string>,
  jobs: StoredJob[],
  results: Record<string, ExportJob>,
): Promise<boolean> {
  const cd = canvaDepsOf(rt);
  for (const job of jobs) {
    if (results[job.role]) continue;
    const current = await getCanvaExport(cd, await token(), job.id);
    if (current.status === "failed") {
      throw new CanvaError(`O Canva não conseguiu exportar (${job.role === "cover" ? "capa" : "design"}).`);
    }
    if (current.status === "success") results[job.role] = current;
  }
  return jobs.every((job) => results[job.role] !== undefined);
}

/** Faz poll enquanto couber no orçamento (verificado entre consultas). false = orçamento acabou. */
async function pollUntilDone(
  rt: Runtime,
  token: () => Promise<string>,
  jobs: StoredJob[],
  results: Record<string, ExportJob>,
  deadlineMs: number,
): Promise<boolean> {
  for (;;) {
    if (await checkJobs(rt, token, jobs, results)) return true;
    if (rt.now().getTime() + SOCIAL_CONFIG.canvaPollIntervalMs > deadlineMs) return false;
    await rt.sleep(SOCIAL_CONFIG.canvaPollIntervalMs);
  }
}

function isTransient(error: unknown): boolean {
  if (error instanceof CanvaError) return error.transient;
  if (error instanceof DbError) return error.status === 429 || error.status >= 500;
  return false;
}

function publicMessage(error: unknown): string {
  if (error instanceof CanvaError || error instanceof DbError) return error.message;
  return "Falha ao processar a publicação.";
}

/** true quando a execução passou do prazo terminal de 15 min desde o início do export. */
function exportExpired(sched: Record<string, unknown>, now: Date): boolean {
  if (typeof sched.export_started_at !== "string") return false;
  const started = Date.parse(sched.export_started_at);
  return !Number.isNaN(started) && now.getTime() - started >= TERMINAL_MS;
}

async function renewLease(rt: Runtime, lease: Lease): Promise<void> {
  await rt.db.rpc<boolean>("lotus_social_renew_export_lease", {
    p_task_id: lease.taskId,
    p_intake_run_id: lease.runId,
    p_lease_owner: lease.owner,
    p_lease_seconds: LEASE_SECONDS,
  });
}

/**
 * Solta o lease sem finalizar; a execução segue 'exporting'.
 * defer 0: não chegou a ser consultada, fica elegível já. defer > 0: consultada e em andamento.
 */
async function releaseLease(rt: Runtime, lease: Lease, deferSeconds = 0): Promise<void> {
  await rt.db.rpc<boolean>("lotus_social_release_export_lease", {
    p_task_id: lease.taskId,
    p_intake_run_id: lease.runId,
    p_lease_owner: lease.owner,
    p_defer_seconds: deferSeconds,
  });
}

/** Copia os arquivos do Canva para o Storage (streaming, upsert por run) e monta o snapshot. */
async function copyExports(
  rt: Runtime,
  lease: Lease,
  spec: ExportSpec,
  results: Record<string, ExportJob>,
) {
  const isVideo = VIDEO_TYPES.includes(spec.publicationType);
  const main = results.main;
  const expected = isVideo ? 1 : spec.canvaPages.length;
  if (!main || main.urls.length < expected) {
    throw new CanvaError("O Canva devolveu menos arquivos do que as páginas pedidas.");
  }
  const base = `${spec.projectId}/${lease.taskId}/${lease.runId}`;
  const assets = [];
  for (let i = 0; i < expected; i++) {
    const index = i + 1;
    const ext = isVideo ? "mp4" : "jpg";
    const path = `${base}/asset-${String(index).padStart(2, "0")}.${ext}`;
    await copyToStorage(rt, main.urls[i], path, isVideo ? "video/mp4" : "image/jpeg");
    assets.push({
      asset_url: rt.db.publicUrl(SOCIAL_CONFIG.snapshotBucket, path),
      asset_index: index,
      asset_page: spec.canvaPages[i] ?? spec.canvaPages[0],
      asset_kind: isVideo ? "video" : "image",
      is_carousel_item: spec.publicationType === "carrossel",
      storage_path: path,
    });
  }

  let reelCoverUrl: string | null = null;
  let reelCoverPath: string | null = null;
  if (spec.reelCoverPage !== null) {
    const cover = results.cover;
    if (!cover || cover.urls.length < 1) throw new CanvaError("O Canva não devolveu a capa do Reel.");
    reelCoverPath = `${base}/reel-cover.jpg`;
    await copyToStorage(rt, cover.urls[0], reelCoverPath, "image/jpeg");
    reelCoverUrl = rt.db.publicUrl(SOCIAL_CONFIG.snapshotBucket, reelCoverPath);
  }

  return {
    bucket: SOCIAL_CONFIG.snapshotBucket,
    captured_at: rt.now().toISOString(),
    source: "canva_export",
    assets,
    reel_cover_url: reelCoverUrl,
    reel_cover_storage_path: reelCoverPath,
  };
}

/** Sem Canva: copia as URLs informadas para o Storage e monta o snapshot no mesmo formato. */
async function copyMediaUrls(rt: Runtime, lease: Lease, spec: ExportSpec) {
  const isVideo = VIDEO_TYPES.includes(spec.publicationType);
  const base = `${spec.projectId}/${lease.taskId}/${lease.runId}`;
  const assets = [];
  for (let i = 0; i < spec.mediaUrls.length; i++) {
    const index = i + 1;
    const ext = isVideo ? "mp4" : "jpg";
    const path = `${base}/asset-${String(index).padStart(2, "0")}.${ext}`;
    await copyToStorage(rt, spec.mediaUrls[i], path, isVideo ? "video/mp4" : "image/jpeg");
    assets.push({
      asset_url: rt.db.publicUrl(SOCIAL_CONFIG.snapshotBucket, path),
      asset_index: index,
      asset_page: index,
      asset_kind: isVideo ? "video" : "image",
      is_carousel_item: spec.publicationType === "carrossel",
      storage_path: path,
    });
  }
  return {
    bucket: SOCIAL_CONFIG.snapshotBucket,
    captured_at: rt.now().toISOString(),
    source: "media_urls",
    assets,
    reel_cover_url: null,
    reel_cover_storage_path: null,
  };
}

/** Prazo para baixar um arquivo exportado do Canva. */
const CANVA_DOWNLOAD_TIMEOUT_MS = 60_000;

async function copyToStorage(rt: Runtime, url: string, path: string, contentType: string): Promise<void> {
  let res: Response;
  try {
    res = await rt.fetch(url, { signal: AbortSignal.timeout(CANVA_DOWNLOAD_TIMEOUT_MS) });
  } catch {
    throw new CanvaError("Falha de rede ao baixar uma mídia do post.", true);
  }
  if (!res.ok || !res.body) {
    await res.body?.cancel().catch(() => undefined);
    throw new CanvaError(
      "Não foi possível baixar uma mídia do post (confira se a URL é pública).",
      res.status === 429 || res.status >= 500,
    );
  }
  // Streaming: o corpo vai direto do Canva para o Storage, sem arrayBuffer.
  // upsert=true: reenviar a mesma execução sobrescreve, sem duplicar.
  await rt.db.upload(SOCIAL_CONFIG.snapshotBucket, path, res.body, contentType, true);
}

/** Registra a falha com o lease do worker. Lease perdido (P0409) vira 'stale', sem gravar nada. */
async function failRun(rt: Runtime, lease: Lease, error: unknown): Promise<Outcome> {
  if (error instanceof DbError && error.code === "P0409") return "stale";
  const result = await rt.db.rpc<string>("lotus_social_fail_export", {
    p_task_id: lease.taskId,
    p_intake_run_id: lease.runId,
    p_lease_owner: lease.owner,
    p_reason: publicMessage(error),
    p_transient: isTransient(error),
    p_retry_seconds: RETRY_SECONDS,
  });
  return result === "retry" ? "retry" : "needs_review";
}

/** Mapeia erros conhecidos para status HTTP. Mensagens vêm só de código próprio. */
function mapError(error: unknown): { status: number; message: string; alert: boolean } {
  if (error instanceof LotusValidationError) return { status: 400, message: error.message, alert: true };
  if (error instanceof ScheduleBlockedError) return { status: 409, message: error.message, alert: true };
  if (error instanceof DbError) {
    if (error.code === "P0400" || error.code === "P2203") return { status: 400, message: error.message, alert: false };
    if (error.code === "P0409") return { status: 409, message: error.message, alert: false };
    if (error.code === "P0002") return { status: 404, message: error.message, alert: false };
  }
  if (error instanceof CanvaError) return { status: 500, message: error.message, alert: true };
  return { status: 500, message: "Falha ao processar a publicação.", alert: true };
}

/** Webhook: valida, reserva no banco e responde 202. Nada de Canva, OAuth ou Storage aqui. */
const POST_COLUMNS = "id,account_key,title,caption,publication_type,scheduled_at,canva_url,canva_pages," +
  "reel_cover_page,media_urls,youtube_title,collaborators,metadata";

/** Lê o post pelo id. null = não existe ou foi apagado/arquivado/concluído. */
async function loadPost(rt: Runtime, body: IntakeBody): Promise<(LotusPostRow & TaskRow) | null> {
  const id = body.post_id;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) {
    throw new LotusValidationError("Envie post_id (número inteiro).");
  }
  const rows = await rt.db.select<LotusPostRow & TaskRow>(
    "lotus_posts",
    `select=${POST_COLUMNS}&id=eq.${id}&deleted_at=is.null&archived_at=is.null&completed_at=is.null&limit=1`,
  );
  return rows[0] ?? null;
}

async function reserveRun(rt: Runtime, body: IntakeBody, state: IntakeState): Promise<Response> {
  const task = await loadPost(rt, body);
  if (!task) return json(404, { ok: false, error: "Post não encontrado (ou já concluído)." });
  state.taskId = task.id;
  const post = normalizeLotusPost(task, rt.now());

  // Guarda de canal em publicação, com mensagem própria. O banco repete a verificação sob lock.
  planReschedule((task.metadata?.social_scheduler ?? undefined) as PreviousScheduler | undefined, post);

  const reservation = await rt.db.rpc<Reservation>("lotus_social_reserve_intake", {
    p_task_id: post.taskId,
    p_scheduler: buildScheduler(post, rt.now()),
  });

  return json(202, {
    ok: true,
    status: "exporting",
    task_id: post.taskId,
    intake_run_id: reservation.intake_run_id,
    reused: reservation.reused,
    effective_repost_number: reservation.effective_repost_number,
    force_repost: reservation.force_repost,
    note: "Execução reservada. A preparação das mídias roda no worker; nada foi publicado ainda.",
  });
}

function schedulerOf(task: TaskRow): Record<string, unknown> {
  return (task.metadata?.social_scheduler ?? {}) as Record<string, unknown>;
}

function runIdOf(sched: Record<string, unknown>): string | null {
  return typeof sched.intake_run_id === "string" && sched.intake_run_id.length > 0 ? sched.intake_run_id : null;
}

/** Processa uma execução reivindicada. Toda falha passa por lotus_social_fail_export. */
async function resumeOne(rt: Runtime, task: TaskRow, deadlineMs: number): Promise<Outcome> {
  const sched = schedulerOf(task);
  const runId = runIdOf(sched);
  if (!runId) return "skipped";

  const lease: Lease = { taskId: task.id, runId, owner: rt.owner };
  const spec = specFromScheduler(sched);
  const token = memoToken(rt);

  let outcome: Outcome;
  let failure: unknown = null;
  try {
    // Prazo terminal: export parado há 15 min vira revisão, sem nova chamada ao Canva.
    if (exportExpired(sched, rt.now())) {
      throw new CanvaError("O export passou de 15 min sem concluir; revisar no Canva.", false);
    }
    if (spec.designId === "" && spec.mediaUrls.length > 0) {
      await renewLease(rt, lease);
      const mediaSnapshot = await copyMediaUrls(rt, lease, spec);
      const done = await rt.db.rpc<boolean>("lotus_social_finalize_intake", {
        p_task_id: lease.taskId,
        p_intake_run_id: lease.runId,
        p_lease_owner: lease.owner,
        p_media_snapshot: mediaSnapshot,
      });
      if (!done) throw new CanvaError("Não foi possível gravar o snapshot da publicação.");
      return "pending";
    }
    if (!Number.isInteger(spec.projectId) || spec.designId === "" || spec.canvaPages.length === 0) {
      throw new CanvaError("Execução sem dados de export (projeto, design ou páginas).");
    }
    const jobs = await ensureJobs(rt, token, lease, spec, parseJobs(sched.export_jobs));
    const results: Record<string, ExportJob> = {};
    if (!(await pollUntilDone(rt, token, jobs, results, deadlineMs))) {
      // Ainda em andamento. Se venceu o prazo terminal, a falha segue para revisão.
      if (exportExpired(sched, rt.now())) {
        throw new CanvaError("O export passou de 15 min sem concluir; revisar no Canva.", false);
      }
      // Fim de orçamento não é falha: não conta tentativa. Adia 15 s para a tarefa não girar sem avanço.
      await releaseLease(rt, lease, POLL_DEFER_SECONDS).catch(() => undefined);
      return "exporting";
    }
    await renewLease(rt, lease);
    const mediaSnapshot = await copyExports(rt, lease, spec, results);
    const ok = await rt.db.rpc<boolean>("lotus_social_finalize_intake", {
      p_task_id: lease.taskId,
      p_intake_run_id: lease.runId,
      p_lease_owner: lease.owner,
      p_media_snapshot: mediaSnapshot,
    });
    if (!ok) throw new CanvaError("Não foi possível gravar o snapshot da publicação.");
    return "pending";
  } catch (error) {
    failure = error;
    outcome = await failRun(rt, lease, error).catch(() => "unrecorded" as Outcome);
  }

  if (outcome === "needs_review") {
    await alertSos(rt, "Lotus Social: falha no resume de export", publicMessage(failure), {
      taskId: lease.taskId,
      projectId: Number.isInteger(spec.projectId) ? spec.projectId : null,
      runId: lease.runId,
    });
  }
  return outcome;
}

/** Worker: reivindica até `limit` execuções elegíveis e processa dentro do orçamento. */
async function resumeExports(rt: Runtime, body: Record<string, unknown>, started: number): Promise<Response> {
  const rawLimit = body.limit ?? DEFAULT_RESUME_LIMIT;
  if (typeof rawLimit !== "number" || !Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 10) {
    return json(400, { ok: false, error: "limit deve ser um inteiro entre 1 e 10." });
  }

  if (body.dry_run === true) {
    // Mesma função de elegibilidade do claim (exporting, sem lease vigente), sem alterar nada.
    const ids = await rt.db.rpc<number[]>("lotus_social_list_exporting_tasks", { p_limit: rawLimit });
    return json(200, { ok: true, dry_run: true, would_resume: ids });
  }

  const deadlineMs = started + SOCIAL_CONFIG.canvaBudgetMs;
  const results: Array<{ task_id: number; outcome: Outcome }> = [];
  // Uma reivindicação por vez (p_limit 1). Só reivindica se couber pelo menos um intervalo de consulta
  // no orçamento; assim uma tarefa que não será tentada nunca recebe export_claimed_at nem lease.
  // A ordem vem do SQL (export_claimed_at ASC, id ASC): quem está há mais tempo sem tentativa sai na frente.
  for (let i = 0; i < rawLimit; i++) {
    if (rt.now().getTime() + SOCIAL_CONFIG.canvaPollIntervalMs > deadlineMs) break;
    const batch = await rt.db.rpc<TaskRow[]>("lotus_social_claim_exporting_tasks", {
      p_limit: 1,
      p_lease_seconds: LEASE_SECONDS,
      p_lease_owner: rt.owner,
    });
    if (!Array.isArray(batch) || batch.length === 0) break;
    const task = batch[0];
    results.push({ task_id: task.id, outcome: await resumeOne(rt, task, deadlineMs) });
  }
  return json(200, { ok: true, claimed: results.length, results });
}

export async function handleIntake(req: Request, overrides?: Partial<IntakeDeps>): Promise<Response> {
  const env = overrides?.env ?? readEnv();
  const fetchImpl = overrides?.fetch ?? fetch;
  const now = overrides?.now ?? (() => new Date());
  const sleep = overrides?.sleep ?? defaultSleep;
  const owner = overrides?.owner ?? crypto.randomUUID();

  if (req.method !== "POST") return json(405, { ok: false, error: "Método não permitido." });
  if (!isAuthorized(req, env)) return unauthorizedResponse();

  let parsed: unknown;
  try {
    parsed = await req.json();
  } catch {
    return json(400, { ok: false, error: "Corpo JSON inválido." });
  }
  if (!isPlainObject(parsed)) return json(400, { ok: false, error: "O corpo deve ser um objeto JSON." });

  const rt: Runtime = { env, db: createDb(env, fetchImpl), fetch: fetchImpl, now, sleep, owner };
  const started = now().getTime();
  const state: IntakeState = { taskId: null };
  const dryRun = parsed.dry_run === true || new URL(req.url).searchParams.get("dry_run") === "1";

  try {
    if (parsed.action === "resume_exports") return await resumeExports(rt, parsed, started);

    await loadRoutes(rt.db);
    if (dryRun) {
      const row = await loadPost(rt, parsed as IntakeBody);
      if (!row) return json(404, { ok: false, error: "Post não encontrado (ou já concluído)." });
      return json(200, { ok: true, dry_run: true, post: summarize(normalizeLotusPost(row, now())) });
    }
    return await reserveRun(rt, parsed as IntakeBody, state);
  } catch (error) {
    const mapped = mapError(error);
    if (mapped.alert && !dryRun) {
      const title = error instanceof LotusValidationError
        ? "Lotus Social: post inválido"
        : error instanceof ScheduleBlockedError
        ? "Lotus Social: reagendamento bloqueado"
        : "Lotus Social: falha no intake";
      await alertSos(rt, title, mapped.message, {
        taskId: state.taskId,
        projectId: null,
        runId: null,
      });
    }
    return json(mapped.status, { ok: false, error: mapped.message });
  }
}
