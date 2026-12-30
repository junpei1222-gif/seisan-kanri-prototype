import { useState, type ReactNode } from 'react';
import { formatMilli } from '@koume/domain';
import type { Row } from './hooks';

export const fmtQty = (milli: number | null | undefined) => (milli == null ? '' : formatMilli(milli));

/** 期限不要と期限未設定を区別する。移行前の種別変更で残った日付も隠さない。 */
export function fmtExpiry(lot: Row): string {
  if (lot.expiry_type === 'none') return lot.expiry_date ? lot.expiry_date + '（種別なし・要確認）' : 'なし';
  return lot.expiry_date ?? '未設定';
}

export function Modal({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  return (
    <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className={`modal${wide ? ' wide' : ''}`} role="dialog" aria-label={title}>
        <div className="modal-head"><h3>{title}</h3><button className="btn ghost" onClick={onClose} aria-label="閉じる">✕</button></div>
        <div className="modal-body">{children}</div>
      </div>
    </div>
  );
}

export function Field({ label, children, hint, wide }: { label: string; children: ReactNode; hint?: ReactNode; wide?: boolean }) {
  return (
    <label className={`field${wide ? ' wide' : ''}`}>
      <span className="field-label">{label}</span>
      {children}
      {hint && <span className="hint">{hint}</span>}
    </label>
  );
}

export const ErrorBox = ({ error }: { error: unknown }) => (error ? <div className="alert error" role="alert">{(error as Error).message}</div> : null);
export const Note = ({ children, kind = 'info' }: { children: ReactNode; kind?: 'info' | 'warn' | 'error' | 'ok' }) => <div className={`alert ${kind}`}>{children}</div>;

export function Badge({ children, tone = 'gray' }: { children: ReactNode; tone?: 'gray' | 'green' | 'orange' | 'red' | 'blue' }) {
  return <span className={`badge ${tone}`}>{children}</span>;
}

export function PageHead({ id, title, children }: { id: string; title: string; children?: ReactNode }) {
  return (
    <div className="page-head">
      <div><span className="screen-id">{id}</span><h2>{title}</h2></div>
      <div className="page-actions">{children}</div>
    </div>
  );
}

export interface Col<T = Row> { key: string; label: string; render?: (r: T) => ReactNode; csv?: (r: T) => string | number; className?: string }

export function downloadCsv(name: string, header: string[], rows: (string | number)[][]) {
  const esc = (v: unknown) => { const s = String(v ?? ''); return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const body = '﻿' + [header, ...rows].map((r) => r.map(esc).join(',')).join('\r\n') + '\r\n';
  const url = URL.createObjectURL(new Blob([body], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url; a.download = name; a.click();
  URL.revokeObjectURL(url);
}

export function DataTable<T extends Row>({ cols, rows, onRowClick, exportName, empty, rowClass }: {
  cols: Col<T>[]; rows: T[]; onRowClick?: (r: T) => void; exportName?: string; empty?: string; rowClass?: (r: T) => string | undefined;
}) {
  return (
    <div className="table-wrap">
      {exportName && (
        <div className="table-tools">
          <span className="muted">{rows.length} 件</span>
          <button className="btn small" onClick={() => downloadCsv(`${exportName}.csv`, cols.map((c) => c.label), rows.map((r) => cols.map((c) => (c.csv ? c.csv(r) : (r[c.key] as string | number) ?? ''))))}>CSV出力</button>
        </div>
      )}
      <table className="table">
        <thead><tr>{cols.map((c) => <th key={c.key} className={c.className}>{c.label}</th>)}</tr></thead>
        <tbody>
          {rows.length === 0 && <tr><td colSpan={cols.length} className="empty">{empty ?? 'データがありません'}</td></tr>}
          {rows.map((r, i) => (
            <tr key={(r.id as number) ?? i} className={`${onRowClick ? 'clickable ' : ''}${rowClass?.(r) ?? ''}`} onClick={onRowClick ? () => onRowClick(r) : undefined}>
              {cols.map((c) => <td key={c.key} className={c.className}>{c.render ? c.render(r) : (r[c.key] as ReactNode)}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function SearchBox({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder?: string }) {
  return <input className="input search" type="search" value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder ?? '検索（コード・名称）'} />;
}

export function useConfirm() {
  const [state, setState] = useState<{ msg: ReactNode; ok: () => void } | null>(null);
  const confirm = (msg: ReactNode, ok: () => void) => setState({ msg, ok });
  const dialog = state && (
    <Modal title="確認" onClose={() => setState(null)}>
      <div className="confirm-msg">{state.msg}</div>
      <div className="form-actions"><button className="btn" onClick={() => setState(null)}>やめる</button><button className="btn primary" onClick={() => { const f = state.ok; setState(null); f(); }}>実行する</button></div>
    </Modal>
  );
  return { confirm, dialog };
}
