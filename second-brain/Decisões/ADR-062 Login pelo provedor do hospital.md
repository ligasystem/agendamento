---
tipo: decisao
status: aceita
data: 2026-12-09
projeto: "[[LigaSystem]]"
tags: [adr, seguranca, login, sso, oidc]
---
# ADR-062: Login pelo provedor do hospital (SSO com OpenID Connect)

## Contexto
Hospitais maiores já têm o cadastro dos funcionários no Google Workspace, no Microsoft Entra ID (Azure AD) ou num Keycloak. Quando alguém sai, o TI desliga a conta lá, mas a senha do LigaSystem continua valendo até um admin lembrar de desativar. Também é mais uma senha para a equipe decorar. Os usuários nominais com e-mail e senha já existem (migration 009), e a auditoria depende deles.

## Decisão
- **Protocolo:** OpenID Connect genérico, fluxo *authorization code* com PKCE S256, `state` e `nonce`. Um único código serve Google, Microsoft e Keycloak; o hospital informa o emissor (issuer), o client ID e o client secret.
- **Sem dependências novas:**
  - a descoberta (`/.well-known/openid-configuration`) e as chaves (JWKS) são lidas com `fetch`, com cache de 1 h;
  - a chave é buscada de novo quando aparece um `kid` desconhecido, que é como o provedor troca de chave;
  - a assinatura do `id_token` é conferida com `node:crypto` (RS256 e ES256);
  - também são conferidos o emissor, a audiência (`aud`/`azp`), a validade (`exp`/`iat`, com folga de 60 s) e o `nonce`;
  - o documento de descoberta precisa declarar o mesmo emissor configurado.
- **Quem entra:**
  - O SSO não cria contas nem muda papéis. A pessoa precisa já ter usuário ativo no LigaSystem com o mesmo e-mail, e o papel continua sendo o do LigaSystem.
  - O e-mail vem da claim `email` (ou de `preferred_username`, se for um e-mail, como no Entra ID). E-mail com `email_verified = false` é recusado, assim como e-mail fora dos domínios configurados do hospital.
  - O primeiro login grava o `sub` do provedor em `users.sso_subject`. Depois disso, outra identidade com o mesmo e-mail é recusada, o que cobre uma conta recriada ou um e-mail reaproveitado. O admin pode desfazer esse vínculo no painel.
- **Qual hospital:** o login começa pelo e-mail. O domínio aponta o hospital (`auth_sso_discover`), e um domínio só pode pertencer a um hospital. A resposta só diz se o domínio usa SSO; não revela se o e-mail existe.
- **Senha:**
  - Continua valendo, a menos que o admin marque **"Bloquear senha"** (`require_sso`).
  - Mesmo com o bloqueio, os admins mantêm a senha, como acesso de emergência se o provedor cair ou for mal configurado.
  - Uma sessão aberta pelo SSO não cai na troca obrigatória da senha provisória (`user_sessions.via_sso`).
- **Sessão:** a mesma do login por senha (`auth_login_ok`: 12 h no total e 2 h sem uso, desativar o usuário derruba na hora). O token volta ao painel no fragmento da URL (`/#sso=…`), que não aparece em logs de servidor nem no Referer, e o painel apaga o fragmento na hora.
- **Segredos:**
  - o client secret é guardado cifrado com a mesma chave do Vault de CPF e telefone (`private.pii_enc`);
  - nunca volta na leitura e é trocado só quando enviado;
  - entra na troca de chave `private.pii_rotacionar()`;
  - `state`, `nonce` e `code_verifier` ficam 10 minutos em `sso_logins` (só o hash do `state`), valem uma única vez e não são acessíveis pelo papel do app, só pelas funções SECURITY DEFINER.
- **Endereço de retorno:** `<base>/api/v1/auth/sso/callback`. A base vem de `PUBLIC_BASE_URL` ou do próprio pedido (com `trust proxy`), e o painel mostra o endereço exato para o TI cadastrar no provedor.
- **Configuração:** pelo admin do hospital, em Usuários → "Login pelo provedor do hospital", com auditoria (`sso_configurado`, sem o segredo). Para ligar, o provedor precisa responder à descoberta na hora.

## Alternativas consideradas
- **SAML 2.0:** comum em hospitais antigos, mas exige XML assinado (xmldsig) e uma biblioteca grande. Google, Microsoft e Keycloak falam OIDC.
- **Biblioteca `openid-client`:** completa, mas a parte necessária aqui (descoberta, PKCE, um POST e a verificação de um JWT) cabe em ~150 linhas auditáveis, sem dependência nova.
- **Criar o usuário no primeiro login (JIT):** daria a qualquer pessoa do domínio acesso a dados de pacientes. O admin continua decidindo quem entra e com qual papel.

## Consequências
- Desligar alguém no Google ou na Microsoft tira o acesso ao LigaSystem no próximo login. Sessões abertas duram até 2 h sem uso; para corte imediato, o admin desativa o usuário aqui.
- A migration `061_sso` cria `tenant_sso`, `sso_logins`, `users.sso_subject` e `user_sessions.via_sso`, e recria `auth_session` e `private.pii_rotacionar()`.
- O e2e (seção 98g) roda um provedor OIDC simulado, com chave RSA gerada na hora, e cobre:
  - o fluxo completo e o vínculo do `sub`;
  - `state` reusado;
  - `nonce`, assinatura e audiência errados;
  - e-mail não verificado ou de fora do domínio;
  - usuário inexistente;
  - senha bloqueada e o admin de emergência.
- Como cadastrar o app no Google e na Microsoft: [[Ligar o login pelo provedor]].

## Produção
- 2026-12-09: migration `061_sso` aplicada no Supabase de produção. Antes, conferi que `auth_session` e `private.pii_rotacionar()` em produção eram idênticas às das migrations 009 e 057.
- Em seguida, `061_sso_politica` acrescentou a política `sem_acesso_direto` (`USING false`) em `sso_logins`, que já está no arquivo 061.
- Conferência depois:
  - 6 funções `auth_sso_*`;
  - `ligasystem_app` executa `auth_sso_login`, e `anon` não executa nada do SSO;
  - o app não lê `sso_logins`;
  - nenhum hospital configurado (o SSO nasce desligado);
  - os jobs do pg_cron (webhooks, lembretes e limpeza) rodando com sucesso;
  - os avisos de segurança do Supabase vazios.
