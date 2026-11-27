// Admin audit trail (P2-DEV-07). Every admin action writes one append-only audit_logs row
// (the table's forbid_mutation trigger blocks UPDATE/DELETE). actor_type 'admin' rows always
// carry admin_user_id (schema CHECK). A failed login for an e-mail that matches no admin has no
// admin_user_id, so it is recorded with actor_type 'system' (action admin.login_failed).
import type { Queryable } from "../db/client.ts";
import { writeAudit } from "../db/common.ts";
import type { Json } from "../db/types.ts";
import { formatWat } from "../customer/format.ts";

export async function adminAudit(
  tx: Queryable,
  entry: { adminUserId: string; action: string; entityType: string; entityId: string | null; before?: Json | null; after?: Json | null },
): Promise<void> {
  await writeAudit(tx, {
    actor_type: "admin", admin_user_id: entry.adminUserId, action: entry.action,
    entity_type: entry.entityType, entity_id: entry.entityId,
    before_state: entry.before ?? null, after_state: entry.after ?? null,
  });
}

export interface AuditLogView {
  id: number;
  actorType: string;
  adminUserId: string | null;
  adminEmail: string | null;
  action: string;
  entityType: string;
  entityId: string | null;
  beforeState: Json | null;
  afterState: Json | null;
  occurredAt: string;
  occurredAtWat: string;
}

export async function listAuditLogs(
  db: Queryable, opts: { action?: string | null; actorType?: string | null; entityId?: string | null; limit?: number } = {},
): Promise<AuditLogView[]> {
  const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 200), 1), 1000);
  const rows = await db.query<{
    id: number; actor_type: string; admin_user_id: string | null; email: string | null; action: string; entity_type: string;
    entity_id: string | null; before_state: Json | null; after_state: Json | null; occurred_at: Date;
  }>(
    `SELECT a.id, a.actor_type, a.admin_user_id, u.email, a.action, a.entity_type, a.entity_id, a.before_state,
            a.after_state, a.occurred_at
       FROM audit_logs a LEFT JOIN admin_users u ON u.id = a.admin_user_id
      WHERE ($1::text IS NULL OR a.action = $1 OR a.action LIKE $1 || '.%')
        AND ($2::text IS NULL OR a.actor_type = $2)
        AND ($3::text IS NULL OR a.entity_id = $3)
      ORDER BY a.occurred_at DESC, a.id DESC
      LIMIT $4`,
    [opts.action || null, opts.actorType || null, opts.entityId || null, limit]);
  return rows.map((r) => ({
    id: r.id, actorType: r.actor_type, adminUserId: r.admin_user_id, adminEmail: r.email, action: r.action,
    entityType: r.entity_type, entityId: r.entity_id, beforeState: r.before_state, afterState: r.after_state,
    occurredAt: new Date(r.occurred_at).toISOString(), occurredAtWat: formatWat(r.occurred_at),
  }));
}
