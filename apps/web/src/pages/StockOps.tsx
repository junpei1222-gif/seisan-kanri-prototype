// I03 在庫調整・廃棄・移動：棚卸差異の調整、期限切れ・不良品の廃棄、保管場所間の移動を受払に記録する。
import { useEffect, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { STOCK_OP_LABELS, STOCK_REASON_CATEGORIES, REASON_OTHER, resolveToBase, toBaseQty, formatMilli, type StockOpKind } from '@koume/domain';
import { get, post } from '../api';
import { itemCtx, useConversions, useItems, useList, useRefresh, useUnits, type Row } from '../hooks';
import { Badge, ErrorBox, Field, Note, PageHead, fmtExpiry, fmtQty } from '../ui';

export function StockOps() {
  const { data: items = [] } = useItems();
  const { data: units = [] } = useUnits();
  const { data: conversions = [] } = useConversions();
  const { data: locations = [] } = useList<Row[]>('/api/locations');
  const { data: stock } = useList<Row>('/api/stock');
  const refresh = useRefresh();
  const [kind, setKind] = useState<StockOpKind>('adjust');
  const [lotNo, setLotNo] = useState('');
  const [searched, setSearched] = useState('');
  const [fromLoc, setFromLoc] = useState<number | ''>('');
  const [value, setValue] = useState('');
  const [unitId, setUnitId] = useState<number | ''>('');
  const [direction, setDirection] = useState<'increase' | 'decrease'>('decrease');
  const [toLoc, setToLoc] = useState<number | ''>('');
  const [category, setCategory] = useState('');
  const [text, setText] = useState('');
  const [result, setResult] = useState<Row | null>(null);

  const lot = useQuery<Row>({ queryKey: ['lot-by-no', searched], queryFn: () => get(`/api/lots/by-no/${encodeURIComponent(searched)}`), enabled: searched !== '', retry: false });
  // 番号を編集した時点で、前回呼び出したロットへ受払を記録できないようにする。
  const d = lotNo.trim() === searched ? lot.data : undefined;
  const item = d ? items.find((i) => i.id === d.item.id) : undefined;
  const ctx = itemCtx(item, units, conversions);
  const usableUnits = ctx ? units.filter((u) => { const r = resolveToBase(ctx, u.id); return r && !r.approximate; }) : [];
  const bal: Row | undefined = d?.balances.find((b: Row) => b.location_id === fromLoc);

  const search = (no: string) => { setSearched(no.trim()); setValue(''); setResult(null); };
  // 別のロットを呼び出したら、場所（1か所なら自動選択）と単位（品目の既定単位。概算の単位なら基準単位）を初期化
  useEffect(() => {
    if (!d) return;
    const it = items.find((i) => i.id === d.item.id);
    const c = itemCtx(it, units, conversions);
    const ok = (id: number) => { const r = c && resolveToBase(c, id); return !!r && !r.approximate; };
    setUnitId(it ? (ok(it.default_unit_id) ? it.default_unit_id : it.base_unit_id) : '');
    setFromLoc(d.balances.length === 1 ? d.balances[0].location_id : '');
    setToLoc('');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [d?.lot.id, items.length, units.length, conversions.length]);

  const preview = () => {
    if (!ctx || unitId === '' || value.trim() === '') return null;
    try { return `＝ ${formatMilli(toBaseQty(value, Number(unitId), ctx, { purpose: 'entry' }).qty)} ${d?.unit_name}`; }
    catch (e) { return <span className="err-text">{(e as Error).message}</span>; }
  };

  const run = useMutation({
    mutationFn: () => post('/api/stock/operations', {
      kind, lot_id: d!.lot.id, location_id: fromLoc, input_value: value.trim(), input_unit_id: unitId,
      direction: kind === 'adjust' ? direction : undefined, to_location_id: kind === 'move' ? toLoc : undefined,
      reason_category: category || undefined, reason_text: text || undefined,
    }),
    onSuccess: (r) => { setResult(r); setValue(''); setText(''); setCategory(''); refresh(); lot.refetch(); },
  });

  const cats = STOCK_REASON_CATEGORIES[kind];
  const needReason = kind !== 'move';
  const ready = d && fromLoc !== '' && unitId !== '' && value.trim() !== '' && (!needReason || (category && (category !== REASON_OTHER || text.trim()))) && (kind !== 'move' || toLoc !== '') && (kind !== 'adjust' || direction);
  const lotChoices: string[] = Array.from(new Set((stock?.rows ?? []).map((r: Row) => r.lot_no)));

  return (
    <>
      <PageHead id="I03" title="在庫調整・廃棄・移動" />
      <div className="card">
        <div className="tabs" role="tablist">
          {(['adjust', 'dispose', 'move'] as StockOpKind[]).map((k) => (
            <button key={k} className={kind === k ? 'active' : ''} onClick={() => { setKind(k); setCategory(''); setResult(null); run.reset(); }}>{STOCK_OP_LABELS[k]}</button>
          ))}
        </div>
        <div className="row">
          <Field label="ロット番号（QR読取で入力できます）">
            <input className="input" list="lot-choices" value={lotNo} onChange={(e) => setLotNo(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); search(lotNo); } }} placeholder="例 M261227-001" autoFocus />
          </Field>
          <datalist id="lot-choices">{lotChoices.map((n) => <option key={n} value={n} />)}</datalist>
          <button className="btn primary" onClick={() => search(lotNo)} disabled={!lotNo.trim()}>ロットを呼び出す</button>
        </div>
        {lotNo.trim() === searched && lot.error && <ErrorBox error={lot.error} />}

        {d && (
          <>
            <div className="result-box">
              <strong>{d.item.name}</strong>　<code>{d.lot.lot_no}</code>　期限 {fmtExpiry(d.expiry)}
              {d.lot.status !== 'available' && <Badge tone={d.lot.status === 'hold' ? 'blue' : 'gray'}>{d.lot.status === 'hold' ? '保留中' : '廃棄済み'}</Badge>}
              {d.lot.status === 'hold' && <span className="muted small">　保留品の廃棄・移動（隔離場所へ移すなど）はできます</span>}
              <table className="table">
                <thead><tr><th /><th>保管場所</th><th className="num">数量</th><th className="num">引当済み</th><th className="num">投入予約</th><th className="num">操作できる数量</th></tr></thead>
                <tbody>{d.balances.map((b: Row) => (
                  <tr key={b.location_id} className="clickable" onClick={() => setFromLoc(b.location_id)}>
                    <td><input type="radio" name="from" checked={fromLoc === b.location_id} onChange={() => setFromLoc(b.location_id)} aria-label={b.location_name} /></td>
                    <td>{b.location_name}{b.is_default && <Badge>既定</Badge>}</td><td className="num">{fmtQty(b.qty)} {d.unit_name}</td>
                    <td className="num">{fmtQty(b.allocated_qty)}</td><td className="num">{fmtQty(b.reserved_qty)}</td><td className="num">{fmtQty(b.available_qty)}</td>
                  </tr>))}</tbody>
              </table>
              <p className="muted small">同じロットが複数の場所にあるときは、操作する場所の行を選んでください（D-24）。引当・投入予約で確保中の数量は減らせません（先に解除してください）。</p>
            </div>

            <div className="form-grid">
              {kind === 'adjust' && <Field label="増減 *"><select className="input" value={direction} onChange={(e) => setDirection(e.target.value as 'increase' | 'decrease')}><option value="decrease">減らす（実数が少ない）</option><option value="increase">増やす（実数が多い）</option></select></Field>}
              <Field label="数量 *" hint={preview()}><input className="input" inputMode="decimal" value={value} onChange={(e) => setValue(e.target.value)} /></Field>
              <Field label="単位 *"><select className="input" value={unitId} onChange={(e) => setUnitId(Number(e.target.value))}>{usableUnits.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}</select></Field>
              {kind === 'move' && <Field label="移動先 *"><select className="input" value={toLoc} onChange={(e) => setToLoc(e.target.value ? Number(e.target.value) : '')}>
                <option value="">選択してください</option>{locations.filter((l) => l.is_active && l.id !== fromLoc).map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
              </select></Field>}
              <Field label={needReason ? '理由 *' : '理由（任意）'}><select className="input" value={category} onChange={(e) => setCategory(e.target.value)}>
                <option value="">選択してください</option>{cats.map((c) => <option key={c}>{c}</option>)}
              </select></Field>
              <Field label={category === REASON_OTHER ? '内容 *（「その他」のとき必須）' : '内容（自由記述）'} wide><input className="input" value={text} onChange={(e) => setText(e.target.value)} /></Field>
            </div>
            {bal && <p className="muted small">選んだ場所の操作できる数量：{fmtQty(bal.available_qty)} {d.unit_name}</p>}
            <ErrorBox error={run.error} />
            <div className="row"><button className="btn primary" disabled={!ready || run.isPending} onClick={() => run.mutate()}>{STOCK_OP_LABELS[kind]}を記録する</button></div>
          </>
        )}
        {result && (
          <Note kind="ok">
            {STOCK_OP_LABELS[result.kind as StockOpKind]}を記録しました（{result.lot_no}）。{result.legs.map((l: Row) => `${l.txType === 'move_out' ? '出庫' : l.txType === 'move_in' ? '入庫' : ''}${l.qty > 0 ? '+' : ''}${fmtQty(l.qty)}`).join(' → ')}
            {result.lot_disposed && '　ロットの在庫がなくなったため、ロットを廃棄済みにしました。'}
          </Note>
        )}
      </div>
    </>
  );
}
