# P2-DEV-07 — Private administrator dashboard and operations controls

Status: built and verified locally on branch `feat/p2-dev-07-admin` (off `main` `ed15fd4`). **Not merged to `main`.** Private, local development only: nothing deployed, no public URL, no live payments, no spend, no secrets committed, no RADIUS / Omada / Dell / network change. P2-DEV-08 (live RADIUS, CoA / Disconnect-Request, Omada push) has **not** been started.

Schema: **zero new migrations.** Still 20/20 tables and 10 migrations. The P2-DEV-02 tables already cover every admin feature:

| Need | Where it is recorded |
|---|---|
| Admin accounts, role, MFA method, status, last login | `admin_users` |
| Login / logout / failed login / lockout; session validity and revocation | `audit_logs` (`admin.login` row per session id, `admin.logout` revokes it) |
| Suspend / unsuspend | `customers.account_status` + `admin.customer_suspended` / `admin.customer_unsuspended` audit rows (reason, before, after) |
| Device removal | `registered_devices` status `removed` + append-only `device_events` row (`removed_by: "admin"`) + `admin.device_removed` |
| Packages | `packages` (the existing CHECK keeps unpriced / unapproved rows unsellable) + `admin.package_created` / `admin.package_updated` |
| Reconciliation | `admin.payment_reconciled` audit rows that point at the flag row; the payment row is never edited |
| Reversal (test mode) | a new `payment_transactions` reversal row + ledger rows through the existing `recordPaymentReversal` (one per charge), `payment.reversed` audit row with the admin as actor |
| Per-package bandwidth caps | `package_rules` keys `bandwidth_down_kbps` / `bandwidth_up_kbps` |
| Global bandwidth defaults | newest `admin.bandwidth_settings_updated` audit row on entity `system_settings` / `bandwidth` (a dedicated settings table is an option for SWE review; not needed now) |

## Authentication

| Item | Design |
|---|---|
| Password hashing | `src/admin/password.ts`: Node `crypto.scrypt`, `N=16384, r=8, p=1`, 16-byte random salt, 64-byte key, stored as `scrypt$N=16384,r=8,p=1$<salt>$<key>` (base64url). Verification is constant time (`timingSafeEqual`). Unknown emails are checked against a dummy hash so timing does not reveal which accounts exist. Minimum length 12. |
| Session cookie | `src/admin/session.ts`: **`xt_admin_session`**, separate from the customer `xt_portal_session`. Value `<adminId>.<sessionId>.<expiry>.<HMAC-SHA256>` with domain separation (`xcel-admin-session-v1`) and its own key `ADMIN_SESSION_SECRET` (32+ characters, **must differ** from `CUSTOMER_SESSION_SECRET`; required under production, random per process in dev). Attributes `Path=/; HttpOnly; SameSite=Strict; Max-Age=28800` (8 h) and `Secure` under production (unless `ADMIN_INSECURE_COOKIES=1` for plain-http LAN testing). |
| Server-side validity | A signed token is accepted only if its `admin.login` audit row exists, no `admin.logout` row exists for that session id, the expiry has not passed and the admin is still `active`. Logout therefore revokes the token even if someone kept a copy (checked in smoke and tests). |
| Guard | `withAdmin()` in `src/admin/auth.ts` wraps **every** `/api/admin/*` handler except login. No session → 401 `admin_auth_required`. A customer portal cookie alone → 403 `customer_session_refused`. A role without the permission → 403 `forbidden_role`. Any mutation whose `Origin` is not the server's own → 403 `cross_origin_refused`. All responses are `Cache-Control: no-store` and `X-Robots-Tag: noindex`. The `/admin` page uses the same resolver: signed out, it renders only the sign-in gate. |
| Roles | `viewer` read only; `support` read + customer controls; `admin` / `owner` everything (packages, payments, bandwidth). |
| Lockout | 5 failed logins for one account within 15 minutes → 429 `too_many_attempts` for the rest of the window, audited `admin.login_locked`. |
| Audit | `admin.login`, `admin.logout`, `admin.login_failed` (wrong password: actor = that admin; unknown email: actor `system`, because the schema requires an `admin_user_id` for actor `admin`, with only a SHA-256 prefix of the email stored), `admin.login_locked`, `admin.bootstrap_created`. |
| Bootstrap | `ensureBootstrapAdmin()`: if `ADMIN_BOOTSTRAP_EMAIL` and `ADMIN_BOOTSTRAP_PASSWORD` are set, it creates one `owner` once. It never resets an existing account's password. Values belong in `.env.local` only. |
| **MFA hook (open decision for Quadri)** | `src/admin/mfa-hook.ts`: `AdminMfaHook` is called after the password check. This build ships `NoopMfaHook` (`status: "not_configured"`, not enforced) and the login screen says so. The schema already allows `mfa_method` `totp` or `webauthn`. **Quadri to decide the method before any non-local use.** |

## Network-isolation requirement (must hold before any deployment)

`/admin` and `/api/admin/*` **must never be reachable from a guest path**:

1. Guest Wi-Fi clients (the hotspot VLAN, the captive-portal walled garden and the public portal hostname) must not be able to reach the admin routes. In P2-DEV-08 / deployment, serve the admin console only on the management VLAN or over a VPN, and block `/admin` and `/api/admin` at the reverse proxy on the guest-facing hostname (`PUBLIC_PORTAL_URL`). `ADMIN_PORTAL_URL` is reserved for a separate, private admin hostname.
2. Never add `/admin` or `/api/admin` to the Omada walled-garden / pre-auth allow list.
3. The app-level guard (auth, SameSite=Strict, origin check, lockout) is defence in depth, **not** a substitute for network isolation.
4. Every admin page carries the dark top bar `PRIVATE ADMIN CONSOLE · LOCAL DEVELOPMENT ONLY · NEVER EXPOSE ON GUEST NETWORK` and is `noindex`.

## Console (`src/app/admin/`)

Signet brand (logo `lockup-horizontal-reversed-oxblood.svg` from the unchanged brand kit), desktop-first. Tabs via `?tab=`:

| Tab | What it shows / does |
|---|---|
| Overview | Customers (by account and trial status), **today's revenue (WAT day, `Africa/Lagos`, UTC+1) labelled `TEST / FIXTURE PAYMENTS ONLY — LIVE PAYMENTS CLOSED`** = settled successful charges minus reversals, all-time figure, live-row count (0), registered devices, connected devices (distinct devices with a non-stopped `radius_sessions` row), data consumed (ledger `debit_data`, decimal units D8) and time consumed (ledger `debit_time`), open payment flags. |
| Customers | List and inspect (devices, open sessions, entitlements, recent payments, recent device events). Suspend / unsuspend (reason required, 409 on an invalid transition). Remove a device (must belong to that customer). **Disconnect = stub**: audited request, no network call. |
| Packages | Create and edit **drafts**. Status `approved` or `is_sellable=true` → 403 `tariff_approval_gate_closed` (D9: Quadri sets prices). `FIXTURE-` codes are reserved and fixture rows' status and price are locked. Every package shows its price-source label (`ILLUSTRATIVE FIXTURE`, `NO PRICE SET`, `DRAFT PRICE — NOT APPROVED`). |
| Payments | All payment rows with their flags (amount / currency / reference mismatch, verification pending, invalid webhook signature, invariant violation). **Reconcile** writes one `admin.payment_reconciled` row per open flag (`reviewed_no_credit`, `escalated_to_provider`, `note_only`); it never edits the payment or credits anything. **Reverse** (test-mode rows only; live → 403 `live_payments_closed`) records a reversal through the ledger once (second → 409 `already_reversed`); no provider refund API is called (`providerRefundCalled: false`), and a reversal never earns a trial (D7). |
| Bandwidth | **`PERSISTED CONFIG ONLY — NO LIVE OMADA / RADIUS PUSH`.** Global defaults and per-package caps, integer kbps 64–1,000,000, partial updates, audited. Nothing is sent to any controller. |
| Reports | Usage for a date range: ledger debits split trial / paid, per customer, plus `usage_records` accounting totals. |
| Audit log | Newest first, filter by action (exact or `prefix.`), actor type and entity id, WAT times. |

Every figure is a query over recorded rows; nothing is estimated or invented. Every mutation requires a reason (1–500 characters) and writes an audit row with before / after state.

### Disconnect stub

`src/admin/disconnect-hook.ts`: `DisconnectHook.requestDisconnect()` is called on suspend, device removal (if the device has open sessions) and the Disconnect button. `StubDisconnectHook` returns `{ mode: "stub_noop", sent: false, queuedForRadius: false, sessionsTargeted }`, keeps an in-memory list of calls, makes **no network call** and does **not** change `radius_sessions`. P2-DEV-08 will replace it with a real CoA / Disconnect-Request sender after approval.

### Local console fixtures

`src/admin/dev-seed.ts` runs only after an authenticated admin request, and only under `npm run dev` / `DEV_FIXTURE_VIEWER=1` / `ADMIN_LOCAL_DEV_SEED=1`. It reuses the P2-DEV-04 fixture accounts and adds fixture customer C (`+2340009990003`, device `02:f1:00:00:00:c1`) with one open fixture session (`FIXTURE-ADMIN-SESSION-0001`, which starts its trial through the engine) and one flagged test payment (`FIXTURE-ADMIN-AMOUNT-MISMATCH-0001`, local test double, nominal 1 kobo, verifier reported 2 → `payment.amount_mismatch`, no credit). It is idempotent. Smoke never seeds (no admin account exists there).

## API

| Method | Path | Permission |
|---|---|---|
| POST | `/api/admin/login`, `/api/admin/logout` | public (login) / session |
| GET | `/api/admin/session`, `/overview`, `/customers`, `/customers/[id]`, `/packages`, `/payments`, `/settings/bandwidth`, `/reports/usage?from=&to=`, `/audit-logs?action=&actorType=&entityId=&limit=` | read |
| POST | `/api/admin/customers/[id]/suspend`, `/unsuspend`, `/disconnect`; DELETE `/customers/[id]/devices/[deviceId]` | customers |
| POST / PATCH | `/api/admin/packages`, `/packages/[id]` | packages |
| POST | `/api/admin/payments/[id]/reconcile` (`[id]` = payment UUID or `audit-<id>`), `/payments/[id]/reverse` | payments |
| PUT | `/api/admin/settings/bandwidth` | settings |

Code: `src/admin/*` (framework-free handlers), `src/app/api/admin/**/route.ts` (one-line routes), `src/app/admin/{layout,page,client}.tsx` + `admin.css`.

## Environment variables (names only in `.env.example`)

| Variable | Meaning |
|---|---|
| `ADMIN_SESSION_SECRET` | HMAC key for `xt_admin_session`; 32+ chars; different from `CUSTOMER_SESSION_SECRET`; required under production |
| `ADMIN_BOOTSTRAP_EMAIL`, `ADMIN_BOOTSTRAP_PASSWORD`, `ADMIN_BOOTSTRAP_DISPLAY_NAME` | First owner account, created once (password 12+ chars, stored only as scrypt) |
| `ADMIN_LOCAL_DEV_SEED` | `1` = console fixtures under NODE_ENV=production (local screenshots only) |
| `ADMIN_INSECURE_COOKIES` | `1` = no `Secure` flag under production (plain-http LAN testing only) |
| `ADMIN_PORTAL_URL` | Reserved for the private admin hostname (unused in this build) |

## Decisions for Quadri

1. **MFA method** (TOTP or WebAuthn) and when it becomes mandatory.
2. **Tariff approval (D9):** prices and which packages become sellable. Admins cannot do this from the console until it is decided.
3. **Refund policy:** reversals are recorded in the ledger only; whether and how provider refunds are issued.
4. Whether a dedicated `system_settings` table should replace the audit-row storage for global bandwidth defaults (a migration, for SWE review).
5. Network placement of the admin console (management VLAN / VPN host) before P2-DEV-08.

## Verification

Commands run on the box (`Africa/Lagos`, WAT). Full log: `/workspace/verif-p2dev07/verification-log.txt` (outside the repo).

| Command | Exit | Result |
|---|---|---|
| `npm run typecheck` | 0 | `tsc --noEmit` clean |
| `npm test` | 0 | **179 / 179 pass**, 40 suites (150 earlier + 29 in `tests/admin-p2-dev-07.test.ts`, with `fetch` trapped so any network call fails the suite) |
| `npm run db:validate` | 0 | 10 migrations, **20/20 tables** |
| `npm run walkthrough:p2dev07` | 0 | `ALL CHECKS PASSED (59 checks, zero network calls, zero live charges)` |
| `npm run build` | 0 | `/admin` + 18 `/api/admin/*` routes, all dynamic |
| `npm run smoke` | 0 | all earlier checks + `/admin` 200 with the private bar and sign-in gate only, every `/api/admin/*` route 401 unauthenticated, customer cookie 403, bad login 401, no admin secret / hash strings in `.next/static`; HTTP walkthroughs `ALL CHECKS PASSED` |
| `sha256sum -c SHA256SUMS` (brand kit) | 0 | 15/15 OK, `public/brand/xceltech/` unchanged |

Also confirmed: `POST /api/packages/checkout` still 403 `live_payments_closed`; every seeded package `is_sellable = false`; `/api/health` reports `job: P2-DEV-07`, `appVersion: 0.7.0`. A manual `curl` pass against `next start` (bootstrap account, local fixtures) returned 200 for all seven tabs, and the old cookie was refused (401) after logout.

## Screenshot steps (1280×800, local only)

```bash
npm run build
NODE_ENV=production \
ADMIN_SESSION_SECRET="$(openssl rand -hex 32)" CUSTOMER_SESSION_SECRET="$(openssl rand -hex 32)" \
ADMIN_INSECURE_COOKIES=1 PORTAL_INSECURE_COOKIES=1 DEV_FIXTURE_VIEWER=1 ADMIN_LOCAL_DEV_SEED=1 \
ADMIN_BOOTSTRAP_EMAIL=admin@xceltech.local ADMIN_BOOTSTRAP_PASSWORD=local-only-admin-pass \
PGLITE_DATA_DIR=/tmp/xcel-admin-shots npx next start -p 3000
```

Open `http://localhost:3000/admin` (login gate), sign in with the local-only account above, then visit `?tab=overview`, `customers`, `customers&customer=<id>`, `packages`, `payments`, `bandwidth`, `reports`, `audit`. These credentials exist only in that throwaway local database; delete `/tmp/xcel-admin-shots` afterwards.
