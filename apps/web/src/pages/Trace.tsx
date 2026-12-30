// I04 ロットトレース（設計 3.7、4.4項7、D-21・D-25）。原材料ロット ⇔ 製品ロットを双方向にたどる。
// 数え方・経路の規則はサーバ（trace-service／domain の trace.ts）。画面は表示と操作だけ。
import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useMutation } from '@tanstack/react-query';
import { get, post } from '../api';
import { useCan, useList, useRefresh, type Row } from '../hooks';
import { Badge, ErrorBox, Field, Modal, Note, PageHead, downloadCsv, fmtExpiry, fmtQty } from '../ui';

const STATUS_LABEL: Record<string, string> = { available: '利用可', hold: '保留', disposed: '廃棄済み' };
const STATUS_TONE: Record<string, 'green' | 'orange' | 'gray'> = { available: 'green', hold: 'orange', disposed: 'gray' };
const ORIGIN_LABEL: Record<string, string> = { received: '入荷', produced: '製造', opening: '期首' };

const qty = (milli: number, unit: string) => `${fmtQty(milli)} ${unit}`;

function LotLabel({ lot }: { lot: Row }) {
  return <><strong>{lot.item_name}</strong>　<code>{lot.lot_no}</code><Badge tone={STATUS_TONE[lot.status] ?? 'gray'}>{STATUS_LABEL[lot.status] ?? lot.status}</Badge></>;
}

function resultText(r: Row | null | undefined): string {
  if (!r) return '';
  return `実績 ${r.order_no}（製造日 ${r.business_date}・${r.line_name ?? 'ライン未設定'}・作業者 ${r.worker_name ?? '—'}${r.bom_version_no ? `・配合 第${r.bom_version_no}版` : ''}）`;
}

// ---------- 木 ----------

function ForwardNode({ node, via, selected, onSelect }: { node: Row; via?: Row; selected: number | null; onSelect: (n: Row) => void }) {
  const lot = node.lot;
  return (
    <li>
      {via && <div className="trace-via muted small">↳ {resultText(via.result)}　投入 {qty(via.qty, node.upstream_unit ?? '')}</div>}
      <div className={`trace-node${selected === lot.lot_id ? ' selected' : ''}`} onClick={() => onSelect(node)} role="button" tabIndex={0} onKeyDown={(e) => { if (e.key === 'Enter') onSelect(node); }}>
        <LotLabel lot={lot} />　<span className="muted small">残 {qty(lot.stock_qty, lot.unit_name)}{lot.allocated_qty > 0 && `（うち引当中 ${qty(lot.allocated_qty, lot.unit_name)}）`}</span>
        {node.already_shown && <Badge>上で展開済み</Badge>}
        {node.cycle && <Badge tone="red">循環</Badge>}
      </div>
      {node.shipments.length > 0 && (
        <ul className="trace-ship">
          {node.shipments.map((s: Row) => <li key={s.id}>出荷 → <strong>{s.customerName}</strong>　{qty(s.qty, s.unitName)}　{s.shipDate}　<span className="muted small">{s.shipmentNo}・{s.orderNo}</span></li>)}
        </ul>
      )}
      {node.children.length > 0 && (
        <ul className="trace-tree">
          {node.children.map((c: Row) => <ForwardNode key={`${c.via.result?.result_id}-${c.node.lot.lot_id}`} node={{ ...c.node, upstream_unit: lot.unit_name }} via={c.via} selected={selected} onSelect={onSelect} />)}
        </ul>
      )}
    </li>
  );
}

function BackwardNode({ node, via, selected, onSelect }: { node: Row; via?: Row; selected: number | null; onSelect: (n: Row) => void }) {
  const lot = node.lot;
  const r = node.result;
  return (
    <li>
      {via && <div className="trace-via muted small">↳ 投入 {qty(via.qty, lot.unit_name)}</div>}
      <div className={`trace-node${selected === lot.lot_id ? ' selected' : ''}`} onClick={() => onSelect(node)} role="button" tabIndex={0} onKeyDown={(e) => { if (e.key === 'Enter') onSelect(node); }}>
        <LotLabel lot={lot} />　<span className="muted small">{ORIGIN_LABEL[lot.origin] ?? lot.origin}・期限 {fmtExpiry(lot)}
          {lot.origin !== 'produced' && lot.supplier_name && `・仕入先 ${lot.supplier_name}・仕入先ロット ${lot.supplier_lot_no ?? '—'}`}</span>
        {node.already_shown && <Badge>上で展開済み</Badge>}
        {node.cycle && <Badge tone="red">循環</Badge>}
      </div>
      {r && (
        <div className="trace-result small">
          {resultText(r)}　良品 {qty(r.good_qty, lot.unit_name)}{r.revision_no > 0 && `（訂正 ${r.revision_no}回）`}
          <div>
            直前の切替確認：{r.changeover
              ? <>{r.changeover.result === 'ok' ? <Badge tone="green">OK</Badge> : <Badge tone="red">NG</Badge>}　{r.changeover.performed_at.slice(0, 16).replace('T', ' ')}　実施 {r.changeover.performed_by_name}・確認 {r.changeover.confirmed_by_name}
                {r.changeover.removed_allergen_names.length > 0 && `・除去対象 ${r.changeover.removed_allergen_names.join('・')}`}</>
              : <span className="muted">なし（確認が不要だった実績）</span>}
          </div>
        </div>
      )}
      {node.children.length > 0 && (
        <ul className="trace-tree">
          {node.children.map((c: Row) => <BackwardNode key={`${c.via.result?.result_id}-${c.node.lot.lot_id}`} node={c.node} via={c.via} selected={selected} onSelect={onSelect} />)}
        </ul>
      )}
    </li>
  );
}

// ---------- 表 ----------

interface FlatRow { depth: number; kind: 'lot' | 'ship'; lot: Row; inputUnit?: string; via?: Row; ship?: Row; shown: boolean; result?: Row | null }

function flatten(node: Row, forward: boolean, depth = 0, via?: Row, out: FlatRow[] = [], parentUnit?: string): FlatRow[] {
  out.push({ depth, kind: 'lot', lot: node.lot, inputUnit: forward ? parentUnit : node.lot.unit_name, via, shown: !node.already_shown, result: forward ? via?.result : node.result });
  if (forward) for (const s of node.shipments) out.push({ depth: depth + 1, kind: 'ship', lot: node.lot, ship: s, shown: true });
  for (const c of node.children) flatten(c.node, forward, depth + 1, c.via, out, node.lot.unit_name);
  return out;
}

function TraceTable({ root, forward, onSelect }: { root: Row; forward: boolean; onSelect: (n: Row) => void }) {
  const rows = flatten(root, forward);
  const csvRows = rows.map((r) => r.kind === 'ship'
    ? [r.depth, '出荷', r.lot.item_name, r.lot.lot_no, '', '', `${r.ship!.customerName} ${r.ship!.shipDate} ${r.ship!.shipmentNo}`, fmtQty(r.ship!.qty), r.ship!.unitName]
    : [r.depth, forward ? 'ロット' : 'ロット（投入元）', r.lot.item_name, r.lot.lot_no, r.result ? r.result.order_no : '', r.result?.business_date ?? '', r.lot.supplier_name ? `${r.lot.supplier_name} / ${r.lot.supplier_lot_no ?? ''}` : '', r.via ? fmtQty(r.via.qty) : '', r.inputUnit ?? '']);
  return (
    <div className="table-wrap">
      <div className="table-tools no-print">
        <span className="muted">{rows.length} 行</span>
        <button className="btn small" onClick={() => downloadCsv(forward ? 'trace-forward.csv' : 'trace-backward.csv', ['段', '種別', '品目', 'ロット番号', '製造実績', '製造日', forward ? '出荷先・伝票／仕入先・仕入先ロット' : '仕入先・仕入先ロット', '数量', '単位'], csvRows)}>CSV出力</button>
      </div>
      <table className="table small-table">
        <thead><tr><th>段</th><th>種別</th><th>品目・ロット</th><th>状態</th><th>製造実績</th><th>{forward ? '出荷先・伝票' : '仕入先・期限'}</th><th className="num">数量</th></tr></thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i} className={r.kind === 'lot' ? 'clickable' : ''} onClick={r.kind === 'lot' ? () => onSelect({ lot: r.lot }) : undefined}>
              <td>{r.depth}</td>
              <td>{r.kind === 'ship' ? '出荷' : forward ? 'ロット' : '投入元'}</td>
              <td style={{ paddingLeft: `${0.5 + r.depth * 0.8}rem` }}>{r.kind === 'ship' ? '' : <>{r.lot.item_name}　<code>{r.lot.lot_no}</code>{!r.shown && <Badge>展開済み</Badge>}</>}</td>
              <td>{r.kind === 'lot' && <Badge tone={STATUS_TONE[r.lot.status] ?? 'gray'}>{STATUS_LABEL[r.lot.status] ?? r.lot.status}</Badge>}</td>
              <td>{r.kind === 'lot' && r.result ? `${r.result.order_no}（${r.result.business_date}・${r.result.line_name ?? ''}）` : ''}</td>
              <td>{r.kind === 'ship' ? `${r.ship!.customerName}　${r.ship!.shipDate}　${r.ship!.shipmentNo}` : (!forward && r.lot.supplier_name ? `${r.lot.supplier_name}／${r.lot.supplier_lot_no ?? ''}／期限 ${fmtExpiry(r.lot)}` : '')}</td>
              <td className="num">{r.kind === 'ship' ? qty(r.ship!.qty, r.ship!.unitName) : r.via ? qty(r.via.qty, r.inputUnit ?? '') : ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ---------- 影響範囲 ----------

function ImpactPanel({ lot, impact }: { lot: Row; impact: Row }) {
  const can = useCan();
  const refresh = useRefresh();
  const [holdOpen, setHoldOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [done, setDone] = useState<Row | null>(null);
  const hold = useMutation({
    mutationFn: () => post<Row>(`/api/trace/lots/${lot.lot_id}/hold-related`, { reason }),
    onSuccess: (r) => { setDone(r); setHoldOpen(false); setReason(''); refresh(); },
  });
  const byCustomer: Row[] = impact.by_customer;
  const shipments: Row[] = impact.shipments;
  const remaining: Row[] = impact.remaining_lots;
  const holdableCount = impact.holdable_lot_ids.length;
  const exportCsv = () => downloadCsv(`impact-${lot.lot_no}.csv`, ['区分', '出荷先', '品目', 'ロット番号', '伝票', '出荷日', '数量', '単位', '明細数', 'うち引当中', 'うち投入予約'], [
    ...byCustomer.flatMap((c) => c.items.map((i: Row) => ['出荷先別合計', c.customerName, i.itemName, '', '', '', fmtQty(i.qty), i.unitName, i.lines, '', ''])),
    ...shipments.map((s) => ['出荷済み', s.customerName, s.itemName, s.lotNo, s.shipmentNo, s.shipDate, fmtQty(s.qty), s.unitName, '', '', '']),
    ...remaining.map((l) => ['未出荷の残在庫', '', l.item_name, l.lot_no, '', '', fmtQty(l.stock_qty), l.unit_name, '', fmtQty(l.allocated_qty), fmtQty(l.reserved_qty)]),
  ]);
  return (
    <div className="card print-area" id="impact">
      <div className="row between">
        <h3>影響範囲一覧（起点：{lot.item_name} <code>{lot.lot_no}</code>）</h3>
        <div className="row no-print">
          <button className="btn small" onClick={exportCsv}>CSV出力</button>
          <button className="btn small" onClick={() => window.print()}>印刷</button>
          {can('lot.hold') && <button className="btn small danger" disabled={holdableCount === 0} onClick={() => setHoldOpen(true)}>関係ロットを一括保留（{holdableCount}件）</button>}
        </div>
      </div>
      <p className="muted small">出荷先の数量は出荷済みの明細だけを1回ずつ数えています。引当中は「未出荷の残在庫」に含め、取消済み・解除済みの明細は数えません（D-25）。</p>
      {done && (
        <Note kind="ok">
          {done.held_count}件のロットを保留にしました。引当 {done.released_allocations}件・投入予約 {done.released_reservations}件を自動で解除しました。
          <ul className="plain">{done.held.map((h: Row) => (
            <li key={h.lot_id}>{h.item_name} <code>{h.lot_no}</code>：引当解除 {h.released_allocations}件・投入予約解除 {h.released_reservations}件
              {h.order_lines.length > 0 && <>　要再引当：{h.order_lines.map((o: Row) => `${o.order_no} 明細${o.line_no}`).join('、')}</>}</li>
          ))}</ul>
        </Note>
      )}
      <h4>出荷先別の数量</h4>
      {byCustomer.length === 0 ? <p className="muted">出荷済みの出荷先はありません</p> : (
        <table className="table small-table">
          <thead><tr><th>出荷先</th><th>品目</th><th className="num">数量</th><th className="num">明細数</th></tr></thead>
          <tbody>{byCustomer.map((c) => c.items.map((it: Row, i: number) => (
            <tr key={`${c.customerId}-${it.itemId}`}>{i === 0 ? <td rowSpan={c.items.length}><strong>{c.customerName}</strong></td> : null}<td>{it.itemName}</td><td className="num">{qty(it.qty, it.unitName)}</td><td className="num">{it.lines}</td></tr>
          )))}</tbody>
        </table>
      )}
      <h4>出荷明細</h4>
      {shipments.length === 0 ? <p className="muted">なし</p> : (
        <table className="table small-table">
          <thead><tr><th>出荷日</th><th>出荷先</th><th>品目・ロット</th><th>伝票</th><th>受注</th><th className="num">数量</th></tr></thead>
          <tbody>{shipments.map((s) => <tr key={s.id}><td>{s.shipDate}</td><td>{s.customerName}</td><td>{s.itemName}　<code>{s.lotNo}</code></td><td>{s.shipmentNo}</td><td>{s.orderNo}</td><td className="num">{qty(s.qty, s.unitName)}</td></tr>)}</tbody>
        </table>
      )}
      <h4>未出荷の残在庫（関係ロット）</h4>
      {remaining.length === 0 ? <p className="muted">未出荷の残在庫はありません</p> : (
        <table className="table small-table">
          <thead><tr><th>品目・ロット</th><th>状態</th><th className="num">残在庫</th><th className="num">うち引当中</th><th className="num">うち投入予約</th></tr></thead>
          <tbody>{remaining.map((l) => (
            <tr key={l.lot_id}><td>{l.item_name}　<code>{l.lot_no}</code></td><td><Badge tone={STATUS_TONE[l.status] ?? 'gray'}>{STATUS_LABEL[l.status]}</Badge></td>
              <td className="num">{qty(l.stock_qty, l.unit_name)}</td><td className="num">{qty(l.allocated_qty, l.unit_name)}</td><td className="num">{qty(l.reserved_qty, l.unit_name)}</td></tr>
          ))}</tbody>
        </table>
      )}
      {holdOpen && (
        <Modal title="関係ロットを一括保留" onClose={() => setHoldOpen(false)}>
          <Note kind="warn">次の{holdableCount}件を保留にします。保留と同時に、これらのロットの出荷引当・投入予約を自動で解除し、該当の受注明細を「要再引当」にします。</Note>
          <ul className="plain">{remaining.filter((l) => l.holdable).map((l) => <li key={l.lot_id}>{l.item_name} <code>{l.lot_no}</code>　残 {qty(l.stock_qty, l.unit_name)}</li>)}</ul>
          <Field label="保留の理由（必須）"><input className="input" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="例：異物混入の疑い" /></Field>
          <ErrorBox error={hold.error} />
          <div className="form-actions"><button className="btn" onClick={() => setHoldOpen(false)}>やめる</button>
            <button className="btn primary" disabled={!reason.trim() || hold.isPending} onClick={() => hold.mutate()}>保留にする</button></div>
        </Modal>
      )}
    </div>
  );
}

// ---------- 画面 ----------

export function Trace() {
  const [params, setParams] = useSearchParams();
  const lotId = params.get('lot');
  const [q, setQ] = useState('');
  const [candidates, setCandidates] = useState<Row[] | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [direction, setDirection] = useState<'forward' | 'backward'>('forward');
  const [view, setView] = useState<'tree' | 'table'>('tree');
  const [selected, setSelected] = useState<number | null>(null);
  const { data, error } = useList<Row>(`/api/trace/lots/${lotId}`, !!lotId);

  const search = async () => {
    setSearchError(null); setCandidates(null);
    try {
      const r = await get<Row>(`/api/trace/search?q=${encodeURIComponent(q.trim())}`);
      if (r.exact_lot_id) { setParams({ lot: String(r.exact_lot_id) }); setSelected(null); return; }
      if (r.lots.length === 1) { setParams({ lot: String(r.lots[0].lot_id) }); setSelected(null); return; }
      setCandidates(r.lots);
      if (r.lots.length === 0) setSearchError(`「${q}」に当てはまるロットがありません`);
    } catch (e) { setSearchError((e as Error).message); }
  };
  const open = (id: number) => { setParams({ lot: String(id) }); setSelected(null); setCandidates(null); };
  const root = data && (direction === 'forward' ? data.forward.tree : data.backward.tree);

  const findLot = (node: Row): Row | undefined => {
    if (node.lot.lot_id === selected) return node;
    for (const edge of node.children) {
      const hit = findLot(edge.node);
      if (hit) return hit;
    }
  };
  const detail = root && selected !== null ? findLot(root) : undefined;
  const select = (node: Row) => setSelected(node.lot.lot_id);

  return (
    <>
      <PageHead id="I04" title="ロットトレース" />
      <div className="card no-print">
        <div className="toolbar">
          <input className="input" style={{ minWidth: '18rem' }} value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && q.trim()) void search(); }}
            placeholder="ロット番号（QR読取も可）または仕入先ロット番号" aria-label="ロット番号" autoFocus />
          <button className="btn primary" disabled={!q.trim()} onClick={() => void search()}>追跡する</button>
        </div>
        {searchError && <Note kind="warn">{searchError}</Note>}
        {candidates && candidates.length > 0 && (
          <table className="table small-table">
            <thead><tr><th>ロット番号</th><th>品目</th><th>区分</th><th>期限</th><th>状態</th><th></th></tr></thead>
            <tbody>{candidates.map((l) => <tr key={l.lot_id}><td><code>{l.lot_no}</code></td><td>{l.item_name}</td><td>{ORIGIN_LABEL[l.origin]}</td><td>{fmtExpiry(l)}</td><td>{STATUS_LABEL[l.status]}</td><td><button className="btn small" onClick={() => open(l.lot_id)}>追跡</button></td></tr>)}</tbody>
          </table>
        )}
      </div>
      {!lotId && <Note>ロット番号を入力するかQRを読み取ると、そのロットを使った製品と出荷先（順方向）、そのロットの材料（逆方向）をたどれます。</Note>}
      <ErrorBox error={error} />
      {data && (
        <>
          <div className="card">
            <div className="row between">
              <div><LotLabel lot={data.lot} />　<span className="muted small">{ORIGIN_LABEL[data.lot.origin]}・製造日／入荷日 {data.lot.made_on}・期限 {fmtExpiry(data.lot)}・残 {qty(data.lot.stock_qty, data.lot.unit_name)}
                {data.lot.supplier_name && `・仕入先 ${data.lot.supplier_name}（${data.lot.supplier_lot_no ?? '—'}）`}</span></div>
            </div>
            {data.lot.status === 'hold' && <p className="muted small">保留の理由：{data.lot.hold_reason}</p>}
          </div>
          <div className="row between no-print">
            <div className="tabs" role="tablist">
              <button role="tab" className={direction === 'forward' ? 'active' : ''} onClick={() => { setDirection('forward'); setSelected(null); }}>順方向（原材料 → 製品 → 出荷先）</button>
              <button role="tab" className={direction === 'backward' ? 'active' : ''} onClick={() => { setDirection('backward'); setSelected(null); }}>逆方向（製品 → 原材料）</button>
            </div>
            <div className="tabs" role="tablist">
              <button role="tab" className={view === 'tree' ? 'active' : ''} onClick={() => setView('tree')}>ツリー</button>
              <button role="tab" className={view === 'table' ? 'active' : ''} onClick={() => setView('table')}>表</button>
            </div>
          </div>
          <div className="trace-layout">
            <div className="card trace-main">
              {view === 'tree' ? (
                <ul className="trace-tree root">
                  {direction === 'forward'
                    ? <ForwardNode node={{ ...root, upstream_unit: '' }} selected={selected} onSelect={select} />
                    : <BackwardNode node={root} selected={selected} onSelect={select} />}
                </ul>
              ) : <TraceTable root={root} forward={direction === 'forward'} onSelect={select} />}
              {direction === 'forward' && root.children.length === 0 && <p className="muted">このロットを使った製造実績はまだありません（登録済みの実績と払出し済みの投入だけをたどります）。</p>}
              {direction === 'backward' && root.children.length === 0 && <p className="muted">このロットの材料は記録されていません（入荷・期首のロット、または投入が払出し済みになっていない実績です）。</p>}
            </div>
            {detail && (
              <aside className="card trace-detail no-print">
                <h4>{detail.lot.item_name}　<code>{detail.lot.lot_no}</code></h4>
                <dl className="kv">
                  <dt>状態</dt><dd>{STATUS_LABEL[detail.lot.status]}{detail.lot.hold_reason && `（${detail.lot.hold_reason}）`}</dd>
                  <dt>区分</dt><dd>{ORIGIN_LABEL[detail.lot.origin]}</dd>
                  <dt>製造日／入荷日</dt><dd>{detail.lot.made_on}</dd>
                  <dt>期限</dt><dd>{fmtExpiry(detail.lot)}</dd>
                  <dt>残在庫</dt><dd>{qty(detail.lot.stock_qty, detail.lot.unit_name)}（引当中 {fmtQty(detail.lot.allocated_qty)}・投入予約 {fmtQty(detail.lot.reserved_qty)}）</dd>
                  {detail.lot.supplier_name && <><dt>仕入先</dt><dd>{detail.lot.supplier_name}</dd><dt>仕入先ロット</dt><dd>{detail.lot.supplier_lot_no ?? '—'}</dd></>}
                </dl>
                {detail.lot.lot_id !== data.lot.lot_id
                  ? <button className="btn primary small" onClick={() => open(detail.lot.lot_id)}>このロットを起点に追う</button>
                  : <p className="muted small">いまの起点です</p>}
              </aside>
            )}
          </div>
          {direction === 'forward' && <ImpactPanel key={lotId} lot={data.lot} impact={data.forward.impact} />}
        </>
      )}
    </>
  );
}
