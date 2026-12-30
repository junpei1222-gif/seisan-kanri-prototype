import { useState } from 'react';
import { useItems, useList, type Row } from '../hooks';
import { Badge, ErrorBox, Note } from '../ui';

// M01・M03 共通。評価日の変更で編集中の品目・下書きを再初期化しない。
export function AllergenView({ url, initial }: { url: string; initial: Row }) {
  const [date, setDate] = useState('');
  const businessDate = initial.derived_allergens.evaluationDate;
  const query = useList<Row>(`${url}?evaluation_date=${date}`, !!date);
  const detail = date ? query.data : initial;
  const derived = detail?.derived_allergens;
  const { data: allergens = [] } = useList<Row[]>('/api/allergens');
  const { data: items = [] } = useItems();
  const name = (id: number) => allergens.find((a) => a.id === id)?.name ?? id;
  const itemName = (id: number) => items.find((i) => i.id === id)?.name ?? id;
  return (
    <div>
      <div className="row small">
        <label>評価日 <input className="input" type="date" min="0100-01-01" max="9999-12-31" value={date || businessDate}
          onChange={(e) => setDate(e.target.value === businessDate ? '' : e.target.value)} /></label>
        <span className="muted">保存済みの内容を評価します。日付を消すと業務日付に戻ります。</span>
      </div>
      {date && query.isError ? <ErrorBox error={query.error} /> : !derived ? <p>読み込み中…</p> : (
        <>
          {detail?.derived_from_version_no && <div>配合 第{detail.derived_from_version_no}版</div>}
          {!derived.determined && (
            <Note kind="error">
              含有は<strong>未確定</strong>です。{derived.unresolved.map((u: Row) =>
                `${itemName(u.itemId)}（${u.reason === 'overlap' ? '版が重複' : '有効版なし'}）`).join('、')}
            </Note>
          )}
          <div>含有{!derived.determined && '（確定できた分のみ）'}　
            {derived.contains.length ? derived.contains.map((id: number) => <Badge key={id} tone="red">{name(id)}</Badge>) : derived.determined ? 'なし' : '—'}</div>
          <div className="muted small">注意喚起（表示用）　{derived.advisory.length ? derived.advisory.map(name).join('・') : 'なし'}</div>
          {derived.cycleDetected && <Note kind="error">構成に循環参照があります</Note>}
        </>
      )}
    </div>
  );
}
