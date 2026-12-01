// Static project metadata shown on placeholder screens and returned by /api/health.

export const project = {
  product: "Xcel Tech Neighbourhood Internet",
  brand: "Xcel Tech",
  operator: "Excel Palace Global Concept",
  job: "P2-DEV-08",
  stage: "local development: customer portal registration, dev-stub phone OTP, two-device limit, customer dashboard and illustrative package catalogue, deterministic billing and trial entitlement engine, payment service in Paystack test mode / local test double, private admin console and operations controls, loopback-only FreeRADIUS lab and RADIUS session worker (RFC 2865/2866/5176) (not deployed, no SMS provider, no live payments, no live NAS / Omada access control)",
  appVersion: "0.8.0",
  dataModelVersion: "1.1",
} as const;

// The 20 Version 1.1 tables, matching db/migrations/.
export const version11Modules = {
  "Customer management": ["customers", "phone_verifications"],
  "Device management": ["registered_devices", "device_events", "device_mac_bindings"],
  Packages: ["packages", "package_rules"],
  Payments: ["payment_transactions", "payment_webhooks", "bank_transfer_confirmations"],
  Billing: ["entitlements", "entitlement_ledger"],
  Trials: ["trial_cycles", "trial_history"],
  Authentication: ["radius_users", "radius_sessions", "portal_login_tokens"],
  Network: ["access_points", "network_events"],
  Monitoring: ["usage_records", "service_health"],
  Administration: ["admin_users", "audit_logs"],
} as const;

export const version11Tables: string[] = Object.values(version11Modules).flat();
