// YouTube Shorts para o Lotus Social V8, Onda 3.
//
// - Upload retomável (YouTube Data API v3) com o vídeo lido do Storage em streaming.
//   Blocos de 8 MiB (múltiplo de 256 KiB, exigência do protocolo). Nunca arrayBuffer()/blob()/text()
//   no corpo do vídeo: só o ReadableStream, e no máximo um bloco de 8 MiB em memória por vez.
// - Renovação do OAuth2 (refresh_token) com timeout menor que o lease de 60 s.
// - beforeFirstByte: o chamador marca 'publishing' antes do primeiro byte do vídeo. Falha antes
//   disso é "antes da publicação"; falha depois é incerta (ver lotus-publish-youtube).

import {
  type Deadline,
  DeadlineError,
  IRREVERSIBLE_MIN_MS,
  isDeadlineAbort,
  makeDeadline,
  type SignalInfo,
} from "./deadline.ts";

export const YT_CHUNK_BYTES = 8 * 1024 * 1024;
const YT_CHUNK_ALIGNMENT = 256 * 1024;
export const YT_UPLOAD_URL =
  "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status&notifySubscribers=false";
export const YT_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const YT_REFRESH_TIMEOUT_MS = 15_000;
/** Timeouts por chamada: sessão e consulta de bytes, bloco de 8 MiB e leitura do vídeo no Storage. */
export const YT_REQUEST_TIMEOUT_MS = 30_000;
export const YT_BLOCK_TIMEOUT_MS = 60_000;
export const YT_SOURCE_TIMEOUT_MS = 90_000;
/** Prazo total do upload, contado do início. Abaixo do timeout de 150 s do dispatcher. */
export const YT_TOTAL_DEADLINE_MS = 120_000;
const YT_MAX_CHUNK_RETRIES = 3;
/** Aborta na 3ª resposta 308 seguida sem avanço do intervalo confirmado. */
const YT_MAX_STALLED_308 = 3;

export type YoutubeStage = "source" | "token" | "session" | "upload" | "validation";

export class YouTubeError extends Error {
  override readonly name = "YouTubeError";
  readonly stage: YoutubeStage;
  constructor(stage: YoutubeStage, message: string) {
    super(message.replace(/(Bearer\s+|access_token=)[^&\s"',]+/gi, "$1[redacted]").slice(0, 300));
    this.stage = stage;
  }
}

export interface YoutubeDeps {
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  /** Relógio em ms (padrão Date.now). Usado para o prazo da sessão de upload. */
  now?: () => number;
  /** Cria o sinal de timeout de uma chamada (padrão AbortSignal.timeout). Injetável para teste. */
  timeoutSignal?: (ms: number) => AbortSignal;
  /**
   * Prazo absoluto (no relógio `now`) imposto pelo publicador a partir do timeout_ms do dispatcher.
   * Ausente: vale início + YT_TOTAL_DEADLINE_MS.
   */
  deadlineMs?: number;
}

type UploadStep = "source" | "session" | "upload";

/**
 * Orçamento da sessão de upload. `signal` dá o sinal da próxima chamada: min(perCallMs, restante).
 * Lança antes de qualquer fetch quando não sobra prazo. Assim um bloco iniciado perto do fim não roda
 * além do prazo total.
 */
interface Budget {
  readonly deadline: Deadline;
  signal(perCallMs: number, step: UploadStep): SignalInfo;
}

function makeBudget(deps: YoutubeDeps, deadlineMs: number): Budget {
  const now = deps.now ?? (() => Date.now());
  const signalFor = deps.timeoutSignal ?? ((ms: number) => AbortSignal.timeout(ms));
  const deadline = makeDeadline(now, deadlineMs, signalFor);
  return {
    deadline,
    signal(perCallMs, step) {
      if (deadline.remainingMs() <= 0) {
        // Antes do envio o prazo acabou sem nada publicado: DeadlineError (o dispatcher adia o canal).
        if (step !== "upload") throw new DeadlineError("Prazo do upload do YouTube excedido antes do envio.");
        throw new YouTubeError("upload", "Prazo do upload do YouTube excedido; estado incerto.");
      }
      return deadline.signalInfo(perCallMs);
    },
  };
}

export interface YoutubeMetadata {
  snippet: { title: string; description: string; categoryId: string };
  status: { privacyStatus: "public"; selfDeclaredMadeForKids: false; embeddable: true; publicStatsViewable: true };
}

/** Metadados do Short (paridade V7: categoria 22, público, sem notificar inscritos). */
export function youtubeMetadata(title: string, caption: string): YoutubeMetadata {
  const cleanTitle = title.trim();
  if (cleanTitle.length === 0 || cleanTitle.length > 100) {
    throw new YouTubeError("validation", "Título do YouTube vazio ou acima de 100 caracteres.");
  }
  return {
    snippet: { title: cleanTitle, description: caption, categoryId: "22" },
    status: { privacyStatus: "public", selfDeclaredMadeForKids: false, embeddable: true, publicStatsViewable: true },
  };
}

export interface ByteRange {
  start: number;
  end: number; // inclusivo
}

/** Intervalos de upload para um arquivo de `total` bytes. Valida o alinhamento do bloco. */
export function chunkRanges(total: number, chunkBytes = YT_CHUNK_BYTES): ByteRange[] {
  if (!Number.isSafeInteger(total) || total <= 0) throw new YouTubeError("source", "Tamanho do vídeo inválido.");
  if (chunkBytes % YT_CHUNK_ALIGNMENT !== 0) throw new YouTubeError("validation", "Bloco do YouTube fora do alinhamento.");
  const ranges: ByteRange[] = [];
  for (let start = 0; start < total; start += chunkBytes) {
    ranges.push({ start, end: Math.min(start + chunkBytes, total) - 1 });
  }
  return ranges;
}

/**
 * Lê um ReadableStream em blocos de exatamente `size` bytes (o último pode ser menor).
 * Mantém um único bloco em memória por vez.
 */
export async function* readBlocks(
  body: ReadableStream<Uint8Array>,
  size: number,
): AsyncGenerator<Uint8Array<ArrayBuffer>> {
  const reader = body.getReader();
  let buf: Uint8Array<ArrayBuffer> = new Uint8Array(size);
  let filled = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      let offset = 0;
      while (offset < value.length) {
        const take = Math.min(size - filled, value.length - offset);
        buf.set(value.subarray(offset, offset + take), filled);
        filled += take;
        offset += take;
        if (filled === size) {
          yield buf;
          buf = new Uint8Array(size);
          filled = 0;
        }
      }
    }
    if (filled > 0) yield buf.slice(0, filled);
  } finally {
    reader.releaseLock();
  }
}

/** Lê "bytes=0-N" do cabeçalho Range de uma resposta 308 e devolve quantos bytes o YouTube guardou. */
export function committedFromRange(header: string | null): number | null {
  if (!header) return null;
  const match = /bytes=0-(\d+)/.exec(header);
  return match ? Number(match[1]) + 1 : null;
}

/** Abre a sessão de upload retomável e devolve a URL de envio (header Location). */
async function openSession(
  deps: YoutubeDeps,
  accessToken: string,
  total: number,
  metadata: YoutubeMetadata,
  budget: Budget,
): Promise<string> {
  const info = budget.signal(YT_REQUEST_TIMEOUT_MS, "session");
  let res: Response;
  try {
    res = await deps.fetch(YT_UPLOAD_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Type": "video/mp4",
        "X-Upload-Content-Length": String(total),
      },
      body: JSON.stringify(metadata),
      signal: info.signal,
    });
  } catch (err) {
    if (isDeadlineAbort(err, budget.deadline, info)) {
      throw new DeadlineError("Prazo do upload do YouTube esgotado ao abrir a sessão; nada publicado.");
    }
    throw new YouTubeError("session", "Falha de rede ao abrir a sessão de upload do YouTube.");
  }
  const location = res.headers.get("location");
  if (!res.ok || !location) throw new YouTubeError("session", `YouTube recusou a sessão de upload (HTTP ${res.status}).`);
  return location;
}

/** Pergunta ao YouTube quanto já foi gravado nesta sessão (Content-Range: bytes * /total). */
async function queryCommitted(
  deps: YoutubeDeps,
  location: string,
  total: number,
  budget: Budget,
): Promise<{ committed: number; videoId: string | null }> {
  const info = budget.signal(YT_REQUEST_TIMEOUT_MS, "upload");
  let res: Response;
  try {
    res = await deps.fetch(location, {
      method: "PUT",
      headers: { "Content-Range": `bytes */${total}` },
      signal: info.signal,
    });
  } catch {
    throw new YouTubeError("upload", "Falha de rede ao consultar o upload do YouTube.");
  }
  if (res.status === 308) return { committed: committedFromRange(res.headers.get("range")) ?? 0, videoId: null };
  if (res.status === 200 || res.status === 201) {
    const json = (await res.json().catch(() => ({}))) as { id?: unknown };
    return { committed: total, videoId: typeof json.id === "string" ? json.id : null };
  }
  throw new YouTubeError("upload", `Consulta do upload do YouTube falhou (HTTP ${res.status}).`);
}

export interface UploadInput {
  accessToken: string;
  /** URL pública do vídeo no bucket (lida em streaming). */
  sourceUrl: string;
  metadata: YoutubeMetadata;
  /** Chamado uma única vez, antes do primeiro byte do vídeo (marca 'publishing'). */
  beforeFirstByte: () => Promise<void>;
  chunkBytes?: number;
}

export interface UploadResult {
  videoId: string;
  permalink: string;
}

/** Envia o Short em streaming. Lança YouTubeError com a etapa. */
export async function uploadShort(deps: YoutubeDeps, input: UploadInput): Promise<UploadResult> {
  const chunkBytes = input.chunkBytes ?? YT_CHUNK_BYTES;
  const now = deps.now ?? (() => Date.now());
  const deadlineMs = deps.deadlineMs ?? now() + YT_TOTAL_DEADLINE_MS;
  const budget = makeBudget(deps, deadlineMs);
  let source: Response;
  const sourceInfo = budget.signal(YT_SOURCE_TIMEOUT_MS, "source");
  try {
    source = await deps.fetch(input.sourceUrl, { signal: sourceInfo.signal });
  } catch (err) {
    if (isDeadlineAbort(err, budget.deadline, sourceInfo)) {
      throw new DeadlineError("Prazo esgotado ao ler o vídeo do Storage; nada publicado.");
    }
    throw new YouTubeError("source", "Falha de rede ao ler o vídeo do Storage.");
  }
  if (!source.ok || !source.body) throw new YouTubeError("source", `Vídeo indisponível no Storage (HTTP ${source.status}).`);
  const total = Number(source.headers.get("content-length"));
  if (!Number.isSafeInteger(total) || total <= 0) {
    throw new YouTubeError("source", "Storage não informou o tamanho do vídeo.");
  }

  const location = await openSession(deps, input.accessToken, total, input.metadata, budget);
  // Passo irreversível: só com a margem mínima. Sem ela, nada é marcado nem enviado.
  if (deadlineMs - now() < IRREVERSIBLE_MIN_MS) {
    throw new DeadlineError("Prazo esgotado antes do primeiro byte; nada publicado.");
  }
  await input.beforeFirstByte();

  const result = (videoId: string): UploadResult => ({
    videoId,
    permalink: `https://www.youtube.com/shorts/${videoId}`,
  });

  let blockStart = 0;
  for await (const block of readBlocks(source.body, chunkBytes)) {
    const blockEnd = blockStart + block.length - 1;
    let from = blockStart;
    let failures = 0;
    let stalled = 0;
    while (from <= blockEnd) {
      const blockSignal = budget.signal(YT_BLOCK_TIMEOUT_MS, "upload").signal;
      let res: Response | null = null;
      try {
        res = await deps.fetch(location, {
          method: "PUT",
          headers: { "Content-Range": `bytes ${from}-${blockEnd}/${total}` },
          body: block.subarray(from - blockStart),
          signal: blockSignal,
        });
      } catch {
        res = null;
      }
      if (res && (res.status === 200 || res.status === 201)) {
        if (blockEnd !== total - 1) throw new YouTubeError("upload", "YouTube concluiu o upload antes do fim do arquivo.");
        const json = (await res.json().catch(() => ({}))) as { id?: unknown };
        if (typeof json.id !== "string") throw new YouTubeError("upload", "YouTube não devolveu o ID do vídeo.");
        return result(json.id);
      }
      if (res && res.status === 308) {
        const committed = committedFromRange(res.headers.get("range")) ?? blockStart;
        if (committed < from || committed > blockEnd + 1) {
          throw new YouTubeError("upload", "YouTube confirmou um intervalo inesperado do upload.");
        }
        // 308 sem avanço repetido: o YouTube não está aceitando o bloco; não ficar em loop.
        stalled = committed === from ? stalled + 1 : 0;
        if (stalled >= YT_MAX_STALLED_308) {
          throw new YouTubeError("upload", "YouTube não avançou o upload após respostas 308 repetidas.");
        }
        from = committed;
        failures = 0;
        continue;
      }
      if (res && res.status >= 400 && res.status < 500 && res.status !== 429) {
        throw new YouTubeError("upload", `YouTube recusou o bloco do upload (HTTP ${res.status}).`);
      }
      failures++;
      if (failures > YT_MAX_CHUNK_RETRIES) throw new YouTubeError("upload", "Upload do YouTube interrompido após novas tentativas.");
      await deps.sleep(1000 * failures);
      const status = await queryCommitted(deps, location, total, budget);
      if (status.videoId) return result(status.videoId);
      if (status.committed < blockStart) throw new YouTubeError("upload", "YouTube perdeu bytes já enviados.");
      from = Math.min(status.committed, blockEnd + 1);
    }
    blockStart = blockEnd + 1;
  }
  throw new YouTubeError("upload", "Arquivo inteiro enviado sem confirmação final do YouTube.");
}

export interface YoutubeCredentials {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

/** Troca o refresh_token por um access_token. Timeout menor que o lease de 60 s. */
export async function refreshYoutubeAccessToken(
  fetchImpl: typeof fetch,
  creds: YoutubeCredentials,
  timeoutMs = YT_REFRESH_TIMEOUT_MS,
  deadline?: Deadline,
): Promise<{ accessToken: string; expiresInSeconds: number }> {
  // Com prazo absoluto, o timeout é min(timeoutMs, restante); sem ele, vale só timeoutMs.
  const info: SignalInfo = deadline
    ? deadline.signalInfo(timeoutMs)
    : { signal: AbortSignal.timeout(timeoutMs), cappedByDeadline: false };
  let res: Response;
  try {
    res = await fetchImpl(YT_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: creds.clientId,
        client_secret: creds.clientSecret,
        refresh_token: creds.refreshToken,
      }).toString(),
      signal: info.signal,
    });
  } catch (err) {
    if (deadline && isDeadlineAbort(err, deadline, info)) {
      throw new DeadlineError("Prazo esgotado durante a renovação do token do YouTube.");
    }
    throw new YouTubeError("token", "Falha de rede ao renovar o token do YouTube.");
  }
  // Leitura do corpo pode ser abortada pelo prazo absoluto em voo: vira DeadlineError (antes de publicar).
  let json: { access_token?: unknown; expires_in?: unknown } = {};
  try {
    json = (await res.json()) as { access_token?: unknown; expires_in?: unknown };
  } catch (err) {
    if (deadline && isDeadlineAbort(err, deadline, info)) {
      throw new DeadlineError("Prazo esgotado ao ler resposta da renovação do token do YouTube.");
    }
    json = {};
  }
  if (!res.ok || typeof json.access_token !== "string" || typeof json.expires_in !== "number") {
    throw new YouTubeError("token", `Renovação do token do YouTube falhou (HTTP ${res.status}).`);
  }
  return { accessToken: json.access_token, expiresInSeconds: json.expires_in };
}
