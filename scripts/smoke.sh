#!/usr/bin/env bash
# Smoke test curto de um ambiente publicado: status HTTP de cada caminho e, opcionalmente, se o app.js e o index
# contêm um trecho. Uso: scripts/smoke.sh [URL] /health /api/v1/rota ... [-- trecho-no-app.js trecho-no-index]
set -uo pipefail
B="${1:-https://ligasystem-api.onrender.com}"; shift || true
while [ $# -gt 0 ] && [ "$1" != "--" ]; do echo "$1 $(curl -s -o /dev/null -w '%{http_code}' "$B$1")"; shift; done
if [ "${1:-}" = "--" ]; then
  shift
  [ -n "${1:-}" ] && echo "app.js contém '$1': $(curl -s "$B/app.js" | grep -c -- "$1")"
  [ -n "${2:-}" ] && echo "index contém '$2': $(curl -s "$B/" | grep -c -- "$2")"
fi
