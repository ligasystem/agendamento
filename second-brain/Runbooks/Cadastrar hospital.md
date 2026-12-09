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
- Repetível: localiza por código (especialidade, preparo, procedimento, protocolo, leito, item de estoque), CNPJ (fornecedor) ou nome (profissional, sala, equipamento, convênio, plano, agenda, fornecedor sem CNPJ).
- Nunca apaga. Agendas fora do arquivo são **desativadas**.
- Cobertura: regras em ordem; uma posterior substitui a anterior para o mesmo procedimento/plano ("todos" + exceções). Sem regra = não coberto.
- **Fornecedores**: com CNPJ, localizados pelo CNPJ; um fornecedor de mesmo nome cadastrado antes sem CNPJ recebe o CNPJ do arquivo.
- **Estoque**: o arquivo atualiza nome, categoria, unidade, estoque mínimo e ativo.
  - O `saldo_inicial` (contagem física da implantação, com lote e validade) entra **uma vez**, como entrada "Saldo inicial (cadastro)".
  - Rodar de novo com o mesmo valor não muda nada.
  - Valor diferente, ou item que já teve compra, reserva ou baixa: o saldo do arquivo é **ignorado** e listado, porque o saldo passa a ser do sistema. Acertos depois disso são feitos no painel.
- **Consumo** (`itens` em procedimentos e protocolos): o que o agendamento reserva do estoque.
  - O arquivo acrescenta itens ou atualiza quantidade e criticidade.
  - O item pode estar em `estoque` ou já cadastrado no hospital (painel, compras).
  - Itens que saíram do arquivo **não são removidos**: o importador os lista no fim.
  - Consulta não consome itens.

## Ordem sugerida na implantação
1. Cadastro clínico (especialidades, profissionais, salas, procedimentos, agendas): `--simular` até não haver erros.
2. Estoque e fornecedores, com o `saldo_inicial` da contagem física **no dia** da virada.
3. `itens` dos procedimentos e protocolos, conferidos com a farmácia.
4. Gravar e conferir a aba Estoque (saldos, mínimos e alertas).
