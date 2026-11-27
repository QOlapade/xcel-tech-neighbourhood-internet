# Omada external portal + RADIUS integration (P2-DEV-08 design; live proof is P2-DEV-14)

> **Status: lab design only.** Everything below has been exercised against a **loopback lab** (a mock
> NAS in Node and a real FreeRADIUS 3.2.7 daemon on `127.0.0.1`). **No Omada Controller, EAP access
> point, Dell host, home network or guest SSID has been touched.** Omada-specific behaviour listed in
> [§9](#9-limitations-that-need-real-omada-firmware-p2-dev-14) is **unproven** until P2-DEV-14 runs on
> the real hardware with Quadri's approval.

## 1. Architecture

```
 Guest phone ──Wi-Fi (guest VLAN)──> Omada EAP / gateway (NAS)
                                        │  HTTP redirect (external portal)      ▲ RFC 5176 Disconnect / CoA
                                        ▼                                        │ udp/3799 (NAS side)
                         Xcel Tech portal (Next.js, /portal)                     │
                                        │                                        │
           Omada NAS ──RADIUS udp/1812 (auth), 1813 (acct)──> FreeRADIUS 3.2     │
                                                               │ rlm_rest (JSON, loopback)
                                                               ▼                 │
                                   /api/internal/radius/{authorize,accounting}   │
                                   (X-Radius-Bridge-Token)                       │
                                                               ▼                 │
                         src/radius: authorizer + accounting worker ─────────────┘
                                                               ▼
                         P2-DEV-05 engine (ledger, entitlements, trial) on PostgreSQL
```

- **FreeRADIUS is a thin policy-free proxy.** Every Accept / Reject and every limit comes from the app
  (`src/radius/authorizer.ts`, `limits.ts`) reading recorded DB rows. FreeRADIUS holds no user database.
- **The app is the Dynamic Authorization client.** The session worker (`src/radius/accounting.ts`) sends
  RFC 5176 Disconnect-Request when the engine says an allowance is exhausted, and the payment hook
  (`LabAccessHook`) sends CoA-Request when a payment credits a customer who is already online.
- The same authorizer / worker also run behind an in-process UDP server (`src/radius/lab-server.ts`) so
  the protocol is testable without FreeRADIUS.

## 2. Omada external portal flow (intended)

Per TP-Link's documented "External Portal Server" + "External RADIUS Server" model (exact parameter
names and controller endpoint paths **must be re-checked against the installed controller version in
P2-DEV-14**):

1. Guest joins the open guest SSID. Omada holds the client in the unauthenticated state and redirects
   HTTP to the configured external portal URL, appending client MAC, AP MAC, SSID, radio, site and the
   original URL.
2. `/portal` registers / signs in the customer (phone OTP, two-device limit — P2-DEV-03) and, when they
   have an allowance (trial or paid), triggers the controller's portal authentication for that client.
3. Omada (the NAS) sends **Access-Request** to FreeRADIUS. The lab identity is **MAC-based**:
   `Calling-Station-Id` = client MAC (Omada formats `AA-BB-CC-DD-EE-FF`; the app normalises any
   format) and `User-Name` = the device's `radius_users` username (or the MAC itself).
4. FreeRADIUS `rlm_rest` POSTs the request JSON to `/api/internal/radius/authorize`. The app answers
   **200 + reply attributes** (Accept) or **401 + Reply-Message** (Reject).
5. Omada starts accounting: **Start**, **Interim-Update** every `Acct-Interim-Interval`, **Stop** →
   `/api/internal/radius/accounting` → P2-DEV-05 engine (`startDeviceSession`, `recordAccountingTick`).
6. When the engine reports the allowance exhausted (`disconnectRequired`), the worker sends
   **Disconnect-Request** to the NAS for every open session of that customer (fail closed).

## 3. Walled garden / pre-authentication destinations

Only these should be reachable before authentication (Omada "Pre-Authentication Access" list):

| Destination | Why |
|---|---|
| Portal hostname (`PUBLIC_PORTAL_URL`, HTTPS 443) | Registration, OTP, dashboard, packages |
| DNS resolvers handed out by DHCP (udp/tcp 53) | Name resolution for the portal |
| DHCP (udp 67/68) | Address assignment (normally implicit) |
| Paystack checkout hosts (`checkout.paystack.com` and the JS / asset hosts it loads) | Paying from the unauthenticated state. **Exact host list and any card-issuer 3-D Secure / bank-transfer hosts must be confirmed in P2-DEV-14**; payments remain Test Mode until Quadri opens live payments |

Not in the walled garden: OS captive-network probe hosts (`captive.apple.com`,
`connectivitycheck.gstatic.com`, `www.msftconnecttest.com`) — they must be redirected so the phone opens
its captive-portal sheet. The admin console (`ADMIN_PORTAL_URL`, `/admin`) and
`/api/internal/radius/*` must **never** be reachable from the guest VLAN.

## 4. Attribute mapping

### Access-Accept (from `computeAccessLimits`)

| Attribute | Source | Notes |
|---|---|---|
| `Session-Timeout` (27) | Sum over usable grants of `min(time remaining, seconds to valid_until)`; trial-on-connect uses the remaining trial time or `TRIAL_ALLOWANCE_SECONDS` (3600) | **Upper bound only.** Two devices share one time pool, so the worker's Disconnect is authoritative |
| `Acct-Interim-Interval` (85) | `RADIUS_ACCT_INTERIM_INTERVAL_SECONDS` (default 60, 30..3600) | Bounds how far usage can overshoot a cap between ticks |
| `ChilliSpot-Max-Total-Octets` (14559/3) + `ChilliSpot-Max-Total-Gigawords` (14559/23) | Remaining decimal data (D8: 1 GB = 10^9 bytes) when **every** usable grant has a data limit | Gigawords omitted when 0. Omada support **unproven** |
| `ChilliSpot-Bandwidth-Max-Up/Down` (14559/4, /5, kbps) and `WISPr-Bandwidth-Max-Up/Down` (14122/7, /8, bps) | `package_rules` bandwidth, else trial / service defaults from P2-DEV-07 bandwidth settings | Omada support **unproven** |
| `Reply-Message` (18) on Reject | Reason code → **[DRAFT copy]** text in `REPLY_MESSAGES` | Waits for Bola's sign-off |

### Accounting-Request → engine

| Attribute | Use |
|---|---|
| `Acct-Status-Type` | 1 Start → `startDeviceSession`; 3 Interim / 2 Stop → `recordAccountingTick`; 7 On / 8 Off → `recordSessionInterruption` for that NAS |
| `Acct-Session-Id` + `Calling-Station-Id` + `NAS-IP-Address`/`NAS-Identifier` | `acct_unique_id = nas|mac|acctSessionId` (stable `radius_sessions` key) |
| `Acct-Input/Output-Octets` + `-Gigawords` | Cumulative bytes = octets + 2^32 × gigawords |
| `Acct-Session-Time` | Cumulative connected seconds |
| `Event-Timestamp` (55) | Clock check vs server (±300 s); falls back to server time if absent / unparseable |
| `Acct-Terminate-Cause` | Stored on Stop (e.g. `Admin-Reset` after our Disconnect) |

### Disconnect-Request / CoA-Request (RFC 5176)

Identifies the session with `Acct-Session-Id`, `Calling-Station-Id` and `NAS-IP-Address`. `User-Name`
is deliberately **not** sent (NAS may hold a different username form and NAK on mismatch). CoA carries
the new `Session-Timeout` / data / bandwidth attributes. ACK / NAK (with `Error-Cause`) / timeout are
recorded in `network_events`, `radius_sessions.disconnect_result` and `audit_logs`.

## 5. Ports and secrets

| Port | Direction | Lab | Production (P2-DEV-14) |
|---|---|---|---|
| 1812/udp auth | NAS → FreeRADIUS | `127.0.0.1:18121` (FreeRADIUS) / `18120` (in-process lab server) | Management VLAN address only |
| 1813/udp acct | NAS → FreeRADIUS | `127.0.0.1:18131` / `18130` | Management VLAN address only |
| 3799/udp dyn-auth | App → NAS | Loopback mock NAS, ephemeral port | Omada NAS address, **only from the RADIUS VM** |
| bridge HTTP | FreeRADIUS → app | `127.0.0.1:<ephemeral>` | Loopback (same VM) or management VLAN |

- `RADIUS_SHARED_SECRET` (NAS ↔ FreeRADIUS), `RADIUS_COA_SECRET` (dyn-auth; defaults to the shared
  secret), `RADIUS_BRIDGE_TOKEN` (rlm_rest → app). Each ≥16 characters in lab mode; production should use
  ≥32 random characters, one secret per NAS. All are blank in `.env.example` and never committed. The
  lab script generates random `lab-only-…` values per run.
- `require_message_authenticator = yes` on every client (BlastRADIUS / CVE-2024-3596). The lab server
  drops Access-Requests without a valid Message-Authenticator.
- This build refuses any non-loopback RADIUS / dyn-auth target. There is no override flag; adding a
  reviewed one is P2-DEV-14 work.

## 6. Time synchronisation (NTP, ±300 s)

The engine rejects accounting timestamps more than **300 s** ahead of the server clock
(`maxClockSkewSeconds`) and bounds Start lag. Requirements:

- The Omada controller, every EAP / gateway, the FreeRADIUS VM and the app VM all run NTP against the
  same source; skew must stay well under ±300 s.
- FreeRADIUS must run with `TZ=UTC` (rlm_rest prints `Event-Timestamp` in local time; the bridge only
  trusts explicit UTC / GMT / numeric offsets).
- A skewed tick writes `audit_logs.action = 'radius.clock_skew_alert'` with NTP guidance and a JSON
  `console.warn` line. A Start from the future, or a future Interim, is refused **and the session is
  disconnected** (fail closed). (`network_events` has no clock-skew type in the frozen 0009 CHECK
  constraint; a dedicated type needs a future migration — decision for Quadri.)

## 7. Failure behaviour (fail closed)

Unknown device or session in accounting → Disconnect. Start refused by the engine (payment required,
future / stale timestamp) → Disconnect. Bridge misconfigured → 503 → FreeRADIUS `fail` → no Accept.
Wrong token → 401 → Reject. Disconnect NAK / timeout → recorded, session stays `disconnect_requested`
and a later tick or sweep retries.

## 8. Known gaps

- **Credential method undecided.** The lab authorises by MAC + `radius_users` username; User-Password is
  decoded but not used for the decision. MAC randomisation (D5) and MAC spoofing remain open (P2-DEV-15).
- Session-Timeout is an upper bound; enforcement of shared two-device time relies on Interim + Disconnect.

## 9. Limitations that need real Omada firmware (P2-DEV-14)

Each item must be proven on the actual controller + EAP firmware before any live use:

1. **Data-cap VSAs**: whether Omada honours `ChilliSpot-Max-Total-Octets/Gigawords` (or needs another
   attribute) — otherwise caps rely only on Interim + Disconnect.
2. **Bandwidth VSAs**: whether `ChilliSpot-Bandwidth-*` / `WISPr-Bandwidth-*` are applied, and their units.
3. **`Session-Timeout`** honoured per client in external-portal mode.
4. **RFC 5176 Disconnect / CoA on udp/3799**: whether the AP / gateway (or only the controller) accepts
   them, which identifying attributes it requires, its ACK / NAK / Error-Cause behaviour, and whether CoA
   can change limits mid-session or only Disconnect works.
5. **Which NAS-IP-Address / NAS-Identifier** is sent (controller vs each EAP), so `clients.conf` and the
   dyn-auth target are right.
6. **`Calling-Station-Id` format** and whether `User-Name` / `User-Password` are sent in external-portal
   RADIUS mode (and what they contain).
7. **Accounting cadence**: whether `Acct-Interim-Interval` from Accept is honoured; actual interim
   accuracy; octet / gigaword counters.
8. **Accounting-On / Off** behaviour on AP / controller reboot (used for interruption handling).
9. **`Event-Timestamp`** presence and NTP accuracy on the APs (±300 s).
10. **Captive-network detection and walled garden** on iOS and Android (CNA sheet opens, Paystack hosts
    reachable, 3-D Secure hosts).
11. **D5 MAC randomisation**: per-SSID random MACs on iOS / Android and the effect on the two-device limit.
12. Roaming between EAPs: whether a roam produces Stop/Start or keeps the Acct-Session-Id.
