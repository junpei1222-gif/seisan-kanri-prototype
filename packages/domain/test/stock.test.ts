import { describe, it, expect } from 'vitest';
import {
  checkLotUsable, lotUnusableReasons, meetsDeliveryShelfLife, nextReceiptSeq, receiptLotNo, receiptNoOf, resolveReceiptExpiry, validateExpiryConfirmation,
  fefoSort, fefoRanks, recomputeBalances, diffBalances, balanceViolations, planStockOperation, type CheckLotLite, type FefoCandidate, type BalanceRow,
} from '../src';

const lot = (o: Partial<CheckLotLite> = {}): CheckLotLite => ({
  status: 'available', expiryConfirmed: true, expiryType: 'best_before', allergensConfirmed: true, expiryDate: '2027-01-20', usableFrom: '2026-12-27', madeOn: '2026-12-27', ...o,
});
const codes = (r: ReturnType<typeof checkLotUsable>) => r.reasons.map((x) => x.code);

describe('採番（D-02）', () => {
  it('ロット番号と入荷番号の書式', () => {
    expect(receiptLotNo('2026-12-27', 3)).toBe('M261227-003');
    expect(receiptNoOf('2026-12-27', 12)).toBe('R261227-012');
  });
  it('次の連番は同じ日付の最大値＋1（件数ではない）。期首ロット O は数えない', () => {
    expect(nextReceiptSeq('2026-12-27', [], [])).toBe(1);
    expect(nextReceiptSeq('2026-12-27', ['M261227-001', 'M261227-004', 'M261226-009', 'O261227-007'], ['R261227-002'])).toBe(5);
    expect(nextReceiptSeq('2026-12-27', ['M261227-001'], ['R261227-006'])).toBe(7);
  });
});

describe('入荷時の期限（4.4項2）', () => {
  const base = { receivedOn: '2026-12-27', expiryType: 'best_before' as const, provisionalDays: 180 };
  it('入力があれば確定の期限', () => {
    expect(resolveReceiptExpiry({ ...base, enteredExpiry: '2027-03-01' })).toEqual({ ok: true, expiryDate: '2027-03-01', expiryConfirmed: true, provisional: false });
  });
  it('未入力なら入荷日＋暫定日数で「期限未確認」', () => {
    expect(resolveReceiptExpiry({ ...base, enteredExpiry: '' })).toEqual({ ok: true, expiryDate: '2027-06-25', expiryConfirmed: false, provisional: true });
  });
  it('暫定日数が未設定（null）なら受け入れない／入荷日より前の期限は受け入れない（D-41）', () => {
    expect(resolveReceiptExpiry({ ...base, provisionalDays: null })).toMatchObject({ ok: false, code: 'expiry_required' });
    expect(resolveReceiptExpiry({ ...base, enteredExpiry: '2026-12-26' })).toMatchObject({ ok: false, code: 'expiry_before_received' });
    expect(resolveReceiptExpiry({ ...base, enteredExpiry: '2026-02-30' })).toMatchObject({ ok: false, code: 'invalid_date' });
  });
  it('暫定日数 0 は「入荷日当日」の仮期限で期限未確認（未設定とは別。D-41）', () => {
    expect(resolveReceiptExpiry({ ...base, provisionalDays: 0 })).toEqual({ ok: true, expiryDate: '2026-12-27', expiryConfirmed: false, provisional: true });
    expect(resolveReceiptExpiry({ ...base, provisionalDays: 0, enteredExpiry: '2027-01-05' })).toEqual({ ok: true, expiryDate: '2027-01-05', expiryConfirmed: true, provisional: false });
  });
  it('期限種別 none は期限なし・確認済み。入力はエラー', () => {
    expect(resolveReceiptExpiry({ ...base, expiryType: 'none' })).toEqual({ ok: true, expiryDate: null, expiryConfirmed: true, provisional: false });
    expect(resolveReceiptExpiry({ ...base, expiryType: 'none', enteredExpiry: '2027-01-01' })).toMatchObject({ ok: false, code: 'expiry_not_applicable' });
  });
  it('期限の確認の入力検査', () => {
    const ok = { madeOn: '2026-12-20', currentConfirmed: false, expiryDate: '2027-01-10', basis: '外装表示' };
    expect(validateExpiryConfirmation(ok)).toBeNull();
    expect(validateExpiryConfirmation({ ...ok, currentConfirmed: true })).toMatch(/確認済み/);
    expect(validateExpiryConfirmation({ ...ok, expiryDate: '2026-12-19' })).toMatch(/入荷日より前/);
    expect(validateExpiryConfirmation({ ...ok, basis: ' ' })).toMatch(/根拠/);
  });
});

describe('使用可否判定（D-21、4.4項3）', () => {
  const T = '2026-12-27';
  it('すべて満たせば可', () => {
    expect(checkLotUsable({ lot: lot(), purpose: 'consume', targetDate: T })).toEqual({ usable: true, reasons: [] });
  });
  it('状態：保留・廃棄は不可', () => {
    expect(codes(checkLotUsable({ lot: lot({ status: 'hold' }), purpose: 'consume', targetDate: T }))).toEqual(['hold']);
    expect(codes(checkLotUsable({ lot: lot({ status: 'disposed' }), purpose: 'ship', targetDate: T }))).toEqual(['disposed']);
  });
  it('期限未確認は不可（確認後は可）', () => {
    expect(codes(checkLotUsable({ lot: lot({ expiryConfirmed: false }), purpose: 'consume', targetDate: T }))).toEqual(['expiry_unconfirmed']);
    expect(checkLotUsable({ lot: lot({ expiryConfirmed: true }), purpose: 'consume', targetDate: T }).usable).toBe(true);
  });
  it('含有未確定は不可（申し送り：製造投入の候補に出さない）', () => {
    const r = checkLotUsable({ lot: lot({ allergensConfirmed: false }), purpose: 'consume', targetDate: T });
    expect(codes(r)).toEqual(['allergens_unconfirmed']);
    expect(r.reasons[0]!.label).toContain('含有');
  });
  it('期限：当日までは可、翌日から不可。期限なし（NULL）は対象外', () => {
    expect(checkLotUsable({ lot: lot({ expiryDate: T }), purpose: 'consume', targetDate: T }).usable).toBe(true);
    expect(codes(checkLotUsable({ lot: lot({ expiryDate: '2026-12-26' }), purpose: 'consume', targetDate: T }))).toEqual(['expired']);
    expect(checkLotUsable({ lot: lot({ expiryType: 'none', expiryDate: null }), purpose: 'consume', targetDate: '2099-01-01' }).usable).toBe(true);
  });
  it('使用可能日（D-29）：対象日が前なら不可。理由の文言は用途で変わる', () => {
    const l = lot({ usableFrom: '2026-12-29' });
    const a = checkLotUsable({ lot: l, purpose: 'allocate', targetDate: '2026-12-28' });
    expect(codes(a)).toEqual(['not_yet_usable']);
    expect(a.reasons[0]!.label).toContain('出荷可能日前');
    expect(checkLotUsable({ lot: l, purpose: 'consume', targetDate: '2026-12-28' }).reasons[0]!.label).toContain('使用可能日前');
    expect(checkLotUsable({ lot: l, purpose: 'allocate', targetDate: '2026-12-29' }).usable).toBe(true);
  });
  it('納品期限（4.4項5）は出荷系だけに適用。最低残存率の整数比較（期限60日で残り40日は2/3で合格）', () => {
    const l = lot({ madeOn: '2026-12-01', expiryDate: '2027-01-30' }); // 製造〜期限60日
    const rule = { rule: 'min_ratio' as const, ratioNum: 2, ratioDen: 3 };
    expect(meetsDeliveryShelfLife(rule, l.expiryDate, l.madeOn, '2026-12-21')).toBe(true); // 残り40日：120≥120
    expect(meetsDeliveryShelfLife(rule, l.expiryDate, l.madeOn, '2026-12-22')).toBe(false); // 残り39日
    expect(codes(checkLotUsable({ lot: l, purpose: 'ship', targetDate: '2026-12-27', customerRule: rule }))).toEqual(['delivery_shelf_life']);
    expect(checkLotUsable({ lot: l, purpose: 'consume', targetDate: '2026-12-27', customerRule: rule }).usable).toBe(true);
    const days = { rule: 'min_days' as const, minDays: 10 };
    expect(meetsDeliveryShelfLife(days, '2027-01-06', '2026-12-01', '2026-12-27')).toBe(true); // 残り10日
    expect(meetsDeliveryShelfLife(days, '2027-01-05', '2026-12-01', '2026-12-27')).toBe(false);
    expect(meetsDeliveryShelfLife({ rule: 'none' }, '2026-12-28', '2026-12-01', '2026-12-27')).toBe(true);
  });
  it('数量：実在庫−引当−投入予約＋自分の確保分 が必要数に足りること', () => {
    const balance = { qty: 100, allocatedQty: 30, reservedQty: 20 };
    expect(checkLotUsable({ lot: lot(), balance, purpose: 'consume', targetDate: T, needQty: 50 }).usable).toBe(true);
    expect(codes(checkLotUsable({ lot: lot(), balance, purpose: 'consume', targetDate: T, needQty: 51 }))).toEqual(['insufficient_qty']);
    expect(checkLotUsable({ lot: lot(), balance, purpose: 'ship', targetDate: T, needQty: 80, ownHeldQty: 30 }).usable).toBe(true);
    expect(codes(checkLotUsable({ lot: lot(), balance: null, purpose: 'consume', targetDate: T, needQty: 1 }))).toEqual(['insufficient_qty']);
  });
  it('複数の理由はすべて返す', () => {
    const r = checkLotUsable({ lot: lot({ status: 'hold', expiryConfirmed: false, expiryDate: '2026-12-01' }), purpose: 'consume', targetDate: T });
    expect(codes(r)).toEqual(['hold', 'expiry_unconfirmed', 'expired']);
  });
});

describe('FEFO（D-05、4.4項4・9）', () => {
  const c = (o: Partial<FefoCandidate> & { lotId: number }): FefoCandidate => ({
    lotNo: `L${o.lotId}`, expiryDate: '2027-01-10', madeOn: '2026-12-20', locationId: 1, locationCode: 'A', isDefaultLocation: false, isShippingLocation: false, ...o,
  });
  it('期限 → 製造日 → ロット番号。期限なしは最後', () => {
    const sorted = fefoSort([
      c({ lotId: 1, expiryDate: null, madeOn: '2026-01-01' }),
      c({ lotId: 2, expiryDate: '2027-01-12' }),
      c({ lotId: 3, expiryDate: '2027-01-10', madeOn: '2026-12-22', lotNo: 'B' }),
      c({ lotId: 4, expiryDate: '2027-01-10', madeOn: '2026-12-21', lotNo: 'Z' }),
      c({ lotId: 5, expiryDate: '2027-01-10', madeOn: '2026-12-21', lotNo: 'A' }),
    ]);
    expect(sorted.map((x) => x.lotId)).toEqual([5, 4, 3, 2, 1]);
  });
  it('同じロットの場所は用途別：投入・移動＝既定場所→その他、引当＝出荷待ち→既定→その他（場所コード順）', () => {
    const cs = [
      c({ lotId: 1, locationId: 1, locationCode: 'B' }),
      c({ lotId: 1, locationId: 2, locationCode: 'A', isDefaultLocation: true }),
      c({ lotId: 1, locationId: 3, locationCode: 'C', isShippingLocation: true }),
      c({ lotId: 1, locationId: 4, locationCode: 'A2' }),
    ];
    expect(fefoSort(cs, 'consume').map((x) => x.locationId)).toEqual([2, 4, 1, 3]);
    expect(fefoSort(cs, 'allocate').map((x) => x.locationId)).toEqual([3, 2, 4, 1]);
  });
  it('順位はロット単位（同じロットの別の場所は同じ順位）', () => {
    const sorted = fefoSort([
      c({ lotId: 1, locationId: 1 }), c({ lotId: 1, locationId: 2, locationCode: 'B' }), c({ lotId: 2, expiryDate: '2027-02-01' }),
    ]);
    const ranks = fefoRanks(sorted);
    expect(ranks.get(1)).toBe(1);
    expect(ranks.get(2)).toBe(2);
  });
  it('元の配列は変えない', () => {
    const src = [c({ lotId: 2, expiryDate: '2027-02-01' }), c({ lotId: 1 })];
    fefoSort(src);
    expect(src.map((x) => x.lotId)).toEqual([2, 1]);
  });
});

describe('残高の再計算（D-01、D-24）', () => {
  it('実在庫＝受払の合計、引当・投入予約＝有効な明細の合計', () => {
    const rows = recomputeBalances(
      [{ lotId: 1, locationId: 1, qty: 1000 }, { lotId: 1, locationId: 1, qty: -300 }, { lotId: 1, locationId: 2, qty: 50 }, { lotId: 2, locationId: 1, qty: 10 }],
      [{ lotId: 1, locationId: 1, qty: 200 }],
      [{ lotId: 1, locationId: 1, qty: 100 }, { lotId: 2, locationId: 1, qty: 10 }],
    );
    expect(rows).toEqual([
      { lotId: 1, locationId: 1, qty: 700, allocatedQty: 200, reservedQty: 100 },
      { lotId: 1, locationId: 2, qty: 50, allocatedQty: 0, reservedQty: 0 },
      { lotId: 2, locationId: 1, qty: 10, allocatedQty: 0, reservedQty: 10 },
    ]);
  });
  it('比較：一致なら空、0の行の有無は食い違いにしない、数量の違いは検出', () => {
    const a: BalanceRow[] = [{ lotId: 1, locationId: 1, qty: 5, allocatedQty: 0, reservedQty: 0 }, { lotId: 2, locationId: 1, qty: 0, allocatedQty: 0, reservedQty: 0 }];
    const e: BalanceRow[] = [{ lotId: 1, locationId: 1, qty: 5, allocatedQty: 0, reservedQty: 0 }];
    expect(diffBalances(a, e)).toEqual([]);
    const bad = diffBalances([{ lotId: 1, locationId: 1, qty: 6, allocatedQty: 0, reservedQty: 0 }], e);
    expect(bad).toHaveLength(1);
    expect(bad[0]).toMatchObject({ lotId: 1, locationId: 1 });
    expect(diffBalances([], e)).toHaveLength(1); // 残高行が欠けている
  });
  it('不変条件', () => {
    expect(balanceViolations({ qty: 10, allocatedQty: 6, reservedQty: 4 })).toEqual([]);
    expect(balanceViolations({ qty: 9, allocatedQty: 6, reservedQty: 4 })).not.toEqual([]);
    expect(balanceViolations({ qty: -1, allocatedQty: 0, reservedQty: 0 })).not.toEqual([]);
  });
});

describe('在庫調整・廃棄・移動（I03）', () => {
  const bal: BalanceRow = { lotId: 1, locationId: 1, qty: 1000, allocatedQty: 300, reservedQty: 200 }; // 利用可能 500
  const base = { fromBalance: bal, lotStatus: 'available' as const };
  it('廃棄・調整は理由必須。「その他」は自由記述も必須', () => {
    expect(planStockOperation({ ...base, kind: 'dispose', qty: 100 })).toMatchObject({ ok: false, code: 'reason_required' });
    expect(planStockOperation({ ...base, kind: 'dispose', qty: 100, reasonCategory: 'その他' })).toMatchObject({ ok: false, code: 'reason_required' });
    expect(planStockOperation({ ...base, kind: 'dispose', qty: 100, reasonCategory: '何でも' })).toMatchObject({ ok: false, code: 'reason_required' });
    expect(planStockOperation({ ...base, kind: 'dispose', qty: 100, reasonCategory: 'その他', reasonText: '落下' })).toMatchObject({ ok: true, reason: 'その他：落下' });
    expect(planStockOperation({ ...base, kind: 'adjust', direction: 'decrease', qty: 100 })).toMatchObject({ ok: false, code: 'reason_required' });
  });
  it('確保中の数量は減らせない（利用可能数まで）', () => {
    expect(planStockOperation({ ...base, kind: 'dispose', qty: 500, reasonCategory: '期限切れ' })).toMatchObject({ ok: true });
    expect(planStockOperation({ ...base, kind: 'dispose', qty: 501, reasonCategory: '期限切れ' })).toMatchObject({ ok: false, code: 'insufficient_available' });
    expect(planStockOperation({ ...base, kind: 'adjust', direction: 'decrease', qty: 501, reasonCategory: '棚卸差異' })).toMatchObject({ ok: false, code: 'insufficient_available' });
    expect(planStockOperation({ ...base, kind: 'move', qty: 501, toLocationId: 2 })).toMatchObject({ ok: false, code: 'insufficient_available' });
  });
  it('調整は増減どちらも。増やすのは確保に関係ない', () => {
    expect(planStockOperation({ ...base, kind: 'adjust', direction: 'increase', qty: 5000, reasonCategory: '棚卸差異' })).toMatchObject({ ok: true, legs: [{ txType: 'adjust', locationId: 1, qty: 5000 }] });
    expect(planStockOperation({ ...base, kind: 'adjust', direction: 'decrease', qty: 10, reasonCategory: '棚卸差異' })).toMatchObject({ ok: true, legs: [{ txType: 'adjust', locationId: 1, qty: -10 }] });
    expect(planStockOperation({ ...base, kind: 'adjust', qty: 10, reasonCategory: '棚卸差異' })).toMatchObject({ ok: false });
  });
  it('移動は出庫と入庫の2本。移動先が同じ・未指定は不可。理由は任意', () => {
    expect(planStockOperation({ ...base, kind: 'move', qty: 100, toLocationId: 2 })).toMatchObject({
      ok: true, reason: null, legs: [{ txType: 'move_out', locationId: 1, qty: -100 }, { txType: 'move_in', locationId: 2, qty: 100 }],
    });
    expect(planStockOperation({ ...base, kind: 'move', qty: 100, toLocationId: 1 })).toMatchObject({ ok: false, code: 'invalid_destination' });
    expect(planStockOperation({ ...base, kind: 'move', qty: 100 })).toMatchObject({ ok: false, code: 'invalid_destination' });
  });
  it('保留中のロットは操作できる（判定の対象外）。廃棄済みは不可。数量は正', () => {
    expect(planStockOperation({ ...base, lotStatus: 'hold', kind: 'dispose', qty: 100, reasonCategory: '品質不良' })).toMatchObject({ ok: true });
    expect(planStockOperation({ ...base, lotStatus: 'disposed', kind: 'move', qty: 1, toLocationId: 2 })).toMatchObject({ ok: false, code: 'disposed_lot' });
    expect(planStockOperation({ ...base, kind: 'move', qty: 0, toLocationId: 2 })).toMatchObject({ ok: false, code: 'invalid_qty' });
  });
});

describe('ロットの期限種別の不変条件（D-39）', () => {
  const base = { status: 'available' as const, expiryConfirmed: true, allergensConfirmed: true };
  it('期限を要する種別（賞味・消費）で期限日が空なら、確認済みでも使用不可。none の NULL は正当', () => {
    expect(lotUnusableReasons({ ...base, expiryType: 'best_before', expiryDate: null })).toEqual(['expiry_unconfirmed']);
    expect(lotUnusableReasons({ ...base, expiryType: 'use_by', expiryDate: null })).toEqual(['expiry_unconfirmed']);
    expect(lotUnusableReasons({ ...base, expiryType: 'none', expiryDate: null })).toEqual([]);
    expect(lotUnusableReasons({ ...base, expiryType: 'best_before', expiryDate: '2027-01-01' })).toEqual([]);
    expect(lotUnusableReasons({ ...base, expiryType: 'best_before', expiryDate: '2027-01-01', expiryConfirmed: false })).toEqual(['expiry_unconfirmed']);
  });
  it('checkLotUsable も全用途で同じ（期限が空のロットは使えない）', () => {
    for (const purpose of ['consume', 'allocate', 'ship', 'plan'] as const) {
      const r = checkLotUsable({ purpose, targetDate: '2026-12-27', lot: { ...base, expiryType: 'use_by', expiryDate: null, usableFrom: '2026-12-01', madeOn: '2026-12-01' } });
      expect(r.usable).toBe(false);
      expect(r.reasons.map((x) => x.code)).toEqual(['expiry_unconfirmed']);
    }
  });
});
