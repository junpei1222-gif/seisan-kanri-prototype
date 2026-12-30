// H01 出荷引当（設計 3.8、D-05・D-06・D-21・D-24・D-31）。判定・並び・FEFOはサーバ（domain）が決め、画面は表示と操作だけ。
import { Fragment, useMemo, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { formatMilli } from '@koume/domain';
import { post } from '../api';
import { useCan, useList, useRefresh, useUnits, type Row } from '../hooks';
import { Badge, ErrorBox, Modal, Note, PageHead, fmtQty, useConfirm } from '../ui';

export const ALLOC_STATE_LABEL: Record<string, string> = { none: '未引当', partial: '一部引当', full: '引当済み', realloc: '要再引当', shipped: '出荷済み' };
const ALLOC_STATE_TONE: Record<string, 'gray' | 'orange' | 'green' | 'red' | 'blue'> = { none: 'gray', partial: 'orange', full: 'green', realloc: 'red', shipped: 'blue' };
const RULE_LABEL: Record<string, string> = { none: '', min_days: '納品期限あり（残存日数）', min_ratio: '納品期限あり（残存率）' };

/** 判定日の表示：出荷日を過ぎた受注は「判定日 T+2（出荷日 T を過ぎたため）」（D-06） */
export function JudgeDate({ line }: { line: Row }) {
  if (!line.overdue) return <>{line.ship_date}</>;
  return <>
    <div>判定日 <strong>{line.judge_date}</strong></div>
    <div className="muted small">（出荷日 {line.ship_date} を過ぎたため）</div>
  </>;
}

export function Shipping() {
  const can = useCan();
  const refresh = useRefresh();
  const { confirm, dialog } = useConfirm();
  const { data: units = [] } = useUnits();
  const { data: customers = [] } = useList<Row[]>('/api/customers');
  const [f, setF] = useState({ from: '', to: '', customer_id: '' });
  const params = new URLSearchParams();
  if (f.from) params.set('from', f.from);
  if (f.to) params.set('to', f.to);
  if (f.customer_id) params.set('customer_id', f.customer_id);
  const { data, error } = useList<Row>(`/api/h01/lines?${params}`);
  const lines: Row[] = data?.lines ?? [];
  const unitName = (id: number) => units.find((u) => u.id === id)?.name ?? '';
  const [cand, setCand] = useState<{ line: Row; replace: boolean } | null>(null);
  const [printing, setPrinting] = useState(false);
  const [result, setResult] = useState<Row | null>(null);

  const auto = useMutation({
    mutationFn: () => post('/api/h01/auto-allocate', { from: f.from || undefined, to: f.to || undefined, customer_id: f.customer_id ? Number(f.customer_id) : undefined }),
    onSuccess: (r) => { setResult(r); refresh(); },
  });
  const release = useMutation({
    mutationFn: (x: { id: number; reason: string }) => post(`/api/h01/shipment-lines/${x.id}/release`, { reason: x.reason }),
    onSuccess: () => refresh(),
  });

  const totalShort = lines.reduce((a, l) => a + (l.shortage_qty > 0 ? 1 : 0), 0);
  const allocatable = can('ship.allocate');

  return (
    <>
      <PageHead id="H01" title="出荷引当">
        <button className="btn" onClick={() => setPrinting(true)}>ピッキングリスト印刷</button>
        {allocatable && (
          <button className="btn primary" disabled={auto.isPending || lines.length === 0}
            onClick={() => confirm(<>表示中の条件（{f.from || '開始日の指定なし'}～{f.to || '終了日の指定なし'}）の未引当分を、判定日の早い順・FEFOで一括引当します。引当済みの分は変えません。</>, () => auto.mutate())}>
            自動引当
          </button>
        )}
      </PageHead>
      <div className="card">
        <div className="toolbar">
          <label className="check">出荷日 <input className="input" type="date" value={f.from} onChange={(e) => setF({ ...f, from: e.target.value })} /> ～ <input className="input" type="date" value={f.to} onChange={(e) => setF({ ...f, to: e.target.value })} /></label>
          <select className="input" value={f.customer_id} onChange={(e) => setF({ ...f, customer_id: e.target.value })}>
            <option value="">すべての得意先</option>{customers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
          <span className="muted small">業務日付 {data?.business_date}。並びは判定日の早い順 → 納品期限ルールのある得意先 → ない得意先 → 元の出荷日（計画P01と同じ並び：D-31）。</span>
        </div>
        <ErrorBox error={error ?? auto.error ?? release.error} />
        {result && (
          <Note kind={result.shortages.length ? 'warn' : 'ok'}>
            自動引当：{result.allocated_lines}明細・合計 {fmtQty(result.allocated_qty)} を引き当てました。
            {result.shortages.length > 0 && <> 欠品：{result.shortages.map((s: Row) => `${s.order_no}-${s.line_no}（${fmtQty(s.shortage_qty)}）`).join('、')}</>}
          </Note>
        )}
        {totalShort > 0 && <p className="muted small">欠品の表示は、今の在庫で自動引当したときに足りなくなる数量です（先に処理される受注が在庫を使った後の残りで見ています）。</p>}
        <div className="table-wrap">
          <table className="table">
            <thead><tr>
              <th>受注／明細</th><th>得意先</th><th>品目</th><th>出荷日／判定日</th><th className="num">数量</th><th className="num">出荷済み</th><th className="num">引当済み</th><th>状態</th><th>引当ロット</th><th />
            </tr></thead>
            <tbody>
              {lines.length === 0 && <tr><td colSpan={10} className="empty">引当の対象の受注明細はありません（確定済みで未出荷の明細が対象です）</td></tr>}
              {lines.map((l) => {
                const u = unitName(l.base_unit_id);
                return (
                  <Fragment key={l.sales_order_line_id}>
                    <tr className={l.state === 'realloc' ? 'row-warn' : ''}>
                      <td><code>{l.order_no}</code>-{l.line_no}</td>
                      <td>{l.customer_name}{RULE_LABEL[l.delivery_rule] && <div className="muted small">{RULE_LABEL[l.delivery_rule]}</div>}</td>
                      <td>{l.item_name}</td>
                      <td><JudgeDate line={l} /></td>
                      <td className="num">{fmtQty(l.qty)} {u}</td>
                      <td className="num">{fmtQty(l.shipped_qty)}</td>
                      <td className="num">{fmtQty(l.allocated_qty)}</td>
                      <td>
                        <Badge tone={ALLOC_STATE_TONE[l.state]}>{ALLOC_STATE_LABEL[l.state]}</Badge>
                        {l.needs_reallocation && l.state !== 'realloc' && <Badge tone="red">要再引当</Badge>}
                        {l.shortage_qty > 0 && <Badge tone="red">欠品 {fmtQty(l.shortage_qty)}{u}</Badge>}
                      </td>
                      <td>
                        {l.allocations.length === 0 && <span className="muted">—</span>}
                        {l.allocations.map((a: Row) => (
                          <div key={a.id} className="alloc-chip">
                            <code>{a.lot_no}</code> {a.location_name} {fmtQty(a.qty)}{u}
                            <span className="muted small"> 期限 {a.expiry_date ?? 'なし'}{a.fefo_rank !== 1 && `・順位${a.fefo_rank}`}</span>
                            {a.override_reason && <span className="muted small">（理由：{a.override_reason}）</span>}
                            {allocatable && <button className="link small" onClick={() => confirm(<>ロット {a.lot_no} の引当（{fmtQty(a.qty)}{u}）を解除します。解除した記録は残ります。</>, () => release.mutate({ id: a.id, reason: '' }))}>解除</button>}
                          </div>
                        ))}
                      </td>
                      <td>
                        {allocatable && (
                          <div className="row">
                            <button className="btn small" disabled={l.unallocated_qty <= 0} onClick={() => setCand({ line: l, replace: false })}>候補・引当</button>
                            {l.allocations.length > 0 && <button className="btn small" onClick={() => setCand({ line: l, replace: true })}>ロット変更</button>}
                          </div>
                        )}
                      </td>
                    </tr>
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
      {cand && <CandidateModal line={cand.line} replace={cand.replace} unitName={unitName(cand.line.base_unit_id)} onClose={() => setCand(null)} />}
      {printing && <PickingListModal onClose={() => setPrinting(false)} />}
      {dialog}
    </>
  );
}

/** 引当候補（ロット×保管場所）。使えない候補は理由つきでグレー表示し、選べない（D-21・D-05） */
function CandidateModal({ line, replace, unitName, onClose }: { line: Row; replace: boolean; unitName: string; onClose: () => void }) {
  const refresh = useRefresh();
  const { data, error } = useList<Row>(`/api/h01/lines/${line.sales_order_line_id}/candidates?replace=${replace ? 1 : 0}`);
  const cands: Row[] = data?.candidates ?? [];
  const need: number = data?.need_qty ?? 0;
  const key = (c: Row) => `${c.lot_id}:${c.location_id}`;
  const [qty, setQty] = useState<Record<string, string>>({});
  const [reason, setReason] = useState<Record<string, string>>({});

  // 初期の提案：使える候補を上から必要数まで（FEFO順）
  const proposal = useMemo(() => {
    const out: Record<string, string> = {};
    let left = need;
    for (const c of cands) {
      if (!c.usable || left <= 0) continue;
      const take = Math.min(c.free_qty, left);
      out[key(c)] = formatMilli(take);
      left -= take;
    }
    return out;
  }, [cands, need]);
  const value = (c: Row) => qty[key(c)] ?? proposal[key(c)] ?? '';
  const num = (v: string) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.round(n * 1000) : 0; };
  const picked = cands.filter((c) => c.usable && num(value(c)) > 0);
  const total = picked.reduce((a, c) => a + num(value(c)), 0);
  // APIへは候補順で送る。先行ロットの全保管場所を使い切ったら次も順位1（D-05・D-24）。
  const ranks = new Map<number, number>();
  const remainingLots = new Set<number>();
  for (const c of cands) {
    if (!c.usable) continue;
    if (!ranks.has(c.lot_id)) ranks.set(c.lot_id, remainingLots.size + 1);
    if (num(value(c)) < c.free_qty) remainingLots.add(c.lot_id);
  }
  const needReason = (c: Row) => ranks.get(c.lot_id) !== 1;
  const missingReason = picked.some((c) => needReason(c) && !(reason[key(c)] ?? '').trim());

  const m = useMutation({
    mutationFn: () => post('/api/h01/allocate', {
      sales_order_line_id: line.sales_order_line_id, replace,
      picks: picked.map((c) => ({ lot_id: c.lot_id, location_id: c.location_id, input_value: value(c), override_reason: needReason(c) ? reason[key(c)]?.trim() : undefined })),
    }),
    onSuccess: () => { refresh(); onClose(); },
  });

  return (
    <Modal wide title={`${replace ? '引当ロットの変更' : '引当候補'}：${line.order_no}-${line.line_no} ${line.item_name}`} onClose={onClose}>
      <p className="small">
        {line.customer_name}　出荷日 {line.ship_date}／判定日 <strong>{data?.judge_date ?? line.judge_date}</strong>
        {line.overdue && <>（出荷日を過ぎたため業務日付で判定）</>}　引当する数量 <strong>{fmtQty(need)}{unitName}</strong>
        {replace && <>　<span className="muted">（いまの引当を解除して選び直します。解除した明細は記録に残ります）</span></>}
      </p>
      <ErrorBox error={error ?? m.error} />
      <div className="table-wrap">
        <table className="table">
          <thead><tr><th>順位</th><th>ロット</th><th>保管場所</th><th>製造日</th><th>使用可能日</th><th>期限</th><th className="num">空き</th><th className="num">引当数量</th><th>理由（提案外のとき必須）</th></tr></thead>
          <tbody>
            {cands.length === 0 && <tr><td colSpan={9} className="empty">この品目で空きのある在庫はありません</td></tr>}
            {cands.map((c) => (
              <tr key={key(c)} className={c.usable ? '' : 'row-unusable'}>
                <td>{c.usable ? ranks.get(c.lot_id) : '—'}</td>
                <td><code>{c.lot_no}</code></td>
                <td>{c.location_name}{c.is_shipping_location && <Badge tone="blue">出荷待ち</Badge>}</td>
                <td>{c.made_on}</td>
                <td>{c.usable_from}</td>
                <td>{c.expiry_date ?? 'なし'}</td>
                <td className="num">{fmtQty(c.free_qty)}</td>
                <td className="num">
                  {c.usable
                    ? <input className="input small num" inputMode="decimal" value={value(c)} onChange={(e) => setQty({ ...qty, [key(c)]: e.target.value })} aria-label={`${c.lot_no} の引当数量`} />
                    : <span className="reasons">{c.reasons.map((r: Row) => r.label).join('・')}</span>}
                </td>
                <td>{c.usable && num(value(c)) > 0 && needReason(c) &&
                  <input className="input" value={reason[key(c)] ?? ''} placeholder="例：開封済みを先に出す" onChange={(e) => setReason({ ...reason, [key(c)]: e.target.value })} aria-label={`${c.lot_no} の理由`} />}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="small">選択中の合計 <strong>{formatMilli(total)}{unitName}</strong>（上限 {fmtQty(need)}{unitName}）。灰色の行は使用可否の判定を通らないので選べません（理由を入力しても越えられません）。</p>
      <div className="form-actions">
        <button className="btn" onClick={onClose}>やめる</button>
        <button className="btn primary" disabled={m.isPending || picked.length === 0 || total > need || missingReason} onClick={() => m.mutate()}>この内容で引当</button>
      </div>
    </Modal>
  );
}

/** ピッキングリスト（引当中の出荷を出荷日・得意先順に）。ブラウザ印刷（D-20） */
function PickingListModal({ onClose }: { onClose: () => void }) {
  const { data, error } = useList<Row>('/api/h02/shipments?status=allocated');
  const shipments: Row[] = (data?.shipments ?? []).slice().sort((a: Row, b: Row) => a.judge_date.localeCompare(b.judge_date) || a.customer_name.localeCompare(b.customer_name));
  return (
    <Modal wide title="ピッキングリスト" onClose={onClose}>
      <div className="row no-print">
        <button className="btn primary" disabled={!data || shipments.length === 0} onClick={() => window.print()}>印刷</button>
        <span className="muted small">引当中の出荷が対象です。出荷当日はH02で、リストのロットのラベルのQRを読み取って照合します。</span>
      </div>
      <ErrorBox error={error} />
      <div className="print-area picking-list">
        <h3>ピッキングリスト　業務日付 {data?.business_date}</h3>
        {shipments.length === 0 && <p className="muted">引当中の出荷はありません</p>}
        {shipments.map((s) => (
          <div key={s.id} className="picking-block">
            <div className="picking-head"><strong>{s.customer_name}</strong>　出荷 {s.shipment_no}　受注 {s.order_no}　出荷日 {s.order_ship_date}{s.judge_date !== s.order_ship_date && `（判定日 ${s.judge_date}）`}</div>
            <table className="table small-table">
              <thead><tr><th>□</th><th>品目</th><th>ロット</th><th>保管場所</th><th>期限</th><th className="num">数量</th></tr></thead>
              <tbody>
                {s.lines.filter((l: Row) => l.status === 'allocated').map((l: Row) => (
                  <tr key={l.id}><td>□</td><td>{l.item_name}</td><td><code>{l.lot_no}</code></td><td>{l.location_name}</td><td>{l.expiry_date ?? 'なし'}</td><td className="num">{l.qty_text}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
        ))}
      </div>
    </Modal>
  );
}
