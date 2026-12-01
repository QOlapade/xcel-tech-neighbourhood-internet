// Payment reconciliation (P2-DEV-07).
//
//  * Lists every recorded payment (test-mode / fixture only: live payments are closed) and the
//    P2-DEV-06 flag rows in audit_logs (amount / currency / reference mismatch, verification
//    pending, invalid webhook signature, invariant violation).
//  * RECONCILE records the admin's resolution as a NEW audit_logs row
//    (admin.payment_reconciled). It never edits payment_transactions: settled rows are
//    append-only (payment_transactions_guard trigger) and reconciling never credits anything.
//  * REVERSE (refund / correction) calls the existing recordPaymentReversal() contract: a new
//    settled 'reversal' row, the remaining allowance revoked through a ledger 'reversal' entry,
//    and the audit row payment.reversed (actor_type admin). The original charge is untouched,
//    and D7 holds: a reversal never earns a trial. No provider refund API is called (the
//    refund policy is an open decision), so this records the correction in the ledger only.
import type { Db, Queryable } from "../db/client.ts";
import { ContractError } from "../db/common.ts";
import { recordPaymentReversal } from "../db/payments.ts";
import type { Json, PaymentTransaction } from "../db/types.ts";
import { formatNaira, formatWat } from "../customer/format.ts";
import { adminAudit } from "./audit.ts";
import { FLAG_ACTIONS, REVENUE_LABEL } from "./figures.ts";
import { AdminInputError } from "./http.ts";
import { accountLabel } from "../portal/phone.ts";
import type { AccessAuthorisationHook } from "../payments/access-hook.ts";
import { BankTransferError, confirmBankTransfer, rejectBankTransfer } from "../payments/bank-transfer.ts";

export const RECONCILE_RESOLUTIONS = ["reviewed_no_credit", "escalated_to_provider", "note_only"] as const;
export type ReconcileResolution = (typeof RECONCILE_RESOLUTIONS)[number];

interface FlagRow {
  id: number; action: string; entity_type: string; entity_id: string | null; after_state: Json | null; occurred_at: Date;
  reconciled_by: string | null; resolution: string | null;
}

async function flagRows(db: Queryable): Promise<FlagRow[]> {
  return db.query<FlagRow>(
    `SELECT f.id, f.action, f.entity_type, f.entity_id, f.after_state, f.occurred_at,
            (SELECT u.email FROM audit_logs r LEFT JOIN admin_users u ON u.id = r.admin_user_id
              WHERE r.action = 'admin.payment_reconciled' AND (r.after_state->>'audit_log_id')::bigint = f.id
              ORDER BY r.id DESC LIMIT 1) AS reconciled_by,
            (SELECT r.after_state->>'resolution' FROM audit_logs r
              WHERE r.action = 'admin.payment_reconciled' AND (r.after_state->>'audit_log_id')::bigint = f.id
              ORDER BY r.id DESC LIMIT 1) AS resolution
       FROM audit_logs f WHERE f.action = ANY($1::text[]) ORDER BY f.occurred_at DESC, f.id DESC LIMIT 200`,
    [FLAG_ACTIONS]);
}

export async function listPayments(db: Queryable) {
  const payments = await db.query<PaymentTransaction & {
    phone_e164: string | null; email: string | null; display_name: string | null; package_code: string | null;
    reversal_id: string | null; payer_name: string | null; customer_note: string | null; decision: string | null;
    admin_note: string | null;
  }>(
    `SELECT t.*, c.phone_e164, c.email, c.display_name, p.code AS package_code,
            (SELECT r.id FROM payment_transactions r WHERE r.reverses_transaction_id = t.id LIMIT 1) AS reversal_id,
            b.payer_name, b.customer_note, b.decision, b.admin_note
       FROM payment_transactions t JOIN customers c ON c.id = t.customer_id LEFT JOIN packages p ON p.id = t.package_id
       LEFT JOIN bank_transfer_confirmations b ON b.payment_transaction_id = t.id
      ORDER BY (t.provider = 'bank_transfer' AND t.kind = 'charge' AND t.settled_at IS NULL) DESC, t.created_at DESC, t.id
      LIMIT 300`);
  const flags = await flagRows(db);
  const flagsByPayment = new Map<string, FlagRow[]>();
  for (const f of flags) {
    if (f.entity_type !== "payment_transactions" || !f.entity_id) continue;
    flagsByPayment.set(f.entity_id, [...(flagsByPayment.get(f.entity_id) ?? []), f]);
  }
  return {
    ok: true as const,
    label: REVENUE_LABEL,
    pendingBankTransfers: payments.filter((t) => t.provider === "bank_transfer" && t.kind === "charge" && !t.settled_at).length,
    payments: payments.map((t) => {
      const fl = flagsByPayment.get(t.id) ?? [];
      return {
        id: t.id, kind: t.kind, reference: t.provider_reference, provider: t.provider, mode: t.provider_mode,
        customerId: t.customer_id, phoneE164: t.phone_e164, email: t.email, customerName: t.display_name,
        customerLabel: accountLabel(t), packageCode: t.package_code,
        amountMinor: t.amount_minor, amountLabel: formatNaira(t.amount_minor, t.currency), currency: t.currency,
        status: t.status, verifiedStatus: t.verified_status, verifiedAmountMinor: t.verified_amount_minor,
        verifiedCurrency: t.verified_currency, settledAtWat: t.settled_at ? formatWat(t.settled_at) : null,
        createdAtWat: formatWat(t.created_at), reversesTransactionId: t.reverses_transaction_id, reversalId: t.reversal_id,
        flags: fl.map((f) => f.action),
        openFlags: fl.filter((f) => !f.resolution).length,
        reversible: t.kind === "charge" && t.status === "success" && !t.reversal_id
          && (t.provider_mode === "test" || t.provider === "bank_transfer"),
        bankTransfer: t.provider === "bank_transfer" && t.kind === "charge" ? {
          payerName: t.payer_name, customerNote: t.customer_note, decision: t.decision ?? "pending", adminNote: t.admin_note,
          awaitingDecision: !t.settled_at,
        } : null,
      };
    }),
    flags: flags.map((f) => ({
      auditLogId: f.id, action: f.action, entityType: f.entity_type, entityId: f.entity_id, details: f.after_state,
      occurredAtWat: formatWat(f.occurred_at), reconciled: f.resolution !== null, resolution: f.resolution, reconciledBy: f.reconciled_by,
    })),
  };
}

/**
 * `target` is a payment_transactions id (reconciles every open flag on that payment) or
 * `audit-<id>` for a flag that has no payment row (e.g. an invalid-signature webhook).
 */
export async function reconcilePayment(
  db: Db, adminUserId: string, target: string, body: Record<string, unknown>,
) {
  const resolution = body.resolution as ReconcileResolution;
  if (!RECONCILE_RESOLUTIONS.includes(resolution)) {
    throw new AdminInputError("invalid_field", `"resolution" must be one of ${RECONCILE_RESOLUTIONS.join(", ")}`);
  }
  const note = typeof body.note === "string" ? body.note.trim().slice(0, 500) : "";
  if (!note) throw new AdminInputError("reason_required", '"note" is required');
  return db.transaction(async (tx) => {
    let payment: PaymentTransaction | undefined;
    let flags: { id: number; action: string }[];
    const auditMatch = /^audit-(\d+)$/.exec(target);
    if (auditMatch) {
      flags = await tx.query(`SELECT id, action FROM audit_logs WHERE id = $1 AND action = ANY($2::text[])`, [Number(auditMatch[1]), FLAG_ACTIONS]);
      if (!flags.length) throw new AdminInputError("flag_not_found", "no flagged audit row with that id", 404);
    } else {
      [payment] = await tx.query<PaymentTransaction>("SELECT * FROM payment_transactions WHERE id = $1 FOR UPDATE", [target]);
      if (!payment) throw new AdminInputError("payment_not_found", "payment not found", 404);
      flags = await tx.query(
        `SELECT id, action FROM audit_logs WHERE entity_type = 'payment_transactions' AND entity_id = $1 AND action = ANY($2::text[])`,
        [payment.id, FLAG_ACTIONS]);
    }
    const open = [];
    for (const f of flags) {
      const [done] = await tx.query(
        `SELECT 1 FROM audit_logs WHERE action = 'admin.payment_reconciled' AND (after_state->>'audit_log_id')::bigint = $1`, [f.id]);
      if (!done) open.push(f);
    }
    const snapshot = payment ? {
      reference: payment.provider_reference, status: payment.status, amount_minor: payment.amount_minor, currency: payment.currency,
      verified_status: payment.verified_status, verified_amount_minor: payment.verified_amount_minor, verified_currency: payment.verified_currency,
      mode: payment.provider_mode, settled: payment.settled_at !== null,
    } : null;
    const targets = open.length ? open : [null];
    for (const f of targets) {
      await adminAudit(tx, {
        adminUserId, action: "admin.payment_reconciled",
        entityType: payment ? "payment_transactions" : "audit_logs", entityId: payment ? payment.id : String(flags[0].id),
        before: snapshot ? { payment: snapshot } : null,
        after: { resolution, note, audit_log_id: f?.id ?? null, flag_action: f?.action ?? null, payment_row_modified: false, credited: false },
      });
    }
    return { target, resolution, reconciledFlagIds: open.map((f) => f.id), paymentRowModified: false, credited: false };
  });
}

export async function reversePayment(db: Db, adminUserId: string, paymentId: string, reason: string) {
  const [charge] = await db.query<PaymentTransaction>("SELECT * FROM payment_transactions WHERE id = $1", [paymentId]);
  if (!charge) throw new AdminInputError("payment_not_found", "payment not found", 404);
  if (charge.provider_mode !== "test" && charge.provider !== "bank_transfer") {
    throw new AdminInputError("live_payments_closed", "live card payments are closed", 403);
  }
  try {
    const out = await recordPaymentReversal(db, {
      chargeId: charge.id, reference: `XCEL-REV-${charge.provider_reference}`, reason, adminUserId,
    });
    return {
      reversalId: out.reversal.id, reversalReference: out.reversal.provider_reference, amountMinor: out.reversal.amount_minor,
      revokedEntitlementId: out.revokedEntitlementId, trialStatus: out.trialStatus, providerRefundCalled: false,
      note: charge.provider === "bank_transfer" ? "Access revoked in the ledger. Send any refund to the customer yourself." : undefined,
      originalChargeModified: false,
    };
  } catch (err) {
    if (err instanceof ContractError) {
      if (err.code === "payment_not_reversible") throw new AdminInputError("payment_not_reversible", err.message, 409);
      if (err.code === "duplicate_payment_reference") throw new AdminInputError("already_reversed", "this charge already has a reversal", 409);
    }
    const e = err as { code?: string; constraint?: string };
    if (e?.code === "23505") throw new AdminInputError("already_reversed", "this charge already has a reversal", 409);
    throw err;
  }
}

// ---- manual bank transfers -------------------------------------------------------------

/** "1500", "1,500", "₦1,500.00" -> 150000 kobo. */
export function parseNairaToMinor(raw: unknown): number | null {
  if (typeof raw === "number") return Number.isFinite(raw) && raw > 0 ? Math.round(raw * 100) : null;
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/[₦,\s]/g, "").replace(/^NGN/i, "");
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return null;
  const minor = Math.round(Number(cleaned) * 100);
  return minor > 0 ? minor : null;
}

function bankError(err: unknown): never {
  if (err instanceof BankTransferError) throw new AdminInputError(err.code, err.message, err.status);
  throw err;
}

/** Body { amountReceived: "1500" (naira, as seen in the bank), note }. */
export async function confirmTransfer(
  db: Db, accessHook: AccessAuthorisationHook | null, adminUserId: string, paymentId: string, body: Record<string, unknown>,
) {
  const note = typeof body.note === "string" ? body.note.trim().slice(0, 500) : "";
  if (!note) throw new AdminInputError("reason_required", '"note" is required (e.g. "Seen in GTBank app 14:05, sender A. Obi")');
  const amountReceivedMinor = parseNairaToMinor(body.amountReceived);
  if (amountReceivedMinor === null) throw new AdminInputError("invalid_field", '"amountReceived" must be the naira amount you received, e.g. 1500');
  try {
    return await confirmBankTransfer(db, accessHook, { paymentId, adminUserId, note, amountReceivedMinor });
  } catch (err) {
    bankError(err);
  }
}

export async function rejectTransfer(db: Db, adminUserId: string, paymentId: string, body: Record<string, unknown>) {
  const note = typeof body.note === "string" ? body.note.trim().slice(0, 500) : "";
  if (!note) throw new AdminInputError("reason_required", '"note" is required (the customer sees it)');
  try {
    return await rejectBankTransfer(db, { paymentId, adminUserId, note });
  } catch (err) {
    bankError(err);
  }
}
