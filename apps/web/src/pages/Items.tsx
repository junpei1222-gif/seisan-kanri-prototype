// M01 品目マスタ
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { AllergenView } from './AllergenView';
import { useMutation } from '@tanstack/react-query';
import { EXPIRY_TYPE_LABELS, ITEM_TYPES, ITEM_TYPE_LABELS, STORAGE_TEMP_LABELS, type ItemType } from '@koume/shared';
import { formatMilli, parseDecimalToMilli } from '@koume/domain';
import { get, post, put } from '../api';
import { useCan, useList, useRefresh, useUnits, type Row } from '../hooks';
import { Badge, DataTable, ErrorBox, Field, Modal, Note, PageHead, SearchBox, fmtQty } from '../ui';

type Form = Row & { allergenSrc: Record<number, string> };

const blank = (units: Row[]): Form => ({
  code: '', name: '', item_type: 'material', is_set: false, base_unit_id: units[0]?.id ?? 0, default_unit_id: units[0]?.id ?? 0, expiry_type: 'best_before',
  shelf_life_days: null, provisional_shelf_life_days: null, storage_temp: 'ambient', default_location_id: null, default_line_id: null,
  safety: '0', lotMin: '0', lotStep: '0', lead_days: 0, target_yield_permille: null, is_active: true, allergenSrc: {},
});

export function Items() {
  const canEdit = useCan()('item.write');
  const { data: items = [] } = useList<Row[]>('/api/items');
  const { data: units = [] } = useUnits();
  const { data: allergens = [] } = useList<Row[]>('/api/allergens');
  const { data: locations = [] } = useList<Row[]>('/api/locations');
  const { data: lines = [] } = useList<Row[]>('/api/lines');
  const [q, setQ] = useState('');
  const [type, setType] = useState('');
  const [showInactive, setShowInactive] = useState(false);
  const [edit, setEdit] = useState<{ id: number | null; form: Form; detail?: Row } | null>(null);
  const refresh = useRefresh();
  const unitName = (id: number) => units.find((u) => u.id === id)?.name ?? '';
  const aName = (id: number) => allergens.find((a) => a.id === id)?.name ?? String(id);

  // 評価日に子の有効版がなく含有を確定できない場合は「なし」ではなく「未確定」と出す（D-32）
  const contains = (r: Row) => r.derived_allergens && r.derived_allergens.determined === false ? '未確定' : (r.derived_allergens?.contains ?? r.allergens.filter((a: Row) => a.source !== 'advisory')
    .map((a: Row) => a.allergen_id)).map(aName).join('・');
  const advisory = (r: Row) => (r.derived_allergens?.advisory ?? []).map(aName).join('・');

  const rows = items.filter((r) => (!type || r.item_type === type) && (showInactive || r.is_active) && (!q || r.code.includes(q) || r.name.includes(q)));

  const openEdit = async (r: Row) => {
    const d = await get<Row>(`/api/items/${r.id}`);
    const src: Record<number, string> = {};
    for (const a of d.allergens) src[a.allergen_id] = a.source;
    const dim = units.find((u) => u.id === d.base_unit_id)?.dimension;
    const dec = (v: number) => formatMilli(v);
    setEdit({ id: r.id, detail: d, form: { ...d, safety: dec(d.safety_stock_qty), lotMin: dec(d.lot_size_min_qty), lotStep: dec(d.lot_size_step_qty), allergenSrc: src, _dim: dim } });
  };

  const save = useMutation({
    mutationFn: () => {
      const f = edit!.form;
      const m = (s: string) => parseDecimalToMilli(s || '0');
      const payload = {
        code: f.code, name: f.name, item_type: f.item_type, is_set: !!f.is_set && f.item_type === 'product', base_unit_id: Number(f.base_unit_id), default_unit_id: Number(f.default_unit_id),
        expiry_type: f.expiry_type, shelf_life_days: f.shelf_life_days === '' ? null : f.shelf_life_days, provisional_shelf_life_days: f.provisional_shelf_life_days === '' || f.provisional_shelf_life_days == null ? null : Number(f.provisional_shelf_life_days),
        storage_temp: f.storage_temp, default_location_id: f.default_location_id, default_line_id: f.default_line_id,
        safety_stock_qty: m(f.safety), lot_size_min_qty: m(f.lotMin), lot_size_step_qty: m(f.lotStep), lead_days: Number(f.lead_days ?? 0),
        target_yield_permille: f.target_yield_permille === '' ? null : f.target_yield_permille, is_active: !!f.is_active,
        allergens: Object.entries(f.allergenSrc).filter(([, s]) => s).map(([id, source]) => ({ allergen_id: Number(id), source })),
      };
      return edit!.id === null ? post('/api/items', payload) : put(`/api/items/${edit!.id}`, payload);
    },
    onSuccess: () => { setEdit(null); refresh(); },
  });

  const set = (k: string, v: any) => setEdit((e) => (e ? { ...e, form: { ...e.form, [k]: v } } : e));
  const f = edit?.form;
  const isProd = f && (f.item_type === 'product' || f.item_type === 'intermediate');
  const baseDim = f ? units.find((u) => u.id === Number(f.base_unit_id))?.dimension : undefined;

  return (
    <>
      <PageHead id="M01" title="品目マスタ">
        {canEdit && <button className="btn primary" onClick={() => { save.reset(); setEdit({ id: null, form: blank(units) }); }}>＋ 品目を追加</button>}
      </PageHead>
      <div className="card">
        <div className="toolbar">
          <SearchBox value={q} onChange={setQ} />
          <select className="input" value={type} onChange={(e) => setType(e.target.value)}>
            <option value="">すべての区分</option>
            {ITEM_TYPES.map((t) => <option key={t} value={t}>{ITEM_TYPE_LABELS[t]}</option>)}
          </select>
          <label className="check"><input type="checkbox" checked={showInactive} onChange={(e) => setShowInactive(e.target.checked)} /> 無効も表示</label>
        </div>
        <DataTable exportName="items" rows={rows} onRowClick={openEdit} cols={[
          { key: 'code', label: 'コード' }, { key: 'name', label: '品名' },
          { key: 'item_type', label: '区分', render: (r) => <>{ITEM_TYPE_LABELS[r.item_type as ItemType]}{r.is_set && <Badge tone="blue">詰め合わせ</Badge>}</>, csv: (r) => ITEM_TYPE_LABELS[r.item_type as ItemType] + (r.is_set ? '（詰め合わせ）' : '') },
          { key: 'base_unit_id', label: '基準単位', render: (r) => unitName(r.base_unit_id), csv: (r) => unitName(r.base_unit_id) },
          { key: 'expiry_type', label: '期限', render: (r) => EXPIRY_TYPE_LABELS[r.expiry_type as keyof typeof EXPIRY_TYPE_LABELS] + (r.shelf_life_days != null ? ` ${r.shelf_life_days}日` : ''), csv: (r) => `${r.expiry_type} ${r.shelf_life_days ?? ''}` },
          { key: 'lead_days', label: 'リードタイム', render: (r) => `${r.lead_days}日`, csv: (r) => r.lead_days },
          { key: 'safety_stock_qty', label: '安全在庫', className: 'num', render: (r) => fmtQty(r.safety_stock_qty), csv: (r) => fmtQty(r.safety_stock_qty) },
          { key: 'contains', label: '含有アレルゲン', render: contains, csv: contains },
          { key: 'advisory', label: '注意喚起', render: advisory, csv: advisory },
          { key: 'is_active', label: '状態', render: (r) => (r.is_active ? <Badge tone="green">有効</Badge> : <Badge>無効</Badge>), csv: (r) => (r.is_active ? '有効' : '無効') },
          { key: 'provisional_shelf_life_days', label: '暫定期限日数', className: 'num',
            render: (r) => r.provisional_shelf_life_days == null ? (r.item_type === 'material' ? '未設定' : '—') : r.provisional_shelf_life_days },
        ]} />
        {!canEdit && <p className="muted small">この画面の編集権限がありません（閲覧のみ）。</p>}
      </div>

      {edit && f && (
        <Modal wide title={edit.id === null ? '品目の追加' : `品目の編集：${edit.detail?.name}`} onClose={() => setEdit(null)}>
          <form onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
            <div className="form-grid">
              <Field label="品目コード *"><input className="input" required value={f.code} disabled={edit.id !== null} onChange={(e) => set('code', e.target.value)} /></Field>
              <Field label="品名 *"><input className="input" required value={f.name} onChange={(e) => set('name', e.target.value)} /></Field>
              <Field label="区分">
                <select className="input" value={f.item_type} onChange={(e) => { set('item_type', e.target.value); set('allergenSrc', {}); if (e.target.value !== 'product') set('is_set', false); }}>
                  {ITEM_TYPES.map((t) => <option key={t} value={t}>{ITEM_TYPE_LABELS[t]}</option>)}
                </select>
              </Field>
              <Field label="詰め合わせ（セット品）" hint="製品のみ。構成製品と個数は配合（M03）で登録します（D-22）">
                <input type="checkbox" checked={!!f.is_set} disabled={f.item_type !== 'product'} onChange={(e) => set('is_set', e.target.checked)} />
              </Field>
              <Field label="基準単位 *" hint="数量はこの単位の1/1000で保持します。使われている品目では変更できません"><select className="input" value={f.base_unit_id} onChange={(e) => set('base_unit_id', Number(e.target.value))}>{units.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}</select></Field>
              <Field label="既定の入出力単位"><select className="input" value={f.default_unit_id} onChange={(e) => set('default_unit_id', Number(e.target.value))}>{units.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}</select></Field>
              <Field label="期限種別"><select className="input" value={f.expiry_type} onChange={(e) => set('expiry_type', e.target.value)}>{Object.entries(EXPIRY_TYPE_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></Field>
              <Field label="既定期限日数" hint={f.is_set ? '詰め合わせは任意（空欄なら構成ロットの最短期限：D-22）' : '製品・中間品は必須。配合の版で上書きできます（D-04）'}>
                <input className="input" type="number" min={0} value={f.shelf_life_days ?? ''} onChange={(e) => set('shelf_life_days', e.target.value === '' ? null : Number(e.target.value))} />
              </Field>
              {f.item_type === 'material' && <Field label="暫定期限日数（原材料）" hint="入荷時に期限が分からないとき、入荷日＋この日数を仮の期限にします（確認までは使用不可）。0＝入荷日当日、空欄＝未設定（期限の入力が必須）"><input className="input" type="number" min={0} value={f.provisional_shelf_life_days ?? ''} onChange={(e) => set('provisional_shelf_life_days', e.target.value === '' ? null : Number(e.target.value))} /></Field>}
              <Field label="保管温度帯"><select className="input" value={f.storage_temp} onChange={(e) => set('storage_temp', e.target.value)}>{Object.entries(STORAGE_TEMP_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></Field>
              <Field label="既定の保管場所"><select className="input" value={f.default_location_id ?? ''} onChange={(e) => set('default_location_id', e.target.value ? Number(e.target.value) : null)}><option value="">（なし）</option>{locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</select></Field>
              {isProd && <Field label="既定の製造ライン"><select className="input" value={f.default_line_id ?? ''} onChange={(e) => set('default_line_id', e.target.value ? Number(e.target.value) : null)}><option value="">（なし）</option>{lines.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</select></Field>}
              {isProd && <>
                <Field label={`安全在庫（${unitName(Number(f.base_unit_id))}）`} hint="日末に残したい量"><input className="input" value={f.safety} onChange={(e) => set('safety', e.target.value)} /></Field>
                <Field label={`ロットサイズ 最小（${unitName(Number(f.base_unit_id))}）`}><input className="input" value={f.lotMin} onChange={(e) => set('lotMin', e.target.value)} /></Field>
                <Field label={`ロットサイズ 刻み（${unitName(Number(f.base_unit_id))}）`}><input className="input" value={f.lotStep} onChange={(e) => set('lotStep', e.target.value)} /></Field>
                <Field label="製造リードタイム（日）" hint="製造日から出荷・投入に使えるまでの日数（D-29）"><input className="input" type="number" min={0} value={f.lead_days ?? 0} onChange={(e) => set('lead_days', Number(e.target.value))} /></Field>
                <Field label="目標良品率（千分率）" hint="例：990＝99.0%。空欄なら比較しません（D-28）"><input className="input" type="number" min={0} max={1000} value={f.target_yield_permille ?? ''} onChange={(e) => set('target_yield_permille', e.target.value === '' ? null : Number(e.target.value))} /></Field>
              </>}
              <Field label="有効"><input type="checkbox" checked={!!f.is_active} onChange={(e) => set('is_active', e.target.checked)} /></Field>
            </div>
            {baseDim === 'count' && isProd && <p className="muted small">個数の品目は、安全在庫・ロットサイズを整数で入力します。</p>}

            <h4>アレルゲン</h4>
            {isProd && edit.detail?.derived_allergens && (
              <Note kind="info">
                <AllergenView key={edit.id} url={`/api/items/${edit.id}`} initial={edit.detail} />
                <div className="muted small">手動の「含有追加」を足すと、配合の導出に加わります。「注意喚起」は表示用で、切替判定には使いません（D-12）。</div>
              </Note>
            )}
            <div className="allergen-grid">
              {allergens.filter((a) => a.is_active).map((a) => (
                <label key={a.id} className={`allergen-cell ${a.category}`}>
                  <span>{a.name}</span>
                  <select className="input small" value={f.allergenSrc[a.id] ?? ''} onChange={(e) => set('allergenSrc', { ...f.allergenSrc, [a.id]: e.target.value })}>
                    <option value="">―</option>
                    {isProd ? <><option value="manual">含有追加</option><option value="advisory">注意喚起</option></> : <option value="material">含有</option>}
                  </select>
                </label>
              ))}
            </div>
            {edit.id !== null && <p className="muted small">期限日数を変えても、すでに作ったロットの期限は変わりません（D-03）。{isProd && <> 配合は <Link to="/m03">M03</Link> で版管理します。単位換算は <Link to="/m02">M02</Link>。</>}</p>}
            <ErrorBox error={save.error} />
            <div className="form-actions">
              <button type="button" className="btn" onClick={() => setEdit(null)}>キャンセル</button>
              <button className="btn primary" disabled={save.isPending || !canEdit}>{save.isPending ? '保存中…' : '保存'}</button>
            </div>
          </form>
        </Modal>
      )}
    </>
  );
}
