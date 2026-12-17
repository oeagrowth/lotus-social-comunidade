ALTER TABLE public.lotus_posts
  DROP CONSTRAINT lotus_posts_publication_type_check,
  ADD CONSTRAINT lotus_posts_publication_type_check
    CHECK (publication_type IN ('imagem', 'carrossel', 'reel', 'reel_teste', 'story_imagem', 'story_video'));
