#!/usr/bin/env bash
# Starts the built app on PORT (default 3000), checks HTTP 200 on every route and
# /api/health, checks that the rendered /dashboard and /packages HTML visibly label
# illustrative tariffs and closed payments, checks the P2-DEV-06 payment routes refuse
# unauthenticated / unsigned requests and that .next/static holds no secret key strings,
# checks the P2-DEV-07 private admin gate (/admin renders the sign-in gate, every /api/admin/*
# route refuses unauthenticated and customer-session requests, no data is rendered signed out),
# checks the P2-DEV-08 internal RADIUS bridge answers 503 while RADIUS_MODE is unset and that no
# RADIUS secret name reaches .next/static, runs the P2-DEV-03 portal walkthrough and the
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
# The legacy phone + OTP walkthroughs below need the old routes switched on for the smoke run.
export PHONE_OTP_ENABLED=1
export BANK_TRANSFER_BANK_NAME="Smoke Test Bank" BANK_TRANSFER_ACCOUNT_NUMBER="0000000000" BANK_TRANSFER_ACCOUNT_NAME="Smoke Test"
CUSTOMER_SESSION_SECRET="$(node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))')"
export CUSTOMER_SESSION_SECRET
unset DATABASE_URL
unset RADIUS_MODE RADIUS_SHARED_SECRET RADIUS_COA_SECRET RADIUS_BRIDGE_TOKEN
ADMIN_SESSION_SECRET="$(node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))')"
export ADMIN_SESSION_SECRET
# No admin account exists on the smoke server: nothing can sign in, so only the gate is checked.
unset ADMIN_BOOTSTRAP_EMAIL ADMIN_BOOTSTRAP_PASSWORD ADMIN_LOCAL_DEV_SEED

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
echo "--- P2-DEV-06 payment routes (local test double, no keys, zero network) ---"
expect_code() { # label, expected code, curl args...
  local label="$1" want="$2"; shift 2
  local got
  got="$(curl -s -o /dev/null -w '%{http_code}' "$@")"
  if [ "$got" = "$want" ]; then echo "$label -> $got"; else echo "$label -> $got (want $want)"; status=1; fi
}
expect_code "POST /api/payments/initialize (signed out)" 401 -X POST -H 'content-type: application/json' \
  -d '{"packageId":"00000000-0000-0000-0000-000000000000"}' "http://localhost:$PORT/api/payments/initialize"
expect_code "POST /api/payments/webhook (bad signature)" 401 -X POST -H 'content-type: application/json' \
  -H "x-paystack-signature: $(printf 'ab%.0s' $(seq 1 64))" -d '{"event":"charge.success","data":{"reference":"XCEL-TEST-SMOKE"}}' \
  "http://localhost:$PORT/api/payments/webhook"
expect_code "POST /api/payments/webhook (no signature)" 401 -X POST -d '{}' "http://localhost:$PORT/api/payments/webhook"
expect_code "GET /api/payments/callback (unknown reference, read-only)" 404 "http://localhost:$PORT/api/payments/callback?reference=XCEL-TEST-SMOKE"
expect_code "GET /api/payments/XCEL-TEST-SMOKE (signed out)" 401 "http://localhost:$PORT/api/payments/XCEL-TEST-SMOKE"
if grep -rEl 'sk_(test|live)_[A-Za-z0-9]{6,}|PAYSTACK_SECRET_KEY|PAYSTACK_WEBHOOK_SECRET|local_test_double_whsec_' .next/static >/dev/null 2>&1; then
  echo "SECRET-LIKE STRING FOUND in .next/static"; status=1
else
  echo ".next/static: no secret key strings ($(find .next/static -type f | wc -l) files scanned)"
fi
echo "--- P2-DEV-07 private admin console (gate only; no admin account on the smoke server) ---"
expect_html /admin "PRIVATE ADMIN CONSOLE" 1
expect_html /admin "NEVER EXPOSE ON GUEST NETWORK" 1
expect_html /admin "Admin sign-in" 1
expect_html /admin "MFA not yet enabled" 1
if curl -s "http://localhost:$PORT/admin" | grep -qE 'data-testid="(overview-metrics|customers-table|audit-table)"'; then
  echo "HTML /admin renders console data while signed out"; status=1
else
  echo "HTML /admin (signed out): sign-in gate only, no console data"
fi
for path in /api/admin/session /api/admin/overview /api/admin/customers /api/admin/packages /api/admin/payments \
  /api/admin/settings/bandwidth /api/admin/reports/usage /api/admin/audit-logs; do
  expect_code "GET $path (unauthenticated)" 401 "http://localhost:$PORT$path"
done
expect_code "POST /api/admin/packages (unauthenticated)" 401 -X POST -H 'content-type: application/json' -d '{"code":"SMOKE"}' "http://localhost:$PORT/api/admin/packages"
expect_code "PUT /api/admin/settings/bandwidth (unauthenticated)" 401 -X PUT -H 'content-type: application/json' -d '{}' "http://localhost:$PORT/api/admin/settings/bandwidth"
expect_code "POST /api/admin/customers/:id/disconnect (unauthenticated)" 401 -X POST -H 'content-type: application/json' -d '{"reason":"x"}' \
  "http://localhost:$PORT/api/admin/customers/00000000-0000-4000-8000-000000000000/disconnect"
expect_code "GET /api/admin/overview (customer portal cookie only)" 403 -H "cookie: xt_portal_session=not-an-admin-session" "http://localhost:$PORT/api/admin/overview"
expect_code "POST /api/admin/login (no such admin)" 401 -X POST -H 'content-type: application/json' \
  -d '{"email":"nobody@xceltech.local","password":"not-a-real-password"}' "http://localhost:$PORT/api/admin/login"
if grep -rEl 'ADMIN_SESSION_SECRET|ADMIN_BOOTSTRAP_PASSWORD|scrypt\$N=' .next/static >/dev/null 2>&1; then
  echo "ADMIN SECRET-LIKE STRING FOUND in .next/static"; status=1
else
  echo ".next/static: no admin secret / hash strings"
fi
echo "--- P2-DEV-08 internal RADIUS bridge refuses when RADIUS is not configured (default) ---"
# The smoke server runs with RADIUS_MODE unset: the bridge is never usable, with or without a token.
expect_code "POST /api/internal/radius/authorize (no token)" 503 -X POST -H 'content-type: application/json' -d '{}' "http://localhost:$PORT/api/internal/radius/authorize"
expect_code "POST /api/internal/radius/accounting (no token)" 503 -X POST -H 'content-type: application/json' -d '{}' "http://localhost:$PORT/api/internal/radius/accounting"
expect_code "POST /api/internal/radius/authorize (guessed token)" 503 -X POST -H 'content-type: application/json' \
  -H 'x-radius-bridge-token: guessed' -d '{}' "http://localhost:$PORT/api/internal/radius/authorize"
if grep -rEl 'RADIUS_SHARED_SECRET|RADIUS_COA_SECRET|RADIUS_BRIDGE_TOKEN' .next/static >/dev/null 2>&1; then
  echo "RADIUS SECRET NAME FOUND in .next/static"; status=1
else
  echo ".next/static: no RADIUS secret names"
fi
echo "--- e-mail + password sign-up / sign-in over HTTP ---"
JAR="$SMOKE_DB/cookies"
SMOKE_EMAIL="smoke-$RANDOM@example.com"
expect_code "POST /api/portal/signup" 201 -c "$JAR" -X POST -H 'content-type: application/json' \
  -d "{\"email\":\"$SMOKE_EMAIL\",\"password\":\"smoke-pass-123\",\"displayName\":\"Smoke\"}" "http://localhost:$PORT/api/portal/signup"
expect_code "POST /api/portal/login (wrong password)" 401 -X POST -H 'content-type: application/json' \
  -d "{\"email\":\"$SMOKE_EMAIL\",\"password\":\"wrong-pass\"}" "http://localhost:$PORT/api/portal/login"
expect_code "POST /api/portal/login" 200 -c "$JAR" -X POST -H 'content-type: application/json' \
  -d "{\"email\":\"$SMOKE_EMAIL\",\"password\":\"smoke-pass-123\"}" "http://localhost:$PORT/api/portal/login"
expect_code "GET /api/payments/bank-transfer (signed in)" 200 -b "$JAR" "http://localhost:$PORT/api/payments/bank-transfer"
expect_code "GET /api/payments/bank-transfer (signed out)" 401 "http://localhost:$PORT/api/payments/bank-transfer"
expect_code "POST /api/admin/payments/:id/confirm-transfer (no admin)" 401 -X POST -H 'content-type: application/json' \
  -H "origin: http://localhost:$PORT" -d '{}' "http://localhost:$PORT/api/admin/payments/00000000-0000-4000-8000-000000000000/confirm-transfer"
echo "--- portal walkthrough over HTTP (next start, throwaway PGlite dir) ---"
node scripts/walkthrough-p2-dev-03.ts --url "http://localhost:$PORT" || status=1
echo "--- dashboard + package catalogue walkthrough over HTTP ---"
node scripts/walkthrough-p2-dev-04.ts --url "http://localhost:$PORT" || status=1
echo "--- server log ---"
cat "$LOG"
exit "$status"
