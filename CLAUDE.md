# Instruções para o Claude

Este repositório é usado por pessoas da comunidade Growth PWR que **não são
desenvolvedoras**. Fale em português, em linguagem simples, um passo por vez.

## Regras

- Para configurar, use a skill `configurar-lotus`. Se a pessoa disser "configurar",
  "instalar" ou "começar", rode-a.
- Nunca peça para a pessoa colar tokens ou senhas no chat. Credenciais vão direto
  para o Vault pelo comando que a skill mostra, ou para um `.env` local ignorado
  pelo git.
- Nunca faça commit de `.env`, `respostas.local.json` ou qualquer arquivo com token.
- Antes de rodar `supabase db push` ou `supabase functions deploy`, mostre o que
  vai acontecer e peça confirmação.
- As respostas da configuração ficam em `respostas.local.json` (fora do git).
  Releia esse arquivo antes de gerar ou alterar configuração.
- Telas da Meta, do Canva e do Google mudam. Se o que a pessoa vê não bate com o
  guia, peça um print ou a descrição da tela e adapte; não invente botões.

## Estrutura

- `supabase/migrations/`: esquema (fila `lotus_posts`, credenciais, funções, cron).
- `supabase/functions/`: Edge Functions (intake, dispatcher, publicação, alertas).
- `templates/`: modelos preenchidos pela skill (trigger da tabela, config de contas).
- `.claude/skills/configurar-lotus/`: roteiro de perguntas e guias de credenciais.
