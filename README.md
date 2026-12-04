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

## Para quem desenvolve

```bash
cd supabase/functions && deno test --allow-env
```

## Segurança

- Nunca faça commit de tokens, `.env` ou do arquivo `respostas.local.json`.
- Cada pessoa roda a própria cópia; ninguém acessa o Supabase de ninguém.
