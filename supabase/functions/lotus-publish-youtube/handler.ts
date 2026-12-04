// lotus-publish-youtube: publica o Short no YouTube de uma tarefa (Lotus Social V8, Onda 3).
// Publica no YouTube Shorts (categoria 22, público, sem notificar inscritos).
//
// Entrada (POST, x-lotus-social-key): { task_id, run_id, owner, channel: "youtube", dry_run? }
// O vídeo é lido do Storage em streaming (sem arrayBuffer/blob/text). O título e a legenda vêm do banco.
//
// Fluxo: ler agendamento -> validar Short -> token OAuth (lease + CAS quando renova)
// -> abrir sessão de upload retomável -> marcar 'publishing' antes do primeiro byte -> enviar blocos.
// Falha antes do primeiro byte é 'before'; depois é 'after' (publish_uncertain, sem retry).

import { isAuthorized, readEnv, type LotusEnv, unauthorizedResponse } from "../_shared/lotus-social/auth.ts";
import { type Db, createDb } from "../_shared/lotus-social/db.ts";
import { disabledReason } from "../_shared/lotus-social/dispatch.ts";
import {
  assertIrreversibleWindow,
  failureResponse,
  jsonResponse,
  preparatoryError,
  loadPost,
  markPublishing,
  parsePublishRequest,
  PublishError,
  type LoadedPost,
  type PublishRequest,
  type PublisherResponse,
} from "../_shared/lotus-social/publish.ts";
import { DeadlineError, makeDeadline, type Deadline } from "../_shared/lotus-social/deadline.ts";
import {
  refreshYoutubeAccessToken,
  YT_REFRESH_TIMEOUT_MS,
  uploadShort,
  youtubeMetadata,
  type YoutubeDeps,
} from "../_shared/lotus-social/youtube.ts";

export interface PublishYoutubeDeps {
  env: LotusEnv;
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
  randomUUID: () => string;
}

/** Renova antes de expirar com esta folga (access token dura ~1 h). */
const YT_TOKEN_MARGIN_MS = 5 * 60 * 1000;
const YT_LEASE_SECONDS = 60;

interface YoutubeCred {
  r_client_id: string | null;
  r_client_secret: string | null;
  r_refresh_token: string | null;
  r_access_token: string | null;
  r_access_token_expires_at: string | null;
}

/** Access token válido: reusa. Senão renova sob lease e grava com CAS no refresh_token atual. */
async function resolveYoutubeToken(
  db: Db,
  deps: PublishYoutubeDeps,
  accountKey: string,
  deadline: Deadline,
): Promise<string> {
  const rows = await db.rpc<YoutubeCred[]>("lotus_social_get_credentials", {
    p_account_key: accountKey,
    p_platform: "youtube",
  });
  const cred = rows[0];
  if (!cred?.r_client_id || !cred.r_client_secret || !cred.r_refresh_token) {
    throw new PublishError("token", "Credencial do YouTube ausente.");
  }
  const expiresAt = cred.r_access_token_expires_at ? Date.parse(cred.r_access_token_expires_at) : Number.NaN;
  const nowMs = deps.now().getTime();
  if (cred.r_access_token && Number.isFinite(expiresAt) && expiresAt - nowMs > YT_TOKEN_MARGIN_MS) {
    return cred.r_access_token;
  }

  // A renovação usa só o tempo restante (teto de YT_REFRESH_TIMEOUT_MS). Sem tempo, nem chama.
  const refreshMs = Math.min(YT_REFRESH_TIMEOUT_MS, deadline.remainingMs());
  if (refreshMs <= 0) throw new DeadlineError("Prazo esgotado antes da renovação do token do YouTube.");
  const owner = deps.randomUUID();
  const leased = await db.rpc<boolean>("lotus_social_acquire_refresh_lease", {
    p_account_key: accountKey,
    p_platform: "youtube",
    p_owner: owner,
    p_seconds: YT_LEASE_SECONDS,
  });
  if (leased !== true) throw new PublishError("token", "Renovação do token do YouTube em andamento.");
  try {
    const fresh = await refreshYoutubeAccessToken(deps.fetch, {
      clientId: cred.r_client_id,
      clientSecret: cred.r_client_secret,
      refreshToken: cred.r_refresh_token,
    }, refreshMs, deadline);
    const newExpires = new Date(nowMs + fresh.expiresInSeconds * 1000).toISOString();
    await db.rpc<boolean>("lotus_social_save_tokens", {
      p_account_key: accountKey,
      p_platform: "youtube",
      p_expected_refresh_token: cred.r_refresh_token,
      p_access_token: fresh.accessToken,
      p_refresh_token: cred.r_refresh_token,
      p_access_token_expires_at: newExpires,
      p_owner: owner,
    });
    // Se o CAS recusou, outro worker gravou primeiro; o token recém-obtido ainda é válido para este envio.
    return fresh.accessToken;
  } finally {
    await db
      .rpc("lotus_social_release_refresh_lease", { p_account_key: accountKey, p_platform: "youtube", p_owner: owner })
      .catch(() => undefined);
  }
}

/** Valida que a tarefa pede um Short e devolve o vídeo e os metadados. */
function shortInput(post: LoadedPost): { title: string; caption: string; sourcePath: string; bucket: string } {
  const s = post.scheduler;
  if (s.publish_youtube_shorts !== true) throw new PublishError("validation", "Tarefa não pede YouTube Shorts.");
  if (s.publication_type !== "reel") throw new PublishError("validation", "YouTube Shorts exige um Reel.");
  const asset = [...(s.media_snapshot?.assets ?? [])].sort((a, b) => a.asset_index - b.asset_index)[0];
  if (!asset?.storage_path || !s.media_snapshot?.bucket) throw new PublishError("load", "Vídeo do Short ausente no snapshot.");
  return {
    title: s.youtube_title ?? "",
    caption: s.caption ?? "",
    sourcePath: asset.storage_path,
    bucket: s.media_snapshot.bucket,
  };
}

export async function handlePublishYoutube(req: Request, overrides?: Partial<PublishYoutubeDeps>): Promise<Response> {
  const deps: PublishYoutubeDeps = {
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
    if (publishReq.channel !== "youtube") throw new PublishError("validation", "Este publicador só atende o YouTube.");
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
  const state = { marked: false };

  try {
    const post = await loadPost(db, publishReq);
    const blocked = disabledReason(post.scheduler.account_key, "youtube");
    if (blocked) throw new PublishError("validation", blocked);

    const input = shortInput(post);
    const metadata = youtubeMetadata(input.title, input.caption);

    if (publishReq.dryRun) {
      const response: PublisherResponse = {
        ok: true,
        dry_run: true,
        plan: { channel: "youtube", title_length: input.title.trim().length, caption_length: input.caption.length },
        marked_publishing: false,
      };
      return jsonResponse(200, response);
    }

    const accessToken = await resolveYoutubeToken(db, deps, post.scheduler.account_key, deadline);
    const sourceUrl = db.publicUrl(input.bucket, input.sourcePath);
    const youtubeDeps: YoutubeDeps = {
      fetch: deps.fetch,
      sleep: deps.sleep,
      now: () => deps.now().getTime(),
      deadlineMs: deadline.deadlineMs,
      timeoutSignal: (ms) => deadline.signal(ms),
    };

    const uploaded = await uploadShort(youtubeDeps, {
      accessToken,
      sourceUrl,
      metadata,
      beforeFirstByte: async () => {
        assertIrreversibleWindow(deadline);
        await markPublishing(db, publishReq);
        state.marked = true;
      },
    });

    const response: PublisherResponse = {
      ok: true,
      marked_publishing: state.marked,
      result: { platform: "youtube", platform_id: uploaded.videoId, permalink: uploaded.permalink },
    };
    return jsonResponse(200, response);
  } catch (err) {
    return jsonResponse(200, failureResponse(preparatoryError(err, deadline, state.marked), state.marked));
  }
}
