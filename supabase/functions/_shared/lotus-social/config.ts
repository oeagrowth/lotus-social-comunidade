// Configuração do Lotus Social (comunidade).
// As contas vêm da tabela public.lotus_accounts, carregada por loadRoutes(db) no início de
// cada execução. Nenhum segredo aqui: tokens ficam no Vault.

import type { Db } from "./db.ts";

export type ChannelKey =
  | "instagram"
  | "facebook"
  | "linkedin_company"
  | "linkedin_personal"
  | "youtube";

export type AccountKey = string;

export interface LotusSocialRoute {
  /** lotus_accounts.id (gravado como project_id no agendamento). */
  projectId: number;
  accountKey: AccountKey;
  accountLabel: string;
  instagramUsername: string;
  instagramUserId: string | null;
  facebookPageId: string | null;
  /** Sem quadro de colunas na versão comunidade; mantidos em 0 pela compatibilidade com a V8. */
  scheduledColumnId: number;
  completedColumnId: number;
  feedChannels: ChannelKey[];
  youtubeShorts: boolean;
  reelCover: boolean;
  collaborators: boolean;
}

interface AccountRow {
  id: number;
  account_key: string;
  label: string | null;
  instagram_username: string | null;
  instagram_user_id: string | null;
  facebook_page_id: string | null;
  feed_channels: string[] | null;
  youtube_shorts: boolean;
  reel_cover: boolean;
  collaborators_enabled: boolean;
}

/** Canais de feed com publicador. LinkedIn entra quando houver lotus-publish-linkedin. */
const FEED: readonly ChannelKey[] = ["instagram", "facebook"];

let ROUTES: Readonly<Record<number, LotusSocialRoute>> = Object.freeze({});

export function routeFromRow(row: AccountRow): LotusSocialRoute {
  return Object.freeze({
    projectId: row.id,
    accountKey: row.account_key,
    accountLabel: row.label || row.account_key,
    instagramUsername: row.instagram_username ?? "",
    instagramUserId: row.instagram_user_id,
    facebookPageId: row.facebook_page_id,
    scheduledColumnId: 0,
    completedColumnId: 0,
    feedChannels: (row.feed_channels ?? []).filter((c): c is ChannelKey => FEED.includes(c as ChannelKey)),
    youtubeShorts: row.youtube_shorts,
    reelCover: row.reel_cover,
    collaborators: row.collaborators_enabled,
  });
}

/** Troca as rotas em memória (usado por loadRoutes e pelos testes). */
export function setRoutes(routes: LotusSocialRoute[]): void {
  ROUTES = Object.freeze(Object.fromEntries(routes.map((r) => [r.projectId, r])));
}

/** Carrega as contas ativas. Chamar uma vez no início de cada execução, antes de routeForProject. */
export async function loadRoutes(db: Db): Promise<void> {
  const rows = await db.select<AccountRow>(
    "lotus_accounts",
    "select=id,account_key,label,instagram_username,instagram_user_id,facebook_page_id," +
      "feed_channels,youtube_shorts,reel_cover,collaborators_enabled&active=is.true",
  );
  setRoutes(rows.map(routeFromRow));
}

export function routeForProject(projectId: number): LotusSocialRoute | null {
  return ROUTES[projectId] ?? null;
}

export function routeForAccount(accountKey: string): LotusSocialRoute | null {
  return Object.values(ROUTES).find((r) => r.accountKey === accountKey) ?? null;
}

export const SOCIAL_CONFIG = Object.freeze({
  /** Versão do agendamento gravado em metadata.social_scheduler. */
  schedulerVersion: 8,
  /** Processamento parado por mais tempo que isso é retomado/revisado. */
  staleProcessingMs: 20 * 60 * 1000,
  /** Retenção do snapshot após publicação. */
  retentionMs: 30 * 24 * 60 * 60 * 1000,
  snapshotBucket: "lotus-social-snapshots",
  /** Orçamento total do intake (validação, export e polling). Acima disso responde 202 com exporting. */
  canvaBudgetMs: 8 * 1000,
  canvaPollIntervalMs: 3 * 1000,
  captionMaxLength: 2200,
  youtubeTitleMaxLength: 100,
  collaboratorsMax: 3,
  userTagsMax: 20,
  pageRangeMax: 50,
  carouselMin: 2,
  carouselMax: 10,
  /** Janela para aceitar agendamento com data passada (V7: 24 h). */
  pastScheduleToleranceMs: 24 * 60 * 60 * 1000,
  /** Fuso fixo de São Paulo (sem horário de verão desde 2019). */
  scheduleOffset: "-03:00",
});

export const CANVA_TOKEN_ACCOUNT = { accountKey: "canva", platform: "canva" } as const;

export const CANVA_API_BASE = "https://api.canva.com/rest/v1";
