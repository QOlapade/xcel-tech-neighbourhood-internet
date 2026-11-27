# FreeRADIUS lab configuration (P2-DEV-08) — LOOPBACK ONLY

Version-controlled FreeRADIUS 3.2 templates for the Xcel Tech RADIUS lab. **Nothing here is installed
into `/etc/freeradius`, no system service is enabled, and no value in these files is a secret**: secrets
and the bridge URL come from the environment at start-up (`$ENV{...}`).

| File | Purpose |
|---|---|
| `radiusd.lab.conf` | Minimal `radiusd.conf` for an unprivileged, foreground (`-X`) lab run in a throwaway directory (`@LABDIR@` is substituted by the script). |
| `clients.conf.example` | One loopback client (`127.0.0.1`), `secret = $ENV{RADIUS_SHARED_SECRET}`, `require_message_authenticator = yes` (BlastRADIUS). |
| `mods-available/rest.example` | `rlm_rest` -> the app's internal bridge: `POST $RADIUS_BRIDGE_URL/api/internal/radius/authorize` and `/accounting`, `body = 'json'`. |
| `sites-available/xcel-lab` | Virtual server `xcel-lab` on `127.0.0.1:18121` (auth) / `18131` (acct). Adds `X-Radius-Bridge-Token: $ENV{RADIUS_BRIDGE_TOKEN}`, calls `rest`, sets `Auth-Type := Accept` only when the bridge answered 200, else `Reject`. |

## Run the real-daemon proof

```bash
# Debian / Ubuntu packages (no spend): freeradius freeradius-utils freeradius-rest
npm run lab:freeradius:p2dev08     # = bash scripts/freeradius-lab-p2-dev-08.sh
```

The script starts `scripts/radius-bridge-lab.ts` (fresh in-memory DB with fictional lab accounts, the
bridge on `127.0.0.1:<ephemeral>`, a loopback mock NAS for RFC 5176), builds a temp raddb from these
templates, runs `TZ=UTC freeradius -X -d <tmp>` unprivileged, drives it with `radclient`, prints the
transcript, then stops everything and deletes the temp directory. Secrets are random per run
(`lab-only-...`) and never written to the repo. If `freeradius` / `radclient` are missing it prints
`SKIP` and exits 0 — the in-process UDP lab (`npm run walkthrough:p2dev08`, `npm test`) still covers
the protocol.

## Deployment notes (P2-DEV-14, not this job)

- Listen on `1812/udp` (auth) and `1813/udp` (acct) on the **management VLAN address only**; one `client`
  block per Omada NAS with its own long random secret; `require_message_authenticator = yes`.
- `RADIUS_BRIDGE_URL` must be loopback (FreeRADIUS and the app on the same VM) or management-VLAN only.
  `/api/internal/radius/*` must never be reachable from a guest network, even though it is token-guarded.
- Run FreeRADIUS with `TZ=UTC`: `rlm_rest` renders `Event-Timestamp` in the daemon's local zone and the
  bridge only trusts an explicit `UTC` / `GMT` / numeric offset (otherwise it falls back to server time).
- RFC 5176 Disconnect / CoA are sent by the app's session worker to the NAS (`3799/udp` on the Omada side),
  not by FreeRADIUS.
