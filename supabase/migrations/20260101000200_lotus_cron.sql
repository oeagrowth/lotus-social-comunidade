-- Lotus Social (comunidade) — agendamentos no pg_cron.
-- Os jobs só fazem chamada HTTP quando há trabalho (guardas da V8) e quando os
-- segredos abaixo existem no Vault. Sem segredo, o job roda e não faz nada.
--
-- Segredos (a skill configurar-lotus cria os dois):
--   lotus_project_url          ex.: https://<ref>.supabase.co
--   lotus_social_internal_key  chave aleatória que as Edge Functions conferem

CREATE OR REPLACE FUNCTION private.lotus_secret(p_name text)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT s.decrypted_secret FROM vault.decrypted_secrets AS s WHERE s.name = p_name LIMIT 1;
$function$;

-- Chama uma Edge Function com a chave interna. Retorna o id do pedido no pg_net,
-- ou NULL se a configuração ainda não foi feita.
CREATE OR REPLACE FUNCTION private.lotus_call(
  p_function text,
  p_body jsonb DEFAULT '{}'::jsonb,
  p_timeout_ms integer DEFAULT 30000
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_url text := private.lotus_secret('lotus_project_url');
  v_key text := private.lotus_secret('lotus_social_internal_key');
BEGIN
  IF v_url IS NULL OR v_key IS NULL THEN
    RETURN NULL;
  END IF;
  RETURN net.http_post(
    url := pg_catalog.rtrim(v_url, '/') || '/functions/v1/' || p_function,
    headers := pg_catalog.jsonb_build_object(
      'Content-Type', 'application/json',
      'x-lotus-social-key', v_key
    ),
    body := p_body,
    timeout_milliseconds := p_timeout_ms
  );
END;
$function$;

REVOKE ALL ON FUNCTION private.lotus_secret(text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.lotus_call(text, jsonb, integer) FROM PUBLIC, anon, authenticated, service_role;

-- Reagendar é seguro: cron.schedule com o mesmo nome substitui o job.
SELECT cron.schedule(
  'lotus-resume-exports',
  '* * * * *',
  $cron$
    SELECT private.lotus_call('lotus-social-intake', '{"action": "resume_exports", "limit": 5}'::jsonb, 30000)
    WHERE private.lotus_social_has_export_work();
  $cron$
);

SELECT cron.schedule(
  'lotus-dispatcher',
  '* * * * *',
  $cron$
    SELECT private.lotus_call('lotus-dispatcher', '{}'::jsonb, 125000)
    WHERE private.lotus_social_has_dispatcher_work();
  $cron$
);

-- 09h00 UTC = 06h00 de Brasília.
SELECT cron.schedule(
  'lotus-storage-clean',
  '0 9 * * *',
  $cron$
    SELECT private.lotus_call('lotus-storage-clean', '{}'::jsonb, 30000);
  $cron$
);

-- Bucket das mídias congeladas de cada post. Público porque a Meta baixa a mídia pela URL.
-- A função lotus-storage-clean apaga os arquivos 30 dias depois da publicação.
DO $bucket$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'storage') THEN
    INSERT INTO storage.buckets (id, name, public)
    VALUES ('lotus-social-snapshots', 'lotus-social-snapshots', true)
    ON CONFLICT (id) DO NOTHING;
  END IF;
END;
$bucket$;
