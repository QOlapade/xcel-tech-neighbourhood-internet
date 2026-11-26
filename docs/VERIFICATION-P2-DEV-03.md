# Verification: P2-DEV-03 (customer portal registration, OTP and two-device limit)

- Date: Friday 27 November 2026, around 12:05 AM WAT (box clock, Africa/Lagos)
- Where: development box, `/workspace/xcel-tech-neighbourhood-internet`, branch `main`
- Environment: Node v24.22.1, npm 11.21.1, Next.js 16.4.6, PGlite 0.6.0. No PostgreSQL server; the `DATABASE_URL` driver path is covered by the existing P2-DEV-02 wire-protocol test.
- Not done (out of scope / gated): no deploy, no public URL, no SMS provider or SMS sent, no spend, no payments, no RADIUS / Omada, no internet authorisation, nothing on the Dell OptiPlex 3050, no network change. No browser automation was used; the 390×844 screenshots are captured manually (`docs/PORTAL-P2-DEV-03.md` section 8).

## Commands run (all exit code 0)

```bash
rm -rf .next
npm run typecheck
npm test
npm run db:validate
npm run walkthrough:p2dev03 -- --phone "0800 000 0001"
npm run build
npm run smoke        # next start + HTTP route checks + the walkthrough over real HTTP
npm run typecheck    # again after build (.next/types present)
```

## 1. `npm run typecheck`

```text
> tsc --noEmit
```

(No errors, before and after the build.)

## 2. `npm test`: 54 tests, 14 suites, 0 failures (28 from P2-DEV-02, 26 new)

New P2-DEV-03 suites (`tests/portal-p2-dev-03.test.ts`; `fetch` is replaced by a function that throws, so any network call would fail the suite):

```text
▶ phone and MAC normalisation
  ✔ normalises Nigerian formats to one E.164 value
  ✔ rejects malformed numbers
  ✔ normalises MACs and rejects broadcast / multicast / malformed
✔ phone and MAC normalisation
▶ OTP provider interface and dev stub
  ✔ selects the dev stub by default and refuses anything else (no provider approved)
  ✔ the stub only exposes its code when allowed
✔ OTP provider interface and dev stub
▶ OTP issue / verify against phone_verifications
  ✔ stores only a salted hash of the code, never the code
  ✔ enforces the resend cooldown
  ✔ a new code expires the previous one
  ✔ locks the code after the maximum wrong attempts
  ✔ refuses an expired code
  ✔ refuses sign-in to a suspended account
✔ OTP issue / verify against phone_verifications
▶ portal walkthrough: register -> verify -> device 1 -> device 2 -> reject device 3
  ✔ rejects device registration before sign-in
  ✔ rejects an invalid phone number with 400
  ✔ registers the phone and issues a dev-stub OTP without sending an SMS
  ✔ a wrong code is refused; the right code creates the account and a session
  ✔ one verified mobile number per account: the same number always maps to the same account
  ✔ shows first-trial eligibility after verification (no trial started, no live access)
  ✔ adds device 1 and device 2 (2 / 2)
  ✔ rejects device 3 with HTTP 409 and logs it in device_events
  ✔ rejects an invalid MAC with 400 before touching the device table
  ✔ trial eligibility is unchanged by registering devices (registration never issues a trial)
  ✔ writes customer audit entries for account creation and sign-in
✔ portal walkthrough: register -> verify -> device 1 -> device 2 -> reject device 3
▶ MAC already registered to another account
  ✔ is refused cleanly
✔ MAC already registered to another account
▶ session cookie
  ✔ accepts a valid token and rejects tampered, foreign-secret and expired tokens
✔ session cookie
▶ D5 device replacement hook (not activated)
  ✔ has no approved policy and refuses without changing anything
✔ D5 device replacement hook (not activated)
▶ brand kit assets
  ✔ public/brand/xceltech files are byte-identical to Tola's kit (when the kit is on this machine)
✔ brand kit assets
```

Totals (all suites, including every P2-DEV-02 suite unchanged):

```text
ℹ tests 54
ℹ suites 14
ℹ pass 54
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
```

## 3. `npm run db:validate` (unchanged schema still passes)

```text
ok    second credited delivery for the same idempotency key -> rejected: duplicate key value violates unique constraint "payment_webhooks_single_credit"
ok    later trial while the paid allowance is still active -> rejected: a later trial requires an exhausted paid entitlement of the same customer
ok    fixture package marked sellable -> rejected: new row for relation "packages" violates check constraint "packages_only_approved_priced_sellable"
ok    later trial accepted only after the paid allowance was exhausted
seed: 6 fixture packages, 6 labelled illustrative / unpriced / not sellable
SQL validation passed
```

## 4. `npm run walkthrough:p2dev03` (in-process, fresh in-memory database)

```text

> xcel-tech-neighbourhood-internet@0.3.0 walkthrough:p2dev03
> node scripts/walkthrough-p2-dev-03.ts --phone 0800 000 0001

P2-DEV-03 walkthrough: Xcel Tech customer portal (local development)
started: 2026-11-26T23:03:38.152Z
target : in-process handlers, fresh in-memory PGlite (11 migration/seed files applied)
phone  : 0800 000 0001 (fictional test input)

[1] Signed-out status
  PASS  GET /api/portal/status -> authenticated:false  (HTTP 200)

[2] Register phone number -> dev-stub OTP
  PASS  POST /api/portal/register -> 200  (HTTP 200 DEV STUB: no SMS was sent. Use the development code shown on screen.)
  PASS  number normalised to E.164 +234…  (+2348000000001)
  PASS  provider is dev_stub (no SMS sent)
  PASS  dev stub code returned for local testing  (devStubCode present)

[3] Verify OTP
  PASS  wrong code -> 400 invalid_code  (attemptsRemaining=4)
  PASS  correct code -> 200 + session cookie  (HTTP 200)
  PASS  new account created for this number
  PASS  account phone matches the verified number  (+234 800 000 0001)
  PASS  re-using the same code -> refused (no pending code)  (HTTP 404 no_pending_code)

[4] Trial eligibility after verification
  PASS  status: new_customer, eligible for first 60-minute trial  (Eligible for your first 60-minute free trial)
  PASS  no live internet authorisation

[5] Add device 1
  PASS  POST /api/portal/devices -> 201 slot 1  (HTTP 201)
  PASS  1 / 2 devices registered

[6] Add device 2
  PASS  POST /api/portal/devices -> 201 slot 2  (HTTP 201)
  PASS  2 / 2 devices registered

[7] Attempt device 3 (must be rejected and logged)
  PASS  POST /api/portal/devices -> 409 device_limit_reached  (HTTP 409)
        message: "Maximum 2 devices reached. Your account already has 2 registered devices sharing one balance, so this device was not added. The attempt has been logged."
  PASS  still exactly 2 active devices
  PASS  device_events has third_device_rejected for 02:58:54:00:00:03  (event #3)
  PASS  DB: exactly one third_device_rejected row  (count=1)

[8] Trial eligibility display after devices
  PASS  trial unchanged by device registration (no trial started, none issued)  (Eligible for your first 60-minute free trial)
        devices: 1:My phone@02:58:54:00:00:01, 2:Laptop@02:58:54:00:00:02
        recent device events: third_device_rejected, registered, registered

[9] One verified number per account
  PASS  same number in +234 form signs in to the SAME account
  PASS  DB: one customers row for the number  (count=1)

result: ALL CHECKS PASSED
```

## 5. `npm run build`

```text
Route (app)
┌ ○ /
├ ○ /_not-found
├ ○ /admin
├ ƒ /api/health
├ ƒ /api/portal/devices
├ ƒ /api/portal/register
├ ƒ /api/portal/session
├ ƒ /api/portal/status
├ ƒ /api/portal/verify-otp
├ ○ /dashboard
├ ○ /packages
└ ○ /portal


○  (Static)   prerendered as static content
ƒ  (Dynamic)  server-rendered on demand
```

## 6. `npm run smoke` (built app under `next start`, throwaway PGlite directory, dev stub with explicit opt-in, random per-run session secret)

The dev-stub codes printed in the server log are redacted to `******` in this committed copy.

```text

> xcel-tech-neighbourhood-internet@0.3.0 smoke
> bash scripts/smoke.sh

GET / -> 200
GET /portal -> 200
GET /dashboard -> 200
GET /packages -> 200
GET /admin -> 200
GET /api/health -> 200
GET /api/portal/status -> 200
GET /brand/xceltech/logo/lockup-horizontal-full-colour.svg -> 200
--- /api/health ---
{"status":"ok","service":"Xcel Tech Neighbourhood Internet","brand":"Xcel Tech","operator":"Excel Palace Global Concept","job":"P2-DEV-03","stage":"local development: customer portal registration, dev-stub phone OTP and two-device limit (not deployed, no SMS provider, no live payments, no network access control)","appVersion":"0.3.0","dataModel":{"version":"1.1","moduleGroups":10,"tableCount":20,"tables":["customers","phone_verifications","registered_devices","device_events","packages","package_rules","payment_transactions","payment_webhooks","entitlements","entitlement_ledger","trial_cycles","trial_history","radius_users","radius_sessions","access_points","network_events","usage_records","service_health","admin_users","audit_logs"]},"integrations":{"database":"local PGlite/PostgreSQL via src/db; wired to /portal (registration, OTP, devices) only","payments":"not connected (Paystack test mode pending Quadri)","otp":"dev_stub only (no SMS sent); real provider pending Quadri (spend gate)","radius":"not connected (lab job later)","omadaController":"not connected"},"time":"…"}
--- portal walkthrough over HTTP (next start, throwaway PGlite dir) ---
P2-DEV-03 walkthrough: Xcel Tech customer portal (local development)
started: 2026-11-26T23:03:48.250Z
target : http://localhost:3000 (real HTTP)
phone  : 0800 249 4228 (fictional test input)

[1] Signed-out status
  PASS  GET /api/portal/status -> authenticated:false  (HTTP 200)

[2] Register phone number -> dev-stub OTP
  PASS  POST /api/portal/register -> 200  (HTTP 200 DEV STUB: no SMS was sent. Use the development code shown on screen.)
  PASS  number normalised to E.164 +234…  (+2348002494228)
  PASS  provider is dev_stub (no SMS sent)
  PASS  dev stub code returned for local testing  (devStubCode present)

[3] Verify OTP
  PASS  wrong code -> 400 invalid_code  (attemptsRemaining=4)
  PASS  correct code -> 200 + session cookie  (HTTP 200)
  PASS  new account created for this number
  PASS  account phone matches the verified number  (+234 800 249 4228)
  PASS  re-using the same code -> refused (no pending code)  (HTTP 404 no_pending_code)

[4] Trial eligibility after verification
  PASS  status: new_customer, eligible for first 60-minute trial  (Eligible for your first 60-minute free trial)
  PASS  no live internet authorisation

[5] Add device 1
  PASS  POST /api/portal/devices -> 201 slot 1  (HTTP 201)
  PASS  1 / 2 devices registered

[6] Add device 2
  PASS  POST /api/portal/devices -> 201 slot 2  (HTTP 201)
  PASS  2 / 2 devices registered

[7] Attempt device 3 (must be rejected and logged)
  PASS  POST /api/portal/devices -> 409 device_limit_reached  (HTTP 409)
        message: "Maximum 2 devices reached. Your account already has 2 registered devices sharing one balance, so this device was not added. The attempt has been logged."
  PASS  still exactly 2 active devices
  PASS  device_events has third_device_rejected for 02:58:54:00:00:03  (event #3)

[8] Trial eligibility display after devices
  PASS  trial unchanged by device registration (no trial started, none issued)  (Eligible for your first 60-minute free trial)
        devices: 1:My phone@02:58:54:00:00:01, 2:Laptop@02:58:54:00:00:02
        recent device events: third_device_rejected, registered, registered

[9] One verified number per account
  PASS  same number in +234 form signs in to the SAME account

result: ALL CHECKS PASSED
--- server log ---
▲ Next.js 16.4.6
- Local:         http://localhost:3000
- Network:       http://172.30.0.2:3000
✓ Ready in 88ms
✓ Running next.config.ts took 24ms
[otp:dev_stub] NO SMS SENT. code for +234800***4228 is ****** (expires 2026-11-26T23:13:48.298Z, verification e4d07990-0eb0-4d3d-84d3-2fdf1bc36016)
[otp:dev_stub] NO SMS SENT. code for +234800***4228 is ****** (expires 2026-11-26T23:13:48.381Z, verification a3f6927b-e6e3-4470-baaf-9ac2d62c0fc4)
```

## 7. Persistence across requests and dev-server restarts (`npm run dev`, PGlite at `.data/pglite`)

1. `rm -rf .data && npm run dev`, then `node scripts/walkthrough-p2-dev-03.ts --url http://localhost:3000 --phone "0800 000 0999"` -> `result: ALL CHECKS PASSED`.
2. Stopped the dev server, started it again, `POST /api/portal/register` for the same number -> 200 with a dev-stub code.
3. Stopped and started the dev server once more, then `POST /api/portal/verify-otp` with that code ->

```text
{'ok': True, 'newAccount': False, 'devicesRegistered': 2} new_customer ['third_device_rejected', 'registered', 'registered']
```

The account, both devices, the logged rejection and the pending code all survived two restarts. `.data/` was then deleted (it is git-ignored).

## 8. Secrets and ignored files

- `git ls-files` contains no `.env*` other than `.env.example` (all values blank) and nothing under `.data/`, `.next/` or `node_modules/`.
- New `.env.example` names (blank): `PGLITE_DATA_DIR`, `OTP_DEV_STUB_EXPOSE_CODE`, `PORTAL_INSECURE_COOKIES`.
- Brand assets: `public/brand/xceltech/SHA256SUMS` verified against `/workspace/brand/xceltech/` (`sha256sum -c`: all OK) and by the brand-asset test.

## 9. Screenshots

To be captured manually at 390×844 into `/workspace/verif-p2dev03/` following `docs/PORTAL-P2-DEV-03.md` section 8: registration, OTP verification (dev stub box), 2 / 2 devices, third-device rejection.
