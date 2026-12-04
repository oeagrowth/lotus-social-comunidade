// lotus-sos: avisa quando um post falha ou precisa de revisão.
//
// Destino (configurado pela skill configurar-lotus, como segredos da função):
//   LOTUS_SOS_SLACK_WEBHOOK_URL  webhook de entrada do Slack (POST { text })
//   LOTUS_SOS_WEBHOOK_URL        qualquer outro webhook https (POST JSON com os campos do aviso)
// Sem nenhum dos dois, o aviso só vai para o log da função (painel do Supabase).
// Nunca expõe tokens: as mensagens chegam já sanitizadas pelas funções que chamam.

import { isAuthorized, readEnv, type LotusEnv, unauthorizedResponse } from "../_shared/lotus-social/auth.ts";

export interface SosDeps {
  env: LotusEnv;
  slackWebhookUrl: string;
  webhookUrl: string;
  fetch: typeof fetch;
}

interface SosBody {
  source: string;
  title: string;
  message: string;
  task_id: number | null;
  project_id: number | null;
  run_id: string | null;
  dry_run: boolean;
}

const MAX_TEXT = 1000;
const SEND_TIMEOUT_MS = 4_000;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function text(value: unknown, max = MAX_TEXT): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function intOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : null;
}

export function parseSosBody(raw: unknown): SosBody | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const message = text(r.message);
  if (!message) return null;
  return {
    source: text(r.source, 80) || "lotus",
    title: text(r.title, 200) || "Lotus Social: aviso",
    message,
    task_id: intOrNull(r.task_id),
    project_id: intOrNull(r.project_id),
    run_id: text(r.run_id, 80) || null,
    dry_run: r.dry_run === true,
  };
}

export function formatSos(body: SosBody): string {
  const lines = [`:rotating_light: *${body.title}*`, body.message];
  if (body.task_id !== null) lines.push(`Post: ${body.task_id} (tabela lotus_posts)`);
  lines.push(`Origem: ${body.source}`);
  return lines.join("\n");
}

function isHttps(url: string): boolean {
  try {
    return new URL(url).protocol === "https:";
  } catch {
    return false;
  }
}

async function post(deps: SosDeps, url: string, payload: unknown): Promise<boolean> {
  try {
    const res = await deps.fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    await res.text().catch(() => "");
    return res.ok;
  } catch {
    return false;
  }
}

export async function handleSos(req: Request, overrides?: Partial<SosDeps>): Promise<Response> {
  const deps: SosDeps = {
    env: overrides?.env ?? readEnv(),
    slackWebhookUrl: overrides?.slackWebhookUrl ?? Deno.env.get("LOTUS_SOS_SLACK_WEBHOOK_URL") ?? "",
    webhookUrl: overrides?.webhookUrl ?? Deno.env.get("LOTUS_SOS_WEBHOOK_URL") ?? "",
    fetch: overrides?.fetch ?? fetch,
  };
  if (req.method !== "POST") return json(405, { ok: false, error: "Método não permitido." });
  if (!isAuthorized(req, deps.env)) return unauthorizedResponse();

  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return json(400, { ok: false, error: "Corpo JSON inválido." });
  }
  const body = parseSosBody(raw);
  if (!body) return json(400, { ok: false, error: "Envie ao menos message." });

  const textOut = formatSos(body);
  if (body.dry_run) return json(200, { ok: true, dry_run: true, text: textOut });

  // Sempre registra no log, mesmo com destino configurado.
  console.warn(JSON.stringify({ lotus_sos: body }));

  if (isHttps(deps.slackWebhookUrl)) {
    const sent = await post(deps, deps.slackWebhookUrl, { text: textOut });
    if (sent) return json(200, { ok: true, sent: true, transport: "slack_webhook" });
  }
  if (isHttps(deps.webhookUrl)) {
    const sent = await post(deps, deps.webhookUrl, { ...body, text: textOut });
    if (sent) return json(200, { ok: true, sent: true, transport: "webhook" });
    return json(502, { ok: false, sent: false, transport: "webhook", error: "O webhook recusou o aviso." });
  }
  return json(200, { ok: true, sent: false, transport: "log" });
}
