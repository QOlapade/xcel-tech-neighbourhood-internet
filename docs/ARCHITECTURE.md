# Xcel Tech Neighbourhood Internet: technical architecture (draft for sign-off)

| | |
|---|---|
| Product | Xcel Tech Neighbourhood Internet |
| Service brand | Xcel Tech |
| Business operator | Excel Palace Global Concept |
| Job | P2-DEV-01, architecture specification and development-repo bootstrap |
| Status | **Draft. Needs Quadri's sign-off before P2-DEV-02 starts.** |
| Written | Thursday 26 November 2026 (WAT) |
| Sources | `/workspace/pm/app-build-2/chatgpt-spec.md` (verbatim ChatGPT share "Remember network devices", read in full; Version 1.1 "Final Technical Architecture and Implementation Blueprint" plus the later Proxmox plan) and `/workspace/pm/app-build-2/plan.md` |

This document only uses facts from those two sources. If a source leaves a fact open, the document lists it as an open decision in section 13 and does not guess. Package names, allowances, validity periods, naira figures, bandwidth examples, VLAN IDs, VM sizes and the Omada version 6.3.0.112 all come from the share. Wherever the share calls a value illustrative or proposed, this document does the same.

Nothing in this job is deployed, published, purchased or installed on the Dell OptiPlex 3050. The job does not touch the live home network or collect payments.

---

## 1. What the product is

The product is a self-hosted, paid neighbourhood Wi-Fi hotspot built on Quadri's existing Omada network and Dell OptiPlex 3050 SFF. It has its own customer accounts, phone authentication, billing, payment verification, access enforcement and monitoring. It runs **independently of CultivaNode**, with its own application, database, network policies and operational records, and it must not disrupt the existing home network.

It is not a password-shared home network, a nationwide ISP or a commercial launch. A public paid launch waits for the gates in section 11.

## 2. Customer journey

```
 Open public SSID (no Wi-Fi password)
        │
        ▼
 Branded captive portal opens automatically      ← pre-auth: portal, DNS, DHCP, payment/OTP endpoints only
        │
        ▼
 Mobile number → OTP verified → device registered (max 2 per account)
        │
        ▼
 FIRST 60-minute free trial starts (first successful registration + device authentication)
   • disconnecting does not reset it; remaining minutes are kept
   • waiting until the next day does NOT issue a new trial
        │  trial reaches 0
        ▼
 Internet suspended → redirected to package selection
        │
        ▼
 Customer picks a time / data / combined package → Paystack checkout (test mode in development)
        │
        ▼
 SERVER verifies (webhook signature + independent verify call: status, reference, currency, exact amount)
        │  verified only
        ▼
 Paid allowance credited → access restored (subject to the 2-device limit)
        │  paid allowance exhausted (time or data, whichever first for combined)
        ▼
 Access suspended → customer becomes eligible for ONE further 60-minute trial
        │  that trial exhausted
        ▼
 Payment required again → (loop back to package selection)
```

The customer dashboard shows remaining minutes and data, connected devices, package expiry, account or trial status, and payment history. It also has a network status indicator, a support contact, service terms, and an explanation of how allowances are used up. That copy is pending Bola, and the visual treatment is pending Tola's Xcel Tech kit.

## 3. Confirmed requirements

These requirements were agreed in the share and recorded in the plan.

| Requirement | Agreed configuration |
|---|---|
| Billing model | Time-based, data-based and **combined** packages |
| Registration | Mobile number + OTP + device registration; **one verified phone number per account** |
| Devices | **Maximum two** registered devices per account. A third device is rejected. Both devices **share one balance** |
| Shared time | Connected time is deducted **once per account while at least one device is connected**, not once per device |
| Shared data | Data use from both devices is added together and taken from the same allowance |
| Free trial | **60 accumulated connected minutes**. Disconnecting keeps the remainder. There is **no daily reset** |
| Later trials | Issued only after a **paid allowance is fully used up**. A successful payment never issues a trial |
| Paid access | Turned on automatically, but only after a **server-verified** payment |
| Expiry | Automatic disconnection |
| Payment gateway | **Paystack** is the intended primary gateway, behind a provider-independent layer. Test mode only until the live-payments gate opens |
| Branding | Existing **Xcel Tech** brand, operated by **Excel Palace Global Concept**. Tola owns the kit and logo, so this repo uses a labelled placeholder |
| Coverage aim | Indoor and outdoor. No indoor AP is installed today, and buying one is a spend decision |
| WAN | Airtel (primary, active) and Starlink Residential (backup, awaiting renewal) |
| Controller | On-premises Omada Software Controller. The share named Omada Network Application 6.3.0.112 as the latest listed release on 26 Nov 2026; check again at install time |
| Server | Dell OptiPlex 3050 SFF, i5-7400T, 16 GB RAM, Debian installed now, SSD + HDD with 512 GB combined (individual sizes unknown) |

Other product rules from the share:

- **Allowance and validity are separate.** The share's example is a 6-hour package that means six accumulated hours of use, valid for seven calendar days. Time packages only count connected time, never calendar time while the customer is disconnected.
- **Combined packages end at whichever limit is reached first.**
- **Prices are data, not code.** Packages and prices can be changed without changing application code. The browser can never set or change an amount.
- **The account is the identity, not the MAC.** Changing a MAC, reinstalling a browser or registering a different device must not reset trial eligibility. Because of private MAC randomisation, a device-replacement process is needed.
- **Balances survive WAN failover.** A switch from Airtel to Starlink, or a reconnection, must not cancel or reduce a purchased package.
- **Enforcement continues if the payment application is temporarily unavailable.** Existing session expiry rules must still be applied.

## 4. System architecture

```
 Customer devices (Android, iPhone, tablets, laptops)
        │ Wi-Fi: dedicated open public SSID, client isolation
        ▼
 Omada APs: EAP110 Outdoor (existing) + indoor Omada AP (not yet purchased)
        │
 TL-SG2210P managed PoE switch ── VLAN distribution
        │
 ER605 V2 gateway ── guest VLAN, firewall, dual-WAN (Airtel primary / Starlink backup)
        │
 Dell OptiPlex 3050 SFF (later: Proxmox VE)
   ├─ VM 101 Debian 12: Omada Software Controller (native .deb), Controller backups
   └─ VM 100 Ubuntu 24.04: Docker Compose
        ├─ Next.js + TypeScript: customer captive portal + private admin dashboard
        ├─ Node.js API: accounts, OTP, entitlements, payment service, network orchestration
        ├─ PostgreSQL: authoritative source of truth (customers, trials, entitlements, ledger)
        ├─ FreeRADIUS: authentication, accounting, RFC 5176 Disconnect/CoA client
        ├─ Redis + background workers: usage calculation, expiry enforcement, jobs
        └─ Nginx or Caddy: reverse proxy + HTTPS (Let's Encrypt, once a domain is approved)
                         │
                         ▼
        Paystack (test mode) via a provider-independent payment layer; OTP provider (TBD)
```

### 4.1 Omada vs application split

The share's critical rule is that **Omada controls network access, and the application controls accounts, trials, payments and billing.**

| System | Responsibility |
|---|---|
| Omada Controller + APs + ER605 | AP and hotspot management, SSID, VLANs, client isolation, external-portal redirect, enforcing RADIUS decisions at the NAS |
| External portal (Next.js) | Customer login, registration, package selection, checkout start, dashboard |
| Node.js API | OTP, device slots, trial and entitlement state machine, payment verification, admin operations |
| FreeRADIUS | Authentication and session authorisation, accounting (start / interim / stop), Disconnect/CoA requests |
| PostgreSQL (local) | Customers, devices, packages, payments, entitlements, ledger, trials, sessions, usage, audit |
| Session worker | Usage calculation (de-duplicated per account), expiry and quota enforcement |

- **Local PostgreSQL is the only source of truth** for entitlements and session state. The share advises against depending on Supabase or any cloud database for real-time enforcement, so that a cloud outage cannot grant access or erase balances. Cloud services may still be used later for encrypted backups and monitoring.
- A Controller restart, Controller upgrade or application update **must not destroy** customer balances, trial eligibility or payment records. The Controller keeps its own backups, separate from the hotspot database.
- MongoDB (used by the Controller), PostgreSQL and Redis are never exposed to the internet or to the guest network.

### 4.2 Application stack

The stack below applies unless Quadri signs off a different one.

| Layer | Choice | This repo (P2-DEV-01) |
|---|---|---|
| Portal + admin UI | Next.js (App Router) + TypeScript, mobile-first | Placeholder screens only |
| API | Node.js (Next.js route handlers to start; a separate Node service can be split out later if needed) | `/api/health` only |
| Database | PostgreSQL (local) | Draft SQL in `db/migrations/` |
| Network auth | FreeRADIUS | Not started (P2-DEV-08, lab) |
| Jobs | Redis + workers | Not started |
| Proxy / TLS | Nginx or Caddy + Let's Encrypt | Not started (needs a domain) |
| Payments | Provider-independent layer, Paystack first, test mode | Not started (P2-DEV-06) |
| Deployment | Docker Compose in the Ubuntu VM | Not started; no deploy in this job |

## 5. Data model (Version 1.1, 20 tables)

The SQL is in `db/migrations/0001…0010`, finalised and tested in P2-DEV-02 (full column reference: `docs/SCHEMA-P2-DEV-02.md`). Illustrative seed data is in `db/seeds/001_illustrative_fixtures.sql`. The schema follows the Version 1.1 module list. The Version 1.0 concept of `purchases` is covered by `payment_transactions` (kind `charge`) together with the `entitlements` row that a verified charge creates, so no separate table is needed.

| Module | Table | Purpose and key constraints |
|---|---|---|
| Customer management | `customers` | One account per verified phone (`phone_e164` UNIQUE). Persistent `trial_status` and `trial_cycle_count`. A customer cannot leave `new_customer` without a verified phone |
| | `phone_verifications` | OTP attempts. Only **hashed** codes are stored. The provider is free text so a dev stub can be recorded |
| Device management | `registered_devices` | `slot IN (1,2)` plus a partial UNIQUE index on (customer, slot) for active devices, which **rejects a third device** in the database. Statuses `removed` and `replaced` (with `replaced_by_device_id`) cover MAC randomisation. A MAC can be active on only one account |
| | `device_events` | Append-only (trigger). Includes `third_device_rejected`, `mac_changed` and `replacement_requested` |
| Packages | `packages` | Price lives here (`price_minor`, kobo). Type check: time needs only a time allowance, data needs only a data allowance, combined needs both. `validity_seconds` is separate from the allowance. Rows with `approval_status = 'fixture'` can never be `is_sellable` |
| | `package_rules` | Per-package policy, such as bandwidth caps |
| Payments | `payment_transactions` | **`provider_reference` is UNIQUE**, both per provider and globally. Amount and currency are copied from `packages` by the server. `status = 'success'` is only allowed when `verified_status = 'success'`, `verified_amount_minor = amount_minor` and `verified_currency = currency`. **Once settled, a row cannot be updated or deleted** (trigger); corrections are new `kind = 'reversal'` rows |
| | `payment_webhooks` | Every delivery is stored, duplicates included. A partial UNIQUE index on (provider, idempotency_key) where `processing_result = 'credited'` means **at most one delivery per key can ever credit** |
| Billing | `entitlements` | One usable allowance, either `paid` (needs exactly one verified successful charge, UNIQUE, checked by trigger) or `trial` (needs a trial cycle and **must not** reference a payment). Both devices draw on the same row |
| | `entitlement_ledger` | Append-only credits and debits. Every row has a UNIQUE `idempotency_key`. **At most one `credit` per payment** (partial UNIQUE). Reversals point to the entry they reverse |
| Trials | `trial_cycles` | 3600 s allowance. The only issue reasons are `first_registration` (once per customer, ever) and `paid_allowance_exhausted` (once per exhausted paid entitlement, checked by trigger). At most one open trial per customer. There is no "payment" reason |
| | `trial_history` | Append-only events: issued, started, usage_recorded, session_stopped, exhausted |
| Authentication | `radius_users` | One RADIUS identity per registered device. The credential is stored only as a hash. The auth method stays `undecided` until the lab job |
| | `radius_sessions` | Accounting sessions (start, interim, stop), octets, session time, and the result of any Disconnect request (`ack`, `nak`, `timeout`, `not_supported`). The result is recorded, never assumed |
| Network | `access_points` | AP inventory. Revision, firmware, MAC and IP stay NULL until discovery |
| | `network_events` | Append-only: WAN failover and restore, AP up and down, Controller restart, Disconnect/CoA sent and replies |
| Monitoring | `usage_records` | Accounting intervals, idempotent per (session, source, period_end). `account_connected_seconds` is the de-duplicated account-level time |
| | `service_health` | Health checks for app, PostgreSQL, FreeRADIUS, Redis, Controller, payment provider, OTP provider, and both WANs |
| Administration | `admin_users` | Hashed passwords, roles, MFA fields (method is an open decision) |
| | `audit_logs` | Append-only admin, financial and system audit trail |

`npm run db:validate` applies every migration and the seed to a throwaway in-memory PostgreSQL (PGlite). It then checks that duplicate references, a third device, an unverified "success", edits to settled payments or ledger rows, double credits, trials linked to payments, and early "later trials" are all rejected. The full schema and contract test suite (`npm test`) was added in P2-DEV-02.

## 6. Trial and entitlement state machine

The per-customer state is `customers.trial_status`, which is persisted in PostgreSQL and never stored in the browser or on the device.

```mermaid
stateDiagram-v2
    [*] --> new_customer: phone verified, device registered
    new_customer --> free_trial: first verified connection (trial cycle 1 issued + started)
    free_trial --> payment_required: 60 trial minutes exhausted
    payment_required --> paid_access: server-verified successful payment
    paid_access --> paid_access: another verified payment (adds a paid entitlement, NOT a trial)
    paid_access --> trial_eligible: last active paid allowance exhausted (time/data)
    paid_access --> payment_required: paid allowance expired by validity or reversed (no trial, see decision D7)
    trial_eligible --> free_trial: customer connects, next trial cycle starts
    free_trial --> payment_required: trial exhausted
    trial_eligible --> paid_access: customer pays before using the trial (see decision D6)
```

Deterministic rules. Each one is enforced in the schema where possible, and the rest is engine logic for P2-DEV-05.

1. **First trial:** created exactly once per customer (`issued_reason = 'first_registration'`, partial UNIQUE), at the first successful registration and device authentication.
2. **No reset:** a trial has no calendar expiry (`valid_until` is NULL for trial entitlements). Disconnecting stops deduction, and reconnecting the next day continues from the remaining seconds.
3. **Payments never issue trials:** a successful payment creates one `paid` entitlement only. A `trial` entitlement cannot carry a `payment_transaction_id` (CHECK), and there is no trial issue reason tied to payment.
4. **Later trials:** created only when a **paid** entitlement of the same customer reaches `exhausted` with `ended_reason` of `time_exhausted` or `data_exhausted`. There is at most one later trial per exhausted paid entitlement (UNIQUE `triggering_entitlement_id` plus an insert trigger).
5. **After a later trial runs out:** the state becomes `payment_required`, and no further trial can be issued until another paid allowance has been used up.
6. **One open trial at a time:** a partial UNIQUE index allows only one trial per customer in `eligible` or `active`.
7. **Accounting order:** while a trial or paid allowance is consumed, every debit is a ledger row with a UNIQUE idempotency key. The usage worker uses a single transaction to update the entitlement counters, write the ledger rows and, when a limit is reached, move the customer to the next state and request disconnection.
8. **Combined packages:** the first limit reached (time or data) exhausts the entitlement.
9. **Validity:** a paid entitlement expires at `valid_until` even if allowance remains. Whether expiry by validity also makes the customer trial-eligible is **not stated in the share**, so it is decision D7.

### Acceptance scenarios from the share (to be automated in P2-DEV-05)

| Test | Expected outcome |
|---|---|
| New customer connects | 60-minute trial starts |
| Disconnects after 20 minutes | 40 minutes remain |
| Reconnects the next day | Remaining 40 minutes, not a fresh hour |
| Trial expires | Internet access blocked |
| Customer changes MAC | Existing account trial cannot reset |
| Third device attempts connection | Registration rejected |
| Paystack payment succeeds | Correct package activated |
| Payment webhook is duplicated | No duplicate credit |
| Payment fails | No access granted |
| Data allowance reaches zero | Access suspended |
| Airtel fails | Starlink takes over if available (network test, real hardware) |
| WAN changes | Purchased balances preserved |
| Paid package is exhausted | Next trial becomes available |
| Next trial is exhausted | Payment required again |

The later blueprint also requires proof, on the real ER605, Controller and AP firmware, that session expiry and data-quota enforcement work. It also requires proof that two devices connected at the same time cannot consume the same entitlement incorrectly.

## 7. Two-device sharing

- Each account has slots 1 and 2. A third registration is rejected and logged as a `device_events.third_device_rejected` row.
- Both devices draw from **one** entitlement balance.
- **Time:** the worker merges overlapping device sessions into a single account-level connected interval (`usage_records.account_connected_seconds`), so two devices online for 10 minutes deduct 10 minutes, not 20.
- **Data:** octets from both devices' sessions are added together.
- **Concurrency:** entitlement updates happen in one transaction that locks the customer's active entitlement row (`SELECT … FOR UPDATE`). Ledger idempotency keys stop retried accounting packets from debiting twice.
- **MAC randomisation and device replacement:** the hook is the `replaced` status plus `replaced_by_device_id`, together with `replacement_requested` events. The **policy** (how often, whether self-service or admin-approved) has not been approved, so it is decision D5. Replacing a device never touches trial history.

## 8. Payments: server-verified and idempotent

The provider-independent payment service has Paystack as the first adapter, in test mode only. Flow:

1. The customer picks a package. **The server reads the price from `packages`.** The browser sends only a package id, never an amount.
2. The server starts the transaction with the provider using the **secret key, which stays server-side only** and never reaches the frontend or a public config file. It stores `payment_transactions` with a **UNIQUE reference**, the amount and the currency.
3. The customer completes checkout on Paystack.
4. **The browser redirect or callback page only shows "checking your payment".** It never grants access.
5. The webhook handler stores the raw delivery (`payment_webhooks`) and **validates the signature**. It then **independently verifies** the transaction with the provider: status is success, the reference matches, the currency matches, and the **amount exactly** equals the stored `amount_minor`.
6. In one database transaction, the handler marks the payment `success` with the verified fields (the CHECK rejects a mismatch), creates one `paid` entitlement (UNIQUE per payment), writes one ledger `credit` (partial UNIQUE per payment), sets that delivery to `credited` (partial UNIQUE per idempotency key), and moves the customer to `paid_access`.
7. RADIUS authorisation is then allowed for the account's registered devices.

**Duplicate webhooks:** the second delivery of the same event is stored, but the unique constraints stop it from creating a second entitlement or credit, so it is marked `duplicate_ignored`. **Failed or abandoned payments** never create an entitlement. **Settled payments are append-only.** Refunds and corrections are `reversal` rows, plus a ledger `reversal` that revokes the remaining allowance. The refund policy itself is an open decision.

Paystack's live activation is awaiting review, according to the share. Development continues in test mode, using Paystack test keys that Quadri supplies or a recorded test double. **No live keys and no live collection** until the live-payments gate opens.

## 9. FreeRADIUS, accounting and RFC 5176 Disconnect/CoA

- **Integration path in the share:** Omada's external captive portal plus RADIUS authentication. TP-Link documents this workflow for Controller 4.1.5 and later, subject to hardware and firmware compatibility.
- **Authentication:** FreeRADIUS answers Access-Requests for a registered device of an account that has an active trial or paid entitlement. The exact identity scheme (MAC auth, portal-issued token, or something else) is decided in the lab job.
- **Accounting:** Accounting-Start, Interim-Update and Stop feed `radius_sessions` and `usage_records`. Time packages can use session-time limits. **Data packages must rely on accounting counters** and the worker's enforcement.
- **Disconnection:** when an allowance or trial runs out, the worker sends an **RFC 5176 Disconnect-Request** (or CoA) to the NAS and records the reply (`ack`, `nak` or `timeout`) in `radius_sessions` and `network_events`.

> **Firmware caveat.** The share does not say exactly how Omada ER605 V2, EAP110 Outdoor, a future EAP610-class indoor AP, or Omada Controller 6.x handle RADIUS Disconnect/CoA, interim accounting intervals and data-quota enforcement. **Do not assume it.** That behaviour must be proven on the real Controller and AP firmware in a lab job, then on a closed test SSID, before enforcement is called production-ready. If Disconnect/CoA turns out to be unsupported or unreliable on a device, a fallback (for example short session timeouts with re-authorisation, or the Controller API) must be designed and approved at that point. This document does not choose one.

## 10. Later host layout: Proxmox on the Dell (nothing installed in P2-DEV-01)

This is the share's later recommendation. It is a **destructive host change** behind its own gate, and it happens only after hardware discovery, a confirmed backup, and Quadri's explicit yes to that exact change.

| Layer | Recommendation (provisional starting values) |
|---|---|
| Hypervisor | Proxmox VE on bare metal, installed on the **SSD only** (the share suggests temporarily disconnecting the HDD during install). ext4 with LVM-thin, not ZFS. Hostname example `pve.xceltech.local`, time zone Africa/Lagos, static IP or DHCP reservation. Check BIOS for Intel VT and AHCI first |
| Proxmox UI | `https://<PROXMOX-IP>:8006`. **Never** exposed to the internet or the guest network; reachable only from VLAN 40 or a secure admin VPN |
| VM 100: application | Ubuntu Server 24.04 LTS, 3 vCPU, 8 GB RAM, 120 GB disk, VirtIO SCSI, VirtIO NIC on the management/server VLAN, UEFI. Runs Docker Compose (portal, API, PostgreSQL, FreeRADIUS, Redis, workers, proxy) |
| VM 101: controller | Debian 12, 1 vCPU, 2 GB RAM, 32 GB disk, VirtIO SCSI, management VLAN, UEFI. Omada Software Controller as a **native Debian `.deb`**, not Docker |
| Headroom | Do not allocate all 16 GB to VMs. No Windows VM. RAM upgrade to 32 GB (the OptiPlex 3050 SFF maximum) is optional spend later |
| Storage roles | SSD holds Proxmox and the active VM disks. HDD holds VM backups, database exports and archived logs. An external or remote copy is needed for disaster recovery. Backups count only once a restore has been tested |
| Storage upgrade | The share favours a 500 GB or 1 TB SSD later. The M.2 slot needs a PCIe NVMe drive. This is a spend decision |

**These allocations are provisional.** Only the combined 512 GB figure is known, so the share explicitly refuses to assume the SSD is big enough for a given allocation. Final sizes, disk names and install steps depend on the hardware discovery checklist (`docs/HARDWARE-DISCOVERY-CHECKLIST.md`, P2-DEV-09). The share's earlier allocation (Ubuntu 4 vCPU / 8 GB, Debian 2 vCPU / 2 GB) is superseded.

Installation order from the share: (1) hardware inspection and backup, (2) Proxmox on the SSD, (3) HDD backup storage plus a backup and restore test, (4) Debian VM and Controller, then adopt the existing devices, (5) Ubuntu VM and app stack, (6) network integration, (7) commercial testing. No subscriptions are sold until quota-enforcement and payment-verification tests pass.

## 11. Network segmentation and isolation (design only, not a live change)

The VLAN IDs below are **proposals from the share, not existing configuration.** They must be reconciled with the live ER605 and TL-SG2210P configuration, which is captured in discovery, before any change. Any change needs an approved network-change plan, a backup, and the destructive-change gate. **This job changes nothing on the live network.**

| VLAN (proposed) | Purpose | Access |
|---|---|---|
| 10 | Private home network | Trusted devices |
| 20 | Server infrastructure | Restricted administration (Dell, portal, RADIUS, database) |
| 30 | Public hotspot (Xcel Tech customers) | Customer internet only, after authorisation |
| 40 | Network management | Omada, Proxmox, administration |

Isolation rules:

- The guest network (VLAN 30) is **untrusted** and **denied by default** to VLAN 10 (home LAN), VLAN 40 (management), Proxmox (`:8006`), the Omada management interface, PostgreSQL, Redis, the Controller's MongoDB, and server administration ports.
- **CultivaNode stays separate.** The hotspot has its own application, database and network policy, and guest clients must not be able to reach CultivaNode hosts or services. CultivaNode's exact location on the network is unknown and is captured in discovery.
- **Pre-authentication access** is limited to the captive portal, DNS, DHCP and the exact destinations needed for registration and payment (OTP and Paystack endpoints). Unauthenticated clients never get open internet.
- **Client isolation** is on, so customers cannot see each other's devices.
- Per-user bandwidth limits start conservative. The share's 5 Mbps down / 2 Mbps up figure is illustrative.
- Airtel is the primary WAN, with Starlink as backup once renewed. Failover may interrupt sessions or change public IPs, but balances are counted independently of the WAN, so nothing purchased is lost.
- Admin login requires MFA. Database backups are encrypted. Access, payment and disconnection events are logged centrally. Suspicious authentication attempts are blocked automatically.

## 12. Out of scope and gated items

| Item | Gate | Status |
|---|---|---|
| Live payment collection, Paystack live keys | Live payments (Quadri) | Closed. Paystack activation awaiting review |
| Paystack compliance follow-up, settlement bank account (CAC name vs personal) | Quadri decision; publish gate for any message | Open |
| Indoor AP (EAP610-class recommended, no SKU or price approved) | Spend | Not purchased |
| Storage / RAM upgrade, UPS | Spend | Not purchased |
| Domain (`wifi.xceltech...` proposed) + HTTPS | Spend | Not chosen |
| SMS OTP provider | Spend | Not chosen. Dev stub only |
| Proxmox install, disk wipe, Controller migration, VLAN changes | Destructive host change | Not started. Discovery first |
| Neighbour-facing SSID, public portal URL | Publish | Not started |
| Trusted-user pilot, commercial launch | Sign-off + commercial launch | Not started |
| NCC hotspot registration and authorisation, ISP licensing, Airtel / Starlink resale permission | Commercial launch (formal gate before taking public payments) | Open. Tunde can draft research, Quadri decides |
| Privacy (NDPA), acceptable-use, refund wording | Before any real customer data | Open |
| Official packages and prices | Sign-off | Open. Only illustrative fixtures exist |
| Applying the Xcel Tech brand kit | Tola, after sign-off | Placeholder header only |

## 13. Pending environment variables

The names are in `.env.example`, and **every value is blank**. Each value is **pending Quadri's account or spend approval**, and no value is committed. The placeholder app needs none of them.

| Variable | Purpose | Pending |
|---|---|---|
| `DATABASE_URL` | Local PostgreSQL connection | Local dev DB setup (P2-DEV-02) |
| `PAYMENT_PROVIDER`, `PAYSTACK_SECRET_KEY`, `PAYSTACK_PUBLIC_KEY`, `PAYSTACK_WEBHOOK_SECRET`, `PAYMENT_CALLBACK_BASE_URL`, `PAYSTACK_API_BASE_URL` | Payment layer (`src/payments/`, P2-DEV-06), Paystack **test** keys only (`sk_live_` / `pk_live_` refused: `live_payments_closed`) | Quadri supplies test keys, or the local test double is used (default) |
| `OTP_PROVIDER`, `OTP_PROVIDER_API_KEY`, `OTP_SENDER_ID` | SMS OTP | Provider choice + spend |
| `PUBLIC_PORTAL_URL`, `ADMIN_PORTAL_URL` | Portal and admin addresses | Domain choice + spend |
| `RADIUS_SHARED_SECRET`, `RADIUS_DYNAUTH_PORT` | FreeRADIUS ↔ NAS secret, Disconnect/CoA port | Lab job; generated locally, never committed |
| `OMADA_CONTROLLER_URL`, `OMADA_CONTROLLER_CLIENT_ID`, `OMADA_CONTROLLER_CLIENT_SECRET` | Controller API, if used | Controller install / discovery |
| `REDIS_URL` | Jobs and coordination | Later job |
| `ADMIN_SESSION_SECRET`, `CUSTOMER_SESSION_SECRET` | Session signing | Generated per environment, never committed |

## 14. Open technical decisions for Quadri

These are grounded in `plan.md` ("Open decisions for Quadri") and the share. Items marked **before P2-DEV-02** affect the schema work directly.

| # | Decision | Why it matters | When |
|---|---|---|---|
| D1 | **Sign off this architecture**, including the stack (Next.js + TypeScript, Node.js API, local PostgreSQL, FreeRADIUS, Redis, Nginx or Caddy, Paystack behind a provider-independent layer, on-prem Omada) and the later Proxmox + Ubuntu 24.04 + Debian 12 layout | Required before any later Project 2 job | Before P2-DEV-02 |
| D2 | Confirm the MVP scope in the plan (portal, OTP + 2 devices, trial state machine, time/data/combined packages, Paystack test mode, admin dashboard, Omada + FreeRADIUS preparation) | Scope of jobs 02–09 | Before P2-DEV-02 |
| D3 | Development database host: local PostgreSQL on a dev machine or this box (default, free) vs anything hosted (spend/account gate) | P2-DEV-02 default is local | Before P2-DEV-02 |
| D4 | Can a customer **stack** packages (buy again while a paid package is still active)? If yes, is the order of use FIFO by expiry? | Changes entitlement selection and the "last paid allowance exhausted" rule | Before P2-DEV-02 / 05 |
| D5 | **Device-replacement policy** for MAC randomisation (self-service vs admin approval, cooldown, limits) | The share requires a process but sets no policy | Before P2-DEV-03 |
| D6 | If a customer is `trial_eligible` and pays before using that trial, is the unused trial kept for later or forfeited? | Not stated in the share | Before P2-DEV-05 |
| D7 | If a paid package **expires by validity** (or is refunded or reversed) before its allowance is used up, does that also create trial eligibility? The share only says "exhausted" | State machine edge case | Before P2-DEV-05 |
| D8 | Data units: decimal (1 GB = 1,000,000,000 bytes, used in the fixtures) or binary (GiB) | Data allowance arithmetic and customer copy | Before P2-DEV-05 |
| D9 | Official packages, naira prices, validity periods and per-user bandwidth limits | Only illustrative fixtures exist; nothing can be sold | Before any pilot |
| D10 | SMS OTP provider (spend) | A stub is used until then | Before real OTP |
| D11 | Domain for the portal (`wifi.xceltech...` proposed) and whether it may be bought (spend) | HTTPS, callback URLs | Before pilot |
| D12 | Customer internet source at first: Airtel primary + Starlink backup, Airtel only, or Starlink only | Failover design and testing | Before network job |
| D13 | Hardware discovery answers: individual SSD and HDD sizes and health, Debian version (11/12/13/other), whether the Omada Controller is on this Dell / another computer / not installed, Controller / ER605 / switch / EAP firmware, current VLANs and WAN setup, intended static management IP | No install job without them | P2-DEV-09 |
| D14 | Indoor AP purchase (after checking the TL-SG2210P revision and PoE budget), storage upgrade, optional 32 GB RAM, UPS | Spend | Before coverage / install jobs |
| D15 | Paystack settlement account: corporate account in the exact CAC name of Excel Palace Global Concept, or a personal account. Whether to send the draft Paystack Compliance follow-up | Live payments | Before live payments |
| D16 | NCC authorisation and ISP licensing, and Airtel / Starlink resale permission. Should Tunde draft the research and enquiries? | Commercial launch gate | Before taking public payments |
| D17 | Privacy (NDPA), acceptable-use and refund wording, and what is stored about phones, devices, payments and usage | Before any real customer data | Before pilot |
| D18 | Admin MFA method (TOTP vs WebAuthn), support contact, and whether a trusted-user pilot group exists | Admin job, pilot | Before P2-DEV-07 |
| D19 | Who may physically access the Dell, switch and APs for inspection, backup and installation | Discovery and install jobs | Before P2-DEV-09 |
| D20 | Whether Flutterwave or Monnify should be evaluated later as a backup gateway (without abandoning the Paystack review) | Payment layer adapters | Later |
| D21 | Tooling: Quadri asked for ChatGPT as the coding agent, on his computer (machine `c33e76a8-…`) with Antigravity if accessible. Using it needs his local approval and his own sign-in, so P2-DEV-01 was built on the development box instead, without using anyone else's session. Confirm whether to continue like this or to grant access for later jobs | Working method | Before P2-DEV-02 |
