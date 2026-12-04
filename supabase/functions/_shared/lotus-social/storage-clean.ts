// Limpeza dos snapshots do Lotus Social (retenção de 30 dias após publicação).
// A seleção e a marcação passam pelas RPCs lotus_social_list_expired_snapshots e
// lotus_social_mark_snapshot_deleted (migração 20261127210000), que checam published_at
// e os caminhos. Nenhuma escrita é feita por project_id.

import type { Db } from "./db.ts";
import { SOCIAL_CONFIG } from "./config.ts";

export interface ExpiredSnapshot {
  r_task_id: number;
  r_project_id: string | null;
  r_published_at: string;
  r_storage_paths: string[];
}

export interface CleanOutcome {
  taskId: number;
  files: number;
  ok: boolean;
  error?: string;
}

export const RETENTION_DAYS = SOCIAL_CONFIG.retentionMs / (24 * 60 * 60 * 1000);

/** Publicações V7/V8 publicadas há mais de 30 dias, ainda não limpas, com caminhos. */
export async function listExpiredSnapshots(db: Db, limit: number): Promise<ExpiredSnapshot[]> {
  return await db.rpc<ExpiredSnapshot[]>("lotus_social_list_expired_snapshots", {
    p_retention_days: RETENTION_DAYS,
    p_limit: limit,
  });
}

/**
 * Remove os arquivos e só então marca o snapshot. Se a marcação for recusada
 * (a tarefa mudou durante a limpeza), o resultado é ok:false: os arquivos já foram
 * removidos e a tarefa precisa de conferência manual (sinalizada ao SOS).
 */
export async function cleanTask(db: Db, snapshot: ExpiredSnapshot): Promise<CleanOutcome> {
  const paths = [...new Set(snapshot.r_storage_paths)];
  try {
    for (let i = 0; i < paths.length; i += 100) {
      await db.remove(SOCIAL_CONFIG.snapshotBucket, paths.slice(i, i + 100));
    }
    const marked = await db.rpc<boolean>("lotus_social_mark_snapshot_deleted", {
      p_task_id: snapshot.r_task_id,
      p_published_at: snapshot.r_published_at,
      p_storage_paths: paths,
      p_retention_days: RETENTION_DAYS,
    });
    if (!marked) {
      return {
        taskId: snapshot.r_task_id,
        files: paths.length,
        ok: false,
        error: "A tarefa mudou durante a limpeza. Os arquivos já foram removidos; conferir a publicação.",
      };
    }
    return { taskId: snapshot.r_task_id, files: paths.length, ok: true };
  } catch (error) {
    return {
      taskId: snapshot.r_task_id,
      files: paths.length,
      ok: false,
      error: error instanceof Error ? error.message : "Falha desconhecida na limpeza.",
    };
  }
}
