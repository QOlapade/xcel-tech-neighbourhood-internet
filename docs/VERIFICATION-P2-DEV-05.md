# P2-DEV-05: billing and trial entitlement engine (reference and verification)

Xcel Tech Neighbourhood Internet, operated by Excel Palace Global Concept. Branch `feat/p2-dev-05-entitlement-engine` off `main` (`4b0bc7a`). The first commit was `1b6655b`. Section 7 records the follow-up commit `4412f04` that answers the SWE/Engineering review, and section 8 the fix from the re-review of `4412f04`. **Not merged:** SWE/Engineering must approve the code before it is merged.

> Local development only. There is no deployment and no public URL. No payment provider is called and no keys are used: payments go through the existing local stub verifier. There is no SMS, no RADIUS/Omada change and no Dell or network change. Packages used by the tests and the walkthrough are **FICTIONAL TEST DATA** that exist only in throwaway in-memory databases. This job made **no schema change**: the 20 tables and migrations `0001`–`0010` are untouched, and `db:validate` passes.

## 1. What was built

| Path | Purpose |
|---|---|
| `src/engine/units.ts` | D8 decimal units (`1 KB = 1,000`, `1 MB = 1,000,000`, `1 GB = 1,000,000,000` bytes), seconds helpers, and `assertCount`, which accepts only non-negative safe integers. Timestamps are reduced to whole epoch seconds. |
| `src/engine/options.ts` | Engine options: the server clock `now` (wall clock by default), `maxClockSkewSeconds` (300 by default), `maxStartLagSeconds` (defaults to `maxClockSkewSeconds`, so 300) and `maxOpenInterruptionSeconds` (3,600 by default). Every entry point takes per-call options. `configureEngine` changes the defaults (tests and the walkthrough use it for their synthetic timeline). |
| `src/engine/intervals.ts` | Pure interval arithmetic on half-open `[start, end)` intervals: `normalize`, `subtract`, `totalLength`, `newlyCoveredSeconds`. |
| `src/engine/allocation.ts` | Pure grant ordering (`orderGrants`) and the allocation of one usage amount across grants with carry-over (`allocateUsage`). |
| `src/engine/lifecycle.ts` | Pure seven-phase lifecycle state machine: `deriveLifecyclePhase`, `LIFECYCLE_EDGES`, `assertLifecycleTransition`, `PHASE_TO_TRIAL_STATUS`, `phaseAllowsTraffic`, `connectOutcome`. |
| `src/engine/engine.ts` | Transactional engine: `startDeviceSession`, `recordAccountingTick`, `recordSessionInterruption`, `recordWanInterruption` / `recordWanRestored`, `evaluateExpiries`, `getAccountBalance`, `loadLifecyclePhase`. |
| `src/engine/index.ts` | Public surface of the engine. |
| `src/db/entitlements.ts` | Refactor with no behaviour change: exports the in-transaction forms `connectDeviceTx` and `expireEntitlementTx`, plus `maybeIssueLaterTrial`. `connectDevice`, `expireEntitlement` and `recordUsage` behave exactly as before (all 74 earlier tests pass). |
| `src/db/common.ts` | Two new `ContractError` codes: `session_not_found` and `account_not_active`. |
| `tests/entitlement-engine-p2-dev-05.test.ts` | 49 tests: 14 acceptance rows (A01–A14), engine scope, the pure functions, and 9 SWE review regressions (`E-SWE1`–`E-SWE5`). |
| `scripts/walkthrough-p2-dev-05.ts` | `npm run walkthrough:p2dev05`: 9 scenarios and 41 checks on a fresh database, ending with `ALL CHECKS PASSED`. Scenario 9 covers the SWE review fixes (including the past-dated Acct-Start). |
| `README.md`, `package.json`, `src/lib/project.ts`, `docs/SCHEMA-P2-DEV-02.md` | Engine overview, the new script, version `0.5.0`, health `job: P2-DEV-05`, and a pointer from the old "out of scope" note to this engine. |

## 2. Rules the engine enforces

All arithmetic uses integer seconds and integer bytes. No floating point touches a balance, and no AI arithmetic is involved.

### 2.1 Lifecycle (state machine)

| Phase | Persisted `trial_status` | Access | Reached by |
|---|---|---|---|
| `new_customer` | `new_customer` | the first connection starts the trial | registration |
| `trial_active` | `free_trial` | yes | first verified registration plus the first device authentication (cycle 1, 3,600 s) |
| `trial_exhausted` | `payment_required` | no; stays blocked on later days | 3,600 trial seconds used |
| `paid_active` | `paid_access` | yes | a server-verified payment. It activates only that package and never issues a trial. |
| `post_paid_trial_eligible` | `trial_eligible` | the next connection starts the trial | the **last** active paid grant was used up by usage (time or data) |
| `post_paid_trial_active` | `free_trial` | yes | connecting while eligible (cycle n ≥ 2) |
| `post_paid_trial_exhausted` | `payment_required` | no | the later trial's 3,600 s were used |

Every engine mutation ends with `syncTrialStatus`, which keeps the P2-DEV-02 `TRIAL_EDGES` check, and with `assertLifecycleTransition` against `LIFECYCLE_EDGES` (17 edges, each tagged spec / D4 / D6 / D7 / default). An illegal move rolls back the whole transaction. The persisted CHECK on `customers.trial_status` is unchanged; the seven phases are a finer view derived from the same facts plus the highest trial cycle number.

### 2.2 Decisions D4, D6, D7 and D8 as implemented

| # | Default (docs/SCHEMA-P2-DEV-02.md section 3) | Implementation | Tests |
|---|---|---|---|
| D4 | Stacking is allowed. Earliest expiry is used first. A later trial comes only when the **last** paid allowance is used up | `orderGrants`: paid before trial, then `valid_until`, then `activated_at`, then id. A tick that uses up one grant carries its remainder to the next. `maybeIssueLaterTrial` runs the moment a paid grant is used up, before any kept trial is charged, and is refused while another paid grant is active | `E-D4 …`, `E-ALLOC …`, `E-SWE1 …` |
| D6 | Paying while `trial_eligible` or during a trial **keeps** that trial and never duplicates it | Paid grants are always used before the trial grant. An eligible cycle stays eligible. `maybeIssueLaterTrial` refuses while a trial is open, and the `trial_cycles_one_open` index is the backstop | `E-D6 …` (both), `E-SWE1 …` |
| D7 | Validity expiry and refund/reversal **never** create trial eligibility | `evaluateExpiries` / `expireDueTx` call `expireEntitlementTx` (`ended_reason='validity_expired'`). Reversal (`ended_reason='reversed'`) goes through `recordPaymentReversal`. The DB trigger `trial_cycles_require_exhausted_paid` accepts only `time_exhausted` or `data_exhausted` | `E-VALID …`, `E-REFUND …`, `E-SWE3 …` (both) |
| D8 | Decimal data units | `units.ts`, with all balances in bytes. The tests check exact boundaries at 500,000,000 bytes and 2,000,000,000 bytes | `E-D8 …`, `A10 …` |

### 2.3 Package types: allowance and validity

- **Time** grants end with `time_exhausted` when the remaining seconds reach 0. Data is not limited.
- **Data** grants end with `data_exhausted` when the remaining bytes reach 0. Time is not limited.
- **Combined** grants end on **whichever limit is reached first**. If both are reached in the same tick, `time_exhausted` is recorded.
- **Validity.** A tick whose interval crosses a paid grant's `valid_until` is **split at that boundary**. `valid_until` is rounded up to the next whole second, so the grant covers the second in which it expires. Each segment is charged only to grants still valid at the segment's start. Seconds after expiry roll over to the next valid grant, or are left unbilled with `disconnectRequired` when none remains. Data in the tick is spread over the segments in proportion to their length, using integer arithmetic with an exact total. `evaluateExpiries(now[, {customerId}])` and every tick or session start expire grants that are past validity. Unused allowance is written off with a ledger `expiry` row. Other stacked grants and any kept trial keep their balances. Trials have no calendar validity, so there is no daily reset.

### 2.4 Account-level consumption across two devices

- `recordAccountingTick` receives the session's **cumulative** octet counters (the RADIUS model). The device interval is `[last accounted point, at)`.
- **Time is counted once per account.** The engine charges only `newlyCoveredSeconds(interval, covered)`. `covered` is every `usage_records` interval of the same account that overlaps this one (from either device, in any arrival order) plus every recorded service-interrupting WAN window. Two simultaneous devices therefore never double-count, and non-overlapping sessions add up exactly.
- **Data is aggregated.** The charge is the octet delta since the session's last accepted counters (a counter that goes backwards gives 0). Both devices draw on the same grant balance.
- **Idempotency and concurrency.** Each tick runs in one transaction that locks the customer row and then the session row. A tick with the same end time is `duplicate`, an older Interim is `stale`, and any tick for a closed session is `session_closed`; none of these writes anything. A **Stop that is older than the last interim** gives `stale_stop_closed`: the session closes at its last accounted point and no time is charged.
- **Router clock guard.** A tick or Acct-Start timestamped later than server now + `maxClockSkewSeconds` (300 s by default) gives `rejected_future_timestamp` (or `future_timestamp` for a start). It charges nothing, the session's watermark does not move, and an `audit_logs` row is written (`actor_type='radius'`, `action='accounting.future_timestamp_rejected'`, with the reported time, the server time and the tolerance). Correctly timed packets that follow still account normally. A future-dated Stop also closes the session at its watermark, so the session cannot stay open indefinitely. **Past-dated Acct-Start:** a Start timestamped earlier than server now − `maxStartLagSeconds` gives `past_start_timestamp`, writes an `audit_logs` row (`action='accounting.past_start_timestamp_rejected'`) and creates nothing (no session, no trial cycle, no device event), so a session can never begin in the past and have the gap charged by its first interim. `startDeviceSession` is the only code that creates a `radius_sessions` row. `usage_records UNIQUE (radius_session_id, source, period_end)` and `entitlement_ledger.idempotency_key UNIQUE` (`usage:<record>:<grant>:time|data`) are the database backstops. The tests fire concurrent duplicate ticks, concurrent ticks from both devices and concurrent duplicate webhooks.
- **Audit trail.** Each tick writes one `usage_records` row with the account seconds and per-direction octet deltas, plus append-only `entitlement_ledger` debit rows linked by `usage_record_id`. Trial debits also write `trial_history`.

### 2.5 WAN and session interruptions

- `recordWanInterruption({ interruptionId, wanLabel, startedAt, serviceInterrupted })` and `recordWanRestored(...)` write `network_events` rows (`wan_failover` / `wan_restored`, keyed by `details.interruption_id`). Both are idempotent. If `serviceInterrupted` is `true`, no connected second inside the window is ever charged. A window with no recorded restore stops excluding time `maxOpenInterruptionSeconds` (1 h by default) after it started, so a forgotten restore can never make usage free indefinitely. If it is `false` (Airtel failed and Starlink carried the traffic), the event is only logged and billing is unchanged.
- `recordSessionInterruption({ acctUniqueId, reason: 'wan_outage' | 'session_interrupted' })` closes the session at its **last accounted point**. The downtime is never charged, late packets are ignored, and the remaining balances carry over to the next session. It is idempotent.

## 3. Choices for SWE review (no schema change was needed)

1. **Outage windows** use the existing `network_events` table (`wan_failover` with `details.service_interrupted = true`, closed by `wan_restored` with the same `details.interruption_id`). There is no new table. If a dedicated table is preferred, that needs a migration.
2. **Carry-over rule (pro-rata, changed after review).** Usage within a tick counts as uniform. A grant that runs out mid-tick does so at the first fraction `f` at which one of its limits is reached (compared exactly with BigInt cross-multiplication). It is charged its remaining allowance in that dimension and `floor(usage × f)` in the other: that share is debited if the grant limits that dimension and absorbed free if it does not. Both residuals carry to the next grant. The total debit is never more than the actual usage (tested on 10,000 seeded cases).
3. **Policy values to confirm.** `maxClockSkewSeconds = 300`, `maxStartLagSeconds = 300` (follows `maxClockSkewSeconds` unless set), `maxOpenInterruptionSeconds = 3,600`, and the choice to **reject** (not clamp) a future-dated interim. These were picked by engineering and can be changed in `src/engine/options.ts` or per call.
4. **Abrupt interruptions favour the customer.** Data used between the last interim update and the interruption is not charged.
5. **Usage beyond every grant** is recorded in `usage_records` but not debited. The tick then returns `disconnectRequired: true`, and enforcement (Disconnect/CoA) belongs to P2-DEV-08. Until then, a session that the NAS keeps open after the account runs out could later be charged to a package bought afterwards. P2-DEV-08 must disconnect on `disconnectRequired`.
6. `startDeviceSession` creates the device's `radius_users` row as local bookkeeping (`status='disabled'`, `auth_method='undecided'`). It provisions nothing in FreeRADIUS.
7. `recordUsage` (P2-DEV-02, single entitlement, no spill) is kept unchanged for compatibility. The engine path is `recordAccountingTick`.
8. Balances are JS numbers checked to be safe integers (int8 is parsed as a number by both drivers). The limit is about 9 × 10^15 bytes or seconds, far above any package.

## 4. Spec acceptance table traceability

Source: `/workspace/pm/app-build-2/chatgpt-spec.md`, Message 10, section 8 "Testing requirements". All test names are in `tests/entitlement-engine-p2-dev-05.test.ts` unless another file is named.

| # | Spec test | Expected outcome | Test name(s) | Status |
|---|---|---|---|---|
| A01 | New customer connects | 60-minute trial starts | `A01 new customer connects: first registration + device authentication starts the 60-minute trial` | PASS |
| A02 | Customer disconnects after 20 minutes | 40 minutes remain | `A02 customer disconnects after 20 minutes: 40 minutes remain`; `E-WAN an abrupt session interruption preserves the trial balance across the reconnect` | PASS |
| A03 | Customer reconnects tomorrow | Remaining 40 minutes, not a fresh hour | `A03 customer reconnects tomorrow (and days later): the remaining 40 minutes, not a fresh hour` | PASS |
| A04 | Trial expires | Internet access blocked | `A04 trial expires: access blocked, and stays blocked the next day while unpaid` | PASS (engine decision `disconnectRequired` / `payment_required`; the live disconnect is P2-DEV-08) |
| A05 | Customer changes MAC | Existing account trial cannot reset | `A05 customer changes MAC: replacing the device cannot reset the account's trial` | PASS |
| A06 | Third device attempts connection | Registration rejected | `A06 third device attempts connection: registration rejected (2-device limit), no session possible`; also `tests/devices.test.ts` and `tests/portal-p2-dev-03.test.ts` | PASS |
| A07 | Paystack payment succeeds | Correct package activated | `A07 payment succeeds (local test double): exactly the purchased package is activated, never a trial` | PASS with the local stub verifier. Paystack test mode is P2-DEV-06 |
| A08 | Payment webhook is duplicated | No duplicate credit | `A08 payment webhook is duplicated (sequential and concurrent): no duplicate credit`; also `tests/payments.test.ts` | PASS |
| A09 | Payment fails | No access granted | `A09 payment fails: no access granted, no entitlement, no trial` | PASS |
| A10 | Data allowance reaches zero | Access suspended | `A10 data allowance reaches zero (exact decimal boundary, two devices): access suspended`; `E-COMB … DATA limit hits first …` | PASS |
| A11 | Airtel fails | Starlink takes over if available | `A11 Airtel fails and Starlink takes over (engine side): a failover with service kept is logged and billing is unchanged` | Engine side PASS. **The physical failover is N/A (needs live WAN/radio)** and is tested with the router/Omada work |
| A12 | WAN changes | Purchased balances preserved | `A12 WAN changes: an interrupted session keeps the unused time and data balances; late packets are ignored`; `E-WAN seconds inside a recorded service-interrupting WAN outage are never charged (two devices)` | PASS |
| A13 | Paid package is exhausted | Next trial becomes available | `A13 paid package is exhausted: the next 60-minute trial becomes available (and starts on connect)`; `E-D4 …` | PASS |
| A14 | Next trial is exhausted | Payment required again | `A14 next trial is exhausted: payment required again; paying restarts the cycle` | PASS |

### Other spec rules and dev-queue P2-DEV-05 scope

| Rule (source) | Test name(s) | Status |
|---|---|---|
| "Next day, unpaid: remains blocked" (Message 8, section 2) | `A04 …` | PASS |
| Payment activates only the purchased package and never issues a trial (Message 10, section 3C; dev-queue) | `A07 …`, `E-ORDER …` | PASS |
| Time, data and combined packages; combined ends on "whichever limit is reached first" (Message 10, section 3B) | `E-TIME …`, `A10 …`, `E-COMB … TIME limit hits first …`, `E-COMB … DATA limit hits first …` | PASS |
| Allowance vs validity; time is accumulated connected time, not reduced while disconnected (section 3B) | `E-VALID …` (both), `E-2DEV non-overlapping sessions sum …`, `A03 …` | PASS |
| Connected time counted once per account; data from both devices on one balance (Message 14, section 5) | `E-2DEV exact overlap …`, `E-2DEV partial overlap …`, `E-2DEV staggered disconnect with out-of-order delivery …`, `E-2DEV concurrent ticks …`, `A10 …` | PASS |
| The engine is transactional: no double credit from duplicate webhooks or simultaneous devices (Message 14, section 6) | `A08 …`, `E-IDEM duplicate and stale accounting ticks …`, `E-2DEV concurrent ticks …`, `E-AUDIT …` | PASS |
| Validity expiry and refunds do not earn a trial (D7) | `E-VALID validity expiry before allowance exhaustion …`, `E-REFUND …` | PASS |
| Stacked packages, earliest expiry first, trial only after the last (D4) | `E-D4 stacked packages …`, `E-VALID expiry keeps a still-valid stacked grant's balance untouched` | PASS |
| Paying while trial-eligible keeps the trial without duplicating it (D6) | `E-D6 paying while trial-eligible keeps that trial …`, `E-D6 paying during an active trial …` | PASS |
| Decimal data units (D8) | `E-D8 decimal data units …`, `A10 …` (500,000,000-byte boundary), `E-COMB … DATA …` (2,000,000,000) | PASS |
| Deterministic state machine; no path to a trial except first registration or paid exhaustion | `E-SM …` (both), plus the existing `tests/trial-state.test.ts` | PASS |
| Pure allocation and interval maths (no AI arithmetic) | `E-INT …`, `E-ALLOC …` (3 tests, one with 10,000 seeded cases), `E-SWE5 mixed stack …` | PASS |
| SWE review: the same result whatever the tick size (D6) | `E-SWE1 D6 single-tick vs split-tick equivalence: paid 600 s + kept trial 600 s, 1,300 s used, no cycle-2 trial either way` | PASS |
| SWE review: router clock ahead / stale Stop | `E-SWE2a router clock ahead: a future interim is rejected and audited, charges nothing, and later real packets still account`; `E-SWE2a a future-dated Stop closes the session at its watermark; a future Acct-Start is refused`; `E-SWE2b a Stop older than the last interim closes the session at the watermark with zero extra time` | PASS |
| SWE review: split at `valid_until` (D7) | `E-SWE3 a tick spanning valid_until is split: post-expiry seconds never hit the expired grant and earn no trial (D7)`; `E-SWE3 the post-expiry part of a split tick rolls over to the next valid grant` | PASS |
| SWE review: lock order | `E-SWE4 expireEntitlement locks the customer row before the entitlement row` | PASS |
| SWE repro R3 / R5 (open outage window, mixed-stack carry) | `E-SWE5 a service-interrupting WAN window with no recorded restore stops excluding time after maxOpenInterruptionSeconds`; `E-SWE5 mixed stack: a time-only grant running out mid-tick hands the pro-rata data to the data grant` | PASS |
| Live RADIUS accounting, Disconnect/CoA, Omada captive portal | n/a | **N/A: needs live radio** (P2-DEV-08 / P2-DEV-14) |

## 5. Verification commands

Re-run on the box on 2026-11-27 (WAT, UTC+1) after the section 8 fix, branch `feat/p2-dev-05-entitlement-engine`, Node 22. The full log is outside the repo at `/workspace/verif-p2dev05/verification-log.txt`.

| Command | Result |
|---|---|
| `npm run typecheck` | exit 0 |
| `npm test` | exit 0: **126 tests, 126 pass, 0 fail** (74 existing + 52 P2-DEV-05) |
| `npm run db:validate` | exit 0: 20/20 tables, every raw-SQL invariant rejected as expected, `SQL validation passed` (no new migration) |
| `npm run walkthrough:p2dev05` | exit 0: 9 scenarios, `ALL CHECKS PASSED (41 checks)` |
| `npm run build` | exit 0 |
| `npm run smoke` | exit 0: 14 routes returned HTTP 200, the rendered labels were present, the P2-DEV-03 and P2-DEV-04 HTTP walkthroughs both ended with `ALL CHECKS PASSED`, and the server was stopped |

```text
$ npm run walkthrough:p2dev05   (excerpt)
== 3. Two devices at once: time counted once per account, data summed (1 GB = 1,000,000,000 bytes)
  PASS  device 1 [0,600) charged / device 2 [300,900) charged = [600,300]
  PASS  device 1 [600,900) already covered by device 2 = 0
  PASS  account used 900 s (not 1,500) and exactly 1 GB = [900,1000000000]
  PASS  replayed accounting packet = "duplicate"
== 6. Stacking (D4): earliest-expiring first, spill across the boundary, trial only after the LAST
  PASS  900 s spill: 1-day grant first, rest to 7-day grant = [["1-day",600],["7-day",300]]
  PASS  no trial while another paid grant remains = [false,"paid_active"]
  PASS  last paid grant exhausted -> trial earned = [true,"post_paid_trial_eligible"]
  PASS  Acct-Start 30 days in the past: refused, no session created = [false,"past_start_timestamp",0]
  PASS  next normal Acct-Start + interim charges only real time (status, seconds, trial left) = ["applied",300,3300]
ALL CHECKS PASSED (41 checks)
```

## 6. Not done here (guardrails)

There is no P2-DEV-06 work: no Paystack client, no keys and no provider webhooks. There is also no deployment, no public URL, no spend, no RADIUS/Omada change, no Dell or network change, and no secrets. The engine is not yet called from any HTTP route. The dashboard still reads the P2-DEV-04 read models, and wiring it to `getAccountBalance` is a candidate for a later job.

## 7. SWE/Engineering review of `1b6655b`: fixes

The repro is `/workspace/review-p2dev05/repro.ts`. It was not modified (sha256 `8799517167bc8bef17c4e0245217dfc2fb4c02167d55801097321d66fdcc08fb`).

| # | Finding | Fix | Regression test(s) |
|---|---|---|---|
| 1 (blocking) | A single 1,300 s tick that used up a paid 600 s grant and a kept 600 s trial issued a cycle-2 trial. Two ticks (600 s + 700 s) did not. | `recordAccountingTick` now calls `maybeIssueLaterTrial` the moment a **paid** grant is used up, before any kept trial is charged. A kept, open trial therefore blocks a duplicate (D6), whatever the tick size. | `E-SWE1 …` (one tick and split ticks compared: both `trial_exhausted`, cycle 1 only, 1,200 s charged, 100 s unbilled); walkthrough scenario 9 |
| 2A (blocking) | A future router timestamp was accepted without limit (one interim charged 86,400 s, and later real packets were then `stale`). | Upper bound: server `now` + `maxClockSkewSeconds` (default 300, set in `src/engine/options.ts`; `now` can be injected per call or with `configureEngine`, and defaults to `new Date()`). A tick beyond the bound is **rejected** with `rejected_future_timestamp` and an `audit_logs` row; it charges nothing and the watermark does not move. A future Stop closes the session at its watermark. A future Acct-Start is refused (`future_timestamp`, also audited). | `E-SWE2a …` (both) |
| 2B (blocking) | A Stop older than the last interim returned `stale` and left the session `active` indefinitely. | It now returns `stale_stop_closed`: the session closes at its last accounted point (the same semantics as `recordSessionInterruption`) and no time is charged. | `E-SWE2b …` |
| 3 (high) | A tick spanning `valid_until` charged seconds after expiry to the expired grant. | The interval is split at each active paid grant's `valid_until` (rounded up to the whole second). Each segment is charged only to grants still valid at its start. Seconds after expiry roll over to the next grant or are left unbilled. Expiry by validity still never earns a trial (D7). Ledger idempotency keys now include the segment: `usage:<record>:<segment>:<grant>:time\|data`. | `E-SWE3 …` (both); walkthrough scenario 9 |
| 4 (high) | `expireEntitlement` locked the entitlement row before the customer row. | `expireEntitlementTx` now reads the owner without a lock, locks `customers` FOR UPDATE, and only then locks `entitlements` FOR UPDATE. This is the same order as ticks, payments and reversals. | `E-SWE4 …` (records the order of FOR UPDATE statements: customers first) |
| R3 (also reproduced) | A service-interrupting WAN window that was never restored made all later usage free, site-wide. | Such a window stops excluding time `maxOpenInterruptionSeconds` (default 3,600 s) after it started. | `E-SWE5 a service-interrupting WAN window …` |
| R5 (also reproduced) | Mixed stack: a time-only grant that ran out mid-tick swallowed the whole tick's data (1 GB was never charged to the data grant). | Pro-rata carry-over (section 3, item 2): the time-only grant absorbs only the data used while it covered the account (60/600 of the tick = 100 MB), and 900 MB moves to the data grant. | `E-SWE5 mixed stack …`; updated `E-ALLOC spill …` |
| R6 | Tie-break ordering | Already deterministic (`a,b / a,b`); unchanged. | `E-SWE5 mixed stack …` (order independence) |

### Repro output after the fixes

The repro's ticks use synthetic timestamps up to about 3 h ahead of the wall clock (R3 goes 30 days ahead). With the new clock guard, an unmodified run on the real wall clock correctly **rejects** those future packets. Every R1 tick after `t(300)` is rejected, so nothing is charged. R2's Stop at `t(590)` is rejected and closes the session at its watermark. R7's `connect` at about 1 h ahead is refused with `future_timestamp`, and the script throws there (exit 1). That is the guard working. The repro was therefore run unmodified, with a preload (outside the repo) that pins only the engine's server clock (`configureEngine({ now })`):

- `/workspace/verif-p2dev05/repro-clock-4h.ts`: server clock = wall clock + 4 h. Covers R1, R2, R4, R5, R6 and R7; R4's 1-day-ahead tick is still beyond the tolerance.
- `/workspace/verif-p2dev05/repro-clock-31d.ts`: server clock = wall clock + 31 days. Used for R3, whose tick is 30 days ahead.

After the section 8 fix both preloads also widen `maxStartLagSeconds` (1 day and 32 days), because the repro starts its sessions at its own `t(0)`, which is behind the shifted server clock. Re-run after the fix: identical output to the one below, exit 0 for both.

```text
[preload] engine server clock = wall clock + 4 h
R1 split=false: phase=trial_exhausted cycles=[{"cycle_number":1,"status":"exhausted"}]
R1 split=true: phase=trial_exhausted cycles=[{"cycle_number":1,"status":"exhausted"}]
R2 stop-before-last-interim: tick=stale_stop_closed session.status=stopped
R4 future tick: charged=undefined phase=trial_active; real tick at 300 -> applied
R5 allocation: {"debits":[{"grantId":"a",...,"seconds":60,"bytes":0,"exhaustedBy":"time"},{"grantId":"b",...,"seconds":0,"bytes":900000000,"exhaustedBy":null}],"unbilledSeconds":0,"unbilledBytes":0}
R6 tie order: a,b / a,b
R7 tick [vu-10, vu+7200]: charged=7203 debits=[4]
[preload] engine server clock = wall clock + 31 days
R3 open WAN window, 30 days later: accountSeconds=2588500 trialLeft=0
```

How to read it:
- **R1:** one tick and two ticks now give the same result.
- **R2:** the stale Stop closes the session.
- **R4:** the tick timestamped 1 day ahead is rejected (`charged=undefined`, so nothing was charged), and the next real tick is applied.
- **R5:** the data now moves to the data grant.
- **R7:** only the 4 s before the boundary (`valid_until` rounded up) are charged to the expiring grant. The rest of the 7,203 account seconds are unbilled, the grant expires by validity, and no trial is earned.
- **R3:** only the first 3,600 s of the open window are excluded (2,592,100 − 3,600 = 2,588,500 s), so usage is no longer free.

Before the fixes the repro printed: R1 `post_paid_trial_eligible` (cycle 2) vs `trial_exhausted`; R2 `stale`/`active`; R3 `accountSeconds=100 trialLeft=3500`; R4 `charged=86400`, then `stale`; R5 `bytes 0` with nothing carried; R7 `debits=[7202]`.

## 8. SWE/Engineering re-review of `4412f04`: past-dated Acct-Start

The repro is `/workspace/review-p2dev05/repro2.ts`. It was not modified (sha256 `180bdfa230820945c467c492e150527c1c80cb3b71e804764c6522616bbfb526`). All earlier fixes and R3/R5 passed the re-review.

| Finding | Fix | Regression test(s) |
|---|---|---|
| R4c (blocking): `startDeviceSession` checked the upper bound only. A Start dated in the past (router RTC reset after a power cut, or a long-delayed Start) was stored as `started_at`, and the next normal interim charged the whole gap: a Start dated 30 days ago charged 2,592,300 s in one tick and exhausted the trial. | Lower bound in `startDeviceSession`: an Acct-Start with `at < server now − maxStartLagSeconds` is refused with `past_start_timestamp`. `maxStartLagSeconds` is set in `src/engine/options.ts` next to `maxClockSkewSeconds` and defaults to it (300 s); it can be set per call or with `configureEngine`. The refusal writes one `audit_logs` row (`actor_type='radius'`, `action='accounting.past_start_timestamp_rejected'`, entity = the device, with the reported time, server time, tolerance, acct_unique_id and customer). The check runs before anything is written, so no session, trial cycle or device event is created and the balance is untouched; a later correctly timed Start (even with the same Acct-Session-Id) creates a fresh session. A replay of an already-accepted Start still returns the existing session (`duplicate`), unchanged. Other paths checked: `startDeviceSession` is the only place a `radius_sessions` row is inserted; `recordAccountingTick` and `recordSessionInterruption` never create sessions and only advance from the stored watermark of an accepted session, so they cannot bypass the bound. | `E-SWE6 a past-dated Acct-Start (30 days ago) is rejected and audited, creates no session, and leaves the balance untouched` (paid customer: audit row contents, zero deduction, then a normal Start + interim charges exactly 300 s to the paid grant); `E-SWE6 a past-dated Acct-Start on a brand-new account starts no trial; the lag bound is inclusive and configurable`; `E-SWE6 maxStartLagSeconds defaults to maxClockSkewSeconds (300 s)`; walkthrough scenario 9 (2 new checks) |

The test file and the walkthrough run on a synthetic timeline (server clock pinned 30 days ahead, Starts at BASE..BASE+few days), so they set `maxStartLagSeconds: 31 * DAY` in their `configureEngine` call. The new guard tests pass the production 300 s tolerance per call.

### repro2 output after the fix

Run unmodified: R1–R4b print as before, then R4c's `connect` helper throws `Error: past_start_timestamp` (exit 1). That is the fix working: the repro's own helper throws whenever a Start is refused, so the script stops there and R5–R8 do not run.

```text
R4b ahead+600s: interims=rejected_future_timestamp,rejected_future_timestamp,rejected_future_timestamp stop=rejected_future_timestamp/closed=true; trialLeft=3600 (used ~2400 s, 4 GB)
file:///workspace/review-p2dev05/repro2.ts:20
  if (!r.ok) throw new Error(r.reason); return r.session;
Error: past_start_timestamp
```

To show the remaining sections, a derived copy outside the repo (`/workspace/verif-p2dev05/repro2-r4c-caught.ts`) changes only R4c: it records the refused Start instead of throwing, then sends a normal Start at `t(0)` and an interim at `t(300)`. Exit 0:

```text
R4c Start 30 days in the past: ok=false past_start_timestamp sessions=0 audit rows=1; then normal Start at 0 + interim at 300: applied charged=300 phase=trial_active
R5 fuzz: 200000 cases, 0 failures
R7 rem=100000: applied charged=7205 debits=[5] unbilled=7200 grant=expired/validity_expired/5 cycles=["1:exhausted"] laterTrial=false
R7 rem=100: applied charged=7205 debits=[5] unbilled=7200 grant=expired/validity_expired/5 cycles=["1:exhausted"] laterTrial=false
R8 expireEntitlement: payment_required
```

Before the fix: `R4c Start 30 days in the past: applied charged=2592300 phase=trial_exhausted`. (R7's 4 or 5 s before the boundary depends on where the wall-clock millisecond falls when `valid_until` is rounded up; it varies between runs and is unrelated to this fix.)
