// Cliente mínimo para PostgREST (RPCs e tabelas) e Storage, com service role.
// Erros nunca incluem a chave nem o corpo bruto da resposta.

import type { LotusEnv } from "./auth.ts";
import { isAbortLikeError } from "./deadline.ts";

export class DbError extends Error {
  override readonly name = "DbError";
  readonly status: number;
  /** SQLSTATE de erros próprios do Lotus (P0400, P0409, P0002, P2203), ou null. */
  readonly code: string | null;
  constructor(message: string, status: number, code: string | null = null) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/**
 * Extrai código e mensagem de erros levantados pelas funções do Lotus. Só aceita
 * SQLSTATE próprio (P + 4 dígitos); erros genéricos do Postgres não expõem detalhe.
 */
export function parseSqlError(text: string): { code: string; message: string } | null {
  try {
    const body = JSON.parse(text) as { code?: unknown; message?: unknown };
    if (typeof body.code === "string" && /^P[0-9]{4}$/.test(body.code) && typeof body.message === "string") {
      return { code: body.code, message: body.message.slice(0, 300) };
    }
  } catch {
    // corpo não JSON: sem detalhe
  }
  return null;
}

/** Prazos por chamada ao PostgREST e ao Storage; evitam travar o dispatcher sem resposta. */
export const DB_REQUEST_TIMEOUT_MS = 20_000;
export const DB_UPLOAD_TIMEOUT_MS = 90_000;

export interface Db {
  rpc<T>(name: string, args: Record<string, unknown>): Promise<T>;
  select<T>(table: string, query: string): Promise<T[]>;
  patch(table: string, filter: string, body: Record<string, unknown>): Promise<void>;
  upload(bucket: string, path: string, body: ReadableStream<Uint8Array>, contentType: string, upsert?: boolean): Promise<void>;
  remove(bucket: string, prefixes: string[]): Promise<void>;
  publicUrl(bucket: string, path: string): string;
}

/**
 * Cliente do banco. `signalFor(ms)` cria o sinal de timeout de cada chamada; o dispatcher o injeta para
 * limitar cada chamada ao prazo absoluto da execução.
 */
export function createDb(
  env: LotusEnv,
  fetchImpl: typeof fetch = fetch,
  signalFor: (ms: number) => AbortSignal = (ms) => AbortSignal.timeout(ms),
): Db {
  const base = env.supabaseUrl;
  const authHeaders = {
    apikey: env.serviceRoleKey,
    Authorization: `Bearer ${env.serviceRoleKey}`,
  };

  async function ensureOk(res: Response, action: string): Promise<void> {
    if (res.ok) return;
    // Abort do prazo (ou timeout) durante a leitura do erro sobe como está: loadPost/preparatoryError decidem.
    let text = "";
    try {
      text = await res.text();
    } catch (err) {
      if (isAbortLikeError(err)) throw err;
      text = "";
    }
    const sql = parseSqlError(text);
    if (sql) throw new DbError(sql.message, res.status, sql.code);
    throw new DbError(`Falha ao ${action} (HTTP ${res.status}).`, res.status);
  }

  return {
    async rpc<T>(name: string, args: Record<string, unknown>): Promise<T> {
      const res = await fetchImpl(`${base}/rest/v1/rpc/${name}`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify(args),
        signal: signalFor(DB_REQUEST_TIMEOUT_MS),
      });
      await ensureOk(res, `executar ${name}`);
      return await res.json() as T;
    },

    async select<T>(table: string, query: string): Promise<T[]> {
      const res = await fetchImpl(`${base}/rest/v1/${table}?${query}`, {
        headers: authHeaders,
        signal: signalFor(DB_REQUEST_TIMEOUT_MS),
      });
      await ensureOk(res, `ler ${table}`);
      return await res.json() as T[];
    },

    async patch(table: string, filter: string, body: Record<string, unknown>): Promise<void> {
      if (!filter.startsWith("id=eq.")) {
        throw new DbError("Atualização sem filtro por id é proibida.", 400);
      }
      const res = await fetchImpl(`${base}/rest/v1/${table}?${filter}`, {
        method: "PATCH",
        headers: { ...authHeaders, "Content-Type": "application/json", Prefer: "return=minimal" },
        body: JSON.stringify(body),
        signal: signalFor(DB_REQUEST_TIMEOUT_MS),
      });
      await ensureOk(res, `atualizar ${table}`);
    },

    /** Envia em streaming: o corpo nunca é carregado inteiro na memória. */
    async upload(bucket, path, body, contentType, upsert = false): Promise<void> {
      const res = await fetchImpl(`${base}/storage/v1/object/${bucket}/${path}`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": contentType, "x-upsert": upsert ? "true" : "false" },
        body,
        duplex: "half",
        signal: signalFor(DB_UPLOAD_TIMEOUT_MS),
      } as RequestInit);
      await ensureOk(res, "enviar arquivo ao Storage");
    },

    async remove(bucket, prefixes): Promise<void> {
      const res = await fetchImpl(`${base}/storage/v1/object/${bucket}`, {
        method: "DELETE",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ prefixes }),
        signal: signalFor(DB_REQUEST_TIMEOUT_MS),
      });
      await ensureOk(res, "remover arquivos do Storage");
    },

    publicUrl(bucket, path) {
      return `${base}/storage/v1/object/public/${bucket}/${path}`;
    },
  };
}
