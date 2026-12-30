// P01 生産計画ボード：需要に対して何を・いつ・どのラインで・どれだけ作るかを決める（3.5、D-10、4.4項8）。
// 上：ライン×日付のボード（カードのドラッグでライン・日付を変更）。下：品目×日付の需要表（計算の内訳。手順どおり）。
import { Fragment, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { addDays, formatMilli, toBaseQty } from '@koume/domain';
import { api, del, get, post } from '../api';
import { itemCtx, unitsForItem, useCan, useConversions, useList, useMe, useRefresh, useUnits, type Row } from '../hooks';
import { Badge, ErrorBox, Field, Modal, Note, PageHead, useConfirm, fmtQty } from '../ui';
import { useQuery } from '@tanstack/react-query';

const STATUS: Record<string, [string, 'gray' | 'green' | 'orange' | 'red' | 'blue']> = {
  planned: ['案', 'gray'], released: ['確定済み', 'blue'], in_progress: ['製造中', 'orange'], completed: ['完了', 'green'], cancelled: ['取消', 'red'],
};
const KIND_LABEL: Record<string, string> = { lot: 'ロット', order: '指示', case: '案' };

export function Plan() {
  const { data: me } = useMe();
  const T = me!.settings.business_date;
  const canPlan = useCan()('plan.write');
  const [from, setFrom] = useState(T);
  const [to, setTo] = useState(addDays(T, 6));
  const [showCancelled, setShowCancelled] = useState(false);
  const { data: p, error } = useQuery<Row>({ queryKey: ['list', `/api/plan?from=${from}&to=${to}&c=${showCancelled}`], queryFn: () => get(`/api/plan?from=${from}&to=${to}${showCancelled ? '&show_cancelled=1' : ''}`) });
  const refresh = useRefresh();
  const { confirm, dialog } = useConfirm();
  const [edit, setEdit] = useState<Row | null>(null);
  const [adding, setAdding] = useState(false);
  const [diffOf, setDiffOf] = useState<number | null>(null);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'warn' | 'error'; text: string } | null>(null);

  const gen = useMutation({ mutationFn: () => post('/api/plan/generate', { to }), onSuccess: (r) => { refresh(); setMsg({ kind: 'ok', text: `計画案を作成しました：新しい案 ${r.created.length} 件（置き換え：削除 ${r.replaced.deleted}、取消 ${r.replaced.cancelled}）。固定した案と確定済みの指示は残しました。版を選べないものは供給から除外しています。` }); } });
  const act = useMutation({
    mutationFn: ({ kind, c }: { kind: 'release' | 'unrelease' | 'delete'; c: Row }) =>
      kind === 'release' ? post(`/api/production-orders/${c.id}/release`, { expected_bom_version_id: c.bom_version_id })
        : kind === 'unrelease' ? post(`/api/production-orders/${c.id}/unrelease`) : del(`/api/production-orders/${c.id}`),
    onSuccess: (r, v) => { refresh(); setMsg({ kind: 'ok', text: v.kind === 'release' ? `${v.c.order_no} を確定しました（第${v.c.version_no}版を固定、確定回 ${r.release_no}）。` : v.kind === 'unrelease' ? `${v.c.order_no} を確定解除して案に戻しました。` : r.result === 'deleted' ? `${v.c.order_no} を削除しました。` : `${v.c.order_no} は一度確定しているため、削除せず取消にしました。` }); },
    onError: (e) => { refresh(); setMsg({ kind: 'error', text: (e as Error).message }); },
  });
  const move = useMutation({
    mutationFn: ({ id, date, lineId }: { id: number; date: string; lineId: number }) => api('PUT', `/api/production-orders/${id}`, { planned_date: date, production_line_id: lineId }),
    onSuccess: refresh, onError: (e) => setMsg({ kind: 'error', text: (e as Error).message }),
  });

  if (!p) return <><PageHead id="P01" title="生産計画ボード" />
    <label>表示期間 <input type="date" value={from} onChange={e => setFrom(e.target.value)} /> ～ <input type="date" value={to} onChange={e => setTo(e.target.value)} /></label>
    {error ? <ErrorBox error={error} /> : <div className="center-msg">計算中…</div>}</>;
  const dates: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) dates.push(d);
  const colOf = (d: string) => (d < from ? from : d > to ? to : d);
  const cards: Row[] = p.cards;
  // 仮配分だけで足りた構成品は計算本体に需要行がないため、確保の内訳だけを補う。
  const itemRows = new Map<number, Row>(p.result.items.map((ip: Row) => [ip.itemId, ip]));
  for (const lot of p.result.setLots) for (const { itemId } of lot.components) {
    if (!itemRows.has(itemId)) itemRows.set(itemId, {
      itemId, endDate: p.result.endDate, days: [], demands: [], notes: [], excludedLots: [], safetyReasons: [],
    });
  }
  const overdue = cards.filter((c) => c.estimate?.overdue);
  const beforeBiz = cards.filter((c) => c.before_business_date);

  return (
    <>
      <PageHead id="P01" title="生産計画ボード">
        {canPlan && <button className="btn" onClick={() => setAdding(true)}>案を追加</button>}
        {canPlan && <button className="btn primary" disabled={gen.isPending} onClick={() => confirm(<>対象期間 {T}〜{to} の計画案を作成します。固定していない案は置き換え（確定したことのある案は取消にして残します）、確定済みの指示と固定した案は残し、版を選べないものは供給から除外します。</>, () => gen.mutate())}>計画案を作成</button>}
      </PageHead>
      <div className="card">
        <div className="toolbar">
          <label className="check">表示期間 <input className="input" type="date" value={from} onChange={(e) => setFrom(e.target.value)} /> ～ <input className="input" type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} /></label>
          <label className="check"><input type="checkbox" checked={showCancelled} onChange={(e) => setShowCancelled(e.target.checked)} /> 取消を表示</label>
        </div>
        <p className="muted small">業務日付 {T}。計算は業務日付から対象期間の最終日（リードタイム内に間に合わない需要・セットの構成品に必要な日まで自動で延長）まで。手で追加・変更した案は「固定」になり、再作成で置き換えません。</p>
        <ErrorBox error={gen.error} />
        {msg && <Note kind={msg.kind}>{msg.text}</Note>}
        {overdue.length > 0 && <Note kind="warn">予定日超過の指示が {overdue.length} 件あります（計画担当が確定解除 → 日付を今日以降に変更 → 再確定するまで現場では開始できません）。計算では今日作るものとして、今日の有効版がある場合だけ供給に数えます。</Note>}
        {beforeBiz.length > 0 && <Note kind="warn">製造予定日が業務日付より前の案が {beforeBiz.length} 件あります。日付を直してから確定してください。</Note>}
      </div>

      <div className="card">
        <h3>ライン×日付のボード</h3>
        <div className="table-wrap">
          <table className="table plan-board">
            <thead><tr><th>ライン</th>{dates.map((d) => <th key={d}>{d.slice(5)}{d === T && <Badge tone="blue">今日</Badge>}<div className="muted small">切替 {p.daily_changeovers[d] ?? 0} 回</div></th>)}</tr></thead>
            <tbody>
              {p.lines.map((ln: Row) => (
                <tr key={ln.id}>
                  <th>{ln.name}<div className="muted small">{ln.changeover_mode === 'always' ? '常に確認' : '差分時のみ'}</div></th>
                  {dates.map((d) => (
                    <td key={d} className="plan-cell"
                      onDragOver={(e) => canPlan && e.preventDefault()}
                      onDrop={(e) => { const id = Number(e.dataTransfer.getData('text/plain')); if (canPlan && id) move.mutate({ id, date: d, lineId: ln.id }); }}>
                      {cards.filter((c) => c.production_line_id === ln.id && colOf(c.planned_date) === d).map((c) => (
                        <PlanCard key={c.id} c={c} p={p} canPlan={canPlan} onEdit={() => setEdit(c)} onDiff={() => c.bom_version_id && setDiffOf(c.bom_version_id)}
                          onAct={(kind) => kind === 'delete' ? confirm(`${c.order_no} を${c.release_no > 0 ? '取消' : '削除'}します。`, () => act.mutate({ kind, c })) : act.mutate({ kind, c })} />
                      ))}
                    </td>
                  ))}
                </tr>
              ))}
              {cards.some((c) => c.production_line_id === null) && (
                <tr><th>ライン未設定</th><td colSpan={dates.length}>{cards.filter((c) => c.production_line_id === null).map((c) => <PlanCard key={c.id} c={c} p={p} canPlan={canPlan} onEdit={() => setEdit(c)} onDiff={() => c.bom_version_id && setDiffOf(c.bom_version_id)} onAct={(kind) => act.mutate({ kind, c })} />)}</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      <h3>品目×日付の需要表（計算の内訳）</h3>
      <p className="muted small">受注は計画と出荷引当で共通の需要の並び順（D-31）で処理しています。この表は現在の入力で再作成した場合の見込みです。固定していない案は置き換えて計算します。</p>
      {[...itemRows.values()].map((ip) => <ItemSection key={ip.itemId} ip={ip} p={p} />)}
      {p.result.items.length === 0 && <Note>需要も供給（確定済みの指示）もない期間です。</Note>}

      {edit && <EditModal c={edit} onClose={() => setEdit(null)} lines={p.lines} />}
      {adding && <AddModal onClose={() => setAdding(false)} lines={p.lines} defaultDate={T} />}
      {diffOf !== null && <DiffModal versionId={diffOf} onClose={() => setDiffOf(null)} />}
      {dialog}
    </>
  );
}

function PlanCard({ c, p, canPlan, onEdit, onDiff, onAct }: { c: Row; p: Row; canPlan: boolean; onEdit: () => void; onDiff: () => void; onAct: (k: 'release' | 'unrelease' | 'delete') => void }) {
  const [st, tone] = STATUS[c.status] ?? [c.status, 'gray' as const];
  const est: Row | null = c.estimate;
  const unit = c.unit_name;
  return (
    <div className={`pcard ${c.status}`} draggable={canPlan && c.status === 'planned'} onDragStart={(e) => e.dataTransfer.setData('text/plain', String(c.id))}>
      <div className="pcard-head"><strong>{c.item_name}</strong><Badge tone={tone}>{st}</Badge>{c.is_locked && <Badge tone="blue">固定</Badge>}</div>
      <div className="small">{c.order_no}　<strong>{fmtQty(c.planned_qty)}</strong> {unit}{c.registered_qty > 0 && <>（登録済み {fmtQty(c.registered_qty)}）</>}{c.planned_minutes != null && <>　計画 {c.planned_minutes}分</>}{c.planned_date < p.from && <>　予定日 {c.planned_date}</>}</div>
      <div className="small">
        {c.version_no !== null ? <button className="link" onClick={onDiff}>第{c.version_no}版</button> : <span className="err-text">版なし</span>}
        {c.release_no > 0 && <> 確定回 {c.release_no}</>}
        {!c.allergens.determined ? <span className="err-text"> 含有未確定</span> : c.allergens.names.length > 0 ? <span title="含有アレルゲン"> ⚠{c.allergens.names.join('・')}</span> : <span className="muted"> 含有なし</span>}
      </div>
      {c.changeover?.required && <div className="small warnbox">🔁 切替確認が必要{c.changeover.removed_names.length > 0 ? `（除去：${c.changeover.removed_names.join('・')}）` : c.changeover.unknown_prev ? '（直前の含有未確定）' : '（常に確認）'}<div className="muted">直前：{c.changeover.prev_label ?? 'なし'}</div></div>}
      {est?.overdue && <div className="small warnbox">予定日超過（計画担当が日付を直して再確定するまで開始できません）</div>}
      {est?.versionChange && <div className="small warnbox">再確定で第{est.versionChange.fromNo ?? '?'}版 → 第{est.versionChange.toNo}版に変わる見込み</div>}
      {est?.excluded && <div className="small err-text">{est.excludedText}</div>}
      {c.before_business_date && <div className="small err-text">日付を直してから確定</div>}
      {c.set_info && <div className="small">成立 {fmtQty(c.set_info.formable)}／{fmtQty(c.set_info.qty)} {unit}{c.set_info.shortages.map((s: string) => <div key={s} className="err-text">{s}</div>)}</div>}
      {c.delays.map((d: Row, i: number) => <div key={i} className="small warnbox">出荷遅れの見込み（{d.from} → {d.to}）</div>)}
      {c.notes.map((n: string, i: number) => <div key={i} className="small muted">{n}</div>)}
      {c.shrinks.map((s: Row, i: number) => <div key={i} className="small muted">{s.reasons.join(' / ')}（減少数 {fmtQty(s.removedQty)}{unit}）</div>)}
      {canPlan && (
        <div className="pcard-actions">
          {c.status === 'planned' && <button className="btn small primary" onClick={() => onAct('release')}>指示確定</button>}
          {c.status === 'released' && <button className="btn small" onClick={() => onAct('unrelease')}>確定解除</button>}
          {(c.status === 'planned' || c.status === 'released') && <button className="btn small" onClick={onEdit}>編集</button>}
          {c.status === 'planned' && <button className="btn small danger" onClick={() => onAct('delete')}>削除</button>}
        </div>
      )}
    </div>
  );
}

function EditModal({ c, onClose, lines }: { c: Row; onClose: () => void; lines: Row[] }) {
  const { data: items = [] } = useList<Row[]>('/api/items');
  const { data: units = [] } = useUnits();
  const { data: conversions = [] } = useConversions();
  const refresh = useRefresh();
  const item = items.find((i) => i.id === c.item_id);
  const ok = unitsForItem(item, units, conversions);
  const base = units.find((u) => u.id === item?.base_unit_id);
  const [date, setDate] = useState(c.planned_date);
  const [lineId, setLineId] = useState<number | ''>(c.production_line_id ?? '');
  const [seq, setSeq] = useState(String(c.sequence));
  const [qty, setQty] = useState(formatMilli(c.planned_qty));
  const [unitOverride, setUnitId] = useState<number | ''>('');
  const unitId = unitOverride || base?.id || '';
  const [minutes, setMinutes] = useState(c.planned_minutes != null ? String(c.planned_minutes) : '');
  const [reason, setReason] = useState('');
  const released = c.status === 'released';
  const save = useMutation({
    mutationFn: () => {
      const body: Row = released ? {} : { planned_minutes: minutes === '' ? null : Number(minutes) };
      if (!released) { body.planned_date = date; body.production_line_id = lineId === '' ? null : lineId; body.sequence = Number(seq); }
      const ctx = itemCtx(item, units, conversions);
      if (!ctx || !unitId || !qty.trim()) throw new Error('数量と単位を入力してください');
      const cur = toBaseQty(qty, Number(unitId), ctx, { purpose: 'entry' }).qty;
      if (cur !== c.planned_qty) { body.planned_qty_value = qty.trim(); body.planned_qty_unit_id = Number(unitId); body.reason = reason; }
      return api('PUT', `/api/production-orders/${c.id}`, body);
    },
    onSuccess: () => { refresh(); onClose(); },
  });
  return (
    <Modal title={`${c.order_no} ${c.item_name} を編集`} onClose={onClose}>
      {released ? <Note>確定済み（未開始）の指示は数量だけ変更できます（理由が必要）。日付・ラインを変えるときは「確定解除」で案に戻してから変更し、再確定します。</Note>
        : <Note>ライン・日付・順番・数量を変えた案は「固定」になり、計画案の再作成で置き換えられません。日付を変えると、その日の有効版を選び直します。</Note>}
      <div className="form-grid">
        <Field label="製造予定日"><input className="input" type="date" disabled={released} value={date} onChange={(e) => setDate(e.target.value)} /></Field>
        <Field label="ライン"><select className="input" disabled={released} value={lineId} onChange={(e) => setLineId(e.target.value ? Number(e.target.value) : '')}><option value="">未設定</option>{lines.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</select></Field>
        <Field label="ライン内の順番"><input className="input small" type="number" min={0} disabled={released} value={seq} onChange={(e) => setSeq(e.target.value)} /></Field>
        <Field label="数量"><div className="row"><input className="input small" inputMode="decimal" value={qty} onChange={(e) => setQty(e.target.value)} />
          <select className="input small" value={unitId} onChange={(e) => setUnitId(e.target.value ? Number(e.target.value) : '')}>{ok.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}</select></div></Field>
        <Field label="計画作業時間（分）" hint="未入力なら時間の比較対象外"><input className="input small" inputMode="numeric" disabled={released} value={minutes} onChange={(e) => setMinutes(e.target.value)} /></Field>
        {released && <Field label="数量変更の理由（数量を変えるとき必須）" wide><input className="input" value={reason} onChange={(e) => setReason(e.target.value)} /></Field>}
      </div>
      <ErrorBox error={save.error} />
      <div className="form-actions"><button className="btn" onClick={onClose}>やめる</button><button className="btn primary" disabled={save.isPending || !base || !qty.trim()} onClick={() => save.mutate()}>保存</button></div>
    </Modal>
  );
}

function AddModal({ onClose, lines, defaultDate }: { onClose: () => void; lines: Row[]; defaultDate: string }) {
  const { data: items = [] } = useList<Row[]>('/api/items?active=1');
  const { data: units = [] } = useUnits();
  const { data: conversions = [] } = useConversions();
  const refresh = useRefresh();
  const [itemId, setItemId] = useState<number | ''>('');
  const [date, setDate] = useState(defaultDate);
  const [qty, setQty] = useState('');
  const [unitId, setUnitId] = useState<number | ''>('');
  const [lineId, setLineId] = useState<number | ''>('');
  const item = items.find((i) => i.id === itemId);
  const ok = unitsForItem(item, units, conversions);
  const save = useMutation({
    mutationFn: () => post('/api/production-orders', { item_id: itemId, planned_date: date, planned_qty_value: qty.trim(), planned_qty_unit_id: unitId, production_line_id: lineId === '' ? undefined : lineId }),
    onSuccess: () => { refresh(); onClose(); },
  });
  return (
    <Modal title="案を追加（手で追加した案は固定になります）" onClose={onClose}>
      <div className="form-grid">
        <Field label="品目 *"><select className="input" value={itemId} onChange={(e) => { const id = e.target.value ? Number(e.target.value) : ''; setItemId(id); const it = items.find((i) => i.id === id); setUnitId(it?.default_unit_id ?? ''); setLineId(it?.default_line_id ?? ''); }}>
          <option value="">選択してください</option>{items.filter((i) => i.item_type === 'product' || i.item_type === 'intermediate').map((i) => <option key={i.id} value={i.id}>{i.code} {i.name}</option>)}</select></Field>
        <Field label="製造予定日 *"><input className="input" type="date" value={date} onChange={(e) => setDate(e.target.value)} /></Field>
        <Field label="数量 *"><div className="row"><input className="input small" inputMode="decimal" value={qty} onChange={(e) => setQty(e.target.value)} />
          <select className="input small" value={unitId} onChange={(e) => setUnitId(e.target.value ? Number(e.target.value) : '')}>{ok.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}</select></div></Field>
        <Field label="ライン"><select className="input" value={lineId} onChange={(e) => setLineId(e.target.value ? Number(e.target.value) : '')}><option value="">品目の既定</option>{lines.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</select></Field>
      </div>
      <ErrorBox error={save.error} />
      <div className="form-actions"><button className="btn" onClick={onClose}>やめる</button><button className="btn primary" disabled={itemId === '' || qty.trim() === '' || unitId === '' || save.isPending} onClick={() => save.mutate()}>追加</button></div>
    </Modal>
  );
}

/** カードの配合版を押したときの「前版との差分」（閲覧専用。編集はM03のみ） */
function DiffModal({ versionId, onClose }: { versionId: number; onClose: () => void }) {
  const { data } = useQuery<Row>({ queryKey: ['version-diff', versionId], queryFn: () => get(`/api/plan/version-diff/${versionId}`) });
  const kindLabel: Record<string, string> = { changed: '変更', added: '追加', removed: '削除', unchanged: '変更なし' };
  return (
    <Modal title={`配合 第${data?.version.version_no ?? ''}版：前版との差分（閲覧専用）`} onClose={onClose} wide>
      {!data ? '読み込み中…' : !data.previous ? <Note>前の版がありません（初版）。</Note> : (
        <>
          <p className="muted small">第{data.previous.version_no}版 → 第{data.version.version_no}版（基準出来高あたりの数量。編集はM03で行います）</p>
          {data.diff.baseOutputChanged && <Note kind="warn">基準出来高が変わっています。</Note>}
          {data.diff.shelfLifeChanged && <Note kind="warn">版の期限日数が変わっています。</Note>}
          <table className="table"><thead><tr><th>原材料</th><th>区分</th><th className="num">前版</th><th className="num">この版</th></tr></thead>
            <tbody>{data.diff.lines.map((l: Row) => (
              <tr key={l.componentItemId} className={l.kind === 'unchanged' ? 'muted' : ''}>
                <td>{data.names[l.componentItemId]?.name}</td><td>{kindLabel[l.kind]}</td>
                <td className="num">{l.before ? `${fmtQty(l.before.qty)} ${data.unit_of[l.componentItemId]}` : '―'}</td><td className="num">{l.after ? `${fmtQty(l.after.qty)} ${data.unit_of[l.componentItemId]}` : '―'}</td>
              </tr>))}</tbody></table>
        </>
      )}
    </Modal>
  );
}

/** 品目ごとの需要表。日ごとの内訳と、需要ごとの割当・遅れ・条件外の在庫・理由 */
function ItemSection({ ip, p }: { ip: Row; p: Row }) {
  const item = p.items[ip.itemId];
  const unit = p.unit_of[ip.itemId];
  const q = (n: number) => (n ? fmtQty(n) : '');
  const cases: Row[] = p.result.cases.filter((c: Row) => c.itemId === ip.itemId);
  const setLots: Row[] = p.result.setLots.filter((s: Row) => s.itemId === ip.itemId);
  const holds = p.result.setLots.flatMap((s: Row) => s.components
    .filter((c: Row) => c.itemId === ip.itemId).map((c: Row) => ({ s, c })));
  const days: Row[] = ip.days.filter((d: Row) => d.safetyUsed.length || d.endingQty || d.demandQty || d.carriedInQty || d.newCaseQty || d.safetyShortQty || d.fromStockQty || d.fromOrdersQty || d.fromCasesQty);
  return (
    <details className="card" open={ip.demands.length > 0 || cases.length > 0 || holds.length > 0 || days.some(d => d.safetyUsed.length)}>
      <summary><strong>{item.name}</strong> <span className="muted">{item.code}{item.is_set ? '（詰め合わせ）' : ''}　単位：{unit}　計算の最終日 {ip.endDate}</span>
        {cases.map((c) => <Badge key={c.key} tone="orange">計画案 {c.plannedDate} {fmtQty(c.qty)}{unit}</Badge>)}
        {ip.demands.some((d: Row) => d.unfilled) && <Badge tone="red">未充足あり</Badge>}{ip.demands.some((d: Row) => d.unsatisfiable) && <Badge tone="red">条件を満たせない需要あり</Badge>}</summary>
      {holds.map(({ s, c }: Row) => <p className="small" key={s.key}>
        構成品の確保（計画のみ） {p.items[s.itemId].name} {s.label}・組み立て日 {s.assemblyDate}　
        予約 {fmtQty(c.reserved)}、仮配分 {fmtQty(c.distributed)}、派生需要 {fmtQty(c.derivedQty)}（当日割当 {fmtQty(c.derivedAssigned)}）{unit}
      </p>)}
      {ip.notes.map((n: string) => <Note key={n} kind="warn">{n}</Note>)}
      <div className="table-wrap"><table className="table small-table">
        <thead><tr><th>日付</th><th className="num">需要</th><th className="num">持ち越し入</th><th className="num">条件を満たす在庫から</th><th className="num">指示・固定案から</th><th className="num">新しい案から</th><th className="num">遅れ需要（持ち越し）</th><th className="num">条件を満たせない</th>{item.is_set && <th className="num">未充足</th>}<th className="num">新しい案（不足分・安全在庫）</th><th className="num">安全在庫の不足</th><th className="num">日末残</th><th>安全在庫に使った供給</th></tr></thead>
        <tbody>{days.map((d) => (
          <tr key={d.date}><td>{d.date}</td><td className="num">{q(d.demandQty)}</td><td className="num">{q(d.carriedInQty)}</td><td className="num">{q(d.fromStockQty)}</td><td className="num">{q(d.fromOrdersQty)}</td><td className="num">{q(d.fromCasesQty)}</td>
            <td className="num">{q(d.carriedOutQty)}</td><td className="num">{q(d.unsatisfiableQty)}</td>{item.is_set && <td className="num">{q(d.unfilledQty)}</td>}<td className="num">{q(d.newCaseQty)}</td><td className="num">{q(d.safetyShortQty)}</td><td className="num">{fmtQty(d.endingQty)}</td>
            <td className="small">{d.safetyUsed.map((u: Row) => `${KIND_LABEL[u.supplyKind]} ${u.supplyLabel} ${fmtQty(u.qty)}`).join('、')}</td></tr>))}
          {days.length === 0 && <tr><td colSpan={13} className="empty">日別の割当はありません</td></tr>}</tbody>
      </table></div>
      {ip.demands.length > 0 && (
        <table className="table small-table"><thead><tr><th>受注（明細）</th><th>得意先</th><th>出荷日 → 判定日</th><th className="num">数量</th><th>割当（供給・日）</th><th>結果</th></tr></thead>
          <tbody>{ip.demands.map((d: Row) => (
            <Fragment key={d.id}><tr>
              <td>{d.derived ? <Badge tone="blue">派生需要</Badge> : null}{d.orderNo}{d.derived ? '' : `-${d.lineNo}`}</td><td>{d.customerName ?? (d.derived ? 'セットの構成品' : '')}</td>
              <td>{d.shipDate}{d.judgeDate !== d.shipDate && <> → {d.judgeDate}</>}{d.delayed && <Badge tone="orange">元の出荷日 {d.delayed.from} → 充当日 {d.delayed.to}</Badge>}</td>
              <td className="num">{fmtQty(d.qty)}</td>
              <td className="small">{d.assigned.map((a: Row, i: number) => <div key={i}>{KIND_LABEL[a.supplyKind]} {a.supplyLabel}　{a.day}　{fmtQty(a.qty)}</div>)}</td>
              <td>{d.unsatisfiable ? <span className="err-text">{d.unsatisfiable.text}</span> : d.unfilled ? <span className="err-text">未充足 {fmtQty(d.unfilled.qty)}</span> : d.satisfiedQty >= d.qty ? <Badge tone="green">充足</Badge> : <span className="err-text">不足</span>}</td>
            </tr>
              {(d.rejected.length > 0 || d.reasons.length > 0) && <tr><td colSpan={6} className="small">
                {d.rejected.length > 0 && <div className="muted">条件外で使えない在庫：{d.rejected.map((r: Row) => `${r.supplyLabel} ${fmtQty(r.qty)}（${r.why === 'expired' ? `期限切れ ${r.expiry}` : `納品期限を満たさない・期限 ${r.expiry}`}）`).join('、')}</div>}
                {d.reasons.map((r: Row, i: number) => <div key={i} className="err-text">{r.text}</div>)}
              </td></tr>}
            </Fragment>))}</tbody></table>
      )}
      {cases.map((c) => c.delays.length > 0 || c.notes.length > 0 ? <div key={c.key} className="small warnbox">案 {c.plannedDate}：{c.delays.map((d: Row) => `出荷遅れの見込み（${d.from} → ${d.to}）`).join('、')}{c.notes.join(' / ')}</div> : null)}
      {ip.safetyReasons.map((r: Row, i: number) => <div key={i} className="small muted">安全在庫の仮の案：{r.text}</div>)}
      {setLots.length > 0 && (
        <table className="table small-table"><thead><tr><th>セットの予定ロット</th><th>組み立て日</th><th className="num">数量</th><th className="num">成立数</th><th>期限</th><th>構成品の確保（必要・予約・仮配分・当日の割当）</th></tr></thead>
          <tbody>{setLots.map((s) => (
            <tr key={s.key}><td>{s.label}</td><td>{s.assemblyDate}</td><td className="num">{fmtQty(s.qty)}</td><td className="num">{fmtQty(s.formable)}</td><td>{s.expiry ?? 'なし'}</td>
              <td className="small">{s.components.map((c: Row) => <div key={c.itemId}>{p.items[c.itemId]?.name}：{fmtQty(c.need)}・{fmtQty(c.reserved)}・{fmtQty(c.distributed)}・{fmtQty(c.derivedAssigned)}／派生需要 {fmtQty(c.derivedQty)}</div>)}{s.shortages.map((x: Row, i: number) => <div key={i} className="err-text">{x.text}</div>)}</td></tr>))}</tbody></table>
      )}
      {ip.excludedLots.length > 0 && <p className="small muted">使えないため供給に数えていない在庫：{ip.excludedLots.map((l: Row) => `${l.lotNo} ${fmtQty(l.qty)}（${l.reasons.join('・')}）`).join('、')}</p>}
    </details>
  );
}
