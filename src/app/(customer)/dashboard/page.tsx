// Customer dashboard (P2-DEV-04). Server-rendered from the database read model in
// src/customer/dashboard.ts: the signed-in portal customer, or, through the clearly labelled
// LOCAL DEVELOPMENT FIXTURE VIEWER, one of two fictional fixture accounts
// (/dashboard?fixture=trial-exhausted, /dashboard?fixture=paid-active).
import type { Metadata } from "next";
import { cookies } from "next/headers";
import Link from "next/link";
import { devFixturesEnabled } from "@/customer/dev-fixtures.ts";
import { getCustomerContext } from "@/customer/context.ts";
import type { DashboardView } from "@/customer/dashboard.ts";
import { FIXTURE_ACCOUNTS, FIXTURE_KEYS } from "@/customer/fixtures.ts";
import { resolveDashboard } from "@/customer/handlers.ts";
import { SESSION_COOKIE } from "@/portal/session.ts";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Dashboard" };

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

function Draft() {
  if (!devFixturesEnabled()) return null;
  return <span className="xt-draft">Draft placeholder copy</span>;
}

function FixtureViewer({ active, enabled }: { active: string | null; enabled: boolean }) {
  if (!enabled) return null;
  return (
    <section className="xt-card xt-viewer" aria-labelledby="xt-viewer-h" data-testid="fixture-viewer">
      <h2 id="xt-viewer-h">LOCAL DEVELOPMENT FIXTURE VIEWER</h2>
      <nav className="xt-seg" aria-label="Fixture accounts">
        <Link href="/dashboard" aria-current={active === null ? "page" : undefined}>My account</Link>
        {FIXTURE_KEYS.map((k) => (
          <Link key={k} href={`/dashboard?fixture=${k}`} aria-current={active === k ? "page" : undefined}>
            {k === "trial-exhausted" ? "Trial exhausted" : "Paid fixture"}
          </Link>
        ))}
      </nav>
      <p>Fixture accounts are fictional ILLUSTRATIVE FIXTURE DATA for layout and workflow checks. Not shown on a real deployment.</p>
    </section>
  );
}

function Dashboard({ view }: { view: DashboardView }) {
  const exhausted = view.remainingMinutes === 0;
  return (
    <>
      {view.fixture && (
        <div className="xt-fixture-banner" role="note" data-testid="fixture-banner">
          <strong>{view.fixture.label}: {view.fixture.title}</strong>
          {view.fixture.description}
        </div>
      )}

      <section className="xt-card xt-status" data-code={view.status.code} aria-labelledby="xt-status-h">
        <div className="xt-kicker">Account status</div>
        <h2 id="xt-status-h" data-testid="status-headline">{view.status.headline}</h2>
        <p>{view.status.detail} <Draft /></p>
      </section>

      <div className="xt-stats">
        <div className="xt-stat" data-zero={exhausted}>
          <span>Minutes left</span>
          <b data-testid="remaining-minutes">{view.remainingMinutes === null ? "—" : `${view.remainingMinutes} min`}</b>
          <small>{view.remainingMinutesLabel}</small>
        </div>
        <div className="xt-stat" data-zero={view.remainingDataMb === 0}>
          <span>Data left</span>
          <b data-testid="remaining-data">{view.remainingDataMb === null ? "—" : view.remainingDataLabel}</b>
          <small>{view.remainingDataMb === null ? view.remainingDataLabel : "decimal MB / GB"}</small>
        </div>
      </div>

      <section className="xt-card" aria-labelledby="xt-pkg-h">
        <h2 id="xt-pkg-h">Package</h2>
        {view.activePackage ? (
          <>
            <span className="xt-pkg-badge">
              <span className={`xt-badge ${view.activePackage.priceSource === "approved" ? "xt-badge-approved" : "xt-badge-fixture"}`}>
                {view.activePackage.priceSourceLabel}
              </span>
            </span>
            <strong>{view.activePackage.name}</strong>
            <dl className="xt-kv">
              <dt>Allowance</dt><dd>{view.activePackage.timeAllowanceLabel} + {view.activePackage.dataAllowanceLabel}</dd>
              <dt>Expires</dt><dd data-testid="package-expiry">{view.activePackage.expiresAtLabel}</dd>
            </dl>
          </>
        ) : (
          <p className="xt-muted" data-testid="package-expiry" style={{ margin: 0 }}>
            <strong>No active package.</strong> {view.status.code === "trial_exhausted"
              ? "Your free trial is used up. Buy a package to keep going."
              : "No paid package is active."}
          </p>
        )}
        <dl className="xt-kv">
          <dt>Account</dt><dd>{view.account.phoneDisplay}</dd>
          <dt>Trial cycles used</dt><dd>{view.trial.cycleCount}</dd>
        </dl>
        <Link className="xt-btn xt-btn-ghost xt-btn-link" href="/packages">See packages</Link>
      </section>

      <section className="xt-card" aria-labelledby="xt-dev-h">
        <h2 id="xt-dev-h">Registered devices</h2>
        <div className="xt-count" data-testid="device-count">
          <b>{view.devices.counterLabel}</b>
          <span>devices · they share one balance</span>
        </div>
        <ul className="xt-slots">
          {Array.from({ length: view.devices.max }, (_, i) => {
            const d = view.devices.list.find((x) => x.slot === i + 1);
            return (
              <li className="xt-slot" key={i} data-empty={!d}>
                <span className="xt-slot-n">{i + 1}</span>
                <span className="xt-slot-body">
                  <strong>{d ? d.label : "Empty slot"}</strong>
                  <span>{d ? `${d.macAddress} · ${d.status}` : "Not registered"}</span>
                </span>
              </li>
            );
          })}
        </ul>
        <p className="xt-hint">Live connection state needs the RADIUS link (later job), so devices show their registration status.</p>
      </section>

      <section className="xt-card" aria-labelledby="xt-tx-h">
        <h2 id="xt-tx-h">Transaction history</h2>
        {view.transactions.length === 0 ? (
          <p className="xt-muted">No transactions yet.</p>
        ) : (
          <ul className="xt-tx" data-testid="transactions">
            {view.transactions.map((t) => (
              <li key={t.id}>
                <div className="xt-tx-top">
                  <strong>{t.title}</strong>
                  {t.change && <span className="xt-tx-change">{t.change}</span>}
                </div>
                <div className="xt-tx-meta">
                  {t.fixtureLabel && <><span className="xt-badge xt-badge-fixture">{t.fixtureLabel}</span>{" "}</>}
                  {t.detail}
                  {t.amountLabel && <> · {t.amountLabel}</>}
                  <br />
                  <time dateTime={t.occurredAt}>{t.occurredAtLabel}</time>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      {devFixturesEnabled() && view.placeholders.map((p) => (
        <section className="xt-card xt-placeholder" key={p.key} data-testid={`placeholder-${p.key}`}>
          <h2>{p.title} <span className="xt-badge xt-badge-draft">{p.copyStatus}</span></h2>
          <p>{p.body}</p>
          <p className="xt-hint">Awaiting: {p.awaiting}</p>
        </section>
      ))}
    </>
  );
}

export default async function DashboardPage({ searchParams }: { searchParams: SearchParams }) {
  const sp = await searchParams;
  const fixture = typeof sp.fixture === "string" ? sp.fixture : null;
  const ctx = await getCustomerContext();
  const token = (await cookies()).get(SESSION_COOKIE)?.value ?? null;
  const result = await resolveDashboard(ctx, { fixture, sessionToken: token });
  const activeFixture = result.kind === "dashboard" && result.view.fixture ? result.view.fixture.key : null;

  return (
    <>
      <section className="xt-hero" aria-labelledby="xt-title">
        <h1 id="xt-title">Your dashboard</h1>
      </section>

      <FixtureViewer active={activeFixture} enabled={ctx.devFixtures} />

      {result.kind === "dashboard" && <Dashboard view={result.view} />}

      {result.kind === "signed_out" && (
        <section className="xt-card">
          <h2>Sign in to see your balance</h2>
          <p>Sign in on the Account page to see your minutes, data, devices and history. <Draft /></p>
          <Link className="xt-btn xt-btn-link" href="/portal">Go to Account</Link>
        </section>
      )}

      {result.kind === "fixture_viewer_disabled" && (
        <section className="xt-card"><h2>Fixture viewer unavailable</h2>
          <p>The fixture viewer only runs in local development.</p></section>
      )}

      {result.kind === "unknown_fixture" && (
        <section className="xt-card"><h2>Unknown fixture</h2>
          <p>Use one of: {FIXTURE_KEYS.map((k) => FIXTURE_ACCOUNTS[k].title).join(", ")}.</p></section>
      )}
    </>
  );
}
