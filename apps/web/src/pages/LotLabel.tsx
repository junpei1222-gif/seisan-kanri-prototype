// ロットラベル（QR付き）の表示と印刷。QRにはロット番号が入る（QR読取でロット番号を入力する運用）。
import { useQueries } from '@tanstack/react-query';
import { STORAGE_TEMP_LABELS } from '@koume/shared';
import { get } from '../api';
import { ErrorBox, fmtExpiry, Modal } from '../ui';
import type { Row } from '../hooks';

function Label({ data: l }: { data: Row }) {
  const expiryTitle = l.expiry_type === 'use_by' ? '消費期限' : '賞味期限';
  return (
    <div className="label">
      <div className="label-qr" dangerouslySetInnerHTML={{ __html: l.qr_svg }} aria-label={`QR ${l.qr_text}`} />
      <div className="label-body">
        <div className="label-item">{l.item_name}<small>（{l.item_code}）</small></div>
        <div className="label-lot">{l.lot_no}</div>
        {l.expiry_type === 'none' ? (
          <div className={l.expiry_date || !l.expiry_confirmed ? 'label-warn' : ''}>
            期限：{fmtExpiry(l)}{!l.expiry_confirmed && '（期限未確認・使用不可）'}
          </div>
        ) : (
          <div className={l.expiry_confirmed ? '' : 'label-warn'}>
            {expiryTitle}：<strong>{fmtExpiry(l)}</strong>{!l.expiry_confirmed && (l.expiry_date ? '（暫定・期限未確認：確認するまで使用不可）' : '（期限未確認：確認するまで使用不可）')}
          </div>
        )}
        {l.origin === 'produced' ? (
          <>
            <div>製造日：{l.made_on}　使用可能日：{l.usable_from}{l.qty_text && `　数量：${l.qty_text}`}</div>
            <div>製造：{l.line_name ?? '—'}{l.production_order_no && `（${l.production_order_no}）`}</div>
          </>
        ) : (
          <>
            <div>入荷日：{l.made_on}{l.qty_text && `　数量：${l.qty_text}`}</div>
            <div>仕入先：{l.supplier_name ?? '—'}{l.supplier_lot_no && `（仕入先ロット ${l.supplier_lot_no}）`}</div>
          </>
        )}
        <div>保管：{l.location_name ?? '—'}（{STORAGE_TEMP_LABELS[l.storage_temp as keyof typeof STORAGE_TEMP_LABELS]}）</div>
        <div>含有アレルゲン：{l.allergens === null ? '未確定（要確認）' : l.allergens.length ? l.allergens.join('・') : 'なし'}</div>
      </div>
    </div>
  );
}

export function LabelModal({ lotIds, onClose }: { lotIds: number[]; onClose: () => void }) {
  const labels = useQueries({
    queries: lotIds.map(id => ({ queryKey: ['label', id], queryFn: () => get<Row>(`/api/lots/${id}/label`) })),
  });
  const ready = labels.length > 0 && labels.every(q => q.isSuccess && !q.isFetching && q.data.qr_svg);
  const error = labels.find(q => q.isError)?.error;
  return (
    <Modal wide title={`ラベル印刷（${lotIds.length}枚）`} onClose={onClose}>
      <div className="row no-print">
        <button className="btn primary" disabled={!ready} onClick={() => window.print()}>印刷</button>
        <span className="muted small">プレビューのとおり印刷されます。QRにはロット番号が入っています（I03などで読み取って検索できます）。</span>
      </div>
      {error ? <ErrorBox error={error} /> : !ready ? <p>読み込み中…</p> :
        <div className="label-sheet print-area">{labels.map(q => <Label key={q.data!.lot_id} data={q.data!} />)}</div>}
    </Modal>
  );
}
