// Autenticação das Edge Functions do Lotus Social.
// Aceita a chave interna (header x-lotus-social-key) ou o service role em Authorization: Bearer.
// Falha fechada: sem segredo configurado, nada é autorizado.

export interface LotusEnv {
  supabaseUrl: string;
  serviceRoleKey: string;
  internalKey: string;
}

export function readEnv(source: { get(name: string): string | undefined } = Deno.env): LotusEnv {
  return {
    supabaseUrl: (source.get("SUPABASE_URL") ?? "").replace(/\/+$/, ""),
    serviceRoleKey: source.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
    internalKey: source.get("LOTUS_SOCIAL_INTERNAL_KEY") ?? "",
  };
}

/** Comparação em tempo constante (não vaza tamanho/prefixo do segredo). */
export function timingSafeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  const length = Math.max(left.length, right.length);
  let diff = left.length ^ right.length;
  for (let i = 0; i < length; i++) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }
  return diff === 0;
}

export function isAuthorized(req: Request, env: LotusEnv): boolean {
  const provided = req.headers.get("x-lotus-social-key") ?? "";
  if (env.internalKey && provided && timingSafeEqual(provided, env.internalKey)) return true;

  const authorization = req.headers.get("Authorization") ?? "";
  const bearer = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  if (env.serviceRoleKey && bearer && timingSafeEqual(bearer, env.serviceRoleKey)) return true;

  return false;
}

export function unauthorizedResponse(): Response {
  return new Response(JSON.stringify({ ok: false, error: "Não autorizado." }), {
    status: 401,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}
