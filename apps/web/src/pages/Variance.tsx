// A01 計画実績差異（設計 3.9、D-28）。集計の単位は製造指示（登録済みの実績の合計）。計算は server（variance-service／domain の variance.ts）。
import { useState } from 'react';
import { addDays } from '@koume/domain';
import { useList, useMe, type Row } from '../hooks';
import { Badge, Field, Modal, Note, PageHead, downloadCsv, fmtQty } from '../ui';

const pct = (p: number | null) => (p === null ? '—' : `${p > 0 ? '+' : ''}${p}%`);
const sgn = (milli: number) => `${milli > 0 ? '+' : ''}${fmtQty(milli)}`;
const STATUS: Record<string, string> = { in_progress: '製造中', completed: '終了', released: '確定済み' };

/** 日別の計画 vs 良品（棒グラフ）。単位の違う品目を足さないよう、単位ごとに1つ。色は計画＝青、実績＝橙（dataviz：2系列、色以外に凡例と値の表を併用） */
function DailyChart({ rows, unit }: { rows: Row[]; unit: string }) {
  const data = rows.filter((r) => r.unit_name === unit);
  if (data.length === 0) return null;
  const max = Math.max(...data.flatMap((r) => [r.planned_qty, r.good_qty]), 1);
  const W = Math.max(360, data.length * 90 + 60), H = 200, top = 12, bottom = 34, left = 8, plotH = H - top - bottom;
  const slot = (W - left) / data.length;
  const h = (v: number) => Math.max(v > 0 ? 2 : 0, (v / max) * plotH);
  return (
    <div className="viz-root">
      <div className="viz-legend"><span><i className="sw plan" /> 計画数量</span><span><i className="sw actual" /> 良品数（実績）</span><span className="muted small">単位：{unit}　最大 {fmtQty(max)}</span></div>
      <svg role="img" aria-label={`日別の計画と良品数（${unit}）`} viewBox={`0 0 ${W} ${H}`} width="100%" style={{ maxWidth: W, height: 'auto' }}>
        <line x1={left} x2={W} y1={top + plotH} y2={top + plotH} className="viz-axis" />
        {data.map((r, i) => {
          const x0 = left + i * slot + slot * 0.18, bw = slot * 0.3;
          return (
            <g key={r.key}>
              <rect x={x0} y={top + plotH - h(r.planned_qty)} width={bw} height={h(r.planned_qty)} rx={3} className="viz-plan"><title>{`${r.label} 計画 ${fmtQty(r.planned_qty)} ${unit}`}</title></rect>
              <rect x={x0 + bw + 2} y={top + plotH - h(r.good_qty)} width={bw} height={h(r.good_qty)} rx={3} className="viz-actual"><title>{`${r.label} 良品 ${fmtQty(r.good_qty)} ${unit}（差 ${sgn(r.diff)}・${pct(r.diff_percent)}）`}</title></rect>
              <text x={left + i * slot + slot / 2} y={H - 18} textAnchor="middle" className="viz-tick">{r.label.slice(5)}</text>
              <text x={left + i * slot + slot / 2} y={H - 5} textAnchor="middle" className="viz-tick">{pct(r.diff_percent)}</text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

function Detail({ orderId, onClose }: { orderId: number; onClose: () => void }) {
  const { data } = useList<Row>(`/api/a01/orders/${orderId}`);
  return (
    <Modal title={data ? `実績詳細：${data.order.order_no}（${data.order.item_name}）` : '実績詳細'} onClose={onClose} wide>
      {data && (
        <>
          <p className="muted small">計画 {fmtQty(data.order.planned_qty)} {data.order.unit_name}・計画日 {data.order.planned_date}・確定回 {data.order.release_no}　（登録済みの実績だけ。下書きは含みません）</p>
          {data.results.map((r: Row) => (
            <div key={r.result_id} className="card">
              <div><strong><code>{r.lot_no}</code></strong>　{r.business_date}　{r.started_at.slice(11, 16)}〜{r.finished_at?.slice(11, 16) ?? '—'}　作業者 {r.worker_name || '—'}
                {r.start_kind === 'continue' && <Badge>継続</Badge>}{r.revision_no > 0 && <Badge tone="orange">訂正{r.revision_no}回</Badge>}</div>
              <div>良品 {fmtQty(r.good_qty)}　不良 {fmtQty(r.defect_qty)}{r.defect_reason && `（${r.defect_reason}）`}</div>
              <table className="table small-table"><thead><tr><th>投入（払出し済み）</th><th>ロット</th><th className="num">数量</th><th>選択時のFEFO順位・理由</th></tr></thead>
                <tbody>{r.consumptions.map((c: Row) => <tr key={c.id}><td>{c.item_name}</td><td><code>{c.lot_no}</code></td><td className="num">{fmtQty(c.qty)} {c.unit_name}</td><td>{c.selected_lot_no && <code>{c.selected_lot_no} </code>}{c.fefo_rank}{c.override_reason && `（${c.override_reason}）`}</td></tr>)}</tbody></table>
            </div>
          ))}
        </>
      )}
    </Modal>
  );
}

export function Variance() {
  const { data: me } = useMe();
  const today = me!.settings.business_date;
  const [f, setF] = useState({ from: addDays(today, -7), to: today, line_id: '', item_id: '' });
  const [detail, setDetail] = useState<number | null>(null);
  const [unit, setUnit] = useState('');
  const params = new URLSearchParams();
  if (f.from) params.set('from', f.from);
  if (f.to) params.set('to', f.to);
  if (f.line_id) params.set('line_id', f.line_id);
  if (f.item_id) params.set('item_id', f.item_id);
  const { data, error } = useList<Row>(`/api/a01/variance?${params}`);
  const orders: Row[] = data?.orders ?? [];
  const units: string[] = [...new Set<string>((data?.by_date ?? []).map((g: Row) => g.unit_name as string))];
  const chartUnit = units.includes(unit) ? unit : units[0] ?? '';
  const th = data ? data.threshold_permille / 10 : 5;

  const exportCsv = () => downloadCsv(`a01-${f.from || 'all'}_${f.to || 'all'}.csv`,
    ['指示番号', '品目', 'ライン', '状態', '計画日', '実施日', '計画数量', '当初の計画数量', '良品数', '不良数', '差', '差異率(%)', '良品率', '目標良品率(%)', '不良理由', '計画時間(分)', '実作業時間(分)'],
    orders.map((o) => [o.order_no, o.item_name, o.line_name, STATUS[o.status] ?? o.status, o.planned_date, o.actual_dates.join('・'), fmtQty(o.planned_qty), o.original_planned_qty != null ? fmtQty(o.original_planned_qty) : '', fmtQty(o.good_qty), fmtQty(o.defect_qty),
      fmtQty(o.diff), o.diff_percent ?? '', o.yield_text ?? '', o.target_yield_permille != null ? o.target_yield_permille / 10 : '', o.defect_reasons.join('・'), o.planned_minutes ?? '', o.actual_minutes ?? '']));

  return (
    <>
      <PageHead id="A01" title="計画実績差異"><button className="btn" onClick={exportCsv} disabled={orders.length === 0}>CSV出力</button></PageHead>
      <div className="card">
        <div className="toolbar">
          <Field label="期間（実施日）の開始"><input className="input" type="date" value={f.from} onChange={(e) => setF({ ...f, from: e.target.value })} /></Field>
          <Field label="終了"><input className="input" type="date" value={f.to} onChange={(e) => setF({ ...f, to: e.target.value })} /></Field>
          <Field label="ライン"><select className="input" value={f.line_id} onChange={(e) => setF({ ...f, line_id: e.target.value })}><option value="">すべて</option>{(data?.lines ?? []).map((l: Row) => <option key={l.id} value={l.id}>{l.name}</option>)}</select></Field>
          <Field label="品目"><select className="input" value={f.item_id} onChange={(e) => setF({ ...f, item_id: e.target.value })}><option value="">すべて</option>{(data?.items ?? []).map((i: Row) => <option key={i.id} value={i.id}>{i.name}</option>)}</select></Field>
        </div>
        <p className="muted small">集計の単位は製造指示（登録済みの実績の合計。下書きは含みません）。期間は指示の最初の実施日で絞ります。差異が±{th}%（端数のまま比較）を超える行を強調します。差異率の表示は整数％です。単位の違う品目は足さず、単位ごとに集計します。</p>
      </div>
      {error && <Note kind="error">{(error as Error).message}</Note>}
      {data && (
        <>
          <h3>製造指示ごと（{data.totals.orders}件・閾値超え {data.totals.exceeding}件）</h3>
          <div className="table-wrap">
            <table className="table small-table">
              <thead><tr><th>指示</th><th>品目・ライン</th><th>計画日 / 実施日</th><th className="num">計画</th><th className="num">良品</th><th className="num">差（率）</th><th className="num">不良</th><th>良品率（目標）</th><th>不良理由</th><th className="num">計画時間 / 実作業</th></tr></thead>
              <tbody>
                {orders.length === 0 && <tr><td colSpan={10} className="empty">この条件の実績はありません</td></tr>}
                {orders.map((o) => (
                  <tr key={o.order_id} className={`clickable${o.exceeds || o.material_exceeds || o.minutes_exceeds ? ' row-warn' : ''}`} onClick={() => setDetail(o.order_id)}>
                    <td>{o.order_no}{o.in_progress && <Badge tone="blue">{STATUS[o.status] ?? o.status}</Badge>}{o.revised && <Badge tone="orange">訂正あり</Badge>}</td>
                    <td>{o.item_name}<div className="muted small">{o.line_name}</div>
                      {o.materials.filter((m: Row) => m.exceeds).map((m: Row) => (
                        <div key={m.item_id + '-' + m.item_name}><Badge tone="red">{m.item_name} {m.diff_percent === null ? '標準外' : pct(m.diff_percent)}</Badge></div>
                      ))}
                    </td>
                    <td>{o.planned_date}{o.date_differs && <div className="small">実施 {o.actual_dates.join('・')}</div>}</td>
                    <td className="num">{fmtQty(o.planned_qty)}{o.original_planned_qty != null && <div className="muted small">当初 {fmtQty(o.original_planned_qty)}</div>}</td>
                    <td className="num">{fmtQty(o.good_qty)} {o.unit_name}</td>
                    <td className="num">{sgn(o.diff)}（{pct(o.diff_percent)}）{o.exceeds && <Badge tone="red">閾値超え</Badge>}</td>
                    <td className="num">{fmtQty(o.defect_qty)}</td>
                    <td>{o.yield_text ?? '—'}{o.target_yield_permille != null && <span className="muted small">（目標 {o.target_yield_permille / 10}%）</span>}{o.below_target && <Badge tone="red">目標未満</Badge>}</td>
                    <td>{o.defect_reasons.join('・')}</td>
                    <td className="num">{o.planned_minutes != null ? <>{o.planned_minutes}分 / {o.actual_minutes}分{o.minutes_exceeds && <Badge tone="red">{pct(o.minutes_percent)}</Badge>}</> : <span className="muted">—</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <h3>原材料ごと：標準使用量 vs 実使用量</h3>
          <p className="muted small">標準使用量＝配合量 ×（良品＋不良）÷ 基準出来高 ×（1＋ロス率）。実績×配合明細ごとに一度だけ計算します。実使用量は払出し済みの投入の合計（保留などで解放した投入は含みません）。</p>
          <table className="table small-table">
            <thead><tr><th>原材料・資材</th><th className="num">標準使用量</th><th className="num">実使用量</th><th className="num">差（率）</th><th className="num">指示数</th></tr></thead>
            <tbody>
              {data.materials.length === 0 && <tr><td colSpan={5} className="empty">なし</td></tr>}
              {data.materials.map((m: Row) => (
                <tr key={`${m.item_id}-${m.item_name}`} className={m.exceeds ? 'row-warn' : ''}>
                  <td>{m.item_name}</td><td className="num">{fmtQty(m.standard_qty)} {m.unit_name}</td><td className="num">{fmtQty(m.actual_qty)} {m.unit_name}</td>
                  <td className="num">{sgn(m.diff)}（{pct(m.diff_percent)}）{m.exceeds && <Badge tone="red">閾値超え</Badge>}</td><td className="num">{m.orders}</td>
                </tr>
              ))}
            </tbody>
          </table>

          <h3>日別（計画 vs 良品）</h3>
          {units.length > 1 && <div className="row"><span className="muted small">表示する単位</span>{units.map((u) => <button key={u} className={`btn small${u === chartUnit ? ' primary' : ''}`} onClick={() => setUnit(u)}>{u}</button>)}</div>}
          <div className="card"><DailyChart rows={data.by_date} unit={chartUnit} />{units.length === 0 && <p className="muted">実績がありません</p>}</div>
          <GroupTable title="日別" rows={data.by_date} />
          <GroupTable title="品目別" rows={data.by_item} />
          <GroupTable title="ライン別" rows={data.by_line} />

          <h3>受注数 vs 出荷数（欠品）</h3>
          <p className="muted small">期間は受注の出荷日で絞ります（ラインの絞り込みは対象外）。欠品＝出荷日を過ぎても出荷できていない数です。</p>
          <table className="table small-table">
            <thead><tr><th>品目</th><th className="num">受注数</th><th className="num">出荷数</th><th className="num">欠品（出荷日超過・未出荷）</th><th className="num">これから出荷（未出荷）</th></tr></thead>
            <tbody>
              {data.shipments.length === 0 && <tr><td colSpan={5} className="empty">なし</td></tr>}
              {data.shipments.map((s: Row) => (
                <tr key={s.item_id} className={s.overdue_unshipped_qty > 0 ? 'row-warn' : ''}><td>{s.item_name}</td><td className="num">{fmtQty(s.ordered_qty)} {s.unit_name}</td><td className="num">{fmtQty(s.shipped_qty)}</td>
                  <td className="num">{fmtQty(s.overdue_unshipped_qty)}{s.overdue_unshipped_qty > 0 && <Badge tone="red">欠品</Badge>}</td><td className="num">{fmtQty(s.open_qty)}</td></tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      {detail !== null && <Detail orderId={detail} onClose={() => setDetail(null)} />}
    </>
  );
}

function GroupTable({ title, rows }: { title: string; rows: Row[] }) {
  return (
    <details className="card">
      <summary><strong>{title}の集計</strong>（{rows.length}行）</summary>
      <table className="table small-table">
        <thead><tr><th>{title}</th><th>単位</th><th className="num">指示数</th><th className="num">計画</th><th className="num">良品</th><th className="num">差（率）</th><th className="num">不良</th><th>良品率</th></tr></thead>
        <tbody>{rows.map((g) => (
          <tr key={`${g.key}|${g.unit_name}`} className={g.exceeds ? 'row-warn' : ''}><td>{g.label}</td><td>{g.unit_name}</td><td className="num">{g.orders}</td><td className="num">{fmtQty(g.planned_qty)}</td><td className="num">{fmtQty(g.good_qty)}</td>
            <td className="num">{sgn(g.diff)}（{pct(g.diff_percent)}）</td><td className="num">{fmtQty(g.defect_qty)}</td><td>{g.yield_text ?? '—'}</td></tr>
        ))}</tbody>
      </table>
    </details>
  );
}
