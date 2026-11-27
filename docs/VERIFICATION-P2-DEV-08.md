# P2-DEV-08 — FreeRADIUS service and session worker (lab) — reference + verification

> **Loopback lab only.** Every socket in this job binds or sends to `127.0.0.1`. No Omada Controller,
> EAP, Dell host, home network, Windows PC or guest SSID was touched. Zero live payments, zero spend,
> zero deploy. Migrations `0001`–`0010` are unchanged (20/20 Version 1.1 tables). Omada integration plan
> and the firmware limitations still to prove: [`OMADA-RADIUS-INTEGRATION.md`](OMADA-RADIUS-INTEGRATION.md).

## 1. What was built

| Area | Files |
|---|---|
| Packet codec (RFC 2865 / 2866 / 5176 / 3579, ChilliSpot 14559 + WISPr 14122 VSAs) | `src/radius/packet.ts` |
| Config + loopback guard | `src/radius/config.ts` |
| Authorizer (Access-Accept / Reject from DB entitlements) | `src/radius/authorizer.ts`, `src/radius/limits.ts`, `src/radius/request-view.ts` |
| Session worker (Start / Interim / Stop / On / Off → P2-DEV-05 engine, Disconnect on exhaustion, clock-skew alerts, expiry sweep) | `src/radius/accounting.ts` |
| RFC 5176 client + loopback mock NAS, recorded trail | `src/radius/coa.ts`, `src/radius/dynauth.ts` |
| Lab hooks replacing the P2-DEV-06 `authoriseAccess` / P2-DEV-07 `disconnectCustomer` stubs when `RADIUS_MODE=lab_udp` | `src/radius/hooks.ts`, wired in `src/payments/context.ts`, `src/admin/context.ts` |
| In-process UDP lab server + NAS client + harness | `src/radius/lab-server.ts`, `nas-client.ts`, `lab-harness.ts` |
| FreeRADIUS `rlm_rest` bridge (`X-Radius-Bridge-Token`, 503 / 401) | `src/radius/bridge.ts`, `src/app/api/internal/radius/{authorize,accounting}/route.ts` |
| FreeRADIUS 3.2 lab config | `infra/freeradius/` (see its README) |
| Real-daemon proof | `scripts/freeradius-lab-p2-dev-08.sh` + `scripts/radius-bridge-lab.ts` (`npm run lab:freeradius:p2dev08`) |
| Walkthrough | `scripts/walkthrough-p2-dev-08.ts` (`npm run walkthrough:p2dev08`) |
| Tests | `tests/radius-lab-p2-dev-08.test.ts` (R01–R27) |

Small change to existing code: `DisconnectHook.requestDisconnect(req, ctx)` now receives
`{ tx }` so a hook called inside the admin transaction writes through that transaction (PGlite has one
connection; a second connection would deadlock). The P2-DEV-07 stub ignores it.

## 2. Modes and env vars (all blank in `.env.example`)

| Variable | Meaning |
|---|---|
| `RADIUS_MODE` | blank / `disabled_stub` (default): no RADIUS I/O, stub hooks, bridge 503. `lab_udp`: loopback lab. Anything else → `radius_mode_not_supported`, falls back to stubs |
| `RADIUS_SHARED_SECRET`, `RADIUS_COA_SECRET` | ≥16 chars in `lab_udp`; CoA secret defaults to the shared secret |
| `RADIUS_COA_HOST`, `RADIUS_COA_PORT` (alias `RADIUS_DYNAUTH_PORT`) | Dyn-auth target; loopback only (default `127.0.0.1:3799`) |
| `RADIUS_ACCT_INTERIM_INTERVAL_SECONDS` | Acct-Interim-Interval, 30..3600, default 60 |
| `RADIUS_BRIDGE_TOKEN` | Required for `/api/internal/radius/*`; blank → 503 |
| `RADIUS_BIND_HOST`, `RADIUS_AUTH_PORT`, `RADIUS_ACCT_PORT` | Lab UDP server (default `127.0.0.1`, 18120, 18130); loopback only |
| `RADIUS_BRIDGE_URL` | Used by `rest.example` only |

## 3. Rules implemented

- **Accept only from recorded entitlements.** Session-Timeout = Σ min(remaining time, seconds to
  `valid_until`) over usable grants (upper bound; the worker's Disconnect is authoritative because two
  devices share one time pool). Octet cap only if every usable grant has a data limit; decimal D8 bytes;
  octets + 2^32 × gigawords; gigawords omitted when 0. Bandwidth from `package_rules`, else P2-DEV-07
  trial / service defaults.
- **Reject reasons:** `missing_calling_station_id`, `unknown_device`, `device_removed`,
  `username_mismatch`, `account_suspended`, `account_closed`, `trial_exhausted`, `payment_required`,
  `no_allowance_remaining` — each with **[DRAFT copy]** Reply-Message and an `audit_logs` row.
- **Fail closed:** unknown device / session in accounting, refused Start (payment required, future or
  stale timestamp), future Interim → Disconnect-Request. NAK / timeout recorded, never assumed.
- **Clock skew (±300 s):** refused tick → `audit_logs` `radius.clock_skew_alert` with NTP guidance +
  JSON `console.warn`; not charged.
- **Hardening:** Access-Request without a valid Message-Authenticator, accounting with a bad Request
  Authenticator, and non-loopback sources are dropped silently; duplicate requests (30 s) get the cached
  reply; Disconnect / CoA responses are authenticator-checked; retransmission reuses the same packet.

## 4. Requirement → test / walkthrough / FreeRADIUS proof

| Row | Requirement | Test | Walkthrough step | Real FreeRADIUS |
|---|---|---|---|---|
| R01–R04 | RFC codec: §7.1 vector, Message-Authenticator, accounting / dyn-auth authenticators, D8 gigawords | R01–R04 | — | radclient ↔ FreeRADIUS ↔ mock NAS interoperate |
| R05–R06 | Default stubs, lab mode opt-in, loopback-only, unknown mode fails closed | R05, R06 | — | — |
| R07–R10 | Accept with Session-Timeout / interim / octet cap / bandwidth from DB | R07–R10 | 1, 5 | Accept 3600; Accept octets 1,000,000 |
| R11–R13 | Reject trial_exhausted / payment_required / suspended / unknown / removed / mismatch | R11–R13 | 4 | Reject + Reply-Message |
| R14 | Drop bad / missing Message-Authenticator and bad accounting authenticator | R14 | — | `require_message_authenticator = yes` |
| R15–R16 | Start / Interim / Stop recorded through the engine; two devices charged once | R15, R16 | 2 | Start / Interim / Stop incl. 5 GB gigawords |
| R17–R19 | Disconnect on trial / data / validity exhaustion | R17–R19 | 3 | Data-cap Interim → worker Disconnect → ACK, Stop Admin-Reset |
| R20 | Accounting-On closes the NAS's sessions | R20 | — | — |
| R21 | Admin `disconnectCustomer` → real Disconnect-Request | R21 | 5 | radclient Disconnect → mock NAS ACK |
| R22 | NAK (Error-Cause 503) / timeout + retransmit recorded | R22 | — | — |
| R23–R24 | Payment `authoriseAccess` → CoA (online) / ready-for-auth (offline) | R23, R24 | 5 | radclient CoA → mock NAS ACK |
| R25 | ±300 s clock skew refused, alerted, disconnected | R25 | 6 | `TZ=UTC` Event-Timestamp parsed |
| R26–R27 | rlm_rest bridge 503 / 401 / 200; JSON view parsing | R26, R27 | — | all requests via rlm_rest |

## 5. Verification output (2026-11-27, box, Africa/Lagos)

Full logs: `/workspace/verif-p2dev08/lab-log.txt` (outside the repo).

```
npm run typecheck            -> exit 0
npm test                     -> ℹ tests 206  ℹ pass 206  ℹ fail 0   (179 previous + 27 new; zero network calls outside loopback)
npm run db:validate          -> exit 0 (migrations 0001-0010 unchanged, 20/20 tables)
npm run walkthrough:p2dev08  -> ALL CHECKS PASSED (33 checks; loopback UDP only, zero HTTP calls, zero live charges, no live NAS / Omada)
npm run build                -> exit 0
npm run smoke                -> exit 0; health job P2-DEV-08 / 0.8.0; POST /api/internal/radius/{authorize,accounting} -> 503 (no token, guessed token);
                                .next/static: no RADIUS secret names; earlier walkthroughs ALL CHECKS PASSED
npm run lab:freeradius:p2dev08 -> exit 0
```

### Real FreeRADIUS proof (FreeRADIUS 3.2.7 + rlm_rest + radclient, Debian packages, unprivileged `-X`, temp raddb)

```
trial customer       Access-Request -> Access-Accept  (Session-Timeout 3600, Acct-Interim-Interval 60)
trial exhausted      Access-Request -> Access-Reject  (+ DRAFT Reply-Message)
accounting           Start -> Interim (+60 s) -> Stop (+120 s, 5 GB via gigawords) -> Accounting-Response x3, recorded
1 MB fixture package Access-Accept (ChilliSpot-Max-Total-Octets 1000000) -> Start -> Interim 2 MB
                     -> session worker Disconnect-Request -> mock NAS Disconnect-ACK -> Stop (Admin-Reset)
post-paid trial      Access-Accept (Session-Timeout 3600) — spec: next 60-min trial after a paid package
radclient disconnect -> loopback mock NAS -> Disconnect-ACK
radclient coa        -> loopback mock NAS -> CoA-ACK
cleanup              FreeRADIUS + bridge stopped, temp raddb removed, no lab process left; no secret in output
```

(radclient prints `Expected Access-Accept got Access-Reject` for the deliberate Reject case; that is
the expected result.)

## 6. Decisions and deviations for Quadri / SWE review

1. **Credential method is still open.** The lab authorises by MAC (`Calling-Station-Id`) + the
   `radius_users` username; User-Password is decoded but not used. MAC spoofing / D5 randomisation is a
   known gap (P2-DEV-15).
2. **Clock-skew alerts live in `audit_logs`** (`radius.clock_skew_alert`), not `network_events`: the
   frozen 0009 CHECK constraint has no clock-skew event type. A dedicated type needs a new migration.
3. **No non-loopback override.** Any non-loopback RADIUS / dyn-auth target is refused. A reviewed live
   mode is P2-DEV-14.
4. **Fail-closed disconnects** for unknown sessions and refused Starts (could disconnect a customer on a
   data error; chosen deliberately over giving free access).
5. **FreeRADIUS must run with `TZ=UTC`.**
6. **Reply-Message texts are [DRAFT copy]** (Bola sign-off).
7. Disconnect / CoA identify by Acct-Session-Id + Calling-Station-Id + NAS-IP; User-Name is not sent.

## 7. Not done here (by design)

No Omada configuration, no controller API calls, no live NAS, no guest SSID, no packages made sellable,
no live payments. Omada firmware limitations to prove in P2-DEV-14:
[`OMADA-RADIUS-INTEGRATION.md` §9](OMADA-RADIUS-INTEGRATION.md#9-limitations-that-need-real-omada-firmware-p2-dev-14).
