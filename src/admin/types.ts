// Admin module types (P2-DEV-07). Mirrors db/migrations/0010_admin_audit.sql admin_users.
export type AdminRole = "owner" | "admin" | "support" | "viewer";

export interface AdminUser {
  id: string;
  email: string;
  display_name: string;
  role: AdminRole;
  password_hash: string;
  mfa_method: "totp" | "webauthn" | null;
  mfa_enabled: boolean;
  status: "active" | "disabled";
  last_login_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

/** What a request is allowed to do. viewer: read; support: + customer controls; admin/owner: everything. */
export type AdminPermission = "read" | "customers" | "packages" | "payments" | "settings";

const ROLE_PERMISSIONS: Record<AdminRole, readonly AdminPermission[]> = {
  owner: ["read", "customers", "packages", "payments", "settings"],
  admin: ["read", "customers", "packages", "payments", "settings"],
  support: ["read", "customers"],
  viewer: ["read"],
};

export const can = (role: AdminRole, permission: AdminPermission) => ROLE_PERMISSIONS[role].includes(permission);

export interface AdminSession {
  admin: Pick<AdminUser, "id" | "email" | "display_name" | "role" | "mfa_enabled" | "mfa_method">;
  sessionId: string;
  expiresAt: Date;
}
