// O01 受注一覧：受注の状況（未出荷・一部出荷・出荷済み）と引当状況を把握する（3.4）。
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useCan, useList, type Row } from '../hooks';
import { Badge, DataTable, PageHead, fmtQty } from '../ui';

const STATUS: Record<string, [string, 'gray' | 'green' | 'orange' | 'red' | 'blue']> = {
  draft: ['下書き', 'gray'], confirmed: ['確定', 'blue'], partially_shipped: ['一部出荷', 'orange'], shipped: ['出荷済み', 'green'], cancelled: ['取消', 'red'],
};

export function Orders() {
  const nav = useNavigate();
  const can = useCan()('order.write');
  const { data: customers = [] } = useList<Row[]>('/api/customers');
  const [f, setF] = useState({ from: '', to: '', customer_id: '', status: '' });
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(f)) if (v) params.set(k, v);
  const { data: rows = [] } = useList<Row[]>(`/api/orders?${params}`);
  return (
    <>
      <PageHead id="O01" title="受注一覧">
        {can && <button className="btn primary" onClick={() => nav('/o02')}>新規受注</button>}
        <button className="btn" onClick={() => nav('/h01')}>出荷引当（H01）へ</button>
      </PageHead>
      <div className="card">
        <div className="toolbar">
          <label className="check">出荷日 <input className="input" type="date" value={f.from} onChange={(e) => setF({ ...f, from: e.target.value })} /> ～ <input className="input" type="date" value={f.to} onChange={(e) => setF({ ...f, to: e.target.value })} /></label>
          <select className="input" value={f.customer_id} onChange={(e) => setF({ ...f, customer_id: e.target.value })}>
            <option value="">すべての得意先</option>{customers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
          <select className="input" value={f.status} onChange={(e) => setF({ ...f, status: e.target.value })}>
            <option value="">すべての状態</option>{Object.entries(STATUS).map(([k, [label]]) => <option key={k} value={k}>{label}</option>)}
          </select>
        </div>
        <p className="muted small">出荷日を過ぎた未出荷の受注には印を付けます。引当の判定日は業務日付になります（D-06）。行を押すと詳細（O02）を開きます。</p>
        <DataTable
          exportName="orders"
          rows={rows}
          onRowClick={(r) => nav(`/o02?id=${r.id}`)}
          rowClass={(r) => (r.overdue ? 'row-error' : undefined)}
          cols={[
            { key: 'order_no', label: '受注番号' },
            { key: 'order_date', label: '受注日' },
            { key: 'customer_name', label: '得意先' },
            { key: 'ship_date', label: '納品日（出荷日）', render: (r) => <>{r.ship_date}{r.overdue && <Badge tone="red">出荷日超過 → 判定日 {r.judge_date}</Badge>}</>, csv: (r) => r.ship_date },
            { key: 'line_count', label: '品目数', className: 'num' },
            { key: 'total_qty', label: '合計数量（基準単位）', className: 'num', render: (r) => fmtQty(r.total_qty), csv: (r) => fmtQty(r.total_qty) },
            { key: 'status', label: '状態', render: (r) => <Badge tone={STATUS[r.status]?.[1]}>{STATUS[r.status]?.[0] ?? r.status}</Badge>, csv: (r) => STATUS[r.status]?.[0] ?? r.status },
            {
              key: 'allocation', label: '引当状況',
              render: (r) => r.status === 'draft' || r.status === 'cancelled' ? <span className="muted">―</span> : (
                <>{r.allocation.none > 0 && <Badge>未引当 {r.allocation.none}</Badge>}{r.allocation.partial > 0 && <Badge tone="orange">一部引当 {r.allocation.partial}</Badge>}
                  {r.allocation.full > 0 && <Badge tone="green">引当済み {r.allocation.full}</Badge>}{r.allocation.realloc > 0 && <Badge tone="red">要再引当 {r.allocation.realloc}</Badge>}</>
              ),
              csv: (r) => `未${r.allocation.none}/一部${r.allocation.partial}/済${r.allocation.full}/再${r.allocation.realloc}`,
            },
          ]}
        />
      </div>
    </>
  );
}
