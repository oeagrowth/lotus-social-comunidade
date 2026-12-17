// Meta Graph API (Instagram e Facebook) para o Lotus Social V8, Onda 3.
// Cliente da Graph API da Meta (v25.0).
//
// Regras:
// - token vai no header Authorization (nunca na URL, exceto o refresh do Instagram, que a API exige);
// - erros não carregam token: a mensagem passa por sanitize();
// - media_publish e os uploads de publicação NÃO têm retry automático (zero retry);
// - o chamador marca 'publishing' ANTES de cada passo irreversível (ctx.markPublishing).

import {
  type Deadline,
  DeadlineError,
  IRREVERSIBLE_MIN_MS,
  isAbortLikeError,
  isDeadlineAbort,
  type SignalInfo,
} from "./deadline.ts";

export const GRAPH_IG = "https://graph.instagram.com/v25.0";
export const GRAPH_FB = "https://graph.facebook.com/v25.0";
/** Prazo por chamada à Graph API da Meta. */
export const META_REQUEST_TIMEOUT_MS = 30_000;
export const META_POLL_ATTEMPTS = 20;
export const META_POLL_INTERVAL_MS = 3000;
/** Reel e story de vídeo: a Meta pode levar mais de 60 s para processar o vídeo. */
export const META_VIDEO_POLL_ATTEMPTS = 45;
/** Container de vídeo guardado para retomada: passado disso, não é reaproveitado (falha limpa). */
export const META_PENDING_CONTAINER_MAX_AGE_MS = 30 * 60 * 1000;
/** Folga para relógio desalinhado: data de criação do container até este tanto à frente de agora é aceita. */
export const META_PENDING_CONTAINER_CLOCK_SKEW_MS = 60 * 1000;
/** Reserva da sondagem de vídeo: a última consulta e a espera terminam antes disso (margem de publicação). */
export const META_VIDEO_POLL_RESERVE_MS = IRREVERSIBLE_MIN_MS + 3_000;
/** Tempo mínimo para uma consulta de vídeo (GET com corpo e pequena espera) depois da reserva. */
export const META_VIDEO_MIN_POLL_MS = 3_000;
/** Margem de preparo (agendamento, credencial, host). Entra UMA vez, na janela mínima do dispatcher. */
export const META_VIDEO_PREP_MS = 5_000;
/** Tempo mínimo para o POST /media criar o container (abaixo disso, nem começa). */
export const META_VIDEO_CREATE_MIN_MS = 2_000;
/**
 * Teto do POST /media (inclui a leitura do corpo): o restante menos a sondagem mínima e a reserva de
 * publicação. Assim a criação nunca invade a sondagem nem a reserva.
 */
export const META_VIDEO_CREATE_RESERVE_MS = META_VIDEO_MIN_POLL_MS + META_VIDEO_POLL_RESERVE_MS;
/**
 * Checagem do publicador ANTES de criar, já depois do preparo: criação mínima + sondagem mínima + reserva.
 * O preparo real não entra aqui (ele já foi descontado do prazo que o publicador recebe).
 */
export const META_VIDEO_AFTER_PREP_MIN_MS = META_VIDEO_CREATE_MIN_MS + META_VIDEO_CREATE_RESERVE_MS;
/**
 * Janela mínima do dispatcher (timeout_ms do publicador) para Reel/story de vídeo: preparo + o mínimo
 * depois do preparo. Com isso, o preparo real (>0 ms, até o da margem) não faz a checagem adiar em loop.
 */
export const META_VIDEO_DISPATCH_MIN_MS = META_VIDEO_PREP_MS + META_VIDEO_AFTER_PREP_MIN_MS;
/** Renovação preventiva: token com menos de 10 dias de validade é renovado. */
export const META_RENEW_WITHIN_MS = 10 * 24 * 60 * 60 * 1000;


export type MetaStage = "graph" | "poll" | "media_publish" | "token" | "validation";

export class MetaError extends Error {
  override readonly name = "MetaError";
  readonly stage: MetaStage;
  constructor(message: string, stage: MetaStage = "graph") {
    super(sanitizeMessage(message));
    this.stage = stage;
  }
}

/** Remove qualquer token que tenha aparecido em texto de erro e limita o tamanho. */
export function sanitizeMessage(text: string): string {
  return text
    .replace(/(access_token=|token=|Bearer\s+)[^&\s"',]+/gi, "$1[redacted]")
    .slice(0, 300);
}

export interface MetaDeps {
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  /** Prazo da execução: cada chamada usa min(META_REQUEST_TIMEOUT_MS, restante). Ausente = sem prazo extra. */
  deadline?: Deadline;
}

/** Chamada à Graph API. Lança MetaError sem expor a URL com token. */
export async function graphRequest(
  deps: MetaDeps,
  method: "GET" | "POST",
  url: string,
  token: string,
  params: Record<string, unknown> = {},
  options: { asJson?: boolean; extraHeaders?: Record<string, string>; body?: BodyInit; stage?: MetaStage } = {},
): Promise<Record<string, unknown>> {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, ...options.extraHeaders };
  const asStrings = Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)]));
  let target = url;
  let init: RequestInit;
  if (method === "GET") {
    const u = new URL(url);
    for (const [k, v] of Object.entries(asStrings)) u.searchParams.set(k, v);
    target = u.href;
    init = { method, headers };
  } else if (options.body !== undefined) {
    init = { method, headers, body: options.body };
  } else if (options.asJson) {
    init = { method, headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(params) };
  } else {
    init = {
      method,
      headers: { ...headers, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(asStrings).toString(),
    };
  }
  const stage = options.stage ?? "graph";
  // Sem tempo restante, a chamada nem começa (o erro sai antes do fetch).
  let info: SignalInfo | null = null;
  try {
    info = deps.deadline ? deps.deadline.signalInfo(META_REQUEST_TIMEOUT_MS) : null;
  } catch (err) {
    // Mantém DeadlineError (não vira MetaError): o publicador responde code 'deadline' e o dispatcher adia.
    if (err instanceof DeadlineError) throw new DeadlineError("Prazo do publicador esgotado antes da chamada à Meta.");
    throw err;
  }
  const signal = info ? info.signal : AbortSignal.timeout(META_REQUEST_TIMEOUT_MS);
  let res: Response;
  try {
    res = await deps.fetch(target, { ...init, signal });
  } catch (err) {
    // Abort pelo prazo absoluto em voo: DeadlineError (antes de marcar, dispatcher adia; depois, sem code).
    if (deps.deadline && info && isDeadlineAbort(err, deps.deadline, info)) {
      throw new DeadlineError("Prazo do publicador esgotado durante a chamada à Meta.");
    }
    throw new MetaError("Falha de rede ao falar com a Meta.", stage);
  }
  // Leitura do corpo também pode ser abortada (pelo prazo absoluto em voo): não engolir o aborto.
  let text = "";
  try {
    text = await res.text();
  } catch (err) {
    if (deps.deadline && info && isDeadlineAbort(err, deps.deadline, info)) {
      throw new DeadlineError("Prazo do publicador esgotado ao ler resposta da Meta.");
    }
    if (isAbortLikeError(err)) throw new MetaError("Falha de rede ao ler resposta da Meta.", stage);
    text = "";
  }
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = null;
  }
  const error = json?.error as { message?: unknown } | undefined;
  if (!res.ok || error) {
    const detail = typeof error?.message === "string" ? error.message : `HTTP ${res.status}`;
    throw new MetaError(`Meta recusou a chamada: ${detail}`, stage);
  }
  return json ?? {};
}

/** Opções da sondagem do container (padrões: 20 tentativas de 3 s, sem parada antecipada). */
export interface PollOptions {
  attempts?: number;
  intervalMs?: number;
  /**
   * Com prazo absoluto, para antes de cada consulta e cada espera quando o restante for menor ou igual
   * a este valor (lança DeadlineError). Garante margem para o passo irreversível depois da sondagem.
   */
  stopBeforeDeadlineMs?: number;
}

/**
 * Sondagem: chama a URL até `done`, falha em `failed` e desiste após `attempts`.
 * Com `stopBeforeDeadlineMs` e prazo absoluto, a sondagem usa o prazo reduzido pela reserva: cada GET
 * (inclusive a leitura do corpo) e cada espera ficam dentro do restante ANTES da reserva. Um GET que
 * estoura essa fatia vira DeadlineError (o chamador adia com o container guardado), nunca invade a margem.
 */
export async function pollUntil(
  deps: MetaDeps,
  url: string,
  token: string,
  params: Record<string, string>,
  done: (json: Record<string, unknown>) => boolean,
  failed: (json: Record<string, unknown>) => string | null,
  attempts = META_POLL_ATTEMPTS,
  intervalMs = META_POLL_INTERVAL_MS,
  stopBeforeDeadlineMs?: number,
): Promise<Record<string, unknown>> {
  const pollDeps: MetaDeps =
    stopBeforeDeadlineMs !== undefined && deps.deadline
      ? { ...deps, deadline: deps.deadline.reserve(stopBeforeDeadlineMs) }
      : deps;
  const left = (): number => (pollDeps.deadline ? pollDeps.deadline.remainingMs() : Number.POSITIVE_INFINITY);
  for (let i = 0; i < attempts; i++) {
    // Sem fatia restante antes da reserva, a consulta nem começa.
    if (pollDeps.deadline && left() <= 0) {
      throw new DeadlineError("Prazo do publicador perto demais para aguardar a Meta; nada publicado.");
    }
    const json = await graphRequest(pollDeps, "GET", url, token, params, { stage: "poll" });
    if (done(json)) return json;
    const reason = failed(json);
    if (reason) throw new MetaError(reason, "poll");
    if (i < attempts - 1) {
      // Espera limitada à fatia restante: se não couber, a próxima consulta já falha antes de sair.
      const wait = pollDeps.deadline ? Math.min(intervalMs, Math.max(0, left())) : intervalMs;
      await deps.sleep(wait);
    }
  }
  throw new MetaError("Tempo esgotado aguardando a Meta processar a mídia.", "poll");
}

// ---------- Instagram ----------

/** Corpo do container de imagem única (paridade V7). */
export function igSingleImageParams(imageUrl: string, caption: string, userTags: unknown[]): Record<string, string> {
  const params: Record<string, string> = { image_url: imageUrl, caption };
  if (userTags.length) params.user_tags = JSON.stringify(userTags);
  return params;
}

/** Item de carrossel. As marcações vão só na primeira imagem (asset_index 0), como na V7. */
export function igCarouselItemParams(imageUrl: string, assetIndex: number, userTags: unknown[]): Record<string, string> {
  const params: Record<string, string> = { image_url: imageUrl, is_carousel_item: "true" };
  if (assetIndex === 0 && userTags.length) params.user_tags = JSON.stringify(userTags);
  return params;
}

export function igCarouselParentParams(childIds: string[], caption: string): Record<string, string> {
  return { media_type: "CAROUSEL", children: childIds.join(","), caption };
}

/** Reel: vídeo, legenda, feed, colaboradores (se a conta permitir) e capa opcional. */
export function igReelParams(
  videoUrl: string,
  caption: string,
  collaborators: string[],
  coverUrl: string | null,
  trial = false,
): Record<string, string> {
  const params: Record<string, string> = { media_type: "REELS", video_url: videoUrl, caption };
  if (trial) params.trial_params = JSON.stringify({ graduation_strategy: "MANUAL" });
  else params.share_to_feed = "true";
  if (collaborators.length) params.collaborators = JSON.stringify(collaborators);
  if (coverUrl) params.cover_url = coverUrl;
  return params;
}

/** Story: sem legenda e sem colaboradores (paridade V7). */
export function igStoryParams(kind: "imagem" | "video", mediaUrl: string): Record<string, string> {
  return kind === "video"
    ? { media_type: "STORIES", video_url: mediaUrl }
    : { media_type: "STORIES", image_url: mediaUrl };
}

/**
 * Host de Graph para o Instagram. Precedência:
 * 1) prefixo reconhecido manda no host: `EAA...` (SUAT) -> GRAPH_FB; `IG...` (legado) -> GRAPH_IG;
 * 2) prefixo desconhecido: `meta.graph_host` só é usado se estiver na allowlist (GRAPH_FB ou GRAPH_IG);
 *    qualquer outro host é ignorado (o Bearer nunca vai para URL arbitrária);
 * 3) sem prefixo reconhecido nem host válido: `system_user_unified_login` -> GRAPH_FB; o resto -> GRAPH_IG.
 */
export function resolveInstagramGraphBase(meta: Record<string, unknown> | null | undefined, token: string): string {
  if (token.startsWith("EAA")) return GRAPH_FB;
  if (token.startsWith("IG")) return GRAPH_IG;
  const host = meta?.graph_host;
  if (host === GRAPH_FB || host === GRAPH_IG) return host;
  if (meta?.token_type === "system_user_unified_login") return GRAPH_FB;
  return GRAPH_IG;
}

/**
 * Token do Instagram sem validade (SUAT do Unified Login): não há renovação.
 * True só quando não há `expires_at`, o token não é legado `IG...` e é SUAT
 * (por prefixo `EAA...` ou `meta.token_type = system_user_unified_login`).
 */
export function isNonExpiringInstagramToken(
  expiresAtIso: string | null,
  meta: Record<string, unknown> | null | undefined,
  token: string,
): boolean {
  if (expiresAtIso || token.startsWith("IG")) return false;
  return token.startsWith("EAA") || meta?.token_type === "system_user_unified_login";
}

export function igContainerUrl(igUserId: string, graphBase: string = GRAPH_IG): string {
  return `${graphBase}/${igUserId}/media`;
}

/** Polling do container: FINISHED pronto; ERROR/EXPIRED falha (ver V7 seção 15). */
export function pollIgContainer(
  deps: MetaDeps,
  containerId: string,
  token: string,
  graphBase: string = GRAPH_IG,
  options: PollOptions = {},
): Promise<Record<string, unknown>> {
  return pollUntil(
    deps,
    `${graphBase}/${containerId}`,
    token,
    { fields: "id,status_code,status" },
    (json) => json.status_code === "FINISHED",
    (json) =>
      json.status_code === "ERROR" || json.status_code === "EXPIRED"
        ? `Container do Instagram com status ${String(json.status_code)}.`
        : null,
    options.attempts ?? META_POLL_ATTEMPTS,
    options.intervalMs ?? META_POLL_INTERVAL_MS,
    options.stopBeforeDeadlineMs,
  );
}

/**
 * Renova o token do Instagram (60 dias). Usa o endpoint oficial de refresh do Instagram.
 * Retorna o novo token e a validade em segundos.
 */
export async function refreshInstagramToken(
  deps: MetaDeps,
  currentToken: string,
): Promise<{ accessToken: string; expiresInSeconds: number }> {
  const json = await graphRequest(
    deps,
    "GET",
    `${GRAPH_IG}/refresh_access_token`,
    currentToken,
    { grant_type: "ig_refresh_token" },
    { stage: "token" },
  );
  const accessToken = json.access_token;
  const expiresIn = json.expires_in;
  if (typeof accessToken !== "string" || typeof expiresIn !== "number") {
    throw new MetaError("Resposta de renovação do Instagram sem token válido.", "token");
  }
  return { accessToken, expiresInSeconds: expiresIn };
}

// ---------- Facebook ----------

/** Corpo do feed com várias fotos (paridade V7: JSON com attached_media). */
export function fbFeedBody(caption: string, mediaFbids: string[]): Record<string, unknown> {
  return { message: caption, attached_media: mediaFbids.map((id) => ({ media_fbid: id })) };
}
