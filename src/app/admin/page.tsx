// PRIVATE admin console (P2-DEV-07). Server-rendered: the page resolves the xt_admin_session
// cookie with the same code as the /api/admin/* guard; without a valid admin session only the
// sign-in gate is rendered and NO data is read. Every figure comes from src/admin/figures.ts
// (SQL aggregates over recorded rows). Mutations go through the guarded /api/admin/* routes.
import type { Metadata } from "next";
import { cookies } from "next/headers";
import Link from "next/link";
import { Fragment } from "react";
import { listAuditLogs } from "@/admin/audit.ts";
import { resolveAdminToken } from "@/admin/auth.ts";
import { getAdminContext } from "@/admin/context.ts";
import { inspectCustomer, listCustomers, listForeignDeviceAttempts } from "@/admin/customers.ts";
import { getOverview, getUsageReport, REVENUE_LABEL } from "@/admin/figures.ts";
import { maybeSeedDevFixtures } from "@/admin/handlers.ts";
import { MFA_OPEN_DECISION_NOTE } from "@/admin/mfa-hook.ts";
import { listAdminPackages, TARIFF_GATE_NOTE } from "@/admin/packages.ts";
import { listPayments, RECONCILE_RESOLUTIONS } from "@/admin/payments.ts";
import { ADMIN_SESSION_COOKIE } from "@/admin/session.ts";
import { BANDWIDTH_LABEL, getBandwidthSettings } from "@/admin/settings.ts";
import { can, type AdminSession } from "@/admin/types.ts";
import { formatDuration, formatNaira } from "@/customer/format.ts";
import { SESSION_COOKIE } from "@/portal/session.ts";
import { ActionForm, LoginForm, LogoutButton } from "./client";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Operations console" };

type SearchParams = Promise<Record<string, string | string[] | undefined>>;
const TABS = [
  ["overview", "Overview"], ["customers", "Customers"], ["packages", "Packages"], ["payments", "Payments"],
  ["bandwidth", "Bandwidth"], ["reports", "Usage reports"], ["audit", "Audit log"],
] as const;
type Tab = (typeof TABS)[number][0];

const n = (v: number) => v.toLocaleString("en-NG");
const TestBadge = () => <span className="xa-badge xa-badge-test">{REVENUE_LABEL}</span>;
const kbpsLabel = (v: number | null) => (v === null ? "—" : `${n(v)} kbps (${(v / 1000).toLocaleString("en-NG")} Mbps)`);

function Top({ session }: { session: AdminSession | null }) {
  return (
    <header className="xa-top">
      <div className="xa-top-inner">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img className="xa-logo" src="/brand/xceltech/logo/lockup-horizontal-reversed-oxblood.svg" alt="Xcel Tech" width={150} height={42} />
        <p className="xa-title">Operations console</p>
        <span className="xa-top-spacer" />
        {session && (
          <>
            <div className="xa-who">
              {session.admin.display_name} · {session.admin.role}
              <small>{session.admin.email} · MFA {session.admin.mfa_enabled ? "on" : "not yet enabled (open decision)"}</small>
            </div>
            <LogoutButton />
          </>
        )}
      </div>
    </header>
  );
}

function LoginGate({ customerCookie }: { customerCookie: boolean }) {
  return (
    <div className="xa-login">
      <div className="xa-card" data-testid="admin-login-gate">
        <h1>Admin sign-in</h1>
        <p className="xa-lead">Private Xcel Tech operations console. Authorised administrators only.</p>
        {customerCookie && (
          <p className="xa-note xa-note-ink" role="note">A customer portal session was detected. Customer sessions are refused here; sign in with an admin account.</p>
        )}
        <LoginForm />
        <p className="xa-note" style={{ marginTop: 14 }}>
          <strong>MFA not yet enabled.</strong> {MFA_OPEN_DECISION_NOTE}
        </p>
        <p className="xa-muted">Local development: the first admin is created from <code>ADMIN_BOOTSTRAP_EMAIL</code> / <code>ADMIN_BOOTSTRAP_PASSWORD</code> (never committed).</p>
      </div>
    </div>
  );
}

async function OverviewTab() {
  const ctx = await getAdminContext();
  const o = await getOverview(ctx.db, new Date());
  const recent = await listAuditLogs(ctx.db, { limit: 6 });
  return (
    <>
      <h1>Overview</h1>
      <p className="xa-lead">Today is {o.today.dateWat} (Africa/Lagos, WAT). Every figure below is counted from recorded database rows.</p>
      <div className="xa-metrics" data-testid="overview-metrics">
        <div className="xa-metric"><div className="k">Active customers</div><div className="v">{n(o.activeCustomers)}</div>
          <div className="s">{n(o.customers.total)} total · {n(o.customers.suspended)} suspended</div></div>
        <div className="xa-metric"><div className="k">Today&apos;s revenue</div><div className="v">{o.revenue.today.netLabel}</div>
          <div className="s">{n(o.revenue.today.chargeCount)} charge(s) − {n(o.revenue.today.reversalCount)} reversal(s) · <TestBadge /></div></div>
        <div className="xa-metric"><div className="k">Devices</div><div className="v">{n(o.devices.registeredActive)}</div>
          <div className="s">registered · {n(o.devices.connectedNow)} with an open RADIUS session</div></div>
        <div className="xa-metric"><div className="k">Data consumed</div><div className="v">{o.dataConsumed.total.label}</div>
          <div className="s">{n(o.dataConsumed.total.bytes)} bytes (decimal) · today {o.dataConsumed.today.label}</div></div>
      </div>
      <div className="xa-grid2">
        <section className="xa-card">
          <h2>Accounts and trials</h2>
          <dl className="xa-dl">
            {Object.entries(o.customers.byTrialStatus).map(([k, v]) => <Fragment key={k}><dt>{k.replace(/_/g, " ")}</dt><dd>{n(v)}</dd></Fragment>)}
            <dt>Connected time charged</dt><dd>{formatDuration(o.connectedTime.totalSeconds)} total · {formatDuration(o.connectedTime.todaySeconds)} today</dd>
          </dl>
        </section>
        <section className="xa-card">
          <h2>Payments <TestBadge /></h2>
          <dl className="xa-dl">
            <dt>All-time net (test/fixture)</dt><dd>{o.revenue.allTime.netLabel}</dd>
            <dt>Settled charges</dt><dd>{n(o.revenue.allTime.chargeCount)} · {formatNaira(o.revenue.allTime.chargesMinor)}</dd>
            <dt>Reversals</dt><dd>{n(o.revenue.allTime.reversalCount)} · {formatNaira(o.revenue.allTime.reversalsMinor)}</dd>
            <dt>Open payment flags</dt><dd>{o.openPaymentFlags ? <span className="xa-badge xa-badge-warn">{n(o.openPaymentFlags)} to reconcile</span> : "0"}</dd>
            <dt>Live-mode payment rows</dt><dd>{n(o.revenue.livePaymentRows)} (live payments closed)</dd>
          </dl>
        </section>
      </div>
      <section className="xa-card">
        <h2>Latest audit entries</h2>
        <AuditTable logs={recent} />
        <p className="xa-muted"><Link href="/admin?tab=audit">Open the audit log →</Link></p>
      </section>
    </>
  );
}

async function CustomersTab({ customerId, session }: { customerId: string | null; session: AdminSession }) {
  const ctx = await getAdminContext();
  const customers = await listCustomers(ctx.db);
  const detail = customerId ? await inspectCustomer(ctx.db, customerId) : null;
  const mayAct = can(session.admin.role, "customers");
  const foreignAttempts = await listForeignDeviceAttempts(ctx.db, 10);
  return (
    <>
      <h1>Customers</h1>
      <p className="xa-lead">{n(customers.length)} recorded account(s). Select one to inspect, suspend, remove a device or request a disconnect.</p>
      <section className="xa-card xa-scroll">
        <table className="xa-table" data-testid="customers-table">
          <thead><tr><th>Login (e-mail / phone)</th><th>Name</th><th>Account</th><th>Trial / access</th><th className="num">Devices</th><th className="num">Active grants</th><th className="num">Open sessions</th><th /></tr></thead>
          <tbody>
            {customers.map((c) => (
              <tr key={c.id}>
                <td className="mono">{c.label}{c.email && c.phoneE164 ? <small> · {c.phoneE164}</small> : null}</td><td>{c.displayName ?? "—"}</td>
                <td><span className={`xa-badge ${c.accountStatus === "active" ? "xa-badge-ok" : "xa-badge-warn"}`}>{c.accountStatus}</span></td>
                <td>{c.trialStatus.replace(/_/g, " ")}</td><td className="num">{c.registeredDevices} / 2</td>
                <td className="num">{c.activeEntitlements}</td><td className="num">{c.openSessions}</td>
                <td><Link href={`/admin?tab=customers&customer=${c.id}`}>Inspect</Link></td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      <section className="xa-card" data-testid="device-ownership">
        <h2>Device ownership</h2>
        <p className="xa-muted">Each device (MAC address) belongs to the first account that registered it and can never be added to another account. If a customer sold or gave away a device, remove it from their account below, then release its MAC here so the new owner can register it.</p>
        {foreignAttempts.length > 0 && (
          <table className="xa-table" data-testid="foreign-device-attempts">
            <thead><tr><th>When</th><th>Account that tried</th><th>MAC</th><th>Belongs to</th></tr></thead>
            <tbody>
              {foreignAttempts.map((a) => (
                <tr key={a.id}>
                  <td>{a.occurredAtWat}</td>
                  <td><Link href={`/admin?tab=customers&customer=${a.customerId}`}>{a.triedBy ?? a.customerId.slice(0, 8)}</Link></td>
                  <td className="mono">{a.macAddress}</td>
                  <td>{a.ownerCustomerId ? <Link href={`/admin?tab=customers&customer=${a.ownerCustomerId}`}>{a.owner ?? a.ownerCustomerId.slice(0, 8)}</Link> : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {mayAct && (
          <ActionForm endpoint="/api/admin/devices/release" method="POST" submitLabel="Release MAC" ghost fields={[
            { name: "macAddress", label: "Device MAC", type: "text", required: true, placeholder: "02:AB:CD:12:34:56" },
            { name: "reason", label: "Reason (audited)", type: "text", required: true, placeholder: "Phone sold to a neighbour" },
          ]} confirm="Release this MAC? The next account that registers it will own it." />
        )}
      </section>
      {detail && (
        <section className="xa-card" data-testid="customer-detail">
          <h2>{detail.customer.displayName ?? detail.customer.label} <span className="mono">{detail.customer.label}</span></h2>
          <div className="xa-grid2">
            <dl className="xa-dl">
              <dt>Account</dt><dd>{detail.customer.accountStatus}</dd>
              <dt>Trial / access</dt><dd>{detail.customer.trialStatus.replace(/_/g, " ")} · trial cycles {detail.customer.trialCycleCount}</dd>
              <dt>E-mail</dt><dd>{detail.customer.email ?? "— (phone-only account)"}</dd>
              <dt>Phone</dt><dd>{detail.customer.phoneE164 ?? "—"}{detail.customer.phoneVerifiedAtWat ? ` (verified ${detail.customer.phoneVerifiedAtWat})` : ""}</dd>
              <dt>Devices</dt><dd>{detail.activeDeviceCount} / 2 active</dd>
              <dt>Open sessions</dt><dd>{detail.openSessions.length}</dd>
            </dl>
            {mayAct && (
              <div>
                {detail.customer.accountStatus === "active" ? (
                  <ActionForm endpoint={`/api/admin/customers/${detail.customer.id}/suspend`} method="POST" submitLabel="Suspend customer"
                    fields={[{ name: "reason", label: "Reason (audited)", type: "text", required: true }]} testId="suspend-form" />
                ) : detail.customer.accountStatus === "suspended" ? (
                  <ActionForm endpoint={`/api/admin/customers/${detail.customer.id}/unsuspend`} method="POST" submitLabel="Unsuspend customer"
                    fields={[{ name: "reason", label: "Reason (audited)", type: "text", required: true }]} />
                ) : null}
                <div style={{ height: 10 }} />
                <ActionForm endpoint={`/api/admin/customers/${detail.customer.id}/disconnect`} method="POST" submitLabel="Disconnect customer (stub)" ghost
                  fields={[{ name: "reason", label: "Disconnect reason (audited)", type: "text", required: true }]} />
                <p className="xa-muted">Disconnect is a documented stub until P2-DEV-08: no RADIUS Disconnect-Request / CoA is sent.</p>
                {detail.customer.email && (
                  <>
                    <div style={{ height: 10 }} />
                    <ActionForm endpoint={`/api/admin/customers/${detail.customer.id}/reset-password`} method="POST"
                      submitLabel="Reset password" ghost showResultKey="temporaryPassword" resultLabel="Temporary password (shown once — give it to the customer)"
                      fields={[{ name: "reason", label: "Reason (audited)", type: "text", required: true, placeholder: "Customer forgot password" }]}
                      confirm="Set a new temporary password for this customer? Their old password stops working." />
                  </>
                )}
              </div>
            )}
          </div>
          <h2 style={{ marginTop: 12 }}>Registered devices</h2>
          <table className="xa-table">
            <thead><tr><th>Slot</th><th>Label</th><th>MAC</th><th>Status</th><th>Registered</th><th /></tr></thead>
            <tbody>
              {detail.devices.map((d) => (
                <tr key={d.id}>
                  <td>{d.slot}</td><td>{d.label ?? "—"}</td><td className="mono">{d.macAddress}{d.lockedToThisAccount ? <> <span className="xa-badge xa-badge-ok">locked to this account</span></> : null}</td><td>{d.status}</td><td>{d.registeredAtWat}</td>
                  <td>{mayAct && d.status === "active" && (
                    <ActionForm endpoint={`/api/admin/customers/${detail.customer.id}/devices/${d.id}`} method="DELETE" submitLabel="Remove" small ghost
                      fixed={{ reason: "Removed by admin from the operations console" }} confirm="Remove this device? The slot is freed and the removal is audited." />
                  )}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <h2 style={{ marginTop: 12 }}>Entitlements</h2>
          <table className="xa-table">
            <thead><tr><th>Source</th><th>Package</th><th>Status</th><th className="num">Time left</th><th className="num">Data left</th><th>Valid until</th></tr></thead>
            <tbody>
              {detail.entitlements.map((e) => (
                <tr key={e.id}>
                  <td>{e.sourceType}</td><td>{e.packageCode ?? "60-min trial"}</td><td>{e.status}{e.endedReason ? ` (${e.endedReason})` : ""}</td>
                  <td className="num">{e.timeRemainingSeconds === null ? "—" : formatDuration(e.timeRemainingSeconds)}</td>
                  <td className="num">{e.dataRemainingBytes === null ? "—" : `${n(e.dataRemainingBytes)} B`}</td><td>{e.validUntilWat ?? "no calendar expiry"}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <h2 style={{ marginTop: 12 }}>Recent payments</h2>
          <table className="xa-table">
            <thead><tr><th>Reference</th><th>Kind</th><th>Package</th><th>Status</th><th className="num">Amount</th><th>Created</th></tr></thead>
            <tbody>
              {detail.recentPayments.map((p) => (
                <tr key={p.id}><td className="mono">{p.reference}</td><td>{p.kind}</td><td>{p.packageCode ?? "—"}</td><td>{p.status}</td>
                  <td className="num">{formatNaira(p.amountMinor, p.currency)} <span className="xa-badge xa-badge-test">{p.mode}</span></td><td>{p.createdAtWat}</td></tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </>
  );
}

async function PackagesTab({ editId, session }: { editId: string | null; session: AdminSession }) {
  const ctx = await getAdminContext();
  const pkgs = await listAdminPackages(ctx.db);
  const edit = editId ? pkgs.find((p) => p.id === editId) ?? null : null;
  const mayAct = can(session.admin.role, "packages");
  const isOwner = session.admin.role === "owner";
  const statusOptions = [
    { value: "draft", label: "Draft (not on sale)" },
    ...(isOwner ? [{ value: "approved", label: "Approved (price final)" }] : []),
    { value: "retired", label: "Retired (hidden)" },
  ];
  const sellOptions = [{ value: "false", label: "No — not for sale" }, { value: "true", label: "Yes — customers can buy it" }];
  const typeOptions = [{ value: "time", label: "Time" }, { value: "data", label: "Data" }, { value: "combined", label: "Combined (whichever first)" }];
  return (
    <>
      <h1>Packages and pricing</h1>
      <p className="xa-note"><strong>Customers pay by bank transfer.</strong> {TARIFF_GATE_NOTE} To sell a package: set its price, choose <em>Approved</em> and <em>On sale: Yes</em>.</p>
      <section className="xa-card xa-scroll">
        <table className="xa-table" data-testid="packages-table">
          <thead><tr><th>Code</th><th>Name</th><th>Type</th><th>Time</th><th>Data</th><th>Validity</th><th>Price</th><th>Source</th><th>Status</th><th /></tr></thead>
          <tbody>
            {pkgs.map((p) => (
              <tr key={p.id}>
                <td className="mono">{p.code}</td><td>{p.name}</td><td>{p.packageType}</td><td>{p.timeLabel}</td><td>{p.dataLabel}</td>
                <td>{p.validityLabel}</td><td>{p.priceLabel}</td>
                <td><span className={`xa-badge ${p.isIllustrativeFixture ? "xa-badge-fixture" : "xa-badge-test"}`}>{p.priceSource}</span></td>
                <td>{p.approvalStatus}{p.isSellable ? " · sellable" : " · not sellable"}</td>
                <td>{mayAct && <Link href={`/admin?tab=packages&edit=${p.id}`}>Edit</Link>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      {mayAct && edit && (edit.approvalStatus !== "approved" || isOwner) && (
        <section className="xa-card" data-testid="package-edit">
          <h2>Edit {edit.code} {edit.isIllustrativeFixture && <span className="xa-badge xa-badge-fixture">ILLUSTRATIVE FIXTURE — price locked</span>}</h2>
          <ActionForm endpoint={`/api/admin/packages/${edit.id}`} method="PATCH" submitLabel="Save changes" fields={[
            { name: "name", label: "Name", type: "text", required: true, defaultValue: edit.name },
            { name: "timeAllowanceSeconds", label: "Time allowance (minutes)", type: "number", scale: 60, defaultValue: edit.timeAllowanceSeconds },
            { name: "dataAllowanceBytes", label: "Data allowance (MB, decimal)", type: "number", scale: 1_000_000, defaultValue: edit.dataAllowanceBytes },
            { name: "validitySeconds", label: "Validity (hours)", type: "number", scale: 3600, required: true, defaultValue: edit.validitySeconds },
            ...(edit.isIllustrativeFixture ? [] : [
              { name: "priceMinor", label: "Price (₦)", type: "number" as const, scale: 100, defaultValue: edit.priceMinor },
              { name: "approvalStatus", label: "Status", type: "select" as const, defaultValue: edit.approvalStatus, options: statusOptions },
              ...(isOwner ? [{ name: "isSellable", label: "On sale", type: "select" as const, defaultValue: String(edit.isSellable), options: sellOptions }] : []),
            ]),
            { name: "notes", label: "Notes", type: "textarea", defaultValue: edit.notes ?? "", wide: true },
          ]} />
        </section>
      )}
      {mayAct && (
        <section className="xa-card" data-testid="package-create">
          <h2>Create a package</h2>
          <ActionForm endpoint="/api/admin/packages" method="POST" submitLabel="Create package" fields={[
            { name: "code", label: "Code (A-Z, 0-9, -)", type: "text", required: true, placeholder: "DRAFT-WEEKLY" },
            { name: "name", label: "Name", type: "text", required: true },
            { name: "packageType", label: "Type", type: "select", options: typeOptions, defaultValue: "time" },
            { name: "timeAllowanceSeconds", label: "Time allowance (minutes)", type: "number", scale: 60 },
            { name: "dataAllowanceBytes", label: "Data allowance (MB, decimal)", type: "number", scale: 1_000_000 },
            { name: "validitySeconds", label: "Validity (hours)", type: "number", scale: 3600, required: true },
            { name: "priceMinor", label: "Price (₦)", type: "number", scale: 100 },
            { name: "approvalStatus", label: "Status", type: "select", options: statusOptions, defaultValue: "draft" },
            ...(isOwner ? [{ name: "isSellable", label: "On sale", type: "select" as const, options: sellOptions, defaultValue: "false" }] : []),
            { name: "notes", label: "Notes", type: "textarea", wide: true },
          ]} />
        </section>
      )}
    </>
  );
}

async function PaymentsTab({ session }: { session: AdminSession }) {
  const ctx = await getAdminContext();
  const data = await listPayments(ctx.db);
  const mayAct = can(session.admin.role, "payments");
  const resolutionOptions = RECONCILE_RESOLUTIONS.map((r) => ({ value: r, label: r.replace(/_/g, " ") }));
  return (
    <>
      <h1>Payments</h1>
      <section className="xa-card xa-scroll" data-testid="bank-transfers">
        <h2>Bank transfers waiting for you {data.pendingBankTransfers > 0 && <span className="xa-badge xa-badge-warn">{data.pendingBankTransfers}</span>}</h2>
        <p className="xa-muted">Check your bank app for each reference and amount. <b>Confirm</b> credits the package immediately; <b>Reject</b> closes it with no access. Both are final and audited.</p>
        {data.pendingBankTransfers === 0 ? <p className="xa-muted">Nothing waiting.</p> : (
          <table className="xa-table">
            <thead><tr><th>Reference</th><th>Customer</th><th>Package</th><th className="num">Expect</th><th>Requested</th><th>Confirm received</th><th>Reject</th></tr></thead>
            <tbody>
              {data.payments.filter((p) => p.bankTransfer?.awaitingDecision).map((p) => (
                <tr key={p.id}>
                  <td className="mono"><b>{p.reference}</b></td>
                  <td>{p.customerName ?? ""} <span className="mono">{p.customerLabel}</span>{p.bankTransfer?.payerName ? <small><br />sender: {p.bankTransfer.payerName}</small> : null}</td>
                  <td>{p.packageCode ?? "—"}</td><td className="num"><b>{p.amountLabel}</b></td><td>{p.createdAtWat}</td>
                  <td>{mayAct && (
                    <ActionForm endpoint={`/api/admin/payments/${p.id}/confirm-transfer`} method="POST" submitLabel="Confirm" small fields={[
                      { name: "amountReceived", label: "Amount received (₦)", type: "text", required: true, defaultValue: String(p.amountMinor / 100) },
                      { name: "note", label: "Note (audited)", type: "text", required: true, placeholder: "Seen in bank app, sender name" },
                    ]} confirm={`Confirm you received ${p.amountLabel} with reference ${p.reference}? The package starts now.`} />
                  )}</td>
                  <td>{mayAct && (
                    <ActionForm endpoint={`/api/admin/payments/${p.id}/reject-transfer`} method="POST" submitLabel="Reject" small ghost fields={[
                      { name: "note", label: "Reason (customer sees it)", type: "text", required: true, placeholder: "No transfer received" },
                    ]} confirm={`Reject ${p.reference}? Nothing is credited.`} />
                  )}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      <h2>Reconciliation</h2>
      <p className="xa-note"><strong>{REVENUE_LABEL}.</strong> Reconciling records a note in the audit log and never edits or credits a payment. A reversal is a new append-only row through the ledger that revokes what is left of the package; no money is sent back automatically (refund a bank transfer yourself) and a reversal never earns a trial (D7).</p>
      <section className="xa-card xa-scroll">
        <h2>Flags from payment verification</h2>
        {data.flags.length === 0 ? <p className="xa-muted">No flagged payments recorded.</p> : (
          <table className="xa-table" data-testid="flags-table">
            <thead><tr><th>Flag</th><th>Entity</th><th>Recorded</th><th>State</th><th /></tr></thead>
            <tbody>
              {data.flags.map((f) => (
                <tr key={f.auditLogId}>
                  <td><span className="xa-badge xa-badge-warn">{f.action.replace("payment.", "")}</span></td>
                  <td className="mono">{f.entityType} {f.entityId?.slice(0, 8) ?? ""}</td><td>{f.occurredAtWat}</td>
                  <td>{f.reconciled ? `reconciled: ${f.resolution?.replace(/_/g, " ")} (${f.reconciledBy ?? "admin"})` : "open"}</td>
                  <td>{mayAct && !f.reconciled && (
                    <ActionForm endpoint={`/api/admin/payments/${f.entityType === "payment_transactions" && f.entityId ? f.entityId : `audit-${f.auditLogId}`}/reconcile`}
                      method="POST" submitLabel="Reconcile" small fields={[
                        { name: "resolution", label: "Resolution", type: "select", options: resolutionOptions, defaultValue: "reviewed_no_credit" },
                        { name: "note", label: "Note (audited)", type: "text", required: true },
                      ]} />
                  )}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      <section className="xa-card xa-scroll">
        <h2>Recorded payments</h2>
        <table className="xa-table" data-testid="payments-table">
          <thead><tr><th>Reference</th><th>Customer</th><th>Kind</th><th>Package</th><th>Status</th><th className="num">Amount</th><th>Settled</th><th /></tr></thead>
          <tbody>
            {data.payments.map((p) => (
              <tr key={p.id}>
                <td className="mono">{p.reference}</td><td className="mono">{p.customerLabel}</td><td>{p.kind}</td><td>{p.packageCode ?? "—"}</td>
                <td>{p.status}{p.openFlags ? <> <span className="xa-badge xa-badge-warn">flagged</span></> : null}{p.reversalId ? " · reversed" : ""}</td>
                <td className="num">{p.amountLabel} <span className="xa-badge xa-badge-test">{p.provider} · {p.mode}</span></td>
                <td>{p.settledAtWat ?? "—"}</td>
                <td>{mayAct && p.reversible && (
                  <ActionForm endpoint={`/api/admin/payments/${p.id}/reverse`} method="POST" submitLabel="Record reversal" small ghost
                    fields={[{ name: "reason", label: "Reason (audited)", type: "text", required: true }]}
                    confirm="Record a reversal? The remaining allowance is revoked; the original charge is never edited." />
                )}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </>
  );
}

async function BandwidthTab({ session }: { session: AdminSession }) {
  const ctx = await getAdminContext();
  const b = await getBandwidthSettings(ctx.db);
  const mayAct = can(session.admin.role, "settings");
  return (
    <>
      <h1>Bandwidth settings</h1>
      <p className="xa-note xa-note-ink"><strong>{BANDWIDTH_LABEL}.</strong> Values are saved in the database and audited. Nothing is sent to the Omada Controller or FreeRADIUS (enforcement is P2-DEV-08 / P2-DEV-14). Seeded 5 Mbps / 2 Mbps rules are illustrative, not policy.</p>
      <section className="xa-card">
        <h2>Service-wide defaults</h2>
        <p className="xa-muted">Last updated: {b.lastUpdated ? `${b.lastUpdated.atWat} by ${b.lastUpdated.by ?? "admin"}` : "never (no value set)"}</p>
        {mayAct ? (
          <ActionForm endpoint="/api/admin/settings/bandwidth" method="PUT" submitLabel="Save defaults" testId="bandwidth-form" fields={[
            { name: "defaultDownloadKbps", label: "Default download cap (kbps)", type: "number", step: "1", defaultValue: b.defaults.defaultDownloadKbps },
            { name: "defaultUploadKbps", label: "Default upload cap (kbps)", type: "number", step: "1", defaultValue: b.defaults.defaultUploadKbps },
            { name: "trialDownloadKbps", label: "Trial download cap (kbps)", type: "number", step: "1", defaultValue: b.defaults.trialDownloadKbps },
            { name: "trialUploadKbps", label: "Trial upload cap (kbps)", type: "number", step: "1", defaultValue: b.defaults.trialUploadKbps },
            { name: "fairUseNote", label: "Burst / fair-use note", type: "textarea", defaultValue: b.defaults.fairUseNote ?? "", wide: true },
          ]} />
        ) : (
          <dl className="xa-dl"><dt>Default</dt><dd>{kbpsLabel(b.defaults.defaultDownloadKbps)} / {kbpsLabel(b.defaults.defaultUploadKbps)}</dd></dl>
        )}
      </section>
      <section className="xa-card xa-scroll">
        <h2>Per-package caps (package_rules)</h2>
        <table className="xa-table">
          <thead><tr><th>Package</th><th>Download</th><th>Upload</th><th /></tr></thead>
          <tbody>
            {b.packages.map((p) => (
              <tr key={p.packageId}>
                <td className="mono">{p.code} {p.illustrative && <span className="xa-badge xa-badge-fixture">illustrative</span>}</td>
                <td>{kbpsLabel(p.downloadKbps)}</td><td>{kbpsLabel(p.uploadKbps)}</td>
                <td>{mayAct && (
                  <ActionForm endpoint="/api/admin/settings/bandwidth" method="PUT" submitLabel="Save" small nestAs="packages" fixed={{ packageId: p.packageId }} fields={[
                    { name: "downloadKbps", label: "Down kbps", type: "number", step: "1", defaultValue: p.downloadKbps },
                    { name: "uploadKbps", label: "Up kbps", type: "number", step: "1", defaultValue: p.uploadKbps },
                  ]} />
                )}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </>
  );
}

async function ReportsTab() {
  const ctx = await getAdminContext();
  const r = await getUsageReport(ctx.db);
  return (
    <>
      <h1>Usage report</h1>
      <p className="xa-lead">All recorded usage. Units are decimal (D8): 1 MB = 1,000,000 bytes, 1 GB = 1,000,000,000 bytes.</p>
      <div className="xa-metrics">
        <div className="xa-metric"><div className="k">Connected time charged</div><div className="v">{formatDuration(r.charged.totalSeconds)}</div><div className="s">{n(r.charged.totalSeconds)} s (ledger)</div></div>
        <div className="xa-metric"><div className="k">Data charged</div><div className="v">{r.charged.total.label}</div><div className="s">{n(r.charged.total.bytes)} bytes (ledger)</div></div>
        <div className="xa-metric"><div className="k">Trial vs paid time</div><div className="v">{formatDuration(r.charged.trial.seconds)}</div><div className="s">trial · paid {formatDuration(r.charged.paid.seconds)}</div></div>
        <div className="xa-metric"><div className="k">RADIUS accounting rows</div><div className="v">{n(r.accounting.rows)}</div><div className="s">{r.accounting.total.label} octets · {n(r.accounting.accountConnectedSeconds)} s</div></div>
      </div>
      <section className="xa-card xa-scroll">
        <h2>Per customer</h2>
        <table className="xa-table" data-testid="usage-table">
          <thead><tr><th>Phone</th><th>Account</th><th className="num">Trial time</th><th className="num">Paid time</th><th className="num">Trial data</th><th className="num">Paid data</th><th className="num">Total data (bytes)</th></tr></thead>
          <tbody>
            {r.perCustomer.map((c) => (
              <tr key={c.customerId}><td className="mono">{c.phoneE164}</td><td>{c.accountStatus}</td>
                <td className="num">{formatDuration(c.trialSeconds)}</td><td className="num">{formatDuration(c.paidSeconds)}</td>
                <td className="num">{n(c.trialBytes)}</td><td className="num">{n(c.paidBytes)}</td><td className="num">{n(c.total.bytes)} ({c.total.label})</td></tr>
            ))}
          </tbody>
        </table>
      </section>
    </>
  );
}

function AuditTable({ logs }: { logs: Awaited<ReturnType<typeof listAuditLogs>> }) {
  return (
    <div className="xa-scroll">
      <table className="xa-table" data-testid="audit-table">
        <thead><tr><th>When (WAT)</th><th>Actor</th><th>Action</th><th>Entity</th><th>Details</th></tr></thead>
        <tbody>
          {logs.map((l) => (
            <tr key={l.id}>
              <td>{l.occurredAtWat}</td><td>{l.actorType}{l.adminEmail ? ` · ${l.adminEmail}` : ""}</td>
              <td className="mono">{l.action}</td><td className="mono">{l.entityType} {l.entityId?.slice(0, 8) ?? ""}</td>
              <td className="mono" style={{ maxWidth: 360, overflowWrap: "anywhere" }}>{JSON.stringify(l.afterState ?? {}).slice(0, 160)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

async function AuditTab({ action }: { action: string | null }) {
  const ctx = await getAdminContext();
  const logs = await listAuditLogs(ctx.db, { action, limit: 200 });
  return (
    <>
      <h1>Audit log</h1>
      <p className="xa-lead">Append-only <code>audit_logs</code>, newest first. Times are Africa/Lagos (WAT).</p>
      <form className="xa-inline" method="get" action="/admin" style={{ marginBottom: 10 }}>
        <input type="hidden" name="tab" value="audit" />
        <input name="action" defaultValue={action ?? ""} placeholder="Filter by action, e.g. admin or payment.reversed" />
        <button className="xa-btn xa-btn-sm" type="submit">Filter</button>
      </form>
      <section className="xa-card"><AuditTable logs={logs} /></section>
    </>
  );
}

export default async function AdminPage({ searchParams }: { searchParams: SearchParams }) {
  const sp = await searchParams;
  const str = (k: string) => (typeof sp[k] === "string" ? (sp[k] as string) : null);
  const jar = await cookies();
  const ctx = await getAdminContext();
  const session = await resolveAdminToken(ctx, jar.get(ADMIN_SESSION_COOKIE)?.value ?? null);
  if (!session) {
    return (<><Top session={null} /><LoginGate customerCookie={Boolean(jar.get(SESSION_COOKIE)?.value)} /></>);
  }
  await maybeSeedDevFixtures(ctx);
  const tab = (TABS.some(([k]) => k === str("tab")) ? str("tab") : "overview") as Tab;
  return (
    <>
      <Top session={session} />
      <div className="xa-shell">
        <nav className="xa-side" aria-label="Admin sections">
          {TABS.map(([k, label]) => <Link key={k} href={`/admin?tab=${k}`} aria-current={tab === k ? "page" : undefined}>{label}</Link>)}
          <hr />
          <span className="xa-muted" style={{ padding: "0 12px" }}>MFA: open decision</span>
        </nav>
        <main className="xa-main" data-testid={`admin-tab-${tab}`}>
          {tab === "overview" && <OverviewTab />}
          {tab === "customers" && <CustomersTab customerId={str("customer")} session={session} />}
          {tab === "packages" && <PackagesTab editId={str("edit")} session={session} />}
          {tab === "payments" && <PaymentsTab session={session} />}
          {tab === "bandwidth" && <BandwidthTab session={session} />}
          {tab === "reports" && <ReportsTab />}
          {tab === "audit" && <AuditTab action={str("action")} />}
        </main>
      </div>
    </>
  );
}
