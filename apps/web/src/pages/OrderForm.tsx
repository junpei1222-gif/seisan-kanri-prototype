// O02 受注入力：少ない操作で受注を登録する（3.4）。数量は「数値＋単位」か、単位ごとの加算（ケース＋箱＋個）。
// 数量入力時に、基準単位の換算値と「この得意先に判定日時点で出せる未引当在庫」・計画数量を横に表示する（D-06・D-21）。
import { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { addDays, formatMilli, sameOrderQuantity, toBaseQty } from '@koume/domain';
import { api, get, post } from '../api';
import { itemCtx, unitsForItem, useCan, useConversions, useList, useMe, useRefresh, useUnits, type Row } from '../hooks';
import { Badge, ErrorBox, Field, Note, PageHead, SearchBox, useConfirm, fmtQty } from '../ui';

interface Ln { item_id: number | ''; mode: 'single' | 'mixed'; value: string; unit_id: number | ''; parts: Record<number, string>; unit_price: string }
const blank = (): Ln => ({ item_id: '', mode: 'single', value: '', unit_id: '', parts: {}, unit_price: '' });

export function OrderForm() {
  const nav = useNavigate();
  const [sp] = useSearchParams();
  const id = sp.get('id') ? Number(sp.get('id')) : null;
  const can = useCan()('order.write');
  const { data: me } = useMe();
  const today = me!.settings.business_date;
  const { data: customers = [] } = useList<Row[]>('/api/customers');
  const { data: items = [] } = useList<Row[]>('/api/items?type=product');
  const { data: units = [] } = useUnits();
  const { data: conversions = [] } = useConversions();
  const { data: existing } = useList<Row>(`/api/orders/${id}`, id !== null);
  const refresh = useRefresh();
  const qc = useQueryClient();
  const { confirm, dialog } = useConfirm();

  const [customerId, setCustomerId] = useState<number | ''>('');
  const [orderDate, setOrderDate] = useState(today);
  const [shipDate, setShipDate] = useState(addDays(today, 2));
  const [custNo, setCustNo] = useState('');
  const [note, setNote] = useState('');
  const [lines, setLines] = useState<Ln[]>([blank()]);
  const [q, setQ] = useState('');
  const [cancelReason, setCancelReason] = useState('');
  const [loaded, setLoaded] = useState<number | null>(null);

  // 既存の受注を読み込む
  useEffect(() => {
    if (!existing || !units.length || loaded === existing.id) return;
    setLoaded(existing.id);
    setCustomerId(existing.customer_id); setOrderDate(existing.order_date); setShipDate(existing.ship_date); setCustNo(existing.customer_order_no); setNote(existing.note);
    setLines(existing.lines.map((l: Row) => {
      const mixed = l.input_breakdown && !l.input_unit_id;
      const parts: Record<number, string> = {};
      if (mixed) for (const [code, v] of Object.entries(l.input_breakdown as Record<string, number>)) { const u = units.find((x) => x.code === code); if (u) parts[u.id] = String(v); }
      return { item_id: l.item_id, mode: mixed ? 'mixed' : 'single', value: l.input_qty != null ? formatMilli(l.input_qty) : '', unit_id: l.input_unit_id ?? '', parts, unit_price: l.unit_price != null ? String(l.unit_price) : '' } as Ln;
    }));
  }, [existing, loaded, units]);

  const customer = customers.find((c) => c.id === customerId);
  const itemOf = (v: number | '') => items.find((i) => i.id === v);
  const setLine = (i: number, patch: Partial<Ln>) => setLines((ls) => ls.map((l, k) => (k === i ? { ...l, ...patch } : l)));
  const pickItem = (i: number, itemId: number | '') => {
    const it = itemOf(itemId);
    const ok = unitsForItem(it, units, conversions);
    // 得意先の既定の受注単位が使えるなら入れる
    const def = customer?.default_order_unit_id && ok.some((u) => u.id === customer.default_order_unit_id) ? customer.default_order_unit_id : it?.default_unit_id ?? '';
    setLine(i, { item_id: itemId, unit_id: def, parts: {} });
  };

  // 数量の換算（画面は domain の同じ関数。保存時はサーバが再度換算する）
  const qtyOf = (l: Ln): { qty: number | null; err?: string } => {
    const it = itemOf(l.item_id);
    const ctx = itemCtx(it, units, conversions);
    if (!it || !ctx) return { qty: null };
    try {
      const saved = existing?.lines.find((x: Row) => x.item_id === l.item_id);
      if (saved) {
        const parts = l.mode === 'single' ? [{ unitId: Number(l.unit_id), code: '', value: l.value }] :
          Object.entries(l.parts).filter(([,v]) => v.trim()).map(([id,value]) => ({
            unitId: Number(id), code: units.find(u => u.id === Number(id))?.code ?? '', value,
          }));
        if (parts.length && parts[0].value.trim() && sameOrderQuantity(saved, parts, l.mode === 'mixed')) return { qty: saved.qty };
      }
      if (l.mode === 'single') {
        if (l.value.trim() === '' || l.unit_id === '') return { qty: null };
        return { qty: toBaseQty(l.value, Number(l.unit_id), ctx, { purpose: 'entry' }).qty };
      }
      let total = 0; let any = false;
      for (const [uid, v] of Object.entries(l.parts)) { if (v.trim() === '') continue; any = true; total += toBaseQty(v, Number(uid), ctx, { purpose: 'entry', integerOnly: false }).qty; }
      if (!any) return { qty: null };
      if (ctx.baseIsCount && total % 1000 !== 0) return { qty: null, err: '個数の品目は整数個になるように入力してください' };
      return { qty: total };
    } catch (e) { return { qty: null, err: (e as Error).message }; }
  };

  const body = (confirmNow: boolean) => ({
    customer_id: Number(customerId), order_date: orderDate, ship_date: shipDate, customer_order_no: custNo, note, confirm: confirmNow,
    lines: lines.map((l) => ({
      item_id: Number(l.item_id), unit_price: l.unit_price === '' ? null : Number(l.unit_price),
      ...(l.mode === 'single'
        ? { input_value: l.value.trim(), input_unit_id: Number(l.unit_id) }
        : { parts: Object.entries(l.parts).filter(([, v]) => v.trim() !== '').map(([uid, v]) => ({ unit_id: Number(uid), value: v.trim() })) }),
    })),
  });
  const save = useMutation({
    mutationFn: (confirmNow: boolean) => (id === null ? post('/api/orders', body(confirmNow)) : api('PUT', `/api/orders/${id}`, body(confirmNow))),
    onSuccess: (r) => { qc.setQueryData(['list', `/api/orders/${r.id}`], r); refresh(); nav(`/o02?id=${r.id}`, { replace: true }); setLoaded(null); },
  });
  const doCancel = useMutation({ mutationFn: () => post(`/api/orders/${id}/cancel`, { reason: cancelReason }), onSuccess: () => { refresh(); nav('/o01'); } });

  const status: string | undefined = existing?.status;
  const editable = can && (id === null || existing?.editable === true);
  // D-48：引当・出荷が済んだ下書き・確定済みの受注は、備考だけ入力・保存できる（得意先注文番号・明細・日付・得意先は不可。APIと同じ）
  const noteOnly = can && id !== null && !editable && existing?.note_editable === true;
  const ready = customerId !== '' && lines.every((l) => l.item_id !== '' && qtyOf(l).qty !== null && qtyOf(l).qty! > 0);

  return (
    <>
      <PageHead id="O02" title={id === null ? '受注入力' : `受注 ${existing?.order_no ?? ''}`}>
        <button className="btn" onClick={() => nav('/o01')}>受注一覧へ</button>
      </PageHead>
      {!can && <Note kind="warn">受注の入力・確定・取消は事務・管理者の操作です（閲覧のみ）。</Note>}
      {id !== null && existing && !existing.editable && status !== 'cancelled' && <Note kind="warn">{existing.note_editable ? '引当・出荷が済んだ明細があるため、変更できるのは備考だけです。得意先注文番号・明細・日付・得意先を変えるときは、引当を解除してください。' : '出荷済みのため変更できません（出荷済み明細は変更不可）。'}</Note>}
      {status === 'cancelled' && <Note kind="warn">この受注は取消済みです。</Note>}
      <div className="card">
        <div className="form-grid">
          <Field label="得意先 *">
            <select className="input" disabled={!editable} value={customerId} onChange={(e) => {
              const next = e.target.value ? Number(e.target.value) : '';
              setCustomerId(next);
              const def = customers.find(c => c.id === next)?.default_order_unit_id;
              if (def) setLines(ls => ls.map(l => l.mode === 'single' && !l.value.trim() &&
                unitsForItem(itemOf(l.item_id), units, conversions).some(u => u.id === def) ? { ...l, unit_id: def } : l));
            }}>
              <option value="">選択してください</option>{customers.filter((c) => c.is_active || c.id === customerId).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </Field>
          <Field label="受注日 *"><input className="input" type="date" disabled={!editable} value={orderDate} onChange={(e) => setOrderDate(e.target.value)} /></Field>
          <Field label="出荷日（納品日）*" hint="試作品では出荷日＝納品日（D-10）。業務日付より前の日は、判定日が業務日付になります"><input className="input" type="date" disabled={!editable} min={orderDate} value={shipDate} onChange={(e) => setShipDate(e.target.value)} /></Field>
          <Field label="得意先注文番号"><input className="input" disabled={!editable} value={custNo} onChange={(e) => setCustNo(e.target.value)} /></Field>
          <Field label="備考" wide><input className="input" disabled={!editable && !noteOnly} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
        </div>
        {customer && (
          <p className="muted small">納品期限ルール：{customer.shelf_life_rule === 'none' ? 'なし' : customer.shelf_life_rule === 'min_days' ? `最低残存日数 ${customer.shelf_life_min_days}日` : `最低残存率 ${customer.shelf_life_min_ratio_num}/${customer.shelf_life_min_ratio_den}`}</p>
        )}
      </div>
      <div className="card">
        <h3>明細</h3>
        {editable && <div className="row"><SearchBox value={q} onChange={setQ} placeholder="品目の絞り込み（コード・名称の部分一致）" /></div>}
        {lines.map((l, i) => (
          <LineEditor key={i} line={l} index={i} editable={editable} items={items.filter((it) => (it.is_active && (q === '' || it.code.includes(q) || it.name.includes(q))) || it.id === l.item_id)}
            item={itemOf(l.item_id)} units={units} conversions={conversions} customerId={customerId} shipDate={shipDate}
            qty={qtyOf(l)} existingLine={existing?.lines?.[i]}
            onChange={(p) => setLine(i, p)} onPick={(v) => pickItem(i, v)} onRemove={lines.length > 1 ? () => setLines((ls) => ls.filter((_, k) => k !== i)) : undefined} />
        ))}
        {editable && <button className="btn small" onClick={() => setLines((ls) => [...ls, blank()])}>＋ 明細を追加</button>}
        <ErrorBox error={save.error ?? doCancel.error} />
        {(editable || noteOnly) && (
          <div className="form-actions">
            <button className="btn" disabled={!ready || save.isPending} onClick={() => save.mutate(false)}>{status === 'confirmed' ? '確定済みの受注を更新' : '下書き保存'}</button>
            {editable && status !== 'confirmed' && <button className="btn primary" disabled={!ready || save.isPending} onClick={() => confirm(`この内容で受注を確定します（出荷日 ${shipDate}）。`, () => save.mutate(true))}>確定</button>}
          </div>
        )}
        {id !== null && can && status !== 'cancelled' && status !== 'shipped' && existing?.editable && (
          <div className="row">
            <input className="input" placeholder="取消の理由（必須）" value={cancelReason} onChange={(e) => setCancelReason(e.target.value)} />
            <button className="btn danger" disabled={cancelReason.trim() === '' || doCancel.isPending} onClick={() => confirm('この受注を取り消します。', () => doCancel.mutate())}>受注を取消</button>
          </div>
        )}
      </div>
      {dialog}
    </>
  );
}

function LineEditor({ line, index, editable, items, item, units, conversions, customerId, shipDate, qty, existingLine, onChange, onPick, onRemove }: {
  line: Ln; index: number; editable: boolean; items: Row[]; item: Row | undefined; units: Row[]; conversions: Row[]; customerId: number | ''; shipDate: string;
  qty: { qty: number | null; err?: string }; existingLine?: Row; onChange: (p: Partial<Ln>) => void; onPick: (v: number | '') => void; onRemove?: () => void;
}) {
  const allowed = unitsForItem(item, units, conversions);
  const ok = units.filter(u => allowed.includes(u) || (line.mode === 'single' ? line.unit_id === u.id : !!line.parts[u.id]));
  const baseName = units.find((u) => u.id === item?.base_unit_id)?.name ?? '';
  const { data: av } = useAvail(customerId, line.item_id, shipDate);
  return (
    <div className="line-card">
      <div className="form-grid">
        <Field label={`品目 ${index + 1}`}>
          <select className="input" disabled={!editable} value={line.item_id} onChange={(e) => onPick(e.target.value ? Number(e.target.value) : '')}>
            <option value="">選択してください</option>{items.map((it) => <option key={it.id} value={it.id}>{it.code} {it.name}{it.is_set ? '（詰め合わせ）' : ''}</option>)}
          </select>
        </Field>
        <Field label="数量の入力方法">
          <select className="input" disabled={!editable} value={line.mode} onChange={(e) => onChange({ mode: e.target.value as Ln['mode'] })}>
            <option value="single">数値＋単位</option><option value="mixed">単位ごとの加算（ケース＋箱＋個）</option>
          </select>
        </Field>
        {line.mode === 'single' ? (
          <Field label="数量 *">
            <div className="row">
              <input className="input small" inputMode="decimal" disabled={!editable} value={line.value} onChange={(e) => onChange({ value: e.target.value })} />
              <select className="input small" disabled={!editable} value={line.unit_id} onChange={(e) => onChange({ unit_id: e.target.value ? Number(e.target.value) : '' })}>
                <option value="">単位</option>{ok.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
              </select>
            </div>
          </Field>
        ) : (
          <Field label="数量（単位ごと）*">
            <div className="row">
              {ok.map((u) => (
                <label key={u.id} className="check"><input className="input small" inputMode="decimal" disabled={!editable} value={line.parts[u.id] ?? ''} onChange={(e) => onChange({ parts: { ...line.parts, [u.id]: e.target.value } })} />{u.name}</label>
              ))}
            </div>
          </Field>
        )}
        <Field label="参考単価（円）"><input className="input small" inputMode="numeric" disabled={!editable} value={line.unit_price} onChange={(e) => onChange({ unit_price: e.target.value })} /></Field>
      </div>
      <div className="row small">
        {qty.qty !== null && <span>＝ <strong>{formatMilli(qty.qty)} {baseName}</strong>（基準単位）</span>}
        {qty.err && <span className="err-text">{qty.err}</span>}
        {existingLine && <Badge tone={existingLine.allocation_state === 'full' ? 'green' : existingLine.allocation_state === 'realloc' ? 'red' : 'gray'}>
          {({ none: '未引当', partial: '一部引当', full: '引当済み', realloc: '要再引当', shipped: '出荷済み' } as Record<string, string>)[existingLine.allocation_state]}
        </Badge>}
        {av && (
          <span className="muted">
            この得意先に判定日 {av.judge_date} 時点で出せる未引当在庫 <strong>{fmtQty(av.usable_qty)}</strong> {baseName}
            {av.excluded_qty > 0 && <>（総在庫 {fmtQty(av.total_free_qty)}。納品期限などで<strong>条件外 {fmtQty(av.excluded_qty)}</strong>）</>}／計画数量 {fmtQty(av.planned_qty)}
          </span>
        )}
        {onRemove && editable && <button className="btn small ghost" onClick={onRemove}>この行を削除</button>}
      </div>
      {av && av.excluded_reasons?.length > 0 && <div className="muted small">条件外の内訳：{av.excluded_reasons.map((r: Row) => `${r.reason} ${fmtQty(r.qty)}`).join('、')}</div>}
    </div>
  );
}

import { useQuery } from '@tanstack/react-query';
function useAvail(customerId: number | '', itemId: number | '', shipDate: string) {
  return useQuery<Row>({
    queryKey: ['avail', customerId, itemId, shipDate],
    queryFn: () => get(`/api/orders/availability?customer_id=${customerId}&item_id=${itemId}&ship_date=${shipDate}`),
    enabled: customerId !== '' && itemId !== '' && !!shipDate,
  });
}
