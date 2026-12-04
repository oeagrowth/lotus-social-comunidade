// Utilitários de teste: fetch mockado (sem rede) e relógio controlado.
// Usado apenas pelos *_test.ts.

export interface RecordedCall {
  url: string;
  method: string;
  body: string | null;
  hasStreamBody: boolean;
  headers: Headers;
}

export function mockFetch(
  handler: (call: RecordedCall, init?: RequestInit) => Response | Promise<Response>,
): { fetch: typeof fetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const call: RecordedCall = {
      url,
      method: (init?.method ?? "GET").toUpperCase(),
      body: typeof init?.body === "string" ? init.body : null,
      hasStreamBody: init?.body instanceof ReadableStream,
      headers: new Headers(init?.headers),
    };
    calls.push(call);
    return await handler(call, init);
  };
  return { fetch: fn as typeof fetch, calls };
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * Simula um fetch abortado em voo: o relógio avança `ms` (o prazo pode vencer durante a chamada) e a
 * chamada falha com TimeoutError, como o AbortSignal.timeout faz no runtime.
 */
export function abortInFlight(tick: (ms: number) => void, ms: number): Promise<never> {
  tick(ms);
  return Promise.reject(new DOMException("The operation timed out.", "TimeoutError"));
}

/**
 * Resposta cujo corpo aborta na leitura (como o runtime faz quando o sinal dispara no meio do corpo).
 * `onRead` roda ao ler: serve para avançar o relógio antes do aborto.
 */
export function abortedBody(status: number, onRead: () => void = () => {}): Response {
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      onRead();
      controller.error(new DOMException("The operation timed out.", "TimeoutError"));
    },
  });
  return new Response(body, { status, headers: { "Content-Type": "application/json" } });
}

export function clock(startIso: string) {
  let time = Date.parse(startIso);
  return {
    now: () => new Date(time),
    sleep: (ms: number) => {
      time += ms;
      return Promise.resolve();
    },
    elapsedMs: (startMs: number) => time - startMs,
    startMs: time,
  };
}

export const SUPABASE_URL = "https://supa.test";
export const SERVICE_KEY = "service-role-test-key";
export const INTERNAL_KEY = "internal-test-key";
export const TEST_ENV = {
  supabaseUrl: SUPABASE_URL,
  serviceRoleKey: SERVICE_KEY,
  internalKey: INTERNAL_KEY,
};

// Asserções mínimas, sem dependência externa (a suíte roda sem rede).
export function assert(condition: unknown, message = "asserção falhou"): asserts condition {
  if (!condition) throw new Error(message);
}

export function assertEquals(actual: unknown, expected: unknown, message?: string): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(message ?? `esperado ${e}, obtido ${a}`);
}

export function assertNotEquals(actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) === JSON.stringify(expected)) {
    throw new Error(`não esperado ${JSON.stringify(expected)}`);
  }
}

export function assertStringIncludes(actual: string, fragment: string): void {
  if (!actual.includes(fragment)) throw new Error(`"${fragment}" não está em: ${actual.slice(0, 300)}`);
}

export function assertThrows(
  fn: () => unknown,
  ErrorClass?: new (...args: never[]) => Error,
  messageIncludes?: string,
): void {
  try {
    fn();
  } catch (error) {
    if (ErrorClass && !(error instanceof ErrorClass)) {
      throw new Error(`lançou tipo inesperado: ${(error as Error).name}`);
    }
    if (messageIncludes && !String((error as Error).message).includes(messageIncludes)) {
      throw new Error(`mensagem não contém "${messageIncludes}": ${(error as Error).message}`);
    }
    return;
  }
  throw new Error("esperava exceção, nenhuma lançada");
}

/** Conta fictícia usada nos testes (linha de public.lotus_accounts). */
export const TEST_IG_USER_ID = "1784100000000001";
export const TEST_FB_PAGE_ID = "1000000000000001";
export const TEST_ACCOUNT_ROW = {
  id: 96,
  account_key: "marca",
  label: "Marca Teste",
  instagram_username: "@marca",
  instagram_user_id: TEST_IG_USER_ID,
  facebook_page_id: TEST_FB_PAGE_ID,
  feed_channels: ["instagram", "facebook"],
  youtube_shorts: true,
  reel_cover: true,
  collaborators_enabled: true,
};
