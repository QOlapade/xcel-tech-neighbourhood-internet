// Package catalogue read model (P2-DEV-04). Read-only over the `packages` table.
//
// Price-source rule: a price is "approved" ONLY when the row is approval_status = 'approved',
// is_sellable = true and has a price_minor (the schema's packages_only_approved_priced_sellable
// constraint guarantees sellable rows are approved and priced). Every other row is shown with
// an unmistakable ILLUSTRATIVE FIXTURE / DRAFT badge and is never presented as an offer.
//
// Checkout is CLOSED on this page for every package, approved or not: the live-payments gate
// is closed and no package has an approved price (D9). The P2-DEV-06 payment layer
// (src/payments/, Paystack TEST MODE or the local test double) refuses every non-sellable
// package with package_not_sellable. Nothing here creates a payment.
import type { Db } from "../db/client.ts";
import { seed } from "../db/migrate.ts";
import type { Package, PackageType } from "../db/types.ts";
import { formatData, formatDuration, formatNaira } from "./format.ts";

export type PriceSource = "approved" | "illustrative_fixture" | "unapproved_draft";

export const PRICE_SOURCE_BADGES: Record<PriceSource, string> = {
  approved: "APPROVED",
  illustrative_fixture: "ILLUSTRATIVE FIXTURE — NOT LIVE",
  unapproved_draft: "DRAFT — NOT APPROVED",
};

export const CHECKOUT_CLOSED = {
  enabled: false as const,
  buttonLabel: "Checkout closed (development build)",
  notice: "Live payments are closed. No payment can be taken: no package has an approved price yet (Quadri's decision D9) and only Paystack test mode / a local test double exists for development (P2-DEV-06).",
};

/** Approved, sellable packages are bought by manual bank transfer (src/payments/bank-transfer.ts). */
export const CHECKOUT_BANK_TRANSFER = {
  enabled: true as const,
  method: "bank_transfer" as const,
  buttonLabel: "Pay by bank transfer",
  notice: "Pay by bank transfer. Your package starts once Xcel Tech confirms the money has arrived.",
};

export const CATALOGUE_NOTICE =
  "Tariffs shown are ILLUSTRATIVE FIXTURES for layout and workflow verification only. They are not live, not for sale and not official Xcel Tech offers until Quadri approves official packages and prices (decision D9) and live billing is built (P2-DEV-05).";

export interface PackageView {
  id: string;
  code: string;
  name: string;
  packageType: PackageType;
  packageTypeLabel: string;
  timeAllowanceSeconds: number | null;
  durationLabel: string;
  dataAllowanceBytes: number | null;
  dataAllowanceLabel: string;
  validitySeconds: number;
  validityLabel: string;
  priceMinor: number | null;
  currency: string;
  priceLabel: string;
  priceSource: PriceSource;
  priceSourceLabel: string;
  /** True only for approved rows. Always shown next to the price. */
  isOfficialOffer: boolean;
  isSellable: boolean;
  approvalStatus: Package["approval_status"];
  notes: string | null;
  checkout: typeof CHECKOUT_CLOSED | typeof CHECKOUT_BANK_TRANSFER;
}

const TYPE_LABELS: Record<PackageType, string> = {
  time: "Time package",
  data: "Data package",
  combined: "Time + data (whichever runs out first)",
};

export function priceSourceOf(p: Pick<Package, "approval_status" | "is_sellable" | "price_minor">): PriceSource {
  if (p.approval_status === "approved" && p.is_sellable && p.price_minor !== null) return "approved";
  if (p.approval_status === "fixture") return "illustrative_fixture";
  return "unapproved_draft";
}

export function toPackageView(p: Package): PackageView {
  const priceSource = priceSourceOf(p);
  const priceLabel = p.price_minor === null
    ? "Price not set (awaiting Quadri's pricing decision, D9)"
    : priceSource === "approved"
      ? formatNaira(p.price_minor, p.currency)
      : `${formatNaira(p.price_minor, p.currency)} (illustrative, not a real price)`;
  return {
    id: p.id,
    code: p.code,
    name: p.name,
    packageType: p.package_type,
    packageTypeLabel: TYPE_LABELS[p.package_type],
    timeAllowanceSeconds: p.time_allowance_seconds,
    durationLabel: p.time_allowance_seconds === null ? "Not time-limited" : formatDuration(p.time_allowance_seconds),
    dataAllowanceBytes: p.data_allowance_bytes,
    dataAllowanceLabel: p.data_allowance_bytes === null ? "Not data-limited" : formatData(p.data_allowance_bytes),
    validitySeconds: p.validity_seconds,
    validityLabel: `${formatDuration(p.validity_seconds)} from activation`,
    priceMinor: p.price_minor,
    currency: p.currency,
    priceLabel,
    priceSource,
    priceSourceLabel: PRICE_SOURCE_BADGES[priceSource],
    isOfficialOffer: priceSource === "approved",
    isSellable: p.is_sellable,
    approvalStatus: p.approval_status,
    notes: p.notes,
    checkout: priceSource === "approved" ? CHECKOUT_BANK_TRANSFER : CHECKOUT_CLOSED,
  };
}

/**
 * Local development only: applies db/seeds (the non-sellable illustrative fixtures) when the
 * packages table is empty. The seed runner records the file in schema_migrations, so this is
 * idempotent and never inserts the fixtures twice.
 */
export async function ensureCatalogueSeeded(db: Db): Promise<boolean> {
  const [{ n }] = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM packages");
  if (n > 0) return false;
  await seed(db);
  return true;
}

/**
 * Catalogue rows (retired packages are hidden), time -> data -> combined, smallest first.
 * `onlyOnSale`: show approved, sellable packages only (what real customers see).
 */
export async function listPackages(db: Db, opts: { onlyOnSale?: boolean } = {}): Promise<PackageView[]> {
  const rows = await db.query<Package>(
    `SELECT * FROM packages
      WHERE approval_status <> 'retired'
        AND (NOT $1::boolean OR (approval_status = 'approved' AND is_sellable AND price_minor IS NOT NULL))
      ORDER BY CASE package_type WHEN 'time' THEN 1 WHEN 'data' THEN 2 ELSE 3 END,
               time_allowance_seconds NULLS FIRST, data_allowance_bytes NULLS FIRST, code`, [opts.onlyOnSale === true]);
  return rows.map(toPackageView);
}

export interface Catalogue {
  ok: true;
  notice: string;
  livePaymentsEnabled: false;
  /** Packages that can be bought (by bank transfer). */
  onSaleCount: number;
  checkout: typeof CHECKOUT_CLOSED;
  /** True when every listed price is an approved price (never the case with fixture data). */
  allPricesApproved: boolean;
  packages: PackageView[];
}

export async function getCatalogue(db: Db, opts: { onlyOnSale?: boolean } = {}): Promise<Catalogue> {
  const packages = await listPackages(db, opts);
  return {
    ok: true,
    notice: CATALOGUE_NOTICE,
    livePaymentsEnabled: false,
    onSaleCount: packages.filter((p) => p.priceSource === "approved").length,
    checkout: CHECKOUT_CLOSED,
    allPricesApproved: packages.length > 0 && packages.every((p) => p.priceSource === "approved"),
    packages,
  };
}
