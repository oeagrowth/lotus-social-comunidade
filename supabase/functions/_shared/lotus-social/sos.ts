// Aviso de falha (SOS) para a função lotus-sos. Nunca lança: falha de aviso
// não pode derrubar a operação que está reportando o erro.

import type { LotusEnv } from "./auth.ts";

export interface SosInput {
  source: string;
  title: string;
  message: string;
  taskId?: number | null;
  projectId?: number | null;
  runId?: string | null;
  dryRun?: boolean;
}

/**
 * Prazo do chamador. A função lotus-sos tenta Slack (até 4 s) e depois webhook (até 4 s), então o
 * chamador espera até 10 s; o chamador do dispatcher passa o remainingMs, que limita esse prazo.
 */
export const SOS_CALLER_TIMEOUT_MS = 10_000;

export async function notifyLotusSos(
  env: LotusEnv,
  input: SosInput,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = SOS_CALLER_TIMEOUT_MS,
): Promise<boolean> {
  try {
    if (!env.supabaseUrl || !env.internalKey) return false;
    const res = await fetchImpl(`${env.supabaseUrl}/functions/v1/lotus-sos`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-lotus-social-key": env.internalKey,
      },
      body: JSON.stringify({
        source: input.source,
        title: input.title,
        message: input.message,
        task_id: input.taskId ?? null,
        project_id: input.projectId ?? null,
        run_id: input.runId ?? null,
        dry_run: input.dryRun ?? false,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    await res.text().catch(() => "");
    return res.ok;
  } catch {
    return false;
  }
}
