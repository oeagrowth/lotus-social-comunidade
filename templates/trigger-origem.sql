-- Template preenchido pela skill configurar-lotus.
-- Liga a tabela de tarefas da pessoa à fila do Lotus.
-- Marcadores: {{TABELA}}, {{COL_ID}}, {{COL_PROJETO}}, {{COL_LEGENDA}}, {{COL_DATA}},
-- {{COL_TIPO}}, {{COL_CANVA_URL}}, {{COL_CANVA_PAGINAS}}, {{COL_MIDIAS}},
-- {{COL_TITULO_YOUTUBE}}, {{COL_COLABORADORES}}, {{CONDICAO_AGENDAR}}.
-- Campo que a pessoa não tem: a skill troca a expressão por NULL.

CREATE OR REPLACE FUNCTION private.lotus_from_origem()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_post_id bigint;
BEGIN
  IF NOT ({{CONDICAO_AGENDAR}}) THEN
    RETURN NEW;
  END IF;

  INSERT INTO public.lotus_posts AS p (
    account_key, source_ref, caption, scheduled_at, publication_type,
    canva_url, canva_pages, media_urls, youtube_title, collaborators
  ) VALUES (
    NEW.{{COL_PROJETO}}::text,
    NEW.{{COL_ID}}::text,
    NEW.{{COL_LEGENDA}},
    NEW.{{COL_DATA}}::timestamptz,
    NEW.{{COL_TIPO}}::text,
    {{COL_CANVA_URL}},
    {{COL_CANVA_PAGINAS}},
    {{COL_MIDIAS}},
    {{COL_TITULO_YOUTUBE}},
    {{COL_COLABORADORES}}
  )
  ON CONFLICT (account_key, source_ref) DO UPDATE SET
    caption = EXCLUDED.caption,
    scheduled_at = EXCLUDED.scheduled_at,
    publication_type = EXCLUDED.publication_type,
    canva_url = EXCLUDED.canva_url,
    canva_pages = EXCLUDED.canva_pages,
    media_urls = EXCLUDED.media_urls,
    youtube_title = EXCLUDED.youtube_title,
    collaborators = EXCLUDED.collaborators,
    updated_at = pg_catalog.now()
  WHERE p.completed_at IS NULL
  RETURNING p.id INTO v_post_id;

  -- Prepara o agendamento (exporta Canva ou valida mídias) de forma assíncrona.
  IF v_post_id IS NOT NULL THEN
    PERFORM private.lotus_call('lotus-social-intake', pg_catalog.jsonb_build_object('post_id', v_post_id));
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS lotus_from_origem ON {{TABELA}};
CREATE TRIGGER lotus_from_origem
  AFTER INSERT OR UPDATE ON {{TABELA}}
  FOR EACH ROW EXECUTE FUNCTION private.lotus_from_origem();
