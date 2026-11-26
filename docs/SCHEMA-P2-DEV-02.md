# Schema, ledger and trial-state contract (P2-DEV-02)

Xcel Tech Neighbourhood Internet, operated by Excel Palace Global Concept. Version 1.1 data model, 20 tables.

> Local development only. Nothing in this job is deployed, published or connected to a live network, payment provider or SMS provider. Package rows in the seed are **ILLUSTRATIVE FIXTURES ONLY**: they have no price and the schema refuses to sell them.

| Where | What |
|---|---|
| `db/migrations/0001…0010_*.sql` | PostgreSQL migrations (PostgreSQL 13+; tested on PGlite, which reports PostgreSQL 19.0) |
| `db/seeds/001_illustrative_fixtures.sql` | 6 illustrative fixture packages (unpriced, not sellable) and the existing EAP110 Outdoor record |
| `src/db/types.ts` | Row types for all 20 tables, plus enums for trial, payment, reversal and ledger states |
| `src/db/client.ts` | SQL executor: PGlite by default, node-postgres when `DATABASE_URL` is set |
| `src/db/migrate.ts` | Migration and seed runner (`schema_migrations` with checksums) |
| `src/db/trial-state.ts` | Pure trial-state contract: `deriveTrialStatus`, `TRIAL_EDGES`, `assertTransition` |
| `src/db/devices.ts` | `registerDevice` (2-device limit), `removeDevice` |
| `src/db/payments.ts` | `createPayment`, `ingestPaymentWebhook`, `recordPaymentReversal` |
| `src/db/entitlements.ts` | `connectDevice`, `recordUsage`, `expireEntitlement`, `syncTrialStatus`, `getAccountState` |
| `tests/*.test.ts` | `npm test`: 28 tests on fresh in-memory databases |
| `scripts/validate-sql.ts` | `npm run db:validate`: raw-SQL checks that the schema itself rejects forbidden writes |

## 1. Business rules and how they are enforced

| Rule | Database (cannot be bypassed by app code) | Contract (TypeScript) |
|---|---|---|
| Prices live in data, never in code | `packages.price_minor` (kobo). `packages_only_approved_priced_sellable`: only `approved` packages with a price can be `is_sellable` | `createPayment` copies `amount_minor`/`currency` from the package row. The caller never passes an amount. An unpriced package is `package_not_payable`. Live mode needs a sellable package. Test mode also accepts `fixture` packages because test mode never collects money |
| Unique payment reference | `payment_transactions_reference_unique (provider, provider_reference)` and `payment_transactions_reference_global (provider_reference)` | 23505 on either constraint becomes `ContractError("duplicate_payment_reference")` |
| Unverified payment cannot credit | `payment_transactions_success_requires_verification`: `success` needs `verified_status='success'`, `verified_amount_minor = amount_minor`, `verified_currency = currency`. Trigger `entitlements_paid_requires_verified_payment`. Trigger `entitlement_ledger_guard`: a credit must carry the entitlement's own payment | `ingestPaymentWebhook` stores every delivery, then rejects a bad signature (`rejected_signature`), an unknown reference (`no_matching_transaction`), or a verification mismatch (`rejected_verification`). A confirmed `failed`/`abandoned` settles the charge with no access. An amount, currency or reference mismatch, or a still-pending status, leaves the charge `pending` for reconciliation and writes an audit row |
| Duplicate webhook never double-credits | `payment_webhooks_single_credit`: at most one `credited` row per (provider, idempotency_key). `entitlements.payment_transaction_id` UNIQUE. `entitlement_ledger_single_credit_per_payment`. `entitlement_ledger.idempotency_key` UNIQUE | The payment row is locked (`FOR UPDATE`). An already-settled payment gives `duplicate_ignored` and is not re-verified |
| Settled payments are append-only; corrections are reversals | Trigger `payment_transactions_guard`: no DELETE ever, and no UPDATE once `settled_at` is set. Amount, currency, reference, customer and package are fixed from creation. Trigger `payment_transactions_reversal_guard`: a reversal must point at a settled successful charge of the same customer and currency, and cannot exceed it. `payment_transactions_one_reversal_per_charge` | `recordPaymentReversal` inserts a new settled `kind='reversal'` row. It revokes any remaining allowance with a ledger `reversal` row (`reverses_entry_id` points at the original credit) and writes `audit_logs` |
| Entitlement changes are transactional | `entitlement_ledger`, `trial_history`, `device_events`, `network_events` and `audit_logs` are append-only (trigger `forbid_mutation`). `entitlements_time_within_allowance` and `entitlements_data_within_allowance` stop usage from exceeding the allowance | Every contract function runs in one transaction that locks the customer row. Counters, ledger, trial cycle, webhook result and `customers.trial_status` commit together or roll back together (tested) |
| Max 2 active devices | Trigger `registered_devices_enforce_limit` (`device_limit_reached`), plus `slot IN (1,2)` and the partial UNIQUE (customer_id, slot) for active devices as the concurrency backstop. An active MAC belongs to only one account | `registerDevice` returns `{ ok:false, reason:"device_limit_reached" }` and logs `device_events.third_device_rejected` |
| A payment never issues a trial | `trial_cycles_issue_reason` has only `first_registration` and `paid_allowance_exhausted`. `entitlements_paid_xor_trial`: a trial entitlement cannot reference a payment. Trigger `trial_cycles_require_exhausted_paid`: a later trial needs a paid entitlement of the same customer with `ended_reason` `time_exhausted` or `data_exhausted`. `triggering_entitlement_id` UNIQUE | Trials are created only in `connectDevice` (the first trial) and in `recordUsage` when a paid allowance runs out (the later trial) |
| One first trial ever; one open trial at a time; 60 minutes; no daily reset | `trial_cycles_one_first_trial`, `trial_cycles_one_open`, `allowance_seconds = 3600`, `used_seconds <= allowance_seconds`. Trial entitlements have `valid_until IS NULL` (no calendar expiry) | The remaining seconds carry over across disconnects and reconnects (tested: 20 min used leaves 40 min the next connection) |
| Trial state lives on the server | `customers.trial_status` + `trial_cycle_count`. `customers_verified_before_access` | `syncTrialStatus` derives the status from facts and refuses an edge that is not allowed (`IllegalTrialTransition`) |

## 2. Trial-state contract

`customers.trial_status` is never written directly. After every change, `syncTrialStatus()` computes it with `deriveTrialStatus(facts)` and checks the move against `TRIAL_EDGES`.

**Derivation (first matching row wins):**

| Facts | `trial_status` | Spec name |
|---|---|---|
| At least one active paid entitlement | `paid_access` | PaidAccess |
| An `active` trial cycle | `free_trial` | FreeTrial |
| An `eligible` trial cycle (issued, not started) | `trial_eligible` | TrialEligible |
| No trial ever issued | `new_customer` | NewCustomer |
| Otherwise | `payment_required` | PaymentRequired |

**Allowed transitions:**

| From | To | Trigger | Source |
|---|---|---|---|
| new_customer | free_trial | First verified connection (trial cycle 1 issued and started) | spec |
| free_trial | payment_required | 60 trial minutes exhausted | spec |
| payment_required | paid_access | Server-verified successful payment | spec |
| paid_access | trial_eligible | Last active paid allowance exhausted (time or data) | spec |
| trial_eligible | free_trial | Customer connects and the next trial cycle starts | spec |
| paid_access | paid_access | Another verified payment while paid (stacked) | D4 |
| trial_eligible | paid_access | Pays before using the trial (the trial is kept) | D6 |
| free_trial | paid_access | Pays during a trial (the remaining trial minutes are kept) | D6 |
| paid_access | free_trial | Paid allowance exhausted while a kept trial is part-used, so that trial resumes | D6 |
| paid_access | payment_required | Paid entitlement ended by validity expiry or reversal (no trial) | D7 |
| new_customer | paid_access | Pays before the first connection (the first trial is still owed) | default |
| paid_access | new_customer | Paid entitlement ended before the owed first trial was used | default |

**Forbidden (tested):** payment_required → free_trial, payment_required → trial_eligible, free_trial → trial_eligible, new_customer → trial_eligible, new_customer → payment_required. In other words, nothing reaches a trial without either the first verified connection or an exhausted paid allowance.

**Consumption order:** all active paid entitlements come first, earliest `valid_until` first, then the open trial. `recordUsage` debits time from a time or combined allowance and data from a data or combined allowance. A combined package ends on whichever limit is reached first. Each call is idempotent on its key (`<key>:time` / `<key>:data` in the ledger).

**Out of scope here (P2-DEV-05 engine):** merging overlapping sessions from two devices into account-level seconds (`recordUsage` expects the de-duplicated value), carrying overflow into the next entitlement (overflow beyond the remaining allowance is not debited), and a scheduled sweeper for validity expiry. `expireEntitlement` is the contract call that the sweeper will use. *(Implemented in P2-DEV-05: see `src/engine/` and `docs/VERIFICATION-P2-DEV-05.md`.)*

## 3. Defaults used for open decisions D1–D8

These are the working defaults, so the schema and tests could be built. Each one is isolated and can be changed if Quadri decides otherwise.

| # | Default used in P2-DEV-02 | Where it lives / how to change it |
|---|---|---|
| D1 | Architecture as in `docs/ARCHITECTURE.md` (Next.js + TypeScript, Node.js, local PostgreSQL, FreeRADIUS later, Paystack behind a provider-independent layer). Quadri reviewed it before this job | — |
| D2 | MVP scope as in the plan. This job covers schema and contract only: no portal UI, no OTP, no Paystack calls, no RADIUS | — |
| D3 | **Local** database: PGlite (zero setup) by default, any local PostgreSQL 13+ via `DATABASE_URL`. No hosted database (spend/account gate) | `src/db/client.ts`. `db:reset` refuses non-local hosts |
| D4 | **Stacking allowed.** A customer may buy while a paid package is active. Paid entitlements are used **earliest expiry first**. The later trial is created only when the **last** active paid allowance is exhausted | `ORDER BY` in `recordUsage` and `maybeIssueLaterTrial` (`src/db/entitlements.ts`). Edge `paid_access → paid_access` |
| D5 | **No replacement policy encoded.** `removeDevice` frees a slot (logged in `device_events`). The `replaced` status and `replaced_by_device_id` columns are the hook. Removing or adding devices never touches trial history | `src/db/devices.ts`. Policy waits for Quadri. P2-DEV-03 adds the unactivated hook `src/portal/device-replacement.ts` (see `docs/PORTAL-P2-DEV-03.md` section 5) |
| D6 | **Unused trial is kept, not forfeited,** if the customer pays while `trial_eligible` or during a trial. Paid is used first, then the kept trial. No second open trial is ever created (one-open-trial index) | `maybeIssueLaterTrial` (`openTrial` check). D6 edges in `TRIAL_EDGES` |
| D7 | **Validity expiry and reversal do NOT create trial eligibility.** Only time or data **exhaustion** does, as the share says | Trigger `trial_cycles_require_exhausted_paid` (`ended_reason IN ('time_exhausted','data_exhausted')`). `expireEntitlement` and `recordPaymentReversal`. D7 edge |
| D8 | **Decimal data units:** 1 GB = 1,000,000,000 bytes, 1 MB = 1,000,000 bytes. All allowances are stored in bytes | Fixture rows in `db/seeds/001_illustrative_fixtures.sql` (all labelled "(decimal)") |

Other defaults (not D1–D8) that need confirming:

- **Refund policy** (open): at most one reversal per charge. The reversal revokes all remaining allowance on that charge's entitlement, even for a partial amount.
- **Reconciliation:** an amount, currency or reference mismatch on a "success" verification leaves the charge `pending` for admin reconciliation, rather than settling it as failed.

## 4. Migrate, seed and reset

```bash
npm run db:migrate    # apply db/migrations (idempotent; refuses edited, already-applied files)
npm run db:seed       # apply db/seeds once (illustrative fixtures only)
npm run db:status     # list applied files
npm run db:reset      # DROP SCHEMA public CASCADE, then migrate + seed (local targets only)
npm run db:validate   # throwaway in-memory database + raw-SQL invariant checks
npm test              # 28 contract tests, each file on a fresh in-memory database
```

The target is `DATABASE_URL` if it is set, otherwise PGlite at `PGLITE_DATA_DIR` (default `.data/pglite`, git-ignored). With psql, apply each file atomically: `psql -1 -v ON_ERROR_STOP=1 -f <file>`. Migration files contain no BEGIN/COMMIT, because the runner wraps each file in its own transaction.

## 5. Table and column reference (all 20 tables)

This was generated from `information_schema` and `pg_catalog` after `npm run db:migrate` on a fresh database. Types are PostgreSQL types. Money is in minor units (kobo). Time allowances are in seconds and data allowances in bytes (decimal, D8).

| Module | Tables |
|---|---|
| Customer management | `customers`, `phone_verifications` |
| Device management | `registered_devices`, `device_events` |
| Packages | `packages`, `package_rules` |
| Payments | `payment_transactions`, `payment_webhooks` |
| Billing | `entitlements`, `entitlement_ledger` |
| Trials | `trial_cycles`, `trial_history` |
| Authentication | `radius_users`, `radius_sessions` |
| Network | `access_points`, `network_events` |
| Monitoring | `usage_records`, `service_health` |
| Administration | `admin_users`, `audit_logs` |

The runner also creates `schema_migrations (name, checksum, applied_at)`. It is bookkeeping and not one of the 20 tables.

#### `customers`

| Column | Type | Null | Default |
|---|---|---|---|
| `id` | uuid | no | gen_random_uuid() |
| `phone_e164` | text | no |  |
| `phone_verified_at` | timestamptz | yes |  |
| `display_name` | text | yes |  |
| `account_status` | text | no | 'active'::text |
| `trial_status` | text | no | 'new_customer'::text |
| `trial_cycle_count` | integer | no | 0 |
| `created_at` | timestamptz | no | now() |
| `updated_at` | timestamptz | no | now() |

<details><summary>Constraints, unique indexes and triggers</summary>

- `customers_account_status_check`: `CHECK ((account_status = ANY (ARRAY['active'::text, 'suspended'::text, 'closed'::text])))`
- `customers_phone_e164_check`: `CHECK ((phone_e164 ~ '^\+[1-9][0-9]{7,14}$'::text))`
- `customers_trial_cycle_count_check`: `CHECK ((trial_cycle_count >= 0))`
- `customers_trial_status_check`: `CHECK ((trial_status = ANY (ARRAY['new_customer'::text, 'free_trial'::text, 'payment_required'::text, 'paid_access'::text, 'trial_eligible'::text])))`
- `customers_verified_before_access`: `CHECK (((trial_status = 'new_customer'::text) OR (phone_verified_at IS NOT NULL)))`
- `customers_phone_e164_key`: `UNIQUE (phone_e164)`
- trigger `customers_updated_at`: `BEFORE UPDATE FOR EACH ROW → set_updated_at()`

</details>

#### `phone_verifications`

| Column | Type | Null | Default |
|---|---|---|---|
| `id` | uuid | no | gen_random_uuid() |
| `customer_id` | uuid | yes |  |
| `phone_e164` | text | no |  |
| `code_hash` | text | no |  |
| `provider` | text | no |  |
| `status` | text | no | 'pending'::text |
| `attempt_count` | integer | no | 0 |
| `expires_at` | timestamptz | no |  |
| `verified_at` | timestamptz | yes |  |
| `created_at` | timestamptz | no | now() |

<details><summary>Constraints, unique indexes and triggers</summary>

- `phone_verifications_attempt_count_check`: `CHECK ((attempt_count >= 0))`
- `phone_verifications_check`: `CHECK (((status = 'verified'::text) = (verified_at IS NOT NULL)))`
- `phone_verifications_phone_e164_check`: `CHECK ((phone_e164 ~ '^\+[1-9][0-9]{7,14}$'::text))`
- `phone_verifications_status_check`: `CHECK ((status = ANY (ARRAY['pending'::text, 'verified'::text, 'expired'::text, 'failed'::text])))`
- `phone_verifications_customer_id_fkey`: `FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE RESTRICT`

</details>

#### `registered_devices`

| Column | Type | Null | Default |
|---|---|---|---|
| `id` | uuid | no | gen_random_uuid() |
| `customer_id` | uuid | no |  |
| `slot` | smallint | no |  |
| `mac_address` | macaddr | no |  |
| `label` | text | yes |  |
| `status` | text | no | 'active'::text |
| `replaced_by_device_id` | uuid | yes |  |
| `registered_at` | timestamptz | no | now() |
| `removed_at` | timestamptz | yes |  |

<details><summary>Constraints, unique indexes and triggers</summary>

- `registered_devices_check`: `CHECK (((status = 'active'::text) = (removed_at IS NULL)))`
- `registered_devices_check1`: `CHECK (((status <> 'replaced'::text) OR (replaced_by_device_id IS NOT NULL)))`
- `registered_devices_slot_check`: `CHECK ((slot = ANY (ARRAY[1, 2])))`
- `registered_devices_status_check`: `CHECK ((status = ANY (ARRAY['active'::text, 'removed'::text, 'replaced'::text])))`
- `registered_devices_customer_id_fkey`: `FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE RESTRICT`
- `registered_devices_replaced_by_device_id_fkey`: `FOREIGN KEY (replaced_by_device_id) REFERENCES registered_devices(id)`
- `registered_devices_one_active_per_slot`: `UNIQUE (customer_id, slot) WHERE (status = 'active'::text)`
- `registered_devices_active_mac`: `UNIQUE (mac_address) WHERE (status = 'active'::text)`
- trigger `registered_devices_enforce_limit`: `BEFORE INSERT OR UPDATE FOR EACH ROW → registered_devices_enforce_limit()`

</details>

#### `device_events`

| Column | Type | Null | Default |
|---|---|---|---|
| `id` | bigint | no | identity |
| `customer_id` | uuid | no |  |
| `device_id` | uuid | yes |  |
| `event_type` | text | no |  |
| `observed_mac` | macaddr | yes |  |
| `details` | jsonb | no | '{}'::jsonb |
| `occurred_at` | timestamptz | no | now() |

<details><summary>Constraints, unique indexes and triggers</summary>

- `device_events_event_type_check`: `CHECK ((event_type = ANY (ARRAY['registered'::text, 'authenticated'::text, 'removed'::text, 'replacement_requested'::text, 'replaced'::text, 'third_device_rejected'::text, 'mac_changed'::text])))`
- `device_events_customer_id_fkey`: `FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE RESTRICT`
- `device_events_device_id_fkey`: `FOREIGN KEY (device_id) REFERENCES registered_devices(id) ON DELETE RESTRICT`
- trigger `device_events_append_only`: `BEFORE DELETE OR UPDATE FOR EACH ROW → forbid_mutation()`

</details>

#### `packages`

| Column | Type | Null | Default |
|---|---|---|---|
| `id` | uuid | no | gen_random_uuid() |
| `code` | text | no |  |
| `name` | text | no |  |
| `package_type` | text | no |  |
| `time_allowance_seconds` | bigint | yes |  |
| `data_allowance_bytes` | bigint | yes |  |
| `validity_seconds` | bigint | no |  |
| `price_minor` | bigint | yes |  |
| `currency` | char(3) | no | 'NGN'::bpchar |
| `approval_status` | text | no | 'draft'::text |
| `is_sellable` | boolean | no | false |
| `notes` | text | yes |  |
| `created_at` | timestamptz | no | now() |
| `updated_at` | timestamptz | no | now() |

<details><summary>Constraints, unique indexes and triggers</summary>

- `packages_approval_status_check`: `CHECK ((approval_status = ANY (ARRAY['fixture'::text, 'draft'::text, 'approved'::text, 'retired'::text])))`
- `packages_check`: `CHECK ((((package_type = 'time'::text) AND (time_allowance_seconds IS NOT NULL) AND (data_allowance_bytes IS NULL)) OR ((package_type = 'data'::text) AND (data_allowance_bytes IS NOT NULL) AND (time_allowance_seconds IS NULL)) OR ((package_type = 'combined'::text) AND (time_allowance_seconds IS NOT NULL) AND (data_allowance_bytes IS NOT NULL))))`
- `packages_data_allowance_bytes_check`: `CHECK ((data_allowance_bytes > 0))`
- `packages_only_approved_priced_sellable`: `CHECK (((NOT is_sellable) OR ((approval_status = 'approved'::text) AND (price_minor IS NOT NULL))))`
- `packages_package_type_check`: `CHECK ((package_type = ANY (ARRAY['time'::text, 'data'::text, 'combined'::text])))`
- `packages_price_minor_check`: `CHECK ((price_minor > 0))`
- `packages_time_allowance_seconds_check`: `CHECK ((time_allowance_seconds > 0))`
- `packages_validity_seconds_check`: `CHECK ((validity_seconds > 0))`
- `packages_code_key`: `UNIQUE (code)`
- trigger `packages_updated_at`: `BEFORE UPDATE FOR EACH ROW → set_updated_at()`

</details>

#### `package_rules`

| Column | Type | Null | Default |
|---|---|---|---|
| `id` | uuid | no | gen_random_uuid() |
| `package_id` | uuid | no |  |
| `rule_key` | text | no |  |
| `rule_value` | jsonb | no |  |
| `created_at` | timestamptz | no | now() |

<details><summary>Constraints, unique indexes and triggers</summary>

- `package_rules_rule_key_check`: `CHECK ((rule_key = ANY (ARRAY['bandwidth_down_kbps'::text, 'bandwidth_up_kbps'::text, 'max_devices'::text, 'other'::text])))`
- `package_rules_package_id_fkey`: `FOREIGN KEY (package_id) REFERENCES packages(id) ON DELETE CASCADE`
- `package_rules_package_id_rule_key_key`: `UNIQUE (package_id, rule_key)`

</details>

#### `payment_transactions`

| Column | Type | Null | Default |
|---|---|---|---|
| `id` | uuid | no | gen_random_uuid() |
| `customer_id` | uuid | no |  |
| `package_id` | uuid | yes |  |
| `kind` | text | no | 'charge'::text |
| `reverses_transaction_id` | uuid | yes |  |
| `provider` | text | no |  |
| `provider_mode` | text | no | 'test'::text |
| `provider_reference` | text | no |  |
| `amount_minor` | bigint | no |  |
| `currency` | char(3) | no |  |
| `status` | text | no | 'initialized'::text |
| `verified_status` | text | yes |  |
| `verified_amount_minor` | bigint | yes |  |
| `verified_currency` | char(3) | yes |  |
| `verified_at` | timestamptz | yes |  |
| `settled_at` | timestamptz | yes |  |
| `created_at` | timestamptz | no | now() |
| `updated_at` | timestamptz | no | now() |

<details><summary>Constraints, unique indexes and triggers</summary>

- `payment_transactions_amount_minor_check`: `CHECK ((amount_minor > 0))`
- `payment_transactions_check`: `CHECK (((kind = 'reversal'::text) = (reverses_transaction_id IS NOT NULL)))`
- `payment_transactions_check1`: `CHECK (((kind = 'reversal'::text) OR (package_id IS NOT NULL)))`
- `payment_transactions_kind_check`: `CHECK ((kind = ANY (ARRAY['charge'::text, 'reversal'::text])))`
- `payment_transactions_provider_check`: `CHECK ((provider = ANY (ARRAY['paystack'::text, 'test_stub'::text])))`
- `payment_transactions_provider_mode_check`: `CHECK ((provider_mode = ANY (ARRAY['test'::text, 'live'::text])))`
- `payment_transactions_settled_at`: `CHECK (((status = ANY (ARRAY['success'::text, 'failed'::text, 'abandoned'::text])) = (settled_at IS NOT NULL)))`
- `payment_transactions_status_check`: `CHECK ((status = ANY (ARRAY['initialized'::text, 'pending'::text, 'success'::text, 'failed'::text, 'abandoned'::text])))`
- `payment_transactions_success_requires_verification`: `CHECK (((status <> 'success'::text) OR ((verified_at IS NOT NULL) AND (verified_status = 'success'::text) AND (verified_amount_minor = amount_minor) AND (verified_currency = currency))))`
- `payment_transactions_customer_id_fkey`: `FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE RESTRICT`
- `payment_transactions_package_id_fkey`: `FOREIGN KEY (package_id) REFERENCES packages(id) ON DELETE RESTRICT`
- `payment_transactions_reverses_transaction_id_fkey`: `FOREIGN KEY (reverses_transaction_id) REFERENCES payment_transactions(id) ON DELETE RESTRICT`
- `payment_transactions_reference_unique`: `UNIQUE (provider, provider_reference)`
- `payment_transactions_reference_global`: `UNIQUE (provider_reference)`
- `payment_transactions_one_reversal_per_charge`: `UNIQUE (reverses_transaction_id) WHERE (kind = 'reversal'::text)`
- trigger `payment_transactions_guard`: `BEFORE DELETE OR UPDATE FOR EACH ROW → payment_transactions_guard()`
- trigger `payment_transactions_reversal_guard`: `BEFORE INSERT FOR EACH ROW → payment_transactions_reversal_guard()`

</details>

#### `payment_webhooks`

| Column | Type | Null | Default |
|---|---|---|---|
| `id` | bigint | no | identity |
| `provider` | text | no |  |
| `event_type` | text | no |  |
| `provider_reference` | text | yes |  |
| `idempotency_key` | text | no |  |
| `signature_valid` | boolean | no |  |
| `payload` | jsonb | no |  |
| `payload_sha256` | text | no |  |
| `payment_transaction_id` | uuid | yes |  |
| `processing_result` | text | no | 'received'::text |
| `received_at` | timestamptz | no | now() |
| `processed_at` | timestamptz | yes |  |

<details><summary>Constraints, unique indexes and triggers</summary>

- `payment_webhooks_check`: `CHECK (((processing_result <> 'credited'::text) OR (signature_valid AND (payment_transaction_id IS NOT NULL))))`
- `payment_webhooks_processing_result_check`: `CHECK ((processing_result = ANY (ARRAY['received'::text, 'credited'::text, 'duplicate_ignored'::text, 'rejected_signature'::text, 'rejected_verification'::text, 'no_matching_transaction'::text, 'error'::text])))`
- `payment_webhooks_provider_check`: `CHECK ((provider = ANY (ARRAY['paystack'::text, 'test_stub'::text])))`
- `payment_webhooks_payment_transaction_id_fkey`: `FOREIGN KEY (payment_transaction_id) REFERENCES payment_transactions(id) ON DELETE RESTRICT`
- `payment_webhooks_single_credit`: `UNIQUE (provider, idempotency_key) WHERE (processing_result = 'credited'::text)`

</details>

#### `entitlements`

| Column | Type | Null | Default |
|---|---|---|---|
| `id` | uuid | no | gen_random_uuid() |
| `customer_id` | uuid | no |  |
| `source_type` | text | no |  |
| `payment_transaction_id` | uuid | yes |  |
| `trial_cycle_id` | uuid | yes |  |
| `package_id` | uuid | yes |  |
| `time_allowance_seconds` | bigint | yes |  |
| `data_allowance_bytes` | bigint | yes |  |
| `time_used_seconds` | bigint | no | 0 |
| `data_used_bytes` | bigint | no | 0 |
| `status` | text | no | 'active'::text |
| `activated_at` | timestamptz | no | now() |
| `valid_until` | timestamptz | yes |  |
| `ended_at` | timestamptz | yes |  |
| `ended_reason` | text | yes |  |
| `created_at` | timestamptz | no | now() |
| `updated_at` | timestamptz | no | now() |

<details><summary>Constraints, unique indexes and triggers</summary>

- `entitlements_check`: `CHECK (((time_allowance_seconds IS NOT NULL) OR (data_allowance_bytes IS NOT NULL)))`
- `entitlements_check1`: `CHECK (((status = 'active'::text) = (ended_at IS NULL)))`
- `entitlements_check2`: `CHECK (((status = 'active'::text) = (ended_reason IS NULL)))`
- `entitlements_data_allowance_bytes_check`: `CHECK ((data_allowance_bytes > 0))`
- `entitlements_data_used_bytes_check`: `CHECK ((data_used_bytes >= 0))`
- `entitlements_data_within_allowance`: `CHECK (((data_allowance_bytes IS NULL) OR (data_used_bytes <= data_allowance_bytes)))`
- `entitlements_ended_reason_check`: `CHECK ((ended_reason = ANY (ARRAY['time_exhausted'::text, 'data_exhausted'::text, 'validity_expired'::text, 'reversed'::text, 'admin_revoked'::text])))`
- `entitlements_paid_xor_trial`: `CHECK ((((source_type = 'paid'::text) AND (payment_transaction_id IS NOT NULL) AND (trial_cycle_id IS NULL) AND (package_id IS NOT NULL) AND (valid_until IS NOT NULL)) OR ((source_type = 'trial'::text) AND (trial_cycle_id IS NOT NULL) AND (payment_transaction_id IS NULL) AND (data_allowance_bytes IS NULL) AND (valid_until IS NULL))))`
- `entitlements_source_type_check`: `CHECK ((source_type = ANY (ARRAY['paid'::text, 'trial'::text])))`
- `entitlements_status_check`: `CHECK ((status = ANY (ARRAY['active'::text, 'exhausted'::text, 'expired'::text, 'revoked'::text])))`
- `entitlements_time_allowance_seconds_check`: `CHECK ((time_allowance_seconds > 0))`
- `entitlements_time_used_seconds_check`: `CHECK ((time_used_seconds >= 0))`
- `entitlements_time_within_allowance`: `CHECK (((time_allowance_seconds IS NULL) OR (time_used_seconds <= time_allowance_seconds)))`
- `entitlements_customer_id_fkey`: `FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE RESTRICT`
- `entitlements_package_id_fkey`: `FOREIGN KEY (package_id) REFERENCES packages(id) ON DELETE RESTRICT`
- `entitlements_payment_transaction_id_fkey`: `FOREIGN KEY (payment_transaction_id) REFERENCES payment_transactions(id) ON DELETE RESTRICT`
- `entitlements_trial_cycle_fk`: `FOREIGN KEY (trial_cycle_id) REFERENCES trial_cycles(id) ON DELETE RESTRICT`
- `entitlements_payment_transaction_id_key`: `UNIQUE (payment_transaction_id)`
- `entitlements_trial_cycle_id_key`: `UNIQUE (trial_cycle_id)`
- trigger `entitlements_paid_requires_verified_payment`: `BEFORE INSERT FOR EACH ROW → entitlements_paid_requires_verified_payment()`
- trigger `entitlements_trial_matches_cycle`: `BEFORE INSERT FOR EACH ROW → entitlements_trial_matches_cycle()`
- trigger `entitlements_updated_at`: `BEFORE UPDATE FOR EACH ROW → set_updated_at()`

</details>

#### `entitlement_ledger`

| Column | Type | Null | Default |
|---|---|---|---|
| `id` | bigint | no | identity |
| `entitlement_id` | uuid | no |  |
| `customer_id` | uuid | no |  |
| `entry_type` | text | no |  |
| `time_seconds_delta` | bigint | no | 0 |
| `data_bytes_delta` | bigint | no | 0 |
| `payment_transaction_id` | uuid | yes |  |
| `usage_record_id` | bigint | yes |  |
| `reverses_entry_id` | bigint | yes |  |
| `idempotency_key` | text | no |  |
| `created_by_admin_id` | uuid | yes |  |
| `note` | text | yes |  |
| `created_at` | timestamptz | no | now() |

<details><summary>Constraints, unique indexes and triggers</summary>

- `entitlement_ledger_check`: `CHECK (((entry_type <> 'debit_time'::text) OR ((time_seconds_delta < 0) AND (data_bytes_delta = 0))))`
- `entitlement_ledger_check1`: `CHECK (((entry_type <> 'debit_data'::text) OR ((data_bytes_delta < 0) AND (time_seconds_delta = 0))))`
- `entitlement_ledger_check2`: `CHECK (((entry_type = 'reversal'::text) = (reverses_entry_id IS NOT NULL)))`
- `entitlement_ledger_check3`: `CHECK (((entry_type <> 'adjustment'::text) OR (created_by_admin_id IS NOT NULL)))`
- `entitlement_ledger_entry_type_check`: `CHECK ((entry_type = ANY (ARRAY['credit'::text, 'debit_time'::text, 'debit_data'::text, 'expiry'::text, 'reversal'::text, 'adjustment'::text])))`
- `entitlement_ledger_admin_fk`: `FOREIGN KEY (created_by_admin_id) REFERENCES admin_users(id) ON DELETE RESTRICT`
- `entitlement_ledger_customer_id_fkey`: `FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE RESTRICT`
- `entitlement_ledger_entitlement_id_fkey`: `FOREIGN KEY (entitlement_id) REFERENCES entitlements(id) ON DELETE RESTRICT`
- `entitlement_ledger_payment_transaction_id_fkey`: `FOREIGN KEY (payment_transaction_id) REFERENCES payment_transactions(id) ON DELETE RESTRICT`
- `entitlement_ledger_reverses_entry_id_fkey`: `FOREIGN KEY (reverses_entry_id) REFERENCES entitlement_ledger(id) ON DELETE RESTRICT`
- `entitlement_ledger_usage_record_fk`: `FOREIGN KEY (usage_record_id) REFERENCES usage_records(id) ON DELETE RESTRICT`
- `entitlement_ledger_idempotency_key_key`: `UNIQUE (idempotency_key)`
- `entitlement_ledger_single_credit_per_payment`: `UNIQUE (payment_transaction_id) WHERE (entry_type = 'credit'::text)`
- trigger `entitlement_ledger_append_only`: `BEFORE DELETE OR UPDATE FOR EACH ROW → forbid_mutation()`
- trigger `entitlement_ledger_guard`: `BEFORE INSERT FOR EACH ROW → entitlement_ledger_guard()`

</details>

#### `trial_cycles`

| Column | Type | Null | Default |
|---|---|---|---|
| `id` | uuid | no | gen_random_uuid() |
| `customer_id` | uuid | no |  |
| `cycle_number` | integer | no |  |
| `issued_reason` | text | no |  |
| `triggering_entitlement_id` | uuid | yes |  |
| `allowance_seconds` | integer | no | 3600 |
| `used_seconds` | integer | no | 0 |
| `status` | text | no | 'eligible'::text |
| `issued_at` | timestamptz | no | now() |
| `started_at` | timestamptz | yes |  |
| `exhausted_at` | timestamptz | yes |  |

<details><summary>Constraints, unique indexes and triggers</summary>

- `trial_cycles_allowance_seconds_check`: `CHECK ((allowance_seconds = 3600))`
- `trial_cycles_check`: `CHECK (((issued_reason = 'first_registration'::text) = (triggering_entitlement_id IS NULL)))`
- `trial_cycles_check1`: `CHECK (((issued_reason = 'first_registration'::text) = (cycle_number = 1)))`
- `trial_cycles_check2`: `CHECK (((status = 'eligible'::text) OR (started_at IS NOT NULL)))`
- `trial_cycles_check3`: `CHECK (((status = 'exhausted'::text) = (exhausted_at IS NOT NULL)))`
- `trial_cycles_check4`: `CHECK ((used_seconds <= allowance_seconds))`
- `trial_cycles_check5`: `CHECK (((status <> 'exhausted'::text) OR (used_seconds = allowance_seconds)))`
- `trial_cycles_cycle_number_check`: `CHECK ((cycle_number >= 1))`
- `trial_cycles_issue_reason`: `CHECK ((issued_reason = ANY (ARRAY['first_registration'::text, 'paid_allowance_exhausted'::text])))`
- `trial_cycles_status_check`: `CHECK ((status = ANY (ARRAY['eligible'::text, 'active'::text, 'exhausted'::text])))`
- `trial_cycles_used_seconds_check`: `CHECK ((used_seconds >= 0))`
- `trial_cycles_customer_id_fkey`: `FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE RESTRICT`
- `trial_cycles_triggering_entitlement_id_fkey`: `FOREIGN KEY (triggering_entitlement_id) REFERENCES entitlements(id) ON DELETE RESTRICT`
- `trial_cycles_customer_id_cycle_number_key`: `UNIQUE (customer_id, cycle_number)`
- `trial_cycles_triggering_entitlement_id_key`: `UNIQUE (triggering_entitlement_id)`
- `trial_cycles_one_first_trial`: `UNIQUE (customer_id) WHERE (issued_reason = 'first_registration'::text)`
- `trial_cycles_one_open`: `UNIQUE (customer_id) WHERE (status = ANY (ARRAY['eligible'::text, 'active'::text]))`
- trigger `trial_cycles_require_exhausted_paid`: `BEFORE INSERT FOR EACH ROW → trial_cycles_require_exhausted_paid()`

</details>

#### `trial_history`

| Column | Type | Null | Default |
|---|---|---|---|
| `id` | bigint | no | identity |
| `trial_cycle_id` | uuid | no |  |
| `customer_id` | uuid | no |  |
| `event_type` | text | no |  |
| `seconds_delta` | integer | no | 0 |
| `remaining_seconds` | integer | no |  |
| `details` | jsonb | no | '{}'::jsonb |
| `occurred_at` | timestamptz | no | now() |

<details><summary>Constraints, unique indexes and triggers</summary>

- `trial_history_event_type_check`: `CHECK ((event_type = ANY (ARRAY['issued'::text, 'started'::text, 'usage_recorded'::text, 'session_stopped'::text, 'exhausted'::text])))`
- `trial_history_remaining_seconds_check`: `CHECK ((remaining_seconds >= 0))`
- `trial_history_customer_id_fkey`: `FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE RESTRICT`
- `trial_history_trial_cycle_id_fkey`: `FOREIGN KEY (trial_cycle_id) REFERENCES trial_cycles(id) ON DELETE RESTRICT`
- trigger `trial_history_append_only`: `BEFORE DELETE OR UPDATE FOR EACH ROW → forbid_mutation()`

</details>

#### `radius_users`

| Column | Type | Null | Default |
|---|---|---|---|
| `id` | uuid | no | gen_random_uuid() |
| `customer_id` | uuid | no |  |
| `device_id` | uuid | no |  |
| `username` | text | no |  |
| `credential_hash` | text | yes |  |
| `auth_method` | text | no | 'undecided'::text |
| `status` | text | no | 'disabled'::text |
| `created_at` | timestamptz | no | now() |
| `updated_at` | timestamptz | no | now() |

<details><summary>Constraints, unique indexes and triggers</summary>

- `radius_users_auth_method_check`: `CHECK ((auth_method = ANY (ARRAY['undecided'::text, 'mac_auth'::text, 'portal_token'::text, 'pap'::text])))`
- `radius_users_status_check`: `CHECK ((status = ANY (ARRAY['enabled'::text, 'disabled'::text])))`
- `radius_users_customer_id_fkey`: `FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE RESTRICT`
- `radius_users_device_id_fkey`: `FOREIGN KEY (device_id) REFERENCES registered_devices(id) ON DELETE RESTRICT`
- `radius_users_device_id_key`: `UNIQUE (device_id)`
- `radius_users_username_key`: `UNIQUE (username)`
- trigger `radius_users_updated_at`: `BEFORE UPDATE FOR EACH ROW → set_updated_at()`

</details>

#### `radius_sessions`

| Column | Type | Null | Default |
|---|---|---|---|
| `id` | uuid | no | gen_random_uuid() |
| `acct_unique_id` | text | no |  |
| `acct_session_id` | text | no |  |
| `radius_user_id` | uuid | no |  |
| `customer_id` | uuid | no |  |
| `device_id` | uuid | no |  |
| `entitlement_id` | uuid | yes |  |
| `access_point_id` | uuid | yes |  |
| `nas_ip_address` | inet | yes |  |
| `nas_identifier` | text | yes |  |
| `calling_station_id` | text | yes |  |
| `framed_ip_address` | inet | yes |  |
| `started_at` | timestamptz | no |  |
| `last_interim_at` | timestamptz | yes |  |
| `stopped_at` | timestamptz | yes |  |
| `session_time_seconds` | bigint | no | 0 |
| `input_octets` | bigint | no | 0 |
| `output_octets` | bigint | no | 0 |
| `terminate_cause` | text | yes |  |
| `status` | text | no | 'active'::text |
| `disconnect_result` | text | yes |  |

<details><summary>Constraints, unique indexes and triggers</summary>

- `radius_sessions_check`: `CHECK (((status = 'stopped'::text) = (stopped_at IS NOT NULL)))`
- `radius_sessions_disconnect_result_check`: `CHECK ((disconnect_result = ANY (ARRAY['ack'::text, 'nak'::text, 'timeout'::text, 'not_supported'::text])))`
- `radius_sessions_input_octets_check`: `CHECK ((input_octets >= 0))`
- `radius_sessions_output_octets_check`: `CHECK ((output_octets >= 0))`
- `radius_sessions_session_time_seconds_check`: `CHECK ((session_time_seconds >= 0))`
- `radius_sessions_status_check`: `CHECK ((status = ANY (ARRAY['active'::text, 'disconnect_requested'::text, 'stopped'::text])))`
- `radius_sessions_access_point_fk`: `FOREIGN KEY (access_point_id) REFERENCES access_points(id) ON DELETE RESTRICT`
- `radius_sessions_customer_id_fkey`: `FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE RESTRICT`
- `radius_sessions_device_id_fkey`: `FOREIGN KEY (device_id) REFERENCES registered_devices(id) ON DELETE RESTRICT`
- `radius_sessions_entitlement_id_fkey`: `FOREIGN KEY (entitlement_id) REFERENCES entitlements(id) ON DELETE RESTRICT`
- `radius_sessions_radius_user_id_fkey`: `FOREIGN KEY (radius_user_id) REFERENCES radius_users(id) ON DELETE RESTRICT`
- `radius_sessions_acct_unique_id_key`: `UNIQUE (acct_unique_id)`

</details>

#### `access_points`

| Column | Type | Null | Default |
|---|---|---|---|
| `id` | uuid | no | gen_random_uuid() |
| `name` | text | no |  |
| `model` | text | no |  |
| `hardware_revision` | text | yes |  |
| `firmware_version` | text | yes |  |
| `mac_address` | macaddr | yes |  |
| `management_ip` | inet | yes |  |
| `placement` | text | no |  |
| `status` | text | no | 'planned'::text |
| `notes` | text | yes |  |
| `created_at` | timestamptz | no | now() |
| `updated_at` | timestamptz | no | now() |

<details><summary>Constraints, unique indexes and triggers</summary>

- `access_points_placement_check`: `CHECK ((placement = ANY (ARRAY['outdoor'::text, 'indoor'::text])))`
- `access_points_status_check`: `CHECK ((status = ANY (ARRAY['planned'::text, 'discovered'::text, 'adopted'::text, 'retired'::text])))`
- `access_points_mac_address_key`: `UNIQUE (mac_address)`
- `access_points_name_key`: `UNIQUE (name)`
- trigger `access_points_updated_at`: `BEFORE UPDATE FOR EACH ROW → set_updated_at()`

</details>

#### `network_events`

| Column | Type | Null | Default |
|---|---|---|---|
| `id` | bigint | no | identity |
| `event_type` | text | no |  |
| `wan_label` | text | yes |  |
| `access_point_id` | uuid | yes |  |
| `radius_session_id` | uuid | yes |  |
| `details` | jsonb | no | '{}'::jsonb |
| `occurred_at` | timestamptz | no | now() |

<details><summary>Constraints, unique indexes and triggers</summary>

- `network_events_event_type_check`: `CHECK ((event_type = ANY (ARRAY['wan_failover'::text, 'wan_restored'::text, 'ap_offline'::text, 'ap_online'::text, 'controller_restart'::text, 'disconnect_request_sent'::text, 'coa_request_sent'::text, 'dynauth_ack'::text, 'dynauth_nak'::text, 'dynauth_timeout'::text])))`
- `network_events_wan_label_check`: `CHECK ((wan_label = ANY (ARRAY['airtel'::text, 'starlink'::text])))`
- `network_events_access_point_id_fkey`: `FOREIGN KEY (access_point_id) REFERENCES access_points(id) ON DELETE RESTRICT`
- `network_events_radius_session_id_fkey`: `FOREIGN KEY (radius_session_id) REFERENCES radius_sessions(id) ON DELETE RESTRICT`
- trigger `network_events_append_only`: `BEFORE DELETE OR UPDATE FOR EACH ROW → forbid_mutation()`

</details>

#### `usage_records`

| Column | Type | Null | Default |
|---|---|---|---|
| `id` | bigint | no | identity |
| `customer_id` | uuid | no |  |
| `entitlement_id` | uuid | yes |  |
| `radius_session_id` | uuid | yes |  |
| `device_id` | uuid | yes |  |
| `source` | text | no |  |
| `period_start` | timestamptz | no |  |
| `period_end` | timestamptz | no |  |
| `account_connected_seconds` | integer | no | 0 |
| `input_octets` | bigint | no | 0 |
| `output_octets` | bigint | no | 0 |
| `recorded_at` | timestamptz | no | now() |

<details><summary>Constraints, unique indexes and triggers</summary>

- `usage_records_account_connected_seconds_check`: `CHECK ((account_connected_seconds >= 0))`
- `usage_records_check`: `CHECK ((period_end >= period_start))`
- `usage_records_input_octets_check`: `CHECK ((input_octets >= 0))`
- `usage_records_output_octets_check`: `CHECK ((output_octets >= 0))`
- `usage_records_source_check`: `CHECK ((source = ANY (ARRAY['radius_interim'::text, 'radius_stop'::text, 'admin_adjustment'::text])))`
- `usage_records_customer_id_fkey`: `FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE RESTRICT`
- `usage_records_device_id_fkey`: `FOREIGN KEY (device_id) REFERENCES registered_devices(id) ON DELETE RESTRICT`
- `usage_records_entitlement_id_fkey`: `FOREIGN KEY (entitlement_id) REFERENCES entitlements(id) ON DELETE RESTRICT`
- `usage_records_radius_session_id_fkey`: `FOREIGN KEY (radius_session_id) REFERENCES radius_sessions(id) ON DELETE RESTRICT`
- `usage_records_radius_session_id_source_period_end_key`: `UNIQUE (radius_session_id, source, period_end)`

</details>

#### `service_health`

| Column | Type | Null | Default |
|---|---|---|---|
| `id` | bigint | no | identity |
| `service` | text | no |  |
| `status` | text | no |  |
| `detail` | text | yes |  |
| `checked_at` | timestamptz | no | now() |

<details><summary>Constraints, unique indexes and triggers</summary>

- `service_health_service_check`: `CHECK ((service = ANY (ARRAY['app'::text, 'postgresql'::text, 'freeradius'::text, 'redis'::text, 'omada_controller'::text, 'payment_provider'::text, 'otp_provider'::text, 'wan_airtel'::text, 'wan_starlink'::text])))`
- `service_health_status_check`: `CHECK ((status = ANY (ARRAY['ok'::text, 'degraded'::text, 'down'::text, 'unknown'::text])))`

</details>

#### `admin_users`

| Column | Type | Null | Default |
|---|---|---|---|
| `id` | uuid | no | gen_random_uuid() |
| `email` | text | no |  |
| `display_name` | text | no |  |
| `role` | text | no |  |
| `password_hash` | text | no |  |
| `mfa_method` | text | yes |  |
| `mfa_enabled` | boolean | no | false |
| `status` | text | no | 'active'::text |
| `last_login_at` | timestamptz | yes |  |
| `created_at` | timestamptz | no | now() |
| `updated_at` | timestamptz | no | now() |

<details><summary>Constraints, unique indexes and triggers</summary>

- `admin_users_check`: `CHECK (((NOT mfa_enabled) OR (mfa_method IS NOT NULL)))`
- `admin_users_mfa_method_check`: `CHECK ((mfa_method = ANY (ARRAY['totp'::text, 'webauthn'::text])))`
- `admin_users_role_check`: `CHECK ((role = ANY (ARRAY['owner'::text, 'admin'::text, 'support'::text, 'viewer'::text])))`
- `admin_users_status_check`: `CHECK ((status = ANY (ARRAY['active'::text, 'disabled'::text])))`
- `admin_users_email_key`: `UNIQUE (email)`
- trigger `admin_users_updated_at`: `BEFORE UPDATE FOR EACH ROW → set_updated_at()`

</details>

#### `audit_logs`

| Column | Type | Null | Default |
|---|---|---|---|
| `id` | bigint | no | identity |
| `actor_type` | text | no |  |
| `admin_user_id` | uuid | yes |  |
| `action` | text | no |  |
| `entity_type` | text | no |  |
| `entity_id` | text | yes |  |
| `before_state` | jsonb | yes |  |
| `after_state` | jsonb | yes |  |
| `source_ip` | inet | yes |  |
| `occurred_at` | timestamptz | no | now() |

<details><summary>Constraints, unique indexes and triggers</summary>

- `audit_logs_actor_type_check`: `CHECK ((actor_type = ANY (ARRAY['admin'::text, 'system'::text, 'customer'::text, 'payment_webhook'::text, 'radius'::text])))`
- `audit_logs_check`: `CHECK (((actor_type <> 'admin'::text) OR (admin_user_id IS NOT NULL)))`
- `audit_logs_admin_user_id_fkey`: `FOREIGN KEY (admin_user_id) REFERENCES admin_users(id) ON DELETE RESTRICT`
- trigger `audit_logs_append_only`: `BEFORE DELETE OR UPDATE FOR EACH ROW → forbid_mutation()`

</details>

