// I01 原材料入荷（受入）：ロット・期限付きで受け入れ、QR付きラベルを印刷する。
import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { isValidDate, resolveReceiptExpiry, resolveToBase, toBaseQty, formatMilli } from '@koume/domain';
import { post } from '../api';
import { itemCtx, useCan, useConversions, useList, useMe, useRefresh, useUnits, type Row } from '../hooks';
import { Badge, DataTable, ErrorBox, Field, Note, PageHead, fmtExpiry, fmtQty } from '../ui';
import { LabelModal } from './LotLabel';

interface Line {
  item_id: number | ''; input_value: string; input_unit_id: number | ''; supplier_lot_no: string; expiry_date: string; location_id: number | '';
  appearance: 'ok' | 'ng'; temperature_c: string; note: string; unit_price: string;
}
const blankLine = (): Line => ({ item_id: '', input_value: '', input_unit_id: '', supplier_lot_no: '', expiry_date: '', location_id: '', appearance: 'ok', temperature_c: '', note: '', unit_price: '' });

export function Receipts() {
  const can = useCan()('stock.receive');
  const { data: me } = useMe();
  const { data: items = [] } = useList<Row[]>('/api/items');
  const { data: units = [] } = useUnits();
  const { data: conversions = [] } = useConversions();
  const { data: suppliers = [] } = useList<Row[]>('/api/suppliers');
  const { data: locations = [] } = useList<Row[]>('/api/locations');
  const { data: history = [] } = useList<Row[]>('/api/receipts?limit=20');
  const refresh = useRefresh();
  const today = me!.settings.business_date;
  const [receivedOn, setReceivedOn] = useState(today);
  const [supplierId, setSupplierId] = useState<number | ''>('');
  const [lines, setLines] = useState<Line[]>([blankLine()]);
  const [labels, setLabels] = useState<number[] | null>(null);
  const [done, setDone] = useState<Row[] | null>(null);

  const receivable = items.filter((i) => i.is_active && (i.item_type === 'material' || i.item_type === 'packaging'));
  const itemOf = (id: number | '') => items.find((i) => i.id === id);
  const setLine = (idx: number, patch: Partial<Line>) => setLines((ls) => ls.map((l, i) => (i === idx ? { ...l, ...patch } : l)));
  const pickItem = (idx: number, id: number | '') => {
    const it = itemOf(id);
    setLine(idx, { item_id: id, input_unit_id: it?.default_unit_id ?? '', location_id: it?.default_location_id ?? '', expiry_date: '' });
  };
  // この品目で数量入力に使える単位（基準単位へ換算でき、概算でないもの：D-08）
  const unitsFor = (it: Row | undefined) => {
    const ctx = itemCtx(it, units, conversions);
    return ctx ? units.filter((u) => { const r = resolveToBase(ctx, u.id); return r && !r.approximate; }) : [];
  };
  const preview = (l: Line) => {
    const it = itemOf(l.item_id);
    const ctx = itemCtx(it, units, conversions);
    if (!it || !ctx || l.input_unit_id === '' || l.input_value.trim() === '') return null;
    try {
      const q = toBaseQty(l.input_value, Number(l.input_unit_id), ctx, { purpose: 'entry' });
      return `＝ ${formatMilli(q.qty)} ${units.find((u) => u.id === it.base_unit_id)?.name ?? ''}`;
    } catch (e) { return <span className="err-text">{(e as Error).message}</span>; }
  };

  const save = useMutation({
    mutationFn: () => post('/api/receipts', {
      received_on: receivedOn, supplier_id: Number(supplierId),
      lines: lines.map((l) => ({
        item_id: Number(l.item_id), input_value: l.input_value.trim(), input_unit_id: Number(l.input_unit_id), supplier_lot_no: l.supplier_lot_no,
        expiry_date: l.expiry_date || null, location_id: l.location_id === '' ? null : Number(l.location_id),
        inspection: { appearance: l.appearance, temperature_c: l.temperature_c === '' ? null : Number(l.temperature_c), note: l.note },
        unit_price: l.unit_price === '' ? null : Number(l.unit_price),
      })),
    }),
    onSuccess: (r) => { setDone(r.lots); setLabels(r.lots.map((x: Row) => x.lot_id)); setLines([blankLine()]); refresh(); },
  });
  const ready = supplierId !== '' && lines.every((l) => l.item_id !== '' && l.input_unit_id !== '' && l.input_value.trim() !== '');

  return (
    <>
      <PageHead id="I01" title="原材料入荷（受入）" />
      {!can && <Note kind="warn">受入の登録は倉庫・管理者の操作です（閲覧のみ）。</Note>}
      {can && (
        <div className="card">
          <h3>入荷の登録</h3>
          <form onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
            <div className="form-grid">
              <Field label="入荷日 *" hint="業務日付より先の日は指定できません"><input className="input" type="date" required max={today} value={receivedOn} onChange={(e) => setReceivedOn(e.target.value)} /></Field>
              <Field label="仕入先 *"><select className="input" required value={supplierId} onChange={(e) => setSupplierId(e.target.value ? Number(e.target.value) : '')}>
                <option value="">選択してください</option>{suppliers.filter((s) => s.is_active).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select></Field>
            </div>
            {lines.map((l, idx) => {
              const it = itemOf(l.item_id);
              const noExpiry = it?.expiry_type === 'none';
              const provisional = it && !noExpiry && !l.expiry_date && isValidDate(receivedOn)
                ? resolveReceiptExpiry({ receivedOn, expiryType: it.expiry_type, provisionalDays: it.provisional_shelf_life_days })
                : null;
              return (
                <div key={idx} className="line-card">
                  <div className="row between"><strong>{idx + 1}行目（1行＝1ロット）</strong>
                    {lines.length > 1 && <button type="button" className="btn small" onClick={() => setLines((ls) => ls.filter((_, i) => i !== idx))}>この行を削除</button>}
                  </div>
                  <div className="form-grid">
                    <Field label="品目 *"><select className="input" required value={l.item_id} onChange={(e) => pickItem(idx, e.target.value ? Number(e.target.value) : '')}>
                      <option value="">選択してください</option>{receivable.map((i) => <option key={i.id} value={i.id}>{i.code} {i.name}</option>)}
                    </select></Field>
                    <Field label="数量 *" hint={preview(l)}><input className="input" required inputMode="decimal" value={l.input_value} onChange={(e) => setLine(idx, { input_value: e.target.value })} /></Field>
                    <Field label="単位 *"><select className="input" required value={l.input_unit_id} onChange={(e) => setLine(idx, { input_unit_id: Number(e.target.value) })}>
                      <option value="">—</option>{unitsFor(it).map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
                    </select></Field>
                    <Field label="仕入先ロット番号"><input className="input" value={l.supplier_lot_no} onChange={(e) => setLine(idx, { supplier_lot_no: e.target.value })} /></Field>
                    {noExpiry ? (
                      <Field label="期限"><span className="muted">期限なし（資材）</span></Field>
                    ) : (
                      <Field label={it?.expiry_type === 'use_by' ? '消費期限' : '賞味期限'}
                        hint={provisional && (provisional.ok
                          ? <>未入力のとき：仮期限 {provisional.expiryDate}（期限未確認。確認するまで投入不可）</>
                          : <span className="err-text">{provisional.message}</span>)}>
                        <input className="input" type="date" min={receivedOn} value={l.expiry_date} onChange={(e) => setLine(idx, { expiry_date: e.target.value })} />
                      </Field>
                    )}
                    <Field label="保管場所" hint="品目の既定場所が初期値"><select className="input" value={l.location_id} onChange={(e) => setLine(idx, { location_id: e.target.value ? Number(e.target.value) : '' })}>
                      <option value="">—</option>{locations.filter((x) => x.is_active).map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
                    </select></Field>
                    <Field label="受入確認：外観"><select className="input" value={l.appearance} onChange={(e) => setLine(idx, { appearance: e.target.value as 'ok' | 'ng' })}><option value="ok">問題なし</option><option value="ng">NG</option></select></Field>
                    <Field label="温度（℃）"><input className="input" inputMode="decimal" value={l.temperature_c} onChange={(e) => setLine(idx, { temperature_c: e.target.value })} /></Field>
                    <Field label={l.appearance === 'ng' ? '内容 *（NGのとき必須）' : 'メモ'}><input className="input" required={l.appearance === 'ng'} value={l.note} onChange={(e) => setLine(idx, { note: e.target.value })} /></Field>
                    <Field label="単価（円・任意）"><input className="input" inputMode="numeric" value={l.unit_price} onChange={(e) => setLine(idx, { unit_price: e.target.value })} /></Field>
                  </div>
                  {l.appearance === 'ng' && <Note kind="warn">外観NGのロットは、受け入れと同時に自動で保留になります（保留中は使用不可）。解除は品質管理が、理由を記録して在庫一覧（I02）から行います。</Note>}
                </div>
              );
            })}
            <ErrorBox error={save.error} />
            <div className="row">
              <button type="button" className="btn" onClick={() => setLines((ls) => [...ls, blankLine()])}>＋ 行を追加（同じ品目の別ロットも行追加）</button>
              <button className="btn primary" disabled={!ready || save.isPending}>登録してラベルを印刷</button>
            </div>
          </form>
        </div>
      )}
      {done && (
        <Note kind="ok">
          {done.length}件を受け入れました：{done.map((d) => <span key={d.lot_id}> <code>{d.lot_no}</code>{!d.expiry_confirmed && <Badge tone="orange">期限未確認</Badge>}</span>)}
          　<button className="btn small" onClick={() => setLabels(done.map((d) => d.lot_id))}>ラベルをもう一度開く</button>
        </Note>
      )}
      <div className="card">
        <h3>最近の入荷</h3>
        <DataTable rows={history} empty="入荷の記録はありません" cols={[
          { key: 'received_on', label: '入荷日' }, { key: 'receipt_no', label: '入荷番号' },
          { key: 'item_name', label: '品目', render: (r) => `${r.item_code} ${r.item_name}` }, { key: 'supplier_name', label: '仕入先' },
          { key: 'input_qty', label: '数量', className: 'num', render: (r) => `${fmtQty(r.input_qty ?? r.qty)} ${r.input_unit_name ?? ''}` },
          { key: 'lot_no', label: 'ロット番号', render: (r) => <code>{r.lot_no}</code> },
          { key: 'expiry_date', label: '期限', render: (r) => fmtExpiry(r) + (r.expiry_confirmed ? '' : r.expiry_date ? '（暫定）' : '（期限未確認）') },
          { key: 'location_name', label: '保管場所' },
          { key: 'inspection', label: '受入確認', render: (r) => (r.inspection?.appearance === 'ng' ? <Badge tone="red">外観NG</Badge> : <Badge tone="green">問題なし</Badge>) },
          { key: 'label', label: '', render: (r) => <button className="btn small" onClick={() => setLabels([r.lot_id])}>ラベル</button> },
        ]} />
      </div>
      {labels && <LabelModal lotIds={labels} onClose={() => setLabels(null)} />}
    </>
  );
}
