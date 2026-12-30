import { useState } from 'react';
import { useList, type Row } from '../hooks';
import { DataTable, PageHead } from '../ui';

export function AuditLog() {
  const [entity, setEntity] = useState('');
  const { data = [] } = useList<Row[]>(`/api/audit-logs?limit=200${entity ? `&entity=${entity}` : ''}`);
  const [open, setOpen] = useState<Row | null>(null);
  return (
    <>
      <PageHead id="LOG" title="操作ログ" />
      <div className="card">
        <div className="toolbar">
          <select className="input" value={entity} onChange={(e) => setEntity(e.target.value)}>
            <option value="">すべての対象</option>
            {['items', 'bom_versions', 'customers', 'suppliers', 'production_lines', 'locations', 'allergens', 'units', 'unit_conversions', 'import_jobs', 'app_settings', 'lots', 'material_receipts', 'inventory_transactions', 'inventory_balances'].map((e) => <option key={e}>{e}</option>)}
          </select>
        </div>
        <DataTable exportName="audit_logs" rows={data} onRowClick={(r) => setOpen(open?.id === r.id ? null : r)} cols={[
          { key: 'occurred_at', label: '日時', render: (r) => String(r.occurred_at).replace('T', ' ').slice(0, 19) },
          { key: 'user_name', label: '利用者' }, { key: 'action', label: '操作' }, { key: 'entity', label: '対象' }, { key: 'entity_id', label: 'ID' }, { key: 'reason', label: '理由' },
        ]} />
        {open && <pre className="json">{JSON.stringify({ before: open.before, after: open.after }, null, 2)}</pre>}
      </div>
    </>
  );
}
