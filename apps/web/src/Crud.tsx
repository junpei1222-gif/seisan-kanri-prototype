// 単純なマスタ（得意先・仕入先・ライン・保管場所・アレルゲン・単位）の共通画面：一覧・検索・CSV出力・登録・編集
import { useState, type ReactNode } from 'react';
import { useMutation } from '@tanstack/react-query';
import { put, post } from './api';
import { useList, useRefresh, type Row } from './hooks';
import { DataTable, ErrorBox, Field, Modal, SearchBox, type Col } from './ui';

export type FieldDef =
  | { key: string; label: string; type: 'text' | 'number' | 'date'; required?: boolean; hint?: ReactNode; readOnlyOnEdit?: boolean }
  | { key: string; label: string; type: 'select'; options: { value: string | number; label: string }[]; required?: boolean; nullable?: boolean; hint?: ReactNode }
  | { key: string; label: string; type: 'bool'; hint?: ReactNode };

export function Crud({ endpoint, entityLabel, cols, fields, defaults, canEdit, searchKeys = ['code', 'name'], exportName, toPayload, fromRow, extraFormTop, extraFields }: {
  endpoint: string; entityLabel: string; cols: Col[]; fields: FieldDef[]; defaults: Row; canEdit: boolean; searchKeys?: string[]; exportName: string;
  toPayload?: (form: Row) => Row; fromRow?: (row: Row) => Row; extraFormTop?: ReactNode;
  /** フォームに追加で出す項目（個別描画）。form と setter を受け取る */
  extraFields?: (form: Row, set: (k: string, v: any) => void) => ReactNode;
}) {
  const { data = [], isLoading } = useList<Row[]>(endpoint);
  const refresh = useRefresh();
  const [q, setQ] = useState('');
  const [editing, setEditing] = useState<{ id: number | null; form: Row } | null>(null);
  const save = useMutation({
    mutationFn: async () => {
      const payload = toPayload ? toPayload(editing!.form) : editing!.form;
      return editing!.id === null ? post(endpoint, payload) : put(`${endpoint}/${editing!.id}`, payload);
    },
    onSuccess: () => { setEditing(null); refresh(); },
  });
  const rows = data.filter((r) => !q || searchKeys.some((k) => String(r[k] ?? '').includes(q)));
  const set = (k: string, v: any) => setEditing((e) => (e ? { ...e, form: { ...e.form, [k]: v } } : e));
  return (
    <div className="card">
      <div className="toolbar">
        <SearchBox value={q} onChange={setQ} />
        {canEdit && <button className="btn primary" onClick={() => { save.reset(); setEditing({ id: null, form: { ...defaults } }); }}>＋ {entityLabel}を追加</button>}
      </div>
      {isLoading ? <p className="muted">読み込み中…</p> : (
        <DataTable cols={cols} rows={rows} exportName={exportName} onRowClick={canEdit ? (r) => { save.reset(); setEditing({ id: r.id, form: fromRow ? fromRow(r) : { ...r } }); } : undefined} />
      )}
      {!canEdit && <p className="muted small">この画面の編集権限がありません（閲覧のみ）。</p>}
      {editing && (
        <Modal title={`${entityLabel}${editing.id === null ? 'の追加' : 'の編集'}`} onClose={() => setEditing(null)}>
          <form onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
            {extraFormTop}
            <div className="form-grid">
              {fields.map((f) => (
                <Field key={f.key} label={f.label + (('required' in f && f.required) ? ' *' : '')} hint={f.hint}>
                  {f.type === 'bool' ? (
                    <input type="checkbox" checked={!!editing.form[f.key]} onChange={(e) => set(f.key, e.target.checked)} />
                  ) : f.type === 'select' ? (
                    <select className="input" value={editing.form[f.key] ?? ''} onChange={(e) => set(f.key, e.target.value === '' ? null : (typeof f.options[0]?.value === 'number' ? Number(e.target.value) : e.target.value))}>
                      {f.nullable && <option value="">（なし）</option>}
                      {f.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                    </select>
                  ) : (
                    <input className="input" type={f.type} value={editing.form[f.key] ?? ''} required={f.required}
                      disabled={f.type !== 'number' && 'readOnlyOnEdit' in f && !!f.readOnlyOnEdit && editing.id !== null}
                      onChange={(e) => set(f.key, f.type === 'number' ? (e.target.value === '' ? null : Number(e.target.value)) : e.target.value)} />
                  )}
                </Field>
              ))}
            </div>
            {extraFields?.(editing.form, set)}
            <ErrorBox error={save.error} />
            <div className="form-actions">
              <button type="button" className="btn" onClick={() => setEditing(null)}>キャンセル</button>
              <button className="btn primary" disabled={save.isPending}>{save.isPending ? '保存中…' : '保存'}</button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}
