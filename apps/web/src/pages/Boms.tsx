// M03 配合（BOM）・版管理（D-07、D-22）
import { AllergenView } from './AllergenView';
import { useEffect, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { BOM_STATUS_LABELS } from '@koume/shared';
import { resolveToBase, formatMilli, toBaseQty, UnitError } from '@koume/domain';
import { del, post, put } from '../api';
import { itemCtx, useCan, useConversions, useItems, useList, useRefresh, useUnits, useMe, type Row } from '../hooks';
import { Badge, DataTable, ErrorBox, Field, Modal, Note, PageHead, SearchBox, fmtQty, useConfirm } from '../ui';

const STATUS_TONE = { draft: 'blue', active: 'green', retired: 'gray' } as const;
const period = (v: Row) => (v.effective_from ? `${v.effective_from}〜${v.effective_to ?? ''}` : '（未設定）');

export function Boms() {
  const { data: products = [] } = useList<Row[]>('/api/bom-products');
  const [q, setQ] = useState('');
  const [productId, setProductId] = useState<number | null>(null);
  const [versionId, setVersionId] = useState<number | null>(null);
  const prod = products.find((p) => p.id === productId);
  const list = products.filter((p) => !q || p.code.includes(q) || p.name.includes(q));
  return (
    <>
      <PageHead id="M03" title="配合（BOM）・版管理" />
      <p className="muted small">配合は「版」で管理します。有効にした版の内容は変更できず、改定は新しい版を作ります。版は製造予定日で選ばれます（D-07）。</p>
      <div className="split">
        <div className="card list-pane">
          <SearchBox value={q} onChange={setQ} />
          <ul className="select-list">
            {list.map((p) => (
              <li key={p.id} className={p.id === productId ? 'active' : ''} onClick={() => { setProductId(p.id); setVersionId(null); }}>
                <div><code>{p.code}</code> {p.name} {p.is_set && <Badge tone="blue">詰め合わせ</Badge>}</div>
                <div className="muted small">{p.current_version_no ? `現在：第${p.current_version_no}版` : '有効な版なし'}　全{p.versions.length}版{p.versions.some((v: Row) => v.status === 'draft') && ' ／下書きあり'}</div>
              </li>
            ))}
          </ul>
        </div>
        <div className="detail-pane">
          {!prod ? <Note>左の一覧から製品（または中間品）を選んでください。</Note> : <ProductVersions prod={prod} versionId={versionId} setVersionId={setVersionId} />}
        </div>
      </div>
    </>
  );
}

function ProductVersions({ prod, versionId, setVersionId }: { prod: Row; versionId: number | null; setVersionId: (id: number | null) => void }) {
  const canEdit = useCan()('bom.edit');
  const refresh = useRefresh();
  const create = useMutation({
    mutationFn: (copyFrom: number | null) => post('/api/boms', { product_item_id: prod.id, copy_from_version_id: copyFrom }),
    onSuccess: (r: Row) => { setVersionId(r.version.id); refresh(); },
  });
  const latest = [...prod.versions].sort((a: Row, b: Row) => b.version_no - a.version_no)[0];
  return (
    <>
      <div className="card">
        <div className="row between">
          <h3>{prod.name} の版一覧</h3>
          {canEdit && (
            <div className="row">
              {latest && <button className="btn" disabled={create.isPending} onClick={() => create.mutate(latest.id)}>第{latest.version_no}版をコピーして新しい版を作る</button>}
              {!latest && <button className="btn" onClick={() => create.mutate(null)}>最初の版を作る</button>}
            </div>
          )}
        </div>
        <ErrorBox error={create.error} />
        <DataTable rows={[...prod.versions].sort((a: Row, b: Row) => b.version_no - a.version_no)} onRowClick={(v) => setVersionId(v.id)} rowClass={(v) => (v.id === versionId ? 'selected' : undefined)} empty="まだ版がありません" cols={[
          { key: 'version_no', label: '版', render: (v) => `第${v.version_no}版` },
          { key: 'status', label: '状態', render: (v) => <Badge tone={STATUS_TONE[v.status as keyof typeof STATUS_TONE]}>{BOM_STATUS_LABELS[v.status as keyof typeof BOM_STATUS_LABELS]}</Badge> },
          { key: 'period', label: '適用期間', render: period },
        ]} />
      </div>
      {versionId && <VersionDetail key={versionId} id={versionId} prod={prod} onGone={() => setVersionId(null)} />}
    </>
  );
}

interface LineForm { saved_qty?: number; component_item_id: number; input_value: string; input_unit_id: number; loss_rate_permille: number; note: string }

function VersionDetail({ id, prod, onGone }: { id: number; prod: Row; onGone: () => void }) {
  const { data: d, isLoading } = useList<Row>(`/api/boms/${id}`);
  const { data: items = [] } = useItems();
  const { data: units = [] } = useUnits();
  const { data: convs = [] } = useConversions();
  const { data: me } = useMe();
  const can = useCan();
  const refresh = useRefresh();
  const { confirm, dialog } = useConfirm();
  const [form, setForm] = useState<{ base_output_value: string; base_output_unit_id: number; shelf_life_days: string; change_reason: string; lines: LineForm[] } | null>(null);
  const [dirty, setDirty] = useState(false);
  const [dlg, setDlg] = useState<'activate' | 'end' | 'retire' | null>(null);
  const [showDiff, setShowDiff] = useState(true);

  useEffect(() => {
    if (!d) return;
    const v = d.version;
    setForm({
      base_output_value: formatMilli(v.base_output_qty), base_output_unit_id: d.product.base_unit_id, shelf_life_days: v.shelf_life_days == null ? '' : String(v.shelf_life_days), change_reason: v.change_reason,
      lines: d.lines.map((l: Row) => ({ saved_qty: l.qty, component_item_id: l.component_item_id, input_value: formatMilli(l.input_qty ?? l.qty), input_unit_id: l.input_unit_id ?? items.find((i) => i.id === l.component_item_id)?.base_unit_id, loss_rate_permille: l.loss_rate_permille, note: l.note })),
    });
    setDirty(false);
  }, [d, items.length]);

  const editable = d?.version.status === 'draft' && can('bom.edit');
  const save = useMutation({
    mutationFn: () => put(`/api/boms/${id}`, { ...form!, shelf_life_days: form!.shelf_life_days === '' ? null : Number(form!.shelf_life_days) }),
    onSuccess: async () => { await refresh(); setDirty(false); },
  });
  const remove = useMutation({ mutationFn: () => del(`/api/boms/${id}`), onSuccess: () => { onGone(); refresh(); } });

  if (isLoading || !d || !form) return <p className="muted">読み込み中…</p>;
  const v = d.version;
  const name = (cid: number) => items.find((i) => i.id === cid)?.name ?? String(cid);
  const uname = (uid: number) => units.find((u) => u.id === uid)?.name ?? '';
  const setLine = (i: number, patch: Partial<LineForm>) => { setForm({ ...form, lines: form.lines.map((l, j) => (j === i ? { ...l, ...patch } : l)) }); setDirty(true); };
  const setHdr = (patch: Partial<typeof form>) => { setForm({ ...form, ...patch }); setDirty(true); };
  const candidates = items.filter((i) => i.is_active && i.id !== d.product.id && (i.item_type !== 'product' || d.product.is_set) && !i.is_set);
  const unusedCandidates = candidates.filter((i) => !form.lines.some((l) => l.component_item_id === i.id));

  // 入力値の換算プレビュー（保存時はサーバが同じ domain の関数で換算する）
  const preview = (l: LineForm) => {
    const it = items.find((i) => i.id === l.component_item_id);
    const ctx = itemCtx(it, units, convs);
    if (!ctx) return '';
    if (!dirty && l.saved_qty != null) return `${formatMilli(l.saved_qty)} ${uname(ctx.baseUnitId)}`;
    try { const r = toBaseQty(l.input_value, l.input_unit_id, ctx, { purpose: 'entry', integerOnly: false }); return `${formatMilli(r.qty)} ${uname(ctx.baseUnitId)}`; }
    catch (e) { return e instanceof UnitError ? `⚠ ${e.message}` : '⚠ 数値が正しくありません'; }
  };
  const unitOptions = (itemId: number) => {
    const ctx = itemCtx(items.find((i) => i.id === itemId), units, convs);
    return ctx ? units.filter((u) => resolveToBase(ctx, u.id)?.approximate === false) : [];
  };

  return (
    <div className="card">
      <div className="row between">
        <h3>第{v.version_no}版 <Badge tone={STATUS_TONE[v.status as keyof typeof STATUS_TONE]}>{BOM_STATUS_LABELS[v.status as keyof typeof BOM_STATUS_LABELS]}</Badge></h3>
        <div className="row">
          {v.status === 'draft' && can('bom.activate') && <button className="btn primary" disabled={dirty} title={dirty ? '先に保存してください' : ''} onClick={() => setDlg('activate')}>有効化（承認）</button>}
          {v.status === 'active' && can('bom.end_date') && <button className="btn" onClick={() => setDlg('end')}>適用終了日の変更</button>}
          {v.status === 'active' && can('bom.retire') && <button className="btn danger" onClick={() => setDlg('retire')}>廃止</button>}
          {v.status === 'draft' && can('bom.edit') && <button className="btn danger" onClick={() => confirm(<p>この下書きを削除します。</p>, () => remove.mutate())}>下書きを削除</button>}
        </div>
      </div>
      <p className="muted small">
        適用期間：{period(v)}　{v.approved_at && <>承認：{String(v.approved_at).slice(0, 10)}　</>}{v.retired_reason && <>理由（終了日変更・廃止）：{v.retired_reason}　</>}
        {d.used_by_orders > 0 && <>この版を固定した製造指示：{d.used_by_orders}件</>}
      </p>
      {!editable && v.status !== 'draft' && <Note>有効化した版・廃止した版の内容は閲覧のみです（凍結：D-07）。改定は「新しい版を作る」から。</Note>}
      <ErrorBox error={remove.error} />

      <div className="form-grid">
        <Field label={`基準出来高（${prod.is_set ? '詰め合わせ' : '製品'}の量）`} hint="この配合で作れる量。明細の数量はこの量あたり">
          <div className="row"><input className="input" disabled={!editable} value={form.base_output_value} onChange={(e) => setHdr({ base_output_value: e.target.value })} /><span>{uname(d.product.base_unit_id)}</span></div>
        </Field>
        <Field label="期限日数の上書き" hint="空欄なら品目の既定日数（詰め合わせは構成ロットの最短期限：D-04、D-22）"><input className="input" type="number" min={0} disabled={!editable} value={form.shelf_life_days} onChange={(e) => setHdr({ shelf_life_days: e.target.value })} /></Field>
        <Field label="改定理由" wide><input className="input" disabled={!editable} value={form.change_reason} onChange={(e) => setHdr({ change_reason: e.target.value })} /></Field>
      </div>

      <h4>{prod.is_set ? '構成（構成製品・個数・資材）' : '明細（原材料・中間品・資材）'}</h4>
      <div className="table-wrap">
        <table className="table">
          <thead><tr><th>#</th><th>品目</th><th className="num">数量</th><th>単位</th><th>基準単位での量</th><th className="num">ロス率(‰)</th><th>メモ</th>{editable && <th></th>}</tr></thead>
          <tbody>
            {form.lines.length === 0 && <tr><td colSpan={8} className="empty">明細がありません</td></tr>}
            {form.lines.map((l, i) => (
              <tr key={l.component_item_id}>
                <td>{i + 1}</td>
                <td style={{ minWidth: '9em' }}>{name(l.component_item_id)}</td>
                <td className="num"><input className="input small" disabled={!editable} value={l.input_value} onChange={(e) => setLine(i, { input_value: e.target.value })} /></td>
                <td>{!editable ? uname(l.input_unit_id) : <select className="input small" value={l.input_unit_id} onChange={(e) => setLine(i, { input_unit_id: Number(e.target.value) })}>
                  {!unitOptions(l.component_item_id).some(u => u.id === l.input_unit_id) && <option disabled value={l.input_unit_id}>{uname(l.input_unit_id)}（再選択）</option>}
                  {unitOptions(l.component_item_id).map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
                </select>}</td>
                <td className="muted small">{preview(l)}</td>
                <td className="num"><input className="input small" type="number" min={0} max={999} disabled={!editable} value={l.loss_rate_permille} onChange={(e) => setLine(i, { loss_rate_permille: Number(e.target.value) })} /></td>
                <td><input className="input" disabled={!editable} value={l.note} onChange={(e) => setLine(i, { note: e.target.value })} /></td>
                {editable && <td><button className="btn small" onClick={() => { setForm({ ...form, lines: form.lines.filter((_, j) => j !== i) }); setDirty(true); }}>削除</button></td>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {editable && (
        <div className="row">
          <select className="input" value="" onChange={(e) => {
            const it = items.find((x) => x.id === Number(e.target.value));
            if (!it) return;
            setForm({ ...form, lines: [...form.lines, { component_item_id: it.id, input_value: '1', input_unit_id: unitOptions(it.id).some(u => u.id === it.default_unit_id) ? it.default_unit_id : it.base_unit_id, loss_rate_permille: 0, note: '' }] }); setDirty(true);
          }}>
            <option value="">＋ 明細を追加（品目を選ぶ）</option>
            {unusedCandidates.map((i) => <option key={i.id} value={i.id}>{i.code} {i.name}</option>)}
          </select>
          <button className="btn primary" disabled={!dirty || save.isPending} onClick={() => save.mutate()}>{save.isPending ? '保存中…' : dirty ? '下書きを保存' : '保存済み'}</button>
        </div>
      )}
      <ErrorBox error={save.error} />

      <h4>この版から導出される製品アレルゲン</h4>
      <AllergenView url={`/api/boms/${id}`} initial={d} />

      {d.diff && (
        <>
          <div className="row between"><h4>第{d.diff.against_version_no}版との差分</h4><button className="btn small" onClick={() => setShowDiff(!showDiff)}>{showDiff ? '隠す' : '表示'}</button></div>
          {showDiff && <DiffView diff={d.diff} units={units} baseOutput={v.base_output_qty} />}
        </>
      )}
      {dlg === 'activate' && <ActivateDialog id={id} versionNo={v.version_no} businessDate={me!.settings.business_date} onClose={() => setDlg(null)} />}
      {dlg === 'end' && <EndDateDialog id={id} v={v} onClose={() => setDlg(null)} />}
      {dlg === 'retire' && <RetireDialog id={id} onClose={() => setDlg(null)} />}
      {dialog}
    </div>
  );
}

function DiffView({ diff, units, baseOutput }: { diff: Row; units: Row[]; baseOutput: number }) {
  const uname = (uid: number | null) => units.find((u) => u.id === uid)?.name ?? '';
  const q = (l: Row | null) => (l ? `${formatMilli(l.input_qty ?? l.qty)} ${uname(l.input_unit_id)}${l.loss_rate_permille ? `（ロス${l.loss_rate_permille}‰）` : ''}` : '―');
  const label = { added: '追加', removed: '削除', changed: '変更', unchanged: '変更なし' } as const;
  return (
    <>
      {diff.base_output_changed && <Note kind="warn">基準出来高が変わっています：{formatMilli(diff.before_base_output_qty)} → {formatMilli(baseOutput)}</Note>}
      {diff.shelf_life_changed && <Note kind="warn">期限日数の上書きが変わっています：{diff.before_shelf_life_days ?? '（既定）'} 日 → 新しい版の設定</Note>}
      <table className="table diff">
        <thead><tr><th></th><th>品目</th><th>前の版</th><th>この版</th></tr></thead>
        <tbody>
          {diff.lines.map((l: Row) => (
            <tr key={l.component_item_id} className={`diff-${l.kind}`}>
              <td><Badge tone={l.kind === 'added' ? 'green' : l.kind === 'removed' ? 'red' : l.kind === 'changed' ? 'orange' : 'gray'}>{label[l.kind as keyof typeof label]}</Badge></td>
              <td>{l.component_name}</td><td>{q(l.before)}</td><td>{q(l.after)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

function IssueList({ issues }: { issues: Row[] }) {
  return (
    <>
      {issues.map((i, k) => (
        <Note key={k} kind="error">
          {i.message}
          {i.orders && (
            <table className="table"><thead><tr><th>指示番号</th><th>製造予定日</th><th>状態</th></tr></thead>
              <tbody>{i.orders.map((o: Row) => <tr key={o.id}><td>{o.orderNo}</td><td>{o.plannedDate}</td><td>{o.status}</td></tr>)}</tbody></table>
          )}
        </Note>
      ))}
    </>
  );
}

function ActivateDialog({ id, versionNo, businessDate, onClose }: { id: number; versionNo: number; businessDate: string; onClose: () => void }) {
  const [from, setFrom] = useState(businessDate);
  const refresh = useRefresh();
  const check = useQuery({ queryKey: ['activation-check', id, from], queryFn: () => post<Row>(`/api/boms/${id}/activation-check`, { effective_from: from }), enabled: /^\d{4}-\d{2}-\d{2}$/.test(from) });
  const act = useMutation({ mutationFn: () => post(`/api/boms/${id}/activate`, { effective_from: from }), onSuccess: () => { refresh(); onClose(); } });
  const res = check.data;
  return (
    <Modal title={`第${versionNo}版を有効化（承認）`} onClose={onClose} wide>
      <Field label="適用開始日" hint={`業務日付（${businessDate}）以降。有効化すると、前の版の適用終了日が開始日の前日に設定され、開始日以降の案の版が選び直されます`}>
        <input className="input" type="date" value={from} min={businessDate} onChange={(e) => setFrom(e.target.value)} />
      </Field>
      <h4>有効化前の検査</h4>
      {check.isLoading && <p className="muted">検査中…</p>}
      {res && res.ok && <Note kind="ok">検査に問題はありません（循環参照・詰め合わせの段数・単位換算・旧版を固定した指示）。{res.plan.truncations.length > 0 && <> 前の版の適用終了日を {from} の前日に設定します。</>}</Note>}
      {res && !res.ok && <IssueList issues={res.issues} />}
      <ErrorBox error={check.error ?? act.error} />
      {(act.error as any)?.details?.issues && <IssueList issues={(act.error as any).details.issues} />}
      <div className="form-actions">
        <button className="btn" onClick={onClose}>やめる</button>
        <button className="btn primary" disabled={!res?.ok || act.isPending} onClick={() => act.mutate()}>有効化する</button>
      </div>
    </Modal>
  );
}

function EndDateDialog({ id, v, onClose }: { id: number; v: Row; onClose: () => void }) {
  const [to, setTo] = useState(v.effective_to ?? '');
  const [reason, setReason] = useState('');
  const refresh = useRefresh();
  const m = useMutation({ mutationFn: () => post(`/api/boms/${id}/end-date`, { effective_to: to || null, reason }), onSuccess: () => { refresh(); onClose(); } });
  return (
    <Modal title="適用終了日の変更" onClose={onClose}>
      <p className="muted small">確定済み指示がこの版を使う日付より前には設定できません。変更前後と理由は操作ログに残ります。</p>
      <Field label="適用終了日（空欄＝無期限）"><input className="input" type="date" value={to} onChange={(e) => setTo(e.target.value)} /></Field>
      <Field label="理由 *"><input className="input" value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
      <ErrorBox error={m.error} />
      {(m.error as any)?.details?.issues && <IssueList issues={(m.error as any).details.issues} />}
      <div className="form-actions"><button className="btn" onClick={onClose}>やめる</button><button className="btn primary" disabled={!reason.trim() || m.isPending} onClick={() => m.mutate()}>変更する</button></div>
    </Modal>
  );
}

function RetireDialog({ id, onClose }: { id: number; onClose: () => void }) {
  const [reason, setReason] = useState('');
  const refresh = useRefresh();
  const m = useMutation({ mutationFn: () => post(`/api/boms/${id}/retire`, { reason }), onSuccess: () => { refresh(); onClose(); } });
  return (
    <Modal title="版の廃止" onClose={onClose}>
      <p className="muted small">廃止した版は、以後どの製造予定日でも選ばれません。内容は履歴として残ります。</p>
      <Field label="理由 *"><input className="input" value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
      <ErrorBox error={m.error} />
      {(m.error as any)?.details?.issues && <IssueList issues={(m.error as any).details.issues} />}
      <div className="form-actions"><button className="btn" onClick={onClose}>やめる</button><button className="btn danger" disabled={!reason.trim() || m.isPending} onClick={() => m.mutate()}>廃止する</button></div>
    </Modal>
  );
}
