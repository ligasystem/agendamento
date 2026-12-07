---
tipo: infra
plataforma: github
projeto: "[[OncoAgenda]]"
github_repo: ligasystem/agendamento
url: https://github.com/ligasystem/agendamento
branch_padrao: main
visibilidade: public
tags: [infra, github]
---
# GitHub — ligasystem/agendamento

Repositório do código do [[OncoAgenda]]. O banco correspondente é [[Supabase - Agendamento]].

- Clonar: `git clone https://github.com/ligasystem/agendamento`
- O vault `second-brain/` vive dentro deste repositório.
- Segredos **nunca** são commitados (`.env` está no `.gitignore`). As chaves `onco_*_demo*` do seed são públicas e servem só para desenvolvimento local.
