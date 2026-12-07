#!/usr/bin/env bash
# Confere se git e Supabase apontam para os alvos registrados no second brain (Obsidian).
# Fonte da verdade: second-brain/Projetos/OncoAgenda.md (frontmatter)
set -euo pipefail
cd "$(dirname "$0")/.."
NOTE="second-brain/Projetos/OncoAgenda.md"
prop() { sed -n '/^---$/,/^---$/p' "$NOTE" | grep -E "^$1:" | head -1 | sed -E "s/^$1:[[:space:]]*//; s/[\"']//g"; }
GH=$(prop github_repo); REF=$(prop supabase_project_ref); NAME=$(prop supabase_project_name)
fail=0
ok()  { echo "  ✔ $*"; }
bad() { echo "  ✘ $*"; fail=1; }

echo "Registro do projeto ($NOTE): GitHub=$GH · Supabase=$NAME ($REF)"

origin=$(git remote get-url origin 2>/dev/null || true)
if [[ -z "$origin" ]]; then bad "git sem remoto 'origin'"
elif [[ "$origin" =~ [/:]${GH}(\.git)?$ ]]; then ok "git origin → $GH"
else bad "git origin aponta para '$origin', esperado '$GH'"; fi

[[ -f .env ]] && set -a && source .env && set +a
if [[ -z "${SUPABASE_PROJECT_REF:-}" ]]; then echo "  • SUPABASE_PROJECT_REF não definido no .env (ok para dev local)"
elif [[ "$SUPABASE_PROJECT_REF" == "$REF" ]]; then ok "SUPABASE_PROJECT_REF → $REF"
else bad "SUPABASE_PROJECT_REF=$SUPABASE_PROJECT_REF, esperado $REF"; fi

for var in DATABASE_URL WORKER_DATABASE_URL; do
  url="${!var:-}"
  if [[ "$url" == *supabase.co* || "$url" == *pooler.supabase.com* ]]; then
    if [[ "$url" == *"$REF"* ]]; then ok "$var aponta para o ref $REF"
    else bad "$var aponta para OUTRO projeto Supabase"; fi
  fi
done

[[ $fail -eq 0 ]] && echo "✅ alvos conferem" || { echo "❌ alvos divergentes: confira o second brain antes de publicar"; exit 1; }
