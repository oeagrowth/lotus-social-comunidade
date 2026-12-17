// lotus-webhook: porta de entrada para ferramentas externas (Notion, ClickUp, Make, Zapier, planilha).
//
// POST com header x-lotus-key (segredo LOTUS_WEBHOOK_KEY, diferente da chave interna) e o JSON de
// templates/webhook-exemplo.json. Grava/atualiza o post em public.lotus_posts (chave única
// account_key + source_ref) e chama o lotus-social-intake com { post_id }.
// Post já concluído não é alterado (responde 409).

import { readEnv, timingSafeEqual, type LotusEnv } from "../_shared/lotus-social/auth.ts";

export interface WebhookDeps {
  env: LotusEnv;
  webhookKey: string;
  fetch: typeof fetch;
}

const TYPES = ["imagem", "carrossel", "reel", "reel_teste", "story_imagem", "story_video"];
const TIMEOUT_MS = 10_000;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

class InputError extends Error {}

function str(r: Record<string, unknown>, key: string, required = false, max = 5000): string | null {
  const v = r[key];
  if (v === undefined || v === null || (typeof v === "string" && v.trim() === "")) {
    if (required) throw new InputError(`Campo obrigatório: ${key}.`);
    return null;
  }
  if (typeof v !== "string") throw new InputError(`${key} deve ser texto.`);
  if (v.length > max) throw new InputError(`${key} passa do limite de ${max} caracteres.`);
  return v.trim();
}

function strList(r: Record<string, unknown>, key: string): string[] | null {
  const v = r[key];
  if (v === undefined || v === null) return null;
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw new InputError(`${key} deve ser lista de textos.`);
  return (v as string[]).map((x) => x.trim()).filter(Boolean);
}

function intList(r: Record<string, unknown>, key: string): number[] | null {
  const v = r[key];
  if (v === undefined || v === null) return null;
  if (!Array.isArray(v) || v.some((x) => !Number.isInteger(x) || (x as number) < 1)) {
    throw new InputError(`${key} deve ser lista de números inteiros maiores que zero.`);
  }
  return v as number[];
}

/** Valida o corpo e devolve a linha para lotus_posts. Validação de regras de rede fica no intake. */
export function parseWebhookBody(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new InputError("O corpo deve ser um objeto JSON.");
  const r = raw as Record<string, unknown>;
  const accountKey = str(r, "account_key", true, 50)!;
  if (!/^[a-z0-9_]{2,50}$/.test(accountKey)) throw new InputError("account_key inválido.");
  const type = str(r, "publication_type", true, 20)!;
  if (!TYPES.includes(type)) throw new InputError("publication_type deve ser: " + TYPES.join(", ") + ".");
  const scheduledAt = str(r, "scheduled_at", true, 40)!;
  if (Number.isNaN(Date.parse(scheduledAt))) throw new InputError("scheduled_at deve ser data ISO, ex.: 2027-01-15T12:00:00-03:00.");
  const canvaUrl = str(r, "canva_url", false, 500);
  const mediaUrls = strList(r, "media_urls");
  if (!canvaUrl && !(mediaUrls && mediaUrls.length > 0)) throw new InputError("Envie canva_url ou media_urls.");
  const cover = r.reel_cover_page;
  if (cover !== undefined && cover !== null && (!Number.isInteger(cover) || (cover as number) < 1)) {
    throw new InputError("reel_cover_page deve ser inteiro maior que zero.");
  }
  return {
    account_key: accountKey,
    source_ref: str(r, "source_ref", true, 200),
    title: str(r, "title", false, 300),
    caption: str(r, "caption", false, 5000),
    publication_type: type,
    scheduled_at: new Date(scheduledAt).toISOString(),
    canva_url: canvaUrl,
    canva_pages: intList(r, "canva_pages"),
    reel_cover_page: cover ?? null,
    media_urls: mediaUrls,
    youtube_title: str(r, "youtube_title", false, 300),
    collaborators: strList(r, "collaborators"),
    updated_at: new Date().toISOString(),
  };
}

export async function handleWebhook(req: Request, overrides?: Partial<WebhookDeps>): Promise<Response> {
  const deps: WebhookDeps = {
    env: overrides?.env ?? readEnv(),
    webhookKey: overrides?.webhookKey ?? Deno.env.get("LOTUS_WEBHOOK_KEY") ?? "",
    fetch: overrides?.fetch ?? fetch,
  };
  if (req.method !== "POST") return json(405, { ok: false, error: "Método não permitido." });
  const provided = req.headers.get("x-lotus-key") ?? "";
  if (!deps.webhookKey || !provided || !timingSafeEqual(provided, deps.webhookKey)) {
    return json(401, { ok: false, error: "Não autorizado." });
  }

  let row: Record<string, unknown>;
  try {
    row = parseWebhookBody(await req.json().catch(() => {
      throw new InputError("Corpo JSON inválido.");
    }));
  } catch (err) {
    if (err instanceof InputError) return json(400, { ok: false, error: err.message });
    throw err;
  }

  const base = deps.env.supabaseUrl;
  const auth = { apikey: deps.env.serviceRoleKey, Authorization: `Bearer ${deps.env.serviceRoleKey}` };

  // Não altera post concluído.
  const existing = await deps.fetch(
    `${base}/rest/v1/lotus_posts?select=id,completed_at&account_key=eq.${encodeURIComponent(String(row.account_key))}` +
      `&source_ref=eq.${encodeURIComponent(String(row.source_ref))}`,
    { headers: auth, signal: AbortSignal.timeout(TIMEOUT_MS) },
  );
  if (!existing.ok) return json(502, { ok: false, error: "Falha ao ler a fila." });
  const found = (await existing.json()) as Array<{ id: number; completed_at: string | null }>;
  if (found[0]?.completed_at) return json(409, { ok: false, error: "Este post já foi publicado.", post_id: found[0].id });

  const upsert = await deps.fetch(`${base}/rest/v1/lotus_posts?on_conflict=account_key,source_ref`, {
    method: "POST",
    headers: {
      ...auth,
      "Content-Type": "application/json",
      Prefer: "resolution=merge-duplicates,return=representation",
    },
    body: JSON.stringify(row),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!upsert.ok) {
    const status = upsert.status === 409 || upsert.status === 400 ? 400 : 502;
    await upsert.text().catch(() => "");
    return json(status, { ok: false, error: "Não foi possível gravar o post (confira account_key e os campos)." });
  }
  const saved = (await upsert.json()) as Array<{ id: number }>;
  const postId = saved[0]?.id;
  if (!postId) return json(502, { ok: false, error: "O banco não devolveu o id do post." });

  const intake = await deps.fetch(`${base}/functions/v1/lotus-social-intake`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-lotus-social-key": deps.env.internalKey },
    body: JSON.stringify({ post_id: postId }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  }).catch(() => null);
  const intakeBody = intake ? await intake.json().catch(() => ({})) : {};
  return json(intake?.ok ? 202 : 200, {
    ok: Boolean(intake?.ok),
    post_id: postId,
    intake: intakeBody,
  });
}
