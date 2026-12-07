#!/usr/bin/env bash
# Recria o banco, aplica migrations e seed de demonstração.
# Requer: papéis criados por db/roles.sql (executar uma vez como superusuário).
set -euo pipefail
cd "$(dirname "$0")/.."
: "${PGHOST:=localhost}" "${PGPORT:=5432}" "${DB_NAME:=ligasystem}"
export PGHOST PGPORT PGUSER=ligasystem_owner PGPASSWORD="${OWNER_PASSWORD:-ligasystem}"
psql -q -v ON_ERROR_STOP=1 -d postgres -c "DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)" -c "CREATE DATABASE ${DB_NAME}"
for f in db/migrations/*.sql; do echo "→ $f"; psql -q -v ON_ERROR_STOP=1 -d "$DB_NAME" -f "$f"; done
if [[ "${1:-}" != "--no-seed" ]]; then
  for f in db/seeds/*.sql; do echo "→ $f"; psql -q -v ON_ERROR_STOP=1 -d "$DB_NAME" -f "$f"; done
fi
echo "✔ banco ${DB_NAME} pronto"
