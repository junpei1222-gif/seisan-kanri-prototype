import { describe, it, expect } from 'vitest';
import { selectBomVersion, BomOverlapError, diffBom, checkActivation, checkEndDateChange, checkRetire, findCycle, type BomVersionLite, type ItemLite, type OrderRef } from '../src';

const v = (id: number, no: number, status: BomVersionLite['status'], from: string | null, to: string | null, product = 1): BomVersionLite => ({ id, productItemId: product, versionNo: no, status, effectiveFrom: from, effectiveTo: to });

describe('製造予定日による版の選択（D-07）', () => {
  const vs = [v(1, 1, 'active', '2026-11-27', '2026-12-25'), v(2, 2, 'active', '2026-12-26', null), v(3, 3, 'draft', null, null), v(9, 1, 'active', '2026-01-01', null, 2)];
  it('適用期間に入る有効版を選ぶ（境界は両端を含む）', () => {
    expect(selectBomVersion(vs, 1, '2026-12-25')?.id).toBe(1);
    expect(selectBomVersion(vs, 1, '2026-12-26')?.id).toBe(2);
    expect(selectBomVersion(vs, 1, '2027-06-01')?.id).toBe(2);
  });
  it('どの版も適用外なら null。下書き・廃止は選ばない', () => {
    expect(selectBomVersion(vs, 1, '2026-11-26')).toBeNull();
    expect(selectBomVersion([v(1, 1, 'retired', '2026-01-01', null)], 1, '2026-06-01')).toBeNull();
  });
  it('他の製品の版は選ばない', () => {
    expect(selectBomVersion(vs, 2, '2026-12-01')?.id).toBe(9);
  });
  it('適用期間が重なっていれば異常として検出する', () => {
    expect(() => selectBomVersion([v(1, 1, 'active', '2026-01-01', null), v(2, 2, 'active', '2026-02-01', null)], 1, '2026-03-01')).toThrow(BomOverlapError);
  });
});

describe('前版との差分', () => {
  const before = { baseOutputQty: 600_000, shelfLifeDays: 20, lines: [{ componentItemId: 1, qty: 90_000_000, lossRatePermille: 0 }, { componentItemId: 2, qty: 3_000_000, lossRatePermille: 0 }, { componentItemId: 3, qty: 1_000, lossRatePermille: 0 }] };
  it('追加・削除・数量変更・変更なしを区別する', () => {
    const after = { baseOutputQty: 600_000, shelfLifeDays: 20, lines: [{ componentItemId: 1, qty: 90_000_000, lossRatePermille: 0 }, { componentItemId: 2, qty: 2_700_000, lossRatePermille: 0 }, { componentItemId: 4, qty: 5, lossRatePermille: 0 }] };
    const d = diffBom(before, after);
    const kind = (id: number) => d.lines.find((l) => l.componentItemId === id)!.kind;
    expect(kind(1)).toBe('unchanged');
    expect(kind(2)).toBe('changed'); // 上白糖 3.000kg → 2.700kg
    expect(kind(3)).toBe('removed');
    expect(kind(4)).toBe('added');
    expect(d.baseOutputChanged).toBe(false);
    expect(d.shelfLifeChanged).toBe(false);
  });
  it('基準出来高が違っても、同じ割合なら変更なし', () => {
    const after = { baseOutputQty: 1_200_000, shelfLifeDays: 21, lines: before.lines.map((l) => ({ ...l, qty: l.qty * 2 })) };
    const d = diffBom(before, after);
    expect(d.lines.every((l) => l.kind === 'unchanged')).toBe(true);
    expect(d.baseOutputChanged).toBe(true);
    expect(d.shelfLifeChanged).toBe(true);
  });
  it('ロス率の変更は変更扱い', () => {
    const d = diffBom(before, { ...before, lines: [{ ...before.lines[0]!, lossRatePermille: 20 }, ...before.lines.slice(1)] });
    expect(d.lines.find((l) => l.componentItemId === 1)!.kind).toBe('changed');
  });
});

describe('有効化時の検査（D-07, D-22）', () => {
  const item = (id: number, itemType: ItemLite['itemType'], isSet = false): ItemLite => ({ id, code: `I${id}`, name: `品${id}`, itemType, isSet });
  const items = new Map<number, ItemLite>([
    [1, item(1, 'product')], [2, item(2, 'material')], [3, item(3, 'intermediate')], [4, item(4, 'product')],
    [5, item(5, 'product', true)], [6, item(6, 'packaging')], [7, item(7, 'product', true)],
  ]);
  const base = {
    version: v(20, 3, 'draft', null, null),
    product: items.get(1)!,
    lines: [{ componentItemId: 2, convertible: true }],
    items,
    otherVersions: [v(10, 2, 'active', '2026-12-01', null)],
    getActiveComponentIds: (_: number): number[] => [],
    orders: [] as OrderRef[],
    newEffectiveFrom: '2026-12-28',
    businessDate: '2026-12-27',
  };
  it('問題がなければ通り、旧版の終了日を新版の開始日の前日にする計画を返す', () => {
    const r = checkActivation(base);
    expect(r.ok).toBe(true);
    expect(r.plan.truncations).toEqual([{ versionId: 10, newEffectiveTo: '2026-12-27' }]);
  });
  it('開始日が業務日付より前は不可', () => {
    const r = checkActivation({ ...base, newEffectiveFrom: '2026-12-26' });
    expect(r.issues.map((i) => i.code)).toContain('start_before_business_date');
  });
  it('開始日が既存の有効版の開始日以前なら不可', () => {
    const r = checkActivation({ ...base, businessDate: '2026-11-01', newEffectiveFrom: '2026-12-01' });
    expect(r.issues.map((i) => i.code)).toContain('start_not_after_existing');
  });
  it('明細なしは不可', () => {
    expect(checkActivation({ ...base, lines: [] }).issues.map((i) => i.code)).toContain('no_lines');
  });
  it('詰め合わせの中に詰め合わせは入れられない（1段まで）', () => {
    const r = checkActivation({ ...base, product: items.get(5)!, lines: [{ componentItemId: 7, convertible: true }] });
    expect(r.issues.map((i) => i.code)).toContain('set_in_set');
  });
  it('詰め合わせには詰め合わせでない製品・資材を入れられる。通常の製品には製品を入れられない', () => {
    const ok = checkActivation({ ...base, product: items.get(5)!, lines: [{ componentItemId: 1, convertible: true }, { componentItemId: 4, convertible: true }, { componentItemId: 6, convertible: true }] });
    expect(ok.ok).toBe(true);
    const ng = checkActivation({ ...base, lines: [{ componentItemId: 4, convertible: true }] });
    expect(ng.issues.map((i) => i.code)).toContain('product_in_non_set');
  });
  it('自己参照は不可', () => {
    expect(checkActivation({ ...base, lines: [{ componentItemId: 1, convertible: true }] }).issues.map((i) => i.code)).toContain('self_reference');
  });
  it('循環参照（中間品の有効版をたどると自分に戻る）は不可', () => {
    const r = checkActivation({ ...base, lines: [{ componentItemId: 3, convertible: true }], getActiveComponentIds: (id) => (id === 3 ? [1] : []) });
    const cyc = r.issues.find((i) => i.code === 'cycle');
    expect(cyc).toBeTruthy();
    expect(cyc!.itemIds).toEqual([1, 3, 1]);
  });
  it('単位が換算できない明細は不可', () => {
    expect(checkActivation({ ...base, lines: [{ componentItemId: 2, convertible: false }] }).issues.map((i) => i.code)).toContain('unit_not_convertible');
  });
  it('旧版を固定した確定済み指示が新版の開始日以降にあれば止める。案は選び直す対象。開始日より前の指示は対象外', () => {
    const orders: OrderRef[] = [
      { id: 1, orderNo: 'PO-1', itemId: 1, bomVersionId: 10, plannedDate: '2026-12-30', status: 'released' },
      { id: 2, orderNo: 'PO-2', itemId: 1, bomVersionId: 10, plannedDate: '2026-12-27', status: 'released' },
      { id: 3, orderNo: 'PO-3', itemId: 1, bomVersionId: 10, plannedDate: '2026-12-29', status: 'planned' },
      { id: 4, orderNo: 'PO-4', itemId: 1, bomVersionId: 10, plannedDate: '2026-12-30', status: 'cancelled' },
    ];
    const r = checkActivation({ ...base, orders });
    expect(r.ok).toBe(false);
    const blk = r.issues.find((i) => i.code === 'orders_block')!;
    expect(blk.orders!.map((o) => o.id)).toEqual([1]);
    expect(r.plan.reselectOrderIds).toEqual([3]);
    // 確定解除（planned に戻る）後は有効化できる
    const r2 = checkActivation({ ...base, orders: orders.map((o) => (o.id === 1 ? { ...o, status: 'planned' as const } : o)) });
    expect(r2.ok).toBe(true);
    expect(r2.plan.reselectOrderIds.sort()).toEqual([1, 3]);
  });
  it('findCycle：輪にならなければ null', () => {
    expect(findCycle(1, [3], (id) => (id === 3 ? [2] : []))).toBeNull();
  });
});

describe('適用終了日の変更・廃止', () => {
  const ver = v(10, 1, 'active', '2026-12-01', null);
  const ord = (id: number, planned: string, status: OrderRef['status']): OrderRef => ({ id, orderNo: `PO-${id}`, itemId: 1, bomVersionId: 10, plannedDate: planned, status });
  it('確定済み指示の製造予定日より前に終了日は設定できない', () => {
    const iss = checkEndDateChange({ version: ver, newEffectiveTo: '2026-12-29', otherVersions: [], orders: [ord(1, '2026-12-30', 'released')] });
    expect(iss.length).toBe(1);
    expect(iss[0]!.orders!.length).toBe(1);
    expect(checkEndDateChange({ version: ver, newEffectiveTo: '2026-12-30', otherVersions: [], orders: [ord(1, '2026-12-30', 'released')] })).toEqual([]);
  });
  it('開始日より前の終了日・次の有効版との重なりは不可', () => {
    expect(checkEndDateChange({ version: ver, newEffectiveTo: '2026-11-30', otherVersions: [], orders: [] }).length).toBe(1);
    const next = v(11, 2, 'active', '2027-01-01', null);
    expect(checkEndDateChange({ version: ver, newEffectiveTo: null, otherVersions: [next], orders: [] }).length).toBe(1);
    expect(checkEndDateChange({ version: ver, newEffectiveTo: '2026-12-31', otherVersions: [next], orders: [] })).toEqual([]);
  });
  it('廃止は、確定済み・製造中の指示がある間は不可', () => {
    expect(checkRetire({ version: ver, orders: [ord(1, '2026-12-30', 'in_progress')] }).length).toBe(1);
    expect(checkRetire({ version: ver, orders: [ord(1, '2026-12-30', 'completed')] })).toEqual([]);
    expect(checkRetire({ version: v(2, 2, 'draft', null, null), orders: [] }).length).toBe(1);
  });
});
