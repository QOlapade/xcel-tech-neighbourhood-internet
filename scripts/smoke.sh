#!/usr/bin/env bash
# Starts the built app on PORT (default 3000), checks HTTP 200 on every placeholder
# route and /api/health, then stops the server (whole process group) so nothing is left running.
# Usage: npm run build && bash scripts/smoke.sh
set -euo pipefail
PORT="${PORT:-3000}"
cd "$(dirname "$0")/.."
export NEXT_TELEMETRY_DISABLED=1
LOG="$(mktemp)"

setsid npx next start -p "$PORT" >"$LOG" 2>&1 &
PGID=$!
trap 'kill -- -"$PGID" 2>/dev/null || true; rm -f "$LOG"' EXIT

for _ in $(seq 1 60); do
  curl -fs -o /dev/null "http://localhost:$PORT/api/health" && break
  sleep 0.5
done

status=0
for path in / /portal /dashboard /packages /admin /api/health; do
  code="$(curl -s -o /dev/null -w '%{http_code}' "http://localhost:$PORT$path")"
  echo "GET $path -> $code"
  [ "$code" = "200" ] || status=1
done
echo "--- /api/health ---"
curl -s "http://localhost:$PORT/api/health"; echo
echo "--- server log ---"
cat "$LOG"
exit "$status"
