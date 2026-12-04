# Guia: Meta (Instagram e Facebook)

> Rascunho. Conferir cada tela na documentação atual da Meta antes de publicar
> este guia. Se a tela que a pessoa vê for diferente, adapte com ela.

## Pré-requisitos

- Conta do Instagram **profissional** (Empresa ou Criador de conteúdo).
- Uma **Página do Facebook** ligada a essa conta do Instagram.
- A pessoa precisa ser administradora da Página.

## Passos

1. Acessar developers.facebook.com e entrar com o Facebook da pessoa.
   Se for o primeiro acesso, registrar-se como desenvolvedora.
2. **Criar app** → caso de uso de gerenciar/publicar conteúdo no Instagram e na
   Página. Dar um nome (ex.: `lotus-<marca>`).
3. No app, adicionar os produtos/permissões necessários para publicar:
   `instagram_basic`, `instagram_content_publish`, `pages_show_list`,
   `pages_read_engagement`, `pages_manage_posts` (conferir lista atual).
4. Em **Funções do app**, garantir que a própria pessoa está como administradora.
   Em modo de desenvolvimento, o app publica nas contas de quem tem função no app.
5. Abrir o **Explorador da Graph API**, escolher o app, marcar as permissões do
   passo 3 e gerar um token de usuário.
6. Trocar pelo token de **longa duração** (60 dias) e obter o token da Página.
   O Lotus renova o token sozinho antes de expirar.
7. Anotar: id da Página, id da conta do Instagram (`instagram_business_account`).

## Gravar

O Claude mostra um comando SQL para a pessoa rodar no **SQL Editor do Supabase**
(não no chat):

```sql
select private.lotus_social_store_credentials(
  p_account_key => '<account_key>',
  p_platform    => 'instagram',
  p_access_token => '<cole aqui no SQL Editor>',
  p_meta => jsonb_build_object('ig_user_id', '<id>', 'page_id', '<id>')
);
```

## Teste

`GET https://graph.facebook.com/<versão>/<ig_user_id>?fields=username` deve
retornar o @ da conta.
