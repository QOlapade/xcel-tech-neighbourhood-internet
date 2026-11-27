// Bandwidth setting fields (P2-DEV-07): PERSISTED CONFIG ONLY — NO LIVE OMADA / RADIUS PUSH.
//
// Storage, with zero schema changes (the 20 Version 1.1 tables have no generic settings table):
//  * Per-package caps -> package_rules rows 'bandwidth_down_kbps' / 'bandwidth_up_kbps'
//    (0004_packages.sql: "Per-package policy such as bandwidth limits"), upserted.
//  * Service-wide defaults (default cap, trial cap, fair-use note) -> an append-only
//    audit_logs row (action admin.bandwidth_settings_updated, entity system_settings/bandwidth);
//    the newest row is the current value, older rows are the change history. If SWE prefers a
//    dedicated settings table, a later migration can add one and backfill from these rows.
// Values are integers in kbps (1 Mbps = 1,000 kbps). Nothing here is sent to the Omada
// Controller or FreeRADIUS; P2-DEV-08 / P2-DEV-14 decide how caps are enforced.
import type { Db, Queryable } from "../db/client.ts";
import type { Package, PackageRule } from "../db/types.ts";
import { formatWat } from "../customer/format.ts";
import { adminAudit } from "./audit.ts";
import { AdminInputError, isUuid } from "./http.ts";

export const BANDWIDTH_LABEL = "PERSISTED CONFIG ONLY — NO LIVE OMADA / RADIUS PUSH";

export interface BandwidthDefaults {
  defaultDownloadKbps: number | null;
  defaultUploadKbps: number | null;
  trialDownloadKbps: number | null;
  trialUploadKbps: number | null;
  fairUseNote: string | null;
}

const EMPTY: BandwidthDefaults = {
  defaultDownloadKbps: null, defaultUploadKbps: null, trialDownloadKbps: null, trialUploadKbps: null, fairUseNote: null,
};
const KEYS = ["defaultDownloadKbps", "defaultUploadKbps", "trialDownloadKbps", "trialUploadKbps"] as const;
const MIN_KBPS = 64;
const MAX_KBPS = 1_000_000;

export async function getBandwidthSettings(db: Queryable) {
  const [latest] = await db.query<{ after_state: { settings?: BandwidthDefaults } | null; occurred_at: Date; email: string | null }>(
    `SELECT a.after_state, a.occurred_at, u.email FROM audit_logs a LEFT JOIN admin_users u ON u.id = a.admin_user_id
      WHERE a.action = 'admin.bandwidth_settings_updated' AND a.entity_type = 'system_settings' AND a.entity_id = 'bandwidth'
      ORDER BY a.occurred_at DESC, a.id DESC LIMIT 1`);
  const pkgs = await db.query<Package>("SELECT * FROM packages WHERE approval_status <> 'retired' ORDER BY code");
  const rules = await db.query<PackageRule>(
    "SELECT * FROM package_rules WHERE rule_key IN ('bandwidth_down_kbps', 'bandwidth_up_kbps')");
  const val = (pid: string, k: string) => {
    const r = rules.find((x) => x.package_id === pid && x.rule_key === k);
    return r ? { value: (r.rule_value as { value?: number }).value ?? null, illustrative: (r.rule_value as { illustrative?: boolean }).illustrative === true } : null;
  };
  return {
    ok: true as const,
    label: BANDWIDTH_LABEL,
    livePush: false as const,
    units: "kbps (1 Mbps = 1,000 kbps)",
    defaults: { ...EMPTY, ...(latest?.after_state?.settings ?? {}) },
    lastUpdated: latest ? { atWat: formatWat(latest.occurred_at), by: latest.email } : null,
    packages: pkgs.map((p) => {
      const down = val(p.id, "bandwidth_down_kbps");
      const up = val(p.id, "bandwidth_up_kbps");
      return { packageId: p.id, code: p.code, name: p.name, approvalStatus: p.approval_status,
        downloadKbps: down?.value ?? null, uploadKbps: up?.value ?? null,
        illustrative: Boolean(down?.illustrative || up?.illustrative) };
    }),
  };
}

function kbps(v: unknown, key: string): number | null {
  if (v === null || v === "" || v === undefined) return null;
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < MIN_KBPS || v > MAX_KBPS) {
    throw new AdminInputError("invalid_field", `"${key}" must be a whole number of kbps between ${MIN_KBPS} and ${MAX_KBPS}, or null`);
  }
  return v;
}

/** Partial update: a field that is absent keeps its value, null clears it. */
export async function updateBandwidthSettings(db: Db, adminUserId: string, body: Record<string, unknown>) {
  const patch: Partial<BandwidthDefaults> = {};
  for (const k of KEYS) if (k in body) patch[k] = kbps(body[k], k);
  if ("fairUseNote" in body) {
    if (body.fairUseNote !== null && typeof body.fairUseNote !== "string") throw new AdminInputError("invalid_field", '"fairUseNote" must be text');
    patch.fairUseNote = typeof body.fairUseNote === "string" && body.fairUseNote.trim() ? body.fairUseNote.trim().slice(0, 500) : null;
  }
  const pkgUpdates = body.packages === undefined ? [] : body.packages;
  if (!Array.isArray(pkgUpdates)) throw new AdminInputError("invalid_field", '"packages" must be a list');
  const parsed = pkgUpdates.map((u: Record<string, unknown>) => {
    if (!u || !isUuid(u.packageId)) throw new AdminInputError("invalid_field", "each package entry needs a packageId");
    return { packageId: u.packageId, down: kbps(u.downloadKbps, "downloadKbps"), up: kbps(u.uploadKbps, "uploadKbps") };
  });

  return db.transaction(async (tx) => {
    const before = await getBandwidthSettings(tx);
    const next: BandwidthDefaults = { ...before.defaults, ...patch };
    const changes: unknown[] = [];
    for (const u of parsed) {
      const [pkg] = await tx.query<Package>("SELECT * FROM packages WHERE id = $1", [u.packageId]);
      if (!pkg) throw new AdminInputError("package_not_found", `package ${u.packageId} not found`, 404);
      for (const [key, value] of [["bandwidth_down_kbps", u.down], ["bandwidth_up_kbps", u.up]] as const) {
        if (value === null) {
          await tx.query("DELETE FROM package_rules WHERE package_id = $1 AND rule_key = $2", [pkg.id, key]);
        } else {
          await tx.query(
            `INSERT INTO package_rules (package_id, rule_key, rule_value) VALUES ($1, $2, $3)
             ON CONFLICT (package_id, rule_key) DO UPDATE SET rule_value = EXCLUDED.rule_value`,
            [pkg.id, key, { value, unit: "kbps", illustrative: pkg.approval_status === "fixture", set_by: "admin", live_push: false }]);
        }
      }
      changes.push({ package_id: pkg.id, code: pkg.code, download_kbps: u.down, upload_kbps: u.up });
    }
    await adminAudit(tx, {
      adminUserId, action: "admin.bandwidth_settings_updated", entityType: "system_settings", entityId: "bandwidth",
      before: { settings: before.defaults }, after: { settings: next, package_changes: changes, live_push: false, label: BANDWIDTH_LABEL },
    });
    return getBandwidthSettings(tx);
  });
}
