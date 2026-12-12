#!/usr/bin/env bash
# Verificação completa com saída curta (economiza tokens em sessões do Claude Code e no terminal):
# typecheck, sintaxe do app.js, e2e (já recria o banco) e, se LIGAZAP_CONECTOR apontar para o conector.js do LigaZap,
# o contrato (num banco recriado). Mostra só os totais e as verificações que falharam. Log completo: $CHECK_LOG.
set -uo pipefail
cd "$(dirname "$0")/.."
LOG="${CHECK_LOG:-${TMPDIR:-/tmp}/ligasystem-check.log}"
ok=1
npm run -s typecheck > "$LOG.tsc" 2>&1 && echo "typecheck: ok" || { echo "typecheck: FALHOU"; head -20 "$LOG.tsc"; ok=0; }
node --check public/app.js 2>&1 | head -5 && echo "app.js: ok"
timeout "${E2E_TIMEOUT:-900}" npm run -s e2e > "$LOG" 2>&1
echo "e2e: $(tail -1 "$LOG")"
if grep -q "✘" "$LOG"; then ok=0; grep -n "✘" -A6 "$LOG" | head -60; fi
grep -q "verificações OK" "$LOG" || { ok=0; echo "e2e não terminou; fim do log:"; tail -15 "$LOG"; }
if [ -n "${LIGAZAP_CONECTOR:-}" ]; then
  npm run -s db:reset > /dev/null 2>&1
  echo "contrato LigaZap: $(npm run -s ligazap:contract -- "$LIGAZAP_CONECTOR" 2>&1 | tail -1)"
fi
[ "$ok" = 1 ] && echo "RESULTADO: ok" || { echo "RESULTADO: falhou (log: $LOG)"; exit 1; }
