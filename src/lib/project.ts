// Static project metadata shown on placeholder screens and returned by /api/health.

export const project = {
  product: "Xcel Tech Neighbourhood Internet",
  brand: "Xcel Tech",
  operator: "Excel Palace Global Concept",
  job: "P2-DEV-03",
  stage: "local development: customer portal registration, dev-stub phone OTP and two-device limit (not deployed, no SMS provider, no live payments, no network access control)",
  appVersion: "0.3.0",
  dataModelVersion: "1.1",
} as const;

// The 20 Version 1.1 tables, matching db/migrations/.
export const version11Modules = {
  "Customer management": ["customers", "phone_verifications"],
  "Device management": ["registered_devices", "device_events"],
  Packages: ["packages", "package_rules"],
  Payments: ["payment_transactions", "payment_webhooks"],
  Billing: ["entitlements", "entitlement_ledger"],
  Trials: ["trial_cycles", "trial_history"],
  Authentication: ["radius_users", "radius_sessions"],
  Network: ["access_points", "network_events"],
  Monitoring: ["usage_records", "service_health"],
  Administration: ["admin_users", "audit_logs"],
} as const;

export const version11Tables: string[] = Object.values(version11Modules).flat();

// ILLUSTRATIVE FIXTURES ONLY — copied from the share's illustrative table.
// Not approved commercial offers; no price is shown because none is approved.
export type FixturePackage = {
  name: string;
  type: "time" | "data" | "combined";
  allowance: string;
  validity: string;
};

export const illustrativeFixturePackages: FixturePackage[] = [
  { name: "Starter", type: "time", allowance: "1 hour", validity: "24 hours" },
  { name: "Daily", type: "time", allowance: "3 hours", validity: "24 hours" },
  { name: "Extended", type: "time", allowance: "6 hours", validity: "7 days" },
  { name: "Data Starter", type: "data", allowance: "500 MB", validity: "7 days" },
  { name: "Data Plus", type: "data", allowance: "1 GB", validity: "7 days" },
  { name: "Combined", type: "combined", allowance: "6 hours + 2 GB (whichever first)", validity: "7 days" },
];
