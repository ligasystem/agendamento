---
tipo: runbook
projeto: "[[LigaSystem]]"
tags: [runbook, cadastro, tenant]
---
# Cadastrar hospital (tenant real)

> [!warning] Dados reais ficam fora do GitHub
> O repositório é público. Só `cadastro/exemplo.yaml` (fictício) é versionado; o `.gitignore` ignora o resto de `cadastro/`.

1. Copiar o modelo: `copy cadastro\exemplo.yaml cadastro\<slug>.yaml`
2. Preencher (ver comentários no modelo). O `slug` é fixo: não trocar depois.
3. Testar: `npm run tenant:import -- cadastro/<slug>.yaml --simular`
   - Os erros vêm em lista, com o item e o campo. Corrigir e repetir.
4. Gravar: `npm run tenant:import -- cadastro/<slug>.yaml`
5. Chave admin: `npm run key:create -- admin "Administrador" <slug>` → guardar no gerenciador de senhas.
6. Testar no painel / `GET /api/v1/me` com a chave nova.
7. Depois disso, desativar o tenant de demonstração `esperanca` no [[Supabase - LigaSystem]]
   (`UPDATE tenants SET active = false WHERE slug IN ('esperanca','oncovida')`).

## Regras do importador
- Repetível: localiza por código (especialidade, preparo, procedimento, protocolo, leito) ou nome (profissional, sala, equipamento, convênio, plano, agenda).
- Nunca apaga. Agendas fora do arquivo são **desativadas**.
- Cobertura: regras em ordem; uma posterior substitui a anterior para o mesmo procedimento/plano ("todos" + exceções). Sem regra = não coberto.
- Estoque e itens por procedimento/protocolo ainda não entram pelo arquivo (próxima versão).
