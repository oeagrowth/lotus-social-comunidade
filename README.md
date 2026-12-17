# Lotus Social (comunidade Growth PWR)

Agendador de posts para Instagram, Facebook e YouTube Shorts que roda
inteiro no **seu** Supabase: tabelas, funções SQL, `pg_cron` e Edge Functions.
Não usa n8n.

> Status: em construção. Banco e Edge Functions portados e testados localmente;
> ainda não validados num Supabase real. LinkedIn ainda não tem publicador.

## Como começar

1. Crie uma conta no GitHub e no Supabase (plano gratuito serve para começar).
2. Clone este repositório e abra a pasta no Claude Code (terminal, VS Code ou app).
3. Digite:

```
/configurar-lotus
```

O Claude vai perguntar sobre seus projetos, onde ficam suas tarefas e quais
redes você usa. Depois ele gera a configuração e te guia, passo a passo, para
pegar as credenciais da Meta, do Canva (opcional) e do YouTube.

## Como funciona

```
sua tabela de tarefas ──trigger──┐
                                 ├──> lotus_posts ──pg_cron──> lotus-dispatcher ──> redes sociais
ferramenta externa ──webhook─────┘          │
                                            └──> (opcional) exportação do Canva
```

- **`lotus_posts`**: a fila. Cada linha é um post, com o estado em `metadata.social_scheduler`.
- **Imagens**: vêm de um design do Canva *ou* de URLs https públicas (`media_urls`).
  Em ambos os casos o Lotus copia a mídia para o bucket `lotus-social-snapshots`.
- **Credenciais**: ficam no Vault do Supabase, nunca no código.

### Reel de teste

Na tabela de origem, selecione **Reel de teste** com o valor `reel_teste`.
Se você cadastra posts pelo webhook, envie `"publication_type": "reel_teste"`.
Use um vídeo do Canva ou uma URL HTTPS de vídeo e deixe o título do YouTube vazio.

O Lotus envia o vídeo somente ao Instagram como Reel de teste em modo manual.
Para compartilhá-lo com seguidores depois do teste, use o aplicativo do Instagram.
A conta precisa ter acesso ao recurso na Meta. Se a Meta recusar o teste, o Lotus
registra a falha sem fazer uma nova tentativa como Reel comum.

Em instalações existentes, aplique a migração `20260101000300_lotus_reel_de_teste.sql`
e atualize as funções `lotus-webhook`, `lotus-social-intake`, `lotus-dispatcher` e
`lotus-publish-meta` antes de usar o novo tipo.

## Para quem desenvolve

```bash
cd supabase/functions && deno test --allow-env
```

## Segurança

- Nunca faça commit de tokens, `.env` ou do arquivo `respostas.local.json`.
- Cada pessoa roda a própria cópia; ninguém acessa o Supabase de ninguém.
