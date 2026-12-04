// lotus-storage-clean: remove snapshots de publicações com mais de 30 dias.

import { isAuthorized, readEnv, type LotusEnv, unauthorizedResponse } from "../_shared/lotus-social/auth.ts";
import { createDb, type Db } from "../_shared/lotus-social/db.ts";
import { notifyLotusSos } from "../_shared/lotus-social/sos.ts";
import { cleanTask, listExpiredSnapshots } from "../_shared/lotus-social/storage-clean.ts";

export interface StorageCleanDeps {
  env: LotusEnv;
  fetch: typeof fetch;
  now: () => Date;
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

/** Corpo vazio vale {}. Corpo não vazio precisa ser um objeto JSON válido. */
async function readBody(req: Request): Promise<{ dry_run?: unknown; limit?: unknown } | null> {
  const text = await req.text();
  if (!text.trim()) return {};
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as { dry_run?: unknown; limit?: unknown };
    }
  } catch {
    // cai no retorno null
  }
  return null;
}

export async function handleStorageClean(req: Request, deps?: Partial<StorageCleanDeps>): Promise<Response> {
  const env = deps?.env ?? readEnv();
  const fetchImpl = deps?.fetch ?? fetch;

  if (req.method !== "POST") return json(405, { ok: false, error: "Método não permitido." });
  if (!isAuthorized(req, env)) return unauthorizedResponse();

  const body = await readBody(req);
  if (body === null) return json(400, { ok: false, error: "Corpo da requisição não é JSON válido." });

  const dryRun = body.dry_run === true;
  const requested = Number(body.limit);
  const limit = Number.isFinite(requested) && requested > 0
    ? Math.min(Math.floor(requested), MAX_LIMIT)
    : DEFAULT_LIMIT;

  const db: Db = createDb(env, fetchImpl);
  let snapshots;
  try {
    snapshots = await listExpiredSnapshots(db, limit);
  } catch (error) {
    await notifyLotusSos(env, {
      source: "lotus-storage-clean",
      title: "Falha ao listar snapshots para limpeza",
      message: error instanceof Error ? error.message : "Erro desconhecido.",
      dryRun,
    }, fetchImpl);
    return json(500, { ok: false, error: "Não foi possível listar as publicações para limpeza." });
  }

  if (dryRun) {
    return json(200, {
      ok: true,
      dry_run: true,
      candidates: snapshots.map((item) => item.r_task_id),
    });
  }

  const outcomes = [];
  for (const snapshot of snapshots) {
    outcomes.push(await cleanTask(db, snapshot));
  }
  const failed = outcomes.filter((outcome) => !outcome.ok);
  if (failed.length) {
    await notifyLotusSos(env, {
      source: "lotus-storage-clean",
      title: "Limpeza de snapshots com falhas",
      message: failed.map((item) => `Tarefa ${item.taskId}: ${item.error}`).join("\n"),
      taskId: failed.length === 1 ? failed[0].taskId : null,
    }, fetchImpl);
  }

  return json(200, {
    ok: failed.length === 0,
    dry_run: false,
    cleaned: outcomes.filter((item) => item.ok).map((item) => item.taskId),
    failed: failed.map((item) => item.taskId),
  });
}
