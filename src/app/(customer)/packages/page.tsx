// Package catalogue (P2-DEV-04). Server-rendered from the `packages` table. Every tariff
// carries a visible price-source badge; with the seeded data every one is an ILLUSTRATIVE
// FIXTURE, not live and not for sale. Checkout is disabled: live payments are closed.
import type { Metadata } from "next";
import { getCustomerContext } from "@/customer/context.ts";
import { loadCatalogue } from "@/customer/handlers.ts";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Packages" };

const BADGE_CLASS = { approved: "xt-badge-approved", illustrative_fixture: "xt-badge-fixture", unapproved_draft: "xt-badge-draft" };

export default async function PackagesPage() {
  const catalogue = await loadCatalogue(await getCustomerContext());
  return (
    <>
      <section className="xt-hero" aria-labelledby="xt-title">
        <span className="xt-draft">Draft placeholder copy</span>
        <h1 id="xt-title">Packages</h1>
        <p>Time, data and combined packages. Both registered devices share one balance.</p>
      </section>

      <section className="xt-card xt-notice" role="note" data-testid="catalogue-notice">
        <strong>ILLUSTRATIVE FIXTURES · NOT LIVE · NOT FOR SALE</strong>
        {catalogue.notice}
      </section>

      {catalogue.packages.length === 0 && (
        <section className="xt-card"><p>No packages are configured.</p></section>
      )}

      {catalogue.packages.map((p) => (
        <article className="xt-card xt-pkg" key={p.id} data-testid="package-card" data-price-source={p.priceSource}>
          <span className="xt-pkg-badge">
            <span className={`xt-badge ${BADGE_CLASS[p.priceSource]}`}>{p.priceSourceLabel}</span>
          </span>
          <h2>{p.name}</h2>
          <div className="xt-muted" style={{ margin: 0 }}>{p.packageTypeLabel}</div>
          <dl className="xt-kv">
            <dt>Duration</dt><dd>{p.durationLabel}</dd>
            <dt>Data allowance</dt><dd>{p.dataAllowanceLabel}</dd>
            <dt>Validity</dt><dd>{p.validityLabel}</dd>
            <dt>Price</dt>
            <dd className="xt-price">
              {p.priceLabel}{" "}
              <span className={`xt-badge ${BADGE_CLASS[p.priceSource]}`}>{p.priceSourceLabel}</span>
            </dd>
          </dl>
          {!p.isOfficialOffer && (
            <p className="xt-pkg-note">Not live · not for sale · not an official Xcel Tech offer.</p>
          )}
          <button type="button" className="xt-btn xt-btn-closed" disabled aria-disabled="true">
            {p.checkout.buttonLabel}
          </button>
          <p className="xt-closed-note">Live payments are closed. No payment can be taken yet.</p>
        </article>
      ))}

      <p className="xt-hint" style={{ textAlign: "center" }}>{catalogue.checkout.notice}</p>
    </>
  );
}
