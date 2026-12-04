#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export CAD_ROOT="$ROOT"
cd "$ROOT"

# shellcheck source=lib-detach.sh
source "$ROOT/scripts/lib-detach.sh"

for name in watchdog parser gateway balance-worker gas-worker wallet-worker outcome-worker web; do
  if [[ -f ".logs/${name}.pid" ]]; then
    echo "stopping $name ($(cat ".logs/${name}.pid"))"
  fi
  cad_stop_one "$name"
done

# Sweep leftovers that may have been started outside pidfiles
pkill -f "scripts/dev-watchdog.sh" 2>/dev/null || true
pkill -f "tsx.*(parser-core|gateway|balance-worker|gas-worker|wallet-worker|outcome-worker)" 2>/dev/null || true
pkill -f "astro dev --host 0.0.0.0 --port 4321" 2>/dev/null || true
echo "stopped"
