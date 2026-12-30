// H02 出荷確定（ピッキング）と出荷取消（設計 3.8、D-21・D-25）。QR読取（ロット番号の入力）で照合し、確定はサーバが同じトランザクション内で再判定する。
import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { post, ApiError } from '../api';
import { useCan, useList, useRefresh, type Row } from '../hooks';
import { Badge, ErrorBox, Field, Modal, Note, PageHead, useConfirm } from '../ui';

const STATUS_TONE: Record<string, 'blue' | 'green' | 'gray'> = { allocated: 'blue', shipped: 'green', cancelled: 'gray' };
const LINE_LABEL: Record<string, string> = { allocated: '引当中', shipped: '出荷済み', released: '解除済み', cancelled: '取消' };

export function Picking() {
  const [status, setStatus] = useState('allocated');
  const { data, error } = useList<Row>(`/api/h02/shipments?status=${status}`);
  const shipments: Row[] = data?.shipments ?? [];
  return (
    <>
      <PageHead id="H02" title="出荷確定（ピッキング）" />
      <div className="card">
        <div className="toolbar">
          <select className="input" value={status} onChange={(e) => setStatus(e.target.value)} aria-label="出荷の状態">
            <option value="allocated">引当中（ピッキング前）</option><option value="shipped">出荷済み</option><option value="cancelled">取消</option><option value="all">すべて</option>
          </select>
          <span className="muted small">業務日付 {data?.business_date}。出荷確定の日が出荷日として記録されます。</span>
        </div>
        <ErrorBox error={error} />
        {shipments.length === 0 && <p className="muted">該当する出荷はありません。{status === 'allocated' && 'H01で引当をすると、ここにピッキングの対象が出ます。'}</p>}
        {shipments.map((s) => <ShipmentCard key={s.id} s={s} />)}
      </div>
    </>
  );
}

function ShipmentCard({ s }: { s: Row }) {
  const can = useCan();
  const refresh = useRefresh();
  const { confirm, dialog } = useConfirm();
  const [lotNo, setLotNo] = useState('');
  const [scan, setScan] = useState<{ kind: 'ok' | 'warn' | 'error'; text: string } | null>(null);
  const [failures, setFailures] = useState<Row[]>([]);
  const [cancelOpen, setCancelOpen] = useState(false);

  const doScan = useMutation({
    mutationFn: (no: string) => post(`/api/h02/shipments/${s.id}/scan`, { lot_no: no }),
    onSuccess: (r: Row) => { setScan({ kind: r.result === 'ok' ? 'ok' : 'warn', text: r.message }); setLotNo(''); refresh(); },
    onError: (e: Error) => { setScan({ kind: 'error', text: e.message }); setLotNo(''); },
  });
  const pick = useMutation({
    mutationFn: (x: { id: number; picked: boolean }) => post(`/api/h02/shipment-lines/${x.id}/pick`, { picked: x.picked }),
    onSuccess: () => refresh(),
  });
  const ship = useMutation({
    mutationFn: (ids: number[]) => post(`/api/h02/shipments/${s.id}/confirm`, { expected_line_ids: ids }),
    onSuccess: () => { setFailures([]); setScan(null); refresh(); },
    onError: (e: Error) => { setFailures(e instanceof ApiError ? (e.details?.failures ?? []) : []); },
  });

  const active = s.lines.filter((l: Row) => l.status === 'allocated');
  const allPicked = active.length > 0 && active.every((l: Row) => l.picked);
  const canShip = can('ship.confirm');

  return (
    <div className="card inner">
      <div className="row between">
        <div>
          <strong>{s.customer_name}</strong>　<code>{s.shipment_no}</code>　受注 <code>{s.order_no}</code>
          <Badge tone={STATUS_TONE[s.status]}>{s.status_label}</Badge>
          <div className="muted small">
            出荷日 {s.status === 'shipped' ? s.ship_date : s.order_ship_date}
            {s.status === 'allocated' && s.judge_date !== s.order_ship_date && `（判定日 ${s.judge_date}：出荷日を過ぎたため）`}
            {s.shipped_at && `　出荷確定 ${s.shipped_at.replace('T', ' ').slice(0, 16)}`}
            {s.status === 'cancelled' && `　取消 ${s.cancelled_at?.replace('T', ' ').slice(0, 16) ?? ''}：${s.cancel_reason}`}
            {s.customer_address && `　納品先 ${s.customer_address}`}
          </div>
        </div>
        {s.status === 'allocated' && <div className="muted small">照合済み {s.picked_count}／{s.active_count}</div>}
      </div>

      <div className="table-wrap">
        <table className="table">
          <thead><tr>{s.status === 'allocated' && <th>済</th>}<th>品目</th><th>ロット</th><th>保管場所</th><th>期限</th><th className="num">数量</th><th>状態</th></tr></thead>
          <tbody>
            {s.lines.map((l: Row) => (
              <tr key={l.id} className={l.status === 'released' || l.status === 'cancelled' ? 'row-unusable' : l.usable_now === false ? 'row-warn' : ''}>
                {s.status === 'allocated' && (
                  <td>{l.status === 'allocated' && <input type="checkbox" checked={l.picked} disabled={!canShip || pick.isPending} aria-label={`${l.lot_no} をピッキング済みにする`} onChange={(e) => pick.mutate({ id: l.id, picked: e.target.checked })} />}</td>
                )}
                <td>{l.item_name}</td>
                <td><code>{l.lot_no}</code>{l.lot_status === 'hold' && <Badge tone="red">保留中</Badge>}</td>
                <td>{l.location_name}</td>
                <td>{l.expiry_date ?? 'なし'}</td>
                <td className="num">{l.qty_text}</td>
                <td>
                  <Badge tone={l.status === 'allocated' ? 'blue' : l.status === 'shipped' ? 'green' : 'gray'}>{LINE_LABEL[l.status]}</Badge>
                  {l.status === 'released' && <span className="muted small"> {l.release_reason === 'hold' ? 'ロット保留による自動解除' : '手動で解除'}</span>}
                  {l.usable_now === false && <div className="reasons">いま出荷できません：{l.unusable_reasons.join('・')}</div>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {s.status === 'allocated' && canShip && (
        <>
          <form className="row" onSubmit={(e) => { e.preventDefault(); if (lotNo.trim()) doScan.mutate(lotNo.trim()); }}>
            <Field label="ロットラベルのQR読取（ロット番号）">
              <input className="input" value={lotNo} onChange={(e) => setLotNo(e.target.value)} placeholder="QRを読み取る、またはロット番号を入力して Enter" aria-label="ロット番号" autoComplete="off" />
            </Field>
            <button className="btn" type="submit" disabled={doScan.isPending || !lotNo.trim()}>照合</button>
          </form>
          {scan && <Note kind={scan.kind === 'ok' ? 'ok' : scan.kind === 'warn' ? 'warn' : 'error'}>{scan.text}</Note>}
          <ErrorBox error={pick.error ?? (failures.length === 0 ? ship.error : null)} />
          {failures.length > 0 && (
            <Note kind="error">
              <strong>出荷を確定できません（払出しはしていません）。</strong>不可の明細：
              <ul>{failures.map((f) => <li key={f.shipment_line_id}><code>{f.lot_no}</code>（{f.location_code}）：{f.reasons.join('・')}</li>)}</ul>
              H01で引当をやり直してください。
            </Note>
          )}
          <div className="form-actions">
            <button className="btn primary" disabled={!allPicked || ship.isPending}
              onClick={() => confirm(<>{s.customer_name}への出荷（{active.length}明細）を確定します。確定すると在庫を払い出し、受注の出荷数を更新します。</>, () => ship.mutate(active.map((l: Row) => l.id)))}>出荷確定</button>
          </div>
          {!allPicked && <p className="muted small">全明細をピッキング済み（QR照合またはチェック）にすると「出荷確定」を押せます。</p>}
        </>
      )}
      {s.status === 'shipped' && can('ship.cancel') && (
        <div className="form-actions"><button className="btn" onClick={() => setCancelOpen(true)}>出荷取消（管理者）</button></div>
      )}
      {cancelOpen && <CancelModal s={s} onClose={() => setCancelOpen(false)} />}
      {dialog}
    </div>
  );
}

function CancelModal({ s, onClose }: { s: Row; onClose: () => void }) {
  const refresh = useRefresh();
  const [reason, setReason] = useState('');
  const m = useMutation({ mutationFn: () => post(`/api/h02/shipments/${s.id}/cancel`, { reason }), onSuccess: () => { refresh(); onClose(); } });
  const shipped = s.lines.filter((l: Row) => l.status === 'shipped');
  return (
    <Modal title={`出荷取消：${s.shipment_no}`} onClose={onClose}>
      <Note kind="warn">誤って確定した出荷の取消です（実物の返品は対象外）。次の明細が元のロット・保管場所へ戻り入庫され、受注の出荷数と状態が戻ります。取消済みの出荷は再取消できません。</Note>
      <ul>{shipped.map((l: Row) => <li key={l.id}>{l.item_name}　<code>{l.lot_no}</code>　{l.location_name}　{l.qty_text}</li>)}</ul>
      <Field label="取消の理由（必須）"><input className="input" value={reason} onChange={(e) => setReason(e.target.value)} aria-label="取消の理由" /></Field>
      <ErrorBox error={m.error} />
      <div className="form-actions">
        <button className="btn" onClick={onClose}>やめる</button>
        <button className="btn primary" disabled={!reason.trim() || m.isPending} onClick={() => m.mutate()}>出荷を取り消す</button>
      </div>
    </Modal>
  );
}
