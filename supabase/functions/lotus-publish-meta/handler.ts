// lotus-publish-meta: publica Instagram e Facebook de uma tarefa (Lotus Social V8, Onda 3).
// Publica no Instagram e no Facebook pela Graph API.
//
// Entrada (POST, x-lotus-social-key): { task_id, run_id, owner, channel: "instagram"|"facebook", dry_run? }
// O conteúdo é lido do banco; o corpo só traz ids. dry_run não chama Meta nem marca nada.
//
// Fluxo: ler agendamento -> validar canal e rota -> renovar token do Instagram se vencendo
// (lease + CAS) -> criar mídia/containers e sondar até pronto (nada irreversível ainda)
// -> marcar 'publishing' (RPC) -> passo irreversível (media_publish / photos published / feed /
// video_reels finish), UMA chamada, sem retry -> confirmar.
// Resposta: { ok, marked_publishing, result | error, stage }. Quem grava o desfecho é o dispatcher
// (lotus_social_dispatch_channel_finish); o banco decide failed_before_publish x publish_uncertain
// pelo estado do canal, não por este código.

import { isAuthorized, readEnv, type LotusEnv, unauthorizedResponse } from "../_shared/lotus-social/auth.ts";
import { disabledReason } from "../_shared/lotus-social/dispatch.ts";
import { type Db, createDb } from "../_shared/lotus-social/db.ts";
import {
  fbFeedBody,
  GRAPH_FB,
  graphRequest,
  igCarouselItemParams,
  igCarouselParentParams,
  igContainerUrl,
  igReelParams,
  igSingleImageParams,
  igStoryParams,
  isNonExpiringInstagramToken,
  META_PENDING_CONTAINER_CLOCK_SKEW_MS,
  META_PENDING_CONTAINER_MAX_AGE_MS,
  META_RENEW_WITHIN_MS,
  META_VIDEO_AFTER_PREP_MIN_MS,
  META_VIDEO_CREATE_RESERVE_MS,
  META_VIDEO_POLL_RESERVE_MS,
  META_VIDEO_POLL_ATTEMPTS,
  type MetaDeps,
  MetaError,
  type PollOptions,
  pollIgContainer,
  pollUntil,
  refreshInstagramToken,
  resolveInstagramGraphBase,
} from "../_shared/lotus-social/meta.ts";
import {
  DeadlineError,
  expiredAbort,
  IRREVERSIBLE_MIN_MS,
  makeDeadline,
  MARK_PUBLISHING_RPC_MS,
  POST_MEDIA_MIN_MS,
} from "../_shared/lotus-social/deadline.ts";
import {
  assertIrreversibleWindow,
  failureResponse,
  preparatoryError,
  jsonResponse,
  loadPost,
  type DeferredState,
  type LoadedPost,
  type MediaAsset,
  markPublishing,
  parsePublishRequest,
  PublishError,
  type PublishRequest,
  type PublisherResponse,
} from "../_shared/lotus-social/publish.ts";
import { SOCIAL_CONFIG } from "../_shared/lotus-social/config.ts";

export interface PublishMetaDeps {
  env: LotusEnv;
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
  randomUUID: () => string;
}

/** Container de vídeo criado nesta rodada ou retomado da anterior (ainda sem 'publishing'). */
interface PendingContainer {
  id: string;
  createdAt: string;
}

interface PublishState {
  marked: boolean;
  pending: PendingContainer | null;
}

interface Ctx {
  meta: MetaDeps;
  token: string;
  /** Host da Graph API usado pelo Instagram (graph.facebook.com no Unified Login; graph.instagram.com no legado). */
  graphBase: string;
  /** Relógio em epoch ms (idade do container pendente). */
  now: () => number;
  /** Marca 'publishing' antes do passo irreversível. Registra em `state.marked`. */
  markPublishing: () => Promise<void>;
  state: PublishState;
}

interface Published {
  platformId: string;
  permalink: string | null;
}

function sortedAssets(assets: MediaAsset[]): MediaAsset[] {
  return [...assets].sort((a, b) => a.asset_index - b.asset_index);
}

function userTagsOf(post: LoadedPost): unknown[] {
  return Array.isArray(post.scheduler.user_tags) ? post.scheduler.user_tags : [];
}

function collaboratorsOf(post: LoadedPost): string[] {
  return Array.isArray(post.scheduler.collaborators) ? post.scheduler.collaborators : [];
}

function requireCarouselSize(assets: MediaAsset[]): void {
  if (assets.length < SOCIAL_CONFIG.carouselMin || assets.length > SOCIAL_CONFIG.carouselMax) {
    throw new PublishError("validation", "Carrossel fora do limite de 2 a 10 imagens.");
  }
}

function requireAsset(assets: MediaAsset[]): MediaAsset {
  const first = assets[0];
  if (!first?.asset_url) throw new PublishError("load", "Mídia ausente no snapshot.");
  return first;
}

// ---------- Instagram ----------

/** Container de vídeo guardado pela rodada anterior (platform_results.instagram), só com id numérico. */
function pendingContainerOf(post: LoadedPost): PendingContainer | null {
  const channel = post.scheduler.platform_results?.instagram;
  const id = channel?.pending_container_id;
  if (typeof id !== "string" || !/^\d+$/.test(id)) return null;
  const createdAt = channel?.pending_container_created_at;
  return { id, createdAt: typeof createdAt === "string" ? createdAt : "" };
}

/**
 * Reel e story de vídeo: retoma o container pendente (até 30 min) ou cria um novo, e o guarda antes de
 * sondar. Sondagem longa (45 tentativas), parando com a reserva para o passo irreversível. Nenhum retry:
 * se o prazo acabar, o id fica em `state.pending` e a próxima rodada retoma sem recriar o container.
 * Container novo só é criado com a janela mínima depois do preparo (META_VIDEO_AFTER_PREP_MIN_MS). O POST /media
 * tem teto de restante menos sondagem mínima e reserva (META_VIDEO_CREATE_RESERVE_MS), incluindo a leitura do corpo.
 */
async function startVideoContainer(
  ctx: Ctx,
  post: LoadedPost,
  igUserId: string,
  create: (meta: MetaDeps) => Promise<Record<string, unknown>>,
): Promise<string> {
  const pollVideo = (id: string) =>
    pollIgContainer(ctx.meta, id, ctx.token, ctx.graphBase, VIDEO_POLL_OPTIONS);
  const pending = pendingContainerOf(post);
  if (pending) {
    const createdMs = Date.parse(pending.createdAt);
    // Data inválida, no futuro (além da folga de relógio) ou vencida (30 min): não é retomada.
    if (
      !Number.isFinite(createdMs) ||
      createdMs > ctx.now() + META_PENDING_CONTAINER_CLOCK_SKEW_MS ||
      ctx.now() - createdMs > META_PENDING_CONTAINER_MAX_AGE_MS
    ) {
      throw new MetaError("Tempo esgotado aguardando a Meta processar a mídia.", "poll");
    }
    ctx.state.pending = pending;
    await pollVideo(pending.id);
    return pending.id;
  }
  // Sem a janela mínima depois do preparo, nada é criado (evita container órfão sem consulta).
  const left = ctx.meta.deadline ? ctx.meta.deadline.remainingMs() : Number.POSITIVE_INFINITY;
  if (left < META_VIDEO_AFTER_PREP_MIN_MS) {
    throw new DeadlineError("Prazo do publicador curto demais para criar o container de vídeo; nada criado.");
  }
  // POST /media com teto próprio: o que sobra depois dele cobre a sondagem mínima e a reserva de publicação.
  const createMeta: MetaDeps = {
    ...ctx.meta,
    deadline: ctx.meta.deadline ? ctx.meta.deadline.reserve(META_VIDEO_CREATE_RESERVE_MS) : undefined,
  };
  const created = await create(createMeta);
  const id = String(created.id);
  ctx.state.pending = { id, createdAt: new Date(ctx.now()).toISOString() };
  await pollVideo(id);
  return id;
}

const VIDEO_POLL_OPTIONS: PollOptions = {
  attempts: META_VIDEO_POLL_ATTEMPTS,
  stopBeforeDeadlineMs: META_VIDEO_POLL_RESERVE_MS,
};

/** Imagem e carrossel: a sondagem também para com a margem de publicação (nunca invade a reserva). */
const IMAGE_POLL_OPTIONS: PollOptions = { stopBeforeDeadlineMs: IRREVERSIBLE_MIN_MS };

async function publishInstagram(ctx: Ctx, post: LoadedPost, igUserId: string): Promise<Published> {
  const s = post.scheduler;
  const assets = sortedAssets(s.media_snapshot?.assets ?? []);
  const caption = s.caption ?? "";
  const { graphBase, token } = ctx;
  const url = igContainerUrl(igUserId, graphBase);
  const create = (params: Record<string, string>, meta: MetaDeps = ctx.meta) =>
    graphRequest(meta, "POST", url, token, params, { stage: "graph" });
  const poll = (id: string) => pollIgContainer(ctx.meta, id, token, graphBase, IMAGE_POLL_OPTIONS);
  let containerId: string;

  switch (s.publication_type) {
    case "imagem": {
      const first = requireAsset(assets);
      const created = await create(igSingleImageParams(first.asset_url, caption, userTagsOf(post)));
      containerId = String(created.id);
      await poll(containerId);
      break;
    }
    case "carrossel": {
      requireCarouselSize(assets);
      const childIds: string[] = [];
      for (const asset of assets) {
        const child = await create(igCarouselItemParams(asset.asset_url, asset.asset_index, userTagsOf(post)));
        childIds.push(String(child.id));
      }
      for (const id of childIds) await poll(id);
      const parent = await create(igCarouselParentParams(childIds, caption));
      containerId = String(parent.id);
      await poll(containerId);
      break;
    }
    case "reel":
    case "reel_teste": {
      const first = requireAsset(assets);
      containerId = await startVideoContainer(ctx, post, igUserId, (meta) =>
        create(
          igReelParams(
            first.asset_url,
            caption,
            collaboratorsOf(post),
            s.media_snapshot?.reel_cover_url ?? null,
            s.publication_type === "reel_teste",
          ),
          meta,
        ),
      );
      break;
    }
    case "story_imagem": {
      const first = requireAsset(assets);
      const created = await create(igStoryParams("imagem", first.asset_url));
      containerId = String(created.id);
      await poll(containerId);
      break;
    }
    case "story_video": {
      const first = requireAsset(assets);
      containerId = await startVideoContainer(ctx, post, igUserId, (meta) => create(igStoryParams("video", first.asset_url), meta));
      break;
    }
    default:
      throw new PublishError("validation", "Tipo de publicação desconhecido.");
  }

  // Passo irreversível: marca antes, uma única chamada, sem retry.
  await ctx.markPublishing();
  const published = await graphRequest(
    ctx.meta,
    "POST",
    `${graphBase}/${igUserId}/media_publish`,
    token,
    { creation_id: containerId },
    { stage: "media_publish" },
  );
  const platformId = String(published.id ?? "");
  if (!platformId) throw new MetaError("Meta publicou sem devolver ID.", "media_publish");

  // Confirmação não é condição de sucesso: a publicação já aconteceu.
  let permalink: string | null = null;
  try {
    const confirm = await graphRequest(ctx.meta, "GET", `${graphBase}/${platformId}`, token, {
      fields: "id,permalink,timestamp,media_type",
    });
    permalink = typeof confirm.permalink === "string" ? confirm.permalink : null;
  } catch {
    permalink = null;
  }
  return { platformId, permalink };
}

// ---------- Facebook ----------

async function publishFacebook(ctx: Ctx, post: LoadedPost, pageId: string): Promise<Published> {
  const s = post.scheduler;
  const assets = sortedAssets(s.media_snapshot?.assets ?? []);
  const caption = s.caption ?? "";

  switch (s.publication_type) {
    case "imagem": {
      const first = requireAsset(assets);
      await ctx.markPublishing();
      const photo = await graphRequest(
        ctx.meta,
        "POST",
        `${GRAPH_FB}/${pageId}/photos`,
        ctx.token,
        { url: first.asset_url, message: caption },
        { stage: "media_publish" },
      );
      return { platformId: String(photo.id ?? ""), permalink: null };
    }
    case "carrossel": {
      requireCarouselSize(assets);
      // Fotos não publicadas (pré-publicação); o feed é o passo irreversível.
      const mediaIds: string[] = [];
      for (const asset of assets) {
        const photo = await graphRequest(ctx.meta, "POST", `${GRAPH_FB}/${pageId}/photos`, ctx.token, {
          url: asset.asset_url,
          published: "false",
        });
        mediaIds.push(String(photo.id));
      }
      await ctx.markPublishing();
      const feed = await graphRequest(
        ctx.meta,
        "POST",
        `${GRAPH_FB}/${pageId}/feed`,
        ctx.token,
        fbFeedBody(caption, mediaIds),
        { asJson: true, stage: "media_publish" },
      );
      return { platformId: String(feed.id ?? ""), permalink: null };
    }
    case "reel": {
      const first = requireAsset(assets);
      const start = await graphRequest(ctx.meta, "POST", `${GRAPH_FB}/${pageId}/video_reels`, ctx.token, {
        upload_phase: "start",
      });
      const videoId = String(start.video_id ?? "");
      const uploadUrl = typeof start.upload_url === "string" ? start.upload_url : "";
      if (!videoId || !uploadUrl) throw new MetaError("Sessão do Reel do Facebook sem video_id ou upload_url.", "graph");
      await graphRequest(ctx.meta, "POST", uploadUrl, ctx.token, {}, {
        extraHeaders: { file_url: first.asset_url },
        stage: "graph",
      });
      // Passo irreversível: 'finish' publica o Reel.
      await ctx.markPublishing();
      await graphRequest(
        ctx.meta,
        "POST",
        `${GRAPH_FB}/${pageId}/video_reels`,
        ctx.token,
        { upload_phase: "finish", video_id: videoId, video_state: "PUBLISHED", description: caption },
        { stage: "media_publish" },
      );
      let permalink: string | null = null;
      try {
        const status = await pollUntil(
          ctx.meta,
          `${GRAPH_FB}/${videoId}`,
          ctx.token,
          { fields: "status,permalink_url" },
          (json) => typeof json.permalink_url === "string",
          () => null,
          5,
          3000,
        );
        permalink = typeof status.permalink_url === "string" ? status.permalink_url : null;
      } catch {
        permalink = null;
      }
      return { platformId: videoId, permalink };
    }
    default:
      throw new PublishError("validation", "Facebook não publica este tipo de mídia.");
  }
}

// ---------- token ----------

/**
 * Lê a credencial, renova o Instagram se a validade estiver perto (lease + CAS) e resolve o host da Graph.
 * SUAT do Instagram Unified Login não expira: não renova. Facebook (Page Access Token) não renova aqui.
 */
async function resolveToken(
  db: Db,
  deps: PublishMetaDeps,
  accountKey: string,
  platform: "instagram" | "facebook",
  meta: MetaDeps,
): Promise<{ token: string; graphBase: string }> {
  const rows = await db.rpc<
    Array<{
      r_access_token: string | null;
      r_access_token_expires_at: string | null;
      r_meta: Record<string, unknown> | null;
    }>
  >("lotus_social_get_credentials", { p_account_key: accountKey, p_platform: platform });
  const cred = rows[0];
  if (!cred?.r_access_token) throw new PublishError("token", "Credencial da Meta ausente.");
  const nowMs = deps.now().getTime();
  const expiresAt = cred.r_access_token_expires_at ? Date.parse(cred.r_access_token_expires_at) : Number.NaN;
  let token = cred.r_access_token;

  if (platform === "facebook") {
    if (Number.isFinite(expiresAt) && expiresAt <= nowMs) {
      // Facebook não tem renovação automática aqui (exige app secret, ver README): vencido é erro.
      throw new PublishError("token", "Token da Meta vencido.");
    }
    return { token, graphBase: GRAPH_FB };
  }

  if (Number.isFinite(expiresAt) && expiresAt <= nowMs) {
    throw new PublishError("token", "Token da Meta vencido.");
  }
  // Host pelo token da credencial (antes da renovação): o prefixo do token novo pode não ser reconhecível.
  const graphBase = resolveInstagramGraphBase(cred.r_meta, token);
  const nonExpiring = isNonExpiringInstagramToken(cred.r_access_token_expires_at, cred.r_meta, token);
  const due = !Number.isFinite(expiresAt) || expiresAt - nowMs <= META_RENEW_WITHIN_MS;
  if (!nonExpiring && due) {
    token = await renewInstagram(db, deps, accountKey, token, expiresAt, meta);
  }
  return { token, graphBase };
}

async function renewInstagram(
  db: Db,
  deps: PublishMetaDeps,
  accountKey: string,
  current: string,
  expiresAt: number,
  meta: MetaDeps,
): Promise<string> {
  const owner = deps.randomUUID();
  const nowMs = deps.now().getTime();
  let leased = false;
  try {
    leased = await db.rpc<boolean>("lotus_social_acquire_refresh_lease", {
      p_account_key: accountKey,
      p_platform: "instagram",
      p_owner: owner,
      p_seconds: 60,
    });
    if (!leased) return current; // outro worker renova agora: segue com o atual enquanto vale
    const fresh = await refreshInstagramToken(meta, current);
    const newExpires = new Date(nowMs + fresh.expiresInSeconds * 1000).toISOString();
    const saved = await db.rpc<boolean>("lotus_social_save_meta_token", {
      p_account_key: accountKey,
      p_platform: "instagram",
      p_expected_access_token: current,
      p_new_access_token: fresh.accessToken,
      p_new_expires_at: newExpires,
      p_owner: owner,
    });
    return saved === true ? fresh.accessToken : current;
  } catch (err) {
    if (Number.isFinite(expiresAt) && expiresAt > nowMs) return current;
    // Prazo absoluto esgotado durante a renovação: DeadlineError (nada marcado, o dispatcher adia).
    if (err instanceof DeadlineError || (meta.deadline && expiredAbort(err, meta.deadline))) {
      throw new DeadlineError("Prazo esgotado durante a renovação do token do Instagram.");
    }
    throw new PublishError("token", "Renovação do token do Instagram falhou.");
  } finally {
    if (leased) {
      await db
        .rpc("lotus_social_release_refresh_lease", {
          p_account_key: accountKey,
          p_platform: "instagram",
          p_owner: owner,
        })
        .catch(() => undefined);
    }
  }
}

// ---------- dry run ----------

function planFor(req: PublishRequest, post: LoadedPost): Record<string, unknown> {
  const s = post.scheduler;
  const assets = sortedAssets(s.media_snapshot?.assets ?? []);
  return {
    channel: req.channel,
    account_key: s.account_key,
    publication_type: s.publication_type,
    assets: assets.length,
    collaborators: collaboratorsOf(post).length,
    user_tags: userTagsOf(post).length,
    reel_cover: Boolean(s.media_snapshot?.reel_cover_url),
    caption_length: (s.caption ?? "").length,
  };
}

// ---------- handler ----------

export async function handlePublishMeta(req: Request, overrides?: Partial<PublishMetaDeps>): Promise<Response> {
  const deps: PublishMetaDeps = {
    env: overrides?.env ?? readEnv(),
    fetch: overrides?.fetch ?? fetch,
    sleep: overrides?.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    now: overrides?.now ?? (() => new Date()),
    randomUUID: overrides?.randomUUID ?? (() => crypto.randomUUID()),
  };
  if (req.method !== "POST") return jsonResponse(405, { ok: false, error: "Método não permitido." });
  if (!isAuthorized(req, deps.env)) return unauthorizedResponse();

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return jsonResponse(400, { ok: false, stage: "validation", error: "Corpo JSON inválido.", marked_publishing: false });
  }

  let publishReq: PublishRequest;
  try {
    publishReq = parsePublishRequest(body);
    if (publishReq.channel === "youtube") throw new PublishError("validation", "Canal YouTube vai ao publicador do YouTube.");
  } catch (err) {
    return jsonResponse(400, failureResponse(err, false));
  }

  // Prazo desta execução: o menor entre início + timeout_ms e o deadline_at absoluto do dispatcher.
  // Assim, atraso de entrega ou cold start não empurra o publicador além do abort HTTP do dispatcher.
  const startMs = deps.now().getTime();
  const effectiveDeadline = publishReq.deadlineAt !== null
    ? Math.min(startMs + publishReq.timeoutMs, publishReq.deadlineAt)
    : startMs + publishReq.timeoutMs;
  const deadline = makeDeadline(() => deps.now().getTime(), effectiveDeadline);
  const db = createDb(deps.env, deps.fetch, (ms) => deadline.signal(ms));
  // A RPC que marca 'publishing' tem teto próprio: sempre deixa a janela do POST de publicação.
  const markDb = createDb(deps.env, deps.fetch, (ms) => deadline.signal(Math.min(ms, MARK_PUBLISHING_RPC_MS)));
  const meta: MetaDeps = { fetch: deps.fetch, sleep: deps.sleep, deadline };
  const state: PublishState = { marked: false, pending: null };

  try {
    const post = await loadPost(db, publishReq);
    const blocked = disabledReason(post.scheduler.account_key, publishReq.channel);
    if (blocked) throw new PublishError("validation", blocked);

    if (publishReq.dryRun) {
      const response: PublisherResponse = { ok: true, dry_run: true, plan: planFor(publishReq, post), marked_publishing: false };
      return jsonResponse(200, response);
    }

    const platform = publishReq.channel;
    const accountKey = post.scheduler.account_key;
    const { token, graphBase } = await resolveToken(db, deps, accountKey, platform, meta);
    const ctx: Ctx = {
      meta,
      token,
      graphBase,
      now: () => deps.now().getTime(),
      state,
      markPublishing: async () => {
        // Passo irreversível: a janela cobre a RPC de marcação e o POST. Sem ela, nada é marcado nem enviado.
        assertIrreversibleWindow(deadline);
        await markPublishing(markDb, publishReq);
        state.marked = true;
        // O POST de publicação precisa do restante depois da RPC. Sem ele, não há POST (nada enviado).
        if (deadline.remainingMs() < POST_MEDIA_MIN_MS) {
          throw new DeadlineError("Prazo esgotado depois de marcar publishing; POST de publicação não enviado.");
        }
      },
    };

    let published: Published;
    if (platform === "instagram") {
      const igId = post.route.instagramUserId;
      if (!igId) throw new PublishError("validation", "Instagram desta conta não está configurado.");
      published = await publishInstagram(ctx, post, igId);
    } else {
      const pageId = post.route.facebookPageId;
      if (!pageId) throw new PublishError("validation", "Página do Facebook desta conta não está configurada.");
      published = await publishFacebook(ctx, post, pageId);
    }

    const response: PublisherResponse = {
      ok: true,
      marked_publishing: state.marked,
      result: { platform, platform_id: published.platformId, permalink: published.permalink },
    };
    return jsonResponse(200, response);
  } catch (err) {
    const response = failureResponse(preparatoryError(err, deadline, state.marked), state.marked);
    // Prazo antes de marcar, com container de vídeo criado ou retomado: a próxima rodada retoma esse id.
    if (response.code === "deadline" && !state.marked && state.pending) {
      const deferred: DeferredState = {
        pending_container_id: state.pending.id,
        pending_container_created_at: state.pending.createdAt,
      };
      response.deferred_state = deferred;
    }
    return jsonResponse(200, response);
  }
}
