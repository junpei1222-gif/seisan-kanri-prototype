// H01 の引当計画（allocation.ts）：D-31 の並び（計画と共通の sortDemands）・FEFO・場所の順・欠品・使用不可の除外。DBは使わない。
import { describe, it, expect } from 'vitest';
import { addDays, planAllocation, allocationCandidates, allocationJudgeDate, type AllocDemand, type AllocSupply, type DeliveryRule } from '../src';

const T = '2026-12-27';
const d = (k: number) => addDays(T, k);
const NONE: DeliveryRule = { rule: 'none' };
const RATIO23: DeliveryRule = { rule: 'min_ratio', ratioNum: 2, ratioDen: 3 };
const dem = (id: number, qty: number, shipOff: number, rule: DeliveryRule, orderNo = `SO-${id}`): AllocDemand =>
  ({ id, orderNo, lineNo: 1, itemId: 1, shipDate: d(shipOff), qty, rule });
const sup = (lotId: number, free: number, madeOff: number, expOff: number | null, o: { loc?: number; ship?: boolean; def?: boolean; status?: 'available' | 'hold'; usableOff?: number } = {}): AllocSupply => ({
  lotId, lotNo: `L${lotId}`, expiryDate: expOff === null ? null : d(expOff), madeOn: d(madeOff), locationId: o.loc ?? 1, locationCode: `LOC${o.loc ?? 1}`,
  isDefaultLocation: o.def ?? true, isShippingLocation: o.ship ?? false, itemId: 1, free,
  lot: { status: o.status ?? 'available', expiryConfirmed: true, allergensConfirmed: true, expiryType: 'best_before', expiryDate: expOff === null ? null : d(expOff), usableFrom: d(o.usableOff ?? madeOff), madeOn: d(madeOff) },
});

describe('allocationJudgeDate（D-06）', () => {
  it('出荷日を過ぎた受注は業務日付、先の出荷日はそのまま', () => {
    expect(allocationJudgeDate(d(-3), T)).toBe(T);
    expect(allocationJudgeDate(T, T)).toBe(T);
    expect(allocationJudgeDate(d(2), T)).toBe(d(2));
  });
});

describe('planAllocation', () => {
  it('(n) 判定日が同じなら ルールあり（Y）→ ルールなし（X）：Y に L1、X に L2、欠品なし。元の出荷日の順（X が先）にはしない', () => {
    const r = planAllocation(
      [dem(1, 48, -1, NONE, 'SO-X'), dem(2, 48, 0, RATIO23, 'SO-Y')],
      [sup(1, 48, -5, 15), sup(2, 48, -14, 16)], T);
    expect(r.order).toEqual([2, 1]);
    expect(r.picks.map((p) => [p.demandId, p.lotId, p.qty])).toEqual([[2, 1, 48], [1, 2, 48]]);
    expect(r.shortages.size).toBe(0);
  });
  it('対照：両社ともルールありなら元の出荷日の早い順で X が L1 を取り、Y は L2 を使えず欠品（最適化しない）', () => {
    const r = planAllocation(
      [dem(1, 48, -1, { rule: 'min_days', minDays: 1 }, 'SO-X'), dem(2, 48, 0, RATIO23, 'SO-Y')],
      [sup(1, 48, -5, 15), sup(2, 48, -14, 16)], T);
    expect(r.picks.map((p) => [p.demandId, p.lotId])).toEqual([[1, 1]]);
    expect(r.shortages.get(2)).toBe(48);
  });
  it('判定日の早い受注が先：先の出荷日の受注より、出荷日を過ぎて業務日付で判定される受注が先に在庫を取る', () => {
    const r = planAllocation([dem(1, 10, 2, NONE), dem(2, 10, -5, NONE)], [sup(1, 10, -3, 12)], T);
    expect(r.order).toEqual([2, 1]);
    expect(r.picks).toHaveLength(1);
    expect(r.picks[0]).toMatchObject({ demandId: 2 });
    expect(r.shortages.get(1)).toBe(10);
  });
  it('前のロットを使い切って次へ進んでも順位は1。同じロットは出荷待ち → 既定場所 → その他の順', () => {
    const r = planAllocation([dem(1, 50, 0, NONE)], [
      sup(1, 20, -5, 10, { loc: 2, def: false }), sup(1, 20, -5, 10, { loc: 1, def: true }), sup(1, 20, -5, 10, { loc: 3, def: false, ship: true }), sup(2, 100, -1, 20),
    ], T);
    expect(r.picks.map((p) => [p.lotId, p.locationId, p.qty, p.fefoRank])).toEqual([[1, 3, 20, 1], [1, 1, 20, 1], [1, 2, 10, 1]]);
  });
  it('保留・使用可能日前・期限切れ・納品期限を満たさないロットは使わない（欠品）。空き0の場所は候補にならない', () => {
    const r = planAllocation([dem(1, 10, 0, RATIO23)], [
      sup(1, 100, -3, 12, { status: 'hold' }), sup(2, 100, -20, -1), sup(3, 100, -1, 20, { usableOff: 2 }), sup(4, 100, -30, 3), sup(5, 0, -3, 12),
    ], T);
    expect(r.picks).toHaveLength(0);
    expect(r.shortages.get(1)).toBe(10);
  });
  it('候補の一覧：使えるロットがFEFO順で先、使えないロットは理由つきで後（順位なし）', () => {
    const c = allocationCandidates({ itemId: 1, rule: RATIO23, shipDate: d(0) }, [sup(1, 10, -30, 3), sup(2, 10, -3, 12), sup(3, 10, -4, 11)], T);
    expect(c.map((x) => [x.lotId, x.usable, x.fefoRank])).toEqual([[3, true, 1], [2, true, 2], [1, false, null]]);
    expect(c[2]!.reasons.map((r) => r.code)).toEqual(['delivery_shelf_life']);
  });
  it('同じ入力からは同じ結果（再現性）', () => {
    const ds = [dem(3, 20, 0, NONE), dem(1, 20, 0, NONE), dem(2, 20, 0, RATIO23)];
    const ss = [sup(1, 30, -5, 15), sup(2, 30, -14, 16)];
    expect(JSON.stringify(planAllocation(ds, ss, T))).toBe(JSON.stringify(planAllocation([...ds].reverse(), ss, T)));
  });
});
