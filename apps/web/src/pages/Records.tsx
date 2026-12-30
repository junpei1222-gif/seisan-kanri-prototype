// A02 製造記録・切替記録照会（設計 3.9、D-11・D-23・D-30）。期間は業務日付で指定する。NGと再確認を並べ、失効・訂正・FEFO逸脱を表示する。
// 日報形式の印刷はブラウザの印刷（PDFに保存も可）。
import { useState } from 'react';
import { addDays } from '@koume/domain';
import { useList, useMe, type Row } from '../hooks';
import { Badge, Field, Note, PageHead, downloadCsv, fmtQty } from '../ui';

const KINDS: [string, string][] = [['all', 'すべて'], ['result', '製造実績'], ['changeover', '切替確認'], ['fefo', 'FEFO逸脱'], ['correction', '実績の訂正']];
const time = (iso: string | null) => (iso ? iso.slice(11, 16) : '—');
const dateTime = (iso: string) => `${iso.slice(0, 10)} ${iso.slice(11, 16)}`;

function correctionDetails(x: Row): string[] {
  const input = (c: Row | null) => c ? `${c.lot_no}（${c.location}） ${fmtQty(c.qty)} ${c.unit_name}` +
    (c.input_qty == null ? '' : `（入力 ${fmtQty(c.input_qty)} ${c.input_unit}）`) : '—';
  const changes: string[] = [];
  for (const [key, label] of [['good_input', '良品内訳'], ['defect_input', '不良内訳'], ['defect_reason', '不良理由']]) {
    const b = x[`before_${key}`], a = x[`after_${key}`];
    if (b !== a) changes.push(`${label} ${b || '—'} → ${a || '—'}`);
  }
  for (const c of x.consumption_details) changes.push(`投入 ${input(c.before)} → ${input(c.after)}`);
  return changes;
}
const fefoLot = (x: Row) => x.corrected_lot_no ? `${x.lot_no}（訂正後 ${x.corrected_lot_no}）` : x.lot_no;

function StateBadge({ c }: { c: Row }) {
  const tone = c.invalid ? 'red' : c.state === 'used' || c.state === 'valid_ok' ? 'green' : c.state === 'pending_ng' ? 'orange' : 'gray';
  return <Badge tone={tone}>{c.state_label}</Badge>;
}

export function Records() {
  const { data: me } = useMe();
  const today = me!.settings.business_date;
  const [f, setF] = useState({ from: addDays(today, -7), to: today, line_id: '', kind: 'all' });
  const params = new URLSearchParams();
  if (f.from) params.set('from', f.from);
  if (f.to) params.set('to', f.to);
  if (f.line_id) params.set('line_id', f.line_id);
  if (f.kind !== 'all') params.set('kind', f.kind);
  const { data, error } = useList<Row>(`/api/a02/records?${params}`);
  const results: Row[] = data?.results ?? [];
  const changeovers: Row[] = data?.changeovers ?? [];
  const fefo: Row[] = data?.fefo ?? [];
  const corrections: Row[] = data?.corrections ?? [];
  const dates = [...new Set([...results, ...changeovers, ...fefo, ...corrections].map((r) => r.business_date as string))].sort();
  const total = results.length + changeovers.length + fefo.length + corrections.length;

  const exportCsv = () => downloadCsv(`a02-${f.from || 'all'}_${f.to || 'all'}.csv`,
    ['種類', '業務日付', 'ライン', '指示番号', '確定回', 'ロット・対象', '日時（実時刻）', '担当', '判定・状態', '内容'],
    [
      ...results.map((r) => ['製造実績', r.business_date, r.line_name, r.order_no, r.release_no, r.lot_no, `${time(r.started_at)}〜${time(r.finished_at)}`, r.worker_name, r.revision_no > 0 ? `訂正${r.revision_no}回` : '', `${r.item_name} 良品${fmtQty(r.good_qty)}${r.unit_name} 不良${fmtQty(r.defect_qty)}${r.defect_reason ? `（${r.defect_reason}）` : ''}`]),
      ...changeovers.map((c) => ['切替確認', c.business_date, c.line_name, c.next_order_no, c.release_no, `直前 ${c.prev_lot_no || 'なし'}`, dateTime(c.performed_at), `実施 ${c.performed_by_name}／確認 ${c.confirmed_by_name}`, `${c.result === 'ok' ? 'OK' : 'NG'}・${c.state_label}`,
        `次 ${c.next_item_name}／除去対象 ${c.removed_allergen_names.join('・') || 'なし'}／拭き取り ${c.swab_test_result}／${c.checklist.map((k: Row) => `${k.label}${k.done ? '○' : '×'}`).join(' ')}${c.note ? `／${c.note}` : ''}`]),
      ...fefo.map((x) => ['FEFO逸脱', x.business_date, x.line_name, x.order_no, x.release_no, `${x.item_name} ${fefoLot(x)}`, '', '', `順位${x.fefo_rank}`, x.reason]),
      ...corrections.map((x) => ['実績の訂正', x.business_date, x.line_name, x.order_no, x.release_no, x.product_lot_no, dateTime(x.occurred_at), x.user_name, `訂正${x.revision_no}回`,
        `良品 ${fmtQty(x.before_good_qty)}→${fmtQty(x.after_good_qty)}／不良 ${fmtQty(x.before_defect_qty)}→${fmtQty(x.after_defect_qty)}／${[...correctionDetails(x), x.reason].join('／')}`]),
    ]);

  return (
    <>
      <PageHead id="A02" title="製造記録・切替記録照会">
        <button className="btn" onClick={exportCsv} disabled={total === 0}>CSV出力</button>
        <button className="btn" onClick={() => window.print()} disabled={total === 0}>日報を印刷（PDF）</button>
      </PageHead>
      <div className="card no-print">
        <div className="toolbar">
          <Field label="期間（業務日付）の開始"><input className="input" type="date" value={f.from} onChange={(e) => setF({ ...f, from: e.target.value })} /></Field>
          <Field label="終了"><input className="input" type="date" value={f.to} onChange={(e) => setF({ ...f, to: e.target.value })} /></Field>
          <Field label="ライン">
            <select className="input" value={f.line_id} onChange={(e) => setF({ ...f, line_id: e.target.value })}>
              <option value="">すべて</option>{(data?.lines ?? []).map((l: Row) => <option key={l.id} value={l.id}>{l.name}</option>)}
            </select>
          </Field>
          <Field label="種類"><select className="input" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}>{KINDS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Field>
        </div>
        <p className="muted small">期間は記録した時の業務日付で指定します（業務日付を進めた後でも、その日の記録を探せます）。時刻は実際の記録時刻です。記録は削除・上書きされません。</p>
      </div>
      {error && <Note kind="error">{(error as Error).message}</Note>}
      <div className="print-area daily-report">
        <h3 className="print-only">製造記録・切替記録 日報（{f.from || '最初'}〜{f.to || '最後'}）</h3>
        {data && total === 0 && <Note>この条件の記録はありません。</Note>}
        {dates.map((date) => {
          const rs = results.filter((r) => r.business_date === date);
          const cs = changeovers.filter((r) => r.business_date === date);
          const fs = fefo.filter((r) => r.business_date === date);
          const xs = corrections.filter((r) => r.business_date === date);
          return (
            <section key={date} className="card report-day">
              <h3>業務日付 {date}</h3>
              {rs.length > 0 && (<>
                <h4>製造実績</h4>
                <table className="table small-table">
                  <thead><tr><th>ライン</th><th>指示（確定回）</th><th>製品・ロット</th><th>作業者</th><th>開始〜終了（実時刻）</th><th className="num">良品</th><th className="num">不良</th><th>訂正</th></tr></thead>
                  <tbody>{rs.map((r) => (
                    <tr key={r.result_id}><td>{r.line_name}</td><td>{r.order_no}（第{r.release_no}回{r.start_kind === 'continue' ? '・継続' : ''}）</td><td>{r.item_name}　<code>{r.lot_no}</code></td><td>{r.worker_name}</td>
                      <td>{time(r.started_at)}〜{time(r.finished_at)}</td><td className="num">{fmtQty(r.good_qty)} {r.unit_name}</td>
                      <td className="num">{fmtQty(r.defect_qty)}{r.defect_reason && <span className="muted small">（{r.defect_reason}）</span>}</td><td>{r.revision_no > 0 ? <Badge tone="orange">{r.revision_no}回</Badge> : ''}</td></tr>
                  ))}</tbody>
                </table>
              </>)}
              {cs.length > 0 && (<>
                <h4>アレルゲン切替確認</h4>
                <table className="table small-table">
                  <thead><tr><th>ライン</th><th>直前ロット</th><th>次の指示（確定回）</th><th>除去対象</th><th>実施者／確認者</th><th>実時刻</th><th>判定</th><th>チェック内容</th><th>状態</th></tr></thead>
                  <tbody>{cs.map((c, i) => (
                    <tr key={c.id} className={c.invalid ? 'row-unusable' : ''}>
                      <td>{c.line_name}</td><td>{c.prev_lot_no ? <code>{c.prev_lot_no}</code> : <span className="muted">なし</span>}<div className="muted small">{c.prev_allergen_names.join('・')}</div></td>
                      <td>{i > 0 && cs[i - 1].combo_key === c.combo_key && <span className="muted">↳ 同じ組み合わせ　</span>}{c.next_order_no}（第{c.release_no}回）<div className="muted small">{c.next_item_name}</div></td>
                      <td>{c.removed_allergen_names.length ? c.removed_allergen_names.join('・') : <span className="muted">なし</span>}</td>
                      <td>{c.performed_by_name}／{c.confirmed_by_name}</td><td>{time(c.performed_at)}</td>
                      <td>{c.result === 'ok' ? <Badge tone="green">OK</Badge> : <Badge tone="red">NG</Badge>}</td>
                      <td className="small">{c.checklist.map((k: Row) => <span key={k.label} className={k.done ? '' : 'err-text'}>{k.done ? '○' : '×'}{k.label}　</span>)}<div>拭き取り：{c.swab_test_result || '—'}{c.note && `　${c.note}`}</div></td>
                      <td><StateBadge c={c} /></td>
                    </tr>
                  ))}</tbody>
                </table>
              </>)}
              {fs.length > 0 && (<>
                <h4>FEFO逸脱（期限の早い順でないロットを選んだ投入）</h4>
                <table className="table small-table">
                  <thead><tr><th>ライン</th><th>指示</th><th>製品ロット</th><th>投入ロット（選択時）</th><th>選択ロットの期限</th><th>順位</th><th>理由</th></tr></thead>
                  <tbody>{fs.map((x) => <tr key={x.id}><td>{x.line_name}</td><td>{x.order_no}</td><td><code>{x.product_lot_no}</code></td><td>{x.item_name}　<code>{fefoLot(x)}</code></td><td>{x.expiry_date ?? '—'}</td><td>{x.fefo_rank}</td><td>{x.reason || <span className="muted">（理由なし）</span>}</td></tr>)}</tbody>
                </table>
              </>)}
              {xs.length > 0 && (<>
                <h4>実績の訂正（前後と理由）</h4>
                <table className="table small-table">
                  <thead><tr><th>ライン</th><th>指示・製品ロット</th><th>訂正回数</th><th className="num">良品（前→後）</th><th className="num">不良（前→後）</th><th>訂正者</th><th>実時刻</th><th>理由・変更内容</th></tr></thead>
                  <tbody>{xs.map((x) => (
                    <tr key={x.id}><td>{x.line_name}</td><td>{x.order_no}　<code>{x.product_lot_no}</code></td><td>{x.revision_no}回目</td>
                      <td className="num">{fmtQty(x.before_good_qty)} → {fmtQty(x.after_good_qty)} {x.unit_name}</td>
                      <td className="num">{fmtQty(x.before_defect_qty)} → {fmtQty(x.after_defect_qty)}</td>
                      <td>{x.user_name}</td><td>{dateTime(x.occurred_at)}</td><td>{x.reason}{correctionDetails(x).map((text, i) => <div key={i} className="small">{text}</div>)}</td></tr>
                  ))}</tbody>
                </table>
              </>)}
            </section>
          );
        })}
      </div>
    </>
  );
}
