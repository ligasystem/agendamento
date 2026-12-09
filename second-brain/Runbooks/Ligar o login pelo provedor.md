---
tipo: runbook
projeto: "[[LigaSystem]]"
tags: [runbook, sso, oidc, login]
---
# Ligar o login pelo provedor do hospital (SSO)

Decisão: [[ADR-062 Login pelo provedor do hospital]]. Gratuito em todos os provedores abaixo.

## 1. Pegar o endereço de retorno
No painel, como admin: **Usuários → Login pelo provedor do hospital**. Copie o endereço mostrado, por exemplo `https://ligasystem-api.onrender.com/api/v1/auth/sso/callback`.

## 2. Cadastrar o LigaSystem no provedor

### Google Workspace
1. Abra o Google Cloud Console com uma conta do domínio do hospital e crie um projeto (ou use um existente).
2. Em **APIs e serviços → Tela de consentimento OAuth**, escolha o tipo **Interno**, para só contas do domínio entrarem.
3. Em **Credenciais → Criar credenciais → ID do cliente OAuth**, escolha o tipo **Aplicativo da Web**.
4. Em **URIs de redirecionamento autorizados**, cole o endereço do passo 1.
5. Anote o **ID do cliente** e a **chave secreta**.
6. O emissor é `https://accounts.google.com`.

### Microsoft Entra ID (Azure AD / Microsoft 365)
1. No portal do Entra ID, abra **Registros de aplicativo → Novo registro** e escolha a opção de contas **somente deste diretório**.
2. Em **URI de redirecionamento**, escolha **Web** e cole o endereço do passo 1.
3. Em **Certificados e segredos → Novo segredo do cliente**, crie o segredo e anote o **Valor**. Ele vence: anote a data e troque o segredo no painel antes dela.
4. Anote o **ID do aplicativo (cliente)** e o **ID do diretório (locatário)**.
5. O emissor é `https://login.microsoftonline.com/<ID do diretório>/v2.0`.
6. Em **Permissões de API**, confira se estão lá `openid`, `email` e `profile` (já vêm por padrão).

### Keycloak
1. No realm do hospital, crie um cliente do tipo **OpenID Connect** e ligue **Client authentication**.
2. Em **Valid redirect URIs**, cole o endereço do passo 1.
3. Em **Credentials**, copie o segredo.
4. O emissor é `https://<keycloak>/realms/<realm>`.

## 3. Configurar no LigaSystem
1. Em **Usuários → Login pelo provedor → Configurar**, informe o emissor, o client ID, o segredo e os domínios de e-mail do hospital (ex.: `hospital.org.br`). Em **Situação**, escolha **Ativo**.
2. Confira que cada pessoa já tem usuário no LigaSystem **com o mesmo e-mail** do provedor. O SSO não cria contas.
3. Teste numa aba anônima: digite o e-mail, clique em **Entrar com o login do hospital** e entre.
4. Quando todos tiverem entrado ao menos uma vez, marque **Bloquear senha** se quiser. Os admins mantêm a senha para emergências.

## Problemas comuns
- **"O provedor não respondeu" ao salvar:** o emissor está errado. Abra `<emissor>/.well-known/openid-configuration` no navegador: tem que mostrar um JSON.
- **"redirect_uri_mismatch" no Google ou "AADSTS50011" na Microsoft:** o endereço cadastrado no provedor não é exatamente o do passo 1 (confira https, barra no fim e domínio).
- **"Não há usuário ativo com o e-mail…":** crie o usuário com esse e-mail, ou reative-o.
- **"…a conta está ligada a outra identidade do provedor":** a conta da pessoa foi recriada no Google ou na Microsoft. Em Usuários, clique em **Desvincular SSO** na linha dela e peça para entrar de novo.
- **Segredo da Microsoft venceu:** crie um novo no Entra ID e cole em **Alterar → Client secret** (o resto fica igual).
