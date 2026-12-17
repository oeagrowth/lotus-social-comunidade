---
name: configurar-lotus
description: Configura o Lotus Social no Supabase da pessoa, fazendo perguntas sobre projetos, colunas e redes, e guiando a obtenção das credenciais (Meta, Canva, YouTube). Use quando a pessoa quiser instalar, configurar, começar ou adicionar uma conta.
---

# Configurar o Lotus Social

Conduza a pessoa por etapas. **Uma pergunta por vez.** Use a ferramenta de
perguntas da IDE quando houver opções fechadas. Grave cada resposta em
`respostas.local.json` (crie se não existir) para poder retomar depois.

Se `respostas.local.json` já existir, mostre um resumo e pergunte de qual etapa
quer continuar.

## Etapa 1: Supabase

1. Pergunte se já tem um projeto no Supabase. Se não, siga `guias/supabase.md`.
2. Verifique se o Supabase CLI está instalado (`supabase --version`). Se não,
   mostre o comando de instalação para o sistema dela.
3. Rode `supabase login` e `supabase link --project-ref <ref>`. O `ref` está na
   URL do painel (`https://supabase.com/dashboard/project/<ref>`).

## Etapa 2: Projetos e contas

Para cada projeto (marca, cliente, perfil) pergunte:

- Nome curto, só minúsculas, números e `_` (vira `account_key`). Ex.: `minhamarca`.
- @ do Instagram.
- Em quais redes publica: Instagram, Facebook e YouTube Shorts.
  (LinkedIn ainda não tem publicador nesta versão; avise se ela perguntar.)
- Se aceita convite de colaboração no Instagram e capa personalizada de Reel.
- Se o feed vai para todas essas redes ou só algumas.

Pergunte se há mais projetos até ela dizer que não. Cada projeto vira uma linha em
`public.lotus_accounts` (gere o `INSERT` para ela rodar no SQL Editor). Os ids do
Instagram e da Página do Facebook entram depois, na etapa 5.

## Etapa 3: De onde vêm as tarefas

Pergunte (opções fechadas):

- **Uma tabela no meu Supabase.** Pergunte o nome da tabela e, para cada campo
  abaixo, o nome da coluna (ou "não tenho"):

  | Campo do Lotus | Obrigatório | Exemplo |
  | --- | --- | --- |
  | id da tarefa | sim | `id` |
  | projeto (`account_key` ou algo que mapeie para ele) | sim | `projeto` |
  | legenda | sim | `legenda` |
  | data e hora de publicação | sim | `data_publicacao` |
  | tipo (imagem, carrossel, reel, reel_teste, story_imagem, story_video) | sim | `tipo` |
  | link do Canva | se usar Canva | `canva_url` |
  | páginas do Canva | se usar Canva | `paginas` |
  | URLs das imagens/vídeo | se não usar Canva | `midias` |
  | título do YouTube | não | `titulo_youtube` |
  | colaboradores / marcações | não | `colaboradores` |
  | coluna/status que dispara o agendamento | sim | `status = 'agendar'` |

  Depois gere `supabase/migrations/<timestamp>_lotus_trigger_origem.sql` a partir
  de `templates/trigger-origem.sql`, trocando os marcadores `{{...}}`.

- **Uma ferramenta externa** (Notion, ClickUp, planilha, Make, Zapier).
  Explique que ela vai chamar o webhook `lotus-webhook` com o JSON de
  `templates/webhook-exemplo.json` e o header `x-lotus-key`. Gere uma chave
  aleatória e grave com `supabase secrets set LOTUS_WEBHOOK_KEY=...` (é diferente
  da chave interna). Mostre o exemplo com os campos dela.

## Etapa 4: Imagens

Pergunte: "Você cria as artes no Canva e quer que o Lotus exporte sozinho?"

- **Sim**: siga `guias/canva.md`.
- **Não**: explique as opções: URL pública da imagem/vídeo, ou subir no bucket
  público do Supabase Storage. Registre `"canva": false`.

## Etapa 5: Credenciais das redes

Para cada rede escolhida na etapa 2, siga o guia correspondente:
`guias/meta.md` (Instagram e Facebook) e `guias/youtube.md`. No fim do guia da
Meta, grave `instagram_user_id` e `facebook_page_id` em `lotus_accounts`.

Mostre **um passo por vez** e espere a pessoa confirmar. Ao final de cada guia,
rode o teste indicado nele. Credenciais são gravadas pela função
`lotus_social_store_credentials` (ver o guia); nunca no chat nem em arquivo
versionado.

## Etapa 6: Alertas

Pergunte como quer ser avisada quando um post falhar:
- Slack: webhook de entrada → `supabase secrets set LOTUS_SOS_SLACK_WEBHOOK_URL=...`
- Outro webhook https (Make, Zapier, e-mail via automação) → `LOTUS_SOS_WEBHOOK_URL`
- Nenhum: os avisos ficam só no log da função `lotus-sos`.

## Etapa 7: Deploy e teste

1. Mostre a lista de migrações e funções que vão subir. Peça confirmação.
2. Gere a chave interna e grave nos dois lugares:
   - `supabase secrets set LOTUS_SOCIAL_INTERNAL_KEY=<chave>`
   - no SQL Editor: `select vault.create_secret('<chave>', 'lotus_social_internal_key');`
     e `select vault.create_secret('https://<ref>.supabase.co', 'lotus_project_url');`
3. `supabase db push`
4. `supabase functions deploy --no-verify-jwt` (as funções conferem a própria chave).
5. Cadastre um post de teste para daqui a 10 minutos, numa conta de teste se
   possível, e acompanhe `lotus_posts` até `published` ou erro.
