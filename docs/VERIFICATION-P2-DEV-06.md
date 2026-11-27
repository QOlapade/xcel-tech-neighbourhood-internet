# P2-DEV-06 — Payment management service and Paystack test mode

Status: built and verified locally on branch `feat/p2-dev-06-payments` (off `main` `87ce1dd`). **Test mode only. The live-payments gate is closed.** Nothing deployed, no public URL, no Paystack signup, no keys committed, no spend, no RADIUS / Omada / Dell / network change.

Schema: **zero new migrations**. Still 20/20 tables and 10 migrations. The P2-DEV-02 tables already cover the flow: `payment_transactions` (unique reference, server-copied amount/currency, `verified_*` columns, success-requires-verification CHECK, immutable once settled), `payment_webhooks` (every delivery stored, at most one `credited` row per idempotency key), `entitlements` / `entitlement_ledger` (one credit per payment) and `audit_logs`. Checkout metadata (checkout URL, access code, callback URL) is recorded in the `payment.initialized` audit row.

## Architecture

```
browser ──POST /api/payments/initialize {packageId}──▶ PaymentService.initializePayment
                                                        ├─ packages row: approved + sellable + price_minor > 0 + NGN, else package_not_sellable
                                                        ├─ createPayment(): pending payment_transactions row, amount/currency copied from the package
                                                        ├─ provider.initializeTransaction() ─▶ checkoutUrl (+ access code)
                                                        └─ audit payment.initialized
browser ──▶ checkout (Paystack test page, or the local double's URL = the callback route)
browser ◀── GET /api/payments/callback?reference=… ── READ-ONLY status (never settles, credits or authorises)
provider ──POST /api/payments/webhook (raw body + x-paystack-signature)──▶ PaymentService.handleWebhook
                                                        ├─ 1. HMAC-SHA512(raw body) vs header, constant time. Bad → 401, audit
                                                        │     payment.webhook_invalid_signature, body NOT parsed (only its SHA-256 is stored)
                                                        ├─ 2. parse; unknown reference → 200 no_matching_transaction
                                                        ├─ 3. already settled → 200 duplicate_already_settled (no re-verify, no credit)
                                                        ├─ 4. provider.verifyTransaction(reference) ON THE SERVER (webhook body values never trusted)
                                                        ├─ 5. ingestPaymentWebhook (src/db/payments.ts), one transaction with the payment row locked:
                                                        │     reference → status → currency → exact amount must match the payment row, else
                                                        │     rejected_verification + specific audit row; success → payment success + paid
                                                        │     entitlement + ledger credit + webhook 'credited' + trial status sync (never a trial)
                                                        └─ 6. only after the credit commits: accessHook.authoriseAccess() (no-op stub, audited)
```

| File | Role |
|---|---|
| `src/payments/config.ts` | Env parsing; hard live-key refusal (`live_payments_closed`); default `local_test_double` |
| `src/payments/provider.ts` | `PaymentProvider` interface (`providerName`, `mode: 'test'`, `initializeTransaction`, `verifyWebhookSignature`, `verifyTransaction`) |
| `src/payments/signature.ts` | `computeWebhookSignature` / `checkWebhookSignature` (HMAC-SHA512, `timingSafeEqual`, missing / malformed / mismatch reasons) |
| `src/payments/local-test-double.ts` | `LocalTestDoublePaymentProvider`: zero network, deterministic URLs/access codes, per-process random local signing secret, `simulate()` success / failed / abandoned / pending / amount low / amount high / currency / reference mismatch |
| `src/payments/paystack-test.ts` | `PaystackTestModeProvider`: `POST /transaction/initialize`, `GET /transaction/verify/:reference`, Bearer `sk_test_` only, refuses a verify response whose `domain` is not `test`, injectable `fetch`, 15 s timeout |
| `src/payments/access-hook.ts` | `AccessAuthorisationHook` + `NoopLoggedAccessHook` (see below) |
| `src/payments/service.ts` | `PaymentService`: `initializePayment`, `handleWebhook`, `handleCallbackRedirect`, `getPaymentStatus` |
| `src/payments/handlers.ts`, `context.ts` | Framework-free HTTP handlers and the process-wide service for Next.js |
| `src/app/api/payments/{initialize,webhook,callback,[reference]}/route.ts` | One-line Next.js routes |
| `src/db/payments.ts` (changed) | `verificationRejection()` (ordered reasons), specific mismatch audit rows, `recordUnverifiedWebhook()` |
| `src/customer/packages.ts` (changed) | Closed-checkout notice text only; `/packages` still unpriced and non-sellable |

### HTTP routes

| Route | Auth | Result |
|---|---|---|
| `POST /api/payments/initialize` | customer session cookie | 201 `{paymentId, reference, checkoutUrl, accessCode, amountMinor, currency, provider, mode:'test'}`; 401 signed out; 400 `caller_amount_rejected` if the body has `amount`/`amountMinor`/`currency`/`price`…; 403 `package_not_sellable`; 403 `live_payments_closed` if a live key is configured; 400 `callback_url_rejected` for a foreign callback URL |
| `POST /api/payments/webhook` | HMAC-SHA512 `x-paystack-signature` | 401 `invalid_webhook_signature`; 200 `credited` / `duplicate_already_settled` / `rejected_verification` / `no_matching_transaction`; 502 if provider verification errors (provider retries) |
| `GET /api/payments/callback?reference=` (or Paystack's `trxref`) | none (read-only) | 200 status view with `verifiedByServer`, `source: 'browser_redirect_read_only'`; 404 unknown |
| `GET /api/payments/[reference]` | owner session | 200 status view; 401 signed out; 404 not the owner / unknown |
| `POST /api/packages/checkout` | — | unchanged: always 403 `live_payments_closed` |

## Environment variables (names only in `.env.example`; values never committed)

| Variable | Meaning |
|---|---|
| `PAYMENT_PROVIDER` | blank → `local_test_double` unless an `sk_test_` key is set (then `paystack_test`); `local_test_double`; `paystack_test`. Anything with `live`, or `paystack`, → `live_payments_closed`; anything else → `payment_config_invalid` |
| `PAYSTACK_SECRET_KEY` | `sk_test_…` only. `sk_live_…` or any non-`sk_test_` value → `live_payments_closed` (even with the local double selected) |
| `PAYSTACK_PUBLIC_KEY` | `pk_test_…` only (not used by the server flow; validated so a live key cannot sit in the env) |
| `PAYSTACK_WEBHOOK_SECRET` | optional; blank → `PAYSTACK_SECRET_KEY` (Paystack signs webhooks with the secret key). `sk_test_…` only |
| `PAYMENT_CALLBACK_BASE_URL` | optional origin, e.g. `http://localhost:3000` → callback `<origin>/api/payments/callback`; also the prefix of the local double's checkout URL |
| `PAYSTACK_API_BASE_URL` | optional, default `https://api.paystack.co`; must be `https://` |

`PAYSTACK_CALLBACK_URL` (P2-DEV-01 placeholder name) was replaced by `PAYMENT_CALLBACK_BASE_URL`. No payment variable is `NEXT_PUBLIC_*`, and no client component imports `src/payments` (tested).

## Safety invariants and where they are enforced

| Invariant | Enforcement | Evidence |
|---|---|---|
| Amount and currency only from the DB package row | `initializePayment` refuses caller price keys; `createPayment` copies `price_minor`/`currency`; DB trigger fixes them after insert | T-07, T-13, walkthrough §1 |
| Only approved, sellable, priced NGN packages | `isSellable()` + schema `packages_only_approved_priced_sellable` | T-13, walkthrough §1, smoke |
| Signature before anything else | `handleWebhook` step 1; invalid body is never parsed | T-09 (`verifyCalls = 0`), walkthrough §3, smoke |
| Independent server verification of status, reference, currency, exact amount | `verifyTransaction` + `verificationRejection()` inside the locked transaction; CHECK `payment_transactions_success_requires_verification` | T-06…T-12, T-17 |
| Credit exactly once | settled pre-check + `FOR UPDATE` + unique `payment_webhooks_single_credit` + one-credit-per-payment ledger guard | T-08, T-16, walkthrough §8 |
| Failed / abandoned / mismatched / invalid never grant access | rejected paths never insert an entitlement nor call the hook | T-06, T-07, T-09…T-12 |
| Browser redirect never credits | callback / status routes are SELECT-only | T-14, walkthrough §2, smoke |
| A payment never issues a trial | ledger path issues none; service counts `trial_cycles` before/after (`trialsIssuedByPayment`, audited as `payment.invariant_violation` if ever ≠ 0) | T-05, walkthrough §9 |
| Live keys refused | `loadPaymentConfig`, `PaystackTestModeProvider` constructor (secret and webhook secret), live `domain` in verify | T-01…T-04, T-15, T-18, walkthrough §11 |
| Secrets never in the frontend or repo | server-only modules; `.env.example` blank; bundle scan | T-19, T-20, smoke `.next/static` scan |
| Zero network in tests / walkthrough | `globalThis.fetch` trapped; Paystack adapter uses injected mock fetch | whole test file, walkthrough |

Mismatch policy (default, see decisions): a confirmed `failed` / `abandoned` settles the payment as such. An amount, currency or reference mismatch, or a still-pending provider status, leaves the payment `pending` and writes `payment.verification_rejected` plus a specific row (`payment.amount_mismatch`, `payment.currency_mismatch`, `payment.reference_mismatch`, `payment.verification_pending`) for reconciliation (P2-DEV-07). It can never be credited: every later delivery is re-verified with the provider and must match exactly.

## Access hook (`authoriseAccess`) for P2-DEV-08

```ts
interface AccessAuthorisationHook {
  authoriseAccess(event: { customerId; paymentId; entitlementId; reference; packageId; reason: "payment_verified_and_credited" }):
    Promise<{ authorised: false; mode: "stub_noop"; reason: "radius_integration_not_built_p2_dev_08" } | { authorised: boolean; mode: "radius"; reason: string }>;
}
```

Called once, only after a verified credit has committed. The default `NoopLoggedAccessHook` writes `audit_logs` `access.authorise_hook_noop` (actor `system`, entity = customer) and returns `authorised: false`. No internet access is switched on, and nothing talks to FreeRADIUS or Omada. If a future hook throws, the credit stays committed and `access.authorise_hook_failed` is audited for reconciliation. P2-DEV-08 supplies a RADIUS implementation of the same interface via `new PaymentService({ ..., accessHook })`.

## Test traceability (`tests/payments-p2-dev-06.test.ts`, 24 tests, all passing)

| ID | Required case | Test name |
|---|---|---|
| T-01 | Default zero-network double | defaults to the zero-network local test double when no key is configured |
| T-02 | Test-mode selection | selects Paystack test mode only for an sk_test_ key |
| T-03 | `sk_live_` refusal (config) | refuses sk_live_ / pk_live_ keys and live provider names with live_payments_closed |
| T-04 | `sk_live_` refusal (adapter + webhook secret) | the Paystack adapter refuses live / non-test keys for API calls AND webhook verification |
| T-04b | Unique references | references are unique, prefixed XCEL-TEST- and cryptographically random |
| T-05 | Success / no trial / hook | happy path: DB-priced initialize -> signed webhook -> server verify -> credited once -> no trial -> hook audited |
| T-06 | Failure | failed payment: settled as failed, never credits, never calls authoriseAccess |
| T-07 | Abandoned | abandoned payment: settled as abandoned, never credits, never calls authoriseAccess |
| T-08 | Duplicate webhook | duplicate webhooks (replayed and concurrent) credit exactly once |
| T-09 | Invalid signature | invalid webhook signatures (missing, bad hex, wrong secret, tampered body) are rejected, audited and never credit |
| T-10 | Amount mismatch (low / high) | amount_mismatch_low … / amount_mismatch_high: rejected, flagged in audit_logs (payment.amount_mismatch), … never credits |
| T-11 | Currency mismatch | currency_mismatch: rejected, flagged in audit_logs (payment.currency_mismatch), … never credits |
| T-12 | Reference mismatch | reference_mismatch: rejected, flagged in audit_logs (payment.reference_mismatch), … never credits |
| T-13 | Non-sellable / caller amount | illustrative / unpriced / draft / non-NGN packages are refused; caller amounts and currencies are never trusted |
| T-14 | Redirect without verification | browser redirect / callback without server webhook verification never credits |
| T-13b | Unknown reference | webhook for an unknown reference is acknowledged but credits nothing |
| T-15 | HTTP initialize | initialize: signed-out 401, caller amount 400, fixture 403 package_not_sellable, live key 403 live_payments_closed |
| T-16 | HTTP webhook | webhook: 401 for a bad signature, 200 + credited for a valid one, 200 duplicate afterwards |
| T-16b | Checkout still closed | POST /api/packages/checkout still answers 403 live_payments_closed |
| T-17 | Paystack adapter (mock fetch) | initialize + webhook + verify through PaystackTestModeProvider credits once with Bearer sk_test_ and HMAC-SHA512 |
| T-18 | Status mapping, live domain | maps Paystack statuses and refuses a verify response from the live domain |
| T-19 | No client secrets | no client component imports the payment layer and no NEXT_PUBLIC_ payment variable exists |
| T-20 | Bundle scan | built .next/static bundles contain no secret key strings (skipped until `npm run build`) |

The 126 earlier tests are unchanged and still pass (total 150/150).

## Commands (run 27 Nov 2026, WAT; full log outside the repo at `/workspace/verif-p2dev06/verification-log.txt`)

| Command | Result |
|---|---|
| `npm run typecheck` | exit 0 |
| `npm test` | exit 0 — 150 tests, 150 pass, 0 fail, 0 skipped |
| `npm run db:validate` | exit 0 — 20/20 tables, all raw-SQL invariant checks rejected as expected |
| `npm run walkthrough:p2dev06` | exit 0 — `ALL CHECKS PASSED (33 checks) — zero network calls, zero live charges` |
| `npm run build` | exit 0 — new dynamic routes `/api/payments/{initialize,webhook,callback,[reference]}` |
| `npm run smoke` | exit 0 — all routes 200; `/packages` still unpriced (no ₦) and checkout 403; payment routes: initialize signed-out 401, webhook bad/no signature 401, callback unknown 404, status signed-out 401; `.next/static` has no secret strings; P2-DEV-03 and P2-DEV-04 HTTP walkthroughs pass |

## Decisions needed from Quadri

1. **Customer email for Paystack.** Paystack's initialize requires an email; customers register with a phone only. Interim placeholder: `xcel-customer-<customer uuid>@example.com` (IANA-reserved domain, `checkoutEmailFor()` in `service.ts`). Choose between collecting an optional email at checkout and using a placeholder on an Xcel Tech domain.
2. **Real Paystack test-mode run.** Only if wanted: Quadri supplies an `sk_test_` key from his own Paystack test dashboard (account gate). Paystack must reach `/api/payments/webhook` to deliver webhooks, which needs a public URL or tunnel (publish gate). Until then the local test double is the recorded test path.
3. **Prices (D9).** No package is sellable until Quadri approves packages and prices (`approval_status = 'approved'`, `is_sellable = true`, `price_minor`). Until then every checkout attempt is refused.
4. **Mismatch / refund policy.** The default above leaves amount, currency and reference mismatches pending and flagged for admin reconciliation, and never credits them. How a customer is refunded or credited after reconciliation is still the open refund-policy decision (P2-DEV-07 admin reconciliation).
5. **Live payments gate.** Still closed. Opening it needs Quadri's explicit approval and a separate change: no code path accepts a live key today.

Note: the P2-DEV-02 contract function `createPayment` still accepts fixture packages in test mode (P2-DEV-05 tests and walkthrough rely on it). `PaymentService`, the only path the HTTP routes use, enforces sellability on top of it.
