---
tipo: decisao
status: aceita
data: 2026-12-09
projeto: "[[LigaSystem]]"
tags: [adr, seguranca]
---
# ADR-057: Revisão de segurança e cabeçalhos do painel

## Contexto
Revisão do código da API e do painel (dez/2026), depois de todos os módulos prontos. O painel guarda a credencial no `sessionStorage` da aba. Se um texto livre (nome de paciente vindo do WhatsApp, observação, motivo) virasse HTML executável, um script poderia ler essa credencial.

## O que foi conferido
- **SQL:** os trechos montados dinamicamente usam só nomes de coluna e filtros de listas fixas (enums do Zod). Todo valor vai como parâmetro (`$n`).
- **Isolamento entre hospitais:** todas as tabelas com `tenant_id` têm RLS. A API só usa o pool direto nas funções de login (`SECURITY DEFINER`). O e2e (seção 14) cobre o acesso cruzado.
- **Senhas e tokens:** scrypt com sal e comparação em tempo constante. Hash de API key e de sessão em SHA-256. `slot_token` com HMAC e expiração. Login limitado por IP, sem revelar quais e-mails existem.
- **Painel:** o modal genérico (`ask`) escapa título, rótulos e opções. Os avisos usam `textContent`. As tabelas passam texto livre por `esc()`. Não foi achado ponto de injeção.
- **Webhooks:** a URL de destino só é cadastrada por script (com papel de serviço), não pela API, então não há SSRF a partir do painel.

## Decisão
Defesa em profundidade com cabeçalhos em todas as respostas:
- `Content-Security-Policy`: `script-src 'self'` (o painel não tem script inline nem CDN), `object-src 'none'`, `base-uri 'none'`, `frame-ancestors 'none'`. Um HTML injetado não executa. `style-src` aceita inline por causa de atributos `style=` no HTML.
- `X-Frame-Options: DENY` (clickjacking), `Referrer-Policy: no-referrer`, `Permissions-Policy` sem câmera/microfone/localização, `Cross-Origin-Opener-Policy: same-origin`.
- `Strict-Transport-Security` só em produção (o Render serve HTTPS).

## Consequências
- Conferido no navegador: as 61 abas renderizam igual com e sem CSP, sem violação no console. A impressão do cronograma de RT (janela própria) continua funcionando.
- Um script ou CSS de CDN no futuro exige incluir o domínio na CSP (`src/app.ts`).
- Limite por credencial (`src/middleware/rateLimit.ts`): 600 requisições/min por usuário ou chave (`RATE_LIMIT_PER_MIN`), em balde de fichas na memória. Acima disso, 429 `LIMITE_DE_REQUISICOES` com `Retry-After`. Cobre um agente de WhatsApp em laço ou uma chave vazada. Uma pessoa no painel fica muito abaixo; o agente atende ~200 passos de conversa por minuto antes de encostar no limite. O e2e roda com limite alto porque dispara em rajada.
- Fica para depois: criptografia de CPF/telefone em repouso (listado em "Próximos passos" do README). Exige busca por hash, porque a recepção procura paciente por CPF e telefone.
