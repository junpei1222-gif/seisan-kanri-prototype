// A02 記録照会：切替確認記録の状態表示（D-11・D-30、4.4項6、4.4項8 (i)）。記録は削除・上書きしない。ここは「いまの状態」を言葉にするだけ。

export type ChangeoverRecordState =
  | 'cancelled' // 失効（指示の取消）
  | 'reconfirmed' // 失効（指示の再確定）
  | 'prev_changed' // 失効（別の製造が入った）
  | 'used' // 開始に使った
  | 'superseded' // 同じ組み合わせの後の記録がある（NG → 再確認など）
  | 'valid_ok' // OK（有効：開始に使える）
  | 'pending_ng'; // NG（再洗浄・再確認でOKになるまで開始できない）

export const CHANGEOVER_RECORD_STATE_LABEL: Record<ChangeoverRecordState, string> = {
  cancelled: '失効（指示の取消）',
  reconfirmed: '失効（指示の再確定）',
  prev_changed: '失効（別の製造が入った）',
  used: '開始に使用',
  superseded: '後の記録あり',
  valid_ok: 'OK（有効）',
  pending_ng: 'NG（開始不可）',
};

export interface ChangeoverRecordLite {
  id: number;
  lineId: number;
  prevResultId: number | null;
  orderId: number;
  releaseNo: number;
  result: 'ok' | 'ng';
}

export interface ChangeoverRecordContext {
  /** 次の指示の状態と現在の確定回 */
  order: { status: 'planned' | 'released' | 'in_progress' | 'completed' | 'cancelled'; releaseNo: number };
  /** この記録を開始に使った実績があるか（production_results.changeover_check_id） */
  usedByResult: boolean;
  /** 同じ組み合わせ（ライン・直前の実績・次の指示・確定回）で、この記録より後（id が大きい）の記録があるか */
  hasLaterInSameCombo: boolean;
  /** いまのラインの直前の実績ID（最後に登録された実績。なければ null） */
  lineLastResultId: number | null;
}

/**
 * 記録のいまの状態。優先順：指示の取消 → 確定解除・再確定 → 開始に使用→ 同じ組み合わせの後の記録 → 直前ロットが変わった → 最新のOK／NG。
 * 取消は「使用」より先に判定する（確定解除で取消になった指示に使える記録はない：D-30）。
 * 「別の製造が入った」は、まだ開始に使っておらず、同じ組み合わせの後の記録もない最新の記録だけに付ける（古いOKが使えなくなる例1：D-11）。
 */
export function changeoverRecordState(rec: ChangeoverRecordLite, ctx: ChangeoverRecordContext): ChangeoverRecordState {
  if (ctx.order.status === 'cancelled') return 'cancelled';
  // 確定解除の時点で再利用できない。確定回は次の確定まで同じ（3.9）。
  if (ctx.order.status === 'planned' || ctx.order.releaseNo !== rec.releaseNo) return 'reconfirmed';
  if (ctx.usedByResult) return 'used';
  if (ctx.hasLaterInSameCombo) return 'superseded';
  if ((rec.prevResultId ?? null) !== (ctx.lineLastResultId ?? null)) return 'prev_changed';
  return rec.result === 'ok' ? 'valid_ok' : 'pending_ng';
}

/** 同じ組み合わせ（NGの記録とその後の再確認を並べるためのキー） */
export const changeoverComboKey = (r: Pick<ChangeoverRecordLite, 'lineId' | 'prevResultId' | 'orderId' | 'releaseNo'>) =>
  `${r.lineId}:${r.prevResultId ?? 'none'}:${r.orderId}:${r.releaseNo}`;
