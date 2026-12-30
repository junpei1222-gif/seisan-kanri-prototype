// P02 原材料所要量・不足確認：計画に対して原材料が足りるかを確認する（3.5）。
// 指示ごとに予定ロットの版（4.4項8 手順0）で配合を展開し、製造予定日（過ぎていれば業務日付）で使用可否を判定した在庫から期限の早い順に充当する。
import { Fragment, useState } from 'react';
import { addDays, requirementCells } from '@koume/domain';
import { useList, useMe, type Row } from '../hooks';
import { Badge, ErrorBox, Note, PageHead, downloadCsv, fmtQty } from '../ui';

const KIND: Record<string, string> = { material: '原材料・資材', intermediate: '中間品（自社製造）', passed_to_plan: '構成製品（計画の需要へ）' };

export function Requirements() {
  const { data: me } = useMe();
  const T = me!.settings.business_date;
  const { data: lines = [] } = useList<Row[]>('/api/lines');
  const [from, setFrom] = useState(T);
  const [to, setTo] = useState(addDays(T, 6));
  const [lineId, setLineId] = useState('');
  const [shortOnly, setShortOnly] = useState(false);
  const [open, setOpen] = useState<number | null>(null);
  const { data, error } = useList<Row>(`/api/requirements?from=${from}&to=${to}${lineId ? `&line_id=${lineId}` : ''}`);
  const rows: Row[] = (data?.rows ?? []).filter((r: Row) => !shortOnly || r.shortageQty > 0);
  const u = (r: Row, n: number) => `${fmtQty(n)} ${r.unit_name}`;
  // 画面の表とCSVは同じ列定義（requirementCells）から作る。該当なしは画面「―」・CSV空欄
  const csvQty = (n: number | null) => (n === null ? '' : fmtQty(n));
  const exportCsv = () => downloadCsv('requirements.csv', ['品目コード', '品目', '区分', '所要量', '現在庫（使える量）', '期限未確認（確認すれば使える）', '期限切れ予定', '不足量', 'うち指示なし（製造指示がない中間品の分）', '単位'],
    rows.map((r) => { const c = requirementCells(r as never); return [r.code, r.name, KIND[r.kind], fmtQty(c.requiredQty), csvQty(c.stockQty), csvQty(c.unconfirmedQty), csvQty(c.expiringQty), csvQty(c.shortageQty), csvQty(c.unscheduledQty), r.unit_name]; }));
  const changed = (data?.orders ?? []).filter((o: Row) => o.versionChange);
  return (
    <>
      <PageHead id="P02" title="原材料所要量・不足確認"><button className="btn" disabled={!data} onClick={exportCsv}>CSV出力（発注検討用）</button></PageHead>
      <div className="card">
        <div className="toolbar">
          <label className="check">期間（製造日） <input className="input" type="date" value={from} onChange={(e) => setFrom(e.target.value)} /> ～ <input className="input" type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} /></label>
          <select className="input" value={lineId} onChange={(e) => setLineId(e.target.value)}><option value="">すべてのライン</option>{lines.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</select>
          <label className="check"><input type="checkbox" checked={shortOnly} onChange={(e) => setShortOnly(e.target.checked)} /> 不足のみ表示</label>
        </div>
        <p className="muted small">製造日は製造予定日（過ぎていれば業務日付 {T}）。ロス率込み（製品の個数にはかけません）。現在庫は、いずれかの使用日に使える未確保分をロットごとに一度だけ集計します。充当量は各指示の製造日で判定し、期限未確認分は別に表示します。中間品は、親の製造では原材料まで展開せず、中間品の製造指示からだけ展開します（二重に数えません）。中間品の手持ち在庫と製造指示で賄えない需要は、不足分を製造する前提で原材料を計算し、「指示なし」として区別して表示します（確定した供給には数えません）。</p>
        <ErrorBox error={error} />
        {changed.length > 0 && <Note kind="warn">再確定で配合の版が変わる見込みの指示があります：{changed.map((o: Row) => `${o.orderNo}（第${o.versionChange.fromNo ?? '?'}版 → 第${o.versionChange.toNo}版）`).join('、')}。所要量は再確定で選ばれる版で計算しています。</Note>}
        {(data?.notes ?? []).map((n: string) => <Note key={n} kind="warn">{n}</Note>)}
        <h4>対象の製造指示（計算に使った版）</h4>
        <table className="table small-table"><thead><tr><th>指示</th><th>品目</th><th>製造日</th><th className="num">未完了数量</th><th>使った版</th><th>状態</th></tr></thead>
          <tbody>{(data?.orders ?? []).map((o: Row) => (
            <tr key={o.orderId}><td>{o.orderNo}</td><td>{o.item_name}</td><td>{o.produceDate}</td><td className="num">{fmtQty(o.qty)}</td>
              <td>{o.versionNo !== null ? `第${o.versionNo}版` : '版なし'}{o.versionChange && <Badge tone="orange">再確定で版が変わる見込み</Badge>}</td>
              <td>{o.status === 'planned' ? '案' : o.status === 'released' ? '確定済み' : '製造中'}{o.overdue && <Badge tone="red">予定日超過</Badge>}</td></tr>))}
            {(data?.orders ?? []).length === 0 && <tr><td colSpan={6} className="empty">所要量を計算できる製造指示がありません</td></tr>}</tbody></table>
        <h4>原材料ごとの所要量</h4>
        <table className="table">
          <thead><tr><th>品目</th><th>区分</th><th className="num">所要量</th><th className="num">現在庫（使える量）</th><th className="num">期限未確認（確認すれば使える）</th><th className="num">期限切れ予定</th><th className="num">不足量</th><th className="num">うち指示なし</th></tr></thead>
          <tbody>
            {rows.map((r) => { const c = requirementCells(r as never); return (
              <Fragment key={r.itemId}>
                <tr className={`clickable${r.shortageQty > 0 ? ' row-error' : ''}`} onClick={() => setOpen(open === r.itemId ? null : r.itemId)}>
                  <td>{r.name}<span className="muted small"> {r.code}</span></td><td>{KIND[r.kind]}</td><td className="num">{u(r, c.requiredQty)}</td>
                  <td className="num">{c.stockQty !== null ? u(r, c.stockQty) : '―'}</td>
                  <td className="num">{c.unconfirmedQty ? <>{u(r, c.unconfirmedQty)}{r.shortageQty > 0 && <div className="small muted">確認すれば不足 {u(r, r.shortageIfConfirmedQty)}</div>}</> : ''}</td>
                  <td className="num">{c.expiringQty ? <span className="err-text">{u(r, c.expiringQty)}</span> : ''}</td>
                  <td className="num">{c.shortageQty !== null ? (c.shortageQty > 0 ? <strong className="err-text">{u(r, c.shortageQty)}</strong> : <Badge tone="green">足りる</Badge>) : '―'}</td>
                  <td className="num">{c.unscheduledQty === null ? '―' : c.unscheduledQty > 0 ? <Badge tone="orange">指示なし {u(r, c.unscheduledQty)}</Badge> : ''}</td>
                </tr>
                {open === r.itemId && <tr><td colSpan={8} className="small">
                  {r.kind === 'intermediate' && <div className="muted">所要 {u(r, r.requiredQty)}：手持ち在庫から {u(r, r.availableQty)}、製造指示で {u(r, r.scheduledQty)}、指示なし {u(r, r.unscheduledQty)}</div>}
                  {r.details.map((d: Row, i: number) => (
                    <div key={i}>{d.orderNo}（{d.produceDate}）{d.via && <span className="muted">［{d.via}］</span>} 必要 {u(r, d.requiredQty)}{d.unscheduled && <Badge tone="orange">指示なし</Badge>}
                      {r.kind === 'intermediate' && <>　在庫 {u(r, d.requiredQty - d.scheduledQty - d.unscheduledQty)}・指示 {u(r, d.scheduledQty)}{d.unscheduledQty > 0 && <span className="err-text">・指示なし {u(r, d.unscheduledQty)}</span>}</>}
                      {d.allocated.length > 0 && <>　充当：{d.allocated.map((a: Row) => `${a.lotNo} ${u(r, a.qty)}`).join('、')}</>}{d.shortageQty > 0 && <span className="err-text">　不足 {u(r, d.shortageQty)}</span>}</div>))}
                </td></tr>}
              </Fragment>
            ); })}
            {rows.length === 0 && <tr><td colSpan={8} className="empty">該当する原材料はありません</td></tr>}
          </tbody>
        </table>
      </div>
    </>
  );
}
