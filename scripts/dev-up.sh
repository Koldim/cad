#!/usr/bin/env bash
# Start local CAD stack (parser, gateway, workers, web) fully detached.
# Survives agent/shell exit (setsid + double-fork via lib-detach.sh).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export PATH="$ROOT/.tools/bin:$PATH"
export CAD_ROOT="$ROOT"
cd "$ROOT"

# shellcheck source=lib-detach.sh
source "$ROOT/scripts/lib-detach.sh"

if [[ -f .env ]]; then
  set -a
  # shellcheck disable=SC1091
  . ./.env
  set +a
fi

mkdir -p .logs

# Avoid leftover listeners from a previous half-dead run
pkill -f "tsx.*(parser-core|gateway|balance-worker|gas-worker|wallet-worker|outcome-worker)" 2>/dev/null || true
pkill -f "astro dev --host 0.0.0.0 --port 4321" 2>/dev/null || true
sleep 1

cad_start_detached parser "pnpm dev:parser"
cad_start_detached gateway "pnpm dev:gateway"
cad_start_detached balance-worker "pnpm dev:balance-worker"
cad_start_detached gas-worker "pnpm dev:gas-worker"
cad_start_detached wallet-worker "pnpm dev:wallet-worker"
cad_start_detached outcome-worker "pnpm dev:outcome-worker"
cad_start_detached web "pnpm dev:web"

ok=0
for i in $(seq 1 40); do
  sleep 1
  p=$(curl -s -o /dev/null -w "%{http_code}" --max-time 1 http://127.0.0.1:3010/healthz 2>/dev/null || echo 0)
  g=$(curl -s -o /dev/null -w "%{http_code}" --max-time 1 http://127.0.0.1:3001/healthz 2>/dev/null || echo 0)
  w=$(curl -s -o /dev/null -w "%{http_code}" --max-time 1 http://127.0.0.1:4321/ 2>/dev/null || echo 0)
  echo "health try $i: parser=$p gateway=$g web=$w"
  if [[ "$p$g$w" == "200200200" ]]; then
    ok=1
    break
  fi
done

if [[ "$ok" -ne 1 ]]; then
  echo "FAILED to become healthy — see .logs/*.log" >&2
  exit 1
fi

# Multi-day uptime for analytics — also detached
cad_stop_one watchdog
: > ".logs/watchdog.log"
cad_start_detached watchdog "bash \"$ROOT/scripts/dev-watchdog.sh\""

echo
echo "OK  UI  http://127.0.0.1:4321/"
echo "    gateway http://127.0.0.1:3001/healthz"
echo "    parser  http://127.0.0.1:3010/healthz"
echo "    wallet  http://127.0.0.1:3013/healthz"
echo "    (processes detached from this shell)"
echo "Stop later:  bash scripts/dev-down.sh"
