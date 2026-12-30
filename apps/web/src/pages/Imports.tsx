// M08 CSV取り込み：種別 → アップロード → 列マッピング → 検証 → プレビュー → 一括確定（D-14、D-26）
import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { IMPORT_MODE_LABELS, IMPORT_TYPES, IMPORT_TYPE_LABELS, type ImportType } from '@koume/shared';
import { api, ApiError, get, post } from '../api';
import { useCan, useList, useRefresh, type Row } from '../hooks';
import { Badge, DataTable, ErrorBox, Field, Note, PageHead } from '../ui';

const JOB_STATUS = { uploaded: '未検証', validated: '検証済み', committed: '確定済み', failed: '失敗' } as const;

export function Imports() {
  const canRun = useCan()('import.run');
  const refresh = useRefresh();
  const [type, setType] = useState<ImportType>('customers');
  const [encoding, setEncoding] = useState('auto');
  const [file, setFile] = useState<File | null>(null);
  const [job, setJob] = useState<Row | null>(null);
  const [headers, setHeaders] = useState<string[]>([]);
  const [fields, setFields] = useState<Row[]>([]);
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [mode, setMode] = useState<'insert_only' | 'upsert'>('insert_only');
  const [saveName, setSaveName] = useState('');
  const [result, setResult] = useState<Row | null>(null);
  const [committed, setCommitted] = useState<Row | null>(null);
  const { data: saved = [] } = useList<Row[]>(`/api/import-mappings?import_type=${type}`);
  const { data: history = [] } = useList<Row[]>('/api/imports');
  const { data: fdef } = useQuery({ queryKey: ['fields', type], queryFn: () => get<Row>(`/api/imports/fields/${type}`) });

  const reset = () => { setJob(null); setResult(null); setCommitted(null); setHeaders([]); };
  const upload = useMutation({
    mutationFn: () => { const f = new FormData(); f.set('file', file!); f.set('import_type', type); f.set('encoding', encoding); return api<Row>('POST', '/api/imports', f); },
    onSuccess: (r) => { setJob(r.job); setHeaders(r.headers); setFields(r.fields); setMapping(r.suggested_mapping); setResult(null); setCommitted(null); setMode('insert_only'); refresh(); },
  });
  const validate = useMutation({
    mutationFn: () => post<Row>(`/api/imports/${job!.id}/validate`, { mapping, mode, ...(saveName ? { save_mapping_name: saveName } : {}) }),
    onSuccess: (r) => { setResult(r); setJob(r.job); refresh(); },
  });
  const commit = useMutation({
    mutationFn: () => post<Row>(`/api/imports/${job!.id}/commit`),
    onSuccess: (r) => { setCommitted(r.summary); refresh(); },
    // プレビュー後にデータが変わっていて確定が止まったら、古いプレビューを捨てて再検証を促す（D-34）
    onError: (e) => {
      if (e instanceof ApiError && e.details?.stale_rows) {
        setResult(null);
        refresh();
      }
    },
  });
  const rows = useQuery({ queryKey: ['import-rows', job?.id, result?.job?.updated_at, result?.summary], queryFn: () => get<Row>(`/api/imports/${job!.id}/rows?limit=300`), enabled: !!job && !!result });
  const busy = upload.isPending || validate.isPending || commit.isPending;
  const fixedMode = type === 'opening_stock';

  return (
    <>
      <PageHead id="M08" title="CSV取り込み" />
      <p className="muted small">現行システムのデータを移すための受け口です。「検証 → プレビュー → 確定」の順に進み、エラーが0件のときだけ全件が反映されます（途中までの反映はありません）。</p>
      {!canRun && <Note kind="warn">この画面の操作は管理者のみです（閲覧のみ）。</Note>}

      <div className="card">
        <h3>① ファイルを選ぶ</h3>
        <div className="form-grid">
          <Field label="取込種別"><select className="input" value={type} disabled={!canRun || busy} onChange={(e) => { setType(e.target.value as ImportType); reset(); }}>{IMPORT_TYPES.map((t) => <option key={t} value={t}>{IMPORT_TYPE_LABELS[t]}</option>)}</select></Field>
          <Field label="文字コード"><select className="input" value={encoding} disabled={busy} onChange={(e) => { setEncoding(e.target.value); reset(); }}><option value="auto">自動判定（UTF-8／Shift_JIS）</option><option value="utf8">UTF-8</option><option value="cp932">Shift_JIS（CP932）</option></select></Field>
          <Field label="CSVファイル"><input className="input" type="file" accept=".csv,text/csv" disabled={busy} onChange={(e) => { setFile(e.target.files?.[0] ?? null); reset(); }} /></Field>
        </div>
        <div className="row">
          <button className="btn primary" disabled={!file || !canRun || busy} onClick={() => upload.mutate()}>{upload.isPending ? 'アップロード中…' : 'アップロード'}</button>
          <a className="btn" href={`/api/imports/template/${type}`}>テンプレートCSVをダウンロード</a>
          {type === 'customers' && <>
            <a className="btn" href="/api/demo-files/customers_with_error.csv">デモ用：得意先CSV（エラー行あり）</a>
            <a className="btn" href="/api/demo-files/customers_fixed.csv">デモ用：修正版</a>
          </>}
        </div>
        <ErrorBox error={upload.error} />
        {fdef && (
          <details className="cols-def"><summary>標準CSV形式の列定義（{fdef.label}）</summary>
            <table className="table"><thead><tr><th>列名</th><th>内容</th><th>必須</th><th>注記</th></tr></thead>
              <tbody>{fdef.fields.map((f: Row) => <tr key={f.key}><td><code>{f.key}</code></td><td>{f.label}</td><td>{f.required ? '○' : ''}</td><td>{f.note}</td></tr>)}</tbody></table>
          </details>
        )}
      </div>

      {job && (
        <div className="card">
          <h3>② 列の対応づけ <Badge tone="blue">{job.file_name}（{job.encoding === 'cp932' ? 'Shift_JIS' : 'UTF-8'}、{job.total_rows}行）</Badge></h3>
          <div className="row">
            <label>保存済みの対応を使う：
              <select className="input" value="" disabled={busy || !!committed} onChange={(e) => { setResult(null); const m = saved.find((s) => s.id === Number(e.target.value)); if (m) setMapping(Object.fromEntries(headers.map((h) => [h, m.mapping[h] ?? '']))); }}>
                <option value="">（選択）</option>{saved.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select></label>
          </div>
          <table className="table mapping">
            <thead><tr><th>CSVの列名</th><th>本システムの項目</th></tr></thead>
            <tbody>{headers.map((h) => (
              <tr key={h}><td>{h}</td><td>
                <select className="input" value={mapping[h] ?? ''} disabled={busy || !!committed} onChange={(e) => { setResult(null); setMapping({ ...mapping, [h]: e.target.value }); }}>
                  <option value="">（取り込まない）</option>
                  {fields.map((f) => <option key={f.key} value={f.key}>{f.label}{f.required ? ' *' : ''}</option>)}
                </select></td></tr>
            ))}</tbody>
          </table>
          <p className="muted small">{type === 'boms' ? '下書きの版ヘッダは選んだ列だけ更新します。明細はCSVの内容ですべて置き換えます。' : '「取り込まない」にした列は既存の値を維持します。'}新規行では必須の列をすべて選んでください。</p>
          <div className="form-grid">
            <Field label="取込方法" hint={fixedMode ? '期首在庫は「新規のみ」に固定です（二重計上の防止：D-26）' : '配合は「新規＋更新」でも、有効・廃止の版は変更されません（下書きの版として取り込みます：D-26）'}>
              <select className="input" value={fixedMode ? 'insert_only' : mode} disabled={fixedMode || busy || !!committed} onChange={(e) => { setResult(null); setMode(e.target.value as 'insert_only' | 'upsert'); }}>
                {Object.entries(IMPORT_MODE_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
            </Field>
            <Field label="この対応を名前を付けて保存（任意）"><input className="input" value={saveName} onChange={(e) => setSaveName(e.target.value)} placeholder="例：旧システムの得意先出力" /></Field>
          </div>
          <button className="btn primary" disabled={!canRun || busy || !!committed} onClick={() => { setResult(null); commit.reset(); validate.mutate(); }}>{validate.isPending ? '検証中…' : '③ 検証する'}</button>
          <ErrorBox error={validate.error} />
        </div>
      )}

      {result && job && (
        <div className="card">
          <h3>④ プレビュー</h3>
          <div className="summary">
            <div><span>全体</span><strong>{result.summary.total}</strong></div>
            <div><span>新規</span><strong className="ok">{result.summary.insert}</strong></div>
            <div><span>更新</span><strong className="ok">{result.summary.update}</strong></div>
            <div><span>エラー</span><strong className={result.summary.error ? 'ng' : ''}>{result.summary.error}</strong></div>
          </div>
          {result.summary.error > 0 && <Note kind="error">エラーが {result.summary.error} 件あります。このままでは確定できません（反映は0件です）。CSVを直して、もう一度アップロードしてください。 <a href={`/api/imports/${job.id}/errors.csv`}>エラー行をCSVで出力</a></Note>}
          {result.can_commit && !committed && <Note kind="ok">エラーはありません。確定すると {result.summary.insert + result.summary.update} 件がまとめて反映されます。</Note>}
          <DataTable rows={rows.data?.rows ?? []} rowClass={(r) => (r.status === 'error' ? 'row-error' : undefined)} cols={[
            { key: 'row_no', label: '行' },
            { key: 'status', label: '結果', render: (r) => (r.status === 'error' ? <Badge tone="red">エラー</Badge> : <Badge tone="green">{r.action === 'update' ? '更新' : '新規'}</Badge>) },
            { key: 'raw', label: '内容', render: (r) => <span className="small">{Object.entries(r.raw).map(([k, v]) => `${k}=${v}`).join('　')}</span> },
            { key: 'errors', label: 'エラー理由', render: (r) => (r.errors ?? []).map((e: Row) => <div key={e.column + e.message} className="err-text">{e.message}</div>) },
          ]} />
          {rows.data && rows.data.total > 300 && <p className="muted small">先頭300行を表示しています（全{rows.data.total}行）。</p>}
          <div className="form-actions">
            <button className="btn primary" disabled={!result.can_commit || busy || !!committed || !canRun} onClick={() => commit.mutate()}>{commit.isPending ? '反映中…' : '⑤ 確定（一括反映）'}</button>
          </div>
          <ErrorBox error={commit.error} />
          {committed && <Note kind="ok">確定しました：新規 {committed.insert} 件、更新 {committed.update} 件を反映しました。</Note>}
        </div>
      )}

      {!result && <ErrorBox error={commit.error} />}

      <div className="card">
        <h3>取込履歴</h3>
        <DataTable rows={history} empty="取込履歴はまだありません" cols={[
          { key: 'id', label: 'No.' }, { key: 'import_type', label: '種別', render: (r) => IMPORT_TYPE_LABELS[r.import_type as ImportType] }, { key: 'file_name', label: 'ファイル' },
          { key: 'status', label: '状態', render: (r) => <Badge tone={r.status === 'committed' ? 'green' : 'gray'}>{JOB_STATUS[r.status as keyof typeof JOB_STATUS]}</Badge> },
          { key: 'counts', label: '新規／更新／エラー', render: (r) => `${r.insert_count}／${r.update_count}／${r.error_count}` },
          { key: 'committed_at', label: '確定日時', render: (r) => (r.committed_at ? String(r.committed_at).replace('T', ' ').slice(0, 19) : '') },
        ]} />
      </div>
    </>
  );
}
