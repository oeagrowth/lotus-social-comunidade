# Guia: Canva (opcional)

> Rascunho. Confirmar na documentação da Canva Connect API se integrações
> privadas exigem aprovação e se o plano da pessoa permite export pela API.

Sem Canva, o Lotus usa URLs de imagem/vídeo ou o bucket `lotus-midias`.

## Passos

1. Acessar o portal de desenvolvedores do Canva e criar uma **integração**
   (Connect API), do tipo privada/para uso próprio.
2. Escopos mínimos: leitura de design e export (`design:meta:read`,
   `design:content:read` — conferir nomes atuais).
3. Em **URL de redirecionamento**, colocar a URL que o Claude mostrar
   (função `lotus-canva-oauth` do Supabase dela).
4. Anotar o **Client ID** e gerar o **Client Secret**.
5. Abrir o link de autorização que o Claude gerar, aprovar no Canva. A função
   grava os tokens no Vault. O Canva troca o refresh token a cada renovação; o
   Lotus cuida disso.

## Teste

Exportar uma página de um design de teste e ver o arquivo no Storage.
