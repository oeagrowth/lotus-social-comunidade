// Prazo absoluto de uma execução (Lotus Social V8, rework Ondas 3-4).
//
// O dispatcher calcula o prazo no início (início + budget_ms) e manda ao publicador um timeout_ms
// menor que o abort HTTP dele. O publicador calcula o seu próprio prazo a partir desse timeout_ms e
// usa o restante em TODA chamada externa (Meta, YouTube, Storage e banco). Assim o publicador devolve
// JSON estruturado antes de o dispatcher abortar a conexão.

/**
 * Janela explícita do passo irreversível: marcar 'publishing' (RPC) + POST de publicação.
 * Antes de marcar, exige IRREVERSIBLE_MIN_MS; a RPC tem teto de MARK_PUBLISHING_RPC_MS, então sempre
 * sobra POST_MEDIA_MIN_MS para o POST depois dela. Abaixo disso, nada é marcado nem enviado.
 */
export const IRREVERSIBLE_MIN_MS = 5_000;
/** Teto da RPC lotus_social_dispatch_channel_publishing (marcar 'publishing'). */
export const MARK_PUBLISHING_RPC_MS = 2_000;
/** Restante que a RPC de marcação deixa para o POST de publicação. */
export const POST_MEDIA_MIN_MS = IRREVERSIBLE_MIN_MS - MARK_PUBLISHING_RPC_MS;

export class DeadlineError extends Error {
  override readonly name = "DeadlineError";
}

/** Sinal de uma chamada e se o prazo absoluto (e não o timeout individual) é o que o limita. */
export interface SignalInfo {
  readonly signal: AbortSignal;
  /** True quando o restante do prazo absoluto era menor ou igual ao timeout individual. */
  readonly cappedByDeadline: boolean;
}

export interface Deadline {
  /** Prazo absoluto, no relógio injetado. */
  readonly deadlineMs: number;
  /** Tempo restante (pode ser negativo). */
  remainingMs(): number;
  /**
   * Sinal da próxima chamada externa: min(perCallMs, restante), com a informação de qual limite vale.
   * Lança DeadlineError, antes de qualquer chamada, quando não sobra tempo.
   */
  signalInfo(perCallMs: number): SignalInfo;
  /** Só o sinal (atalho de signalInfo). */
  signal(perCallMs: number): AbortSignal;
  /**
   * Prazo com uma reserva no fim: `remainingMs()` desconta `reserveMs`, e as chamadas deste prazo
   * terminam (com DeadlineError) antes da reserva. Usado pela sondagem para não invadir a margem de publicação.
   */
  reserve(reserveMs: number): Deadline;
}

/** Cria o prazo sobre um relógio em ms. `signalFor` cria o sinal de timeout (injetável para teste). */
export function makeDeadline(
  now: () => number,
  deadlineMs: number,
  signalFor: (ms: number) => AbortSignal = (ms) => AbortSignal.timeout(ms),
): Deadline {
  const remainingMs = () => deadlineMs - now();
  const signalInfo = (perCallMs: number): SignalInfo => {
    const left = remainingMs();
    if (left <= 0) throw new DeadlineError("Prazo esgotado antes da chamada externa.");
    return { signal: signalFor(Math.min(perCallMs, left)), cappedByDeadline: left <= perCallMs };
  };
  return {
    deadlineMs,
    remainingMs,
    signalInfo,
    signal: (perCallMs: number) => signalInfo(perCallMs).signal,
    reserve: (reserveMs: number) => makeDeadline(now, deadlineMs - reserveMs, signalFor),
  };
}

/** Erro de abort/timeout de fetch ou de banco (nome AbortError ou TimeoutError). */
export function isAbortLikeError(err: unknown): boolean {
  if (typeof err !== "object" || err === null || !("name" in err)) return false;
  const name = (err as { name: unknown }).name;
  return name === "AbortError" || name === "TimeoutError";
}

/**
 * Esta chamada foi abortada pelo prazo absoluto? Verdadeiro se o erro já é DeadlineError, ou se houve
 * abort E (o prazo acabou OU o sinal foi limitado pelo prazo absoluto). Falso para falha de rede comum
 * e para timeout individual com prazo absoluto sobrando.
 */
export function isDeadlineAbort(err: unknown, deadline: Deadline, info: SignalInfo): boolean {
  if (err instanceof DeadlineError) return true;
  if (!isAbortLikeError(err) && !info.signal.aborted) return false;
  if (deadline.remainingMs() <= 0) return true;
  return info.cappedByDeadline && info.signal.aborted;
}

/**
 * Chamada preparatória (antes de publicar) que falhou: DeadlineError se já é prazo, ou se é abort
 * com o prazo esgotado. Usado onde não há SignalInfo (banco, leitura de tarefa).
 */
export function expiredAbort(err: unknown, deadline: Deadline): boolean {
  return err instanceof DeadlineError || (isAbortLikeError(err) && deadline.remainingMs() <= 0);
}
