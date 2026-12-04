-- Lotus Social (comunidade) — fila, dispatch e publicação.
-- Portado das migrações V8 do Growth PWR (versão final de cada função).
-- Mudanças: public.task_tasks -> public.lotus_posts; projetos fixos -> public.lotus_accounts
-- (project_id = lotus_accounts.id); concluir = lotus_posts.completed_at (sem colunas de quadro).

ALTER TABLE public.lotus_accounts
  ADD COLUMN IF NOT EXISTS id bigint GENERATED ALWAYS AS IDENTITY UNIQUE;

GRANT USAGE ON SCHEMA private TO service_role;

CREATE INDEX IF NOT EXISTS idx_lotus_posts_v8_active_status
  ON public.lotus_posts ((metadata -> 'social_scheduler' ->> 'status'), id)
  WHERE deleted_at IS NULL
    AND (metadata -> 'social_scheduler' ->> 'version') = '8'
    AND (metadata -> 'social_scheduler' ->> 'status') IN ('pending', 'processing', 'exporting', 'needs_review');

CREATE OR REPLACE FUNCTION private.lotus_social_assert_export_owner(
  p_sched jsonb,
  p_intake_run_id text,
  p_lease_owner text
)
RETURNS void
LANGUAGE plpgsql
SET search_path = ''
AS $function$
BEGIN
  IF p_intake_run_id IS NULL OR p_lease_owner IS NULL
     OR p_sched ->> 'status' IS DISTINCT FROM 'exporting'
     OR p_sched ->> 'intake_run_id' IS DISTINCT FROM p_intake_run_id
     OR p_sched ->> 'export_lease_owner' IS DISTINCT FROM p_lease_owner
     OR COALESCE(
          private.lotus_social_safe_timestamptz(p_sched ->> 'export_lease_expires_at') > pg_catalog.now(),
          false
        ) IS NOT TRUE
  THEN
    RAISE EXCEPTION USING
      ERRCODE = 'P0409',
      MESSAGE = 'Execução de intake obsoleta ou lease de outro worker.';
  END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION private.lotus_social_claim_due_tasks(
  p_limit integer DEFAULT 20,
  p_project_ids bigint[] DEFAULT NULL
)
RETURNS SETOF public.lotus_posts
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_stale_before timestamptz := pg_catalog.now() - pg_catalog.make_interval(mins => 20);
  v_now_text text := private.lotus_social_iso(pg_catalog.now());
  v_recovered integer;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 100 THEN
    RAISE EXCEPTION 'p_limit deve estar entre 1 e 100';
  END IF;

  v_recovered := private.lotus_social_recover_stuck_publishing();

  RETURN QUERY
  WITH picked AS (
    SELECT task_row.id, task_row.metadata, task_row.metadata -> 'social_scheduler' AS sched
    FROM public.lotus_posts AS task_row
  INNER JOIN public.lotus_accounts AS social_project
    ON social_project.account_key = task_row.account_key
   AND social_project.active
  WHERE task_row.deleted_at IS NULL
      AND task_row.archived_at IS NULL
      AND task_row.completed_at IS NULL
      AND (p_project_ids IS NULL OR social_project.id = ANY (p_project_ids))
      AND task_row.metadata -> 'social_scheduler' ->> 'version' = '8'
      AND task_row.metadata -> 'social_scheduler' ->> 'account_key' = social_project.account_key
      AND task_row.metadata -> 'social_scheduler' ->> 'status' IN ('pending', 'processing')
      AND NOT EXISTS (
        SELECT 1
        FROM jsonb_each(
          CASE
            WHEN jsonb_typeof(task_row.metadata #> '{social_scheduler,platform_results}') = 'object'
            THEN task_row.metadata #> '{social_scheduler,platform_results}'
            ELSE '{}'::jsonb
          END
        ) AS busy(key, value)
        WHERE busy.value ->> 'status' = 'publishing'
      )
      AND (
        task_row.metadata -> 'social_scheduler' ->> 'status' = 'pending'
        OR (
          task_row.metadata -> 'social_scheduler' ->> 'status' = 'processing'
          AND COALESCE(
            private.lotus_social_safe_timestamptz(
              task_row.metadata -> 'social_scheduler' ->> 'processing_started_at'
            ) < v_stale_before,
            TRUE
          )
        )
      )
      AND COALESCE(
        private.lotus_social_safe_timestamptz(
          task_row.metadata -> 'social_scheduler' ->> 'scheduled_at'
        ) <= v_now,
        FALSE
      )
    ORDER BY
      private.lotus_social_safe_timestamptz(task_row.metadata -> 'social_scheduler' ->> 'scheduled_at') ASC,
      task_row.id ASC
    LIMIT p_limit
    FOR UPDATE OF task_row SKIP LOCKED
  ),
  updated AS (
    UPDATE public.lotus_posts AS t
    SET metadata = jsonb_set(
          t.metadata,
          '{social_scheduler}',
          p.sched || jsonb_build_object(
            'status', 'processing',
            'processing_started_at', v_now_text,
            'recovery_count',
              COALESCE(
                CASE WHEN (p.sched ->> 'recovery_count') ~ '^[0-9]{1,6}$'
                     THEN (p.sched ->> 'recovery_count')::integer END,
                0
              ) + CASE WHEN p.sched ->> 'status' = 'processing' THEN 1 ELSE 0 END,
            'last_recovery_action',
              CASE
                WHEN p.sched ->> 'status' <> 'processing' THEN 'new'
                WHEN EXISTS (
                  SELECT 1
                  FROM unnest(ARRAY(SELECT jsonb_array_elements_text(
                    COALESCE(p.sched -> 'required_channels', '[]'::jsonb)))) AS ch(channel)
                ) AND NOT EXISTS (
                  SELECT 1
                  FROM unnest(ARRAY(SELECT jsonb_array_elements_text(
                    COALESCE(p.sched -> 'required_channels', '[]'::jsonb)))) AS ch(channel)
                  WHERE COALESCE(p.sched #>> ARRAY['platform_results', ch.channel, 'status'], '') <> 'published'
                ) THEN 'finalize'
                ELSE 'resume'
              END
          )
        ),
        updated_at = v_now
    FROM picked AS p
    WHERE t.id = p.id
    RETURNING t.*
  )
  SELECT u.*
  FROM updated AS u
  WHERE u.metadata -> 'social_scheduler' ->> 'status' = 'processing';
END;
$function$;

CREATE OR REPLACE FUNCTION private.lotus_social_claim_exporting_tasks(
  p_limit integer,
  p_lease_seconds integer,
  p_lease_owner text
)
RETURNS SETOF public.lotus_posts
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 10 THEN
    RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'p_limit deve estar entre 1 e 10.';
  END IF;
  IF p_lease_seconds IS NULL OR p_lease_seconds < 5 OR p_lease_seconds > 300 THEN
    RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'p_lease_seconds deve estar entre 5 e 300.';
  END IF;
  IF COALESCE(btrim(p_lease_owner), '') = '' THEN
    RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'p_lease_owner é obrigatório.';
  END IF;

  -- prev_claimed_at guarda o carimbo ANTES deste claim; o RETURN final usa essa ordem,
  -- então o retorno é determinístico mesmo com p_limit > 1.
  RETURN QUERY
  WITH picked AS (
    SELECT t.id,
      COALESCE(private.lotus_social_safe_timestamptz(t.metadata -> 'social_scheduler' ->> 'export_claimed_at'),
        '-infinity'::timestamptz) AS prev_claimed_at
    FROM public.lotus_posts AS t
    WHERE t.deleted_at IS NULL
      AND t.metadata -> 'social_scheduler' ->> 'version' = '8'
      AND t.metadata -> 'social_scheduler' ->> 'status' = 'exporting'
      AND COALESCE(
        private.lotus_social_safe_timestamptz(t.metadata -> 'social_scheduler' ->> 'export_lease_expires_at')
          > pg_catalog.now(),
        false
      ) IS NOT TRUE
    ORDER BY prev_claimed_at ASC, t.id ASC
    LIMIT p_limit
    FOR UPDATE OF t SKIP LOCKED
  ),
  updated AS (
    UPDATE public.lotus_posts AS t
    SET metadata = jsonb_set(
          t.metadata,
          '{social_scheduler}',
          t.metadata -> 'social_scheduler' || jsonb_build_object(
            'export_lease_owner', p_lease_owner,
            'export_lease_expires_at',
              private.lotus_social_iso(pg_catalog.now() + pg_catalog.make_interval(secs => p_lease_seconds)),
            'export_claimed_at', private.lotus_social_iso(pg_catalog.now())
          )
        ),
        updated_at = pg_catalog.now()
    FROM picked
    WHERE t.id = picked.id
    RETURNING t.*
  )
  SELECT u.*
  FROM updated AS u
  JOIN picked AS p ON p.id = u.id
  ORDER BY p.prev_claimed_at ASC, u.id ASC;
END;
$function$;

-- Comunidade: não há quadro/colunas. "Concluir" = marcar lotus_posts.completed_at.
-- p_completed_column_id é ignorado (mantido só pela assinatura usada no dispatch).
CREATE OR REPLACE FUNCTION private.lotus_social_complete_project_link(
  p_task_id bigint,
  p_project_id bigint,
  p_completed_column_id bigint
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_rows integer;
BEGIN
  IF p_project_id IS NULL THEN
    RETURN 'missing_route';
  END IF;
  UPDATE public.lotus_posts AS p
  SET completed_at = COALESCE(p.completed_at, pg_catalog.now()),
      updated_at = pg_catalog.now()
  WHERE p.id = p_task_id
    AND p.deleted_at IS NULL
    AND p.archived_at IS NULL;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN CASE WHEN v_rows = 1 THEN 'moved' ELSE 'missing_link' END;
END;
$function$;

CREATE OR REPLACE FUNCTION private.lotus_social_dispatch_all_published(p_sched jsonb)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT CASE
    WHEN jsonb_typeof(p_sched -> 'required_channels') IS DISTINCT FROM 'array' THEN false
    WHEN jsonb_array_length(p_sched -> 'required_channels') = 0 THEN false
    ELSE NOT EXISTS (
      SELECT 1
      FROM jsonb_array_elements_text(p_sched -> 'required_channels') AS ch(channel)
      WHERE COALESCE(p_sched #>> ARRAY['platform_results', ch.channel, 'status'], '') <> 'published'
    )
  END;
$function$;

CREATE OR REPLACE FUNCTION private.lotus_social_dispatch_assert_channel(
  p_sched jsonb,
  p_channel text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  IF p_channel IS NULL OR p_channel NOT IN ('instagram', 'facebook', 'youtube') THEN
    RAISE EXCEPTION 'canal % inválido para publicação', p_channel USING ERRCODE = '22023';
  END IF;

  IF NOT (COALESCE(p_sched -> 'required_channels', '[]'::jsonb) ? p_channel) THEN
    RAISE EXCEPTION 'canal % não exigido por esta task', p_channel USING ERRCODE = '22023';
  END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION private.lotus_social_dispatch_assert_run(
  p_sched jsonb,
  p_run_id text,
  p_owner uuid,
  p_need_lease boolean
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_lease timestamptz;
BEGIN
  IF p_run_id IS NULL
     OR p_owner IS NULL
     OR p_sched ->> 'dispatch_run_id' IS DISTINCT FROM p_run_id
     OR p_sched ->> 'lease_owner' IS DISTINCT FROM p_owner::text THEN
    RAISE EXCEPTION 'execução % não é dona desta task (mudou ou nunca foi iniciada)', p_run_id
      USING ERRCODE = 'P0409';
  END IF;

  IF p_need_lease THEN
    v_lease := private.lotus_social_safe_timestamptz(p_sched ->> 'lease_expires_at');
    IF v_lease IS NULL OR v_lease <= pg_catalog.now() THEN
      RAISE EXCEPTION 'lease da execução % expirou', p_run_id USING ERRCODE = 'P0409';
    END IF;
  END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION private.lotus_social_dispatch_channel_begin(
  p_task_id bigint,
  p_run_id text,
  p_owner uuid,
  p_channel text
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_task public.lotus_posts;
  v_sched jsonb;
  v_prev jsonb;
  v_status text;
BEGIN
  v_task := private.lotus_social_dispatch_lock_task(p_task_id);
  v_sched := v_task.metadata -> 'social_scheduler';
  PERFORM private.lotus_social_dispatch_assert_channel(v_sched, p_channel);
  PERFORM private.lotus_social_dispatch_assert_run(v_sched, p_run_id, p_owner, true);

  IF v_sched ->> 'status' IS DISTINCT FROM 'processing' THEN
    RAISE EXCEPTION 'task % não está em processing', p_task_id USING ERRCODE = 'P0409';
  END IF;

  v_prev := COALESCE(v_sched #> ARRAY['platform_results', p_channel], '{}'::jsonb);
  v_status := v_prev ->> 'status';

  IF v_status = 'published' THEN
    RETURN 'published';
  END IF;

  IF v_status IS NOT NULL AND v_status NOT IN ('pending', 'failed', 'processing') THEN
    RAISE EXCEPTION 'canal % em estado %, não pode iniciar', p_channel, v_status USING ERRCODE = 'P0409';
  END IF;

  v_sched := private.lotus_social_dispatch_set_channel(
    v_sched,
    p_channel,
    (v_prev - 'error' - 'failed_at' - 'failure_kind' - 'deferred_at')
    || jsonb_build_object(
      'status', 'processing',
      'started_at', private.lotus_social_iso(pg_catalog.now()),
      'attempts',
        COALESCE(
          CASE WHEN (v_prev ->> 'attempts') ~ '^[0-9]{1,6}$' THEN (v_prev ->> 'attempts')::integer END,
          0
        ) + 1,
      'run_id', p_run_id
    )
  );

  PERFORM private.lotus_social_dispatch_write(p_task_id, v_sched);
  RETURN 'processing';
END;
$function$;

CREATE OR REPLACE FUNCTION private.lotus_social_dispatch_channel_finish(
  p_task_id bigint,
  p_run_id text,
  p_owner uuid,
  p_channel text,
  p_outcome text,
  p_result jsonb DEFAULT '{}'::jsonb,
  p_error text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_task public.lotus_posts;
  v_sched jsonb;
  v_prev jsonb;
  v_status text;
  v_error text := left(COALESCE(NULLIF(p_error, ''), 'erro sem detalhe'), 500);
  v_kind text;
  v_project_id bigint;
  v_completed_column_id bigint;
  v_link text := NULL;
  v_now text := private.lotus_social_iso(pg_catalog.now());
  v_pending jsonb;
BEGIN
  IF p_outcome IS NULL OR p_outcome NOT IN ('published', 'error', 'deferred') THEN
    RAISE EXCEPTION 'p_outcome deve ser published, error ou deferred' USING ERRCODE = '22023';
  END IF;

  v_task := private.lotus_social_dispatch_lock_task(p_task_id);
  v_sched := v_task.metadata -> 'social_scheduler';
  PERFORM private.lotus_social_dispatch_assert_channel(v_sched, p_channel);
  PERFORM private.lotus_social_dispatch_assert_run(v_sched, p_run_id, p_owner, false);

  v_prev := COALESCE(v_sched #> ARRAY['platform_results', p_channel], '{}'::jsonb);
  v_status := v_prev ->> 'status';

  IF p_outcome = 'deferred' THEN
    -- Só antes do passo irreversível: canal em processing volta a pending, sem publicar e sem falha.
    IF v_status IS DISTINCT FROM 'processing' THEN
      RAISE EXCEPTION 'canal % em estado %, não pode ser adiado (só processing)',
        p_channel, COALESCE(v_status, 'vazio') USING ERRCODE = 'P0409';
    END IF;

    -- Container de vídeo (Reel/story) criado e ainda não publicado: só o id numérico e a data, validados.
    -- Sem container válido em p_result, o container já guardado segue (ex.: o adiamento veio sem janela).
    v_pending := private.lotus_social_dispatch_pending_container(p_result);
    v_sched := private.lotus_social_dispatch_set_channel(
      v_sched,
      p_channel,
      (v_prev - 'started_at' - 'run_id' - 'error' - 'failed_at' - 'failure_kind')
      || v_pending
      || jsonb_build_object(
        'status', 'pending',
        'deferred_at', v_now,
        'attempts', GREATEST(
          COALESCE(
            CASE WHEN (v_prev ->> 'attempts') ~ '^[0-9]{1,6}$' THEN (v_prev ->> 'attempts')::integer END,
            0
          ) - 1,
          0
        )
      )
    );

    PERFORM private.lotus_social_dispatch_write(p_task_id, v_sched);
    RETURN jsonb_build_object(
      'outcome', 'deferred',
      'channel', p_channel,
      'task_status', v_sched ->> 'status',
      'completion', NULL
    );
  END IF;

  IF p_outcome = 'published' THEN
    IF v_status = 'published' THEN
      RETURN jsonb_build_object('outcome', 'published', 'channel', p_channel,
                                'task_status', v_sched ->> 'status', 'completion', NULL);
    END IF;
    IF v_status IS DISTINCT FROM 'publishing' THEN
      RAISE EXCEPTION 'canal % sem publishing antes do resultado (estado: %)',
        p_channel, COALESCE(v_status, 'vazio') USING ERRCODE = 'P0409';
    END IF;

    -- Publicado: o container pendente deixa de existir (removido também de p_result, se viesse).
    v_sched := private.lotus_social_dispatch_set_channel(
      v_sched,
      p_channel,
      ((v_prev - 'error' - 'failed_at' - 'failure_kind')
      || COALESCE(p_result, '{}'::jsonb)
      || jsonb_build_object('status', 'published', 'published_at', v_now))
      - 'pending_container_id' - 'pending_container_created_at'
    );

    IF private.lotus_social_dispatch_all_published(v_sched) THEN
      v_project_id := NULLIF(v_sched ->> 'project_id', '')::bigint;
      v_completed_column_id := NULLIF(v_sched ->> 'completed_column_id', '')::bigint;

      v_link := private.lotus_social_complete_project_link(p_task_id, v_project_id, v_completed_column_id);

      v_sched := v_sched || jsonb_build_object(
        'status', 'published',
        'completed_at', v_now,
        'completion_link', v_link,
        'dispatch_run_id', NULL,
        'lease_owner', NULL,
        'lease_expires_at', NULL
      );
    END IF;

    PERFORM private.lotus_social_dispatch_write(p_task_id, v_sched);
    RETURN jsonb_build_object(
      'outcome', 'published',
      'channel', p_channel,
      'task_status', v_sched ->> 'status',
      'completion', v_link
    );
  END IF;

  -- p_outcome = 'error'
  IF v_status = 'processing' THEN
    v_kind := 'failed_before_publish';
    v_sched := private.lotus_social_dispatch_set_channel(
      v_sched,
      p_channel,
      (v_prev - 'pending_container_id' - 'pending_container_created_at')
      || jsonb_build_object('status', 'failed', 'failed_at', v_now,
                                   'failure_kind', v_kind, 'error', v_error)
    );
    v_sched := v_sched || jsonb_build_object(
      'status', 'failed',
      'failed_channel', p_channel,
      'failure_reason', v_error,
      'failed_at', v_now,
      'dispatch_run_id', NULL,
      'lease_owner', NULL,
      'lease_expires_at', NULL
    );
  ELSIF v_status = 'publishing' THEN
    v_kind := 'publish_uncertain';
    v_sched := private.lotus_social_dispatch_set_channel(
      v_sched,
      p_channel,
      (v_prev - 'pending_container_id' - 'pending_container_created_at')
      || jsonb_build_object('status', 'needs_review', 'failure_kind', v_kind,
                                   'error', v_error, 'review_requested_at', v_now)
    );
    v_sched := v_sched || jsonb_build_object(
      'status', 'needs_review',
      'review_reason', v_kind,
      'review_channels', jsonb_build_array(p_channel),
      'review_requested_at', v_now,
      'review_sos_pending', true,
      'dispatch_run_id', NULL,
      'lease_owner', NULL,
      'lease_expires_at', NULL
    );
  ELSE
    RAISE EXCEPTION 'canal % em estado %, não há erro a registrar', p_channel, COALESCE(v_status, 'vazio')
      USING ERRCODE = 'P0409';
  END IF;

  PERFORM private.lotus_social_dispatch_write(p_task_id, v_sched);
  RETURN jsonb_build_object(
    'outcome', v_kind,
    'channel', p_channel,
    'task_status', v_sched ->> 'status',
    'completion', NULL
  );
END;
$function$;

CREATE OR REPLACE FUNCTION private.lotus_social_dispatch_channel_publishing(
  p_task_id bigint,
  p_run_id text,
  p_owner uuid,
  p_channel text
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_task public.lotus_posts;
  v_sched jsonb;
  v_prev jsonb;
BEGIN
  v_task := private.lotus_social_dispatch_lock_task(p_task_id);
  v_sched := v_task.metadata -> 'social_scheduler';
  PERFORM private.lotus_social_dispatch_assert_channel(v_sched, p_channel);
  PERFORM private.lotus_social_dispatch_assert_run(v_sched, p_run_id, p_owner, true);

  v_prev := COALESCE(v_sched #> ARRAY['platform_results', p_channel], '{}'::jsonb);
  IF v_prev ->> 'status' IS DISTINCT FROM 'processing' THEN
    RAISE EXCEPTION 'canal % precisa estar em processing para entrar em publishing (estado atual: %)',
      p_channel, COALESCE(v_prev ->> 'status', 'vazio') USING ERRCODE = 'P0409';
  END IF;

  v_sched := private.lotus_social_dispatch_set_channel(
    v_sched,
    p_channel,
    (v_prev - 'pending_container_id' - 'pending_container_created_at') || jsonb_build_object(
      'status', 'publishing',
      'publishing_started_at', private.lotus_social_iso(pg_catalog.now())
    )
  );

  PERFORM private.lotus_social_dispatch_write(p_task_id, v_sched);
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION private.lotus_social_dispatch_lock_task(p_task_id bigint)
RETURNS public.lotus_posts
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_task public.lotus_posts;
BEGIN
  SELECT t.* INTO v_task
  FROM public.lotus_posts AS t
  WHERE t.id = p_task_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'task % não encontrada', p_task_id USING ERRCODE = 'P0002';
  END IF;

  IF v_task.metadata -> 'social_scheduler' ->> 'version' IS DISTINCT FROM '8' THEN
    RAISE EXCEPTION 'task % sem social_scheduler V8', p_task_id USING ERRCODE = 'P0409';
  END IF;

  RETURN v_task;
END;
$function$;

CREATE OR REPLACE FUNCTION private.lotus_social_dispatch_mark_uncertain(p_task_id bigint)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_task public.lotus_posts;
  v_sched jsonb;
  v_stale_before timestamptz := pg_catalog.now() - pg_catalog.make_interval(mins => 20);
  v_channels jsonb;
  v_channel text;
  v_now text := private.lotus_social_iso(pg_catalog.now());
BEGIN
  v_task := private.lotus_social_dispatch_lock_task(p_task_id);
  v_sched := v_task.metadata -> 'social_scheduler';

  IF v_sched ->> 'status' IS DISTINCT FROM 'processing' THEN
    RETURN jsonb_build_object('changed', false, 'task_status', v_sched ->> 'status');
  END IF;

  SELECT COALESCE(jsonb_agg(e.key ORDER BY e.key), '[]'::jsonb)
    INTO v_channels
  FROM jsonb_each(
    CASE WHEN jsonb_typeof(v_sched -> 'platform_results') = 'object'
         THEN v_sched -> 'platform_results'
         ELSE '{}'::jsonb END
  ) AS e(key, value)
  WHERE e.value ->> 'status' = 'publishing'
    AND COALESCE(
      private.lotus_social_safe_timestamptz(e.value ->> 'publishing_started_at') < v_stale_before,
      TRUE
    );

  IF jsonb_array_length(v_channels) = 0 THEN
    RETURN jsonb_build_object('changed', false, 'task_status', 'processing');
  END IF;

  FOR v_channel IN SELECT jsonb_array_elements_text(v_channels) LOOP
    v_sched := private.lotus_social_dispatch_set_channel(
      v_sched,
      v_channel,
      (COALESCE(v_sched #> ARRAY['platform_results', v_channel], '{}'::jsonb)
        - 'pending_container_id' - 'pending_container_created_at')
      || jsonb_build_object('status', 'needs_review', 'failure_kind', 'publish_uncertain',
                            'review_requested_at', v_now)
    );
  END LOOP;

  v_sched := v_sched || jsonb_build_object(
    'status', 'needs_review',
    'review_reason', 'publish_uncertain',
    'review_channels', v_channels,
    'review_requested_at', v_now,
    'review_sos_pending', true,
    'dispatch_run_id', NULL,
    'lease_owner', NULL,
    'lease_expires_at', NULL
  );
  PERFORM private.lotus_social_dispatch_write(p_task_id, v_sched);

  RETURN jsonb_build_object('changed', true, 'task_status', 'needs_review', 'channels', v_channels);
END;
$function$;

CREATE OR REPLACE FUNCTION private.lotus_social_dispatch_pending_container(p_result jsonb)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $function$
DECLARE
  v_created timestamptz;
BEGIN
  IF jsonb_typeof(p_result) IS DISTINCT FROM 'object'
     OR jsonb_typeof(p_result -> 'pending_container_id') IS DISTINCT FROM 'string'
     OR (p_result ->> 'pending_container_id') !~ '^[0-9]{1,32}$'
     OR jsonb_typeof(p_result -> 'pending_container_created_at') IS DISTINCT FROM 'string'
     OR char_length(p_result ->> 'pending_container_created_at') NOT BETWEEN 1 AND 64
  THEN
    RETURN '{}'::jsonb;
  END IF;

  BEGIN
    v_created := (p_result ->> 'pending_container_created_at')::timestamptz;
  EXCEPTION WHEN others THEN
    RETURN '{}'::jsonb;
  END;

  IF v_created IS NULL
     OR NOT isfinite(v_created)
     OR v_created > pg_catalog.now() + pg_catalog.make_interval(mins => 1)
  THEN
    RETURN '{}'::jsonb;
  END IF;

  RETURN jsonb_build_object(
    'pending_container_id', p_result ->> 'pending_container_id',
    'pending_container_created_at', p_result ->> 'pending_container_created_at'
  );
END;
$function$;

CREATE OR REPLACE FUNCTION private.lotus_social_dispatch_release_run(
  p_task_id bigint,
  p_run_id text,
  p_owner uuid
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_task public.lotus_posts;
  v_sched jsonb;
  v_inflight text[];
BEGIN
  v_task := private.lotus_social_dispatch_lock_task(p_task_id);
  v_sched := v_task.metadata -> 'social_scheduler';

  IF v_sched ->> 'dispatch_run_id' IS DISTINCT FROM p_run_id
     OR v_sched ->> 'lease_owner' IS DISTINCT FROM p_owner::text THEN
    RETURN false;
  END IF;

  SELECT COALESCE(array_agg(e.key ORDER BY e.key), ARRAY[]::text[])
    INTO v_inflight
  FROM jsonb_each(
    CASE WHEN jsonb_typeof(v_sched -> 'platform_results') = 'object'
         THEN v_sched -> 'platform_results'
         ELSE '{}'::jsonb END
  ) AS e(key, value)
  WHERE e.value ->> 'status' IN ('processing', 'publishing');

  IF cardinality(v_inflight) > 0 THEN
    RAISE EXCEPTION 'canais % ainda em andamento; não libero a execução', v_inflight
      USING ERRCODE = 'P0409';
  END IF;

  v_sched := v_sched || jsonb_build_object(
    'dispatch_run_id', NULL,
    'lease_owner', NULL,
    'lease_expires_at', NULL,
    'status', CASE WHEN v_sched ->> 'status' = 'processing' THEN 'pending' ELSE v_sched ->> 'status' END,
    'released_at', private.lotus_social_iso(pg_catalog.now())
  );
  PERFORM private.lotus_social_dispatch_write(p_task_id, v_sched);
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION private.lotus_social_dispatch_renew_run(
  p_task_id bigint,
  p_run_id text,
  p_owner uuid,
  p_lease_seconds integer DEFAULT 900
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_task public.lotus_posts;
  v_sched jsonb;
BEGIN
  IF p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 60 AND 1800 THEN
    RAISE EXCEPTION 'p_lease_seconds deve estar entre 60 e 1800' USING ERRCODE = '22023';
  END IF;

  v_task := private.lotus_social_dispatch_lock_task(p_task_id);
  v_sched := v_task.metadata -> 'social_scheduler';
  PERFORM private.lotus_social_dispatch_assert_run(v_sched, p_run_id, p_owner, true);

  v_sched := v_sched || jsonb_build_object(
    'lease_expires_at', private.lotus_social_iso(
      pg_catalog.now() + pg_catalog.make_interval(secs => p_lease_seconds)
    )
  );
  PERFORM private.lotus_social_dispatch_write(p_task_id, v_sched);
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION private.lotus_social_dispatch_set_channel(
  p_sched jsonb,
  p_channel text,
  p_value jsonb
)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT jsonb_set(
    CASE
      WHEN jsonb_typeof(p_sched -> 'platform_results') = 'object' THEN p_sched
      ELSE jsonb_set(p_sched, '{platform_results}', '{}'::jsonb)
    END,
    ARRAY['platform_results', p_channel],
    p_value,
    true
  );
$function$;

CREATE OR REPLACE FUNCTION private.lotus_social_dispatch_start_run(
  p_task_id bigint,
  p_run_id text,
  p_owner uuid,
  p_lease_seconds integer DEFAULT 900
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_task public.lotus_posts;
  v_sched jsonb;
  v_current_run text;
  v_lease timestamptz;
BEGIN
  IF p_run_id IS NULL OR length(p_run_id) NOT BETWEEN 8 AND 120 THEN
    RAISE EXCEPTION 'p_run_id inválido' USING ERRCODE = '22023';
  END IF;
  IF p_owner IS NULL THEN
    RAISE EXCEPTION 'p_owner obrigatório' USING ERRCODE = '22023';
  END IF;
  IF p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 60 AND 1800 THEN
    RAISE EXCEPTION 'p_lease_seconds deve estar entre 60 e 1800' USING ERRCODE = '22023';
  END IF;

  v_task := private.lotus_social_dispatch_lock_task(p_task_id);
  v_sched := v_task.metadata -> 'social_scheduler';

  IF v_sched ->> 'status' IS DISTINCT FROM 'processing' THEN
    RAISE EXCEPTION 'task % não está em processing', p_task_id USING ERRCODE = 'P0409';
  END IF;

  v_current_run := v_sched ->> 'dispatch_run_id';
  v_lease := private.lotus_social_safe_timestamptz(v_sched ->> 'lease_expires_at');
  IF v_current_run IS NOT NULL
     AND v_current_run <> p_run_id
     AND v_lease IS NOT NULL
     AND v_lease > pg_catalog.now() THEN
    RAISE EXCEPTION 'task % já tem outra execução ativa', p_task_id USING ERRCODE = 'P0409';
  END IF;

  v_sched := v_sched || jsonb_build_object(
    'dispatch_run_id', p_run_id,
    'lease_owner', p_owner::text,
    'lease_expires_at', private.lotus_social_iso(
      pg_catalog.now() + pg_catalog.make_interval(secs => p_lease_seconds)
    )
  );

  PERFORM private.lotus_social_dispatch_write(p_task_id, v_sched);
  RETURN v_sched;
END;
$function$;

CREATE OR REPLACE FUNCTION private.lotus_social_dispatch_write(p_task_id bigint, p_sched jsonb)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $function$
  UPDATE public.lotus_posts AS t
  SET metadata = jsonb_set(t.metadata, '{social_scheduler}', p_sched),
      updated_at = pg_catalog.now()
  WHERE t.id = p_task_id;
$function$;

CREATE OR REPLACE FUNCTION private.lotus_social_export_claimable(p_task public.lotus_posts)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $function$
  SELECT p_task.deleted_at IS NULL
    AND p_task.metadata -> 'social_scheduler' ->> 'version' = '8'
    AND p_task.metadata -> 'social_scheduler' ->> 'status' = 'exporting'
    AND COALESCE(
      private.lotus_social_safe_timestamptz(p_task.metadata -> 'social_scheduler' ->> 'export_lease_expires_at')
        > pg_catalog.now(),
      false
    ) IS NOT TRUE;
$function$;

CREATE OR REPLACE FUNCTION private.lotus_social_fail_export(
  p_task_id bigint,
  p_intake_run_id text,
  p_lease_owner text,
  p_reason text,
  p_transient boolean DEFAULT true,
  p_retry_seconds integer DEFAULT 60
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_task public.lotus_posts%ROWTYPE;
  v_sched jsonb;
  v_attempts integer;
  v_started timestamptz;
  v_reason text := left(COALESCE(p_reason, 'intake_failed'), 300);
BEGIN
  IF p_retry_seconds IS NULL OR p_retry_seconds < 5 OR p_retry_seconds > 900 THEN
    RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'p_retry_seconds deve estar entre 5 e 900.';
  END IF;

  SELECT * INTO v_task FROM public.lotus_posts AS t WHERE t.id = p_task_id AND t.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'Tarefa não encontrada.';
  END IF;

  v_sched := v_task.metadata -> 'social_scheduler';
  PERFORM private.lotus_social_assert_export_owner(v_sched, p_intake_run_id, p_lease_owner);

  v_attempts := COALESCE(
    CASE WHEN (v_sched ->> 'export_attempts') ~ '^[0-9]{1,6}$' THEN (v_sched ->> 'export_attempts')::integer END,
    0
  ) + 1;
  v_started := private.lotus_social_safe_timestamptz(v_sched ->> 'export_started_at');

  IF COALESCE(p_transient, true)
     AND v_attempts < 5
     AND v_started IS NOT NULL
     AND v_started > pg_catalog.now() - pg_catalog.make_interval(mins => 15) THEN
    UPDATE public.lotus_posts AS t
    SET metadata = jsonb_set(
          t.metadata,
          '{social_scheduler}',
          (v_sched - 'export_lease_owner') || jsonb_build_object(
            'export_attempts', v_attempts,
            'last_export_error', v_reason,
            'export_lease_expires_at',
              private.lotus_social_iso(pg_catalog.now() + pg_catalog.make_interval(secs => p_retry_seconds))
          )
        ),
        updated_at = pg_catalog.now()
    WHERE t.id = p_task_id;
    RETURN 'retry';
  END IF;

  UPDATE public.lotus_posts AS t
  SET metadata = jsonb_set(
        t.metadata,
        '{social_scheduler}',
        (v_sched - 'export_lease_owner' - 'export_lease_expires_at') || jsonb_build_object(
          'status', 'needs_review',
          'review_reason', CASE
            WHEN v_started IS NOT NULL AND v_started <= pg_catalog.now() - pg_catalog.make_interval(mins => 15)
              THEN 'export_timeout'
            ELSE 'intake_failed'
          END,
          'review_requested_at', private.lotus_social_iso(pg_catalog.now()),
          'export_attempts', v_attempts,
          'last_export_error', v_reason
        )
      ),
      updated_at = pg_catalog.now()
  WHERE t.id = p_task_id;
  RETURN 'needs_review';
END;
$function$;

CREATE OR REPLACE FUNCTION private.lotus_social_finalize_intake(
  p_task_id bigint,
  p_intake_run_id text,
  p_lease_owner text,
  p_media_snapshot jsonb
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_task public.lotus_posts%ROWTYPE;
  v_sched jsonb;
BEGIN
  IF p_media_snapshot IS NULL OR jsonb_typeof(p_media_snapshot) <> 'object' THEN
    RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'media_snapshot deve ser um objeto.';
  END IF;
  IF jsonb_typeof(p_media_snapshot -> 'bucket') IS DISTINCT FROM 'string'
     OR COALESCE(btrim(p_media_snapshot ->> 'bucket'), '') = '' THEN
    RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'media_snapshot sem bucket.';
  END IF;
  IF jsonb_typeof(p_media_snapshot -> 'assets') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'media_snapshot sem arquivos.';
  END IF;
  IF jsonb_array_length(p_media_snapshot -> 'assets') = 0 THEN
    RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'media_snapshot sem arquivos.';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(p_media_snapshot -> 'assets') AS a(asset)
    WHERE jsonb_typeof(a.asset) <> 'object'
       OR jsonb_typeof(a.asset -> 'storage_path') IS DISTINCT FROM 'string'
       OR COALESCE(btrim(a.asset ->> 'storage_path'), '') = ''
  ) THEN
    RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'media_snapshot com arquivo sem storage_path.';
  END IF;

  SELECT * INTO v_task FROM public.lotus_posts AS t WHERE t.id = p_task_id AND t.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'Tarefa não encontrada.';
  END IF;

  v_sched := v_task.metadata -> 'social_scheduler';
  PERFORM private.lotus_social_assert_export_owner(v_sched, p_intake_run_id, p_lease_owner);

  IF jsonb_typeof(v_sched -> 'reel_cover_page') = 'number'
     AND COALESCE(btrim(p_media_snapshot ->> 'reel_cover_storage_path'), '') = '' THEN
    RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'media_snapshot sem a capa do Reel.';
  END IF;

  UPDATE public.lotus_posts AS t
  SET metadata = jsonb_set(
        t.metadata,
        '{social_scheduler}',
        (v_sched - 'export_lease_owner' - 'export_lease_expires_at') || jsonb_build_object(
          'status', 'pending',
          'media_snapshot', p_media_snapshot,
          'export_finished_at', private.lotus_social_iso(pg_catalog.now())
        )
      ),
      updated_at = pg_catalog.now()
  WHERE t.id = p_task_id;

  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION private.lotus_social_has_dispatcher_work()
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  RETURN EXISTS (
           SELECT 1 FROM private.lotus_social_list_due_tasks(1, NULL::bigint[])
         )
      OR EXISTS (
           SELECT 1 FROM private.lotus_social_list_review_sos_pending(1)
         )
      OR EXISTS (
           SELECT 1
           FROM public.lotus_posts AS t
           WHERE t.deleted_at IS NULL
             AND t.metadata -> 'social_scheduler' ->> 'version' = '8'
             AND t.metadata -> 'social_scheduler' ->> 'status' IN ('processing', 'needs_review')
             AND pg_catalog.cardinality(
                   private.lotus_social_stale_publishing_channels(t.metadata -> 'social_scheduler')
                 ) > 0
         );
END;
$function$;

CREATE OR REPLACE FUNCTION private.lotus_social_has_export_work()
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  RETURN EXISTS (
    SELECT 1 FROM private.lotus_social_list_exporting_tasks(1)
  );
END;
$function$;

CREATE OR REPLACE FUNCTION private.lotus_social_list_due_tasks(
  p_limit integer DEFAULT 20,
  p_project_ids bigint[] DEFAULT NULL
)
RETURNS TABLE (
  task_id bigint,
  project_id bigint,
  account_key text,
  scheduled_at timestamptz,
  sched_status text,
  publishing_channels jsonb
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_stale_before timestamptz := pg_catalog.now() - pg_catalog.make_interval(mins => 20);
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 100 THEN
    RAISE EXCEPTION 'p_limit deve estar entre 1 e 100' USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  SELECT
    task_row.id,
    social_project.id,
    social_project.account_key,
    private.lotus_social_safe_timestamptz(task_row.metadata -> 'social_scheduler' ->> 'scheduled_at'),
    task_row.metadata -> 'social_scheduler' ->> 'status',
    COALESCE(
      (
        SELECT jsonb_agg(entry.key ORDER BY entry.key)
        FROM jsonb_each(
          CASE
            WHEN jsonb_typeof(task_row.metadata #> '{social_scheduler,platform_results}') = 'object'
            THEN task_row.metadata #> '{social_scheduler,platform_results}'
            ELSE '{}'::jsonb
          END
        ) AS entry(key, value)
        WHERE entry.value ->> 'status' = 'publishing'
      ),
      '[]'::jsonb
    )
  FROM public.lotus_posts AS task_row
  INNER JOIN public.lotus_accounts AS social_project
    ON social_project.account_key = task_row.account_key
   AND social_project.active
  WHERE task_row.deleted_at IS NULL
    AND task_row.archived_at IS NULL
    AND task_row.completed_at IS NULL
    AND (p_project_ids IS NULL OR social_project.id = ANY (p_project_ids))
    AND task_row.metadata -> 'social_scheduler' ->> 'version' = '8'
    AND task_row.metadata -> 'social_scheduler' ->> 'account_key' = social_project.account_key
    AND task_row.metadata -> 'social_scheduler' ->> 'status' IN ('pending', 'processing')
    AND (
      task_row.metadata -> 'social_scheduler' ->> 'status' = 'pending'
      OR (
        task_row.metadata -> 'social_scheduler' ->> 'status' = 'processing'
        AND COALESCE(
          private.lotus_social_safe_timestamptz(
            task_row.metadata -> 'social_scheduler' ->> 'processing_started_at'
          ) < v_stale_before,
          TRUE
        )
      )
    )
    AND COALESCE(
      private.lotus_social_safe_timestamptz(
        task_row.metadata -> 'social_scheduler' ->> 'scheduled_at'
      ) <= pg_catalog.now(),
      FALSE
    )
  ORDER BY
    private.lotus_social_safe_timestamptz(task_row.metadata -> 'social_scheduler' ->> 'scheduled_at') ASC,
    task_row.id ASC
  LIMIT p_limit;
END;
$function$;

CREATE OR REPLACE FUNCTION private.lotus_social_list_expired_snapshots(
  p_retention_days integer DEFAULT 30,
  p_limit integer DEFAULT 50
)
RETURNS TABLE (
  r_task_id bigint,
  r_project_id text,
  r_published_at text,
  r_storage_paths text[]
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  IF p_retention_days IS NULL OR p_retention_days < 1 OR p_retention_days > 3650 THEN
    RAISE EXCEPTION 'p_retention_days deve estar entre 1 e 3650';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 200 THEN
    RAISE EXCEPTION 'p_limit deve estar entre 1 e 200';
  END IF;

  RETURN QUERY
  SELECT
    t.id,
    t.metadata -> 'social_scheduler' ->> 'project_id',
    t.metadata -> 'social_scheduler' ->> 'published_at',
    private.lotus_social_snapshot_paths(t.metadata -> 'social_scheduler')
  FROM public.lotus_posts AS t
  WHERE t.deleted_at IS NULL
    AND t.metadata -> 'social_scheduler' ->> 'version' IN ('7', '8')
    AND t.metadata -> 'social_scheduler' ->> 'status' = 'published'
    AND t.metadata -> 'social_scheduler' ->> 'project_id' IN (SELECT a.id::text FROM public.lotus_accounts AS a)
    AND COALESCE(
      private.lotus_social_safe_timestamptz(t.metadata -> 'social_scheduler' ->> 'published_at')
        <= pg_catalog.now() - pg_catalog.make_interval(days => p_retention_days),
      FALSE
    )
    AND (t.metadata -> 'social_scheduler' -> 'media_snapshot' ->> 'storage_deleted_at') IS NULL
    AND (t.metadata -> 'social_scheduler' ->> 'storage_deleted_at') IS NULL
    AND cardinality(private.lotus_social_snapshot_paths(t.metadata -> 'social_scheduler')) > 0
  ORDER BY private.lotus_social_safe_timestamptz(t.metadata -> 'social_scheduler' ->> 'published_at') ASC,
           t.id ASC
  LIMIT p_limit;
END;
$function$;

CREATE OR REPLACE FUNCTION private.lotus_social_list_exporting_tasks(p_limit integer DEFAULT 5)
RETURNS SETOF bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 10 THEN
    RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'p_limit deve estar entre 1 e 10.';
  END IF;

  RETURN QUERY
  SELECT t.id
  FROM public.lotus_posts AS t
  WHERE t.deleted_at IS NULL
    AND t.metadata -> 'social_scheduler' ->> 'version' = '8'
    AND t.metadata -> 'social_scheduler' ->> 'status' = 'exporting'
    AND COALESCE(
      private.lotus_social_safe_timestamptz(t.metadata -> 'social_scheduler' ->> 'export_lease_expires_at')
        > pg_catalog.now(),
      false
    ) IS NOT TRUE
  ORDER BY
    COALESCE(private.lotus_social_safe_timestamptz(t.metadata -> 'social_scheduler' ->> 'export_claimed_at'),
      '-infinity'::timestamptz) ASC,
    t.id ASC
  LIMIT p_limit;
END;
$function$;

CREATE OR REPLACE FUNCTION private.lotus_social_list_meta_tokens_due(p_within_days integer DEFAULT 10)
RETURNS TABLE (
  account_key text,
  platform text,
  access_token_expires_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  IF p_within_days IS NULL OR p_within_days < 1 OR p_within_days > 60 THEN
    RAISE EXCEPTION 'p_within_days deve estar entre 1 e 60' USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  SELECT c.account_key, c.platform, c.access_token_expires_at
  FROM private.social_account_credentials AS c
  WHERE c.platform IN ('instagram', 'facebook')
    AND c.access_token_secret_id IS NOT NULL
    AND c.access_token_expires_at IS NOT NULL
    AND c.access_token_expires_at <= pg_catalog.now() + pg_catalog.make_interval(days => p_within_days)
  ORDER BY c.access_token_expires_at ASC, c.account_key ASC, c.platform ASC;
END;
$function$;

CREATE OR REPLACE FUNCTION private.lotus_social_list_review_sos_pending(p_limit integer DEFAULT 20)
RETURNS TABLE (
  task_id bigint,
  project_id bigint,
  review_reason text,
  review_channels jsonb
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 100 THEN
    RAISE EXCEPTION 'p_limit deve estar entre 1 e 100' USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  SELECT t.id,
         CASE WHEN (t.metadata -> 'social_scheduler' ->> 'project_id') ~ '^[0-9]{1,18}$'
              THEN (t.metadata -> 'social_scheduler' ->> 'project_id')::bigint END,
         t.metadata -> 'social_scheduler' ->> 'review_reason',
         COALESCE(t.metadata #> '{social_scheduler,review_channels}', '[]'::jsonb)
  FROM public.lotus_posts AS t
  WHERE t.deleted_at IS NULL
    AND t.metadata -> 'social_scheduler' ->> 'version' = '8'
    AND t.metadata -> 'social_scheduler' ->> 'status' = 'needs_review'
    AND t.metadata -> 'social_scheduler' -> 'review_sos_pending' = 'true'::jsonb
  ORDER BY t.id
  LIMIT p_limit;
END;
$function$;

CREATE OR REPLACE FUNCTION private.lotus_social_list_stale_publishing(p_limit integer DEFAULT 50)
RETURNS TABLE (
  task_id bigint,
  channel text,
  publishing_started_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_stale_before timestamptz := pg_catalog.now() - pg_catalog.make_interval(mins => 20);
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 200 THEN
    RAISE EXCEPTION 'p_limit deve estar entre 1 e 200' USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  SELECT t.id,
         e.key,
         private.lotus_social_safe_timestamptz(e.value ->> 'publishing_started_at')
  FROM public.lotus_posts AS t
  CROSS JOIN LATERAL jsonb_each(
    CASE WHEN jsonb_typeof(t.metadata #> '{social_scheduler,platform_results}') = 'object'
         THEN t.metadata #> '{social_scheduler,platform_results}'
         ELSE '{}'::jsonb END
  ) AS e(key, value)
  WHERE t.metadata -> 'social_scheduler' ->> 'version' = '8'
    AND t.metadata -> 'social_scheduler' ->> 'status' = 'processing'
    AND t.deleted_at IS NULL
    AND t.completed_at IS NULL
    AND e.value ->> 'status' = 'publishing'
    AND COALESCE(
      private.lotus_social_safe_timestamptz(e.value ->> 'publishing_started_at') < v_stale_before,
      TRUE
    )
  ORDER BY t.id, e.key
  LIMIT p_limit;
END;
$function$;

CREATE OR REPLACE FUNCTION private.lotus_social_mark_review_sos_sent(p_task_id bigint)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_task public.lotus_posts;
  v_sched jsonb;
BEGIN
  v_task := private.lotus_social_dispatch_lock_task(p_task_id);
  v_sched := v_task.metadata -> 'social_scheduler';

  IF v_sched ->> 'status' IS DISTINCT FROM 'needs_review'
     OR v_sched -> 'review_sos_pending' IS DISTINCT FROM 'true'::jsonb THEN
    RETURN false;
  END IF;

  v_sched := v_sched || jsonb_build_object(
    'review_sos_pending', false,
    'review_sos_sent_at', private.lotus_social_iso(pg_catalog.now())
  );
  PERFORM private.lotus_social_dispatch_write(p_task_id, v_sched);
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION private.lotus_social_mark_snapshot_deleted(
  p_task_id bigint,
  p_published_at text,
  p_storage_paths text[],
  p_retention_days integer DEFAULT 30
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_task public.lotus_posts%ROWTYPE;
  v_sched jsonb;
  v_expected text[];
BEGIN
  SELECT * INTO v_task FROM public.lotus_posts AS t
  WHERE t.id = p_task_id AND t.deleted_at IS NULL
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  v_sched := v_task.metadata -> 'social_scheduler';
  IF v_sched ->> 'status' IS DISTINCT FROM 'published'
     OR v_sched ->> 'published_at' IS DISTINCT FROM p_published_at
     OR jsonb_typeof(v_sched -> 'media_snapshot') IS DISTINCT FROM 'object'
     OR (v_sched -> 'media_snapshot' ->> 'storage_deleted_at') IS NOT NULL
     OR (v_sched ->> 'storage_deleted_at') IS NOT NULL THEN
    RETURN false;
  END IF;

  v_expected := private.lotus_social_snapshot_paths(v_sched);
  IF v_expected IS DISTINCT FROM ARRAY(SELECT p FROM unnest(COALESCE(p_storage_paths, ARRAY[]::text[])) AS p ORDER BY p) THEN
    RETURN false;
  END IF;

  UPDATE public.lotus_posts AS t
  SET metadata = jsonb_set(
        t.metadata,
        '{social_scheduler,media_snapshot}',
        (v_sched -> 'media_snapshot') || jsonb_build_object(
          'storage_deleted_at', private.lotus_social_iso(pg_catalog.now()),
          'storage_retention_days', p_retention_days,
          'storage_deleted_files', cardinality(v_expected)
        )
      ),
      updated_at = pg_catalog.now()
  WHERE t.id = p_task_id;

  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION private.lotus_social_recover_stuck_publishing()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_row record;
  v_sched jsonb;
  v_channel text;
  v_review text[];
  v_count integer := 0;
  v_now_text text := private.lotus_social_iso(pg_catalog.now());
BEGIN
  FOR v_row IN
    SELECT t.id, t.metadata -> 'social_scheduler' AS sched
    FROM public.lotus_posts AS t
    WHERE t.deleted_at IS NULL
      AND t.metadata -> 'social_scheduler' ->> 'version' = '8'
      AND t.metadata -> 'social_scheduler' ->> 'status' IN ('processing', 'needs_review')
      AND cardinality(private.lotus_social_stale_publishing_channels(t.metadata -> 'social_scheduler')) > 0
    ORDER BY t.id
    LIMIT 50
    FOR UPDATE OF t SKIP LOCKED
  LOOP
    v_sched := v_row.sched;
    FOREACH v_channel IN ARRAY private.lotus_social_stale_publishing_channels(v_sched) LOOP
      v_sched := private.lotus_social_dispatch_set_channel(
        v_sched,
        v_channel,
        (COALESCE(v_sched #> ARRAY['platform_results', v_channel], '{}'::jsonb)
          - 'pending_container_id' - 'pending_container_created_at')
        || jsonb_build_object(
          'status', 'needs_review',
          'failure_kind', 'publish_uncertain',
          'review_requested_at', v_now_text,
          'error', 'Publicação parada sem resposta; conferir na rede social antes de reagendar.'
        )
      );
    END LOOP;

    SELECT COALESCE(array_agg(e.key ORDER BY e.key), ARRAY[]::text[])
      INTO v_review
    FROM jsonb_each(v_sched -> 'platform_results') AS e(key, value)
    WHERE e.value ->> 'status' = 'needs_review';

    v_sched := v_sched || jsonb_build_object(
      'status', 'needs_review',
      'review_reason', 'publish_uncertain',
      'review_channels', to_jsonb(v_review),
      'review_requested_at', v_now_text,
      'review_sos_pending', true,
      'dispatch_run_id', NULL,
      'lease_owner', NULL,
      'lease_expires_at', NULL
    );
    PERFORM private.lotus_social_dispatch_write(v_row.id, v_sched);
    v_count := v_count + 1;
  END LOOP;

  RETURN v_count;
END;
$function$;

CREATE OR REPLACE FUNCTION private.lotus_social_release_export_lease(
  p_task_id bigint,
  p_intake_run_id text,
  p_lease_owner text,
  p_defer_seconds integer DEFAULT 0
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_task public.lotus_posts%ROWTYPE;
BEGIN
  IF p_defer_seconds IS NULL OR p_defer_seconds < 0 OR p_defer_seconds > 300 THEN
    RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'p_defer_seconds deve estar entre 0 e 300.';
  END IF;

  SELECT * INTO v_task FROM public.lotus_posts AS t WHERE t.id = p_task_id AND t.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'Tarefa não encontrada.';
  END IF;
  PERFORM private.lotus_social_assert_export_owner(v_task.metadata -> 'social_scheduler', p_intake_run_id, p_lease_owner);

  UPDATE public.lotus_posts AS t
  SET metadata = jsonb_set(
        t.metadata,
        '{social_scheduler}',
        CASE
          WHEN p_defer_seconds > 0 THEN
            ((t.metadata -> 'social_scheduler') - 'export_lease_owner') || jsonb_build_object(
              'export_lease_expires_at',
              private.lotus_social_iso(pg_catalog.now() + pg_catalog.make_interval(secs => p_defer_seconds))
            )
          ELSE
            (t.metadata -> 'social_scheduler') - 'export_lease_owner' - 'export_lease_expires_at'
        END
      ),
      updated_at = pg_catalog.now()
  WHERE t.id = p_task_id;

  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION private.lotus_social_renew_export_lease(
  p_task_id bigint,
  p_intake_run_id text,
  p_lease_owner text,
  p_lease_seconds integer DEFAULT 120
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_task public.lotus_posts%ROWTYPE;
BEGIN
  IF p_lease_seconds IS NULL OR p_lease_seconds < 5 OR p_lease_seconds > 300 THEN
    RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'p_lease_seconds deve estar entre 5 e 300.';
  END IF;

  SELECT * INTO v_task FROM public.lotus_posts AS t WHERE t.id = p_task_id AND t.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'Tarefa não encontrada.';
  END IF;
  PERFORM private.lotus_social_assert_export_owner(v_task.metadata -> 'social_scheduler', p_intake_run_id, p_lease_owner);

  UPDATE public.lotus_posts AS t
  SET metadata = jsonb_set(
        t.metadata,
        '{social_scheduler}',
        (t.metadata -> 'social_scheduler') || jsonb_build_object(
          'export_lease_expires_at',
          private.lotus_social_iso(pg_catalog.now() + pg_catalog.make_interval(secs => p_lease_seconds))
        )
      ),
      updated_at = pg_catalog.now()
  WHERE t.id = p_task_id;

  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION private.lotus_social_reserve_intake(
  p_task_id bigint,
  p_scheduler jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_task public.lotus_posts%ROWTYPE;
  v_prev jsonb;
  v_prev_results jsonb;
  v_publishing text[];
  v_keep jsonb := '{}'::jsonb;
  v_incoming integer;
  v_prev_repost integer;
  v_effective integer;
  v_force boolean;
  v_same_content boolean;
  v_same_schedule boolean;
  v_run text := pg_catalog.gen_random_uuid()::text;
  v_now timestamptz := pg_catalog.now();
  v_sched jsonb;
  v_keys text[] := ARRAY[
    'content_fingerprint', 'scheduled_at', 'account_key', 'required_channels',
    'publication_type', 'publish_youtube_shorts', 'collaborators', 'canva_design_id',
    'canva_pages', 'reel_cover_page', 'project_id'
  ];
BEGIN
  IF p_task_id IS NULL OR p_scheduler IS NULL OR jsonb_typeof(p_scheduler) <> 'object' THEN
    RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'Agendamento inválido.';
  END IF;
  IF jsonb_typeof(p_scheduler -> 'repost_number') IS NOT NULL
     AND jsonb_typeof(p_scheduler -> 'repost_number') NOT IN ('number', 'null') THEN
    RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'repost_number inválido.';
  END IF;
  IF jsonb_typeof(p_scheduler -> 'repost_number') = 'number'
     AND (p_scheduler ->> 'repost_number') !~ '^[0-9]{1,4}$' THEN
    RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'repost_number inválido.';
  END IF;
  v_incoming := CASE
    WHEN jsonb_typeof(p_scheduler -> 'repost_number') = 'number' THEN (p_scheduler ->> 'repost_number')::integer
  END;

  SELECT * INTO v_task
  FROM public.lotus_posts AS t
  WHERE t.id = p_task_id AND t.deleted_at IS NULL
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'Tarefa não encontrada.';
  END IF;

  v_prev := COALESCE(v_task.metadata -> 'social_scheduler', '{}'::jsonb);
  IF jsonb_typeof(v_prev) <> 'object' THEN
    v_prev := '{}'::jsonb;
  END IF;
  v_prev_results := CASE
    WHEN jsonb_typeof(v_prev -> 'platform_results') = 'object' THEN v_prev -> 'platform_results'
    ELSE '{}'::jsonb
  END;
  v_prev_repost := CASE
    WHEN jsonb_typeof(v_prev -> 'repost_number') = 'number'
      AND (v_prev ->> 'repost_number') ~ '^[0-9]{1,6}$' THEN (v_prev ->> 'repost_number')::integer
  END;

  -- Bloqueia reagendar só com publicação incerta: canal publishing/needs_review, ou tarefa em revisão
  -- por publish_uncertain. A conferência manual (lotus_social_resolve_review) é a única saída, para não
  -- publicar em duplicidade. Falha antes de publicar (export_timeout, intake_failed) não tem canal incerto
  -- e continua reagendável.
  SELECT COALESCE(array_agg(entry.key ORDER BY entry.key), ARRAY[]::text[])
    INTO v_publishing
  FROM jsonb_each(v_prev_results) AS entry(key, value)
  WHERE entry.value ->> 'status' IN ('publishing', 'needs_review');

  IF cardinality(v_publishing) > 0
     OR (v_prev ->> 'status' = 'needs_review' AND v_prev ->> 'review_reason' = 'publish_uncertain')
  THEN
    RAISE EXCEPTION USING
      ERRCODE = 'P0409',
      MESSAGE = 'Há publicação incerta (' ||
        COALESCE(NULLIF(array_to_string(v_publishing, ', '), ''), 'tarefa em revisão') ||
        '). O reagendamento foi bloqueado até conferir a rede social, para não publicar em duplicidade.';
  END IF;

  v_effective := COALESCE(v_incoming, v_prev_repost);
  v_force := v_incoming IS NOT NULL AND v_incoming IS DISTINCT FROM v_prev_repost;
  v_same_content := (v_prev ->> 'content_fingerprint') IS NOT NULL
    AND (v_prev ->> 'content_fingerprint') IS NOT DISTINCT FROM (p_scheduler ->> 'content_fingerprint');
  v_same_schedule := v_same_content
    AND v_effective IS NOT DISTINCT FROM v_prev_repost
    AND NOT EXISTS (
      SELECT 1
      FROM unnest(v_keys) AS k(name)
      WHERE (v_prev -> k.name) IS DISTINCT FROM (p_scheduler -> k.name)
    );

  IF NOT v_force
     AND v_same_schedule
     AND v_prev ->> 'status' = 'exporting'
     AND v_prev ->> 'intake_run_id' IS NOT NULL
  THEN
    RETURN jsonb_build_object(
      'reused', true,
      'intake_run_id', v_prev ->> 'intake_run_id',
      'export_jobs', COALESCE(v_prev -> 'export_jobs', '[]'::jsonb),
      'effective_repost_number', v_effective,
      'force_repost', false,
      'scheduler', v_prev
    );
  END IF;

  -- Paridade V7: mantém canais já publicados só sem [REPOST] forçado e com mesmo conteúdo.
  IF NOT v_force AND v_same_content THEN
    SELECT COALESCE(jsonb_object_agg(entry.key, entry.value), '{}'::jsonb)
      INTO v_keep
    FROM jsonb_each(v_prev_results) AS entry(key, value)
    WHERE entry.value ->> 'status' = 'published';
  END IF;

  v_sched := (p_scheduler - ARRAY[
      'platform_results', 'status', 'intake_run_id', 'export_jobs', 'media_snapshot',
      'export_lease_owner', 'export_lease_expires_at', 'export_attempts', 'export_claimed_at',
      'review_reason', 'review_requested_at', 'repost_number', 'force_repost'
    ])
    || jsonb_build_object(
      'repost_number', v_effective,
      'force_repost', v_force,
      'status', 'exporting',
      'intake_run_id', v_run,
      'platform_results', v_keep,
      'export_jobs', '[]'::jsonb,
      'export_attempts', 0,
      'export_started_at', private.lotus_social_iso(v_now),
      'updated_at', private.lotus_social_iso(v_now)
    );

  UPDATE public.lotus_posts AS t
  SET metadata = jsonb_set(COALESCE(t.metadata, '{}'::jsonb), '{social_scheduler}', v_sched),
      updated_at = v_now
  WHERE t.id = p_task_id;

  RETURN jsonb_build_object(
    'reused', false,
    'intake_run_id', v_run,
    'export_jobs', '[]'::jsonb,
    'effective_repost_number', v_effective,
    'force_repost', v_force,
    'scheduler', v_sched
  );
END;
$function$;

CREATE OR REPLACE FUNCTION private.lotus_social_resolve_review(
  p_task_id bigint,
  p_channel text,
  p_outcome text,
  p_note text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_task public.lotus_posts;
  v_sched jsonb;
  v_prev jsonb;
  v_now text := private.lotus_social_iso(pg_catalog.now());
  v_note text := left(COALESCE(NULLIF(p_note, ''), 'conferido manualmente'), 300);
  v_review text[];
  v_status text;
  v_failed text;
  v_project_id bigint;
  v_completed_column_id bigint;
  v_link text := NULL;
BEGIN
  IF p_outcome IS NULL OR p_outcome NOT IN ('published', 'not_published') THEN
    RAISE EXCEPTION 'p_outcome deve ser published ou not_published' USING ERRCODE = '22023';
  END IF;

  v_task := private.lotus_social_dispatch_lock_task(p_task_id);
  v_sched := v_task.metadata -> 'social_scheduler';
  PERFORM private.lotus_social_dispatch_assert_channel(v_sched, p_channel);

  IF v_sched ->> 'status' IS DISTINCT FROM 'needs_review' THEN
    RAISE EXCEPTION 'task % não está em revisão', p_task_id USING ERRCODE = 'P0409';
  END IF;
  v_prev := COALESCE(v_sched #> ARRAY['platform_results', p_channel], '{}'::jsonb);
  IF v_prev ->> 'status' IS DISTINCT FROM 'needs_review' THEN
    RAISE EXCEPTION 'canal % não está em revisão (estado: %)', p_channel,
      COALESCE(v_prev ->> 'status', 'vazio') USING ERRCODE = 'P0409';
  END IF;

  IF p_outcome = 'published' THEN
    v_sched := private.lotus_social_dispatch_set_channel(
      v_sched, p_channel,
      (v_prev - 'error' - 'failed_at' - 'failure_kind' - 'review_requested_at')
      || jsonb_build_object('status', 'published', 'published_at', v_now,
                            'reconciled', true, 'reconciled_note', v_note)
    );
  ELSE
    v_sched := private.lotus_social_dispatch_set_channel(
      v_sched, p_channel,
      (v_prev - 'failure_kind' - 'review_requested_at')
      || jsonb_build_object('status', 'failed', 'failed_at', v_now,
                            'failure_kind', 'reconciled_not_published', 'error', v_note)
    );
  END IF;

  SELECT COALESCE(array_agg(e.key ORDER BY e.key), ARRAY[]::text[])
    INTO v_review
  FROM jsonb_each(v_sched -> 'platform_results') AS e(key, value)
  WHERE e.value ->> 'status' IN ('needs_review', 'publishing');

  SELECT e.key INTO v_failed
  FROM jsonb_each(v_sched -> 'platform_results') AS e(key, value)
  WHERE e.value ->> 'status' = 'failed'
  ORDER BY e.key
  LIMIT 1;

  IF cardinality(v_review) > 0 THEN
    v_status := 'needs_review';
  ELSIF v_failed IS NOT NULL THEN
    v_status := 'failed';
  ELSIF private.lotus_social_dispatch_all_published(v_sched) THEN
    v_status := 'published';
  ELSE
    v_status := 'pending';
  END IF;

  v_sched := v_sched || jsonb_build_object(
    'status', v_status,
    'dispatch_run_id', NULL,
    'lease_owner', NULL,
    'lease_expires_at', NULL,
    'review_channels', to_jsonb(v_review),
    'review_resolved_at', v_now
  );

  IF v_status = 'needs_review' THEN
    v_sched := v_sched || jsonb_build_object('review_sos_pending', false);
  END IF;

  IF v_status = 'failed' THEN
    v_sched := v_sched || jsonb_build_object(
      'failed_channel', v_failed,
      'failure_reason', v_note,
      'failed_at', v_now,
      'review_sos_pending', false
    );
  END IF;

  IF v_status = 'published' THEN
    v_project_id := NULLIF(v_sched ->> 'project_id', '')::bigint;
    v_completed_column_id := NULLIF(v_sched ->> 'completed_column_id', '')::bigint;
    v_link := private.lotus_social_complete_project_link(p_task_id, v_project_id, v_completed_column_id);
    v_sched := v_sched || jsonb_build_object(
      'completed_at', v_now,
      'completion_link', v_link,
      'review_sos_pending', false
    );
  END IF;

  PERFORM private.lotus_social_dispatch_write(p_task_id, v_sched);
  RETURN jsonb_build_object(
    'outcome', p_outcome,
    'channel', p_channel,
    'task_status', v_status,
    'completion', v_link
  );
END;
$function$;

CREATE OR REPLACE FUNCTION private.lotus_social_save_export_job(
  p_task_id bigint,
  p_intake_run_id text,
  p_lease_owner text,
  p_job jsonb,
  p_lease_seconds integer DEFAULT 120
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_task public.lotus_posts%ROWTYPE;
  v_sched jsonb;
  v_role text;
  v_id text;
BEGIN
  IF p_lease_seconds IS NULL OR p_lease_seconds < 5 OR p_lease_seconds > 300 THEN
    RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'p_lease_seconds deve estar entre 5 e 300.';
  END IF;
  IF p_job IS NULL OR jsonb_typeof(p_job) <> 'object' THEN
    RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'Job de export inválido.';
  END IF;
  v_role := p_job ->> 'role';
  v_id := p_job ->> 'id';
  IF COALESCE(v_role, '') NOT IN ('main', 'cover') OR COALESCE(btrim(v_id), '') = '' OR length(v_id) > 200 THEN
    RAISE EXCEPTION USING ERRCODE = 'P0400', MESSAGE = 'Job de export inválido.';
  END IF;

  SELECT * INTO v_task FROM public.lotus_posts AS t WHERE t.id = p_task_id AND t.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'Tarefa não encontrada.';
  END IF;

  v_sched := v_task.metadata -> 'social_scheduler';
  PERFORM private.lotus_social_assert_export_owner(v_sched, p_intake_run_id, p_lease_owner);

  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(COALESCE(v_sched -> 'export_jobs', '[]'::jsonb)) AS j(job)
    WHERE j.job ->> 'role' = v_role
  ) THEN
    RAISE EXCEPTION USING ERRCODE = 'P0409', MESSAGE = 'Já há job de export para este papel nesta execução.';
  END IF;

  UPDATE public.lotus_posts AS t
  SET metadata = jsonb_set(
        t.metadata,
        '{social_scheduler}',
        v_sched || jsonb_build_object(
          'export_jobs',
            COALESCE(v_sched -> 'export_jobs', '[]'::jsonb) || jsonb_build_array(
              jsonb_build_object('role', v_role, 'id', v_id, 'created_at', private.lotus_social_iso(pg_catalog.now()))
            ),
          'export_lease_expires_at',
            private.lotus_social_iso(pg_catalog.now() + pg_catalog.make_interval(secs => p_lease_seconds))
        )
      ),
      updated_at = pg_catalog.now()
  WHERE t.id = p_task_id;

  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION private.lotus_social_save_meta_token(
  p_account_key text,
  p_platform text,
  p_expected_access_token text,
  p_new_access_token text,
  p_new_expires_at timestamptz,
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
BEGIN
  IF p_owner IS NULL THEN
    RETURN false;
  END IF;
  IF p_platform NOT IN ('instagram', 'facebook') THEN
    RAISE EXCEPTION 'plataforma % sem renovação Meta', p_platform USING ERRCODE = '22023';
  END IF;
  IF p_new_access_token IS NULL OR p_new_access_token = '' THEN
    RAISE EXCEPTION 'novo token vazio' USING ERRCODE = '22023';
  END IF;

  PERFORM private.lotus_social_lock_token(p_account_key, p_platform);

  SELECT c.*, ats.decrypted_secret::text AS current_access_token
    INTO v_row
  FROM private.social_account_credentials AS c
  LEFT JOIN vault.decrypted_secrets AS ats ON ats.id = c.access_token_secret_id
  WHERE c.account_key = p_account_key
    AND c.platform = p_platform
  FOR UPDATE OF c;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  IF v_row.refresh_lease_owner IS DISTINCT FROM p_owner
     OR v_row.refresh_lease_expires_at IS NULL
     OR v_row.refresh_lease_expires_at <= pg_catalog.now() THEN
    RETURN false;
  END IF;

  -- CAS: outro processo já trocou o token. Não sobrescreve; libera o lease.
  IF v_row.current_access_token IS DISTINCT FROM p_expected_access_token THEN
    UPDATE private.social_account_credentials AS c
    SET refresh_lease_owner = NULL, refresh_lease_expires_at = NULL
    WHERE c.account_key = p_account_key AND c.platform = p_platform;
    RETURN false;
  END IF;

  v_access_id := private.lotus_social_put_secret(
    v_row.access_token_secret_id,
    'lotus_social:' || p_account_key || ':' || p_platform || ':access_token',
    p_new_access_token
  );

  UPDATE private.social_account_credentials AS c
  SET access_token_secret_id = v_access_id,
      access_token_expires_at = p_new_expires_at,
      refresh_lease_owner = NULL,
      refresh_lease_expires_at = NULL,
      updated_at = pg_catalog.now()
  WHERE c.account_key = p_account_key
    AND c.platform = p_platform;

  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION private.lotus_social_stale_publishing_channels(p_sched jsonb)
RETURNS text[]
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT COALESCE(array_agg(e.key ORDER BY e.key), ARRAY[]::text[])
  FROM jsonb_each(
    CASE WHEN jsonb_typeof(p_sched -> 'platform_results') = 'object'
         THEN p_sched -> 'platform_results'
         ELSE '{}'::jsonb END
  ) AS e(key, value)
  WHERE e.value ->> 'status' = 'publishing'
    AND COALESCE(
      private.lotus_social_safe_timestamptz(e.value ->> 'publishing_started_at')
        < pg_catalog.now() - pg_catalog.make_interval(mins => 20),
      TRUE
    );
$function$;

CREATE OR REPLACE FUNCTION public.lotus_social_acquire_refresh_lease(
  p_account_key text,
  p_platform text,
  p_owner uuid,
  p_seconds integer DEFAULT 60
)
RETURNS boolean
LANGUAGE sql
SECURITY INVOKER
SET search_path = ''
AS $function$
  SELECT private.lotus_social_acquire_refresh_lease(p_account_key, p_platform, p_owner, p_seconds);
$function$;

CREATE OR REPLACE FUNCTION public.lotus_social_claim_due_tasks(
  p_limit integer DEFAULT 20,
  p_project_ids bigint[] DEFAULT NULL
)
RETURNS SETOF public.lotus_posts
LANGUAGE sql
SECURITY INVOKER
SET search_path = ''
AS $function$
  SELECT * FROM private.lotus_social_claim_due_tasks(p_limit, p_project_ids);
$function$;

CREATE OR REPLACE FUNCTION public.lotus_social_claim_exporting_tasks(
  p_limit integer,
  p_lease_seconds integer,
  p_lease_owner text
)
RETURNS SETOF public.lotus_posts
LANGUAGE sql
SECURITY INVOKER
SET search_path = ''
AS $function$
  SELECT * FROM private.lotus_social_claim_exporting_tasks(p_limit, p_lease_seconds, p_lease_owner);
$function$;

CREATE OR REPLACE FUNCTION public.lotus_social_dispatch_channel_begin(
  p_task_id bigint,
  p_run_id text,
  p_owner uuid,
  p_channel text
)
RETURNS text
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT private.lotus_social_dispatch_channel_begin(p_task_id, p_run_id, p_owner, p_channel);
$function$;

CREATE OR REPLACE FUNCTION public.lotus_social_dispatch_channel_finish(
  p_task_id bigint,
  p_run_id text,
  p_owner uuid,
  p_channel text,
  p_outcome text,
  p_result jsonb DEFAULT '{}'::jsonb,
  p_error text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT private.lotus_social_dispatch_channel_finish(
    p_task_id, p_run_id, p_owner, p_channel, p_outcome, p_result, p_error
  );
$function$;

CREATE OR REPLACE FUNCTION public.lotus_social_dispatch_channel_publishing(
  p_task_id bigint,
  p_run_id text,
  p_owner uuid,
  p_channel text
)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT private.lotus_social_dispatch_channel_publishing(p_task_id, p_run_id, p_owner, p_channel);
$function$;

CREATE OR REPLACE FUNCTION public.lotus_social_dispatch_release_run(
  p_task_id bigint,
  p_run_id text,
  p_owner uuid
)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT private.lotus_social_dispatch_release_run(p_task_id, p_run_id, p_owner);
$function$;

CREATE OR REPLACE FUNCTION public.lotus_social_dispatch_renew_run(
  p_task_id bigint,
  p_run_id text,
  p_owner uuid,
  p_lease_seconds integer DEFAULT 900
)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT private.lotus_social_dispatch_renew_run(p_task_id, p_run_id, p_owner, p_lease_seconds);
$function$;

CREATE OR REPLACE FUNCTION public.lotus_social_dispatch_start_run(
  p_task_id bigint,
  p_run_id text,
  p_owner uuid,
  p_lease_seconds integer DEFAULT 900
)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT private.lotus_social_dispatch_start_run(p_task_id, p_run_id, p_owner, p_lease_seconds);
$function$;

CREATE OR REPLACE FUNCTION public.lotus_social_fail_export(
  p_task_id bigint,
  p_intake_run_id text,
  p_lease_owner text,
  p_reason text,
  p_transient boolean DEFAULT true,
  p_retry_seconds integer DEFAULT 60
)
RETURNS text
LANGUAGE sql
SECURITY INVOKER
SET search_path = ''
AS $function$
  SELECT private.lotus_social_fail_export(p_task_id, p_intake_run_id, p_lease_owner, p_reason, p_transient, p_retry_seconds);
$function$;

CREATE OR REPLACE FUNCTION public.lotus_social_finalize_intake(
  p_task_id bigint,
  p_intake_run_id text,
  p_lease_owner text,
  p_media_snapshot jsonb
)
RETURNS boolean
LANGUAGE sql
SECURITY INVOKER
SET search_path = ''
AS $function$
  SELECT private.lotus_social_finalize_intake(p_task_id, p_intake_run_id, p_lease_owner, p_media_snapshot);
$function$;

CREATE OR REPLACE FUNCTION public.lotus_social_get_credentials(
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
LANGUAGE sql
SECURITY INVOKER
SET search_path = ''
AS $function$
  SELECT * FROM private.lotus_social_get_credentials(p_account_key, p_platform);
$function$;

CREATE OR REPLACE FUNCTION public.lotus_social_list_due_tasks(
  p_limit integer DEFAULT 20,
  p_project_ids bigint[] DEFAULT NULL
)
RETURNS TABLE (
  task_id bigint,
  project_id bigint,
  account_key text,
  scheduled_at timestamptz,
  sched_status text,
  publishing_channels jsonb
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT * FROM private.lotus_social_list_due_tasks(p_limit, p_project_ids);
$function$;

CREATE OR REPLACE FUNCTION public.lotus_social_list_expired_snapshots(
  p_retention_days integer DEFAULT 30,
  p_limit integer DEFAULT 50
)
RETURNS TABLE (
  r_task_id bigint,
  r_project_id text,
  r_published_at text,
  r_storage_paths text[]
)
LANGUAGE sql
SECURITY INVOKER
SET search_path = ''
AS $function$
  SELECT * FROM private.lotus_social_list_expired_snapshots(p_retention_days, p_limit);
$function$;

CREATE OR REPLACE FUNCTION public.lotus_social_list_exporting_tasks(
  p_limit integer DEFAULT 5
)
RETURNS SETOF bigint
LANGUAGE sql
SECURITY INVOKER
SET search_path = ''
AS $function$
  SELECT * FROM private.lotus_social_list_exporting_tasks(p_limit);
$function$;

CREATE OR REPLACE FUNCTION public.lotus_social_list_meta_tokens_due(p_within_days integer DEFAULT 10)
RETURNS TABLE (account_key text, platform text, access_token_expires_at timestamptz)
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT * FROM private.lotus_social_list_meta_tokens_due(p_within_days);
$function$;

CREATE OR REPLACE FUNCTION public.lotus_social_list_review_sos_pending(p_limit integer DEFAULT 20)
RETURNS TABLE (task_id bigint, project_id bigint, review_reason text, review_channels jsonb)
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT * FROM private.lotus_social_list_review_sos_pending(p_limit);
$function$;

CREATE OR REPLACE FUNCTION public.lotus_social_list_stale_publishing(p_limit integer DEFAULT 50)
RETURNS TABLE (task_id bigint, channel text, publishing_started_at timestamptz)
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT * FROM private.lotus_social_list_stale_publishing(p_limit);
$function$;

CREATE OR REPLACE FUNCTION public.lotus_social_mark_publish_uncertain(p_task_id bigint)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT private.lotus_social_dispatch_mark_uncertain(p_task_id);
$function$;

CREATE OR REPLACE FUNCTION public.lotus_social_mark_review_sos_sent(p_task_id bigint)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT private.lotus_social_mark_review_sos_sent(p_task_id);
$function$;

CREATE OR REPLACE FUNCTION public.lotus_social_mark_snapshot_deleted(
  p_task_id bigint,
  p_published_at text,
  p_storage_paths text[],
  p_retention_days integer DEFAULT 30
)
RETURNS boolean
LANGUAGE sql
SECURITY INVOKER
SET search_path = ''
AS $function$
  SELECT private.lotus_social_mark_snapshot_deleted(p_task_id, p_published_at, p_storage_paths, p_retention_days);
$function$;

CREATE OR REPLACE FUNCTION public.lotus_social_release_export_lease(
  p_task_id bigint,
  p_intake_run_id text,
  p_lease_owner text,
  p_defer_seconds integer DEFAULT 0
)
RETURNS boolean
LANGUAGE sql
SECURITY INVOKER
SET search_path = ''
AS $function$
  SELECT private.lotus_social_release_export_lease(p_task_id, p_intake_run_id, p_lease_owner, p_defer_seconds);
$function$;

CREATE OR REPLACE FUNCTION public.lotus_social_release_refresh_lease(
  p_account_key text,
  p_platform text,
  p_owner uuid
)
RETURNS void
LANGUAGE sql
SECURITY INVOKER
SET search_path = ''
AS $function$
  SELECT private.lotus_social_release_refresh_lease(p_account_key, p_platform, p_owner);
$function$;

CREATE OR REPLACE FUNCTION public.lotus_social_renew_export_lease(
  p_task_id bigint,
  p_intake_run_id text,
  p_lease_owner text,
  p_lease_seconds integer DEFAULT 120
)
RETURNS boolean
LANGUAGE sql
SECURITY INVOKER
SET search_path = ''
AS $function$
  SELECT private.lotus_social_renew_export_lease(p_task_id, p_intake_run_id, p_lease_owner, p_lease_seconds);
$function$;

CREATE OR REPLACE FUNCTION public.lotus_social_reserve_intake(
  p_task_id bigint,
  p_scheduler jsonb
)
RETURNS jsonb
LANGUAGE sql
SECURITY INVOKER
SET search_path = ''
AS $function$
  SELECT private.lotus_social_reserve_intake(p_task_id, p_scheduler);
$function$;

CREATE OR REPLACE FUNCTION public.lotus_social_resolve_review(
  p_task_id bigint,
  p_channel text,
  p_outcome text,
  p_note text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT private.lotus_social_resolve_review(p_task_id, p_channel, p_outcome, p_note);
$function$;

CREATE OR REPLACE FUNCTION public.lotus_social_save_export_job(
  p_task_id bigint,
  p_intake_run_id text,
  p_lease_owner text,
  p_job jsonb,
  p_lease_seconds integer DEFAULT 120
)
RETURNS boolean
LANGUAGE sql
SECURITY INVOKER
SET search_path = ''
AS $function$
  SELECT private.lotus_social_save_export_job(p_task_id, p_intake_run_id, p_lease_owner, p_job, p_lease_seconds);
$function$;

CREATE OR REPLACE FUNCTION public.lotus_social_save_meta_token(
  p_account_key text,
  p_platform text,
  p_expected_access_token text,
  p_new_access_token text,
  p_new_expires_at timestamptz,
  p_owner uuid
)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT private.lotus_social_save_meta_token(
    p_account_key, p_platform, p_expected_access_token, p_new_access_token, p_new_expires_at, p_owner
  );
$function$;

CREATE OR REPLACE FUNCTION public.lotus_social_save_tokens(
  p_account_key text,
  p_platform text,
  p_expected_refresh_token text,
  p_access_token text,
  p_refresh_token text,
  p_access_token_expires_at timestamptz,
  p_owner uuid
)
RETURNS boolean
LANGUAGE sql
SECURITY INVOKER
SET search_path = ''
AS $function$
  SELECT private.lotus_social_save_tokens(
    p_account_key, p_platform, p_expected_refresh_token,
    p_access_token, p_refresh_token, p_access_token_expires_at, p_owner
  );
$function$;

-- Permissões: wrappers públicos só para service_role (Edge Functions).
-- Funções privadas: só postgres (pg_cron e SQL Editor) e os wrappers SECURITY DEFINER.
DO $grants$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure AS sig, n.nspname AS sch FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname IN ('public','private') AND p.proname LIKE 'lotus_social_%'
  LOOP
    IF r.sch = 'public' THEN
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', r.sig);
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', r.sig);
    ELSE
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role', r.sig);
    END IF;
  END LOOP;
END;
$grants$;

GRANT SELECT, UPDATE ON public.lotus_posts TO service_role;
GRANT SELECT ON public.lotus_accounts TO service_role;
