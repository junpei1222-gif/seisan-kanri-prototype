// M02 単位・単位換算
import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { UNIT_DIMENSION_LABELS } from '@koume/shared';
import { formatMilli, parseDecimalToMilli } from '@koume/domain';
import { del, post, put } from '../api';
import { Crud } from '../Crud';
import { useCan, useConversions, useItems, useRefresh, useUnits, type Row } from '../hooks';
import { Badge, DataTable, ErrorBox, Field, Modal, Note, PageHead, useConfirm } from '../ui';

export function Units() {
  const canEdit = useCan()('unit.write');
  const { data: units = [] } = useUnits();
  const { data: items = [] } = useItems();
  const { data: convs = [] } = useConversions();
  const [tab, setTab] = useState<'conv' | 'units' | 'test'>('conv');
  return (
    <>
      <PageHead id="M02" title="単位・単位換算" />
      <div className="tabs">
        <button className={tab === 'conv' ? 'active' : ''} onClick={() => setTab('conv')}>換算</button>
        <button className={tab === 'test' ? 'active' : ''} onClick={() => setTab('test')}>換算テスト</button>
        <button className={tab === 'units' ? 'active' : ''} onClick={() => setTab('units')}>単位マスタ</button>
      </div>
      {tab === 'units' && (
        <Crud endpoint="/api/units" entityLabel="単位" exportName="units" canEdit={canEdit} defaults={{ code: '', name: '', dimension: 'weight' }}
          cols={[{ key: 'code', label: 'コード' }, { key: 'name', label: '名称' }, { key: 'dimension', label: '種別', render: (r) => UNIT_DIMENSION_LABELS[r.dimension as keyof typeof UNIT_DIMENSION_LABELS], csv: (r) => r.dimension }]}
          fields={[
            { key: 'code', label: 'コード', type: 'text', required: true, readOnlyOnEdit: true }, { key: 'name', label: '名称', type: 'text', required: true },
            { key: 'dimension', label: '種別', type: 'select', options: Object.entries(UNIT_DIMENSION_LABELS).map(([value, label]) => ({ value, label })) },
          ]} />
      )}
      {tab === 'conv' && <Conversions units={units} items={items} convs={convs} canEdit={canEdit} />}
      {tab === 'test' && <ConvTest units={units} items={items} />}
    </>
  );
}

function Conversions({ units, items, convs, canEdit }: { units: Row[]; items: Row[]; convs: Row[]; canEdit: boolean }) {
  const [scope, setScope] = useState<string>('common');
  const item = scope === 'common' ? null : items.find((i) => i.id === Number(scope)) ?? null;
  const rows = convs.filter((c) => (scope === 'common' ? c.item_id === null : c.item_id === Number(scope)));
  const uname = (id: number) => units.find((u) => u.id === id)?.name ?? '';
  const [edit, setEdit] = useState<{ id: number | null; form: Row } | null>(null);
  const refresh = useRefresh();
  const { confirm, dialog } = useConfirm();
  const [warn, setWarn] = useState<string[]>([]);
  const save = useMutation({
    mutationFn: () => {
      const f = edit!.form;
      const payload = { item_id: item?.id ?? null, from_unit_id: Number(f.from_unit_id), to_unit_id: item ? item.base_unit_id : Number(f.to_unit_id), factor_milli: parseDecimalToMilli(String(f.factor)), is_approximate: !!f.is_approximate };
      return edit!.id === null ? post('/api/unit-conversions', payload) : put(`/api/unit-conversions/${edit!.id}`, payload);
    },
    onSuccess: (r: Row) => { setWarn(r.warnings ?? []); setEdit(null); refresh(); },
  });
  const remove = useMutation({ mutationFn: (id: number) => del(`/api/unit-conversions/${id}`), onSuccess: refresh });
  const open = (c?: Row) => {
    save.reset();
    setEdit(c
      ? { id: c.id, form: { from_unit_id: c.from_unit_id, to_unit_id: c.to_unit_id, factor: formatMilli(c.factor_milli), is_approximate: c.is_approximate } }
      : { id: null, form: { from_unit_id: units[0]?.id, to_unit_id: units[0]?.id, factor: '1', is_approximate: false } });
  };
  const doSave = () => (edit?.id !== null
    ? confirm(<p>換算の係数を変更します。<strong>入数を変更しても、すでに登録した伝票の入力値と換算結果は変わりません</strong>（数量は登録時に換算して保存済みのため）。以降の入力から新しい係数で換算されます。</p>, () => save.mutate())
    : save.mutate());
  const set = (k: string, v: any) => setEdit((e) => (e ? { ...e, form: { ...e.form, [k]: v } } : e));
  return (
    <div className="card">
      <div className="toolbar">
        <select className="input" value={scope} onChange={(e) => setScope(e.target.value)}>
          <option value="common">共通換算（全品目共通：kg → g など）</option>
          {items.filter((i) => i.is_active).map((i) => <option key={i.id} value={i.id}>{i.code} {i.name}（品目別）</option>)}
        </select>
        {canEdit && <button className="btn primary" onClick={() => open()}>＋ 換算を追加</button>}
      </div>
      <p className="muted small">{item ? `${item.name} の基準単位は「${uname(item.base_unit_id)}」です。品目別の換算は「1 ○○ ＝ ◇◇ ${uname(item.base_unit_id)}」の形で登録します。` : '共通換算は同じ種別の単位どうし（例：kg と g）で、同じ換算元は1件までです。'}</p>
      {warn.map((w) => <Note key={w} kind="warn">{w}</Note>)}
      <DataTable exportName="unit_conversions" rows={rows} onRowClick={canEdit ? open : undefined} cols={[
        { key: 'from', label: '換算元', render: (r) => `1 ${uname(r.from_unit_id)}`, csv: (r) => uname(r.from_unit_id) },
        { key: 'to', label: '＝', render: (r) => `${formatMilli(r.factor_milli)} ${uname(r.to_unit_id)}`, csv: (r) => `${formatMilli(r.factor_milli)} ${uname(r.to_unit_id)}` },
        { key: 'approx', label: '概算', render: (r) => (r.is_approximate ? <Badge tone="orange">概算（目安のみ）</Badge> : ''), csv: (r) => (r.is_approximate ? '概算' : '') },
        { key: 'ops', label: '', render: (r) => canEdit && <button className="btn small danger" onClick={(e) => { e.stopPropagation(); confirm(<p>この換算を削除します。登録済みの伝票の数量は変わりません。</p>, () => remove.mutate(r.id)); }}>削除</button> },
      ]} />
      <ErrorBox error={remove.error} />
      {edit && (
        <Modal title={edit.id === null ? '換算の追加' : '換算の編集'} onClose={() => setEdit(null)}>
          <form onSubmit={(e) => { e.preventDefault(); doSave(); }}>
            <div className="form-grid">
              <Field label="換算元の単位"><select className="input" value={edit.form.from_unit_id} onChange={(e) => set('from_unit_id', Number(e.target.value))}>{units.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}</select></Field>
              <Field label="換算先の単位">
                {item ? <input className="input" disabled value={`${uname(item.base_unit_id)}（基準単位）`} />
                  : <select className="input" value={edit.form.to_unit_id} onChange={(e) => set('to_unit_id', Number(e.target.value))}>{units.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}</select>}
              </Field>
              <Field label="係数（1 換算元 ＝ 係数 換算先）" hint="小数3桁まで"><input className="input" value={edit.form.factor} onChange={(e) => set('factor', e.target.value)} /></Field>
              {item && <Field label="概算" hint="例：鶏卵 1個≒60g。表示と目安の計算にだけ使い、在庫・投入・出荷の数量入力には使えません（D-08）"><input type="checkbox" checked={!!edit.form.is_approximate} onChange={(e) => set('is_approximate', e.target.checked)} /></Field>}
            </div>
            <ErrorBox error={save.error} />
            <div className="form-actions"><button type="button" className="btn" onClick={() => setEdit(null)}>キャンセル</button><button className="btn primary">保存</button></div>
          </form>
        </Modal>
      )}
      {dialog}
    </div>
  );
}

function ConvTest({ units, items }: { units: Row[]; items: Row[] }) {
  const [itemId, setItemId] = useState<number>(items.find((i) => i.item_type === 'product')?.id ?? items[0]?.id);
  const [value, setValue] = useState('3');
  const [from, setFrom] = useState<number | ''>('');
  const [to, setTo] = useState<number | ''>('');
  const item = items.find((i) => i.id === itemId);
  const run = useMutation({ mutationFn: () => post('/api/unit-conversions/test', { item_id: itemId, value, from_unit_id: Number(from || item?.default_unit_id), ...(to ? { to_unit_id: Number(to) } : {}) }) });
  const r = run.data as Row | undefined;
  return (
    <div className="card">
      <p className="muted small">「3ケース＝？個」のように換算を試せます。逆向き（100個＝？箱）は割り算で求め、端数は「16箱＋4個」のように包装の段で示します。</p>
      <div className="form-grid">
        <Field label="品目"><select className="input" value={itemId} onChange={(e) => setItemId(Number(e.target.value))}>{items.map((i) => <option key={i.id} value={i.id}>{i.code} {i.name}</option>)}</select></Field>
        <Field label="数値"><input className="input" value={value} onChange={(e) => setValue(e.target.value)} /></Field>
        <Field label="単位"><select className="input" value={from} onChange={(e) => setFrom(e.target.value ? Number(e.target.value) : '')}><option value="">（既定の単位）</option>{units.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}</select></Field>
        <Field label="換算先の単位"><select className="input" value={to} onChange={(e) => setTo(e.target.value ? Number(e.target.value) : '')}><option value="">（基準単位）</option>{units.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}</select></Field>
      </div>
      <button className="btn primary" onClick={() => run.mutate()}>換算する</button>
      <ErrorBox error={run.error} />
      {r && (
        <div className="result-box">
          <div>基準単位での数量：<strong>{r.base_display}</strong>{r.approximate && <Badge tone="orange">概算</Badge>}</div>
          {r.result && <div>換算結果：<strong>{r.result.value} {r.result.unit}</strong>{r.result.approximate && <Badge tone="orange">概算（目安）</Badge>}</div>}
          {r.breakdown_text && <div>包装の段で表すと：<strong>{r.breakdown_text}</strong></div>}
          {r.warnings.map((w: string) => <Note key={w} kind="warn">{w}</Note>)}
        </div>
      )}
    </div>
  );
}
