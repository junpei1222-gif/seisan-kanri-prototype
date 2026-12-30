// 入荷と在庫の業務ロジック（ステップ2）：ロット採番（D-02）、期限の計算と確認（D-03、4.4項2）、FEFO（D-05、4.4項4・9）、
// 在庫残高の再計算（D-01、D-24）、在庫調整・廃棄・移動の検証（I03）。DBに触らない純粋関数だけを置く。
import { addDays, isValidDate } from './dates';
import { formatMilli } from './units';

// ---------- ロット・入荷番号の採番（D-02） ----------

/** '2026-12-27' → '261227' */
export function yymmdd(date: string): string {
  if (!isValidDate(date)) throw new Error(`不正な日付: ${date}`);
  return date.slice(2, 4) + date.slice(5, 7) + date.slice(8, 10);
}

const pad3 = (n: number) => String(n).padStart(3, '0');

/** 原材料のロット番号：`M` ＋ 入荷日（yymmdd）＋ `-` ＋ 連番3桁（例 M261227-003） */
export const receiptLotNo = (receivedOn: string, seq: number) => `M${yymmdd(receivedOn)}-${pad3(seq)}`;
/** 入荷伝票番号：`R` ＋ 入荷日 ＋ `-` ＋ 連番（ロット番号と同じ連番） */
export const receiptNoOf = (receivedOn: string, seq: number) => `R${yymmdd(receivedOn)}-${pad3(seq)}`;

/**
 * その入荷日の次の連番。既存のロット番号・入荷番号のうち同じ日付のものの最大の連番＋1
 * （件数ではなく最大値を使うので、途中の番号が欠けても重複しない）。
 */
export function nextReceiptSeq(receivedOn: string, existingLotNos: string[], existingReceiptNos: string[]): number {
  const d = yymmdd(receivedOn);
  let max = 0;
  const scan = (list: string[], prefix: string) => {
    const head = `${prefix}${d}-`;
    for (const no of list) {
      if (!no.startsWith(head)) continue;
      const n = Number(no.slice(head.length));
      if (Number.isInteger(n) && n > max) max = n;
    }
  };
  scan(existingLotNos, 'M');
  scan(existingReceiptNos, 'R');
  return max + 1;
}

// ---------- 期限の計算と確認（D-03、D-21、4.4項2） ----------

export type ExpiryErrorCode = 'expiry_not_applicable' | 'expiry_required' | 'invalid_date' | 'expiry_before_received';

export type ReceiptExpiry =
  | { ok: true; expiryDate: string | null; expiryConfirmed: boolean; provisional: boolean }
  | { ok: false; code: ExpiryErrorCode; message: string };

/**
 * 原材料・資材の入荷時の期限（4.4項2）。
 * 期限種別 none は期限なし（入力があればエラー）。入力があればそれを確定の期限とする。
 * 入力がなければ 入荷日＋暫定日数 を仮の期限にして「期限未確認」（確認するまで投入・引当不可）。暫定日数も未設定ならエラー。
 */
export function resolveReceiptExpiry(i: {
  receivedOn: string;
  expiryType: 'best_before' | 'use_by' | 'none';
  enteredExpiry?: string | null;
  /** 暫定期限日数。0＝入荷日当日、null＝未設定（D-41） */
  provisionalDays: number | null;
}): ReceiptExpiry {
  const entered = i.enteredExpiry && i.enteredExpiry.trim() !== '' ? i.enteredExpiry.trim() : null;
  if (i.expiryType === 'none') {
    if (entered) return { ok: false, code: 'expiry_not_applicable', message: '期限種別が「なし」の品目には期限を入力できません' };
    return { ok: true, expiryDate: null, expiryConfirmed: true, provisional: false };
  }
  if (entered) {
    if (!isValidDate(entered)) return { ok: false, code: 'invalid_date', message: '期限は実在する日付を YYYY-MM-DD 形式で入力してください' };
    if (entered < i.receivedOn) return { ok: false, code: 'expiry_before_received', message: '期限が入荷日より前です。期限切れの原材料は受け入れできません（入力を確認してください）' };
    return { ok: true, expiryDate: entered, expiryConfirmed: true, provisional: false };
  }
  if (i.provisionalDays !== null && i.provisionalDays >= 0) {
    if (!isValidDate(i.receivedOn)) return { ok: false, code: 'invalid_date', message: '入荷日を確認してください' };
    const expiryDate = addDays(i.receivedOn, i.provisionalDays);
    if (!isValidDate(expiryDate)) return { ok: false, code: 'invalid_date', message: '仮期限が日付の範囲外です。暫定期限日数を確認してください' };
    return { ok: true, expiryDate, expiryConfirmed: false, provisional: true };
  }
  return { ok: false, code: 'expiry_required', message: '期限を入力してください（この品目は暫定期限日数が未設定のため、仮の期限を置けません）' };
}

/** 期限の確認操作（I02）の入力検査。エラーメッセージ（なければ null） */
export function validateExpiryConfirmation(i: {
  madeOn: string;
  currentConfirmed: boolean;
  expiryDate: string;
  basis: string;
}): string | null {
  if (i.currentConfirmed) return 'このロットの期限はすでに確認済みです';
  if (!isValidDate(i.expiryDate)) return '確認した期限を実在する日付で入力してください';
  if (i.expiryDate < i.madeOn) return '期限が入荷日より前です';
  if (i.basis.trim() === '') return '期限の根拠（外装表示・仕入先の連絡・規格書など）を入力してください';
  return null;
}

// ---------- FEFO（D-05、4.4項4・9） ----------

export type LocationOrderPurpose = 'consume' | 'move' | 'allocate';

export interface FefoCandidate {
  lotId: number;
  lotNo: string;
  expiryDate: string | null;
  madeOn: string;
  locationId: number;
  locationCode: string;
  /** 品目の既定保管場所か */
  isDefaultLocation: boolean;
  /** location_type が shipping（出荷待ち）か */
  isShippingLocation: boolean;
}

/** 同じロットが複数の場所にあるときの場所の優先順位（4.4項9）。小さいほど先 */
export function locationRank(c: Pick<FefoCandidate, 'isDefaultLocation' | 'isShippingLocation'>, purpose: LocationOrderPurpose): number {
  if (purpose === 'allocate') return c.isShippingLocation ? 0 : c.isDefaultLocation ? 1 : 2;
  return c.isDefaultLocation ? 0 : 1; // 投入・移動：既定場所 → その他
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * FEFO の並び：期限の早い順（期限なしは最後）→ 製造日（入荷日）の古い順 → ロット番号 → 場所（用途別の順 → 場所コード）。
 * 使用可否判定を通った候補だけを渡す。元の配列は変えない。
 */
export function fefoSort<T extends FefoCandidate>(cands: readonly T[], purpose: LocationOrderPurpose = 'consume'): T[] {
  return [...cands].sort((a, b) => {
    if (a.expiryDate !== b.expiryDate) {
      if (a.expiryDate === null) return 1;
      if (b.expiryDate === null) return -1;
      const c = cmp(a.expiryDate, b.expiryDate);
      if (c) return c;
    }
    return cmp(a.madeOn, b.madeOn) || cmp(a.lotNo, b.lotNo)
      || locationRank(a, purpose) - locationRank(b, purpose) || cmp(a.locationCode, b.locationCode);
  });
}

/**
 * FEFO の順位（ロット単位）。並べ替え済みの候補の中で何番目のロットか（1始まり）。
 * 同じロットの中でどの保管場所を選んでも順位は変わらない（D-24）。順位が1以外のときだけ提案外の理由が要る（D-05）。
 */
export function fefoRanks(sorted: readonly Pick<FefoCandidate, 'lotId'>[]): Map<number, number> {
  const ranks = new Map<number, number>();
  for (const c of sorted) if (!ranks.has(c.lotId)) ranks.set(c.lotId, ranks.size + 1);
  return ranks;
}

// ---------- 在庫残高の再計算（D-01、D-24） ----------

export interface BalanceRow { lotId: number; locationId: number; qty: number; allocatedQty: number; reservedQty: number }
export interface QtyAtPlace { lotId: number; locationId: number; qty: number }

const key = (lotId: number, locationId: number) => `${lotId}:${locationId}`;

/**
 * 残高を履歴から求め直す。実在庫＝受払の合計、引当＝status が allocated の出荷明細の合計、投入予約＝status が reserved の投入の合計。
 * 呼び出し側は有効な（allocated／reserved の）明細だけを渡す。結果は (lotId, locationId) の順。
 */
export function recomputeBalances(txs: readonly QtyAtPlace[], allocatedLines: readonly QtyAtPlace[], reservations: readonly QtyAtPlace[]): BalanceRow[] {
  const m = new Map<string, BalanceRow>();
  const at = (lotId: number, locationId: number) => {
    const k = key(lotId, locationId);
    let r = m.get(k);
    if (!r) { r = { lotId, locationId, qty: 0, allocatedQty: 0, reservedQty: 0 }; m.set(k, r); }
    return r;
  };
  for (const t of txs) at(t.lotId, t.locationId).qty += t.qty;
  for (const l of allocatedLines) at(l.lotId, l.locationId).allocatedQty += l.qty;
  for (const l of reservations) at(l.lotId, l.locationId).reservedQty += l.qty;
  return [...m.values()].sort((a, b) => a.lotId - b.lotId || a.locationId - b.locationId);
}

export interface BalanceDiff { lotId: number; locationId: number; stored: BalanceRow | null; expected: BalanceRow | null }

const isZero = (r: BalanceRow | undefined) => !r || (r.qty === 0 && r.allocatedQty === 0 && r.reservedQty === 0);

/** 保存している残高と再計算結果を比べる。残高行がない場合は全部0と同じ扱い（0の行の有無は食い違いにしない） */
export function diffBalances(stored: readonly BalanceRow[], expected: readonly BalanceRow[]): BalanceDiff[] {
  const s = new Map(stored.map((r) => [key(r.lotId, r.locationId), r]));
  const e = new Map(expected.map((r) => [key(r.lotId, r.locationId), r]));
  const out: BalanceDiff[] = [];
  for (const k of new Set([...s.keys(), ...e.keys()])) {
    const a = s.get(k), b = e.get(k);
    if (isZero(a) && isZero(b)) continue;
    if (a && b && a.qty === b.qty && a.allocatedQty === b.allocatedQty && a.reservedQty === b.reservedQty) continue;
    const ref = (a ?? b)!;
    out.push({ lotId: ref.lotId, locationId: ref.locationId, stored: a ?? null, expected: b ?? null });
  }
  return out.sort((x, y) => x.lotId - y.lotId || x.locationId - y.locationId);
}

/** 残高の不変条件（D-24）：どの列も0以上で、引当＋投入予約 ≤ 実在庫。違反の説明（なければ空） */
export function balanceViolations(b: Pick<BalanceRow, 'qty' | 'allocatedQty' | 'reservedQty'>): string[] {
  const v: string[] = [];
  if (![b.qty, b.allocatedQty, b.reservedQty].every(Number.isSafeInteger))
    v.push('在庫数量が正確に記録できる整数の範囲を超えています');
  if (b.qty < 0) v.push('実在庫がマイナスになります');
  if (b.allocatedQty < 0 || b.reservedQty < 0) v.push('引当・投入予約がマイナスになります');
  if (b.allocatedQty + b.reservedQty > b.qty) v.push('実在庫が引当と投入予約の合計を下回ります');
  return v;
}

/** 利用可能数＝実在庫 − 引当済み − 投入予約 */
export const availableQty = (b: Pick<BalanceRow, 'qty' | 'allocatedQty' | 'reservedQty'>) => b.qty - b.allocatedQty - b.reservedQty;

// ---------- I03 在庫調整・廃棄・移動の検証 ----------

export type StockOpKind = 'adjust' | 'dispose' | 'move';
export const STOCK_OP_LABELS: Record<StockOpKind, string> = { adjust: '調整', dispose: '廃棄', move: '移動' };

/** 理由の選択肢（選択式＋自由記述）。「その他」を選んだときは自由記述が必須 */
export const STOCK_REASON_CATEGORIES: Record<StockOpKind, string[]> = {
  adjust: ['棚卸差異', '計量・数え間違い', '破損・紛失', 'その他'],
  dispose: ['期限切れ', '品質不良', '破損・汚損', 'その他'],
  move: ['保管場所の整理', '隔離', '出荷準備', 'その他'],
};
export const REASON_OTHER = 'その他';

export interface StockOpInput {
  kind: StockOpKind;
  /** 調整の増減 */
  direction?: 'increase' | 'decrease';
  /** 基準単位の1/1000で、正の値 */
  qty: number;
  fromBalance: BalanceRow;
  lotStatus: 'available' | 'hold' | 'disposed';
  toLocationId?: number | null;
  reasonCategory?: string | null;
  reasonText?: string | null;
}

export interface StockLeg { txType: 'adjust' | 'dispose' | 'move_out' | 'move_in'; locationId: number; qty: number }

export type StockOpPlan =
  | { ok: true; legs: StockLeg[]; reason: string | null }
  | { ok: false; code: 'invalid_qty' | 'reason_required' | 'disposed_lot' | 'insufficient_available' | 'invalid_destination'; message: string };

/**
 * 調整・廃棄・移動の受払の組み立てと検査。
 * 保留・廃棄・移動は使用可否判定の対象外なので、保留中のロットでも操作できる（4.4項3）。
 * 減らす・移すのは「利用可能数（実在庫−引当−投入予約）」まで。確保中の数量は先に解除する（I03）。
 * 調整・廃棄は理由必須（選択式。「その他」は自由記述も必須）。
 */
export function planStockOperation(i: StockOpInput): StockOpPlan {
  if (!Number.isInteger(i.qty) || i.qty <= 0) return { ok: false, code: 'invalid_qty', message: '数量は0より大きい値を入力してください' };
  const category = i.reasonCategory?.trim() ?? '';
  const text = i.reasonText?.trim() ?? '';
  if (i.kind !== 'move') {
    if (category === '' || !STOCK_REASON_CATEGORIES[i.kind].includes(category))
      return { ok: false, code: 'reason_required', message: `${STOCK_OP_LABELS[i.kind]}の理由を選んでください（必須）` };
    if (category === REASON_OTHER && text === '')
      return { ok: false, code: 'reason_required', message: '「その他」を選んだときは理由の内容を入力してください' };
  }
  const reason = [category, text].filter((x) => x !== '').join('：') || null;
  const loc = i.fromBalance.locationId;
  if (i.lotStatus === 'disposed') return { ok: false, code: 'disposed_lot', message: '廃棄済みのロットは操作できません' };
  const avail = availableQty(i.fromBalance);
  const shortMsg = `引当・投入予約で確保中の数量は減らせません（操作できるのは基準単位で ${formatMilli(Math.max(avail, 0))} まで。先に引当・予約を解除してください）`;

  if (i.kind === 'adjust') {
    if (i.direction !== 'increase' && i.direction !== 'decrease')
      return { ok: false, code: 'invalid_qty', message: '調整は「増やす」か「減らす」かを選んでください' };
    if (i.direction === 'decrease' && i.qty > avail) return { ok: false, code: 'insufficient_available', message: shortMsg };
    return { ok: true, legs: [{ txType: 'adjust', locationId: loc, qty: i.direction === 'increase' ? i.qty : -i.qty }], reason };
  }
  if (i.qty > avail) return { ok: false, code: 'insufficient_available', message: shortMsg };
  if (i.kind === 'dispose') return { ok: true, legs: [{ txType: 'dispose', locationId: loc, qty: -i.qty }], reason };
  // move
  if (i.toLocationId == null || i.toLocationId === loc)
    return { ok: false, code: 'invalid_destination', message: '移動先は、移動元と別の保管場所を選んでください' };
  return {
    ok: true,
    legs: [{ txType: 'move_out', locationId: loc, qty: -i.qty }, { txType: 'move_in', locationId: i.toLocationId, qty: i.qty }],
    reason,
  };
}
