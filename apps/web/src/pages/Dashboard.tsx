import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { put } from '../api';
import { useCan, useList, useMe, useRefresh, type Row } from '../hooks';
import { Badge, ErrorBox, Field, Modal, Note, PageHead } from '../ui';
import { fmtExpiry, fmtQty } from '../ui';

/** 含有が未確定のロット（期首の移行ロットなど）：含有を設定するまで使用可否判定は「要確認」で、製造投入の候補に出ない（D-33） */
function AllergenPendingCard({ rows, confirmedNone = [] }: { rows: Row[]; confirmedNone?: Row[] }) {
  const canSet = useCan()('lot.allergen_set');
  const { data: allergens = [] } = useList<Row[]>('/api/allergens');
  const refresh = useRefresh();
  const [target, setTarget] = useState<Row | null>(null);
  const [sel, setSel] = useState<number[]>([]);
  const [reason, setReason] = useState('');
  const save = useMutation({
    mutationFn: () => put(`/api/lots/${target!.lot_id}/allergens`, { allergen_ids: sel, reason }),
    onSuccess: () => { setTarget(null); refresh(); },
  });
  return (
    <div className="card">
      <h3>含有アレルゲンの要確認ロット <Badge tone={rows.length ? 'red' : 'gray'}>{rows.length}</Badge></h3>
      {rows.length === 0 ? <p className="muted">含有が未確定のロットはありません</p> : (
        <>
          <p className="muted small">含有の確認記録がないロットは製造投入の候補に出ません。期首ロットは旧表示や規格書を確認して含有を設定してください。</p>
          <ul className="plain">
            {rows.map((r) => (
              <li key={r.lot_id}>{r.item_name}　<code>{r.lot_no}</code>　残 {fmtQty(r.qty)} {r.unit_name}　
                {r.origin === 'opening'
                  ? canSet && <button className="btn small" onClick={() => { setTarget(r); setSel([]); setReason(''); }}>含有を設定</button>
                  : <span className="muted">入荷記録・製造実績を確認してください</span>}</li>
            ))}
          </ul>
        </>
      )}
      {confirmedNone.length > 0 && (
        <>
          <p className="muted small">確認済み・含有なし（期首取込で確定したものを含む） {confirmedNone.length}件</p>
          <ul className="plain">
            {confirmedNone.map((r) => <li key={r.lot_id}>{r.item_name}　<code>{r.lot_no}</code>　<Badge tone="gray">確認済み・含有なし</Badge></li>)}
          </ul>
        </>
      )}
      <p className="small"><Link to="/i02">在庫一覧（I02） →</Link></p>
      {target && (
        <Modal title={`含有を設定：${target.item_name} ${target.lot_no}`} onClose={() => setTarget(null)}>
          <Note kind="warn">旧ロットの実際の含有を、表示・規格書などで確認して選んでください。1つも含まないと確認した場合は何も選ばずに確定します。</Note>
          <div className="allergen-grid">
            {allergens.filter((a) => a.is_active).map((a) => (
              <label key={a.id} className={`allergen-cell ${a.category}`}>
                <input type="checkbox" checked={sel.includes(a.id)} onChange={(e) => setSel(e.target.checked ? [...sel, a.id] : sel.filter((x) => x !== a.id))} /> {a.name}
              </label>
            ))}
          </div>
          <Field label="確認の根拠（必須）"><input className="input" value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
          <ErrorBox error={save.error} />
          <div className="row"><button className="btn primary" disabled={!reason.trim() || save.isPending} onClick={() => save.mutate()}>設定する</button><button className="btn" onClick={() => setTarget(null)}>キャンセル</button></div>
        </Modal>
      )}
    </div>
  );
}

function LotCard({ title, tone, rows, empty }: { title: string; tone: 'red' | 'orange' | 'blue' | 'gray'; rows: Row[]; empty: string }) {
  return (
    <div className="card">
      <h3>{title} <Badge tone={rows.length ? tone : 'gray'}>{rows.length}</Badge></h3>
      {rows.length === 0 ? <p className="muted">{empty}</p> : (
        <ul className="plain">
          {rows.map((r) => (
            <li key={r.lot_id}>{r.item_name}　<code>{r.lot_no}</code>　期限 {fmtExpiry(r)}{r.days_left != null && `（残り${r.days_left}日）`}　残 {fmtQty(r.qty)} {r.unit_name}</li>
          ))}
        </ul>
      )}
      <p className="small"><Link to="/i02">在庫一覧（I02） →</Link></p>
    </div>
  );
}

const STATE_LABEL: Record<string, string> = { none: '未引当', partial: '一部引当', full: '引当済み', realloc: '要再引当', shipped: '出荷済み' };
const CO_LABEL: Record<string, string> = { missing: '未確認', ng: 'NG（再確認待ち）', mismatch: '再確認が必要' };

function Card({ title, count, tone, link, children }: { title: string; count?: number; tone?: 'red' | 'orange' | 'blue' | 'gray'; link?: [string, string]; children: React.ReactNode }) {
  return (
    <div className="card">
      <h3>{title} {count !== undefined && <Badge tone={count ? tone ?? 'orange' : 'gray'}>{count}</Badge>}</h3>
      {children}
      {link && <p className="small"><Link to={link[0]}>{link[1]} →</Link></p>}
    </div>
  );
}

function OpsCards({ data }: { data: Row }) {
  const upcoming: Row[] = data.upcoming_shipments;
  const todayLines: Row[] = data.today_orders.filter((l: Row) => l.orders.length > 0);
  return (
    <>
      <Card title="本日の製造指示" count={todayLines.reduce((a: number, l: Row) => a + l.orders.length, 0)} tone="blue" link={['/t01', '現場トップ（T01）']}>
        {todayLines.length === 0 ? <p className="muted">本日の製造指示はありません</p> : todayLines.map((l: Row) => (
          <div key={l.line_id}><strong>{l.line_name}</strong>
            <ul className="plain">{l.orders.map((o: Row) => (
              <li key={o.order_id}>{o.item_name}　{o.order_no}　{fmtQty(o.registered_qty)} / {fmtQty(o.planned_qty)} {o.unit_name}　
                {o.status === 'in_progress' ? <Badge tone="blue">製造中</Badge> : <Badge>未開始</Badge>}
                {o.changeover_required && o.changeover_state !== 'ok' && <Badge tone="orange">切替確認が必要</Badge>}</li>
            ))}</ul>
          </div>
        ))}
      </Card>
      <Card title="本日・翌日の出荷予定と引当" count={upcoming.length} tone="blue" link={['/h01', '出荷引当（H01）']}>
        {upcoming.length === 0 ? <p className="muted">本日・翌日の出荷予定はありません</p> : (
          <ul className="plain">{upcoming.map((x: Row) => (
            <li key={x.sales_order_line_id} className={x.needs_reallocation ? 'err-text' : ''}>{x.ship_date}　{x.order_no} 明細{x.line_no}　{x.customer_name}　{x.item_name} {fmtQty(x.qty)} {x.unit_name}　
              <Badge tone={x.state === 'full' ? 'green' : x.state === 'realloc' ? 'red' : 'orange'}>{STATE_LABEL[x.state]}</Badge>{x.state !== 'none' && x.state !== 'realloc' && <span className="muted small"> 引当 {fmtQty(x.allocated_qty)}</span>}</li>
          ))}</ul>
        )}
      </Card>
      <Card title="出荷日を過ぎた未出荷の受注" count={data.late_shipments.length} tone="red" link={['/h01', '出荷引当（H01）']}>
        {data.late_shipments.length === 0 ? <p className="muted">ありません</p> : <ul className="plain">{data.late_shipments.map((x: Row) => <li key={x.sales_order_line_id}>{x.ship_date}　{x.order_no} 明細{x.line_no}　{x.customer_name}　{x.item_name}　未出荷 {fmtQty(x.rest_qty)}{x.needs_reallocation && <Badge tone="red">要再引当</Badge>}</li>)}</ul>}
      </Card>
      {data.later_reallocations.length > 0 && (
        <Card title="明後日以降の要再引当" count={data.later_reallocations.length} tone="red" link={['/h01', '出荷引当（H01）']}>
          <ul className="plain">{data.later_reallocations.map((x: Row) => (
            <li key={x.sales_order_line_id}>{x.ship_date}　{x.order_no} 明細{x.line_no}　{x.customer_name}　{x.item_name} <Badge tone="red">要再引当</Badge></li>
          ))}</ul>
        </Card>
      )}
      <Card title="原材料不足（今後7日間の計画）" count={data.material_shortages.length} tone="red" link={['/p02', '所要量・不足確認（P02）']}>
        {data.material_shortages.length === 0 ? <p className="muted">不足する原材料はありません</p> : <ul className="plain">{data.material_shortages.map((x: Row) => <li key={x.item_id}>{x.name}　必要 {fmtQty(x.required_qty)}　不足 <strong className="err-text">{fmtQty(x.shortage_qty)} {x.unit_name}</strong></li>)}</ul>}
      </Card>
      <Card title={`計画実績差異の大きい指示（直近${data.variance_range_days}日）`} count={data.big_variance.length} tone="orange" link={['/a01', '計画実績差異（A01）']}>
        {data.big_variance.length === 0 ? <p className="muted">閾値を超える指示はありません</p> : <ul className="plain">{data.big_variance.map((x: Row) => <li key={x.order_id}>{x.order_no}　{x.item_name}　差 {fmtQty(x.diff)} {x.unit_name}{x.diff_percent !== null && `（${x.diff_percent}%）`}　<span className="muted small">{x.reasons.join('・')}</span></li>)}</ul>}
      </Card>
      <Card title="未完了の切替確認" count={data.pending_changeovers.length} tone="orange" link={['/t02', 'アレルゲン切替確認（T02）']}>
        {data.pending_changeovers.length === 0 ? <p className="muted">ありません</p> : <ul className="plain">{data.pending_changeovers.map((x: Row) => <li key={x.order_id}>{x.line_name}　{x.item_name}（{x.order_no}）　除去対象 {x.removed_names.join('・') || '—'}　<Badge tone="orange">{CO_LABEL[x.state] ?? x.state}</Badge></li>)}</ul>}
      </Card>
      <Card title="日をまたいだ製造実績の下書き" count={data.stale_drafts.length} tone="red" link={['/t01', '現場トップ（T01）']}>
        {data.stale_drafts.length === 0 ? <p className="muted">ありません</p> : (<>
          <p className="muted small">中止して開始し直す必要があります（D-13）。</p>
          <ul className="plain">{data.stale_drafts.map((x: Row) => <li key={x.result_id}>{x.order_no}　{x.item_name}　（作成 {x.business_date}）</li>)}</ul></>)}
      </Card>
      <Card title="予定日超過の指示" count={data.overdue_orders.length} tone="red" link={['/p01', '生産計画ボード（P01）']}>
        {data.overdue_orders.length === 0 ? <p className="muted">ありません</p> : (<>
          <p className="muted small">計画担当が日付を直して確定し直すまで開始できません（D-13）。</p>
          <ul className="plain">{data.overdue_orders.map((x: Row) => <li key={x.order_id}>{x.order_no}　{x.item_name}　{fmtQty(x.planned_qty)}　（予定 {x.planned_date}）</li>)}</ul></>)}
      </Card>
    </>
  );
}

export function Dashboard() {
  const { data: me } = useMe();
  const { data } = useList<Row>('/api/dashboard');
  return (
    <>
      <PageHead id="S02" title="ダッシュボード" />
      <p>ようこそ、{me!.user!.name} さん。業務日付は <strong>{me!.settings.business_date}</strong> です。</p>
      {data && (
        <div className="cards">
          <LotCard title="期限切れのロット" tone="red" rows={data.expired_lots} empty="期限切れの在庫はありません" />
          <LotCard title={`期限が近いロット（${data.expiry_warning_days}日以内）`} tone="orange" rows={data.expiring_lots} empty="期限が近い在庫はありません" />
          <LotCard title="期限未確認の原材料ロット" tone="orange" rows={data.unconfirmed_lots} empty="期限未確認のロットはありません" />
          <AllergenPendingCard rows={data.allergen_pending_lots} confirmedNone={data.allergen_confirmed_none_lots} />
          <LotCard title="保留ロット" tone="blue" rows={data.hold_lots} empty="保留中のロットはありません" />
          <OpsCards data={data} />
        </div>
      )}
    </>
  );
}
