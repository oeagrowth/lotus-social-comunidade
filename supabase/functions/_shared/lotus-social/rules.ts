// Regras de negócio do Lotus Social: valida e normaliza um post de public.lotus_posts.
// Funções puras: sem rede, sem banco, sem relógio global (now é injetado).

import {
  type ChannelKey,
  routeForAccount,
  SOCIAL_CONFIG,
} from "./config.ts";

export class LotusValidationError extends Error {
  override readonly name = "LotusValidationError";
}

export class ScheduleBlockedError extends Error {
  override readonly name = "ScheduleBlockedError";
  readonly channels: string[];
  constructor(channels: string[]) {
    super(
      "Há canal em publicação (" + channels.join(", ") + "). O reagendamento foi bloqueado " +
        "até conferir a rede social, para não publicar em duplicidade.",
    );
    this.channels = channels;
  }
}

export type PublicationType =
  | "imagem"
  | "reel"
  | "reel_teste"
  | "carrossel"
  | "story_imagem"
  | "story_video";

export interface UserTag {
  username: string;
  x: number;
  y: number;
}

export interface NormalizedPost {
  taskId: number;
  taskTitle: string;
  taskUrl: string;
  projectId: number;
  accountKey: string;
  accountLabel: string;
  instagramUsername: string;
  scheduledColumnId: number;
  completedColumnId: number;
  scheduledAt: string; // ISO UTC com sufixo Z
  publicationType: PublicationType;
  publishYoutubeShorts: boolean;
  youtubeTitle: string | null;
  requiredChannels: ChannelKey[];
  contentFingerprint: string;
  repostNumber: number | null;
  canvaUrl: string;
  canvaDesignId: string;
  canvaPages: number[];
  /** URLs https das mídias quando não há Canva. */
  mediaUrls: string[];
  reelCoverPage: number | null;
  caption: string;
  usernames: string[];
  userTags: UserTag[];
  collaborators: string[];
}

/** Linha de public.lotus_posts (o que o intake lê do banco). */
export interface LotusPostRow {
  id: number;
  account_key: string;
  title: string | null;
  caption: string | null;
  publication_type: string;
  scheduled_at: string;
  canva_url: string | null;
  canva_pages: number[] | null;
  reel_cover_page: number | null;
  media_urls: string[] | null;
  youtube_title: string | null;
  collaborators: string[] | null;
}

export function normalizeFieldName(value: unknown): string {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .trim()
    .toLowerCase();
}

export function cleanHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p\s*>/gi, "\n\n")
    .replace(/<\/div\s*>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\r/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const TYPE_ALIASES: Readonly<Record<string, PublicationType>> = {
  imagem: "imagem",
  image: "imagem",
  foto: "imagem",
  reel: "reel",
  "reel de teste": "reel_teste",
  reel_teste: "reel_teste",
  reels: "reel",
  video: "reel",
  carrossel: "carrossel",
  carousel: "carrossel",
  "story imagem": "story_imagem",
  "story image": "story_imagem",
  "story foto": "story_imagem",
  "story video": "story_video",
  story_imagem: "story_imagem",
  story_video: "story_video",
  "stories video": "story_video",
};

const STORY_TYPES: readonly PublicationType[] = ["story_imagem", "story_video"];
const VIDEO_TYPES: readonly PublicationType[] = ["reel", "story_video"];

/** FNV-1a 32 bits, igual à V7 para manter a mesma impressão digital. */
export function fingerprint(source: string): string {
  let hash = 2166136261;
  for (let i = 0; i < source.length; i++) {
    hash ^= source.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

/** Converte data + HH:mm de São Paulo para ISO UTC (sufixo Z). */
export function scheduledAtFromSaoPaulo(datePart: string, time: string, now: Date): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(datePart)) {
    throw new LotusValidationError("Data ou horário inválido. Use HH:mm.");
  }
  const match = time.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) throw new LotusValidationError("Data ou horário inválido. Use HH:mm.");
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) {
    throw new LotusValidationError("Horário inválido. Use HH:mm, por exemplo 14:30.");
  }
  const [year, month, day] = datePart.split("-").map(Number);
  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (
    calendar.getUTCFullYear() !== year ||
    calendar.getUTCMonth() !== month - 1 ||
    calendar.getUTCDate() !== day
  ) {
    throw new LotusValidationError("Data de publicação inexistente: " + datePart + ".");
  }
  const hh = String(hours).padStart(2, "0");
  const mm = String(minutes).padStart(2, "0");
  const date = new Date(`${datePart}T${hh}:${mm}:00${SOCIAL_CONFIG.scheduleOffset}`);
  if (Number.isNaN(date.getTime())) {
    throw new LotusValidationError("Não foi possível interpretar a data de publicação.");
  }
  if (date.getTime() < now.getTime() - SOCIAL_CONFIG.pastScheduleToleranceMs) {
    throw new LotusValidationError("A data de publicação está há mais de 24 horas no passado.");
  }
  return date.toISOString();
}

/** Páginas do Canva: "3", "1,2,3", "1-5". Intervalo máximo de 50. */
export function parseCanvaPages(raw: string): number[] {
  const pages: number[] = [];
  for (const token of raw.split(/[,;\s]+/).filter(Boolean)) {
    const range = token.match(/^(\d+)\s*-\s*(\d+)$/);
    if (range) {
      const start = Number(range[1]);
      const end = Number(range[2]);
      if (end < start || end - start > SOCIAL_CONFIG.pageRangeMax) {
        throw new LotusValidationError("Intervalo de páginas inválido: " + token + ".");
      }
      for (let value = start; value <= end; value++) pages.push(value);
    } else if (/^\d+$/.test(token)) {
      pages.push(Number(token));
    } else {
      throw new LotusValidationError("Páginas do Canva inválidas. Use 3, 1,2,3 ou 1-5.");
    }
  }
  const unique = [...new Set(pages)].filter((value) => Number.isInteger(value) && value > 0);
  return unique;
}

export function parseUsernames(raw: unknown): string[] {
  const text = Array.isArray(raw) ? raw.join(",") : String(raw ?? "");
  return [
    ...new Set(
      text
        .split(/[,;\s]+/)
        .map((value) => value.trim().replace(/^@/, ""))
        .filter(Boolean),
    ),
  ];
}

const HTTPS_URL_RE = /^https:\/\/[^\s]+$/i;

/**
 * Valida e normaliza um post de public.lotus_posts. Lança LotusValidationError com
 * mensagem em português, pronta para o alerta. Imagens: Canva OU media_urls.
 */
export function normalizeLotusPost(row: LotusPostRow, now: Date = new Date()): NormalizedPost {
  const taskId = Number(row.id);
  if (!Number.isSafeInteger(taskId)) throw new LotusValidationError("Post sem id.");

  const route = routeForAccount(row.account_key);
  if (!route) {
    throw new LotusValidationError("A conta " + row.account_key + " não existe ou está inativa em lotus_accounts.");
  }
  const projectId = route.projectId;

  const publicationType = TYPE_ALIASES[normalizeFieldName(row.publication_type)];
  if (!publicationType) {
    throw new LotusValidationError("Tipo de publicação deve ser imagem, carrossel, reel, reel_teste, story_imagem ou story_video.");
  }
  const isStory = STORY_TYPES.includes(publicationType);
  const isTrialReel = publicationType === "reel_teste";

  const caption = (row.caption ?? "").trim();
  if (!isStory && !caption) throw new LotusValidationError("O post precisa de legenda.");
  if (caption.length > SOCIAL_CONFIG.captionMaxLength) {
    throw new LotusValidationError(
      "A legenda tem " + caption.length + " caracteres. O limite é " + SOCIAL_CONFIG.captionMaxLength + ".",
    );
  }

  const youtubeTitle = row.youtube_title ? row.youtube_title.replace(/\s+/g, " ").trim() || null : null;
  if (isTrialReel && youtubeTitle) {
    throw new LotusValidationError("Reel de teste é exclusivo do Instagram. Remova o título do YouTube Shorts.");
  }
  const publishYoutubeShorts = youtubeTitle !== null && publicationType === "reel" && route.youtubeShorts;
  if (youtubeTitle && youtubeTitle.length > SOCIAL_CONFIG.youtubeTitleMaxLength) {
    throw new LotusValidationError(
      "O título do Short tem " + youtubeTitle.length + " caracteres. O limite do YouTube é " +
        SOCIAL_CONFIG.youtubeTitleMaxLength + ".",
    );
  }

  const scheduled = new Date(row.scheduled_at);
  if (Number.isNaN(scheduled.getTime())) throw new LotusValidationError("Data de publicação inválida.");
  if (scheduled.getTime() < now.getTime() - SOCIAL_CONFIG.pastScheduleToleranceMs) {
    throw new LotusValidationError("A data de publicação já passou há mais de 24 h.");
  }
  const scheduledAt = scheduled.toISOString();

  const canvaUrl = (row.canva_url ?? "").trim();
  const mediaUrls = (row.media_urls ?? []).map((u) => String(u).trim()).filter(Boolean);
  let canvaDesignId = "";
  let canvaPages: number[] = [];
  let count: number;
  if (canvaUrl) {
    const designMatch = canvaUrl.match(/\/design\/([^/?#]+)/i);
    if (!designMatch) throw new LotusValidationError("O link do Canva não parece ser um link de design válido.");
    canvaDesignId = designMatch[1];
    canvaPages = (row.canva_pages ?? []).filter((p) => Number.isInteger(p) && p > 0);
    count = canvaPages.length;
  } else {
    if (mediaUrls.length === 0) throw new LotusValidationError("Informe o link do Canva ou as URLs das mídias.");
    for (const url of mediaUrls) {
      if (!HTTPS_URL_RE.test(url)) throw new LotusValidationError("As URLs das mídias precisam começar com https://.");
    }
    count = mediaUrls.length;
  }
  if (publicationType !== "carrossel" && count !== 1) {
    throw new LotusValidationError("Imagem, Reel e Stories aceitam exatamente uma mídia (ou página do Canva).");
  }
  if (publicationType === "carrossel" && (count < SOCIAL_CONFIG.carouselMin || count > SOCIAL_CONFIG.carouselMax)) {
    throw new LotusValidationError(
      "Carrossel aceita de " + SOCIAL_CONFIG.carouselMin + " a " + SOCIAL_CONFIG.carouselMax + " mídias.",
    );
  }

  let reelCoverPage: number | null = null;
  if (row.reel_cover_page !== null && row.reel_cover_page !== undefined) {
    if ((publicationType !== "reel" && !isTrialReel) || !canvaUrl) {
      throw new LotusValidationError("Capa do Reel só vale para Reel feito no Canva.");
    }
    if (!route.reelCover) throw new LotusValidationError(route.accountLabel + " não aceita capa personalizada de Reel.");
    if (!Number.isInteger(row.reel_cover_page) || row.reel_cover_page < 1) {
      throw new LotusValidationError("A página da capa do Reel deve ser um número maior que zero.");
    }
    reelCoverPage = row.reel_cover_page;
  }

  const allUsernames = parseUsernames((row.collaborators ?? []).join(","));
  const usernames = allUsernames.slice(0, SOCIAL_CONFIG.userTagsMax);
  let collaborators: string[] = [];
  let userTags: UserTag[] = [];
  if (route.collaborators) {
    if (allUsernames.length > SOCIAL_CONFIG.collaboratorsMax) {
      throw new LotusValidationError(
        "O Instagram aceita no máximo " + SOCIAL_CONFIG.collaboratorsMax + " colaboradores por post.",
      );
    }
    collaborators = isStory ? [] : usernames.slice(0, SOCIAL_CONFIG.collaboratorsMax);
  } else if (!isStory) {
    userTags = usernames.map((username, index) => ({
      username,
      x: Number((0.15 + (index % 4) * 0.23).toFixed(2)),
      y: Number((0.2 + Math.floor(index / 4) * 0.15).toFixed(2)),
    }));
  }

  if (isStory && !route.feedChannels.includes("instagram")) {
    throw new LotusValidationError("Stories só vão para o Instagram, e " + route.accountLabel + " não tem Instagram ativo.");
  }
  if (isTrialReel && !route.feedChannels.includes("instagram")) {
    throw new LotusValidationError(route.accountLabel + " não tem Instagram ativo para publicar Reel de teste.");
  }
  const requiredChannels: ChannelKey[] = isStory || isTrialReel ? ["instagram"] : [...route.feedChannels];
  if (publishYoutubeShorts) requiredChannels.push("youtube");
  if (requiredChannels.length === 0) throw new LotusValidationError(route.accountLabel + " não tem nenhuma rede ativa.");

  const contentFingerprint = fingerprint(
    JSON.stringify({
      publicationType,
      canvaUrl,
      pages: canvaPages,
      mediaUrls,
      reelCoverPage,
      caption,
      youtubeTitle,
      usernames,
      publishYoutubeShorts,
    }),
  );

  return {
    taskId,
    taskTitle: row.title || "Post " + taskId,
    taskUrl: "",
    projectId,
    accountKey: route.accountKey,
    accountLabel: route.accountLabel,
    instagramUsername: route.instagramUsername,
    scheduledColumnId: 0,
    completedColumnId: 0,
    scheduledAt,
    publicationType,
    publishYoutubeShorts,
    youtubeTitle,
    requiredChannels,
    contentFingerprint,
    repostNumber: null,
    canvaUrl,
    canvaDesignId,
    canvaPages,
    mediaUrls,
    reelCoverPage,
    caption,
    usernames,
    userTags,
    collaborators,
  };
}

export type PlatformResult = {
  status?: string;
  external_id?: string;
  permalink?: string | null;
  published_at?: string;
  [key: string]: unknown;
};

export interface PreviousScheduler {
  repost_number?: number | null;
  platform_results?: Record<string, PlatformResult>;
  status?: string;
  [key: string]: unknown;
}

export interface ReschedulePlan {
  /** Resultados a manter (vazio quando o conteúdo mudou ou há [REPOST] novo). */
  platformResults: Record<string, PlatformResult>;
  /** true quando um [REPOST] novo exige publicar de novo em todos os canais. */
  forceRepost: boolean;
  keptChannels: string[];
  /** repost_number gravado: o [REPOST] do texto ou, sem ele, o último usado. */
  repostNumber: number | null;
}

/**
 * Decide o que sobrevive a um reagendamento (paridade com a V7).
 * - Canal 'publishing' bloqueia o reagendamento (ScheduleBlockedError), sempre.
 * - repost_number = [REPOST] do texto ?? último repost_number gravado.
 * - forceRepost = [REPOST] informado e diferente do último gravado.
 * - Mantém platform_results só se !forceRepost e o content_fingerprint for igual.
 */
export function planReschedule(previous: PreviousScheduler | undefined, post: NormalizedPost): ReschedulePlan {
  const previousResults = previous?.platform_results ?? {};
  const publishing = Object.entries(previousResults)
    .filter(([, value]) => value?.status === "publishing")
    .map(([key]) => key)
    .sort();
  if (publishing.length) throw new ScheduleBlockedError(publishing);

  const previousRepost = previous?.repost_number ?? null;
  const forceRepost = post.repostNumber !== null && post.repostNumber !== previousRepost;
  const repostNumber = post.repostNumber ?? previousRepost;

  if (forceRepost || previous?.content_fingerprint !== post.contentFingerprint) {
    return { platformResults: {}, forceRepost, keptChannels: [], repostNumber };
  }

  const platformResults: Record<string, PlatformResult> = {};
  for (const [channel, result] of Object.entries(previousResults)) {
    if (result?.status === "published") platformResults[channel] = result;
  }
  return {
    platformResults,
    forceRepost: false,
    keptChannels: Object.keys(platformResults).sort(),
    repostNumber,
  };
}
