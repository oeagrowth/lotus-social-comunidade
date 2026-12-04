// Cliente do Canva para o Lotus Social.
// - Token: o Canva rotaciona o refresh_token a cada renovação. Por isso há lease
//   (uma renovação por vez) e CAS (save_tokens só grava se o refresh_token lido
//   ainda for o atual). Tokens nunca aparecem em erros ou respostas.
// - Export: POST /exports e GET /exports/{id}.

import { CANVA_API_BASE, CANVA_TOKEN_ACCOUNT } from "./config.ts";
import type { Db } from "./db.ts";

/** URL de renovação do token OAuth do Canva. Confirmar na documentação antes do deploy. */
export const CANVA_TOKEN_URL = "https://api.canva.com/rest/v1/oauth/token";

export class CanvaError extends Error {
  override readonly name = "CanvaError";
  /** true para falhas que podem ser tentadas de novo (timeout, 429, 5xx). */
  readonly transient: boolean;
  constructor(message: string, transient = false) {
    super(message);
    this.transient = transient;
  }
}

/** Tempo máximo por chamada ao Canva. Mantém a execução dentro do orçamento de ~10 s do intake. */
export const CANVA_HTTP_TIMEOUT_MS = 20_000;

/** fetch com timeout; timeout vira CanvaError transitório, sem detalhe da rede. */
export async function canvaFetch(
  deps: { fetch: typeof fetch },
  url: string,
  init: RequestInit,
): Promise<Response> {
  try {
    return await deps.fetch(url, { ...init, signal: AbortSignal.timeout(CANVA_HTTP_TIMEOUT_MS) });
  } catch (error) {
    const name = (error as { name?: string })?.name;
    if (name === "TimeoutError" || name === "AbortError") {
      throw new CanvaError("O Canva não respondeu a tempo (limite de 20 s).", true);
    }
    throw new CanvaError("Falha de rede ao falar com o Canva.", true);
  }
}

function httpError(message: string, status: number): CanvaError {
  return new CanvaError(message, status === 429 || status >= 500);
}

export interface CanvaCredentialRow {
  r_account_key: string;
  r_platform: string;
  r_client_id: string | null;
  r_client_secret: string | null;
  r_access_token: string | null;
  r_refresh_token: string | null;
  r_access_token_expires_at: string | null;
  r_refresh_lease_owner: string | null;
  r_refresh_lease_expires_at: string | null;
  r_meta: Record<string, unknown> | null;
}

export interface CanvaDeps {
  db: Db;
  fetch: typeof fetch;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  owner: string;
}

export type ExportFormat = { type: "mp4"; quality: "vertical_1080p"; pages: number[] } | {
  type: "jpg";
  quality: number;
  pages: number[];
};

export interface ExportJob {
  id: string;
  status: "in_progress" | "success" | "failed" | string;
  urls: string[];
}

const EXPIRY_MARGIN_MS = 120 * 1000;
const LEASE_SECONDS = 60;
const LEASE_ATTEMPTS = 5;

function tokenStillValid(row: CanvaCredentialRow, now: Date): boolean {
  if (!row.r_access_token || !row.r_access_token_expires_at) return false;
  return new Date(row.r_access_token_expires_at).getTime() > now.getTime() + EXPIRY_MARGIN_MS;
}

async function readCredentials(deps: CanvaDeps): Promise<CanvaCredentialRow> {
  const rows = await deps.db.rpc<CanvaCredentialRow[]>("lotus_social_get_credentials", {
    p_account_key: CANVA_TOKEN_ACCOUNT.accountKey,
    p_platform: CANVA_TOKEN_ACCOUNT.platform,
  });
  const row = rows[0];
  if (!row) throw new CanvaError("Credenciais do Canva não cadastradas no Vault.");
  return row;
}

async function refreshWithLease(deps: CanvaDeps, row: CanvaCredentialRow): Promise<string> {
  if (!row.r_refresh_token || !row.r_client_id || !row.r_client_secret) {
    throw new CanvaError("Credenciais do Canva incompletas para renovar o token.");
  }
  const basic = btoa(`${row.r_client_id}:${row.r_client_secret}`);
  const res = await canvaFetch(deps, CANVA_TOKEN_URL, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: row.r_refresh_token }),
  });
  if (!res.ok) {
    await res.text().catch(() => "");
    throw httpError(`Renovação do token do Canva recusada (HTTP ${res.status}).`, res.status);
  }
  const data = await res.json() as { access_token?: string; refresh_token?: string; expires_in?: number };
  if (!data.access_token) throw new CanvaError("Resposta de renovação do Canva sem access_token.");

  const expiresAt = new Date(deps.now().getTime() + (data.expires_in ?? 3600) * 1000).toISOString();
  const saved = await deps.db.rpc<boolean>("lotus_social_save_tokens", {
    p_account_key: CANVA_TOKEN_ACCOUNT.accountKey,
    p_platform: CANVA_TOKEN_ACCOUNT.platform,
    p_expected_refresh_token: row.r_refresh_token,
    p_access_token: data.access_token,
    p_refresh_token: data.refresh_token ?? row.r_refresh_token,
    p_access_token_expires_at: expiresAt,
    p_owner: deps.owner,
  });
  if (!saved) {
    throw new CanvaError("O token do Canva foi renovado em outra execução. Tente novamente.");
  }
  return data.access_token;
}

/** Devolve um access token válido, renovando com lease e CAS quando necessário. */
export async function getCanvaAccessToken(deps: CanvaDeps): Promise<string> {
  const first = await readCredentials(deps);
  if (tokenStillValid(first, deps.now()) && first.r_access_token) return first.r_access_token;

  let leased = false;
  for (let attempt = 0; attempt < LEASE_ATTEMPTS && !leased; attempt++) {
    leased = await deps.db.rpc<boolean>("lotus_social_acquire_refresh_lease", {
      p_account_key: CANVA_TOKEN_ACCOUNT.accountKey,
      p_platform: CANVA_TOKEN_ACCOUNT.platform,
      p_owner: deps.owner,
      p_seconds: LEASE_SECONDS,
    });
    if (!leased) {
      await deps.sleep(1000);
      const current = await readCredentials(deps);
      if (tokenStillValid(current, deps.now()) && current.r_access_token) return current.r_access_token;
    }
  }
  if (!leased) throw new CanvaError("Outra execução está renovando o token do Canva. Tente novamente.");

  try {
    // Relê após obter o lease: outra execução pode ter renovado enquanto esperávamos.
    const latest = await readCredentials(deps);
    if (tokenStillValid(latest, deps.now()) && latest.r_access_token) return latest.r_access_token;
    return await refreshWithLease(deps, latest);
  } finally {
    await deps.db.rpc<null>("lotus_social_release_refresh_lease", {
      p_account_key: CANVA_TOKEN_ACCOUNT.accountKey,
      p_platform: CANVA_TOKEN_ACCOUNT.platform,
      p_owner: deps.owner,
    }).catch(() => null);
  }
}

function jobFrom(payload: unknown): ExportJob {
  const job = ((payload as { job?: Record<string, unknown> })?.job ?? {}) as Record<string, unknown>;
  const rawUrls = Array.isArray(job.urls) ? job.urls : [];
  const urls = rawUrls
    .map((entry) => typeof entry === "string" ? entry : (entry as { url?: unknown })?.url)
    .filter((value): value is string => typeof value === "string" && value.length > 0);
  return { id: String(job.id ?? ""), status: String(job.status ?? "in_progress"), urls };
}

export async function startCanvaExport(
  deps: CanvaDeps,
  token: string,
  designId: string,
  format: ExportFormat,
): Promise<ExportJob> {
  const res = await canvaFetch(deps, `${CANVA_API_BASE}/exports`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ design_id: designId, format }),
  });
  if (!res.ok) {
    await res.text().catch(() => "");
    throw httpError(`O Canva recusou o export (HTTP ${res.status}).`, res.status);
  }
  const job = jobFrom(await res.json());
  if (!job.id) throw new CanvaError("O Canva não devolveu o ID do export.");
  return job;
}

export async function getCanvaExport(deps: CanvaDeps, token: string, jobId: string): Promise<ExportJob> {
  const res = await canvaFetch(deps, `${CANVA_API_BASE}/exports/${encodeURIComponent(jobId)}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    await res.text().catch(() => "");
    throw httpError(`Não foi possível consultar o export do Canva (HTTP ${res.status}).`, res.status);
  }
  return jobFrom(await res.json());
}
