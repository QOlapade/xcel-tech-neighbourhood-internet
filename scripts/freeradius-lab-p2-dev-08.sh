#!/usr/bin/env bash
# REAL FreeRADIUS loopback proof for P2-DEV-08 (optional; needs `freeradius` + `radclient` on PATH,
# e.g. Debian/Ubuntu packages freeradius freeradius-utils freeradius-rest — no service enabled).
#
#   bash scripts/freeradius-lab-p2-dev-08.sh
#
# 1. Starts scripts/radius-bridge-lab.ts: fresh in-memory DB with fictional lab accounts, the
#    internal /api/internal/radius/* bridge on 127.0.0.1 (ephemeral) and a loopback mock NAS CoA receiver.
# 2. Builds a THROWAWAY raddb in a temp dir from infra/freeradius/ (radiusd.lab.conf, clients.conf.example,
#    mods-available/rest.example, sites-available/xcel-lab) and runs `freeradius -X` UNPRIVILEGED on
#    127.0.0.1:18121 (auth) / 18131 (acct). Nothing in /etc is changed; no system service is started.
# 3. radclient: Access-Request (trial -> Accept, exhausted -> Reject), Accounting Start / Interim / Stop,
#    a data-cap Interim that makes the worker send an RFC 5176 Disconnect-Request, and a radclient
#    Disconnect-Request straight to the mock NAS (interop of the RFC 5176 receiver).
# 4. Stops FreeRADIUS and the bridge, deletes the temp dir, and checks nothing is left running.
# Secrets: random per run, prefixed lab-only-, exported to the child processes only, never written to the repo.
set -euo pipefail
cd "$(dirname "$0")/.."
FREERADIUS="$(command -v freeradius || command -v radiusd || true)"
[ -z "$FREERADIUS" ] && [ -x /usr/sbin/freeradius ] && FREERADIUS=/usr/sbin/freeradius
if [ -z "$FREERADIUS" ] || ! command -v radclient >/dev/null; then
  echo "SKIP: freeradius / radclient not installed on this machine (the UDP lab harness in npm run walkthrough:p2dev08 still runs)."
  exit 0
fi
rand() { node -e 'console.log(require("crypto").randomBytes(18).toString("hex"))'; }
export RADIUS_MODE=lab_udp
export RADIUS_SHARED_SECRET="lab-only-radius-$(rand)"
export RADIUS_COA_SECRET="lab-only-coa-$(rand)"
export RADIUS_BRIDGE_TOKEN="lab-only-bridge-$(rand)"
LABDIR="$(mktemp -d)"
BRIDGE_LOG="$LABDIR/bridge.log"
BRIDGE_PID=""; FR_PID=""
cleanup() {
  [ -n "$FR_PID" ] && kill "$FR_PID" 2>/dev/null || true
  [ -n "$BRIDGE_PID" ] && kill "$BRIDGE_PID" 2>/dev/null || true
  rm -rf "$LABDIR"
}
trap cleanup EXIT

echo "== FreeRADIUS: $("$FREERADIUS" -v | head -1)"
echo "== radclient:  $(command -v radclient)"

node scripts/radius-bridge-lab.ts >"$BRIDGE_LOG" 2>&1 &
BRIDGE_PID=$!
for _ in $(seq 1 100); do grep -q '^READY ' "$BRIDGE_LOG" && break; sleep 0.1; done
READY="$(grep '^READY ' "$BRIDGE_LOG" | sed 's/^READY //' || true)"
[ -z "$READY" ] && { cat "$BRIDGE_LOG"; echo "bridge did not start"; exit 1; }
j() { node -e "console.log(JSON.parse(process.argv[1])[process.argv[2]])" "$READY" "$1"; }
export RADIUS_BRIDGE_URL="$(j bridgeUrl)"
COA_PORT="$(j coaPort)"
omada() { echo "$1" | tr 'a-f:' 'A-F-'; }
TRIAL_MAC="$(omada "$(j trialMac)")"; EXHAUSTED_MAC="$(omada "$(j exhaustedMac)")"; DATACAP_MAC="$(omada "$(j dataCapMac)")"
echo "== bridge $RADIUS_BRIDGE_URL (loopback), mock NAS CoA receiver 127.0.0.1:$COA_PORT"

mkdir -p "$LABDIR/raddb/mods-enabled" "$LABDIR/raddb/sites-enabled" "$LABDIR/log" "$LABDIR/run"
sed "s|@LABDIR@|$LABDIR|g" infra/freeradius/radiusd.lab.conf >"$LABDIR/raddb/radiusd.conf"
cp infra/freeradius/clients.conf.example "$LABDIR/raddb/clients.conf"
cp infra/freeradius/mods-available/rest.example "$LABDIR/raddb/mods-enabled/rest"
cp infra/freeradius/sites-available/xcel-lab "$LABDIR/raddb/sites-enabled/xcel-lab"
: >"$LABDIR/raddb/dictionary"

echo "== config check (freeradius -C)"
"$FREERADIUS" -C -d "$LABDIR/raddb" -l stdout 2>&1 | tail -3
# TZ=UTC: FreeRADIUS renders Event-Timestamp in its local zone for rlm_rest; the bridge trusts only UTC.
TZ=UTC "$FREERADIUS" -X -d "$LABDIR/raddb" -l stdout >"$LABDIR/log/debug.log" 2>&1 &
FR_PID=$!
for _ in $(seq 1 100); do grep -q "Ready to process requests" "$LABDIR/log/debug.log" && break; sleep 0.1; done
grep -q "Ready to process requests" "$LABDIR/log/debug.log" || { cat "$LABDIR/log/debug.log"; echo "freeradius did not start"; exit 1; }
grep -E "^Listening on" "$LABDIR/log/debug.log" | sed 's/^/   /'

rc() { # label, port, type, secret, attrs
  echo; echo "-- radclient $3 127.0.0.1:$2  ($1)"
  printf '%s\n' "$5" | radclient -x -r 1 -t 3 "127.0.0.1:$2" "$3" "$4" 2>&1 | sed 's/^/   /' || true
}
NOW="$(date +%s)"
rc "trial customer: expect Access-Accept, Session-Timeout 3600" 18121 auth "$RADIUS_SHARED_SECRET" \
  "User-Name = \"$TRIAL_MAC\", User-Password = \"$TRIAL_MAC\", Calling-Station-Id = \"$TRIAL_MAC\", NAS-IP-Address = 127.0.0.1, NAS-Identifier = \"lab-nas-1\", Message-Authenticator = 0x00"
rc "trial exhausted: expect Access-Reject + Reply-Message" 18121 auth "$RADIUS_SHARED_SECRET" \
  "User-Name = \"$EXHAUSTED_MAC\", User-Password = \"$EXHAUSTED_MAC\", Calling-Station-Id = \"$EXHAUSTED_MAC\", NAS-IP-Address = 127.0.0.1, Message-Authenticator = 0x00"
ACCT="Calling-Station-Id = \"$TRIAL_MAC\", User-Name = \"$TRIAL_MAC\", NAS-IP-Address = 127.0.0.1, NAS-Identifier = \"lab-nas-1\", Acct-Session-Id = \"FR-LAB-1\""
rc "Accounting Start" 18131 acct "$RADIUS_SHARED_SECRET" "Acct-Status-Type = Start, $ACCT, Event-Timestamp = $NOW"
rc "Accounting Interim-Update +60 s: 1.5 GB in + 5 GB out (705032704 octets + 1 gigaword) = 6,500,000,000 bytes" 18131 acct "$RADIUS_SHARED_SECRET" \
  "Acct-Status-Type = Interim-Update, $ACCT, Event-Timestamp = $((NOW + 60)), Acct-Session-Time = 60, Acct-Input-Octets = 1500000000, Acct-Output-Octets = 705032704, Acct-Output-Gigawords = 1"
rc "Accounting Stop +120 s: +100 MB in" 18131 acct "$RADIUS_SHARED_SECRET" \
  "Acct-Status-Type = Stop, $ACCT, Event-Timestamp = $((NOW + 120)), Acct-Session-Time = 120, Acct-Input-Octets = 1600000000, Acct-Output-Octets = 705032704, Acct-Output-Gigawords = 1, Acct-Terminate-Cause = User-Request"
DACCT="Calling-Station-Id = \"$DATACAP_MAC\", User-Name = \"$DATACAP_MAC\", NAS-IP-Address = 127.0.0.1, Acct-Session-Id = \"FR-LAB-2\""
rc "1 MB fixture data package: expect Access-Accept with ChilliSpot-Max-Total-Octets = 1000000" 18121 auth "$RADIUS_SHARED_SECRET" \
  "User-Name = \"$DATACAP_MAC\", User-Password = \"$DATACAP_MAC\", Calling-Station-Id = \"$DATACAP_MAC\", NAS-IP-Address = 127.0.0.1, Message-Authenticator = 0x00"
rc "data-cap customer Start" 18131 acct "$RADIUS_SHARED_SECRET" "Acct-Status-Type = Start, $DACCT, Event-Timestamp = $NOW"
rc "data-cap Interim 2 MB (> 1 MB cap): worker must send RFC 5176 Disconnect-Request" 18131 acct "$RADIUS_SHARED_SECRET" \
  "Acct-Status-Type = Interim-Update, $DACCT, Event-Timestamp = $((NOW + 30)), Acct-Session-Time = 30, Acct-Input-Octets = 2000000, Acct-Output-Octets = 0"
rc "data-cap customer: NAS Stop after the Disconnect (Admin-Reset)" 18131 acct "$RADIUS_SHARED_SECRET" \
  "Acct-Status-Type = Stop, $DACCT, Event-Timestamp = $((NOW + 31)), Acct-Session-Time = 31, Acct-Input-Octets = 2000000, Acct-Output-Octets = 0, Acct-Terminate-Cause = Admin-Reset"
rc "paid package used up -> spec: next 60-min trial becomes available -> expect Access-Accept, Session-Timeout 3600, no octet cap" 18121 auth "$RADIUS_SHARED_SECRET" \
  "User-Name = \"$DATACAP_MAC\", User-Password = \"$DATACAP_MAC\", Calling-Station-Id = \"$DATACAP_MAC\", NAS-IP-Address = 127.0.0.1, Message-Authenticator = 0x00"
rc "radclient RFC 5176 Disconnect-Request -> loopback mock NAS: expect Disconnect-ACK" "$COA_PORT" disconnect "$RADIUS_COA_SECRET" \
  "Acct-Session-Id = \"FR-LAB-1\", User-Name = \"$TRIAL_MAC\", Calling-Station-Id = \"$TRIAL_MAC\""
rc "radclient RFC 5176 CoA-Request -> loopback mock NAS: expect CoA-ACK" "$COA_PORT" coa "$RADIUS_COA_SECRET" \
  "Acct-Session-Id = \"FR-LAB-1\", Session-Timeout = 1800"

echo; echo "== FreeRADIUS debug excerpt (rest module + replies)"
grep -E "rest: (Sending|Processing|Status|Adding)|Sent Access-|Sent Accounting-Response|REST-HTTP-Status-Code|Login (OK|incorrect)" "$LABDIR/log/debug.log" \
  | sed "s/$RADIUS_BRIDGE_TOKEN/<lab-token>/g; s/^/   /" | head -60 || true
echo; echo "== bridge requests (session worker)"
grep '^{"bridge"' "$BRIDGE_LOG" | sed 's/^/   /'
grep -E '"radius.clock_skew_alert"' "$BRIDGE_LOG" | sed 's/^/   /' || true

kill "$FR_PID"; wait "$FR_PID" 2>/dev/null || true; FR_PID=""
kill "$BRIDGE_PID"; wait "$BRIDGE_PID" 2>/dev/null || true; BRIDGE_PID=""
echo; echo "== recorded state (from the bridge's DB at shutdown)"
sed -n '/^SUMMARY /,$p' "$BRIDGE_LOG" | sed 's/^SUMMARY //; s/^/   /'
if grep -rqs "$RADIUS_SHARED_SECRET" infra src scripts docs 2>/dev/null; then echo "LAB SECRET FOUND IN REPO FILES"; exit 1; fi
rm -rf "$LABDIR"
if pgrep -f "$LABDIR/raddb" >/dev/null || pgrep -f radius-bridge-lab.ts >/dev/null; then echo "LEFTOVER PROCESS"; exit 1; fi
echo; echo "== FreeRADIUS lab stopped, bridge stopped, temp raddb removed; no lab process left running"
