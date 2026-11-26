# Customer portal: registration, OTP and two-device limit (P2-DEV-03)

- Job: P2-DEV-03 only. Local development. Not deployed, no public URL, no SMS provider, no payments, no live internet authorisation, no RADIUS, no changes to the Dell or the home network.
- Builds on the P2-DEV-02 contract in `src/db/` (no new tables, no migration changes: still the 20 Version 1.1 tables).
- Branding: Tola's Xcel Tech Signet kit (`/workspace/brand/xceltech/`). The files the portal uses are copied **unchanged** into `public/brand/xceltech/` and checked byte-for-byte by `public/brand/xceltech/SHA256SUMS` and `npm test`.
- Copy: every customer-facing sentence that is not a plain form label is marked **[Draft placeholder copy]** on screen until Bola's portal copy is signed off.

## 1. Flow on `/portal`

| Step | Screen | API | Database |
|---|---|---|---|
| 0 | Dev bar ("LOCAL DEVELOPMENT BUILD · No SMS is sent · No internet access is switched on"), Xcel Tech header (full-colour horizontal lockup on ivory, gold rule), draft welcome text | `GET /api/portal/status` (signed out) | none |
| 1 | Phone number | `POST /api/portal/register` `{ phone }` | `phone_verifications` row (`pending`, hashed code, `provider='dev_stub'`) |
| 2 | 6-digit code. A dark **DEV STUB OTP** box shows the code (dev only) | `POST /api/portal/verify-otp` `{ phone, code }` | row -> `verified`; `customers` row created (or the existing one signed in); `audit_logs` `portal.account_created` / `portal.signed_in`; session cookie set |
| 3 | Account card, **trial-eligibility** panel, devices `0 / 2` | `GET /api/portal/status` | read only |
| 4 | Add device 1, device 2 -> `2 / 2 devices registered` | `POST /api/portal/devices` `{ macAddress, label? }` -> 201 | `registered_devices` (slots 1, 2), `device_events` `registered` |
| 5 | Add device 3 -> inline alert **"Maximum 2 devices reached"** and "Third device rejected (limit 2)" in Device activity | same -> **409** `device_limit_reached` | `device_events` `third_device_rejected` with the observed MAC and the two active device ids; no device row |
| - | Sign out (restart walkthrough) | `DELETE /api/portal/session` | none (cookie cleared) |

The trial panel reads `customers.trial_status` through `getCustomerTrialState()` (`src/portal/trial-eligibility.ts`). A new verified customer is `new_customer`: **eligible for the first 60-minute trial**, which (per the spec and the P2-DEV-02 contract) starts on the first verified *connection* (`connectDevice`, wired to RADIUS in a later job), not on registration. Registering devices never issues or starts a trial; the panel states that no internet access is switched on in this build. All five trial states have display text.

## 2. API routes (`src/app/api/portal/*` -> `src/portal/handlers.ts`)

The route files are one-liners; the handlers take a standard `Request` and a `PortalContext` and return a standard `Response`, so tests and the walkthrough script run exactly the production code.

| Route | Success | Refusals |
|---|---|---|
| `POST /api/portal/register` | 200 `{ phoneE164, phoneDisplay, verificationId, expiresAt, otpProvider, isDevStub, devStubCode? }` | 400 `invalid_body` / `invalid_phone`; 429 `resend_cooldown` (`retryAfterSeconds`); 503 `otp_provider_not_configured` |
| `POST /api/portal/verify-otp` | 200 `{ newAccount, authenticated, customer, devices, trial, recentDeviceEvents, … }` + `Set-Cookie` | 400 `invalid_code` (`attemptsRemaining`); 404 `no_pending_code`; 410 `code_expired`; 429 `too_many_attempts`; 403 `account_unavailable` |
| `GET /api/portal/status` | 200 `{ authenticated:false }` or the signed-in state above | none |
| `POST /api/portal/devices` | 201 `{ device, state }` | 401 `not_signed_in`; 400 `invalid_mac`; **409 `device_limit_reached`**; 409 `mac_already_registered`; 403 `phone_not_verified` |
| `DELETE /api/portal/session` | 200, cookie cleared | none |

Every response is `cache-control: no-store`. The session cookie `xt_portal_session` is `HttpOnly; SameSite=Lax` (+ `Secure` under production unless `PORTAL_INSECURE_COOKIES=1`), value `customerId.expiry.HMAC-SHA256`, 24 h. Secret: `CUSTOMER_SESSION_SECRET` (required under production; a random per-process secret in dev, so a dev restart signs everyone out).

## 3. OTP: provider-independent interface + development stub (`src/otp/`)

- `OtpProvider` (`provider.ts`): `{ name, isDevStub, sendOtp({ phoneE164, code, expiresAt, verificationId }) -> { provider, providerMessageId, devStubCode? } }`. A provider only **delivers** a code.
- Generation, hashing, expiry, attempt limits and verification are provider-independent and DB-backed (`service.ts`, `requestOtp` / `verifyOtp` on `phone_verifications`). Only a salted SHA-256 hash is stored (salt = row id); comparison is constant-time. Swapping in an approved provider later means one new `OtpProvider` class and one branch in `createOtpProvider()`; nothing in the database changes. (If the chosen provider insists on its own hosted verification, `verifyOtp` can dispatch to it then.)
- `DevStubOtpProvider` (`dev-stub.ts`): makes **no network call and sends no SMS**. It logs `[otp:dev_stub] NO SMS SENT. code for +234800***0001 is 123456 …` (masked phone) and returns `devStubCode` only when allowed.
- Selection (`index.ts`, `createOtpProvider`): `OTP_PROVIDER` blank or `dev_stub` -> stub; any other value is refused (no provider is approved: spend gate). Under `NODE_ENV=production` the stub is refused unless `OTP_DEV_STUB_EXPOSE_CODE=1` (local production-mode runs and `npm run smoke` only), so a production build can never silently "send" codes nobody receives.
- No provider secrets exist in the repo. `.env.example` has blank names only.

## 4. Rules and defaults (Quadri can revise any of these)

| Rule | Default in this build | Where |
|---|---|---|
| One verified mobile number per account | `customers.phone_e164` is UNIQUE and is the account identity. Verifying a number that already has an account signs in to that account; it never creates a second one. The portal offers no "change number" flow | DB (0002) + `verifyOtp` |
| Phone formats | Nigerian `0XXXXXXXXXX`, `234…`, `+234…`, `00234…` -> `+234` + 10 digits starting 7/8/9. Other countries accepted only as `+` E.164 (8–15 digits). Spaces, dashes, dots, brackets ignored | `src/portal/phone.ts` |
| OTP | 6 digits, 10-minute expiry, 5 wrong attempts then the code is `failed`, 30 s resend cooldown, a new code expires the previous one, a used code cannot be reused | `DEFAULT_OTP_POLICY` in `src/otp/service.ts` |
| No account until verified | The `customers` row is created only after a correct code | `verifyOtp` |
| Suspended / closed accounts | Correct code is consumed but sign-in is refused (403) | `verifyOtp` |
| Max devices | 2 ACTIVE devices per account sharing one balance (`MAX_ACTIVE_DEVICES`); DB trigger + slot index are the backstop | `src/db/devices.ts`, 0003 |
| Third device | Refused (HTTP 409, "Maximum 2 devices reached…") and logged as `device_events.event_type = 'third_device_rejected'` (the value allowed by the 0003 CHECK constraint) with `observed_mac` and `details.active_device_ids` | `registerDevice` |
| MAC already active on any account | Refused (409 `mac_already_registered`) | `registerDevice` |
| Device MAC source | **Dev only:** the page pre-fills a random locally-administered test MAC (`02:…`). On the live network the access point / controller supplies the MAC (later job; firmware behaviour not verified here) | `src/portal/mac.ts`, page |

## 5. Device replacement hook for MAC randomisation (D5): NOT ACTIVATED

Phones and laptops may present a new private MAC, so an existing device can look like a third device. The schema already models replacement (`registered_devices.status='replaced'`, `replaced_by_device_id`; `device_events` `replacement_requested` / `replaced`).

`src/portal/device-replacement.ts` defines the hook: `DeviceReplacementRequest`, a `DeviceReplacementPolicy` interface, `DEVICE_REPLACEMENT_POLICY = null`, and `replaceDevice()`, which returns `{ ok:false, reason:"replacement_policy_not_approved", decision:"D5" }` and changes nothing. **No replacement policy is enacted** (who may replace, how often, whether an admin must approve) until Quadri approves one. The portal shows no "replace device" button; a rejected attempt is only logged, which is the evidence an approved policy would act on. The header comment lists the steps to activate it. `removeDevice()` from P2-DEV-02 still exists for later admin use and is not exposed in the portal.

## 6. Persistence

`src/portal/context.ts` keeps ONE database handle per server process (on `globalThis`, so dev hot reloads reuse it) and applies migrations on first use. Default: PGlite on disk at `.data/pglite` (git-ignored, `PGLITE_DATA_DIR` to override); `DATABASE_URL` -> local PostgreSQL. State survives requests and server restarts (verified, see `VERIFICATION-P2-DEV-03.md`). PGlite is single-process: stop the server before `npm run db:*` commands. `next.config.ts` keeps `@electric-sql/pglite` and `pg` as server externals (PGlite moved to `dependencies` because the server now uses it at runtime).

## 7. Brand use

| Item | From the kit |
|---|---|
| Header logo | `logo/lockup-horizontal-full-colour.svg` (primary unit, on ivory, 168 px wide: above the 120 px minimum) |
| Favicons | `favicon/favicon.ico`, `favicon-32.png`, `favicon-180.png` (Apple touch) |
| Fonts | Cinzel Bold (short display lines: page title, trial minutes), Source Sans 3 Regular/Medium/Semibold/Bold (body and UI), OFL texts copied alongside |
| Colours | Oxblood `#6E1A28` (CTA fill, headings, trial panel ground), Gold `#C6A35A` (header rule, accents on oxblood/ink only, never text on light grounds), Ivory `#F3EBE1`, Ink `#1A1210` (body text, dev bar), Paper `#FAF6F1` (page ground). No green, no navy |
| Owner line | "Xcel Tech, owned and run by Excel Palace Global Concept." (footer) |

Also copied but not yet referenced: `lockup-horizontal-full-colour-512.png`, `lockup-horizontal-reversed-oxblood.svg`, `mark-full-colour.svg` (for later screens). The old placeholder header now lives only on the developer placeholder screens (`src/app/(placeholder)/layout.tsx`); URLs are unchanged.

## 8. Capturing the 390×844 screenshots (manual; no browser automation in this job)

```bash
cd /workspace/xcel-tech-neighbourhood-internet
rm -rf .data            # optional: start from an empty local database (server must be stopped)
npm run dev             # http://localhost:3000
```

In a browser with device emulation at **390×844** (e.g. Chrome DevTools > Toggle device toolbar > Responsive 390 × 844), open `http://localhost:3000/portal`:

1. **Registration**: the phone step. Type `0800 000 0001` (fictional). Screenshot `01-registration.png` (optionally after typing).
2. Tap **Send code**. **OTP verification**: the dark "DEV STUB OTP: no SMS was sent" box shows the code. Type it into the code field. Screenshot `02-otp-verification.png`.
3. Tap **Verify number**. Account card + trial panel ("Eligible for your first 60-minute free trial", 60 minutes) + "0 / 2". Optional screenshot `03-verified-trial.png`.
4. Optionally type "My phone" as the name; tap **Add device 1**. Type "Laptop"; tap **Add device 2**. The count shows **2 / 2 devices registered**, both slots filled. Screenshot `04-two-devices.png` (scroll so the devices card is visible; a full-page capture is fine).
5. Type "Tablet"; tap **Add device 3**. The inline alert **"Maximum 2 devices reached"** appears under the button, and Device activity shows "Third device rejected (limit 2)". Screenshot `05-third-device-rejected.png` (full page, or scrolled to the alert and activity log).

Save into `/workspace/verif-p2dev03/` (or `docs/screenshots/p2-dev-03/`). To repeat: tap **Sign out (restart walkthrough)** and use a different number, or stop the server and `rm -rf .data`. The 30 s cooldown only applies when you request another code for the same number ("Send a new code").

## 9. Not in this job

Package catalogue / dashboard (P2-DEV-04), entitlement engine (P2-DEV-05), Paystack (P2-DEV-06), admin (P2-DEV-07), RADIUS / Omada / CoA (P2-DEV-08+), a real SMS provider (spend gate), a device-replacement policy (D5), rate limiting per IP beyond the per-number cooldown (needs the deployment design), and any public URL.
