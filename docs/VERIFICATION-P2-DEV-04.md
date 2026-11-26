# P2-DEV-04: customer dashboard and package catalogue — reference and verification

- Job: **P2-DEV-04 only**. Local development. Not deployed, no public URL, no live billing engine (P2-DEV-05), no Paystack / checkout / payment creation / webhook ingestion from the UI, no RADIUS / Omada changes, no spend, no Dell or network changes.
- Builds on P2-DEV-02 (`src/db/`) and P2-DEV-03 (`src/portal/`). **No schema change**: still 10 migrations, 20 tables, and the seed file is unchanged.
- Branding: Tola's Xcel Tech Signet kit, used unchanged from `public/brand/xceltech/` (checked byte-for-byte by `SHA256SUMS`, `npm test` and the walkthrough).
- Customer-facing sentences are **DRAFT PLACEHOLDER COPY** until Bola's copy is signed off.

## 1. Screens and shared shell

`/portal`, `/dashboard` and `/packages` now live in the route group `src/app/(customer)/` and share one layout: the dark **LOCAL DEVELOPMENT BUILD** banner ("No SMS is sent · No payments are taken · No internet access is switched on"), the ivory Signet header with the full-colour horizontal lockup and gold rule, the kit fonts (Cinzel Bold, Source Sans 3) and palette (`portal.css`), the Account / Dashboard / Packages nav and the footer. `/` and `/admin` keep the neutral placeholder chrome in `src/app/(placeholder)/`. The `/portal` device counter (`2 / 2`) no longer wraps (`white-space: nowrap`), and a signed-in portal account gets an "Open your dashboard" link.

| URL (390×844 screenshots) | What it shows |
|---|---|
| `http://localhost:3000/dashboard?fixture=trial-exhausted` | **ILLUSTRATIVE FIXTURE DATA** banner. Status **Trial exhausted**, `0 min` / `0 MB`, **No active package**, devices `2 / 2`, trial ledger history (credit +1 hour, −40 min, −20 min), three DRAFT PLACEHOLDER COPY sections |
| `http://localhost:3000/dashboard?fixture=paid-active` | **ILLUSTRATIVE FIXTURE DATA** banner. Status **Active fixture package**, `225 min` (3 hours 45 min) / `1.25 GB`, package `Combined (illustrative fixture)` badged `ILLUSTRATIVE FIXTURE — NOT LIVE` with expiry in WAT (7 days from crediting), devices `2 / 2`, history with the test-stub payment ("No money collected (test stub, not a price)"), credits and debits |
| `http://localhost:3000/packages` | Top notice **ILLUSTRATIVE FIXTURES · NOT LIVE · NOT FOR SALE**, six fixture cards (duration, data allowance, validity, price "Price not set (awaiting Quadri's pricing decision, D9)") each with the `ILLUSTRATIVE FIXTURE — NOT LIVE` badge (above the name and next to the price), "Not live · not for sale · not an official Xcel Tech offer", and a disabled **Checkout closed (development build)** button with "Live payments are closed. No payment can be taken yet." |
| `http://localhost:3000/dashboard` | The signed-in portal customer's own account, or a "Sign in to see your balance" card linking to `/portal` |

Start with `npm run dev` (fixture viewer on by default). For a production-mode local run: `DEV_FIXTURE_VIEWER=1 OTP_DEV_STUB_EXPOSE_CODE=1 PORTAL_INSECURE_COOKIES=1 CUSTOMER_SESSION_SECRET=$(node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))') npm run start`. The two fixture accounts are created in the local database on first view of the fixture viewer (or `/api/dashboard?fixture=…`).

## 2. API

| Route | Behaviour |
|---|---|
| `GET /api/dashboard` | Signed-in customer (portal session cookie) -> dashboard JSON (`source: "customer"`). No session -> `200 {authenticated:false}` |
| `GET /api/dashboard?fixture=trial-exhausted` / `paid-active` | **LOCAL DEVELOPMENT FIXTURE VIEWER**: dashboard JSON with `source: "fixture"`, `fixture.label: "ILLUSTRATIVE FIXTURE DATA"`. Unknown key -> 404. Under NODE_ENV=production without `DEV_FIXTURE_VIEWER=1` -> 403 `fixture_viewer_disabled` |
| `GET /api/packages` | Catalogue JSON: `notice`, `livePaymentsEnabled:false`, `allPricesApproved`, and per package `durationLabel`, `dataAllowanceLabel`, `validityLabel`, `priceLabel`, `priceSource`, `priceSourceLabel`, `isOfficialOffer`, `isSellable`, `checkout {enabled:false}` |
| `POST /api/packages/checkout` | Always `403 {error:"live_payments_closed"}`. Touches no table |

Dashboard JSON fields: `status {code, headline, detail}` (`trial_exhausted`, `paid_active`, `free_trial`, `trial_eligible`, `new_customer`), `remainingMinutes`, `remainingDataMb` (decimal MB; `null` = not limited by the active allowance), their labels, `activePackage` (code, name, price-source badge, `expiresAt` + WAT label) or `null` with `packageExpiryLabel: "No active package"`, `devices {max:2, registered, counterLabel:"X / 2", list[slot,label,macAddress,status]}`, `transactions[]` (payments + `entitlement_ledger`, newest first, `fixtureLabel: "ILLUSTRATIVE FIXTURE"` on fixture rows), `placeholders[]` (network status, support contact, terms; `copyStatus: "DRAFT PLACEHOLDER COPY"`), `livePaymentsEnabled:false`, `liveAccessEnabled:false`.

Code: `src/customer/` (`dashboard.ts`, `packages.ts`, `fixtures.ts`, `handlers.ts`, `dev-fixtures.ts`, `format.ts`, `context.ts`); routes `src/app/api/dashboard/`, `src/app/api/packages/`; pages `src/app/(customer)/dashboard/page.tsx`, `src/app/(customer)/packages/page.tsx` (server-rendered from the same read models).

## 3. Rules and defaults (for Tope / Quadri to confirm)

- **Price source.** `APPROVED` only when `approval_status = 'approved'`, `is_sellable = true` and `price_minor` is set (the schema already refuses sellable rows that are not approved and priced). Fixture rows: `ILLUSTRATIVE FIXTURE — NOT LIVE`. Draft rows: `DRAFT — NOT APPROVED`. An illustrative price (e.g. ₦100 / ₦300 / ₦500 if ever put on a fixture row) is shown as "₦100 (illustrative, not a real price)" with the fixture badge; none is seeded. Official pricing is decision **D9** in `docs/ARCHITECTURE.md` (the job brief said D1/D2; D1/D2 in this repo are architecture sign-off and MVP scope).
- **Checkout** is disabled for every package, approved or not, until the billing / payment jobs (P2-DEV-05 / P2-DEV-06).
- **Fixture accounts** (`src/customer/fixtures.ts`) are fictional: `+234 000 999 0001` (trial exhausted) and `+234 000 999 0002` (paid fixture), locally administered MACs `02:f1:…`. `normalizePhone()` refuses these numbers, so nobody can sign in as a fixture. They are built idempotently through the real contract (`registerDevice`, `connectDevice`, `recordUsage`, `ingestPaymentWebhook` with a test-stub verifier), never by writing balances or `trial_status` by hand. The paid fixture uses the seeded `FIXTURE-COMBINED` package (6 hours + 2 GB, 7 days) and records 2 h 15 min + 750 MB of usage. If a long-lived dev database outlives the 7-day validity, the next view expires it through `expireEntitlement` and credits a fresh fixture package.
- **Nominal fixture amount.** `payment_transactions.amount_minor` must be > 0, but no price exists. The fixture test-stub charge carries a nominal 1 kobo placeholder (provider `test_stub`, mode `test`, no money moves). It is not a price and is never displayed: fixture and test-mode amounts show as "No money collected (test stub, not a price)".
- **Gating.** Fixture viewer + empty-catalogue auto-seed: on under `npm run dev`; under NODE_ENV=production only with `DEV_FIXTURE_VIEWER=1` (local runs, smoke).
- **Balances.** Remaining minutes / data are summed over active, in-validity entitlements as persisted. The usage engine (overlapping sessions, carry-over, validity sweeps) is P2-DEV-05. "Registered devices" shows registration status; live connection state needs the RADIUS job.
- **Units / time.** Data is decimal (1 MB = 1,000,000 bytes; 1 GB = 1,000 MB). Times are Africa/Lagos, labelled WAT.
- **Placeholders.** Network status (no AP / Omada / RADIUS telemetry yet), support contact (awaiting Bola's copy and Quadri's contact details), terms (awaiting Bola's copy and Quadri's sign-off).

## 4. Verification (all exit 0)

Run on the box, 2026-11-27 00:21 WAT (UTC+01:00), Node v24.22.1, from a clean tree with `.next/` and `.data/` removed. Full log: `/workspace/verif-p2dev04/verification-log.txt` (outside the repo).

| Command | Result |
|---|---|
| `npm run typecheck` | exit 0 |
| `npm test` | exit 0: 74 tests, 74 pass (28 P2-DEV-02 + 26 P2-DEV-03 + 20 P2-DEV-04) |
| `npm run db:validate` | exit 0: 20/20 tables, all SQL invariant checks ok, 6 fixture packages unpriced / not sellable |
| `npm run walkthrough:p2dev04` | exit 0: `ALL CHECKS PASSED` |
| `npm run build` | exit 0 |
| `npm run smoke` | exit 0: every route 200, rendered labels present, checkout 403, both walkthroughs over HTTP `ALL CHECKS PASSED` |
| brand kit | `sha256sum -c SHA256SUMS`: all 15 files OK |

### `npm test` (P2-DEV-04 suites)

```text
▶ P2-DEV-04 dashboard: trial-exhausted fixture account
  ✔ is labelled as ILLUSTRATIVE FIXTURE DATA from the fixture viewer (0.831942ms)
  ✔ shows trial exhausted with 0 minutes, 0 MB and no active package (0.110969ms)
  ✔ lists at most two registered devices with an unwrapped X / 2 counter (5.548906ms)
  ✔ has trial history from the ledger, every row marked ILLUSTRATIVE FIXTURE, and no payments (0.183935ms)
  ✔ includes the three DRAFT PLACEHOLDER COPY sections and keeps payments / access off (0.104475ms)
✔ P2-DEV-04 dashboard: trial-exhausted fixture account (3073.924124ms)
▶ P2-DEV-04 dashboard: paid fixture account
  ✔ shows an active ILLUSTRATIVE FIXTURE package with positive minutes and data (0.770766ms)
  ✔ has a valid expiry in the future, shown in WAT (0.168171ms)
  ✔ has two devices sharing the balance (0.07946ms)
  ✔ shows fixture transaction history: test-stub payment (no amount shown), credits and debits (0.551275ms)
  ✔ re-viewing is idempotent (no extra payments, ledger rows or device events) (45.757326ms)
  ✔ fixture phones cannot be used to sign in through the portal (0.389958ms)
✔ P2-DEV-04 dashboard: paid fixture account (1366.235502ms)
▶ P2-DEV-04 dashboard: signed-in customer and viewer gating
  ✔ shows a signed-in portal customer's own state (new customer, eligible for the first trial) (16.163783ms)
  ✔ returns authenticated:false without a session (0.465409ms)
  ✔ rejects unknown fixtures and disables the viewer under production without opt-in (0.595648ms)
✔ P2-DEV-04 dashboard: signed-in customer and viewer gating (1258.114205ms)
▶ P2-DEV-04 package catalogue
  ✔ lists the six seeded fixtures, every one non-sellable and badged ILLUSTRATIVE FIXTURE (6.009881ms)
  ✔ seeds the illustrative fixtures idempotently when the packages table is empty (local dev only) (1173.220845ms)
  ✔ an illustrative ₦100 / ₦300 / ₦500 tariff is never presented as an approved offer (0.811273ms)
  ✔ checkout is closed: POST /api/packages/checkout is refused and writes nothing (4.551701ms)
  ✔ formats durations, decimal data sizes and WAT times (0.263824ms)
✔ P2-DEV-04 package catalogue (2381.651517ms)
▶ P2-DEV-04 brand kit
  ✔ public/brand/xceltech still matches SHA256SUMS byte-for-byte (2.350573ms)
✔ P2-DEV-04 brand kit (2.645607ms)
```

```text
ℹ tests 74
ℹ suites 19
ℹ pass 74
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 8328.582175
```

### `npm run walkthrough:p2dev04` (in-process, fresh in-memory database)

```text
P2-DEV-04 walkthrough: Xcel Tech customer dashboard and package catalogue (local development)
started: 2026-11-26T23:22:02.443Z
target : in-process handlers, FRESH in-memory PGlite (10 migrations, no seed; packages=0)
[1] Package catalogue: GET /api/packages
  PASS  HTTP 200  (HTTP 200)
  PASS  illustrative fixtures seeded idempotently when empty (6 packages)  (count=6)
  PASS  top notice says ILLUSTRATIVE FIXTURES, not live
  PASS  every package is_sellable = false
  PASS  every package priceSource = illustrative_fixture with badge 'ILLUSTRATIVE FIXTURE — NOT LIVE'
  PASS  no package is presented as an official offer
  PASS  no naira price is shown (prices not approved, D9)
  PASS  checkout disabled on every package  (Checkout closed (development build))
        FIXTURE-STARTER       1 hour            Not data-limited  24 hours from activation [ILLUSTRATIVE FIXTURE — NOT LIVE] Price not set (awaiting Quadri's pricing decision, D9)
        FIXTURE-DAILY         3 hours           Not data-limited  24 hours from activation [ILLUSTRATIVE FIXTURE — NOT LIVE] Price not set (awaiting Quadri's pricing decision, D9)
        FIXTURE-EXTENDED      6 hours           Not data-limited  7 days from activation   [ILLUSTRATIVE FIXTURE — NOT LIVE] Price not set (awaiting Quadri's pricing decision, D9)
        FIXTURE-DATA-STARTER  Not time-limited  500 MB            7 days from activation   [ILLUSTRATIVE FIXTURE — NOT LIVE] Price not set (awaiting Quadri's pricing decision, D9)
        FIXTURE-DATA-PLUS     Not time-limited  1 GB              7 days from activation   [ILLUSTRATIVE FIXTURE — NOT LIVE] Price not set (awaiting Quadri's pricing decision, D9)
        FIXTURE-COMBINED      6 hours           2 GB              7 days from activation   [ILLUSTRATIVE FIXTURE — NOT LIVE] Price not set (awaiting Quadri's pricing decision, D9)
[2] Checkout is closed: POST /api/packages/checkout
  PASS  HTTP 403 live_payments_closed  (Live payments are closed. No payment can be taken yet: the billing engine and payment provider are later jobs (P2-DEV-05 / P2-DEV-06).)
  PASS  DB: no payment / webhook / ledger rows written  (entitlement_ledger=0 payment_transactions=0 payment_webhooks=0)
[3] Trial-exhausted fixture account: GET /api/dashboard?fixture=trial-exhausted
  PASS  HTTP 200, labelled ILLUSTRATIVE FIXTURE DATA
  PASS  status Trial exhausted (trial_status payment_required)
  PASS  remainingMinutes === 0 and remainingDataMb === 0  (0 min / 0 MB)
  PASS  No active package
  PASS  2 registered devices (<= 2), counter '2 / 2'
  PASS  history: trial credit + 2 time debits, all ILLUSTRATIVE FIXTURE
  PASS  DRAFT PLACEHOLDER COPY: network status, support contact, terms
        [ILLUSTRATIVE FIXTURE DATA] Trial exhausted: 0 min / 0 MB; No active package
        devices 2 / 2: 1:Phone (fixture)@02:f1:00:00:00:a1, 2:Laptop (fixture)@02:f1:00:00:00:a2
        - 27 Nov 2026, 00:22 WAT  Connected time used  −20 min            ILLUSTRATIVE FIXTURE 
        - 27 Nov 2026, 00:22 WAT  Connected time used  −40 min            ILLUSTRATIVE FIXTURE 
        - 27 Nov 2026, 00:22 WAT  Allowance credited   +1 hour            ILLUSTRATIVE FIXTURE 
[4] Paid fixture account: GET /api/dashboard?fixture=paid-active
  PASS  HTTP 200, labelled ILLUSTRATIVE FIXTURE DATA
  PASS  status Active fixture package (trial_status paid_access)
  PASS  positive remaining minutes and data (225 min, 1250 MB)  (3 hours 45 min / 1.25 GB)
  PASS  expiry in the future, within 7 days, shown in WAT  (4 Dec 2026, 00:22 WAT)
  PASS  active package badged ILLUSTRATIVE FIXTURE  (Combined (illustrative fixture))
  PASS  2 registered devices sharing the balance
  PASS  history has 1 test-stub payment, amount NOT shown as a price
  PASS  every history row ILLUSTRATIVE FIXTURE
        [ILLUSTRATIVE FIXTURE DATA] Active fixture package: 3 hours 45 min / 1.25 GB; Expires 4 Dec 2026, 00:22 WAT
        devices 2 / 2: 1:Phone (fixture)@02:f1:00:00:00:b1, 2:Tablet (fixture)@02:f1:00:00:00:b2
        - 27 Nov 2026, 00:22 WAT  Data used            −750 MB            ILLUSTRATIVE FIXTURE 
        - 27 Nov 2026, 00:22 WAT  Connected time used  −2 hours 15 min    ILLUSTRATIVE FIXTURE 
        - 27 Nov 2026, 00:22 WAT  Payment success                         ILLUSTRATIVE FIXTURE · No money collected (test stub, not a price)
        - 27 Nov 2026, 00:22 WAT  Allowance credited   +6 hours, +2 GB    ILLUSTRATIVE FIXTURE 
        - 27 Nov 2026, 00:22 WAT  Connected time used  −20 min            ILLUSTRATIVE FIXTURE 
        - 27 Nov 2026, 00:22 WAT  Connected time used  −40 min            ILLUSTRATIVE FIXTURE 
        - 27 Nov 2026, 00:22 WAT  Allowance credited   +1 hour            ILLUSTRATIVE FIXTURE 
[5] Re-viewing fixtures is idempotent
  PASS  DB: no new payment / webhook / ledger rows  (entitlement_ledger=9 payment_transactions=1 payment_webhooks=1)
[6] Signed-in portal customer: register -> verify OTP (dev stub) -> GET /api/dashboard
  PASS  signed out: HTTP 200 authenticated:false
  PASS  OTP issued by dev stub (no SMS)
  PASS  verified, session cookie set  (+234 800 442 5322)
  PASS  own account (source customer, not fixture)
  PASS  status: Eligible for first 60-minute free trial
  PASS  0 / 2 devices, no active package
[7] Brand kit unchanged (public/brand/xceltech/SHA256SUMS)
  PASS  15 files match byte-for-byte
result: ALL CHECKS PASSED
exit_code=0
```

### `npm run smoke` (next start, throwaway PGlite directory)

```text
GET / -> 200
GET /portal -> 200
GET /dashboard -> 200
GET /dashboard?fixture=trial-exhausted -> 200
GET /dashboard?fixture=paid-active -> 200
GET /packages -> 200
GET /admin -> 200
GET /api/health -> 200
GET /api/portal/status -> 200
GET /api/dashboard -> 200
GET /api/dashboard?fixture=trial-exhausted -> 200
GET /api/dashboard?fixture=paid-active -> 200
GET /api/packages -> 200
GET /brand/xceltech/logo/lockup-horizontal-full-colour.svg -> 200
HTML /packages has 'ILLUSTRATIVE FIXTURE — NOT LIVE' x24
HTML /packages has 'ILLUSTRATIVE FIXTURES · NOT LIVE · NOT FOR SALE' x2
HTML /packages has 'Checkout closed (development build)' x12
HTML /packages has 'Live payments are closed' x14
HTML /dashboard?fixture=trial-exhausted has 'ILLUSTRATIVE FIXTURE DATA' x4
HTML /dashboard?fixture=trial-exhausted has 'Trial exhausted' x4
HTML /dashboard?fixture=trial-exhausted has 'DRAFT PLACEHOLDER COPY' x6
HTML /dashboard?fixture=trial-exhausted has 'LOCAL DEVELOPMENT FIXTURE VIEWER' x2
HTML /dashboard?fixture=paid-active has 'Active fixture package' x2
HTML /dashboard?fixture=paid-active has 'ILLUSTRATIVE FIXTURE — NOT LIVE' x2
POST /api/packages/checkout -> 403 (expect 403 live_payments_closed)
```

```text
--- dashboard + package catalogue walkthrough over HTTP ---
P2-DEV-04 walkthrough: Xcel Tech customer dashboard and package catalogue (local development)
started: 2026-11-26T23:22:12.173Z
target : http://localhost:3000 (real HTTP)

[1] Package catalogue: GET /api/packages
  PASS  HTTP 200  (HTTP 200)
  PASS  illustrative fixtures seeded idempotently when empty (6 packages)  (count=6)
  PASS  top notice says ILLUSTRATIVE FIXTURES, not live
  PASS  every package is_sellable = false
  PASS  every package priceSource = illustrative_fixture with badge 'ILLUSTRATIVE FIXTURE — NOT LIVE'
  PASS  no package is presented as an official offer
  PASS  no naira price is shown (prices not approved, D9)
  PASS  checkout disabled on every package  (Checkout closed (development build))
        FIXTURE-STARTER       1 hour            Not data-limited  24 hours from activation [ILLUSTRATIVE FIXTURE — NOT LIVE] Price not set (awaiting Quadri's pricing decision, D9)
        FIXTURE-DAILY         3 hours           Not data-limited  24 hours from activation [ILLUSTRATIVE FIXTURE — NOT LIVE] Price not set (awaiting Quadri's pricing decision, D9)
        FIXTURE-EXTENDED      6 hours           Not data-limited  7 days from activation   [ILLUSTRATIVE FIXTURE — NOT LIVE] Price not set (awaiting Quadri's pricing decision, D9)
        FIXTURE-DATA-STARTER  Not time-limited  500 MB            7 days from activation   [ILLUSTRATIVE FIXTURE — NOT LIVE] Price not set (awaiting Quadri's pricing decision, D9)
        FIXTURE-DATA-PLUS     Not time-limited  1 GB              7 days from activation   [ILLUSTRATIVE FIXTURE — NOT LIVE] Price not set (awaiting Quadri's pricing decision, D9)
        FIXTURE-COMBINED      6 hours           2 GB              7 days from activation   [ILLUSTRATIVE FIXTURE — NOT LIVE] Price not set (awaiting Quadri's pricing decision, D9)

[2] Checkout is closed: POST /api/packages/checkout
  PASS  HTTP 403 live_payments_closed  (Live payments are closed. No payment can be taken yet: the billing engine and payment provider are later jobs (P2-DEV-05 / P2-DEV-06).)

[3] Trial-exhausted fixture account: GET /api/dashboard?fixture=trial-exhausted
  PASS  HTTP 200, labelled ILLUSTRATIVE FIXTURE DATA
  PASS  status Trial exhausted (trial_status payment_required)
  PASS  remainingMinutes === 0 and remainingDataMb === 0  (0 min / 0 MB)
  PASS  No active package
  PASS  2 registered devices (<= 2), counter '2 / 2'
  PASS  history: trial credit + 2 time debits, all ILLUSTRATIVE FIXTURE
  PASS  DRAFT PLACEHOLDER COPY: network status, support contact, terms
        [ILLUSTRATIVE FIXTURE DATA] Trial exhausted: 0 min / 0 MB; No active package
        devices 2 / 2: 1:Phone (fixture)@02:f1:00:00:00:a1, 2:Laptop (fixture)@02:f1:00:00:00:a2
        - 27 Nov 2026, 00:22 WAT  Connected time used  −20 min            ILLUSTRATIVE FIXTURE 
        - 27 Nov 2026, 00:22 WAT  Connected time used  −40 min            ILLUSTRATIVE FIXTURE 
        - 27 Nov 2026, 00:22 WAT  Allowance credited   +1 hour            ILLUSTRATIVE FIXTURE 

[4] Paid fixture account: GET /api/dashboard?fixture=paid-active
  PASS  HTTP 200, labelled ILLUSTRATIVE FIXTURE DATA
  PASS  status Active fixture package (trial_status paid_access)
  PASS  positive remaining minutes and data (225 min, 1250 MB)  (3 hours 45 min / 1.25 GB)
  PASS  expiry in the future, within 7 days, shown in WAT  (4 Dec 2026, 00:22 WAT)
  PASS  active package badged ILLUSTRATIVE FIXTURE  (Combined (illustrative fixture))
  PASS  2 registered devices sharing the balance
  PASS  history has 1 test-stub payment, amount NOT shown as a price
  PASS  every history row ILLUSTRATIVE FIXTURE
        [ILLUSTRATIVE FIXTURE DATA] Active fixture package: 3 hours 45 min / 1.25 GB; Expires 4 Dec 2026, 00:22 WAT
        devices 2 / 2: 1:Phone (fixture)@02:f1:00:00:00:b1, 2:Tablet (fixture)@02:f1:00:00:00:b2
        - 27 Nov 2026, 00:22 WAT  Data used            −750 MB            ILLUSTRATIVE FIXTURE 
        - 27 Nov 2026, 00:22 WAT  Connected time used  −2 hours 15 min    ILLUSTRATIVE FIXTURE 
        - 27 Nov 2026, 00:22 WAT  Payment success                         ILLUSTRATIVE FIXTURE · No money collected (test stub, not a price)
        - 27 Nov 2026, 00:22 WAT  Allowance credited   +6 hours, +2 GB    ILLUSTRATIVE FIXTURE 
        - 27 Nov 2026, 00:22 WAT  Connected time used  −20 min            ILLUSTRATIVE FIXTURE 
        - 27 Nov 2026, 00:22 WAT  Connected time used  −40 min            ILLUSTRATIVE FIXTURE 
        - 27 Nov 2026, 00:22 WAT  Allowance credited   +1 hour            ILLUSTRATIVE FIXTURE 

[5] Re-viewing fixtures is idempotent
  PASS  second view returns the same balance

[6] Signed-in portal customer: register -> verify OTP (dev stub) -> GET /api/dashboard
  PASS  signed out: HTTP 200 authenticated:false
  PASS  OTP issued by dev stub (no SMS)
  PASS  verified, session cookie set  (+234 800 173 5332)
  PASS  own account (source customer, not fixture)
  PASS  status: Eligible for first 60-minute free trial
  PASS  0 / 2 devices, no active package

[7] Rendered HTML labels (server-rendered pages)
  PASS  /packages: 6 cards, each with the badge (>= 2 per card)  (cards=6 badges=24)
  PASS  /packages: 'Checkout closed (development build)' and 'Live payments are closed'
  PASS  /packages: no naira symbol rendered
  PASS  /dashboard?fixture=trial-exhausted: ILLUSTRATIVE FIXTURE DATA + Trial exhausted + DRAFT PLACEHOLDER COPY
  PASS  /dashboard?fixture=paid-active: Active fixture package + badge + WAT expiry

[8] Brand kit unchanged (public/brand/xceltech/SHA256SUMS)
  PASS  15 files match byte-for-byte

result: ALL CHECKS PASSED
```

### `npm run build` routes

```text
Route (app)
┌ ○ /
├ ○ /_not-found
├ ○ /admin
├ ƒ /api/dashboard
├ ƒ /api/health
├ ƒ /api/packages
├ ƒ /api/packages/checkout
├ ƒ /api/portal/devices
├ ƒ /api/portal/register
├ ƒ /api/portal/session
├ ƒ /api/portal/status
├ ƒ /api/portal/verify-otp
├ ƒ /dashboard
├ ƒ /packages
└ ○ /portal
```

## 5. Not in this job

Billing / trial entitlement engine (P2-DEV-05), Paystack test mode and any checkout (P2-DEV-06), admin dashboard (P2-DEV-07), RADIUS / Omada / live device connection state, real network status, real support contact and terms, official packages and prices (D9), any deployment or public URL.
