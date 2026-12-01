// Row types for the 20 Version 1.1 tables (db/migrations/0001…0010).
// Conventions: uuid/text/macaddr/inet -> string, timestamptz -> Date, jsonb -> unknown
// object, bigint/integer -> number (the client parses int8 as Number; every value here is
// far below 2^53), nullable columns -> `T | null`.

export type Json = Record<string, unknown>;

// ---- Enumerations (mirror the CHECK constraints) ---------------------------------------

/** customers.trial_status. Spec names: NewCustomer, FreeTrial, PaymentRequired, PaidAccess, TrialEligible. */
export type TrialStatus = "new_customer" | "free_trial" | "payment_required" | "paid_access" | "trial_eligible";
export const TRIAL_STATUSES: readonly TrialStatus[] = [
  "new_customer", "free_trial", "payment_required", "paid_access", "trial_eligible",
];

export type AccountStatus = "active" | "suspended" | "closed";
export type DeviceStatus = "active" | "removed" | "replaced";
export type DeviceEventType =
  | "registered" | "authenticated" | "removed" | "replacement_requested"
  | "replaced" | "third_device_rejected" | "mac_changed";
export type PackageType = "time" | "data" | "combined";
export type PackageApprovalStatus = "fixture" | "draft" | "approved" | "retired";
export type PaymentProvider = "paystack" | "test_stub" | "bank_transfer";
export type PaymentMode = "test" | "live";
export type PaymentKind = "charge" | "reversal";
export type PaymentStatus = "initialized" | "pending" | "success" | "failed" | "abandoned";
export type WebhookResult =
  | "received" | "credited" | "duplicate_ignored" | "rejected_signature"
  | "rejected_verification" | "no_matching_transaction" | "error";
export type EntitlementSource = "paid" | "trial";
export type EntitlementStatus = "active" | "exhausted" | "expired" | "revoked";
export type EntitlementEndReason =
  | "time_exhausted" | "data_exhausted" | "validity_expired" | "reversed" | "admin_revoked";
export type LedgerEntryType = "credit" | "debit_time" | "debit_data" | "expiry" | "reversal" | "adjustment";
export type TrialIssueReason = "first_registration" | "paid_allowance_exhausted";
export type TrialCycleStatus = "eligible" | "active" | "exhausted";
export type TrialHistoryEvent = "issued" | "started" | "usage_recorded" | "session_stopped" | "exhausted";

// ---- Customer management ---------------------------------------------------------------

export interface Customer {
  id: string;
  /** Optional since 0011 (e-mail + password accounts); set for legacy phone + OTP accounts. */
  phone_e164: string | null;
  phone_verified_at: Date | null;
  /** Lower-case login e-mail (0011). */
  email: string | null;
  password_hash: string | null;
  password_set_at: Date | null;
  /** GENERATED: COALESCE(phone_verified_at, password_set_at). The account has a usable identity. */
  identity_verified_at: Date | null;
  display_name: string | null;
  account_status: AccountStatus;
  trial_status: TrialStatus;
  trial_cycle_count: number;
  created_at: Date;
  updated_at: Date;
}

export interface PhoneVerification {
  id: string;
  customer_id: string | null;
  phone_e164: string;
  code_hash: string;
  provider: string;
  status: "pending" | "verified" | "expired" | "failed";
  attempt_count: number;
  expires_at: Date;
  verified_at: Date | null;
  created_at: Date;
}

// ---- Device management -----------------------------------------------------------------

export interface RegisteredDevice {
  id: string;
  customer_id: string;
  slot: 1 | 2;
  mac_address: string;
  label: string | null;
  status: DeviceStatus;
  replaced_by_device_id: string | null;
  registered_at: Date;
  removed_at: Date | null;
}

export interface DeviceEvent {
  id: number;
  customer_id: string;
  device_id: string | null;
  event_type: DeviceEventType;
  observed_mac: string | null;
  details: Json;
  occurred_at: Date;
}

// ---- Packages --------------------------------------------------------------------------

export interface Package {
  id: string;
  code: string;
  name: string;
  package_type: PackageType;
  time_allowance_seconds: number | null;
  data_allowance_bytes: number | null;
  validity_seconds: number;
  /** Minor units (kobo for NGN). NULL until Quadri approves a price (D9). Never hardcoded. */
  price_minor: number | null;
  currency: string;
  approval_status: PackageApprovalStatus;
  is_sellable: boolean;
  notes: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface PackageRule {
  id: string;
  package_id: string;
  rule_key: "bandwidth_down_kbps" | "bandwidth_up_kbps" | "max_devices" | "other";
  rule_value: Json;
  created_at: Date;
}

// ---- Payments --------------------------------------------------------------------------

export interface PaymentTransaction {
  id: string;
  customer_id: string;
  package_id: string | null;
  kind: PaymentKind;
  reverses_transaction_id: string | null;
  provider: PaymentProvider;
  provider_mode: PaymentMode;
  provider_reference: string;
  amount_minor: number;
  currency: string;
  status: PaymentStatus;
  verified_status: string | null;
  verified_amount_minor: number | null;
  verified_currency: string | null;
  verified_at: Date | null;
  settled_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface PaymentWebhook {
  id: number;
  provider: PaymentProvider;
  event_type: string;
  provider_reference: string | null;
  idempotency_key: string;
  signature_valid: boolean;
  payload: Json;
  payload_sha256: string;
  payment_transaction_id: string | null;
  processing_result: WebhookResult;
  received_at: Date;
  processed_at: Date | null;
}

// ---- Billing ---------------------------------------------------------------------------

export interface Entitlement {
  id: string;
  customer_id: string;
  source_type: EntitlementSource;
  payment_transaction_id: string | null;
  trial_cycle_id: string | null;
  package_id: string | null;
  time_allowance_seconds: number | null;
  data_allowance_bytes: number | null;
  time_used_seconds: number;
  data_used_bytes: number;
  status: EntitlementStatus;
  activated_at: Date;
  valid_until: Date | null;
  ended_at: Date | null;
  ended_reason: EntitlementEndReason | null;
  created_at: Date;
  updated_at: Date;
}

export interface LedgerEntry {
  id: number;
  entitlement_id: string;
  customer_id: string;
  entry_type: LedgerEntryType;
  time_seconds_delta: number;
  data_bytes_delta: number;
  payment_transaction_id: string | null;
  usage_record_id: number | null;
  reverses_entry_id: number | null;
  idempotency_key: string;
  created_by_admin_id: string | null;
  note: string | null;
  created_at: Date;
}

// ---- Trials ----------------------------------------------------------------------------

export interface TrialCycle {
  id: string;
  customer_id: string;
  cycle_number: number;
  issued_reason: TrialIssueReason;
  triggering_entitlement_id: string | null;
  allowance_seconds: number;
  used_seconds: number;
  status: TrialCycleStatus;
  issued_at: Date;
  started_at: Date | null;
  exhausted_at: Date | null;
}

export interface TrialHistory {
  id: number;
  trial_cycle_id: string;
  customer_id: string;
  event_type: TrialHistoryEvent;
  seconds_delta: number;
  remaining_seconds: number;
  details: Json;
  occurred_at: Date;
}

// ---- Authentication --------------------------------------------------------------------

export interface RadiusUser {
  id: string;
  customer_id: string;
  device_id: string;
  username: string;
  credential_hash: string | null;
  auth_method: "undecided" | "mac_auth" | "portal_token" | "pap";
  status: "enabled" | "disabled";
  created_at: Date;
  updated_at: Date;
}

export interface RadiusSession {
  id: string;
  acct_unique_id: string;
  acct_session_id: string;
  radius_user_id: string;
  customer_id: string;
  device_id: string;
  entitlement_id: string | null;
  access_point_id: string | null;
  nas_ip_address: string | null;
  nas_identifier: string | null;
  calling_station_id: string | null;
  framed_ip_address: string | null;
  started_at: Date;
  last_interim_at: Date | null;
  stopped_at: Date | null;
  session_time_seconds: number;
  input_octets: number;
  output_octets: number;
  terminate_cause: string | null;
  status: "active" | "disconnect_requested" | "stopped";
  disconnect_result: "ack" | "nak" | "timeout" | "not_supported" | null;
}

// ---- Network & monitoring --------------------------------------------------------------

export interface AccessPoint {
  id: string;
  name: string;
  model: string;
  hardware_revision: string | null;
  firmware_version: string | null;
  mac_address: string | null;
  management_ip: string | null;
  placement: "outdoor" | "indoor";
  status: "planned" | "discovered" | "adopted" | "retired";
  notes: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface NetworkEvent {
  id: number;
  event_type:
    | "wan_failover" | "wan_restored" | "ap_offline" | "ap_online" | "controller_restart"
    | "disconnect_request_sent" | "coa_request_sent" | "dynauth_ack" | "dynauth_nak" | "dynauth_timeout";
  wan_label: "airtel" | "starlink" | null;
  access_point_id: string | null;
  radius_session_id: string | null;
  details: Json;
  occurred_at: Date;
}

export interface UsageRecord {
  id: number;
  customer_id: string;
  entitlement_id: string | null;
  radius_session_id: string | null;
  device_id: string | null;
  source: "radius_interim" | "radius_stop" | "admin_adjustment";
  period_start: Date;
  period_end: Date;
  account_connected_seconds: number;
  input_octets: number;
  output_octets: number;
  recorded_at: Date;
}

export interface ServiceHealth {
  id: number;
  service:
    | "app" | "postgresql" | "freeradius" | "redis" | "omada_controller"
    | "payment_provider" | "otp_provider" | "wan_airtel" | "wan_starlink";
  status: "ok" | "degraded" | "down" | "unknown";
  detail: string | null;
  checked_at: Date;
}

// ---- Administration --------------------------------------------------------------------

export interface AdminUser {
  id: string;
  email: string;
  display_name: string;
  role: "owner" | "admin" | "support" | "viewer";
  password_hash: string;
  mfa_method: "totp" | "webauthn" | null;
  mfa_enabled: boolean;
  status: "active" | "disabled";
  last_login_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface AuditLog {
  id: number;
  actor_type: "admin" | "system" | "customer" | "payment_webhook" | "radius";
  admin_user_id: string | null;
  action: string;
  entity_type: string;
  entity_id: string | null;
  before_state: Json | null;
  after_state: Json | null;
  source_ip: string | null;
  occurred_at: Date;
}

/** Table name -> row type, for all 20 Version 1.1 tables. */
export interface Tables {
  customers: Customer;
  phone_verifications: PhoneVerification;
  registered_devices: RegisteredDevice;
  device_events: DeviceEvent;
  packages: Package;
  package_rules: PackageRule;
  payment_transactions: PaymentTransaction;
  payment_webhooks: PaymentWebhook;
  entitlements: Entitlement;
  entitlement_ledger: LedgerEntry;
  trial_cycles: TrialCycle;
  trial_history: TrialHistory;
  radius_users: RadiusUser;
  radius_sessions: RadiusSession;
  access_points: AccessPoint;
  network_events: NetworkEvent;
  usage_records: UsageRecord;
  service_health: ServiceHealth;
  admin_users: AdminUser;
  audit_logs: AuditLog;
  bank_transfer_confirmations: BankTransferConfirmation;
  device_mac_bindings: DeviceMacBinding;
  portal_login_tokens: PortalLoginToken;
}
export type TableName = keyof Tables;

export const TABLE_NAMES: readonly TableName[] = [
  "customers", "phone_verifications", "registered_devices", "device_events", "packages",
  "package_rules", "payment_transactions", "payment_webhooks", "entitlements", "entitlement_ledger",
  "trial_cycles", "trial_history", "radius_users", "radius_sessions", "access_points",
  "network_events", "usage_records", "service_health", "admin_users", "audit_logs",
  "bank_transfer_confirmations", "device_mac_bindings", "portal_login_tokens",
];

/** 0013: a one-time login handed to the Omada controller for one device (password stored hashed). */
export interface PortalLoginToken {
  id: string;
  customer_id: string;
  device_id: string;
  username: string;
  password_hash: string;
  client_ip: string | null;
  ap_mac: string | null;
  ssid_name: string | null;
  expires_at: Date;
  first_used_at: Date | null;
  created_at: Date;
}

/** 0012: the account that owns a device MAC for good (until an admin releases it). */
export interface DeviceMacBinding {
  mac_address: string;
  customer_id: string;
  bound_at: Date;
  released_at: Date | null;
  released_by_admin_id: string | null;
  release_reason: string | null;
}

/** 0011: what the customer said about a bank transfer and the admin's final decision. */
export interface BankTransferConfirmation {
  payment_transaction_id: string;
  payer_name: string | null;
  customer_note: string | null;
  decision: "confirmed" | "rejected" | null;
  decided_by_admin_id: string | null;
  decided_at: Date | null;
  admin_note: string | null;
  created_at: Date;
}
