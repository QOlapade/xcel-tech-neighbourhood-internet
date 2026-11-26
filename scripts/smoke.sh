#!/usr/bin/env bash
# Starts the built app on PORT (default 3000), checks HTTP 200 on every route and
# /api/health, checks that the rendered /dashboard and /packages HTML visibly label
# illustrative tariffs and closed payments, runs the P2-DEV-03 portal walkthrough and the
# P2-DEV-04 dashboard / catalogue walkthrough over real HTTP, then stops the server (whole
# process group) so nothing is left running. The server uses a throwaway PGlite directory,
# the OTP dev stub (no SMS), the local fixture viewer (DEV_FIXTURE_VIEWER=1) and a random
# per-run session secret that is never written anywhere.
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
export DEV_FIXTURE_VIEWER=1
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
for path in / /portal /dashboard "/dashboard?fixture=trial-exhausted" "/dashboard?fixture=paid-active" /packages /admin \
  /api/health /api/portal/status /api/dashboard "/api/dashboard?fixture=trial-exhausted" "/api/dashboard?fixture=paid-active" \
  /api/packages /brand/xceltech/logo/lockup-horizontal-full-colour.svg; do
  code="$(curl -s -o /dev/null -w '%{http_code}' "http://localhost:$PORT$path")"
  echo "GET $path -> $code"
  [ "$code" = "200" ] || status=1
done
echo "--- /api/health ---"
curl -s "http://localhost:$PORT/api/health"; echo

# Rendered HTML must visibly label illustrative tariffs, fixture data and closed payments.
expect_html() { # path, fixed string, minimum count
  local n
  n="$(curl -s "http://localhost:$PORT$1" | grep -oF -- "$2" | wc -l)"
  if [ "$n" -ge "$3" ]; then echo "HTML $1 has '$2' x$n"; else echo "HTML $1 MISSING '$2' (x$n, want >= $3)"; status=1; fi
}
echo "--- rendered HTML labels ---"
expect_html /packages "ILLUSTRATIVE FIXTURE — NOT LIVE" 12
expect_html /packages "ILLUSTRATIVE FIXTURES · NOT LIVE · NOT FOR SALE" 1
expect_html /packages "Checkout closed (development build)" 6
expect_html /packages "Live payments are closed" 1
expect_html "/dashboard?fixture=trial-exhausted" "ILLUSTRATIVE FIXTURE DATA" 1
expect_html "/dashboard?fixture=trial-exhausted" "Trial exhausted" 1
expect_html "/dashboard?fixture=trial-exhausted" "DRAFT PLACEHOLDER COPY" 3
expect_html "/dashboard?fixture=trial-exhausted" "LOCAL DEVELOPMENT FIXTURE VIEWER" 1
expect_html "/dashboard?fixture=paid-active" "Active fixture package" 1
expect_html "/dashboard?fixture=paid-active" "ILLUSTRATIVE FIXTURE — NOT LIVE" 1
if curl -s "http://localhost:$PORT/packages" | grep -qF "₦"; then echo "HTML /packages shows a naira price"; status=1; fi
code="$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://localhost:$PORT/api/packages/checkout")"
echo "POST /api/packages/checkout -> $code (expect 403 live_payments_closed)"
[ "$code" = "403" ] || status=1
echo "--- portal walkthrough over HTTP (next start, throwaway PGlite dir) ---"
node scripts/walkthrough-p2-dev-03.ts --url "http://localhost:$PORT" || status=1
echo "--- dashboard + package catalogue walkthrough over HTTP ---"
node scripts/walkthrough-p2-dev-04.ts --url "http://localhost:$PORT" || status=1
echo "--- server log ---"
cat "$LOG"
exit "$status"
