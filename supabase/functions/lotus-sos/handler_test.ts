import { assertEquals } from "jsr:@std/assert@1";
import { handleSos } from "./handler.ts";

const env = { supabaseUrl: "https://x.supabase.co", serviceRoleKey: "srk", internalKey: "k" };

function req(body: unknown, key = "k"): Request {
  return new Request("https://x/functions/v1/lotus-sos", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-lotus-social-key": key },
    body: JSON.stringify(body),
  });
}

Deno.test("sem chave: 401", async () => {
  const res = await handleSos(req({ message: "x" }, "errada"), { env, slackWebhookUrl: "", webhookUrl: "" });
  assertEquals(res.status, 401);
});

Deno.test("sem destino: só log", async () => {
  const res = await handleSos(req({ message: "falhou" }), { env, slackWebhookUrl: "", webhookUrl: "" });
  assertEquals((await res.json()).transport, "log");
});

Deno.test("slack webhook recebe o texto", async () => {
  const calls: string[] = [];
  const fakeFetch = ((url: string, init: RequestInit) => {
    calls.push(String(url) + " " + String(init.body));
    return Promise.resolve(new Response("ok"));
  }) as unknown as typeof fetch;
  const res = await handleSos(req({ title: "T", message: "falhou", task_id: 7 }), {
    env,
    slackWebhookUrl: "https://hooks.slack.com/services/x",
    webhookUrl: "",
    fetch: fakeFetch,
  });
  assertEquals((await res.json()).transport, "slack_webhook");
  assertEquals(calls.length, 1);
  assertEquals(calls[0].includes("Post: 7"), true);
});

Deno.test("webhook http (não https) é ignorado", async () => {
  const res = await handleSos(req({ message: "falhou" }), { env, slackWebhookUrl: "http://inseguro", webhookUrl: "" });
  assertEquals((await res.json()).transport, "log");
});
