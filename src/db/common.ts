// Small helpers shared by the contract modules.
import type { Queryable } from "./client.ts";
import type { AuditLog, Customer, Json } from "./types.ts";

export type ContractErrorCode =
  | "customer_not_found"
  | "device_not_found"
  | "package_not_payable"
  | "duplicate_payment_reference"
  | "payment_not_found"
  | "payment_not_reversible"
  | "entitlement_not_expirable"
  | "session_not_found"
  | "account_not_active";

/** An expected business refusal the caller can show or log (never an invariant breach). */
export class ContractError extends Error {
  readonly code: ContractErrorCode;
  constructor(code: ContractErrorCode, message: string) {
    super(message);
    this.name = "ContractError";
    this.code = code;
  }
}

/** Locks the customer row for the rest of the transaction (serialises per-account changes). */
export async function lockCustomer(tx: Queryable, customerId: string): Promise<Customer> {
  const [customer] = await tx.query<Customer>("SELECT * FROM customers WHERE id = $1 FOR UPDATE", [customerId]);
  if (!customer) throw new ContractError("customer_not_found", `customer ${customerId} not found`);
  return customer;
}

export async function writeAudit(
  tx: Queryable,
  entry: Pick<AuditLog, "actor_type" | "action" | "entity_type" | "entity_id"> & {
    admin_user_id?: string | null;
    before_state?: Json | null;
    after_state?: Json | null;
  },
): Promise<void> {
  await tx.query(
    `INSERT INTO audit_logs (actor_type, admin_user_id, action, entity_type, entity_id, before_state, after_state)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [entry.actor_type, entry.admin_user_id ?? null, entry.action, entry.entity_type, entry.entity_id,
      entry.before_state ?? null, entry.after_state ?? null],
  );
}
