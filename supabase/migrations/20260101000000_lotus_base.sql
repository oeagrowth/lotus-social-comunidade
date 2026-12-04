-- Lotus Social (comunidade) — esquema base.
-- Cria: schema private, contas, fila lotus_posts, credenciais no Vault e helpers.
-- Portado do Lotus Social V8 (Growth PWR), sem dependência do sistema de tarefas.

CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE EXTENSION IF NOT EXISTS pg_net;
CREATE EXTENSION IF NOT EXISTS supabase_vault;

CREATE SCHEMA IF NOT EXISTS private;
REVOKE ALL ON SCHEMA private FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 1. Contas (uma por marca/perfil). Substitui os projetos fixos do config.ts.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.lotus_accounts (
  account_key text PRIMARY KEY CHECK (account_key ~ '^[a-z0-9_]{2,50}$'),
  label text,
  instagram_username text,
  instagram_user_id text,      -- id da conta Instagram Business (guia da Meta)
  facebook_page_id text,       -- id da Página do Facebook
  feed_channels text[] NOT NULL DEFAULT ARRAY[]::text[],
  stories_channels text[] NOT NULL DEFAULT ARRAY[]::text[],
  youtube_shorts boolean NOT NULL DEFAULT false,
  reel_cover boolean NOT NULL DEFAULT true,
  collaborators_enabled boolean NOT NULL DEFAULT false,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT lotus_accounts_channels_check CHECK (
    feed_channels <@ ARRAY['instagram','facebook','linkedin_company','linkedin_personal']
    AND stories_channels <@ ARRAY['instagram','facebook']
  )
);

-- ---------------------------------------------------------------------------
-- 2. Fila. Substitui public.task_tasks da V8.
--    O estado do agendamento fica em metadata.social_scheduler, no MESMO formato
--    da V8, para que as funções de dispatch sejam portadas trocando só a tabela.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.lotus_posts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_key text NOT NULL REFERENCES public.lotus_accounts (account_key),
  source_ref text NOT NULL,             -- id da tarefa na origem (tabela ou ferramenta)
  title text,
  caption text,
  publication_type text NOT NULL CHECK (publication_type IN ('imagem','carrossel','reel','story_imagem','story_video')),
  scheduled_at timestamptz NOT NULL,
  -- Imagens: Canva OU URLs (media_urls). Um dos dois é obrigatório.
  canva_url text,
  canva_pages integer[],
  reel_cover_page integer,
  media_urls text[],
  youtube_title text,
  collaborators text[],
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,   -- social_scheduler (estado da V8)
  completed_at timestamptz,
  archived_at timestamptz,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT lotus_posts_source_unique UNIQUE (account_key, source_ref),
  CONSTRAINT lotus_posts_media_check CHECK (
    canva_url IS NOT NULL OR coalesce(array_length(media_urls, 1), 0) > 0
  )
);

CREATE INDEX IF NOT EXISTS idx_lotus_posts_active
  ON public.lotus_posts (scheduled_at)
  WHERE deleted_at IS NULL AND archived_at IS NULL AND completed_at IS NULL;

ALTER TABLE public.lotus_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.lotus_posts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.lotus_accounts, public.lotus_posts FROM anon, authenticated;

-- ---------------------------------------------------------------------------
-- 3. Credenciais (segredos no Vault). Igual à V8.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS private.social_account_credentials (
  account_key text NOT NULL,
  platform text NOT NULL,
  client_id text,
  access_token_secret_id uuid REFERENCES vault.secrets (id),
  refresh_token_secret_id uuid REFERENCES vault.secrets (id),
  client_secret_id uuid REFERENCES vault.secrets (id),
  access_token_expires_at timestamptz,
  meta jsonb NOT NULL DEFAULT '{}'::jsonb,
  refresh_lease_owner uuid,
  refresh_lease_expires_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT social_account_credentials_pkey PRIMARY KEY (account_key, platform),
  CONSTRAINT social_account_credentials_account_key_check
    CHECK (account_key ~ '^[a-z0-9_]{2,50}$'),
  CONSTRAINT social_account_credentials_platform_check
    CHECK (platform IN (
      'canva', 'instagram', 'facebook', 'youtube',
      'linkedin_company', 'linkedin_personal'
    ))
);

ALTER TABLE private.social_account_credentials ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private.social_account_credentials
  FROM PUBLIC, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 4. Helpers (copiados da V8)
-- ---------------------------------------------------------------------------

-- Texto ISO UTC com milissegundos e sufixo Z (formato usado em metadata).
CREATE OR REPLACE FUNCTION private.lotus_social_iso(p_value timestamptz)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $function$
  SELECT pg_catalog.to_char(p_value AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
$function$;

-- Converte texto em timestamptz sem erro: formato inválido ou data impossível
-- (ex.: 2020-13-40) vira NULL em vez de 22008.
CREATE OR REPLACE FUNCTION private.lotus_social_safe_timestamptz(p_value text)
RETURNS timestamptz
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $function$
BEGIN
  IF p_value IS NULL OR p_value !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$' THEN
    RETURN NULL;
  END IF;
  RETURN p_value::timestamptz;
EXCEPTION WHEN others THEN
  RETURN NULL;
END;
$function$;

-- Caminhos do snapshot (assets + capa do Reel), sem repetição e ordenados.
CREATE OR REPLACE FUNCTION private.lotus_social_snapshot_paths(p_scheduler jsonb)
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $function$
  SELECT COALESCE(array_agg(DISTINCT p ORDER BY p), ARRAY[]::text[])
  FROM (
    SELECT asset ->> 'storage_path' AS p
    FROM jsonb_array_elements(
      CASE
        WHEN jsonb_typeof(p_scheduler #> '{media_snapshot,assets}') = 'array'
        THEN p_scheduler #> '{media_snapshot,assets}'
        ELSE '[]'::jsonb
      END
    ) AS asset
    UNION ALL
    SELECT p_scheduler #>> '{media_snapshot,reel_cover_storage_path}'
  ) AS paths
  WHERE p IS NOT NULL AND p <> '';
$function$;

-- Lock transacional por conta e plataforma. Chave definida pelo contrato:
-- hashtext('lotus_social_token:' || account_key || ':' || platform).
CREATE OR REPLACE FUNCTION private.lotus_social_lock_token(
  p_account_key text,
  p_platform text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext('lotus_social_token:' || p_account_key || ':' || p_platform)
  );
END;
$function$;

-- Cria ou troca um segredo no Vault. p_value NULL mantém o segredo atual.
CREATE OR REPLACE FUNCTION private.lotus_social_put_secret(
  p_current uuid,
  p_name text,
  p_value text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_id uuid;
BEGIN
  IF p_value IS NULL THEN
    RETURN p_current;
  END IF;
  IF p_current IS NULL THEN
    v_id := vault.create_secret(
      p_value,
      p_name || ':' || pg_catalog.gen_random_uuid()::text,
      'Lotus Social V8'
    );
    RETURN v_id;
  END IF;
  PERFORM vault.update_secret(p_current, p_value);
  RETURN p_current;
END;
$function$;

-- ---------------------------------------------------------------------------
-- 3. Credenciais do Canva (token com lease + CAS)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION private.lotus_social_get_credentials(
  p_account_key text,
  p_platform text
)
RETURNS TABLE (
  r_account_key text,
  r_platform text,
  r_client_id text,
  r_client_secret text,
  r_access_token text,
  r_refresh_token text,
  r_access_token_expires_at timestamptz,
  r_refresh_lease_owner uuid,
  r_refresh_lease_expires_at timestamptz,
  r_meta jsonb
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  PERFORM private.lotus_social_lock_token(p_account_key, p_platform);

  RETURN QUERY
  SELECT
    c.account_key,
    c.platform,
    c.client_id,
    cs.decrypted_secret::text,
    ats.decrypted_secret::text,
    rts.decrypted_secret::text,
    c.access_token_expires_at,
    c.refresh_lease_owner,
    c.refresh_lease_expires_at,
    c.meta
  FROM private.social_account_credentials AS c
  LEFT JOIN vault.decrypted_secrets AS cs ON cs.id = c.client_secret_id
  LEFT JOIN vault.decrypted_secrets AS ats ON ats.id = c.access_token_secret_id
  LEFT JOIN vault.decrypted_secrets AS rts ON rts.id = c.refresh_token_secret_id
  WHERE c.account_key = p_account_key
    AND c.platform = p_platform;
END;
$function$;

-- Lease de renovação: apenas um processo renova por vez. Expira sozinho.
CREATE OR REPLACE FUNCTION private.lotus_social_acquire_refresh_lease(
  p_account_key text,
  p_platform text,
  p_owner uuid,
  p_seconds integer DEFAULT 60
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_rows integer;
BEGIN
  IF p_owner IS NULL THEN
    RAISE EXCEPTION 'p_owner é obrigatório';
  END IF;
  IF p_seconds IS NULL OR p_seconds < 5 OR p_seconds > 300 THEN
    RAISE EXCEPTION 'p_seconds deve estar entre 5 e 300';
  END IF;

  PERFORM private.lotus_social_lock_token(p_account_key, p_platform);

  UPDATE private.social_account_credentials AS c
  SET refresh_lease_owner = p_owner,
      refresh_lease_expires_at = pg_catalog.now() + pg_catalog.make_interval(secs => p_seconds),
      updated_at = pg_catalog.now()
  WHERE c.account_key = p_account_key
    AND c.platform = p_platform
    AND (
      c.refresh_lease_expires_at IS NULL
      OR c.refresh_lease_expires_at < pg_catalog.now()
      OR c.refresh_lease_owner = p_owner
    );

  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows = 1;
END;
$function$;

-- Libera o lease somente se ainda pertencer a p_owner.
CREATE OR REPLACE FUNCTION private.lotus_social_release_refresh_lease(
  p_account_key text,
  p_platform text,
  p_owner uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  PERFORM private.lotus_social_lock_token(p_account_key, p_platform);

  UPDATE private.social_account_credentials AS c
  SET refresh_lease_owner = NULL,
      refresh_lease_expires_at = NULL,
      updated_at = pg_catalog.now()
  WHERE c.account_key = p_account_key
    AND c.platform = p_platform
    AND c.refresh_lease_owner = p_owner;
END;
$function$;

-- Grava tokens renovados. Exige: lease vigente deste p_owner (senão false) e
-- refresh_token guardado igual ao esperado (CAS). Em ambos os casos de sucesso
-- libera o lease. Sem lease vigente nada é gravado.
CREATE OR REPLACE FUNCTION private.lotus_social_save_tokens(
  p_account_key text,
  p_platform text,
  p_expected_refresh_token text,
  p_access_token text,
  p_refresh_token text,
  p_access_token_expires_at timestamptz,
  p_owner uuid
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_row record;
  v_access_id uuid;
  v_refresh_id uuid;
BEGIN
  IF p_owner IS NULL THEN
    RETURN false;
  END IF;

  PERFORM private.lotus_social_lock_token(p_account_key, p_platform);

  SELECT c.*, rts.decrypted_secret::text AS current_refresh_token
    INTO v_row
  FROM private.social_account_credentials AS c
  LEFT JOIN vault.decrypted_secrets AS rts ON rts.id = c.refresh_token_secret_id
  WHERE c.account_key = p_account_key
    AND c.platform = p_platform
  FOR UPDATE OF c;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  -- Sem lease vigente deste processo: não grava.
  IF v_row.refresh_lease_owner IS DISTINCT FROM p_owner
     OR v_row.refresh_lease_expires_at IS NULL
     OR v_row.refresh_lease_expires_at <= pg_catalog.now() THEN
    RETURN false;
  END IF;

  -- CAS: outro processo já trocou o refresh_token. Não sobrescreve; libera o lease.
  IF v_row.current_refresh_token IS DISTINCT FROM p_expected_refresh_token THEN
    UPDATE private.social_account_credentials AS c
    SET refresh_lease_owner = NULL, refresh_lease_expires_at = NULL
    WHERE c.account_key = p_account_key AND c.platform = p_platform;
    RETURN false;
  END IF;

  v_access_id := private.lotus_social_put_secret(
    v_row.access_token_secret_id,
    'lotus_social:' || p_account_key || ':' || p_platform || ':access_token',
    p_access_token
  );
  v_refresh_id := private.lotus_social_put_secret(
    v_row.refresh_token_secret_id,
    'lotus_social:' || p_account_key || ':' || p_platform || ':refresh_token',
    p_refresh_token
  );

  UPDATE private.social_account_credentials AS c
  SET access_token_secret_id = v_access_id,
      refresh_token_secret_id = v_refresh_id,
      access_token_expires_at = p_access_token_expires_at,
      refresh_lease_owner = NULL,
      refresh_lease_expires_at = NULL,
      updated_at = pg_catalog.now()
  WHERE c.account_key = p_account_key
    AND c.platform = p_platform;

  RETURN true;
END;
$function$;

-- Cadastro idempotente de credenciais (operação manual via service_role, sem
-- wrapper público). Valores NULL mantêm o que já existe.
CREATE OR REPLACE FUNCTION private.lotus_social_store_credentials(
  p_account_key text,
  p_platform text,
  p_client_id text DEFAULT NULL,
  p_client_secret text DEFAULT NULL,
  p_access_token text DEFAULT NULL,
  p_refresh_token text DEFAULT NULL,
  p_access_token_expires_at timestamptz DEFAULT NULL,
  p_meta jsonb DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_row record;
  v_client_secret_id uuid;
  v_access_id uuid;
  v_refresh_id uuid;
BEGIN
  PERFORM private.lotus_social_lock_token(p_account_key, p_platform);

  INSERT INTO private.social_account_credentials (account_key, platform)
  VALUES (p_account_key, p_platform)
  ON CONFLICT (account_key, platform) DO NOTHING;

  SELECT * INTO v_row
  FROM private.social_account_credentials AS c
  WHERE c.account_key = p_account_key AND c.platform = p_platform
  FOR UPDATE;

  v_client_secret_id := private.lotus_social_put_secret(
    v_row.client_secret_id,
    'lotus_social:' || p_account_key || ':' || p_platform || ':client_secret',
    p_client_secret
  );
  v_access_id := private.lotus_social_put_secret(
    v_row.access_token_secret_id,
    'lotus_social:' || p_account_key || ':' || p_platform || ':access_token',
    p_access_token
  );
  v_refresh_id := private.lotus_social_put_secret(
    v_row.refresh_token_secret_id,
    'lotus_social:' || p_account_key || ':' || p_platform || ':refresh_token',
    p_refresh_token
  );

  UPDATE private.social_account_credentials AS c
  SET client_id = COALESCE(p_client_id, c.client_id),
      client_secret_id = v_client_secret_id,
      access_token_secret_id = v_access_id,
      refresh_token_secret_id = v_refresh_id,
      access_token_expires_at = COALESCE(p_access_token_expires_at, c.access_token_expires_at),
      meta = COALESCE(p_meta, c.meta),
      updated_at = pg_catalog.now()
  WHERE c.account_key = p_account_key
    AND c.platform = p_platform;
END;
$function$;

-- ---------------------------------------------------------------------------
-- 5. Permissões: funções privadas só para postgres (SQL Editor e pg_cron).
--    Os wrappers públicos para service_role entram com a migração do dispatch.
-- ---------------------------------------------------------------------------
DO $grants$
DECLARE
  v_fn regprocedure;
BEGIN
  FOR v_fn IN
    SELECT p.oid::regprocedure FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'private' AND p.proname LIKE 'lotus_social_%'
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role', v_fn);
  END LOOP;
END;
$grants$;
