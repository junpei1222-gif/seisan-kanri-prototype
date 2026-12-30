// I02 在庫一覧（ロット・期限別）：期限の早い順（FEFO）、品目別の合計、保留・保留解除、期限の確認。
import { Fragment, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation } from '@tanstack/react-query';
import { ITEM_TYPES, ITEM_TYPE_LABELS } from '@koume/shared';
import { fromBaseQty, resolveToBase } from '@koume/domain';
import { post } from '../api';
import { itemCtx, useCan, useMe, useConversions, useItems, useList, useRefresh, useUnits, type Row } from '../hooks';
import { Badge, ErrorBox, Field, Modal, Note, PageHead, SearchBox, downloadCsv, fmtExpiry, fmtQty } from '../ui';
import { LabelModal } from './LotLabel';

const STATUS_LABELS: Record<string, string> = { available: '利用可', hold: '保留', disposed: '廃棄済み' };
const statusLabel = (status: string, usable: boolean) =>
  status === 'available' && !usable ? '使用不可' : STATUS_LABELS[status];

export function Stock() {
  const { data: items = [] } = useItems();
  const { data: units = [] } = useUnits();
  const { data: conversions = [] } = useConversions();
  const { data: locations = [] } = useList<Row[]>('/api/locations');
  const [f, setF] = useState({ q: '', item_type: '', location_id: '', status: 'all', expiry_from: '', expiry_to: '', unconfirmed: false, include_zero: false });
  const [displayUnit, setDisplayUnit] = useState<number | ''>('');
  const [open, setOpen] = useState<number | null>(null);
  const params = new URLSearchParams();
  if (f.q) params.set('q', f.q);
  if (f.item_type) params.set('item_type', f.item_type);
  if (f.location_id) params.set('location_id', f.location_id);
  if (f.status !== 'all') params.set('status', f.status);
  if (f.expiry_from) params.set('expiry_from', f.expiry_from);
  if (f.expiry_to) params.set('expiry_to', f.expiry_to);
  if (f.unconfirmed) params.set('unconfirmed', '1');
  if (f.include_zero) params.set('include_zero', '1');
  const { data } = useList<Row>(`/api/stock?${params}`);
  const rows: Row[] = data?.rows ?? [];
  const totals: Row[] = data?.totals ?? [];

  // 数量の表示単位（任意単位で切替）。換算できない品目は基準単位のまま
  const qtyText = (itemId: number, baseUnitId: number, milli: number) => {
    const baseName = units.find((u) => u.id === baseUnitId)?.name ?? '';
    if (displayUnit === '' || displayUnit === baseUnitId) return `${fmtQty(milli)} ${baseName}`;
    const ctx = itemCtx(items.find((i) => i.id === itemId), units, conversions);
    const r = ctx && resolveToBase(ctx, displayUnit);
    if (!ctx || !r || r.approximate) return `${fmtQty(milli)} ${baseName}`;
    return `${fmtQty(fromBaseQty(milli, displayUnit, ctx).valueMilli)} ${units.find((u) => u.id === displayUnit)?.name}`;
  };

  const grouped: { total: Row; rows: Row[] }[] = totals.map((t) => ({ total: t, rows: rows.filter((r) => r.item_id === t.item_id) }));
  const exportCsv = () => downloadCsv('stock.csv',
    ['品目コード', '品目', 'ロット番号', '保管場所', '数量', '引当済み', '投入予約', '利用可能', '製造日／入荷日', '使用可能日', '期限', '残日数', '状態', '期限未確認', '使用不可の理由'],
    rows.map((r) => [r.item_code, r.item_name, r.lot_no, r.location_name, qtyText(r.item_id, r.base_unit_id, r.qty), qtyText(r.item_id, r.base_unit_id, r.allocated_qty), qtyText(r.item_id, r.base_unit_id, r.reserved_qty),
      qtyText(r.item_id, r.base_unit_id, r.available_qty), r.made_on, r.usable_from, r.expiry_date ?? '', r.days_left ?? '', statusLabel(r.status, r.usable), r.expiry_confirmed ? '' : '未確認', r.unusable_reasons.map((x: Row) => x.label).join(' / ')]));

  return (
    <>
      <PageHead id="I02" title="在庫一覧（ロット・期限別）">
        <button className="btn" onClick={exportCsv}>CSV出力</button>
      </PageHead>
      <div className="card">
        <div className="toolbar">
          <SearchBox value={f.q} onChange={(q) => setF({ ...f, q })} placeholder="品目・ロット番号" />
          <select className="input" value={f.item_type} onChange={(e) => setF({ ...f, item_type: e.target.value })}>
            <option value="">すべての区分</option>{ITEM_TYPES.map((t) => <option key={t} value={t}>{ITEM_TYPE_LABELS[t]}</option>)}
          </select>
          <select className="input" value={f.location_id} onChange={(e) => setF({ ...f, location_id: e.target.value })}>
            <option value="">すべての保管場所</option>{locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
          </select>
          <select className="input" value={f.status} onChange={(e) => setF({ ...f, status: e.target.value })}>
            <option value="all">すべての状態</option><option value="available">保留・廃棄以外</option><option value="hold">保留</option><option value="disposed">廃棄済み</option>
          </select>
          <label className="check">期限 <input className="input" type="date" value={f.expiry_from} onChange={(e) => setF({ ...f, expiry_from: e.target.value })} /> ～ <input className="input" type="date" value={f.expiry_to} onChange={(e) => setF({ ...f, expiry_to: e.target.value })} /></label>
          <label className="check"><input type="checkbox" checked={f.unconfirmed} onChange={(e) => setF({ ...f, unconfirmed: e.target.checked })} /> 期限未確認のみ</label>
          <label className="check"><input type="checkbox" checked={f.include_zero} onChange={(e) => setF({ ...f, include_zero: e.target.checked })} /> 在庫0も表示</label>
          <label className="check">表示単位
            <select className="input small" value={displayUnit} onChange={(e) => setDisplayUnit(e.target.value ? Number(e.target.value) : '')}>
              <option value="">品目の基準単位</option>{units.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
            </select>
          </label>
        </div>
        <p className="muted small">業務日付 {data?.business_date} 時点。品目コード順、同じ品目の中は期限の早い順（FEFO。期限なしは最後）。赤＝期限切れ、黄＝期限が近い（{data?.expiry_warning_days ?? 7}日以内）、灰＝使用不可。</p>
        <div className="table-wrap">
          <table className="table">
            <thead><tr>
              <th>品目</th><th>ロット番号</th><th>保管場所</th><th className="num">数量</th><th className="num">引当済み</th><th className="num">投入予約</th><th className="num">利用可能</th>
              <th>製造日／入荷日</th><th>使用可能日</th><th>期限</th><th className="num">残日数</th><th>状態</th>
            </tr></thead>
            <tbody>
              {grouped.length === 0 && <tr><td colSpan={12} className="empty">該当する在庫はありません</td></tr>}
              {grouped.map(({ total, rows: rs }) => (
                <Fragment key={total.item_id}>
                  {rs.map((r) => (
                    <tr key={r.balance_id} className={`clickable row-${r.expiry_state}${r.usable ? '' : ' row-unusable'}`} onClick={() => setOpen(r.lot_id)}>
                      <td>{r.item_name}</td>
                      <td><code>{r.lot_no}</code></td>
                      <td>{r.location_name}</td>
                      <td className="num">{qtyText(r.item_id, r.base_unit_id, r.qty)}</td>
                      <td className="num">{qtyText(r.item_id, r.base_unit_id, r.allocated_qty)}</td>
                      <td className="num">{qtyText(r.item_id, r.base_unit_id, r.reserved_qty)}</td>
                      <td className="num">{qtyText(r.item_id, r.base_unit_id, r.available_qty)}</td>
                      <td>{r.made_on}</td>
                      <td>{r.usable_from}</td>
                      <td>{fmtExpiry(r)}{!r.expiry_confirmed && <Badge tone="orange">期限未確認</Badge>}</td>
                      <td className="num">{r.days_left ?? ''}</td>
                      <td>
                        <Badge tone={r.status === 'hold' ? 'blue' : r.usable ? 'green' : 'gray'}>{statusLabel(r.status, r.usable)}</Badge>
                        {!r.allergens_confirmed && <Badge tone="red">含有要確認</Badge>}
                        {!r.usable && r.unusable_reasons.length > 0 && <div className="reasons">{r.unusable_reasons.map((x: Row) => x.label).join('・')}</div>}
                      </td>
                    </tr>
                  ))}
                  <tr className="subtotal">
                    <td colSpan={3}>{total.item_name} 合計（{total.lot_count}ロット）</td>
                    <td className="num">{qtyText(total.item_id, total.base_unit_id, total.qty)}</td>
                    <td className="num">{qtyText(total.item_id, total.base_unit_id, total.allocated_qty)}</td>
                    <td className="num">{qtyText(total.item_id, total.base_unit_id, total.reserved_qty)}</td>
                    <td className="num">{qtyText(total.item_id, total.base_unit_id, total.available_qty)}</td>
                    <td colSpan={5} />
                  </tr>
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      {open !== null && <LotDetail lotId={open} onClose={() => setOpen(null)} />}
    </>
  );
}

const TX_LABELS: Record<string, string> = {
  receive: '入荷', produce: '製造入庫', consume: '投入', ship: '出荷', ship_cancel: '出荷取消の戻し', produce_correct: '製造訂正', consume_correct: '投入訂正',
  adjust: '調整', dispose: '廃棄', move_out: '移動（出庫）', move_in: '移動（入庫）', opening: '期首',
};

function LotDetail({ lotId, onClose }: { lotId: number; onClose: () => void }) {
  const can = useCan();
  const { data: me } = useMe();
  const refresh = useRefresh();
  const { data: d } = useList<Row>(`/api/lots/${lotId}`);
  const [label, setLabel] = useState(false);
  const [mode, setMode] = useState<null | 'hold' | 'release' | 'expiry'>(null);
  const [reason, setReason] = useState('');
  const [expiry, setExpiry] = useState('');
  const [result, setResult] = useState<Row | null>(null);
  const done = () => { setMode(null); setReason(''); refresh(); };
  const act = useMutation({
    mutationFn: async () => {
      if (mode === 'hold') return post(`/api/lots/${lotId}/hold`, { reason });
      if (mode === 'release') return post(`/api/lots/${lotId}/release`, { reason });
      return post(`/api/lots/${lotId}/expiry-confirm`, { expiry_date: expiry, basis: reason });
    },
    onSuccess: (r) => { if (mode === 'hold') setResult(r); else if (mode === 'release') setResult(null); done(); },
  });
  if (!d) return <Modal title="ロットの詳細" onClose={onClose}>読み込み中…</Modal>;
  const lot = d.lot;
  const unit = d.unit_name;
  return (
    <Modal wide title={`${d.item.name}　${lot.lot_no}`} onClose={onClose}>
      <div className="row">
        <Badge tone={lot.status === 'hold' ? 'blue' : d.usable ? 'green' : 'gray'}>{statusLabel(lot.status, d.usable)}</Badge>
        {!d.expiry.expiry_confirmed && <Badge tone="orange">期限未確認</Badge>}
        {!d.allergens_confirmed && <Badge tone="red">含有要確認</Badge>}
        {d.usable ? <Badge tone="green">今日（{d.business_date}）使える</Badge> : <span className="reasons">使えない理由：{d.unusable_reasons.map((x: Row) => x.label).join('・')}</span>}
      </div>
      <div className="summary">
        <div><span>期限</span><strong style={{ fontSize: '1.1rem' }}>{fmtExpiry(d.expiry)}</strong></div>
        <div><span>製造日／入荷日</span><strong style={{ fontSize: '1.1rem' }}>{lot.made_on}</strong></div>
        <div><span>使用可能日</span><strong style={{ fontSize: '1.1rem' }}>{lot.usable_from}</strong></div>
        <div><span>合計在庫</span><strong style={{ fontSize: '1.1rem' }}>{fmtQty(d.total_qty)} {unit}</strong></div>
      </div>
      <p className="small">仕入先：{d.supplier_name ?? '—'}{lot.supplier_lot_no && `（仕入先ロット ${lot.supplier_lot_no}）`}　由来：{({ received: '入荷', produced: '製造', opening: '期首移行' } as Row)[lot.origin]}
        　含有アレルゲン：{d.allergens_confirmed ? (d.allergen_names.join('・') || 'なし') : '未確定（要確認）'}
        {lot.expiry_basis && <>　期限の根拠：{lot.expiry_basis}{lot.expiry_confirmed_at && `（確認 ${String(lot.expiry_confirmed_at).slice(0, 10)}）`}</>}
        {lot.status === 'hold' && <>　<strong>保留理由：{lot.hold_reason}</strong></>}</p>

      <h4>保管場所別の数量</h4>
      <table className="table"><thead><tr><th>保管場所</th><th className="num">数量</th><th className="num">引当済み</th><th className="num">投入予約</th><th className="num">利用可能</th></tr></thead>
        <tbody>{d.balances.map((b: Row) => <tr key={b.location_id}><td>{b.location_name}{b.is_default && <Badge>既定</Badge>}</td>
          <td className="num">{fmtQty(b.qty)} {unit}</td><td className="num">{fmtQty(b.allocated_qty)}</td><td className="num">{fmtQty(b.reserved_qty)}</td><td className="num">{fmtQty(b.available_qty)}</td></tr>)}</tbody></table>

      <div className="row">
        <button className="btn" onClick={() => setLabel(true)}>ラベル印刷</button>
        {me?.screens?.includes('I04') && <Link className="btn" to={`/i04?lot=${lotId}`}>トレース（I04）</Link>}
        {can('lot.hold') && lot.status === 'available' && <button className="btn danger" onClick={() => { act.reset(); setMode('hold'); }}>保留にする</button>}
        {can('lot.hold') && lot.status === 'hold' && <button className="btn" onClick={() => { act.reset(); setMode('release'); }}>保留を解除</button>}
        {can('lot.expiry_confirm') && lot.expiry_type !== 'none' && !lot.expiry_confirmed && <button className="btn primary" onClick={() => { act.reset(); setExpiry(lot.expiry_date ?? ''); setMode('expiry'); }}>期限を確認する</button>}
      </div>

      {mode && (
        <div className="result-box">
          {mode === 'hold' && <Note kind="warn">保留にすると、このロットの引当中の出荷明細と投入予約を同時に解除し、解除した受注明細は「要再引当」になります（D-21）。</Note>}
          {mode === 'release' && <Note>保留を解除しても、解除済みの引当・投入予約は自動では戻りません。出荷引当（H01）で再引当してください。</Note>}
          {mode === 'expiry' && <Note>仕入先の表示などで確認した期限を入力してください。確認すると投入・引当の候補に出ます。期限を直した場合は変更前後が操作ログに残ります。</Note>}
          {mode === 'expiry' && <Field label="確認した期限 *"><input className="input" type="date" min={lot.made_on} value={expiry} onChange={(e) => setExpiry(e.target.value)} /></Field>}
          <Field label={mode === 'expiry' ? '根拠 *（外装表示／仕入先の連絡／規格書など）' : '理由 *'}><input className="input" value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
          <ErrorBox error={act.error} />
          <div className="row">
            <button className="btn primary" disabled={!reason.trim() || (mode === 'expiry' && !expiry) || act.isPending} onClick={() => act.mutate()}>実行する</button>
            <button className="btn" onClick={() => setMode(null)}>やめる</button>
          </div>
        </div>
      )}
      {result && (
        <Note kind="ok">保留にしました。解除した引当 {result.released_allocations}件、投入予約 {result.released_reservations}件。
          {result.order_lines.length > 0 && <>要再引当の受注明細：{result.order_lines.map((o: Row) => `${o.order_no}-${o.line_no}`).join('、')}</>}</Note>
      )}

      <h4>受払の履歴</h4>
      <table className="table"><thead><tr><th>日時</th><th>種別</th><th>保管場所</th><th className="num">数量</th><th>入力値</th><th>理由</th><th>担当</th></tr></thead>
        <tbody>{d.transactions.map((t: Row) => <tr key={t.id}><td>{String(t.occurred_at).replace('T', ' ').slice(0, 16)}</td><td>{TX_LABELS[t.tx_type] ?? t.tx_type}</td><td>{t.location_name}</td>
          <td className="num">{t.qty > 0 ? '+' : ''}{fmtQty(t.qty)}</td><td>{t.input_qty != null ? `${fmtQty(t.input_qty)} ${t.input_unit_name ?? ''}` : ''}</td><td>{t.reason}</td><td>{t.user_name}</td></tr>)}</tbody></table>
      {label && <LabelModal lotIds={[lotId]} onClose={() => setLabel(false)} />}
    </Modal>
  );
}
