import { assertEquals, assertThrows } from "./testing.ts";
import {
  DeadlineError,
  expiredAbort,
  IRREVERSIBLE_MIN_MS,
  isAbortLikeError,
  isDeadlineAbort,
  makeDeadline,
} from "./deadline.ts";
import {
  assertIrreversibleWindow,
  failureResponse,
  parsePublishRequest,
  PUBLISH_MAX_TIMEOUT_MS,
  PublishError,
} from "./publish.ts";

const OWNER = "11111111-1111-4111-8111-111111111111";
const RUN = "22222222-2222-4222-8222-222222222222";

function body(extra: Record<string, unknown> = {}) {
  return { task_id: 7, run_id: RUN, owner: OWNER, channel: "instagram", ...extra };
}

Deno.test("reserve: prazo encurtado pela reserva, sem alterar o prazo original", () => {
  const t = 1_000;
  const d = makeDeadline(() => t, 11_000, () => new AbortController().signal);
  const r = d.reserve(3_000);
  assertEquals(r.deadlineMs, 8_000);
  assertEquals(r.remainingMs(), 7_000);
  assertEquals(d.deadlineMs, 11_000);
  assertEquals(d.remainingMs(), 10_000);
});

Deno.test("makeDeadline: restante = prazo - agora, pode ficar negativo", () => {
  let t = 1_000;
  const d = makeDeadline(() => t, 11_000, () => new AbortController().signal);
  assertEquals(d.deadlineMs, 11_000);
  assertEquals(d.remainingMs(), 10_000);
  t = 12_500;
  assertEquals(d.remainingMs(), -1_500);
});

Deno.test("makeDeadline: signal usa min(perCall, restante) e não chama o fetch quando o prazo acabou", () => {
  let t = 0;
  const requested: number[] = [];
  const signalFor = (ms: number) => {
    requested.push(ms);
    return new AbortController().signal;
  };
  const d = makeDeadline(() => t, 10_000, signalFor);

  d.signal(30_000); // restante 10 s < perCall: usa 10 s
  t = 7_000;
  d.signal(2_000); // restante 3 s: perCall de 2 s é menor, usa 2 s
  assertEquals(requested, [10_000, 2_000]);

  t = 9_500;
  d.signal(5_000); // restante 500 ms
  assertEquals(requested[2], 500);

  t = 10_000;
  assertThrows(() => d.signal(5_000), DeadlineError);
  assertEquals(requested.length, 3, "nenhum sinal novo depois do prazo");
});

Deno.test("parsePublishRequest: timeout_ms ausente vale o teto interno", () => {
  assertEquals(parsePublishRequest(body()).timeoutMs, PUBLISH_MAX_TIMEOUT_MS);
  assertEquals(PUBLISH_MAX_TIMEOUT_MS, 148_000);
});

Deno.test("parsePublishRequest: timeout_ms válido é aceito como está", () => {
  assertEquals(parsePublishRequest(body({ timeout_ms: 5_000 })).timeoutMs, 5_000);
  assertEquals(parsePublishRequest(body({ timeout_ms: 2_000 })).timeoutMs, 2_000);
});

Deno.test("parsePublishRequest: timeout_ms acima do teto é limitado ao teto (nunca o estende)", () => {
  assertEquals(parsePublishRequest(body({ timeout_ms: 999_999 })).timeoutMs, PUBLISH_MAX_TIMEOUT_MS);
});

Deno.test("parsePublishRequest: timeout_ms inválido é recusado como validação", () => {
  for (const bad of [1, 1_999, 10.5, "10", null, Number.NaN]) {
    assertThrows(
      () => parsePublishRequest(body({ timeout_ms: bad })),
      PublishError,
      undefined,
    );
  }
  try {
    parsePublishRequest(body({ timeout_ms: "10" }));
  } catch (e) {
    assertEquals((e as PublishError).stage, "validation");
  }
});

Deno.test("assertIrreversibleWindow: exige a margem mínima antes do passo irreversível", () => {
  let t = 0;
  const d = makeDeadline(() => t, IRREVERSIBLE_MIN_MS, () => new AbortController().signal);
  assertIrreversibleWindow(d); // restante == margem: permitido
  t = 1;
  assertThrows(() => assertIrreversibleWindow(d), DeadlineError);
});

Deno.test("parsePublishRequest: deadline_at ausente vale null (compatível com chamadas antigas)", () => {
  assertEquals(parsePublishRequest(body()).deadlineAt, null);
});

Deno.test("parsePublishRequest: deadline_at válido (epoch ms) é aceito", () => {
  assertEquals(parsePublishRequest(body({ deadline_at: 1_800_000_000_000 })).deadlineAt, 1_800_000_000_000);
});

Deno.test("parsePublishRequest: deadline_at inválido é recusado como validação", () => {
  for (const bad of [0, -1, "1800000000000", null, Number.NaN, Number.POSITIVE_INFINITY]) {
    try {
      parsePublishRequest(body({ deadline_at: bad }));
      throw new Error(`aceitou deadline_at=${String(bad)}`);
    } catch (e) {
      assertEquals((e as PublishError).stage, "validation");
    }
  }
});

Deno.test("failureResponse: DeadlineError vira code deadline com marked_publishing recebido", () => {
  const r = failureResponse(new DeadlineError("prazo"), false);
  assertEquals(r.code, "deadline");
  assertEquals(r.marked_publishing, false);
  assertEquals(r.stage, "before");
});

Deno.test("failureResponse: erro comum não ganha code deadline", () => {
  const r = failureResponse(new Error("falha qualquer"), true);
  assertEquals(r.code, undefined);
  assertEquals(r.stage, "after");
});

// ---------- abort por prazo absoluto em voo (rework R5) ----------

const timeoutErr = () => new DOMException("The operation timed out.", "TimeoutError");

Deno.test("signalInfo: cappedByDeadline só quando o restante é menor ou igual ao timeout individual", () => {
  const capped = makeDeadline(() => 0, 1_000, () => new AbortController().signal).signalInfo(30_000);
  assertEquals(capped.cappedByDeadline, true);
  const free = makeDeadline(() => 0, 60_000, () => new AbortController().signal).signalInfo(30_000);
  assertEquals(free.cappedByDeadline, false);
});

Deno.test("isDeadlineAbort: abort limitado pelo prazo absoluto (com o prazo ainda por vir) é prazo", () => {
  const aborted = AbortSignal.abort();
  const d = makeDeadline(() => 0, 1_000, () => aborted);
  const info = d.signalInfo(30_000);
  assertEquals(isDeadlineAbort(timeoutErr(), d, info), true);
});

Deno.test("isDeadlineAbort: timeout individual com prazo sobrando não é prazo", () => {
  const aborted = AbortSignal.abort();
  const d = makeDeadline(() => 0, 60_000, () => aborted);
  const info = d.signalInfo(30_000);
  assertEquals(isDeadlineAbort(timeoutErr(), d, info), false);
});

Deno.test("isDeadlineAbort: falha de rede comum não é prazo, mesmo com o prazo esgotado", () => {
  const d = makeDeadline(() => 0, 1_000, () => new AbortController().signal);
  const info = d.signalInfo(30_000);
  assertEquals(isDeadlineAbort(new TypeError("network down"), d, info), false);
});

Deno.test("isDeadlineAbort: abort com o prazo já esgotado é prazo; DeadlineError também", () => {
  let t = 0;
  const d = makeDeadline(() => t, 1_000, () => new AbortController().signal);
  const info = d.signalInfo(30_000);
  t = 2_000;
  assertEquals(isDeadlineAbort(timeoutErr(), d, info), true);
  assertEquals(isDeadlineAbort(new DeadlineError("x"), d, info), true);
});

Deno.test("expiredAbort: abort só conta com prazo esgotado; DeadlineError sempre conta", () => {
  let t = 0;
  const d = makeDeadline(() => t, 1_000, () => new AbortController().signal);
  assertEquals(expiredAbort(timeoutErr(), d), false);
  t = 1_000;
  assertEquals(expiredAbort(timeoutErr(), d), true);
  assertEquals(expiredAbort(new DeadlineError("x"), makeDeadline(() => 0, 1_000)), true);
  assertEquals(expiredAbort(new TypeError("x"), d), false);
  assertEquals(isAbortLikeError(timeoutErr()), true);
  assertEquals(isAbortLikeError(new Error("x")), false);
});
