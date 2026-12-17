// Planejamento do dispatcher (Lotus Social V8, Onda 3): quais canais publicar, com qual função
// e quais canais ficam fora (LinkedIn ainda não tem publicador nesta versão).
// Puro: sem rede, sem banco. A decisão de estado é do banco (RPCs lotus_social_dispatch_*).

/** Canais que a V8 publica. LinkedIn fica fora enquanto estiver suspenso. */
export type DispatchChannel = "instagram" | "facebook" | "youtube";

export type PublisherFunction = "lotus-publish-meta" | "lotus-publish-youtube";

const CHANNEL_ORDER: readonly DispatchChannel[] = ["instagram", "facebook", "youtube"];

export const PUBLISHER_FOR: Readonly<Record<DispatchChannel, PublisherFunction>> = Object.freeze({
  instagram: "lotus-publish-meta",
  facebook: "lotus-publish-meta",
  youtube: "lotus-publish-youtube",
});

export function isDispatchChannel(value: unknown): value is DispatchChannel {
  return value === "instagram" || value === "facebook" || value === "youtube";
}

/** Motivo para não publicar o canal agora, ou null se ele pode ir. */
export function disabledReason(_accountKey: string, channel: string): string | null {
  if (channel.startsWith("linkedin_")) {
    return "LinkedIn ainda não tem publicador nesta versão";
  }
  return null;
}

/** required_channels sem duplicatas, só canais do dispatcher, na ordem instagram, facebook, youtube. */
export function publishableChannels(required: unknown): DispatchChannel[] {
  if (!Array.isArray(required)) return [];
  const set = new Set(required.filter(isDispatchChannel));
  return CHANNEL_ORDER.filter((channel) => set.has(channel));
}

export interface ChannelPlan {
  channel: DispatchChannel;
  publisher: PublisherFunction;
  /** Canal já publicado em platform_results: não é reenviado. */
  alreadyPublished: boolean;
  /** Motivo de bloqueio pelo cadastro (ex.: LinkedIn suspenso), ou null. */
  disabled: string | null;
  /** Instagram de vídeo (Reel ou story de vídeo): usa container com sondagem longa e exige janela maior. */
  videoContainer: boolean;
}

const VIDEO_CONTAINER_TYPES: readonly string[] = ["reel", "reel_teste", "story_video"];

export interface TaskPlan {
  taskId: number;
  accountKey: string;
  channels: ChannelPlan[];
}

interface SchedulerForPlan {
  account_key?: unknown;
  required_channels?: unknown;
  platform_results?: unknown;
  publication_type?: unknown;
}

function resultStatus(platformResults: unknown, channel: string): string | null {
  if (!platformResults || typeof platformResults !== "object") return null;
  const entry = (platformResults as Record<string, unknown>)[channel];
  if (!entry || typeof entry !== "object") return null;
  const status = (entry as { status?: unknown }).status;
  return typeof status === "string" ? status : null;
}

/** Plano por tarefa, lido do agendamento. Não muda estado. */
export function planTask(taskId: number, scheduler: SchedulerForPlan): TaskPlan {
  const accountKey = typeof scheduler.account_key === "string" ? scheduler.account_key : "";
  const publicationType = typeof scheduler.publication_type === "string" ? scheduler.publication_type : "";
  const channels = publishableChannels(scheduler.required_channels).map((channel): ChannelPlan => ({
    channel,
    publisher: PUBLISHER_FOR[channel],
    alreadyPublished: resultStatus(scheduler.platform_results, channel) === "published",
    disabled: disabledReason(accountKey, channel),
    videoContainer: channel === "instagram" && VIDEO_CONTAINER_TYPES.includes(publicationType),
  }));
  return { taskId, accountKey, channels };
}

/** Canais que o dispatcher de fato chama (não publicados e não bloqueados). */
export function channelsToCall(plan: TaskPlan): ChannelPlan[] {
  return plan.channels.filter((c) => !c.alreadyPublished && c.disabled === null);
}
