#!/usr/bin/env bash
# Keep local CAD services alive for multi-day analytics collection.
# Restarts a service after 3 consecutive failed health checks.
# Services are started detached (survive agent/shell exit).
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

INTERVAL="${WATCHDOG_INTERVAL_SEC:-15}"
GRACE="${WATCHDOG_GRACE_SEC:-45}"
LOG=".logs/watchdog.log"
mkdir -p .logs
echo "[watchdog] start interval=${INTERVAL}s grace=${GRACE}s" | tee -a "$LOG"

restart_one() {
  local name="$1"
  local cmd="$2"
  echo "[watchdog] restart $name $(date -Iseconds)" | tee -a "$LOG"
  cad_start_detached "$name" "$cmd" || true
}

check_http() {
  local url="$1"
  curl -s -o /dev/null -w "%{http_code}" --max-time 2 "$url" 2>/dev/null || echo 000
}

alive_pid() {
  local name="$1"
  local pidfile=".logs/${name}.pid"
  [[ -f "$pidfile" ]] || return 1
  local pid
  pid="$(tr -d ' \n' < "$pidfile" || true)"
  [[ -n "${pid:-}" ]] && kill -0 "$pid" 2>/dev/null
}

fail_file() {
  echo ".logs/watchdog-fail-$1"
}

fail_bump() {
  local name="$1"
  local f
  f="$(fail_file "$name")"
  local n=0
  if [[ -f "$f" ]]; then
    n="$(cat "$f" 2>/dev/null || echo 0)"
  fi
  n=$((n + 1))
  echo "$n" > "$f"
  echo "$n"
}

fail_reset() {
  rm -f "$(fail_file "$1")"
}

maybe_restart() {
  local name="$1"
  local url="$2"
  local cmd="$3"
  if alive_pid "$name" && [[ "$(check_http "$url")" == "200" ]]; then
    fail_reset "$name"
    return
  fi
  # Also treat "port healthy but pidfile stale" as ok — reattach pid if possible
  if [[ "$(check_http "$url")" == "200" ]]; then
    fail_reset "$name"
    return
  fi
  local n
  n="$(fail_bump "$name")"
  if [[ "$n" -ge 3 ]]; then
    restart_one "$name" "$cmd"
    fail_reset "$name"
    sleep 8
  fi
}

sleep "$GRACE"

while true; do
  maybe_restart parser "http://127.0.0.1:3010/healthz" "pnpm dev:parser"
  maybe_restart gateway "http://127.0.0.1:3001/healthz" "pnpm dev:gateway"
  maybe_restart balance-worker "http://127.0.0.1:3011/healthz" "pnpm dev:balance-worker"
  maybe_restart gas-worker "http://127.0.0.1:3012/healthz" "pnpm dev:gas-worker"
  maybe_restart wallet-worker "http://127.0.0.1:3013/healthz" "pnpm dev:wallet-worker"
  maybe_restart outcome-worker "http://127.0.0.1:3014/healthz" "pnpm dev:outcome-worker"
  maybe_restart web "http://127.0.0.1:4321/" "pnpm dev:web"

  g="$(check_http http://127.0.0.1:3001/healthz)"
  w="$(check_http http://127.0.0.1:3013/healthz)"
  echo "[watchdog] ok gateway=$g wallet=$w $(date -Iseconds)" >> "$LOG"
  sleep "$INTERVAL"
done
