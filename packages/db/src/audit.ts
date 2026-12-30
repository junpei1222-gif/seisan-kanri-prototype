import type { Db } from './client';
import { audit_logs } from './schema';

export type AuditAction = 'create' | 'update' | 'delete' | 'confirm' | 'cancel' | 'correct' | 'hold' | 'release' | 'expiry_confirm' | 'adjust' | 'dispose' | 'move' | 'activate' | 'retire' | 'end_date' | 'import' | 'demo_reset' | 'date_advance' | 'login' | 'allocate' | 'ship' | 'ship_cancel';

/** 操作ログ（audit_logs）への記録。DBトランザクション内から呼べば、操作と同じ単位で確定する */
export function writeAudit(
  db: Pick<Db, 'insert'>,
  e: { user_id?: number | null; action: AuditAction; entity: string; entity_id?: number | null; reason?: string | null; before?: unknown; after?: unknown },
): void {
  db.insert(audit_logs).values({
    user_id: e.user_id ?? null, action: e.action, entity: e.entity, entity_id: e.entity_id ?? null,
    reason: e.reason ?? null, before: e.before ?? null, after: e.after ?? null, created_by: e.user_id ?? null,
  }).run();
}
