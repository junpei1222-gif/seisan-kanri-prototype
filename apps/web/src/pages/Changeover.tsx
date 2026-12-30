// T02 アレルゲン切替確認。ライン切替時の洗浄・確認を2名（別人）で記録し、記録がない限り製造を始められないようにする（D-11、4.4項6）。
import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useNavigate, useSearchParams, Link } from 'react-router-dom';
import { SWAB_TEST_LABELS } from '@koume/shared';
import { get, post } from '../api';
import { Badge, ErrorBox, Note, PageHead } from '../ui';
import { useCan, useRefresh, type Row } from '../hooks';
import { FloorBoard } from './FloorTop';

const STATE_TEXT: Record<string, string> = {
  not_required: '切替確認は不要です', ok: '有効なOKの記録があります（開始できます）', missing: 'この組み合わせの記録がありません', ng: '直近の記録がNGです。再洗浄後に再確認してください', mismatch: '記録後に含有が変わりました。現在の除去対象で記録し直してください',
};

export function Changeover() {
  const [sp] = useSearchParams();
  const orderId = Number(sp.get('order')) || null;
  if (!orderId) {
    return (
      <div className="tablet">
        <PageHead id="T02" title="アレルゲン切替確認" />
        <Note>切替確認を記録する指示を選んでください（現場トップのカードからも開けます）。</Note>
        <FloorBoard pickPath={(c) => (c.kind === 'overdue' || c.draft?.stale ? null : `/t02?order=${c.order_id}`)} />
      </div>
    );
  }
  return <ChangeoverTarget orderId={orderId} />;
}

function ChangeoverTarget({ orderId }: { orderId: number }) {
  const q = useQuery<Row>({ queryKey: ['floor', 'changeover', orderId], queryFn: () => get(`/api/floor/orders/${orderId}/changeover`) });
  const d = q.data;
  if (q.isLoading || !d) return <div className="tablet"><PageHead id="T02" title="アレルゲン切替確認" /><ErrorBox error={q.error} /></div>;
  return <ChangeoverForm key={d.target} orderId={orderId} d={d} />;
}

function ChangeoverForm({ orderId, d }: { orderId: number; d: Row }) {
  const nav = useNavigate();
  const can = useCan();
  const refresh = useRefresh();
  const [checks, setChecks] = useState<Record<string, boolean>>({});
  const [swab, setSwab] = useState<'not_done' | 'pass' | 'fail'>('not_done');
  const [performer, setPerformer] = useState<number | null>(null);
  const [confirmer, setConfirmer] = useState<number | null>(null);
  const [note, setNote] = useState('');
  const save = useMutation({
    mutationFn: (result: 'ok' | 'ng') => post('/api/floor/changeover-checks', { production_order_id: orderId, expected_target: d.target, performed_by: performer, confirmed_by: confirmer, checklist: checks, swab_test_result: swab, result, note }),
    onSuccess: (_r, result) => { refresh(); setChecks({}); setSwab('not_done'); setNote(''); if (result === 'ok') nav(`/t03?order=${orderId}`); },
  });
  const allChecked = d.checklist.every((c: Row) => checks[c.key]);
  const people = !!performer && !!confirmer && performer !== confirmer;
  const ng = d.history.filter((h: Row) => h.result === 'ng');
  return (
    <div className="tablet">
      <PageHead id="T02" title="アレルゲン切替確認"><Link className="btn" to={`/t03?order=${orderId}`}>製造実績入力へ</Link></PageHead>
      <ErrorBox error={save.error} />
      {ng.length > 0 && <Note kind="warn">同じ組み合わせの過去のNG記録：{ng.map((h: Row) => `${h.performed_at.slice(0, 16).replace('T', ' ')}（${h.performed_by_name}・${h.confirmed_by_name}）${h.note ? '「' + h.note + '」' : ''}`).join(' ／ ')}</Note>}
      <div className={`alert ${d.state === 'ok' || d.state === 'not_required' ? 'ok' : 'warn'}`}>{STATE_TEXT[d.state]}</div>
      <div className="changeover-grid">
        <div className="card">
          <h3>直前の製造品</h3>
          {d.prev ? <>
            <div className="big">{d.prev.item_name}</div>
            <div>ロット {d.prev.lot_no}</div>
            <div>実際の含有：{d.prev.allergen_names.length ? d.prev.allergen_names.map((n: string) => <Badge key={n} tone="red">{n}</Badge>) : 'なし'}</div>
          </> : <div>このラインの製造実績はまだありません（初回）。</div>}
        </div>
        <div className="card">
          <h3>次の製造品</h3>
          <div className="big">{d.order.item_name}</div>
          <div>{d.order.order_no}・確定回 {d.order.release_no}・{d.line?.name}</div>
          <div>含有：{d.order.allergen_names.length ? d.order.allergen_names.map((n: string) => <Badge key={n} tone="blue">{n}</Badge>) : 'なし'}</div>
        </div>
        <div className="card removal">
          <h3>除去が必要なアレルゲン</h3>
          <div className="big removal-names">{d.removed_allergen_names.length ? d.removed_allergen_names.join('・') : (d.required ? 'なし（品目切替の確認）' : 'なし')}</div>
          <p className="muted small">注意喚起（{d.advisory_names.length ? d.advisory_names.join('・') : 'なし'}）は表示用で、除去対象の判定には使いません。</p>
        </div>
      </div>
      <div className="card">
        <h3>チェックリスト</h3>
        <div className="check-grid">
          {d.checklist.map((c: Row) => (
            <button key={c.key} className={`tap-check${checks[c.key] ? ' on' : ''}`} onClick={() => setChecks({ ...checks, [c.key]: !checks[c.key] })} aria-pressed={!!checks[c.key]}>{checks[c.key] ? '✔ ' : '□ '}{c.label}</button>
          ))}
        </div>
        <div className="row">
          <span>拭き取り検査：</span>
          {(['not_done', 'pass', 'fail'] as const).map((k) => <button key={k} className={`tap-choice${swab === k ? ' on' : ''}`} onClick={() => setSwab(k)}>{SWAB_TEST_LABELS[k]}</button>)}
        </div>
        <h3>実施者</h3>
        <div className="tiles">{d.users.map((u: Row) => <button key={u.id} className={`tile${performer === u.id ? ' current' : ''}`} onClick={() => setPerformer(u.id)}><span className="tile-name">{u.name}</span></button>)}</div>
        <h3>確認者（実施者とは別の人）</h3>
        <div className="tiles">{d.users.map((u: Row) => <button key={u.id} className={`tile${confirmer === u.id ? ' current' : ''}`} disabled={u.id === performer} onClick={() => setConfirmer(u.id)}><span className="tile-name">{u.name}</span></button>)}</div>
        <label className="field"><span className="field-label">備考</span><input className="input big-input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="NGの内容など" /></label>
      </div>
      <div className="floor-actions">
        <button className="btn big danger" disabled={!can('floor.work') || !people || save.isPending} onClick={() => save.mutate('ng')}>NGとして保存</button>
        <button className="btn big primary" disabled={!can('floor.work') || !people || !allChecked || swab === 'fail' || save.isPending} onClick={() => save.mutate('ok')}>OK（確認完了）</button>
      </div>
      {!people && <p className="muted">実施者と確認者を別の人で選んでください。</p>}
      {d.history.length > 0 && (
        <details className="card"><summary>この組み合わせの記録（{d.history.length}件）</summary>
          <table className="table small-table"><tbody>{d.history.map((h: Row) => <tr key={h.id}><td>{h.result === 'ok' ? <Badge tone="green">OK</Badge> : <Badge tone="red">NG</Badge>}</td><td>{h.performed_at.slice(0, 16).replace('T', ' ')}</td><td>{h.performed_by_name}／{h.confirmed_by_name}</td><td>{h.removed_allergen_names.join('・') || '—'}</td><td>{h.note}</td></tr>)}</tbody></table>
        </details>
      )}
    </div>
  );
}
