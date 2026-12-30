// T01 現場トップ（本日の製造指示）。自分のラインで今日作るものを一目で分かるようにする（3.6）。
// 製造中の指示は先頭に固定表示し、同じラインで別の指示が製造中の間は他のカードを開始できない（D-11）。
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { get } from '../api';
import { Badge, ErrorBox, Note, PageHead, fmtQty } from '../ui';
import { useMe, type Row } from '../hooks';

const LINE_KEY = 'koume_floor_line';

/** カードを押したときの行き先。切替確認が要る指示は先にT02へ誘導する（3.6）。開始できないカードは null */
export function cardTarget(c: Row): string | null {
  if (c.kind === 'overdue') return null;
  if (c.blocked_code === 'changeover') return `/t02?order=${c.order_id}`;
  if (c.kind === 'in_progress') return c.can_start ? `/t03?order=${c.order_id}` : null;
  return c.can_start ? `/t03?order=${c.order_id}` : null;
}

const KIND_LABEL: Record<string, string> = { in_progress: '製造中', today: '本日の指示', overdue: '予定日超過' };

export function FloorBoard({ pickPath }: { pickPath?: (c: Row) => string | null }) {
  const nav = useNavigate();
  const [lineId, setLineId] = useState<number | null>(() => Number(localStorage.getItem(LINE_KEY)) || null);
  const board = useQuery<Row>({ queryKey: ['floor', 'board', lineId], queryFn: () => get(`/api/floor/board${lineId ? `?line_id=${lineId}` : ''}`), refetchInterval: 15000 });
  const b = board.data;
  const target = pickPath ?? cardTarget;
  return (
    <>
      <ErrorBox error={board.error} />
      {b && (
        <>
          <div className="floor-lines" role="tablist" aria-label="ライン">
            {b.lines.map((l: Row) => (
              <button key={l.id} className={`floor-line${b.line?.id === l.id ? ' active' : ''}`} onClick={() => { setLineId(l.id); localStorage.setItem(LINE_KEY, String(l.id)); }}>
                {l.name}<small>{l.code}</small>
              </button>
            ))}
          </div>
          {b.cards.length === 0 && <Note>{b.line?.name ?? 'このライン'}の本日（{b.business_date}）の製造指示はありません。</Note>}
          <div className="floor-cards">
            {b.cards.map((c: Row) => {
              const to = target(c);
              return (
                <button key={c.order_id} className={`floor-card ${c.kind}${to ? '' : ' disabled'}`} disabled={!to} onClick={() => to && nav(to)}>
                  <div className="floor-card-head">
                    <Badge tone={c.kind === 'in_progress' ? 'orange' : c.kind === 'overdue' ? 'gray' : 'blue'}>{KIND_LABEL[c.kind]}</Badge>
                    <span className="muted">{c.order_no}・確定回 {c.release_no}</span>
                  </div>
                  <div className="floor-card-name">{c.item_name}</div>
                  <div className="floor-card-qty">{fmtQty(c.planned_qty)}<small>{c.unit_name}</small></div>
                  <div className="floor-card-meta">
                    登録済み <strong>{fmtQty(c.registered_qty)}</strong> {c.unit_name}　第{c.version_no ?? '—'}版　製造予定日 {c.planned_date}
                  </div>
                  <div className="floor-card-meta">
                    アレルゲン：{c.allergen_names.length ? c.allergen_names.map((n: string) => <Badge key={n} tone="red">{n}</Badge>) : 'なし'}
                  </div>
                  {c.changeover?.required && c.changeover.state !== 'ok' && (
                    <div className="floor-card-warn">切替確認が必要です（除去：{c.changeover.removed_names.length ? c.changeover.removed_names.join('・') : '品目切替の確認'}）→ 押すと切替確認へ</div>
                  )}
                  {c.changeover?.required && c.changeover.state === 'ok' && <div className="floor-card-ok">切替確認 OK 済み</div>}
                  {c.kind === 'in_progress' && <div className="floor-card-note">{c.draft ? (c.draft.stale ? `製造日 ${c.draft.business_date} の下書きがあります（中止のみ）` : '下書きがあります（再開）') : '続けて次のロットを作れます'}</div>}
                  {c.kind === 'overdue' && <div className="floor-card-warn">予定日超過：計画担当が日付を変更して確定し直してください</div>}
                  {c.kind === 'today' && !to && c.blocked_reason && c.blocked_code !== 'changeover' && <div className="floor-card-warn">{c.blocked_reason}</div>}
                  {c.kind === 'in_progress' && !c.draft && !c.can_start && c.blocked_code !== 'changeover' && <div className="floor-card-warn">{c.blocked_reason}</div>}
                </button>
              );
            })}
          </div>
        </>
      )}
    </>
  );
}

export function FloorTop() {
  const { data: me } = useMe();
  return (
    <div className="tablet">
      <PageHead id="T01" title="現場トップ（本日の製造指示）" />
      <p className="muted">業務日付 {me?.settings.business_date}。ラインを選び、作る指示のカードを押してください。</p>
      <FloorBoard />
    </div>
  );
}
