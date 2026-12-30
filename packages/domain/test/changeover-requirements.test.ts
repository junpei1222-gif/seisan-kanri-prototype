// アレルゲン切替の要否判定（D-11、4.4項6の3）と、原材料所要量の展開・仮配分（P02）の単体テスト（ステップ3）。
import { describe, it, expect } from 'vitest';
import { changeoverRequired, computeRequirements, type PlanItem, type PlanBomVersion, type ReqLot, type ReqOrder } from '../src';

const MILK = 3, EGG = 2, WHEAT = 1;

describe('切替要否の判定（P01の警告）', () => {
  it('A − B ≠ ∅（直前に含まれ、次に含まれないアレルゲンがある）なら必須。除去対象は A − B', () => {
    expect(changeoverRequired({ prevAllergenIds: [WHEAT, EGG, MILK], nextAllergenIds: [WHEAT, EGG], lineMode: 'allergen_diff', prevItemId: 2, nextItemId: 1 })).toEqual({ required: true, removedAllergenIds: [MILK] });
  });
  it('直前の含有が次に含まれる（A ⊆ B）なら差分方式では不要。ライン初回（直前なし）も不要', () => {
    expect(changeoverRequired({ prevAllergenIds: [WHEAT], nextAllergenIds: [WHEAT, EGG], lineMode: 'allergen_diff', prevItemId: 2, nextItemId: 1 }).required).toBe(false);
    expect(changeoverRequired({ prevAllergenIds: null, nextAllergenIds: [WHEAT], lineMode: 'always', prevItemId: null, nextItemId: 1 }).required).toBe(false);
  });
  it('切替方式 always：含有が含まれていても品目が変わるなら必要（除去対象は空のまま）。同じ品目なら差分で判定', () => {
    expect(changeoverRequired({ prevAllergenIds: [WHEAT], nextAllergenIds: [WHEAT, EGG], lineMode: 'always', prevItemId: 2, nextItemId: 1 })).toEqual({ required: true, removedAllergenIds: [] });
    expect(changeoverRequired({ prevAllergenIds: [WHEAT], nextAllergenIds: [WHEAT, EGG], lineMode: 'always', prevItemId: 1, nextItemId: 1 }).required).toBe(false);
  });
});

describe('原材料所要量（P02）', () => {
  const mk = (id: number, code: string, itemType: PlanItem['itemType'], isSet = false): PlanItem => ({
    id, code, name: code, itemType, isSet, leadDays: 0, lotMinQty: 0, lotStepQty: 0, safetyQty: 0, shelfLifeDays: null, defaultLineId: null, qtyUnit: 1, unitName: 'g',
  });
  const items = [mk(1, 'P', 'product'), mk(2, 'M1', 'material'), mk(3, 'MID', 'intermediate'), mk(4, 'M2', 'material'), mk(5, 'SET', 'product', true), mk(1 + 5, 'K', 'packaging')];
  const v = (id: number, itemId: number, lines: { c: number; qty: number; loss?: number }[], base = 1000): PlanBomVersion => ({
    id, productItemId: itemId, versionNo: 1, status: 'active', effectiveFrom: '2020-01-01', effectiveTo: null, shelfLifeDays: null, baseOutputQty: base,
    lines: lines.map((l) => ({ componentItemId: l.c, qty: l.qty, lossRatePermille: l.loss ?? 0 })),
  });
  const versions = [v(1, 1, [{ c: 2, qty: 500, loss: 100 }, { c: 3, qty: 200 }]), v(2, 3, [{ c: 4, qty: 300 }]), v(3, 5, [{ c: 1, qty: 6000 }, { c: 6, qty: 1000 }])];
  const ord = (id: number, itemId: number, date: string, qty: number, versionId: number): ReqOrder => ({
    orderId: id, orderNo: `PO-${id}`, itemId, produceDate: date, qty, versionId, versionNo: 1, versionChange: null, overdue: false, lineId: 1, status: 'planned',
  });
  const lot = (id: number, itemId: number, free: number, expiry: string | null, state: ReqLot['state'] = 'ok', madeOn = '2026-12-01'): ReqLot => ({
    lotId: id, lotNo: `L${id}`, itemId, freeQty: free, expiryDate: expiry, madeOn, usableFrom: madeOn, state, reasons: state === 'ok' ? [] : ['x'],
  });

  it('ロス率込みで展開する（500×(1+10%)）。中間品は自社製造の配合をさらに展開して表示する。詰め合わせの構成製品は計画の需要へ渡す（原材料には展開しない）', () => {
    const r = computeRequirements({
      businessDate: '2026-12-27', items, versions, lots: [],
      orders: [ord(1, 1, '2026-12-28', 2000, 1), ord(2, 5, '2026-12-28', 3, 3)],
    });
    const row = (id: number) => r.rows.find((x) => x.itemId === id)!;
    expect(row(2).requiredQty).toBe(1100); // 2000 × 500/1000 × 1.1
    expect(row(3)).toMatchObject({ kind: 'intermediate', requiredQty: 400 });
    expect(row(4)).toMatchObject({ kind: 'material', requiredQty: 120 }); // 中間品400 × 300/1000
    expect(row(4).details[0]!.via).toContain('MID');
    expect(row(1)).toMatchObject({ kind: 'passed_to_plan', requiredQty: 18 });
    expect(row(6)).toMatchObject({ kind: 'material', requiredQty: 3 });
    expect(r.rows.some((x) => x.itemId === 2 && x.kind === 'passed_to_plan')).toBe(false);
  });

  it('在庫は製造日の使用可否（使用可能日・期限）を通ったものから期限の早い順に充当。期限未確認・期限切れ予定は別に表示し、不足を出す', () => {
    const r = computeRequirements({
      businessDate: '2026-12-27', items, versions,
      lots: [lot(1, 2, 300, '2026-12-30'), lot(2, 2, 400, '2027-01-20'), lot(3, 2, 800, null, 'expiry_unconfirmed'), lot(4, 2, 100, '2026-12-27', 'other')],
      orders: [ord(1, 1, '2026-12-28', 1000, 1), ord(2, 1, '2026-12-31', 1000, 1)],
    });
    const m1 = r.rows.find((x) => x.itemId === 2)!;
    // 必要：1000×0.5×1.1＝550 を2回（12-28 と 12-31）。12-28：L1(300)→L2(250)。12-31：L1は期限切れで使えず L2 の残り150のみ → 不足400
    expect(m1.requiredQty).toBe(1100);
    expect(m1.details[0]!.allocated).toEqual([{ lotNo: 'L1', qty: 300 }, { lotNo: 'L2', qty: 250 }]);
    expect(m1.details[1]).toMatchObject({ allocated: [{ lotNo: 'L2', qty: 150 }], shortageQty: 400 });
    expect(m1).toMatchObject({ availableQty: 700, shortageQty: 400, unconfirmedQty: 800, shortageIfConfirmedQty: 0 });
    expect(m1.expiringBeforeUseQty).toBe(0); // L1は使い切った
  });

  it('使用予定日までに期限が切れる量（使われずに残る分）を出す', () => {
    const r = computeRequirements({
      businessDate: '2026-12-27', items, versions,
      lots: [lot(1, 2, 900, '2026-12-29'), lot(2, 2, 900, '2027-02-01')], orders: [ord(1, 1, '2026-12-28', 200, 1), ord(2, 1, '2027-01-05', 200, 1)],
    });
    const m1 = r.rows.find((x) => x.itemId === 2)!;
    expect(m1.shortageQty).toBe(0);
    expect(m1.expiringBeforeUseQty).toBe(790); // L1 の残り（900−110）が、最後の使用日 2027-01-05 までに期限切れ
  });

  it('版が決まらない指示は所要量を出せないことを注記する', () => {
    const r = computeRequirements({ businessDate: '2026-12-27', items, versions, lots: [], orders: [{ ...ord(1, 1, '2026-12-28', 100, 1), versionId: null }] });
    expect(r.rows).toEqual([]);
    expect(r.notes[0]).toContain('配合の版が決まらない');
  });

  it('P02 現在庫は必要量で打ち切らず、確認後も使用日に間に合わないロットは除く', () => {
    const r = computeRequirements({ businessDate: '2026-12-27', items, versions,
      orders: [ord(1,1,'2026-12-28',1000,1)],
      lots: [lot(1,2,700,'2027-01-30'),lot(2,2,500,'2026-12-27','expiry_unconfirmed')] });
    expect(r.rows.find(x => x.itemId === 2)).toMatchObject({ usableStockQty: 700, availableQty: 550, unconfirmedQty: 0 });
  });

  it('P02 確認した場合は初日から期限の早い順に再配分する', () => {
    const r = computeRequirements({ businessDate: '2026-12-27', items, versions,
      orders: [ord(1,1,'2026-12-28',1000,1),ord(2,1,'2026-12-29',1000,1)],
      lots: [lot(1,2,550,'2027-01-30'),lot(2,2,550,'2026-12-28','expiry_unconfirmed')] });
    expect(r.rows.find(x => x.itemId === 2)).toMatchObject({ shortageQty: 550, shortageIfConfirmedQty: 0 });
  });

  it('P02 中間品が6階層でも最下層の原料を無言で落とさない', () => {
    const chain = Array.from({length: 8}, (_, k) => mk(k+1, String(k), k === 0 ? 'product' : k === 7 ? 'material' : 'intermediate'));
    const r = computeRequirements({ businessDate: '2026-12-27', items: chain,
      versions: chain.slice(0,7).map(x => v(x.id, x.id, [{c:x.id+1,qty:1000}])),
      orders: [ord(1,1,'2026-12-28',1000,1)], lots: [] });
    expect(r.rows.find(x => x.itemId === 8)?.requiredQty).toBe(1000);
  });
});
