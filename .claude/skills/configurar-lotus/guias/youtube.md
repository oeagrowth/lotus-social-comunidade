# Guia: YouTube Shorts

> Rascunho. Conferir telas do Google Cloud Console.

1. Criar projeto no Google Cloud Console e ativar a **YouTube Data API v3**.
2. Configurar a tela de consentimento OAuth (externa, adicionar o próprio e-mail
   como usuária de teste).
3. Criar credencial **OAuth Client ID** (aplicativo da Web) com o redirect que o
   Claude mostrar.
4. Autorizar pelo link gerado; os tokens vão para o Vault.
5. Atenção: em modo de teste, o Google expira o refresh token em 7 dias.
   Publicar o app (sem verificação, uso próprio) evita isso — confirmar regra atual.
