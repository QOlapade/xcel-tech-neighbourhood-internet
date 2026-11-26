#!/usr/bin/env bash
# Starts the built app on PORT (default 3000), checks HTTP 200 on every route and
# /api/health, runs the P2-DEV-03 portal walkthrough over real HTTP (register -> OTP ->
# device 1 -> device 2 -> device 3 rejected), then stops the server (whole process group)
# so nothing is left running. The server uses a throwaway PGlite directory, the OTP dev stub
# (no SMS) and a random per-run session secret that is never written anywhere.
# Usage: npm run build && bash scripts/smoke.sh
set -euo pipefail
PORT="${PORT:-3000}"
cd "$(dirname "$0")/.."
export NEXT_TELEMETRY_DISABLED=1
LOG="$(mktemp)"
SMOKE_DB="$(mktemp -d)"
export PGLITE_DATA_DIR="$SMOKE_DB/pglite"
export OTP_DEV_STUB_EXPOSE_CODE=1
export PORTAL_INSECURE_COOKIES=1
CUSTOMER_SESSION_SECRET="$(node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))')"
export CUSTOMER_SESSION_SECRET
unset DATABASE_URL

setsid npx next start -p "$PORT" >"$LOG" 2>&1 &
PGID=$!
trap 'kill -- -"$PGID" 2>/dev/null || true; rm -rf "$LOG" "$SMOKE_DB"' EXIT

for _ in $(seq 1 60); do
  curl -fs -o /dev/null "http://localhost:$PORT/api/health" && break
  sleep 0.5
done

status=0
for path in / /portal /dashboard /packages /admin /api/health /api/portal/status /brand/xceltech/logo/lockup-horizontal-full-colour.svg; do
  code="$(curl -s -o /dev/null -w '%{http_code}' "http://localhost:$PORT$path")"
  echo "GET $path -> $code"
  [ "$code" = "200" ] || status=1
done
echo "--- /api/health ---"
curl -s "http://localhost:$PORT/api/health"; echo
echo "--- portal walkthrough over HTTP (next start, throwaway PGlite dir) ---"
node scripts/walkthrough-p2-dev-03.ts --url "http://localhost:$PORT" || status=1
echo "--- server log ---"
cat "$LOG"
exit "$status"
