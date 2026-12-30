// ロットの使用可否判定（D-21）。lotUnusableReasons はロット自身の状態だけで決まる部分、
// checkLotUsable（下）が日付・納品期限・数量まで含めた共通判定。投入・引当・出荷・計画はこの判定を通す。
import { diffDays } from './dates';

export type LotUnusableReason = 'disposed' | 'hold' | 'expiry_unconfirmed' | 'allergens_unconfirmed';

export type LotExpiryType = 'best_before' | 'use_by' | 'none';

/** 期限を要する種別（消費期限・賞味期限）か。ロットに保存した種別で見る（D-39） */
export function lotRequiresExpiry(expiryType: LotExpiryType): boolean {
  return expiryType !== 'none';
}

/** 旧データの空文字・空白も期限未設定として扱う（D-39）。 */
function expiryDateOrNull(date: string | null | undefined): string | null {
  return date?.trim() || null;
}

function expiryConfirmed(flag: boolean, type: LotExpiryType | undefined, date: string | null | undefined): boolean {
  return flag && (type === undefined || !lotRequiresExpiry(type) || expiryDateOrNull(date) !== null);
}

/** 一覧・警告・ラベルの表示用。DBの確認済みフラグ自体は変更しない。 */
export function lotExpiryView(lot: { expiry_type: LotExpiryType; expiry_date: string | null; expiry_confirmed: boolean }) {
  return {
    expiry_type: lot.expiry_type,
    expiry_date: expiryDateOrNull(lot.expiry_date),
    expiry_confirmed: expiryConfirmed(lot.expiry_confirmed, lot.expiry_type, lot.expiry_date),
  };
}

export interface LotStateLite {
  status: 'available' | 'hold' | 'disposed';
  expiryConfirmed: boolean;
  /** ロットに保存した期限種別（D-39）。品目の現在の種別ではない。省略時は期限の不変条件を検査しない（状態だけの照会用。判定 checkLotUsable では必須） */
  expiryType?: LotExpiryType;
  /** 期限日。期限を要する種別で空なら、確認済みフラグに関係なく使用不可（D-39の不変条件） */
  expiryDate?: string | null;
  /** D-38：必ず lotAllergensConfirmed の判定結果を使う。保存フラグだけでは確認を証明できない。 */
  allergensConfirmed: boolean;
}

export const LOT_UNUSABLE_LABELS: Record<LotUnusableReason, string> = {
  disposed: '廃棄済み',
  hold: '保留中',
  expiry_unconfirmed: '期限未確認',
  allergens_unconfirmed: '含有アレルゲンの要確認（含有が未設定）',
};

/** 使えない理由（空なら、ロットの状態だけからは使える）。含有未確定のロットは製造投入の候補に出さない（D-33） */
export function lotUnusableReasons(lot: LotStateLite): LotUnusableReason[] {
  const r: LotUnusableReason[] = [];
  if (lot.status === 'disposed') r.push('disposed');
  if (lot.status === 'hold') r.push('hold');
  if (!expiryConfirmed(lot.expiryConfirmed, lot.expiryType, lot.expiryDate)) r.push('expiry_unconfirmed');
  if (!lot.allergensConfirmed) r.push('allergens_unconfirmed');
  return r;
}

/**
 * 含有が「確認済み」と言えるか（D-38）。フラグ `allergens_confirmed` の値だけでは根拠にならず、確認の記録が要る。
 * 記録とは、確認操作の設定者・日時（S02の含有設定、期首取込での品目マスタからの導出）か、
 * 入荷・製造の記録への外部キー（由来の区分だけでは記録の存在を保証できない）。
 */
export interface LotAllergenRecordLite {
  allergens_confirmed: boolean;
  allergens_confirmed_by: number | null;
  allergens_confirmed_at: string | null;
  origin: 'opening' | 'received' | 'produced' | string;
  material_receipt_id?: number | null;
  production_result_id?: number | null;
}

export function lotAllergensRecorded(lot: Omit<LotAllergenRecordLite, 'allergens_confirmed'>): boolean {
  if (lot.origin === 'received') return lot.material_receipt_id != null;
  if (lot.origin === 'produced') return lot.production_result_id != null;
  return lot.origin === 'opening' && lot.allergens_confirmed_by != null &&
    lot.allergens_confirmed_at != null && Number.isFinite(Date.parse(lot.allergens_confirmed_at));
}

export function lotAllergensConfirmed(lot: LotAllergenRecordLite): boolean {
  return lot.allergens_confirmed && lotAllergensRecorded(lot);
}

// ===== 使用可否判定（D-21、4.4項3）=====
// 投入・引当・出荷・計画はこの1関数を通す。判定を画面やAPIごとに書かない。

/** 用途。納品期限は出荷系（allocate／ship／plan）だけに適用する */
export type UsePurpose = 'consume' | 'allocate' | 'ship' | 'plan';

export type LotRejectCode = LotUnusableReason | 'expired' | 'not_yet_usable' | 'delivery_shelf_life' | 'insufficient_qty';

export interface LotReject { code: LotRejectCode; label: string }

export interface CheckLotLite extends LotStateLite {
  expiryType: LotExpiryType;
  expiryDate: string | null;
  usableFrom: string;
  madeOn: string;
}

/** 得意先の納品期限ルール（4.4項5）。minDays／ratioNum・ratioDen は rule に対応する値だけ使う */
export interface DeliveryRule {
  rule: 'none' | 'min_days' | 'min_ratio';
  minDays?: number | null;
  ratioNum?: number | null;
  ratioDen?: number | null;
}

export interface BalanceLite { qty: number; allocatedQty: number; reservedQty: number }

export interface CheckLotUsableInput {
  lot: CheckLotLite;
  /** ロット×保管場所の残高。数量を判定する（needQty を渡す）ときに必要 */
  balance?: BalanceLite | null;
  purpose: UsePurpose;
  /** 対象日（投入＝実績の製造日、引当＝判定日、出荷確定＝業務日付、計画＝その日：4.4項3） */
  targetDate: string;
  customerRule?: DeliveryRule | null;
  /** 必要数（基準単位の1/1000）。省略すると数量は判定しない（一覧表示用） */
  needQty?: number;
  /** その伝票がすでに確保している数量（出荷確定時の自分の引当分など） */
  ownHeldQty?: number;
}

export interface LotUsableResult { usable: boolean; reasons: LotReject[] }

/** 納品期限（4.4項5）：判定日 S に対して満たすか。期限がないロットは満たす（期限切れ判定の対象外） */
export function meetsDeliveryShelfLife(rule: DeliveryRule | null | undefined, expiryDate: string | null, madeOn: string, judgeDate: string): boolean {
  if (!rule || rule.rule === 'none' || expiryDate === null) return true;
  const remain = diffDays(expiryDate, judgeDate);
  if (rule.rule === 'min_days') return rule.minDays == null || remain >= rule.minDays;
  // 最低残存率 n/d：(期限−S) × d ≥ (期限−製造日) × n（整数の比較）
  if (rule.ratioNum == null || rule.ratioDen == null) return true;
  return remain * rule.ratioDen >= diffDays(expiryDate, madeOn) * rule.ratioNum;
}

const DATE_REASON_LABEL = {
  expired: (expiry: string) => `期限切れ（期限 ${expiry}）`,
  notYet: (purpose: UsePurpose, from: string) => `${purpose === 'consume' ? '使用可能日前' : '出荷可能日前'}（使用可能日 ${from}）`,
};

/**
 * ロットの使用可否判定（D-21）。次のどれかに当たれば不可とし、当たったものをすべて理由に返す。
 * 状態（保留・廃棄）／期限未確認／含有未確定（D-33：製造投入の候補に出さない）／対象日が期限より後（期限日当日までは可）／
 * 対象日が使用可能日より前（D-29）／納品期限（出荷系のみ）／数量不足（needQty を渡したときだけ）。
 */
export function checkLotUsable(i: CheckLotUsableInput): LotUsableResult {
  const reasons: LotReject[] = lotUnusableReasons(i.lot).map((code) => ({ code, label: LOT_UNUSABLE_LABELS[code] }));
  reasons.push(...checkLotDates(i.lot, i.targetDate, i.purpose, i.customerRule));
  if (i.needQty !== undefined) {
    const b = i.balance;
    const free = b ? b.qty - b.allocatedQty - b.reservedQty + (i.ownHeldQty ?? 0) : 0;
    if (free < i.needQty) reasons.push({ code: 'insufficient_qty', label: '利用可能数が足りません' });
  }
  return { usable: reasons.length === 0, reasons };
}

/** D-21 日付による判定。計画では状態と残高を検査済みの供給・予定ロットにも同じ判定を使う。 */
export function checkLotDates(
  lot: Pick<CheckLotLite, 'expiryDate' | 'madeOn' | 'usableFrom'>,
  targetDate: string, purpose: UsePurpose, customerRule?: DeliveryRule | null,
): LotReject[] {
  const reasons: LotReject[] = [];
  const expiryDate = expiryDateOrNull(lot.expiryDate);
  if (expiryDate !== null && expiryDate < targetDate)
    reasons.push({ code: 'expired', label: DATE_REASON_LABEL.expired(expiryDate) });
  if (lot.usableFrom > targetDate) reasons.push({ code: 'not_yet_usable', label: DATE_REASON_LABEL.notYet(purpose, lot.usableFrom) });
  if (purpose !== 'consume' && !meetsDeliveryShelfLife(customerRule, expiryDate, lot.madeOn, targetDate))
    reasons.push({ code: 'delivery_shelf_life', label: '得意先の納品期限を満たしません' });
  return reasons;
}
