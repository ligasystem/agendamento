---
tipo: decisao
status: aceita
data: 2026-12-07
projeto: "[[LigaSystem]]"
tags: [adr, seguranca, autenticacao, lgpd]
---
# ADR-007: Login por usuário (e-mail e senha) no painel

## Contexto
O painel usava chaves de API compartilhadas por estação. A auditoria registrava "Recepção", não a pessoa;
trocar a chave afetava todos e não havia como bloquear uma pessoa. Para dados de saúde (LGPD) é preciso saber quem fez cada ação.

## Decisão
- Tabelas `users` e `user_sessions` com RLS por tenant (mesmo padrão do resto). E-mail é o login, único no sistema.
- Senha: hash **scrypt** calculado na API (Node `crypto`, sem dependência); o banco nunca vê a senha.
- Sessão: token aleatório `lss_…` enviado como Bearer; no banco só o SHA-256. Expira com 2 h sem uso ou 12 h no total.
- Login antes de conhecer o tenant via funções `auth_*` SECURITY DEFINER mínimas (como `auth_api_key`).
- Proteções: mesma resposta para e-mail inexistente e senha errada (inclusive no tempo), limite por IP (20 tentativas em 15 min). O bloqueio de 15 min por usuário após 5 erros foi retirado em dez/2026, a pedido do hospital: senhas erradas não travam mais a conta.
- Senha provisória gerada pelo sistema; troca obrigatória no primeiro acesso e após redefinição (demais rotas bloqueadas até trocar).
- Admin do hospital gerencia usuários no painel; o hospital nunca fica sem admin ativo. Primeiro admin via `npm run user:create`.
- Chaves de API continuam para **integrações** (agente do WhatsApp).

## Alternativas consideradas
- **Supabase Auth**: exporia o projeto ao PostgREST/JWT do Supabase e acoplaria a API a ele; o modelo atual mantém o banco fechado (ver [[ADR-005 Supabase como banco gerenciado]]).
- **Cookie HttpOnly**: protege melhor contra XSS, mas exige proteção CSRF; o painel não carrega scripts de terceiros e escapa toda saída. Reavaliar se o painel crescer.

## Consequências
- Auditoria passa a registrar `actor_type = user` com o nome da pessoa.
- Recuperação de senha é pelo admin (sem e-mail automático, que exigiria um serviço de e-mail).
