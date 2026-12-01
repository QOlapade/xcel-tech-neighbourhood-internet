// Package management (P2-DEV-07): list, create and edit package rows and their prices.
//
// Guardrails (prices and tariffs are Quadri's decision D9):
//  * Any admin can create and price DRAFT packages and retire / re-activate them.
//  * Only the OWNER role can approve a tariff and put it on sale (approval_status 'approved',
//    is_sellable = true), or edit a package that is already approved. Everyone else gets
//    403 tariff_approval_gate_closed. A sellable package needs a price (DB constraint).
//    Customers can then buy it by bank transfer (src/payments/bank-transfer.ts).
//  * Seeded ILLUSTRATIVE FIXTURE rows (approval_status 'fixture') stay fixtures: their status
//    and sellability cannot change and they can never be given a price. Codes starting with
//    FIXTURE- are reserved for the seed.
//  * Every create / edit writes an audit_logs row with the before and after state.
import type { Db, Queryable } from "../db/client.ts";
import { pgError } from "../db/client.ts";
import type { Package, PackageRule, PackageType } from "../db/types.ts";
import { formatData, formatDuration, formatNaira } from "../customer/format.ts";
import { adminAudit } from "./audit.ts";
import { AdminInputError } from "./http.ts";
import type { AdminRole } from "./types.ts";

export const TARIFF_GATE_NOTE =
  "Only the owner account can approve a price and put a package on sale. Other admins can create, price and retire DRAFT packages.";

export function priceSourceLabel(p: Pick<Package, "approval_status" | "is_sellable" | "price_minor">): string {
  if (p.approval_status === "fixture") return "ILLUSTRATIVE FIXTURE";
  if (p.approval_status === "approved" && p.is_sellable) return "APPROVED";
  if (p.price_minor === null) return "NO PRICE SET";
  return "DRAFT PRICE — NOT APPROVED";
}

export function toAdminPackage(p: Package, rules: PackageRule[] = []) {
  const rule = (k: string) => {
    const r = rules.find((x) => x.package_id === p.id && x.rule_key === k);
    const v = (r?.rule_value as { value?: unknown } | undefined)?.value;
    return typeof v === "number" ? v : null;
  };
  return {
    id: p.id, code: p.code, name: p.name, packageType: p.package_type,
    timeAllowanceSeconds: p.time_allowance_seconds, timeLabel: p.time_allowance_seconds === null ? "—" : formatDuration(p.time_allowance_seconds),
    dataAllowanceBytes: p.data_allowance_bytes, dataLabel: p.data_allowance_bytes === null ? "—" : formatData(p.data_allowance_bytes),
    validitySeconds: p.validity_seconds, validityLabel: formatDuration(p.validity_seconds),
    priceMinor: p.price_minor, currency: p.currency,
    priceLabel: p.price_minor === null ? "Price not set (D9)"
      : `${formatNaira(p.price_minor, p.currency)}${p.approval_status === "approved" && p.is_sellable ? "" : " (draft)"}`,
    priceSource: priceSourceLabel(p),
    approvalStatus: p.approval_status, isSellable: p.is_sellable, active: p.approval_status !== "retired",
    isIllustrativeFixture: p.approval_status === "fixture",
    notes: p.notes,
    bandwidthDownKbps: rule("bandwidth_down_kbps"), bandwidthUpKbps: rule("bandwidth_up_kbps"),
    checkoutOpen: p.approval_status === "approved" && p.is_sellable,
  };
}
export type AdminPackage = ReturnType<typeof toAdminPackage>;

export async function listAdminPackages(db: Queryable): Promise<AdminPackage[]> {
  const pkgs = await db.query<Package>(
    `SELECT * FROM packages ORDER BY approval_status = 'retired', approval_status <> 'fixture',
            CASE package_type WHEN 'time' THEN 1 WHEN 'data' THEN 2 ELSE 3 END, code`);
  const rules = await db.query<PackageRule>("SELECT * FROM package_rules");
  return pkgs.map((p) => toAdminPackage(p, rules));
}

const TYPES: readonly PackageType[] = ["time", "data", "combined"];
const MAX_SECONDS = 366 * 24 * 3600;
const MAX_BYTES = 10_000_000_000_000; // 10 TB, decimal

function posInt(body: Record<string, unknown>, key: string, max: number): number | null | undefined {
  if (!(key in body)) return undefined;
  const v = body[key];
  if (v === null || v === "") return null;
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0 || v > max) {
    throw new AdminInputError("invalid_field", `"${key}" must be a positive whole number (max ${max}) or null`);
  }
  return v;
}

function text(body: Record<string, unknown>, key: string, max: number): string | null | undefined {
  if (!(key in body)) return undefined;
  const v = body[key];
  if (v === null) return null;
  if (typeof v !== "string" || v.trim().length > max) throw new AdminInputError("invalid_field", `"${key}" must be text (max ${max} characters)`);
  return v.trim();
}

/** The console form sends "true" / "false" from a select; the API also takes real booleans. */
function normalizeSellable(body: Record<string, unknown>) {
  if (body.isSellable === "true") body.isSellable = true;
  else if (body.isSellable === "false") body.isSellable = false;
}

function refuseGate(body: Record<string, unknown>, role: AdminRole) {
  normalizeSellable(body);
  if ((body.isSellable === true || body.approvalStatus === "approved") && role !== "owner") {
    throw new AdminInputError("tariff_approval_gate_closed", TARIFF_GATE_NOTE, 403);
  }
  if ("currency" in body && body.currency !== "NGN") throw new AdminInputError("invalid_field", "currency must be NGN");
}

function checkShape(type: PackageType, time: number | null, data: number | null) {
  const ok = (type === "time" && time !== null && data === null) || (type === "data" && data !== null && time === null)
    || (type === "combined" && time !== null && data !== null);
  if (!ok) {
    throw new AdminInputError("invalid_package_shape",
      "time packages need timeAllowanceSeconds only; data packages need dataAllowanceBytes only; combined packages need both");
  }
}

const auditState = (p: Package) => ({
  code: p.code, name: p.name, package_type: p.package_type, time_allowance_seconds: p.time_allowance_seconds,
  data_allowance_bytes: p.data_allowance_bytes, validity_seconds: p.validity_seconds, price_minor: p.price_minor,
  currency: p.currency, approval_status: p.approval_status, is_sellable: p.is_sellable, notes: p.notes,
});

function rethrowPg(err: unknown): never {
  const e = pgError(err);
  if (e.code === "23505") throw new AdminInputError("duplicate_code", "a package with that code already exists", 409);
  if (e.code === "23514") throw new AdminInputError("constraint_violation", e.message);
  throw err;
}

export async function createPackage(
  db: Db, adminUserId: string, body: Record<string, unknown>, role: AdminRole = "admin",
): Promise<AdminPackage> {
  refuseGate(body, role);
  const code = typeof body.code === "string" ? body.code.trim().toUpperCase() : "";
  if (!/^[A-Z0-9][A-Z0-9-]{2,39}$/.test(code)) throw new AdminInputError("invalid_code", "code must be 3-40 characters: A-Z, 0-9 and '-'");
  if (code.startsWith("FIXTURE-")) throw new AdminInputError("reserved_code", "FIXTURE- codes are reserved for the illustrative seed");
  const name = text(body, "name", 120);
  if (!name) throw new AdminInputError("invalid_field", '"name" is required');
  const type = body.packageType as PackageType;
  if (!TYPES.includes(type)) throw new AdminInputError("invalid_field", '"packageType" must be time, data or combined');
  const time = posInt(body, "timeAllowanceSeconds", MAX_SECONDS) ?? null;
  const data = posInt(body, "dataAllowanceBytes", MAX_BYTES) ?? null;
  const validity = posInt(body, "validitySeconds", MAX_SECONDS);
  if (!validity) throw new AdminInputError("invalid_field", '"validitySeconds" is required');
  const price = posInt(body, "priceMinor", 100_000_000) ?? null;
  const status = body.approvalStatus === undefined || body.approvalStatus === "draft" ? "draft"
    : body.approvalStatus === "retired" ? "retired" : body.approvalStatus === "approved" ? "approved" : null;
  if (!status) throw new AdminInputError("invalid_field", '"approvalStatus" must be draft, approved or retired');
  const sellable = status === "approved" && body.isSellable === true;
  if (sellable && price === null) throw new AdminInputError("price_required", "set a price before putting a package on sale");
  checkShape(type, time, data);
  const notes = text(body, "notes", 500) ?? null;
  return db.transaction(async (tx) => {
    let created: Package;
    try {
      [created] = await tx.query<Package>(
        `INSERT INTO packages (code, name, package_type, time_allowance_seconds, data_allowance_bytes, validity_seconds,
                               price_minor, currency, approval_status, is_sellable, notes)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'NGN', $8, $9, $10) RETURNING *`,
        [code, name, type, time, data, validity, price, status, sellable, notes]);
    } catch (err) {
      rethrowPg(err);
    }
    await adminAudit(tx, { adminUserId, action: "admin.package_created", entityType: "packages", entityId: created.id,
      after: { ...auditState(created), price_source: priceSourceLabel(created) } });
    return toAdminPackage(created);
  });
}

export async function updatePackage(
  db: Db, adminUserId: string, packageId: string, body: Record<string, unknown>, role: AdminRole = "admin",
): Promise<AdminPackage> {
  refuseGate(body, role);
  if ("code" in body) throw new AdminInputError("immutable_field", "package codes cannot be changed");
  return db.transaction(async (tx) => {
    const [before] = await tx.query<Package>("SELECT * FROM packages WHERE id = $1 FOR UPDATE", [packageId]);
    if (!before) throw new AdminInputError("package_not_found", "package not found", 404);
    const fixture = before.approval_status === "fixture";
    if (before.approval_status === "approved" && role !== "owner") {
      throw new AdminInputError("tariff_approval_gate_closed", "only the owner account can change an approved package", 403);
    }
    const name = text(body, "name", 120);
    if (name === null || name === "") throw new AdminInputError("invalid_field", '"name" cannot be empty');
    const type = (body.packageType ?? before.package_type) as PackageType;
    if (!TYPES.includes(type)) throw new AdminInputError("invalid_field", '"packageType" must be time, data or combined');
    const timeIn = posInt(body, "timeAllowanceSeconds", MAX_SECONDS);
    const dataIn = posInt(body, "dataAllowanceBytes", MAX_BYTES);
    const validityIn = posInt(body, "validitySeconds", MAX_SECONDS);
    if (validityIn === null) throw new AdminInputError("invalid_field", '"validitySeconds" cannot be null');
    const priceIn = posInt(body, "priceMinor", 100_000_000);
    const time = timeIn === undefined ? before.time_allowance_seconds : timeIn;
    const data = dataIn === undefined ? before.data_allowance_bytes : dataIn;
    checkShape(type, time, data);

    let status = before.approval_status;
    const wantActive = body.active === undefined ? undefined : body.active === true;
    if (body.approvalStatus !== undefined || wantActive !== undefined) {
      const requested = body.approvalStatus ?? (wantActive ? "draft" : "retired");
      if (fixture) {
        if (requested !== "fixture") throw new AdminInputError("fixture_locked", "seeded ILLUSTRATIVE FIXTURE packages stay fixtures (not sellable, no price)", 403);
      } else if (requested === "draft" || requested === "retired" || requested === "approved") {
        status = requested;
      } else {
        throw new AdminInputError("invalid_field", '"approvalStatus" must be draft, approved or retired');
      }
    }
    if (fixture && priceIn !== undefined && priceIn !== null) {
      throw new AdminInputError("fixture_locked", "seeded ILLUSTRATIVE FIXTURE packages can never be given a price (D9)", 403);
    }
    const notes = text(body, "notes", 500);
    const price = priceIn === undefined ? before.price_minor : priceIn;
    let sellable = body.isSellable === undefined ? before.is_sellable : body.isSellable === true;
    if (status !== "approved") sellable = false;
    if (sellable && price === null) throw new AdminInputError("price_required", "set a price before putting a package on sale");
    let after: Package;
    try {
      [after] = await tx.query<Package>(
        `UPDATE packages SET name = $2, package_type = $3, time_allowance_seconds = $4, data_allowance_bytes = $5,
                validity_seconds = $6, price_minor = $7, approval_status = $8, notes = $9, is_sellable = $10
          WHERE id = $1 RETURNING *`,
        [before.id, name ?? before.name, type, time, data, validityIn ?? before.validity_seconds,
          price, status, notes === undefined ? before.notes : notes, sellable]);
    } catch (err) {
      rethrowPg(err);
    }
    await adminAudit(tx, { adminUserId, action: "admin.package_updated", entityType: "packages", entityId: before.id,
      before: auditState(before), after: { ...auditState(after), price_source: priceSourceLabel(after) } });
    return toAdminPackage(after);
  });
}
