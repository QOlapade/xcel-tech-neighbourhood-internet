// Manual bank transfer: the interim way to pay until Paystack approves the account.
//
//   1. A signed-in customer picks an APPROVED, sellable package and asks to pay by transfer.
//      The server creates a pending charge (provider 'bank_transfer', mode 'live') priced from
//      the packages row and gives back a short reference plus the bank details to send to.
//   2. The customer sends the money from their banking app, with the reference in the
//      narration / description.
//   3. An admin checks the bank account, then CONFIRMS (credits the package through the same
//      ledger path as Paystack) or REJECTS the transfer in /admin -> Payments. Every decision
//      is final, audited and needs a note. A wrong confirmation is undone with a reversal.
//
// The database backs this up: a bank-transfer charge can never reach 'success' without a
// 'confirmed' row in bank_transfer_confirmations (0011), and the paid entitlement still needs
// a verified successful charge (0006).
import { randomBytes } from "node:crypto";
import type { Db, Queryable } from "../db/client.ts";
import { pgError } from "../db/client.ts";
import { writeAudit } from "../db/common.ts";
import { syncTrialStatus } from "../db/entitlements.ts";
import { creditVerifiedPaymentTx } from "../db/payments.ts";
import type { Customer, Package, PaymentTransaction, TrialStatus } from "../db/types.ts";
import { formatNaira, formatWat } from "../customer/format.ts";
import type { AccessAuthorisationHook, AccessAuthorisationResult } from "./access-hook.ts";
import { NOOP_ACCESS_RESULT } from "./access-hook.ts";

export interface BankTransferConfig {
  enabled: boolean;
  bankName: string | null;
  accountNumber: string | null;
  accountName: string | null;
  /** Optional extra line shown under the bank details (e.g. "Send proof on WhatsApp to …"). */
  instructions: string | null;
}

/** Enabled only when the bank name, account number and account name are all set. */
export function loadBankTransferConfig(env: Record<string, string | undefined> = process.env): BankTransferConfig {
  const v = (k: string) => (env[k]?.trim() ? env[k]!.trim() : null);
  const bankName = v("BANK_TRANSFER_BANK_NAME");
  const accountNumber = v("BANK_TRANSFER_ACCOUNT_NUMBER");
  const accountName = v("BANK_TRANSFER_ACCOUNT_NAME");
  return {
    enabled: Boolean(bankName && accountNumber && accountName),
    bankName, accountNumber, accountName, instructions: v("BANK_TRANSFER_INSTRUCTIONS"),
  };
}

export type BankTransferErrorCode =
  | "customer_not_eligible" | "package_not_found" | "package_not_sellable" | "too_many_pending_transfers"
  | "transfer_not_found" | "transfer_already_decided" | "amount_mismatch";

const ERROR_STATUS: Record<BankTransferErrorCode, number> = {
  customer_not_eligible: 403, package_not_found: 404, package_not_sellable: 403, too_many_pending_transfers: 429,
  transfer_not_found: 404, transfer_already_decided: 409, amount_mismatch: 422,
};

export class BankTransferError extends Error {
  readonly code: BankTransferErrorCode;
  readonly status: number;
  constructor(code: BankTransferErrorCode, message: string) {
    super(message);
    this.code = code;
    this.status = ERROR_STATUS[code];
  }
}

/** Pending transfers one customer may have open at a time. */
export const MAX_PENDING_TRANSFERS = 3;

const REF_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
/** Short, easy to type in a bank narration: "XT-7KQ4MZ". */
export function generateTransferReference(): string {
  return `XT-${Array.from(randomBytes(6), (b) => REF_ALPHABET[b % REF_ALPHABET.length]).join("")}`;
}

export type TransferDecision = "pending" | "confirmed" | "rejected";

export interface TransferView {
  id: string;
  reference: string;
  packageId: string | null;
  packageName: string | null;
  amountMinor: number;
  amountLabel: string;
  currency: string;
  status: TransferDecision;
  payerName: string | null;
  customerNote: string | null;
  adminNote: string | null;
  createdAt: string;
  createdAtWat: string;
  decidedAtWat: string | null;
}

type TransferRow = PaymentTransaction & {
  package_name: string | null; payer_name: string | null; customer_note: string | null;
  decision: "confirmed" | "rejected" | null; admin_note: string | null; decided_at: Date | null;
};

const TRANSFER_SELECT = `
  SELECT t.*, p.name AS package_name, b.payer_name, b.customer_note, b.decision, b.admin_note, b.decided_at
    FROM payment_transactions t
    JOIN bank_transfer_confirmations b ON b.payment_transaction_id = t.id
    LEFT JOIN packages p ON p.id = t.package_id`;

function toView(r: TransferRow): TransferView {
  return {
    id: r.id, reference: r.provider_reference, packageId: r.package_id, packageName: r.package_name,
    amountMinor: Number(r.amount_minor), amountLabel: formatNaira(Number(r.amount_minor), r.currency), currency: r.currency,
    status: r.decision ?? "pending", payerName: r.payer_name, customerNote: r.customer_note,
    adminNote: r.decision === "rejected" ? r.admin_note : null,
    createdAt: new Date(r.created_at).toISOString(), createdAtWat: formatWat(r.created_at),
    decidedAtWat: r.decided_at ? formatWat(r.decided_at) : null,
  };
}

export async function listCustomerTransfers(db: Queryable, customerId: string): Promise<TransferView[]> {
  const rows = await db.query<TransferRow>(
    `${TRANSFER_SELECT} WHERE t.customer_id = $1 AND t.kind = 'charge' ORDER BY t.created_at DESC LIMIT 20`, [customerId]);
  return rows.map(toView);
}

function optionalText(raw: unknown, max: number): string | null {
  if (typeof raw !== "string") return null;
  const t = raw.replace(/\s+/g, " ").trim().slice(0, max);
  return t || null;
}

/**
 * Opens a pending bank-transfer charge for an approved, sellable package. The amount comes only
 * from the packages row. Throws ContractError: customer_not_eligible, package_not_found,
 * package_not_sellable, too_many_pending_transfers.
 */
export async function createBankTransfer(
  db: Db, input: { customerId: string; packageId: string; payerName?: unknown; note?: unknown },
): Promise<TransferView> {
  return db.transaction(async (tx) => {
    const [customer] = await tx.query<Customer>("SELECT * FROM customers WHERE id = $1 FOR UPDATE", [input.customerId]);
    if (!customer || customer.account_status !== "active" || !customer.identity_verified_at) {
      throw new BankTransferError("customer_not_eligible", "only an active, signed-up customer can pay");
    }
    const [pkg] = await tx.query<Package>("SELECT * FROM packages WHERE id = $1", [input.packageId]);
    if (!pkg) throw new BankTransferError("package_not_found", "package not found");
    if (!pkg.is_sellable || pkg.approval_status !== "approved" || pkg.price_minor === null || pkg.currency !== "NGN") {
      throw new BankTransferError("package_not_sellable", `package ${pkg.code} is not on sale`);
    }
    const [{ n: pending }] = await tx.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM payment_transactions t
         JOIN bank_transfer_confirmations b ON b.payment_transaction_id = t.id
        WHERE t.customer_id = $1 AND b.decision IS NULL`, [customer.id]);
    if (pending >= MAX_PENDING_TRANSFERS) {
      throw new BankTransferError("too_many_pending_transfers",
        `You already have ${pending} transfers waiting for confirmation. Please wait for those to be checked.`);
    }
    let payment: PaymentTransaction | undefined;
    for (let attempt = 0; attempt < 5 && !payment; attempt++) {
      try {
        await tx.query("SAVEPOINT xt_ref");
        [payment] = await tx.query<PaymentTransaction>(
          `INSERT INTO payment_transactions
             (customer_id, package_id, provider, provider_mode, provider_reference, amount_minor, currency, status)
           VALUES ($1, $2, 'bank_transfer', 'live', $3, $4, $5, 'pending') RETURNING *`,
          [customer.id, pkg.id, generateTransferReference(), pkg.price_minor, pkg.currency]);
        await tx.query("RELEASE SAVEPOINT xt_ref");
      } catch (err) {
        await tx.query("ROLLBACK TO SAVEPOINT xt_ref");
        if (pgError(err).code !== "23505") throw err; // reference collision: try a new one
      }
    }
    if (!payment) throw new Error("could not allocate a unique transfer reference");
    await tx.query(
      `INSERT INTO bank_transfer_confirmations (payment_transaction_id, payer_name, customer_note) VALUES ($1, $2, $3)`,
      [payment.id, optionalText(input.payerName, 120), optionalText(input.note, 500)]);
    await writeAudit(tx, {
      actor_type: "customer", action: "payment.bank_transfer_requested", entity_type: "payment_transactions",
      entity_id: payment.id,
      after_state: { reference: payment.provider_reference, package_code: pkg.code, amount_minor: Number(payment.amount_minor) },
    });
    const [row] = await tx.query<TransferRow>(`${TRANSFER_SELECT} WHERE t.id = $1`, [payment.id]);
    return toView(row);
  });
}

// ---- admin decisions ---------------------------------------------------------------------

export interface TransferDecisionResult {
  paymentId: string;
  reference: string;
  decision: "confirmed" | "rejected";
  entitlementId: string | null;
  trialStatus: TrialStatus;
  access: AccessAuthorisationResult | null;
}

async function lockPendingTransfer(tx: Queryable, paymentId: string): Promise<PaymentTransaction> {
  const [payment] = await tx.query<PaymentTransaction>(
    "SELECT * FROM payment_transactions WHERE id = $1 FOR UPDATE", [paymentId]);
  if (!payment || payment.provider !== "bank_transfer" || payment.kind !== "charge") {
    throw new BankTransferError("transfer_not_found", "no bank-transfer charge with that id");
  }
  const [conf] = await tx.query<{ decision: string | null }>(
    "SELECT decision FROM bank_transfer_confirmations WHERE payment_transaction_id = $1 FOR UPDATE", [paymentId]);
  if (payment.settled_at || conf?.decision) {
    throw new BankTransferError("transfer_already_decided", `transfer ${payment.provider_reference} was already ${conf?.decision ?? payment.status}`);
  }
  return payment;
}

/**
 * The admin saw the money arrive. `amountReceivedMinor` must equal the charge exactly (a short
 * or over-payment is rejected here; handle it with the customer and reject / re-request).
 * Credits the package, then calls the access hook (RADIUS) after the commit.
 */
export async function confirmBankTransfer(
  db: Db, accessHook: AccessAuthorisationHook | null,
  input: { paymentId: string; adminUserId: string; note: string; amountReceivedMinor: number },
): Promise<TransferDecisionResult> {
  const result = await db.transaction(async (tx) => {
    const payment = await lockPendingTransfer(tx, input.paymentId);
    if (input.amountReceivedMinor !== Number(payment.amount_minor)) {
      throw new BankTransferError("amount_mismatch",
        `received ${formatNaira(input.amountReceivedMinor)} but this package costs ${formatNaira(Number(payment.amount_minor))}`);
    }
    await tx.query(
      `UPDATE bank_transfer_confirmations
          SET decision = 'confirmed', decided_by_admin_id = $2, decided_at = now(), admin_note = $3
        WHERE payment_transaction_id = $1`, [payment.id, input.adminUserId, input.note]);
    const { entitlement, pkg } = await creditVerifiedPaymentTx(tx, payment,
      { amountMinor: input.amountReceivedMinor, currency: payment.currency });
    await writeAudit(tx, {
      actor_type: "admin", admin_user_id: input.adminUserId, action: "payment.bank_transfer_confirmed",
      entity_type: "payment_transactions", entity_id: payment.id,
      after_state: { reference: payment.provider_reference, amount_minor: input.amountReceivedMinor, package_code: pkg.code,
        entitlement_id: entitlement.id, note: input.note },
    });
    return { payment, entitlementId: entitlement.id, trialStatus: await syncTrialStatus(tx, payment.customer_id) };
  });

  let access: AccessAuthorisationResult | null = null;
  if (accessHook) {
    try {
      access = await accessHook.authoriseAccess({
        customerId: result.payment.customer_id, paymentId: result.payment.id, entitlementId: result.entitlementId,
        reference: result.payment.provider_reference, packageId: result.payment.package_id, reason: "payment_verified_and_credited",
      });
    } catch (err) {
      await writeAudit(db, {
        actor_type: "system", action: "access.authorise_hook_failed", entity_type: "customers", entity_id: result.payment.customer_id,
        after_state: { payment_id: result.payment.id, error: (err as Error).message },
      });
      access = NOOP_ACCESS_RESULT;
    }
  }
  return { paymentId: result.payment.id, reference: result.payment.provider_reference, decision: "confirmed",
    entitlementId: result.entitlementId, trialStatus: result.trialStatus, access };
}

/** The money never arrived (or was wrong). Settles the charge as failed; nothing is credited. */
export async function rejectBankTransfer(
  db: Db, input: { paymentId: string; adminUserId: string; note: string },
): Promise<TransferDecisionResult> {
  return db.transaction(async (tx) => {
    const payment = await lockPendingTransfer(tx, input.paymentId);
    await tx.query(
      `UPDATE bank_transfer_confirmations
          SET decision = 'rejected', decided_by_admin_id = $2, decided_at = now(), admin_note = $3
        WHERE payment_transaction_id = $1`, [payment.id, input.adminUserId, input.note]);
    await tx.query(
      `UPDATE payment_transactions SET status = 'failed', verified_status = 'failed', verified_at = now(), settled_at = now()
        WHERE id = $1`, [payment.id]);
    await writeAudit(tx, {
      actor_type: "admin", admin_user_id: input.adminUserId, action: "payment.bank_transfer_rejected",
      entity_type: "payment_transactions", entity_id: payment.id,
      after_state: { reference: payment.provider_reference, note: input.note, credited: false },
    });
    const [c] = await tx.query<Customer>("SELECT trial_status FROM customers WHERE id = $1", [payment.customer_id]);
    return { paymentId: payment.id, reference: payment.provider_reference, decision: "rejected" as const,
      entitlementId: null, trialStatus: c.trial_status, access: null };
  });
}
