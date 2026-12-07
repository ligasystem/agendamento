---
tipo: runbook
projeto: "[[LigaSystem]]"
tags: [runbook, deploy]
---
# Publicação e mapeamento de ambientes

## Checklist antes de publicar
1. Abra a nota do projeto ([[LigaSystem]]) e confira `github_repo` e `supabase_project_ref`.
2. Rode `npm run verify:targets`. O script compara:
   - o remoto `origin` do git com `github_repo`;
   - `SUPABASE_PROJECT_REF` do `.env` com `supabase_project_ref`;
   - o host do `DATABASE_URL`, se apontar para o Supabase, com o mesmo ref.
3. Só então rode `git push` ou aplique migrations.

## Aplicar uma nova migration no Supabase
- Crie `db/migrations/00N_nome.sql` e teste localmente: `npm run db:reset && npm run e2e`.
- Aplique **no ref `kurxfcibitxlwierplta`** (SQL Editor, Supabase CLI `supabase db push --project-ref kurxfcibitxlwierplta` ou MCP).
- Registre no [[Supabase - LigaSystem]] e no diário do dia.

## Novo projeto?
Copie [[Template - Projeto]], preencha **todos** os campos de alvo e confira que ele aparece em ![[Projetos.base]].
