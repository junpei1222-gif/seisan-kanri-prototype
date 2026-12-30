// T03 製造実績入力。開始・原材料ロットの投入・出来高を少ない操作で記録し、製品ロットを生成する（3.6、D-13）。詰め合わせ作業も同じ画面。
// 1画面で上から順に：ヘッダ（出来高見込み・開始）→ 原材料投入（FEFO提案・OK・ロット変更）→ 出来高（良品・不良とも単位ごと）→ 今回分を登録。
import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { DEFECT_REASONS, OVERRIDE_REASONS } from '@koume/shared';
import { formatMilli, toBaseQty, unitQtyInBase } from '@koume/domain';
import { api, del, get, post, put } from '../api';
import { Badge, ErrorBox, Modal, Note, PageHead, fmtQty, useConfirm } from '../ui';
import { itemCtx, unitsForItem, useCan, useMe, useConversions, useItems, useRefresh, useUnits, type Row } from '../hooks';
import { FloorBoard } from './FloorTop';
import { LabelModal } from './LotLabel';

export function Production() {
  const [sp] = useSearchParams();
  const can = useCan();
  const orderId = Number(sp.get('order')) || null;
  if (!orderId) {
    return (
      <div className="tablet">
        <PageHead id="T03" title="製造実績入力" />
        <Note>実績を入力する指示を選んでください（現場トップのカードからも開けます）。</Note>
        <FloorBoard pickPath={(c) => `/t03?order=${c.order_id}`} />
        {can('result.correct') && <CorrectionLookup />}
      </div>
    );
  }
  return <OrderWork key={orderId} orderId={orderId} />;
}

// 完了した指示は現場ボードに出ない。登録済みの実績を製品ラベルの番号から開く。
function CorrectionLookup() {
  const [lotNo, setLotNo] = useState('');
  const [resultId, setResultId] = useState<number | null>(null);
  const lookup = useMutation({
    mutationFn: async () => {
      const { lot } = await get(`/api/lots/by-no/${encodeURIComponent(lotNo.trim())}`);
      if (!lot.production_result_id) throw new Error('製造した製品ロットを指定してください');
      return lot.production_result_id as number;
    },
    onSuccess: setResultId,
  });
  return (
    <div className="card">
      <h3>登録済みの実績を訂正</h3>
      <ErrorBox error={lookup.error} />
      <form className="row" onSubmit={(e) => { e.preventDefault(); lookup.mutate(); }}>
        <input className="input big-input" aria-label="製品ロット番号" value={lotNo} onChange={(e) => setLotNo(e.target.value)} placeholder="製品ロット番号／QR読取" />
        <button className="btn" disabled={!lotNo.trim() || lookup.isPending}>訂正画面を開く</button>
      </form>
      {resultId && <CorrectionModal resultId={resultId} onClose={() => setResultId(null)} />}
    </div>
  );
}

// ---------------- 指示の状況（開始前・登録済み一覧・終了） ----------------

function OrderWork({ orderId }: { orderId: number }) {
  const nav = useNavigate();
  const can = useCan();
  const refresh = useRefresh();
  const { confirm, dialog } = useConfirm();
  const q = useQuery<Row>({ queryKey: ['floor', 'order', orderId], queryFn: () => get(`/api/floor/orders/${orderId}`) });
  const home = useMe().data?.screens?.includes('T01') ? '/t01' : '/t03';
  const [labelLots, setLabelLots] = useState<number[] | null>(null);
  const [correcting, setCorrecting] = useState<number | null>(null);
  const [registered, setRegistered] = useState<Row | null>(null);
  const [labelOpen, setLabelOpen] = useState(true);
  const startM = useMutation({ mutationFn: (kind: 'new' | 'continue') => post(`/api/floor/orders/${orderId}/start`, { kind }), onSuccess: () => { setRegistered(null); refresh(); } });
  const completeM = useMutation({ mutationFn: () => post(`/api/floor/orders/${orderId}/complete`), onSuccess: () => { refresh(); nav(home); } });
  const d = q.data;
  if (!d) return <div className="tablet"><PageHead id="T03" title="製造実績入力" /><ErrorBox error={q.error} /></div>;
  const o = d.order;
  if (registered) {
    // 登録直後：ラベルを表示し、「続けて次のロット」（継続）か「指示を終了」を選ぶ（3.6 項5）
    return (
      <div className="tablet">
        <PageHead id="T03" title="製造実績入力" />
        <ErrorBox error={startM.error ?? completeM.error} />
        <Note kind="ok">登録しました。製品ロット <strong>{registered.lot_no}</strong>（良品 {fmtQty(registered.good_qty)} {o.item.unit_name}、期限 {registered.expiry_date ?? 'なし'}、使用可能日 {registered.usable_from}）。含有：{registered.allergen_names.length ? registered.allergen_names.join('・') : 'なし'}</Note>
        {labelOpen && <LabelModal lotIds={[registered.lot_id]} onClose={() => setLabelOpen(false)} />}
        <div className="floor-actions">
          <button className="btn big" onClick={() => setLabelOpen(true)}>ラベル印刷</button>
          <button className="btn big primary" disabled={!can('floor.work') || startM.isPending} onClick={() => startM.mutate('continue')}>続けて次のロット</button>
          <button className="btn big" disabled={!can('floor.work') || completeM.isPending} onClick={() => confirm('この指示を終了します（完了にします）。よろしいですか？', () => completeM.mutate())}>指示を終了</button>
        </div>
        {dialog}
      </div>
    );
  }
  if (d.draft) return <DraftEditor key={d.draft.id} resultId={d.draft.id} orderId={orderId} onRegistered={(r) => { setRegistered(r); setLabelOpen(true); }} />;
  const st = d.start;
  const needT02 = st && st.blockers.some((b: Row) => b.code === 'changeover');
  return (
    <div className="tablet">
      <PageHead id="T03" title="製造実績入力"><Link className="btn" to={home}>{home === '/t01' ? '現場トップへ' : '指示一覧へ'}</Link></PageHead>
      <ErrorBox error={startM.error ?? completeM.error} />
      <OrderHeader o={o} />
      {st && (
        <div className="card">
          {st.ok ? (
            <>
              {st.changeover.required && <Note kind="ok">切替確認 OK 済み（除去：{st.changeover.removed_names.join('・') || '品目切替の確認'}）</Note>}
              <button className="btn big primary" disabled={!can('floor.work') || startM.isPending} onClick={() => startM.mutate(st.kind)}>
                {st.kind === 'new' ? '開始' : '続けて次のロット'}
              </button>
            </>
          ) : (
            <>
              {st.blockers.map((b: Row) => <Note key={b.code} kind="warn">{b.message}</Note>)}
              {needT02 && <Link className="btn big primary" to={`/t02?order=${orderId}`}>アレルゲン切替確認へ</Link>}
            </>
          )}
        </div>
      )}
      {o.status === 'in_progress' && !d.draft && d.results.length > 0 && (
        <button className="btn big" disabled={!can('floor.work') || completeM.isPending} onClick={() => confirm('この指示を終了します（完了にします）。よろしいですか？', () => completeM.mutate())}>指示を終了</button>
      )}
      <div className="card">
        <h3>登録済みの実績（{d.results.length}件）</h3>
        {d.results.length === 0 && <p className="muted">まだ登録はありません。</p>}
        <table className="table small-table"><tbody>
          {d.results.map((r: Row) => (
            <tr key={r.id}>
              <td><strong>{r.lot_no}</strong></td><td>良品 {fmtQty(r.good_qty)}</td><td>不良 {fmtQty(r.defect_qty)}</td><td>期限 {r.expiry_date ?? 'なし'}</td>
              <td>{r.revision_no > 0 ? <Badge tone="orange">訂正 {r.revision_no}回</Badge> : null}</td>
              <td className="no-print">
                <button className="btn small" onClick={() => setLabelLots([r.lot_id])}>ラベル</button>{' '}
                {can('result.correct') && <button className="btn small" onClick={() => setCorrecting(r.id)}>訂正</button>}
              </td>
            </tr>
          ))}
        </tbody></table>
      </div>
      {labelLots && <LabelModal lotIds={labelLots} onClose={() => setLabelLots(null)} />}
      {correcting && <CorrectionModal resultId={correcting} onClose={() => setCorrecting(null)} />}
      {dialog}
    </div>
  );
}

function OrderHeader({ o, expected, onExpected }: { o: Row; expected?: number | null; onExpected?: (delta: number) => void }) {
  return (
    <div className="card order-head">
      <div className="floor-card-name">{o.item.name}<small className="muted">（{o.item.code}）</small></div>
      <div className="summary">
        <div><span>計画数量</span><strong>{fmtQty(o.planned_qty)}</strong></div>
        <div><span>登録済み（良品）</span><strong>{fmtQty(o.registered_good_qty)}</strong></div>
        {expected != null && (
          <div><span>出来高見込み</span>
            <strong>
              <button className="step" aria-label="見込みを減らす" disabled={!onExpected} onClick={() => onExpected?.(-1)}>−</button>
              {fmtQty(expected)}
              <button className="step" aria-label="見込みを増やす" disabled={!onExpected} onClick={() => onExpected?.(1)}>＋</button>
            </strong>
          </div>
        )}
        <div><span>配合版</span><strong>第{o.version_no ?? o.version?.version_no ?? '—'}版</strong></div>
        <div><span>ライン</span><strong>{o.line?.name ?? '—'}</strong></div>
      </div>
      <div>{o.order_no}・製造予定日 {o.planned_date}　含有：{o.allergen_names.length ? o.allergen_names.map((n: string) => <Badge key={n} tone="red">{n}</Badge>) : 'なし'}</div>
    </div>
  );
}

// ---------------- 単位ごとの入力（ケース□＋箱□＋個□：D-09） ----------------

function CountsInput({ item, value, onChange, label }: { item: Row; value: Record<string, string>; onChange: (v: Record<string, string>) => void; label: string }) {
  const { data: items = [] } = useItems();
  const { data: units = [] } = useUnits();
  const { data: conversions = [] } = useConversions();
  const it = items.find((x) => x.id === item.id);
  const ctx = itemCtx(it, units, conversions);
  const usable = unitsForItem(it, units, conversions).sort((a, b) => (ctx ? (unitQtyInBase(ctx, b.id) ?? 0) - (unitQtyInBase(ctx, a.id) ?? 0) : 0)); // 大きい単位から（ケース→箱→個）
  let total = 0, err: string | null = null;
  if (ctx) for (const u of usable) {
    const v = value[u.code];
    if (!v) continue;
    try { total += toBaseQty(v, u.id, ctx, { purpose: 'entry' }).qty; } catch (e) { err = (e as Error).message; }
  }
  const bump = (code: string, delta: number) => { const n = Math.max(0, (Number(value[code]) || 0) + delta); onChange({ ...value, [code]: n === 0 ? '' : String(n) }); };
  return (
    <div className="counts">
      <h3>{label}</h3>
      <div className="counts-row">
        {usable.map((u) => (
          <div key={u.id} className="count-cell">
            <span>{u.name}</span>
            <div className="stepper">
              <button className="step" aria-label={`${u.name}を減らす`} onClick={() => bump(u.code, -1)}>−</button>
              <input className="input big-input" inputMode="decimal" aria-label={`${label}（${u.name}）`} value={value[u.code] ?? ''} onChange={(e) => onChange({ ...value, [u.code]: e.target.value })} placeholder="0" />
              <button className="step" aria-label={`${u.name}を増やす`} onClick={() => bump(u.code, 1)}>＋</button>
            </div>
          </div>
        ))}
      </div>
      <div className="counts-total">{err ? <span className="err-text">{err}</span> : <>＝ <strong>{formatMilli(total)}</strong> {item.unit_name}</>}</div>
    </div>
  );
}

const toStrings = (r: Record<string, number> | null | undefined): Record<string, string> => Object.fromEntries(Object.entries(r ?? {}).map(([k, v]) => [k, String(v)]));
const toNumbers = (r: Record<string, string>): Record<string, number> => Object.fromEntries(Object.entries(r).filter(([, v]) => v.trim() !== '').map(([k, v]) => [k, Number(v)]));

// ---------------- 下書き（投入・出来高・登録） ----------------

function DraftEditor({ resultId, orderId, onRegistered }: { resultId: number; orderId: number; onRegistered: (r: Row) => void }) {
  const nav = useNavigate();
  const refresh = useRefresh();
  const can = useCan();
  const { confirm, dialog } = useConfirm();
  const home = useMe().data?.screens?.includes('T01') ? '/t01' : '/t03';
  const q = useQuery<Row>({ queryKey: ['floor', 'result', resultId], queryFn: () => get(`/api/floor/results/${resultId}`) });
  const { data: units = [] } = useUnits();
  const [good, setGood] = useState<Record<string, string>>({});
  const [defect, setDefect] = useState<Record<string, string>>({});
  const [reason, setReason] = useState('');
  const [changing, setChanging] = useState<Row | null>(null);
  const loaded = useRef(false);
  const dirty = useRef(false);
  const d = q.data;
  useEffect(() => {
    if (d && !q.isFetching && !loaded.current) { loaded.current = true; setGood(toStrings(d.result.good_input)); setDefect(toStrings(d.result.defect_input)); setReason(d.result.defect_reason); }
  }, [d, q.isFetching]);
  const draftBody = () => ({ good_input: toNumbers(good), defect_input: toNumbers(defect), defect_reason: reason });
  // 遷移直前の入力も送信し、同じ実績の保存・登録・中止を入力順に処理する。
  const scope = { id: 'draft-' + resultId };
  const saveM = useMutation({ scope, mutationFn: (body: Row) => put<Row>(`/api/floor/results/${resultId}`, body) });
  useEffect(() => {
    if (!dirty.current || !d || d.stale) return;
    dirty.current = false;
    saveM.mutate(draftBody());
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [good, defect, reason]);
  const edit = <T,>(set: (v: T) => void) => (v: T) => { dirty.current = true; set(v); };

  const expectedM = useMutation({
    mutationFn: (qty: number) => put(`/api/floor/results/${resultId}`, { expected_value: formatMilli(qty), expected_unit_id: d!.order.item.base_unit_id }),
    onSuccess: () => q.refetch(),
  });
  const okM = useMutation({ onError: () => q.refetch(), mutationFn: (body: Row) => post(`/api/floor/results/${resultId}/consume`, body), onSuccess: () => { setChanging(null); q.refetch(); refresh(); } });
  const cancelM = useMutation({ mutationFn: (cid: number) => del(`/api/floor/results/${resultId}/consumptions/${cid}`), onSuccess: () => { q.refetch(); refresh(); } });
  const discardM = useMutation({ scope, mutationFn: () => post(`/api/floor/results/${resultId}/discard`), onSuccess: () => { refresh(); nav(`/t03?order=${orderId}`); } });
  const registerM = useMutation({ scope,
    mutationFn: () => post(`/api/floor/results/${resultId}/register`, {
      output: draftBody(),
      expected_reservations: [...d!.lines.flatMap((l: Row) => l.consumptions), ...d!.rework_consumptions].map(c => c.id),
    }),
    onError: () => q.refetch(),
    onSuccess: (r) => { onRegistered(r); refresh(); },
  });

  if (!d || (!loaded.current && q.isFetching)) return <div className="tablet"><PageHead id="T03" title="製造実績入力" /><ErrorBox error={q.error} /></div>;
  const o = d.order;
  const stale: boolean = d.stale;
  const accept = (lines: Row[], bom_line_id?: number) => okM.mutate({
    proposed: true, bom_line_id,
    expected_picks: lines.flatMap(l => l.proposal.picks.map((p: Row) => [l.bom_line_id, p.lot_id, p.location_id, p.qty])),
  });
  const allOk = d.lines.every((l: Row) => l.remaining_qty === 0 && l.ok_qty > 0);
  const hasGood = Object.values(toNumbers(good)).some((n) => n > 0);
  const hasDefect = Object.values(toNumbers(defect)).some((n) => n > 0);
  // D-46：詰め合わせは、実際に投入した構成品から作れる箱数までしか良品にできない（保存済みの入力で判定。登録APIでも必ず検証する）
  const sl = d.set_limit as { limit: number; limiting_item: string | null; unit_name: string } | null;
  // 自動保存の応答から換算済みの良品数だけを使う。投入予約は画面で確認したものを維持する（R4-H6）。
  const savedGood = saveM.data?.result.good_qty ?? d.result.good_qty ?? 0;
  const overSet = !!sl && savedGood > sl.limit;
  const canRegister = can('floor.work') && !stale && allOk && hasGood && !overSet && !(sl && saveM.isPending) && (!hasDefect || reason !== '') && !registerM.isPending;

  return (
    <div className="tablet">
      <PageHead id="T03" title="製造実績入力"><Link className="btn" to={home}>{home === '/t01' ? '現場トップへ' : '指示一覧へ'}</Link></PageHead>
      <ErrorBox error={okM.error ?? cancelM.error ?? registerM.error ?? discardM.error ?? expectedM.error ?? saveM.error} />
      {d.input_error && <Note kind="error">{d.input_error}。換算を確認するか、下書きを中止してください。</Note>}
      {stale && <Note kind="error">{d.stale_message}</Note>}
      <OrderHeader o={o} expected={d.result.expected_qty} onExpected={stale ? undefined : (dir) => {
        expectedM.mutate(Math.max((d.result.expected_qty ?? 0) + dir * 10_000, 1_000)); // ＋／−は10単位ずつ（基準単位の1/1000で保持：D-09）
      }} />
      <p className="muted small">開始 {d.result.started_at.slice(0, 16).replace('T', ' ')}・製造日 {d.result.business_date}（{d.result.start_kind === 'new' ? '新規開始' : '継続'}）。出来高見込みの＋／−は10単位ずつ。</p>

      <div className="card">
        <div className="row between">
          <h3>原材料の投入</h3>
          <button className="btn big primary" disabled={stale || !can('floor.work') || okM.isPending || allOk} onClick={() => accept(d.lines)}>すべて提案どおり</button>
        </div>
        {d.lines.map((l: Row) => (
          <div key={l.bom_line_id} className={`mat-row${l.remaining_qty === 0 && l.ok_qty > 0 ? ' done' : ''}`}>
            <div className="mat-name"><strong>{l.component.name}</strong><span className="muted">　予定使用量 {fmtQty(l.planned_qty)} {l.component.unit_name}</span></div>
            {l.notices.map((n: string) => <Note key={n} kind="warn">{n}</Note>)}
            {l.consumptions.map((c: Row) => (
              <div key={c.id} className="mat-lot ok">
                <span>✔ {c.lot_no}</span><span>期限 {c.expiry_date ?? 'なし'}</span><span>{c.location_name}</span><strong>{fmtQty(c.qty)} {l.component.unit_name}</strong>
                {c.fefo_rank > 1 && <Badge tone="orange">提案外：{c.override_reason}</Badge>}
                {c.status === 'reserved' && !stale && <button className="btn small" onClick={() => cancelM.mutate(c.id)}>取消</button>}
              </div>
            ))}
            {l.remaining_qty > 0 && l.proposal && (
              <div className="mat-lot proposal">
                {l.proposal.picks.length === 0 ? <span className="err-text">使えるロットの在庫がありません{l.unusable.length ? `（使えないロット：${l.unusable.map((u: Row) => `${u.lot_no}＝${u.reasons.join('・')}`).join('／')}）` : ''}</span> : (
                  <>
                    <span>提案：</span>
                    {l.proposal.picks.map((p: Row) => <span key={p.lot_id + '-' + p.location_id}>{p.lot_no}（{p.location_name}・期限 {p.expiry_date ?? 'なし'}）{fmtQty(p.qty)} </span>)}
                    {l.proposal.shortage > 0 && <span className="err-text">　不足 {fmtQty(l.proposal.shortage)}</span>}
                  </>
                )}
                <button className="btn" disabled={stale || !can('floor.work') || l.proposal.shortage > 0 || okM.isPending} onClick={() => accept([l], l.bom_line_id)}>OK</button>
                <button className="btn" disabled={stale || !can('floor.work')} onClick={() => setChanging({ line: l })}>ロット変更</button>
              </div>
            )}
          </div>
        ))}
        {d.rework_consumptions.length > 0 && (
          <div className="mat-row"><div className="mat-name"><strong>手直し品の再投入</strong></div>
            {d.rework_consumptions.map((c: Row) => <div key={c.id} className="mat-lot ok"><span>✔ {c.lot_no}</span><strong>{fmtQty(c.qty)} {o.item.unit_name}</strong>{!stale && <button className="btn small" onClick={() => cancelM.mutate(c.id)}>取消</button>}</div>)}
          </div>
        )}
        {!stale && d.rework_candidates.length > 0 && <button className="btn small" onClick={() => setChanging({ rework: true })}>手直し品を再投入する</button>}
      </div>

      {!stale && <div className="card">
        <h3>出来高</h3>
        {sl && <Note kind={overSet ? 'error' : undefined}>投入した構成品から作れる良品は <strong>{fmtQty(sl.limit)}{sl.unit_name}</strong> までです{sl.limiting_item ? `（「${sl.limiting_item}」の投入数で決まります）` : ''}。不良分は含みません。{overSet ? 'この数を超えた良品は登録できません。構成品の投入を見直すか、良品数を減らしてください。' : ''}</Note>}
        <CountsInput item={o.item} label="良品" value={good} onChange={edit(setGood)} />
        <CountsInput item={o.item} label="不良" value={defect} onChange={edit(setDefect)} />
        <label className="field"><span className="field-label">不良理由（1回の登録に1つ）</span>
          <select className="input big-input" value={reason} onChange={(e) => edit(setReason)(e.target.value)} disabled={!hasDefect}>
            <option value="">{hasDefect ? '選択してください' : '（不良なし）'}</option>
            {DEFECT_REASONS.map((r) => <option key={r} value={r}>{r}</option>)}
          </select>
        </label>
      </div>}

      <div className="floor-actions">
        <button className="btn big danger" disabled={!can('floor.work') || discardM.isPending} onClick={() => confirm('下書きを中止します（投入予約を解放します）。よろしいですか？', () => discardM.mutate())}>中止</button>
        <button className="btn big primary" disabled={!canRegister} onClick={() => registerM.mutate()}>今回分を登録</button>
      </div>
      {!stale && !canRegister && <p className="muted">登録には、すべての原材料の投入OKと、良品数の入力が要ります{hasDefect && reason === '' ? '（不良理由も選んでください）' : ''}。</p>}
      {!stale && changing && <LotChangeModal resultId={resultId} ctx={changing} units={units} pending={okM.isPending} onClose={() => setChanging(null)} onPick={(body) => okM.mutate(body)} error={okM.error} detail={d} />}
      {dialog}
    </div>
  );
}

// ---------------- ロット変更（一覧から選択／QR読取） ----------------

function LotChangeModal({ resultId, ctx, units, onClose, onPick, error, detail, pending }: { resultId: number; ctx: Row; units: Row[]; pending: boolean; onClose: () => void; onPick: (b: Row) => void; error: unknown; detail: Row }) {
  const line: Row | undefined = ctx.line;
  const cands: Row[] = line ? line.candidates : detail.rework_candidates;
  const [lotNo, setLotNo] = useState('');
  const [looked, setLooked] = useState<Row | null>(null);
  const [lookErr, setLookErr] = useState<string | null>(null);
  const [override, setOverride] = useState('');
  const [picked, setPicked] = useState<Row | null>(null);
  const [qty, setQty] = useState('');
  const baseId = line ? line.component.base_unit_id : detail.order.item.base_unit_id;
  const unitName = line ? line.component.unit_name : detail.order.item.unit_name;
  const [unitId, setUnitId] = useState<number>(baseId);
  const { data: items = [] } = useItems();
  const { data: conversions = [] } = useConversions();
  const item = items.find(it => it.id === (line?.component ?? detail.order.item).id);
  const conversion = itemCtx(item, units, conversions);
  const choices = unitsForItem(item, units, conversions);
  let preview = '';
  let invalid = false;
  if (qty.trim() && conversion) {
    try { preview = formatMilli(toBaseQty(qty.trim(), unitId, conversion, { purpose: 'entry' }).qty) + ' ' + unitName; }
    catch (e) { invalid = true; preview = (e as Error).message; }
  }
  const scan = useRef(0);
  const lookup = async () => {
    const request = ++scan.current;
    setPicked(null); setLooked(null); setLookErr(null); setOverride('');
    try {
      const data = await get(`/api/floor/results/${resultId}/lot-lookup?lot_no=${encodeURIComponent(lotNo.trim())}`);
      if (request !== scan.current) return;
      setLooked({ ...data, matches: line ? data.item_id === line.component.id : data.is_rework_item });
    } catch (e) { if (request === scan.current) setLookErr((e as Error).message); }
  };
  const rankOf = (lotId: number) => cands.find((c) => c.lot_id === lotId)?.fefo_rank ?? null;
  const target = picked ?? (looked?.usable && looked.matches
    ? cands.find((c) => c.lot_id === looked.lot_id && looked.places.some((p: Row) => p.usable && p.location_id === c.location_id))
    : null);
  const needReason = !!target && target.fefo_rank > 1;
  const submit = () => onPick({
    ...(line ? { bom_line_id: line.bom_line_id } : { bom_line_id: null }), lot_id: target!.lot_id, location_id: target!.location_id,
    ...(qty.trim() !== '' ? { input_value: qty.trim(), input_unit_id: unitId } : {}), ...(needReason ? { override_reason: override } : {}),
  });
  return (
    <Modal wide title={line ? `ロット変更：${line.component.name}` : '手直し品の再投入'} onClose={onClose}>
      <ErrorBox error={error} />
      <div className="row">
        <input className="input big-input" value={lotNo} onChange={(e) => { scan.current++; setLotNo(e.target.value); setPicked(null); setLooked(null); setLookErr(null); }} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void lookup(); } }} placeholder="QRを読み取る／ロット番号を入力" autoFocus />
        <button className="btn big" disabled={lotNo.trim() === ''} onClick={() => void lookup()}>読取</button>
      </div>
      {lookErr && <Note kind="error">{lookErr}</Note>}
      {looked && !looked.matches && <Note kind="error">{looked.lot_no}（{looked.item_name}）はこの配合明細の品目ではありません。</Note>}
      {looked && looked.matches && !looked.usable && <Note kind="error">{looked.lot_no} は使えません：{looked.reasons.join('、')}（提案外の理由を入れても越えられません）</Note>}
      {looked?.usable && looked.matches && !target && <Note kind="warn">候補が変わりました。画面を開き直してください。</Note>}
      {looked?.usable && looked.matches && target && <Note kind="ok">{looked.lot_no}（{target.location_name}・期限 {looked.expiry_date ?? 'なし'}）は使えます。{rankOf(looked.lot_id) ? `FEFOの第${rankOf(looked.lot_id)}候補` : ''}</Note>}
      <h4>使えるロット（FEFOの順）</h4>
      <table className="table"><tbody>
        {cands.length === 0 && <tr><td className="empty">使えるロットがありません</td></tr>}
        {cands.map((c) => (
          <tr key={c.lot_id + '-' + c.location_id} className={`clickable${picked && picked.lot_id === c.lot_id && picked.location_id === c.location_id ? ' selected' : ''}`} onClick={() => { scan.current++; setPicked(c); setLooked(null); setLookErr(null); setOverride(''); }}>
            <td>第{c.fefo_rank}候補</td><td><strong>{c.lot_no}</strong></td><td>期限 {c.expiry_date ?? 'なし'}</td><td>{c.location_name}</td><td className="num">{fmtQty(c.free_qty)} {unitName}</td>
          </tr>
        ))}
      </tbody></table>
      {target && (
        <div className="row">
          <label className="field"><span className="field-label">数量（空欄＝{line ? '残りの量' : '選択場所の利用可能数'}）</span><input className="input big-input" inputMode="decimal" value={qty} onChange={(e) => setQty(e.target.value)} /></label>
          <select className="input big-input" aria-label="投入単位" value={unitId} onChange={(e) => setUnitId(Number(e.target.value))}>
            {choices.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
          </select>
          <span className={invalid ? 'err-text' : 'muted'}>{preview}</span>
          {needReason && (
            <label className="field"><span className="field-label">提案外の理由（必須）</span>
              <select className="input big-input" value={override} onChange={(e) => setOverride(e.target.value)}><option value="">選択してください</option>{OVERRIDE_REASONS.map((r) => <option key={r}>{r}</option>)}</select>
            </label>
          )}
        </div>
      )}
      <div className="form-actions"><button className="btn big" onClick={onClose}>やめる</button><button className="btn big primary" disabled={pending || invalid || !target || (needReason && override === '')} onClick={submit}>このロットで投入OK</button></div>
    </Modal>
  );
}

// ---------------- 実績の訂正（製造責任者：D-13） ----------------

function CorrectionModal({ resultId, onClose }: { resultId: number; onClose: () => void }) {
  const refresh = useRefresh();
  const q = useQuery<Row>({ queryKey: ['floor', 'result', resultId], queryFn: () => get(`/api/floor/results/${resultId}`) });
  const [good, setGood] = useState<Record<string, string> | null>(null);
  const [defect, setDefect] = useState<Record<string, string> | null>(null);
  const [reason, setReason] = useState('');
  const [defectReason, setDefectReason] = useState<string | null>(null);
  const [swaps, setSwaps] = useState<Record<number, { lot_no?: string; qty?: string }>>({});
  const d = q.data;
  const inputs = d ? [...d.lines, { component: d.order.item, consumptions: d.rework_consumptions }] : [];
  const run = useMutation({
    mutationFn: async () => {
      const body: Row = { reason, expected_revision: d!.result.revision_no, good_input: toNumbers(good ?? toStrings(d!.result.good_input)), defect_input: toNumbers(defect ?? toStrings(d!.result.defect_input)), defect_reason: defectReason ?? d!.result.defect_reason, consumptions: [] };
      for (const [cid, s] of Object.entries(swaps)) {
        const c: Row = { id: Number(cid) };
        if (s.lot_no?.trim()) { const l = await get<Row>(`/api/floor/results/${resultId}/lot-lookup?lot_no=${encodeURIComponent(s.lot_no.trim())}`); c.lot_id = l.lot_id; }
        if (s.qty?.trim()) { const comp = inputs.flatMap((x: Row) => x.consumptions.map((k: Row) => ({ k, x }))).find((z: Row) => z.k.id === Number(cid)); c.input_value = s.qty.trim(); c.input_unit_id = comp?.x.component.base_unit_id; }
        body.consumptions.push(c);
      }
      return api('POST', `/api/floor/results/${resultId}/correct`, body);
    },
    onSuccess: () => { refresh(); onClose(); },
  });
  if (!d || q.isFetching) return <Modal title="実績の訂正" onClose={onClose}><ErrorBox error={q.error} /></Modal>;
  const o = d.order;
  return (
    <Modal wide title={`実績の訂正（${d.lot?.lot_no ?? ''}・訂正 ${d.result.revision_no}回）`} onClose={onClose}>
      <Note>実績とロット番号は変えずに値を書き換え、差額だけを在庫の受払に記録します。期限・アレルゲンが変わる投入ロットの差し替えと、出荷・投入・廃棄済みの数量を下回る訂正はできません。</Note>
      <ErrorBox error={run.error} />
      <p>登録時の換算結果　良品 {fmtQty(d.result.good_qty)}・不良 {fmtQty(d.result.defect_qty)} {o.item.unit_name}（変更した内訳だけ現在の換算を適用）</p>
      {d.set_limit && <Note>詰め合わせは、実際に投入した構成品から作れる <strong>{fmtQty(d.set_limit.limit)}{d.set_limit.unit_name}</strong> までしか良品にできません{d.set_limit.limiting_item ? `（「${d.set_limit.limiting_item}」の投入数で決まります）` : ''}。投入量を訂正した場合は、その後の投入量で判定します。</Note>}
      <CountsInput item={o.item} label="良品" value={good ?? toStrings(d.result.good_input)} onChange={setGood} />
      <CountsInput item={o.item} label="不良" value={defect ?? toStrings(d.result.defect_input)} onChange={setDefect} />
      <label className="field"><span className="field-label">不良理由</span>
        <select className="input" value={defectReason ?? d.result.defect_reason} onChange={(e) => setDefectReason(e.target.value)}><option value="">（なし）</option>{DEFECT_REASONS.map((r) => <option key={r}>{r}</option>)}</select>
      </label>
      <h4>投入（ロット・量の訂正）</h4>
      <table className="table small-table"><tbody>
        {inputs.flatMap((l: Row) => l.consumptions.map((c: Row) => (
          <tr key={c.id}>
            <td>{l.component.name}</td><td>{c.lot_no}</td><td className="num">{fmtQty(c.qty)} {l.component.unit_name}</td>
            <td><input className="input" placeholder="差し替え先ロット番号" value={swaps[c.id]?.lot_no ?? ''} onChange={(e) => setSwaps({ ...swaps, [c.id]: { ...swaps[c.id], lot_no: e.target.value } })} /></td>
            <td><input className="input small" placeholder="量" value={swaps[c.id]?.qty ?? ''} onChange={(e) => setSwaps({ ...swaps, [c.id]: { ...swaps[c.id], qty: e.target.value } })} /></td>
          </tr>
        )))}
      </tbody></table>
      <label className="field"><span className="field-label">訂正の理由（必須）</span><input className="input big-input" value={reason} onChange={(e) => setReason(e.target.value)} /></label>
      <div className="form-actions"><button className="btn" onClick={onClose}>やめる</button><button className="btn primary" disabled={reason.trim() === '' || run.isPending} onClick={() => run.mutate()}>訂正を記録する</button></div>
    </Modal>
  );
}
