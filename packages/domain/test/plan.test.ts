// 生産計画の計算（設計書 4.4項8）の計算例 (a)〜(p) と、計画の基本規則のテスト（ステップ3）。
// 指定のない追加の需要・供給・安全在庫はゼロ、セットのロットサイズは最小・刻みとも1箱、
// 指定のない構成品は p に十分あり期限にも余裕があるものとする（4.4項8 の前提）。数量は基準単位の1/1000（1個＝1000）。
import { describe, it, expect } from 'vitest';
import {
  addDays, computePlan, compareDemand, roundUpLot, roundDownLot,
  type PlanInput, type PlanItem, type PlanBomVersion, type PlanDemand, type PlanLot, type PlanOrder, type PlanReservation, type PlanResult, type DeliveryRule,
} from '../src';

const T = '2026-12-27';
const d = (k: number) => addDays(T, k);
const n = (x: number) => x * 1000;

const NONE: DeliveryRule = { rule: 'none' };
const RATIO23: DeliveryRule = { rule: 'min_ratio', ratioNum: 2, ratioDen: 3 };
const minDays = (k: number): DeliveryRule => ({ rule: 'min_days', minDays: k });

let seq = 100;
function item(id: number, code: string, o: Partial<PlanItem> = {}): PlanItem {
  return {
    id, code, name: code, itemType: 'product', isSet: false, leadDays: 0, lotMinQty: 0, lotStepQty: 0, safetyQty: 0, shelfLifeDays: null,
    defaultLineId: 1, qtyUnit: 1000, unitName: '個', ...o,
  };
}
function ver(itemId: number, o: { versionNo?: number; from?: string; to?: string | null; days?: number | null; lines?: { c: number; qty: number }[]; base?: number; id?: number } = {}): PlanBomVersion {
  return {
    id: o.id ?? ++seq, productItemId: itemId, versionNo: o.versionNo ?? 1, status: 'active', effectiveFrom: o.from ?? '2020-01-01', effectiveTo: o.to ?? null,
    shelfLifeDays: o.days ?? null, baseOutputQty: o.base ?? n(1), lines: (o.lines ?? []).map((l) => ({ componentItemId: l.c, qty: l.qty, lossRatePermille: 0 })),
  };
}
function dem(id: string, itemId: number, qtyUnits: number, shipOffset: number, o: { rule?: DeliveryRule; orderNo?: string; lineNo?: number; customer?: number } = {}): PlanDemand {
  return { id, orderNo: o.orderNo ?? id, lineNo: o.lineNo ?? 1, customerId: o.customer ?? 1, itemId, qty: n(qtyUnits), shipDate: d(shipOffset), rule: o.rule ?? NONE };
}
function lot(id: number, itemId: number, qtyUnits: number, madeOffset: number, expiryOffset: number | null, o: { usableOffset?: number; reasons?: string[] } = {}): PlanLot {
  return { lotId: id, lotNo: `L${id}`, itemId, freeQty: n(qtyUnits), expiryDate: expiryOffset === null ? null : d(expiryOffset), madeOn: d(madeOffset), usableFrom: d(o.usableOffset ?? madeOffset), unusableReasons: o.reasons ?? [] };
}
function ord(id: number, itemId: number, status: PlanOrder['status'], plannedOffset: number, qtyUnits: number, o: Partial<PlanOrder> = {}): PlanOrder {
  return {
    id, orderNo: `PO-${String(id).padStart(3, '0')}`, itemId, status, plannedDate: d(plannedOffset), plannedQty: n(qtyUnits), registeredGoodQty: 0,
    hasConfirmedResult: false, hasDraftResult: false, isLocked: false, bomVersionId: null, lineId: 1, ...o,
  };
}
function plan(i: Partial<PlanInput> & { items: PlanItem[]; versions: PlanBomVersion[]; endOffset?: number }): PlanResult {
  return computePlan({ businessDate: T, endDate: d(i.endOffset ?? 2), demands: [], lots: [], orders: [], ...i });
}
/** 業務日付を変えて計算する（lots・orders などの省略時は空） */
function planAt(businessDate: string, i: Partial<PlanInput> & { items: PlanItem[]; versions: PlanBomVersion[]; endDate: string }): PlanResult {
  return computePlan({ businessDate, demands: [], lots: [], orders: [], ...i });
}
const itemPlan = (r: PlanResult, id: number) => r.items.find((x) => x.itemId === id)!;
const demandRes = (r: PlanResult, itemId: number, demandId: string) => itemPlan(r, itemId).demands.find((x) => x.id === demandId)!;
const casesOf = (r: PlanResult, itemId: number) => r.cases.filter((c) => c.itemId === itemId);

// 栗あんまん相当：リードタイム2日・最小48個・刻み48個・期限20日
const A = item(1, 'A', { leadDays: 2, lotMinQty: n(48), lotStepQty: n(48), shelfLifeDays: 20 });

describe('計算例 (a) 条件付きの在庫', () => {
  const base = () => ({
    items: [A], versions: [ver(1, { days: 20 })],
    demands: [dem('A社', 1, 720, 2, { rule: RATIO23 })],
    // L1：残存 15/20 ≥ 2/3 で出せる。L2：残存 10/20 ＜ 2/3 で出せない（A社の条件外）
    lots: [lot(1, 1, 120, -3, 17), lot(2, 1, 600, -8, 12)],
  });
  it('720個のうち600個が条件外なら、不足は600個（総量だけの「不足0」にならない）。48個刻みで624個、製造予定日 T', () => {
    const r = plan(base());
    const dr = demandRes(r, 1, 'A社');
    expect(dr.assigned.filter((a) => a.supplyKind === 'lot').reduce((s, a) => s + a.qty, 0)).toBe(n(120));
    expect(dr.rejected.map((x) => x.supplyLabel)).toContain('L2'); // 条件外の在庫（理由別に表示）
    expect(dr.rejected.find((x) => x.supplyLabel === 'L2')!.why).toBe('delivery');
    const cs = casesOf(r, 1);
    expect(cs).toHaveLength(1);
    expect(cs[0]).toMatchObject({ plannedDate: T, qty: n(624), usableFrom: d(2), expiry: d(20) });
    expect(cs[0]!.delays).toEqual([]); // 遅れ表示なし
    expect(dr.satisfiedQty).toBe(n(720));
  });
  it('100個を引当済みなら、需要の残り620個と未引当在庫620個で計算し、同じ需要を二重に数えない（不足は同じ600個）', () => {
    const r = plan({ ...base(), demands: [dem('A社', 1, 620, 2, { rule: RATIO23 })], lots: [lot(1, 1, 20, -3, 17), lot(2, 1, 600, -8, 12)] });
    expect(casesOf(r, 1)[0]).toMatchObject({ qty: n(624), plannedDate: T });
  });
  it('同じ入力で2回続けて実行しても案の件数・数量は変わらない（固定していない案は供給に数えず置き換える）', () => {
    const once = plan(base());
    const twice = plan({ ...base(), orders: [ord(9, 1, 'planned', 0, 624, { isLocked: false })] }); // 前回作った固定していない案が残っていても
    expect(twice.cases.map((c) => [c.plannedDate, c.qty])).toEqual(once.cases.map((c) => [c.plannedDate, c.qty]));
  });
});

describe('計算例 (b) 遅れる供給', () => {
  const v = [ver(1, { days: 20 })];
  it('リードタイム2日・出荷日 T の受注48個：T・T+1 は持ち越し、T+2 で製造予定日 T の案48個、出荷遅れの見込み（T → T+2）', () => {
    const r = plan({ items: [A], versions: v, demands: [dem('o', 1, 48, 0)] });
    expect(r.cases).toHaveLength(1);
    expect(r.cases[0]).toMatchObject({ plannedDate: T, qty: n(48), usableFrom: d(2) });
    expect(r.cases[0]!.delays).toEqual([{ from: T, to: d(2), orderNo: 'o' }]);
    const dr = demandRes(r, 1, 'o');
    expect(dr.delayed).toEqual({ from: T, to: d(2) });
    const days = itemPlan(r, 1).days;
    expect(days[0]!.carriedOutQty).toBe(n(48));
    expect(days[1]!.carriedOutQty).toBe(n(48));
  });
  it('案を確定して同じ日に再計算すると、確定済み指示（製造日 T、使用可能日 T+2）が T+2 で充たり、新しい案は出ない（合計48個のまま）', () => {
    const r = plan({ items: [A], versions: v, demands: [dem('o', 1, 48, 0)], orders: [ord(1, 1, 'released', 0, 48, { bomVersionId: v[0]!.id })] });
    expect(r.cases).toHaveLength(0);
    const dr = demandRes(r, 1, 'o');
    expect(dr.assigned).toHaveLength(1);
    expect(dr.assigned[0]).toMatchObject({ supplyKind: 'order', supplyLabel: 'PO-001', day: d(2), qty: n(48) });
  });
  it('T に製造・登録して業務日付を T+2 に進めて再計算すると、需要の判定日は T+2。登録したロット（使用可能日 T+2）が充たって新しい案は0件、「元の出荷日 T → 充当日 T+2」', () => {
    const r = planAt(d(2), {
      endDate: d(4), items: [A], versions: v, demands: [dem('o', 1, 48, 0)],
      lots: [lot(1, 1, 48, 0, 20, { usableOffset: 2 })], orders: [ord(1, 1, 'completed', 0, 48, { registeredGoodQty: n(48), hasConfirmedResult: true })],
    });
    expect(r.cases).toHaveLength(0);
    const dr = demandRes(r, 1, 'o');
    expect(dr.judgeDate).toBe(d(2));
    expect(dr.assigned[0]).toMatchObject({ supplyKind: 'lot', day: d(2) });
    expect(dr.delayed).toEqual({ from: T, to: d(2) });
  });
  it('製造・登録しないまま業務日付を T+2 に進めた場合、未開始の指示の製造日は T+2（使用可能日 T+4）。T+2・T+3 は持ち越して T+4 に充たる。新しい案は0件、指示は予定日超過', () => {
    const r = planAt(d(2), {
      endDate: d(4), items: [A], versions: v, demands: [dem('o', 1, 48, 0)],
      orders: [ord(1, 1, 'released', 0, 48, { bomVersionId: v[0]!.id })],
    });
    expect(r.cases).toHaveLength(0);
    const est = r.orderEstimates[0]!;
    expect(est).toMatchObject({ kind: 'reconfirm', overdue: true, produceDate: d(2), counted: true });
    const dr = demandRes(r, 1, 'o');
    expect(dr.assigned[0]).toMatchObject({ day: d(4), supplyLabel: 'PO-001' });
    expect(dr.delayed).toEqual({ from: T, to: d(4) });
  });
});

describe('計算例 (c) 実ロットの使用可能日', () => {
  it('T に製造・登録したロットの使用可能日は T+2。T・T+1 の需要には充たらない（T+2 の日に初めて充たる）', () => {
    const r = plan({
      items: [A], versions: [ver(1, { days: 20 })], endOffset: 3,
      demands: [dem('o0', 1, 24, 0), dem('o1', 1, 24, 1)], lots: [lot(1, 1, 48, 0, 20, { usableOffset: 2 })],
    });
    for (const id of ['o0', 'o1']) for (const a of demandRes(r, 1, id).assigned) expect(a.day >= d(2)).toBe(true);
    expect(r.cases).toHaveLength(0); // T+2 以降はロットで足りるので新しい案は不要
  });
});

// 詰め合わせ：1箱＝A 6個＋B 6個
const SA = item(1, 'A', { leadDays: 2, lotMinQty: n(48), lotStepQty: n(48), shelfLifeDays: 20 });
const SB = item(2, 'B', { leadDays: 2, lotMinQty: n(48), lotStepQty: n(48), shelfLifeDays: 20 });
const SET = item(3, 'S', { isSet: true, leadDays: 0, lotMinQty: n(1), lotStepQty: n(1), shelfLifeDays: null, defaultLineId: 3 });
const setVersions = () => [
  ver(1, { days: 20 }), ver(2, { days: 20 }),
  ver(3, { days: null, lines: [{ c: 1, qty: n(6) }, { c: 2, qty: n(6) }] }),
];

describe('計算例 (d) 詰め合わせの仮配分', () => {
  const sv = setVersions();
  const setOrder = (o: Partial<PlanOrder> = {}) => ord(10, 3, 'released', 0, 20, { bomVersionId: sv[2]!.id, ...o });
  it('セット20箱の確定済み指示：Aは在庫120個で不足0、Bは在庫100個で不足20個（派生需要20個 → 案は48個に切り上げ）', () => {
    const r = plan({ items: [SA, SB, SET], versions: sv, lots: [lot(1, 1, 120, -3, 17), lot(2, 2, 100, -3, 17)], orders: [setOrder()] });
    expect(casesOf(r, 1)).toHaveLength(0);
    expect(casesOf(r, 2)).toHaveLength(1);
    expect(casesOf(r, 2)[0]).toMatchObject({ qty: n(48), plannedDate: T });
    const lotInfo = r.setLots[0]!;
    expect(lotInfo.components.find((c) => c.itemId === 2)).toMatchObject({ need: n(120), distributed: n(100), derivedQty: n(20) });
    expect(lotInfo.components.find((c) => c.itemId === 1)).toMatchObject({ need: n(120), distributed: n(120), derivedQty: 0 });
  });
  it('同じ指示の下書きでAを120個投入予約済みなら、Aは予約分を充当して不足0個（予約で未引当在庫が0個でも余分に作らない）', () => {
    const reserved: PlanReservation = { orderId: 10, componentItemId: 1, lotId: 1, lotNo: 'L1', qty: n(120), expiryDate: d(17), madeOn: d(-3), usableFrom: d(-3), unusableReasons: [] };
    const r = plan({
      items: [SA, SB, SET], versions: sv, lots: [lot(2, 2, 100, -3, 17)], reservations: [reserved],
      orders: [setOrder({ status: 'in_progress', hasDraftResult: true })],
    });
    expect(casesOf(r, 1)).toHaveLength(0);
    expect(r.setLots[0]!.components.find((c) => c.itemId === 1)).toMatchObject({ reserved: n(120), distributed: 0, derivedQty: 0 });
  });
  it('構成品の最短期限がセットの受注の出荷日より前なら、そのセットの予定ロットは充足に使わない', () => {
    // A の期限が T+1 しかない → セット（期限＝構成ロットの最短）は出荷日 T+3 の受注に使えない
    const r = plan({
      items: [SA, SB, SET], versions: sv, lots: [lot(1, 1, 120, -3, 1), lot(2, 2, 120, -3, 17)], endOffset: 3,
      orders: [setOrder({ plannedQty: n(20) })], demands: [dem('q', 3, 20, 3)],
    });
    expect(r.setLots[0]!.expiry).toBe(d(1));
    const dr = demandRes(r, 3, 'q');
    expect(dr.satisfiedQty).toBe(0);
    expect(dr.unfilled).not.toBeNull();
  });
});

describe('計算例 (e) 組み立て日に間に合わない構成品', () => {
  it('Bのリードタイム2日・在庫100個：Bの案48個（製造予定日 T、T+2 から）。成立数は16箱で、受注20箱のうち16箱だけ充足、残る4箱は未充足（新しいセットの案は作らない）', () => {
    const sv = setVersions();
    const r = plan({
      items: [SA, SB, SET], versions: sv, lots: [lot(1, 1, 120, -3, 17), lot(2, 2, 100, -3, 17)],
      orders: [ord(10, 3, 'released', 0, 20, { bomVersionId: sv[2]!.id })], demands: [dem('q', 3, 20, 0)],
    });
    expect(r.setLots[0]!.formable).toBe(n(16));
    expect(casesOf(r, 2)).toHaveLength(1);
    expect(casesOf(r, 2)[0]).toMatchObject({ qty: n(48), plannedDate: T, usableFrom: d(2) });
    expect(casesOf(r, 2)[0]!.notes.join()).toContain(`セット指示 PO-010 の組み立て日 ${T} に間に合わない（使える日 ${d(2)}）`);
    expect(casesOf(r, 3)).toHaveLength(0);
    const dr = demandRes(r, 3, 'q');
    expect(dr.satisfiedQty).toBe(n(16));
    expect(dr.unfilled).toMatchObject({ qty: n(4) });
    const sh = dr.reasons.find((x) => x.code === 'component_shortage')!;
    expect(sh).toMatchObject({ componentItemId: 2, qty: n(20), availableFrom: d(2) });
    expect(sh.text).toContain('構成品の不足：B 20個');
  });
});

describe('計算例 (f)(j) 割り当ての結果で最短期限が変わる場合', () => {
  const fa = item(1, 'A', { leadDays: 2, lotMinQty: n(48), lotStepQty: n(48), shelfLifeDays: 20 });
  const fs = item(3, 'S', { isSet: true, leadDays: 0, lotMinQty: n(1), lotStepQty: n(1), defaultLineId: 3 });
  const fv = () => [ver(1, { days: 20 }), ver(3, { days: null, lines: [{ c: 1, qty: n(6) }] })];
  it('(f) セットの期限は T+20（構成品を T+1 に作ったと仮定した T+21 ではない）。T+3 の残存17日＜18日で受注に使えず、仮の案は棄却。Aの案は48個のまま。受注は棄却時の見込みとして未充足', () => {
    const r = plan({
      items: [fa, fs], versions: fv(), endOffset: 3,
      demands: [dem('single', 1, 1, 2, { orderNo: 'S1' }), dem('setord', 3, 1, 3, { rule: minDays(18), orderNo: 'S2' })],
    });
    expect(casesOf(r, 1)).toHaveLength(1);
    expect(casesOf(r, 1)[0]).toMatchObject({ qty: n(48), plannedDate: T, expiry: d(20) }); // 製造予定日 T、期限 T+20（派生需要の6個は消えた）
    expect(casesOf(r, 3)).toHaveLength(0); // 仮の案は棄却
    const tent = r.tentativeCases.find((t) => t.itemId === 3)!;
    expect(tent.qty).toBe(0);
    expect(tent.shrinks[0]!.kind).toBe('discarded');
    const dr = demandRes(r, 3, 'setord');
    expect(dr.unfilled).not.toBeNull();
    expect(dr.reasons.map((x) => x.text)).toEqual([`棄却時の見込み：構成品の期限が足りない（仮の案、期限 ${d(20)}）`]);
  });
  it('(j) 単品の受注1個を除くと、Aは T+3 に案48個（製造予定日 T+1、使用可能日 T+3、期限 T+21）を作って派生需要6個に割り当て、セットは成立して棄却されない', () => {
    const r = plan({ items: [fa, fs], versions: fv(), endOffset: 3, demands: [dem('setord', 3, 1, 3, { rule: minDays(18) })] });
    expect(casesOf(r, 1)).toHaveLength(1);
    expect(casesOf(r, 1)[0]).toMatchObject({ qty: n(48), plannedDate: d(1), usableFrom: d(3), expiry: d(21) });
    expect(casesOf(r, 3)).toHaveLength(1);
    expect(casesOf(r, 3)[0]).toMatchObject({ qty: n(1), plannedDate: d(3), expiry: d(21), formable: n(1) });
    const dr = demandRes(r, 3, 'setord');
    expect(dr.unfilled).toBeNull();
    expect(dr.satisfiedQty).toBe(n(1));
  });
});

describe('計算例 (g) 棄却した案の仮配分の戻し', () => {
  it('セットの仮の案を棄却すると、確保していたAの在庫6個が単品の受注に戻る。セットの受注は「棄却時の見込み：構成品の不足：B 6個…」で未充足', () => {
    const ga = item(1, 'A', { leadDays: 0, lotMinQty: n(1), lotStepQty: n(1), shelfLifeDays: 20 });
    const gb = item(2, 'B', { leadDays: 2, lotMinQty: n(1), lotStepQty: n(1), shelfLifeDays: 20 });
    const sv = [ver(1, { days: 20 }), ver(2, { days: 20 }), ver(3, { lines: [{ c: 1, qty: n(6) }, { c: 2, qty: n(6) }] })];
    const r = plan({
      items: [ga, gb, SET], versions: sv, lots: [lot(1, 1, 6, -3, 17)],
      demands: [dem('setord', 3, 1, 0, { orderNo: 'S-SET' }), dem('single', 1, 6, 0, { orderNo: 'S-A' })],
    });
    expect(casesOf(r, 2)).toHaveLength(0); // セットのための構成品の案も残らない
    expect(casesOf(r, 1)).toHaveLength(0);
    expect(demandRes(r, 1, 'single').satisfiedQty).toBe(n(6)); // 単品Aは欠品にならない
    const dr = demandRes(r, 3, 'setord');
    expect(dr.unfilled).not.toBeNull();
    expect(dr.reasons).toHaveLength(1);
    expect(dr.reasons[0]!.text).toBe(`棄却時の見込み：構成品の不足：B 6個（当時の見込みでは ${d(2)} から。この分の構成品の案は作っていません）`);
  });
});

describe('計算例 (h) 条件が混在する需要', () => {
  it('X社（最低残存日数25日）48個は「新しく作っても残存18日＜25日」で案に含めず、Y社48個だけで案48個を作る', () => {
    const r = plan({
      items: [A], versions: [ver(1, { days: 20 })],
      demands: [dem('X', 1, 48, 2, { rule: minDays(25) }), dem('Y', 1, 48, 2)],
    });
    expect(r.cases).toHaveLength(1);
    expect(r.cases[0]!.qty).toBe(n(48));
    const x = demandRes(r, 1, 'X');
    expect(x.unsatisfiable!.text).toContain('新しく作っても残存18日＜25日');
    expect(x.satisfiedQty).toBe(0);
    expect(demandRes(r, 1, 'Y').satisfiedQty).toBe(n(48));
  });
});

describe('計算例 (i) 固定した案・確定解除した案の扱い（計画の計算側）', () => {
  const v = [ver(1, { days: 20 })];
  const need = [dem('o', 1, 96, 2)];
  it('固定していない案は供給に数えず置き換える（件数・数量は同じ）。取消・完了の指示も供給に数えない', () => {
    const r = plan({
      items: [A], versions: v, demands: need,
      orders: [ord(1, 1, 'planned', 0, 96), ord(2, 1, 'cancelled', 0, 96), ord(3, 1, 'completed', 0, 96)],
    });
    expect(r.cases).toHaveLength(1);
    expect(r.cases[0]!.qty).toBe(n(96));
  });
  it('②対照：数量を手で144個にした固定の案は供給に1回だけ数えられ、需要96個を満たすので新しい案は作られない', () => {
    const r = plan({ items: [A], versions: v, demands: need, orders: [ord(1, 1, 'planned', 0, 144, { isLocked: true })] });
    expect(r.cases).toHaveLength(0);
  });
  it('③対照：固定の48個は残り、不足48個に新しい案48個（製造予定日 T）が作られる（合計96個）', () => {
    const r = plan({ items: [A], versions: v, demands: need, orders: [ord(1, 1, 'planned', 0, 48, { isLocked: true })] });
    expect(r.cases).toHaveLength(1);
    expect(r.cases[0]).toMatchObject({ qty: n(48), plannedDate: T });
  });
  it('N15：版を選べない固定案は供給に数えず、除外として明示する（有効版がない日の固定案）', () => {
    const noVer = [ver(1, { days: 20, from: d(1) })]; // T に有効版がない
    const r = plan({ items: [A], versions: noVer, demands: need, orders: [ord(1, 1, 'planned', 0, 144, { isLocked: true })] });
    const est = r.orderEstimates[0]!;
    expect(est).toMatchObject({ counted: false, excluded: 'no_version_locked' });
    expect(est.excludedText).toContain('版を選べない固定案');
    // 供給に数えないので、需要96個は「製造予定日に有効な配合の版がない」ため条件を満たせない（案は作れない）
    expect(r.cases).toHaveLength(0);
    expect(demandRes(r, 1, 'o').unsatisfiable!.text).toContain('有効な配合の版がない');
  });
});

describe('計算例 (k) 確定の計算での持ち越し', () => {
  it('セットのリードタイム1日：T の受注1箱は T+1 へ持ち越し、仮の案1箱（p=T、使用可能日 T+1）が T+1 に充たる。案1箱・出荷遅れの見込み（T → T+1）、未充足にも棄却にもならない', () => {
    const ka = item(1, 'A', { leadDays: 0, lotMinQty: n(1), lotStepQty: n(1), shelfLifeDays: 20 });
    const ks = item(3, 'S', { isSet: true, leadDays: 1, lotMinQty: n(1), lotStepQty: n(1), defaultLineId: 3 });
    const r = plan({
      items: [ka, ks], versions: [ver(1, { days: 20 }), ver(3, { lines: [{ c: 1, qty: n(6) }] })], lots: [lot(1, 1, 6, -3, 17)],
      demands: [dem('q', 3, 1, 0)],
    });
    expect(casesOf(r, 3)).toHaveLength(1);
    expect(casesOf(r, 3)[0]).toMatchObject({ plannedDate: T, usableFrom: d(1), qty: n(1) });
    expect(casesOf(r, 3)[0]!.delays).toEqual([{ from: T, to: d(1), orderNo: 'q' }]);
    const dr = demandRes(r, 3, 'q');
    expect(dr.unfilled).toBeNull();
    expect(dr.satisfiedQty).toBe(n(1));
    expect(dr.delayed).toEqual({ from: T, to: d(1) });
  });
});

describe('計算例 (l) 同じ日の複数の仮の案と、縮小した分の理由', () => {
  const la = item(1, 'A', { leadDays: 2, lotMinQty: n(1), lotStepQty: n(1), shelfLifeDays: 20 });
  const lb = item(2, 'B', { leadDays: 0, lotMinQty: n(1), lotStepQty: n(1), shelfLifeDays: 20 });
  const lc = item(4, 'C', { leadDays: 0, lotMinQty: n(1), lotStepQty: n(1), shelfLifeDays: 20 });
  const s1 = item(3, 'S1', { isSet: true, leadDays: 0, lotMinQty: n(1), lotStepQty: n(1), defaultLineId: 3 });
  const s2 = item(5, 'S2', { isSet: true, leadDays: 0, lotMinQty: n(1), lotStepQty: n(1), defaultLineId: 3 });
  const lv = () => [
    ver(1, { days: 20 }), ver(2, { days: 20 }), ver(4, { days: 20 }),
    ver(3, { lines: [{ c: 1, qty: n(6) }, { c: 2, qty: n(6) }] }), ver(5, { lines: [{ c: 1, qty: n(6) }, { c: 4, qty: n(6) }] }),
  ];
  const stock = () => [lot(1, 1, 6, -3, 17), lot(2, 2, 100, -3, 17), lot(3, 4, 100, -3, 17)];
  it('受注番号の小さい S1 が A の6個を取り、S2 は成立0箱で棄却。S2 の受注は棄却時の見込みで未充足、Aの案は残らない', () => {
    const r = plan({ items: [la, lb, lc, s1, s2], versions: lv(), lots: stock(), demands: [dem('d1', 3, 1, 0, { orderNo: 'SO-1' }), dem('d2', 5, 1, 0, { orderNo: 'SO-2' })] });
    expect(casesOf(r, 3)).toHaveLength(1);
    expect(casesOf(r, 5)).toHaveLength(0);
    expect(casesOf(r, 1)).toHaveLength(0);
    expect(demandRes(r, 3, 'd1').unfilled).toBeNull();
    const d2 = demandRes(r, 5, 'd2');
    expect(d2.unfilled).not.toBeNull();
    expect(d2.reasons[0]!.text).toBe(`棄却時の見込み：構成品の不足：A 6個（当時の見込みでは ${d(2)} から。この分の構成品の案は作っていません）`);
  });
  it('受注番号を入れ替えると結果も入れ替わり、同じ入力で2回計算すれば同じ案・理由になる', () => {
    const input = { items: [la, lb, lc, s1, s2], versions: lv(), lots: stock(), demands: [dem('d1', 3, 1, 0, { orderNo: 'SO-2' }), dem('d2', 5, 1, 0, { orderNo: 'SO-1' })] };
    const r = plan(input);
    expect(casesOf(r, 5)).toHaveLength(1);
    expect(casesOf(r, 3)).toHaveLength(0);
    expect(demandRes(r, 3, 'd1').unfilled).not.toBeNull();
    const r2 = plan(input);
    expect(JSON.stringify(r2.cases)).toBe(JSON.stringify(r.cases));
    expect(JSON.stringify(r2.items.map((x) => x.demands.map((q) => q.reasons)))).toBe(JSON.stringify(r.items.map((x) => x.demands.map((q) => q.reasons))));
  });
  it('(e) を既存の指示なしにすると、仮の案20箱は成立16箱に縮小。残る4箱の未充足には「縮小時の見込み：構成品の不足：B 20個…」。セットの案は16箱、Bの案は作られない', () => {
    const r = plan({
      items: [SA, SB, SET], versions: setVersions(), lots: [lot(1, 1, 120, -3, 17), lot(2, 2, 100, -3, 17)], demands: [dem('q', 3, 20, 0)],
    });
    expect(casesOf(r, 3)).toHaveLength(1);
    expect(casesOf(r, 3)[0]!.qty).toBe(n(16));
    expect(casesOf(r, 3)[0]!.shrinks[0]).toMatchObject({ kind: 'shrunk', removedQty: n(4) });
    expect(casesOf(r, 2)).toHaveLength(0);
    const dr = demandRes(r, 3, 'q');
    expect(dr.satisfiedQty).toBe(n(16));
    expect(dr.unfilled).toMatchObject({ qty: n(4) });
    expect(dr.reasons[0]!.text).toBe(`縮小時の見込み：構成品の不足：B 20個（当時の見込みでは ${d(2)} から。この分の構成品の案は作っていません）`);
    // Bの在庫の残り4個は単品の需要に使える
    const b = r.items.find((x) => x.itemId === 2);
    expect(b).toBeUndefined();
  });
});

describe('計算例 (m) 日をまたいだ製造と予定日超過', () => {
  const D = (k: number) => addDays(T, k);
  const vv = [ver(1, { days: 20 })];
  it('①継続：D に48個を登録し業務日付 D+1 で再計算すると、未完了48個は製造日 D+1（使用可能日 D+3）。D+2 は登録済み48個だけ、残る48個は D+3 に未完了分が充たる。新しい案は0件', () => {
    const r = planAt(D(1), {
      endDate: D(3), items: [A], versions: vv, demands: [{ ...dem('o', 1, 96, 0), shipDate: D(2) }],
      lots: [{ ...lot(1, 1, 48, 0, 20), usableFrom: D(2) }],
      orders: [ord(1, 1, 'in_progress', 0, 96, { registeredGoodQty: n(48), hasConfirmedResult: true, bomVersionId: vv[0]!.id })],
    });
    expect(r.orderEstimates[0]).toMatchObject({ kind: 'fixed', produceDate: D(1), remainingQty: n(48) });
    expect(r.cases).toHaveLength(0);
    const dr = demandRes(r, 1, 'o');
    expect(dr.assigned.map((a) => [a.supplyKind, a.day, a.qty])).toEqual([['lot', D(2), n(48)], ['order', D(3), n(48)]]);
    expect(dr.delayed).toEqual({ from: D(2), to: D(3) });
  });
  it('②初回：下書きを登録せず業務日付 D+1 に進め中止すると予定日超過。D+1 の有効版で数え、96個が D+3 に充たる（D+2 には充たらない）', () => {
    const r = planAt(D(1), {
      endDate: D(3), items: [A], versions: vv, demands: [{ ...dem('o', 1, 96, 0), shipDate: D(2) }],
      orders: [ord(1, 1, 'released', 0, 96, { bomVersionId: vv[0]!.id })],
    });
    expect(r.orderEstimates[0]).toMatchObject({ kind: 'reconfirm', overdue: true, produceDate: D(1), versionChange: null });
    const dr = demandRes(r, 1, 'o');
    expect(dr.assigned).toHaveLength(1);
    expect(dr.assigned[0]).toMatchObject({ day: D(3), qty: n(96) });
    // 日付を D+1 に直して再確定した後（確定回2・固定版）の再計算は、直す前と同じ結果
    const r2 = planAt(D(1), {
      endDate: D(3), items: [A], versions: vv, demands: [{ ...dem('o', 1, 96, 0), shipDate: D(2) }],
      orders: [ord(1, 1, 'released', 1, 96, { bomVersionId: vv[0]!.id })],
    });
    expect(r2.orderEstimates[0]).toMatchObject({ kind: 'fixed', produceDate: D(1) });
    expect(demandRes(r2, 1, 'o').assigned[0]).toMatchObject({ day: D(3), qty: n(96) });
  });
  it('③詰め合わせ：組み立て日 T−1 のまま未組立の確定済みセット指示は、T を組み立て日として構成品を判定する。期限 T−1 の構成品は仮配分されず、Aは T+2 からしか使えないので成立0箱', () => {
    const ma = item(1, 'A', { leadDays: 2, lotMinQty: n(1), lotStepQty: n(1), shelfLifeDays: 20 });
    const ms = item(3, 'S', { isSet: true, leadDays: 0, lotMinQty: n(1), lotStepQty: n(1), defaultLineId: 3 });
    const sv = [ver(1, { days: 20 }), ver(3, { lines: [{ c: 1, qty: n(6) }] })];
    const r = plan({
      items: [ma, ms], versions: sv, lots: [lot(1, 1, 6, -10, -1)],
      orders: [ord(10, 3, 'released', -1, 1, { bomVersionId: sv[1]!.id })],
    });
    const info = r.setLots[0]!;
    expect(info.assemblyDate).toBe(T);
    expect(info.formable).toBe(0);
    expect(info.shortages[0]).toMatchObject({ componentItemId: 1, qty: n(6), availableFrom: d(2) });
  });
  it('④版が変わる場合：予定日超過の指示は再確定で選ばれる第2版（期限10日）で見積もり、T+3 の残存8日＜12日で受注に充てない。新しい案も条件を満たせない', () => {
    // D = T−1、業務日付 D+1 = T。第1版は D まで、第2版は D+1 から有効（期限日数10日）
    const D0 = d(-1);
    const v1 = ver(1, { versionNo: 1, from: '2020-01-01', to: D0, days: 20 });
    const v2 = ver(1, { versionNo: 2, from: d(0), days: 10 });
    const r = planAt(T, {
      endDate: d(3), items: [A], versions: [v1, v2], demands: [dem('o', 1, 96, 3, { rule: minDays(12) })],
      orders: [ord(1, 1, 'released', -1, 96, { bomVersionId: v1.id })],
    });
    const est = r.orderEstimates[0]!;
    expect(est).toMatchObject({ kind: 'reconfirm', overdue: true, versionNo: 2, versionChange: { fromNo: 1, toNo: 2 }, produceDate: T });
    const dr = demandRes(r, 1, 'o');
    expect(dr.assigned).toHaveLength(0); // D+3 の残存8日＜12日
    expect(dr.rejected[0]).toMatchObject({ supplyLabel: 'PO-001', why: 'delivery' });
    expect(dr.unsatisfiable!.text).toContain('新しく作っても残存8日＜12日');
    expect(r.cases).toHaveLength(0);
  });
  it('④対照（製造中の継続）：登録済みの実績がある製造中の指示は固定の第1版で見積もり、96個とも D+3 に充たる。D+1 に有効な版がなければ「再確定できる版がありません」と供給に数えない', () => {
    const D0 = d(-1);
    const v1 = ver(1, { versionNo: 1, from: '2020-01-01', to: D0, days: 20 });
    const v2 = ver(1, { versionNo: 2, from: d(0), days: 10 });
    const r = planAt(T, {
      endDate: d(3), items: [A], versions: [v1, v2], demands: [dem('o', 1, 96, 3, { rule: minDays(12) })],
      lots: [lot(1, 1, 48, -1, 19, { usableOffset: 1 })],
      orders: [ord(1, 1, 'in_progress', -1, 96, { bomVersionId: v1.id, registeredGoodQty: n(48), hasConfirmedResult: true })],
    });
    expect(r.orderEstimates[0]).toMatchObject({ kind: 'fixed', versionNo: 1, produceDate: T });
    const dr = demandRes(r, 1, 'o');
    expect(dr.satisfiedQty).toBe(n(96));
    expect(r.cases).toHaveLength(0);
    // 有効な版がない場合
    const only1 = [ver(1, { versionNo: 1, from: '2020-01-01', to: D0, days: 20 })];
    const r2 = planAt(T, {
      endDate: d(3), items: [A], versions: only1, demands: [dem('o', 1, 96, 3, { rule: minDays(12) })],
      orders: [ord(1, 1, 'released', -1, 96, { bomVersionId: only1[0]!.id })],
    });
    expect(r2.orderEstimates[0]).toMatchObject({ counted: false, excluded: 'no_version_reconfirm', excludedText: '再確定できる版がありません' });
    expect(r2.cases).toHaveLength(0);
    expect(demandRes(r2, 1, 'o').unsatisfiable!.text).toContain('製造予定日に有効な配合の版がない');
  });
});

describe('計算例 (n) 計画と引当の処理順（D-31）', () => {
  const xItem = item(1, 'A', { leadDays: 2, lotMinQty: n(48), lotStepQty: n(48), shelfLifeDays: 20 });
  const lots = () => [lot(1, 1, 48, -5, 15), lot(2, 1, 48, -14, 16)];
  it('Y社（最低残存率2/3）→ X社（ルールなし）の順。Yが L1（15×3≥20×2）、X が L2 を取り、不足0', () => {
    const r = plan({
      items: [xItem], versions: [ver(1, { days: 20 })], lots: lots(), endOffset: 0,
      demands: [dem('X', 1, 48, -1, { orderNo: 'SO-X' }), dem('Y', 1, 48, 0, { orderNo: 'SO-Y', rule: RATIO23 })],
    });
    expect(demandRes(r, 1, 'Y').assigned.map((a) => a.supplyLabel)).toEqual(['L1']);
    expect(demandRes(r, 1, 'X').assigned.map((a) => a.supplyLabel)).toEqual(['L2']);
    expect(r.cases).toHaveLength(0);
    expect(demandRes(r, 1, 'X').judgeDate).toBe(T); // 出荷日を過ぎた受注は業務日付で判定
    expect(demandRes(r, 1, 'X').shipDate).toBe(d(-1));
  });
  it('対照（最適化しない）：X社にも最低残存日数1日を付けると元の出荷日の早い X → Y。X が L1 を取り、Y は L2 を使えず、T+2 の新しい案48個（出荷遅れの見込み T → T+2）。N17：新案の使用日 T+2・数量48個', () => {
    const r = plan({
      items: [xItem], versions: [ver(1, { days: 20 })], lots: lots(), endOffset: 0,
      demands: [dem('X', 1, 48, -1, { orderNo: 'SO-X', rule: minDays(1) }), dem('Y', 1, 48, 0, { orderNo: 'SO-Y', rule: RATIO23 })],
    });
    expect(demandRes(r, 1, 'X').assigned.map((a) => [a.supplyLabel, a.day])).toEqual([['L1', T]]);
    const y = demandRes(r, 1, 'Y');
    expect(y.assigned.map((a) => [a.supplyKind, a.day])).toEqual([['case', d(2)]]);
    expect(y.rejected.find((x) => x.supplyLabel === 'L2')!.why).toBe('delivery');
    expect(r.cases).toHaveLength(1);
    expect(r.cases[0]).toMatchObject({ plannedDate: T, usableFrom: d(2), qty: n(48) });
    expect(r.cases[0]!.delays).toEqual([{ from: T, to: d(2), orderNo: 'SO-Y' }]);
  });
  it('需要の並び順は計画も引当も同じ関数 compareDemand：判定日 → 区分（派生 → ルールあり → ルールなし）→ 元の出荷日 → 受注番号・明細行', () => {
    const k = (judgeDate: string, kind: 'derived' | 'ruled' | 'plain', shipDate: string, orderNo: string, lineNo = 1) => ({ judgeDate, kind, shipDate, orderNo, lineNo });
    const list = [k(T, 'plain', d(-1), 'A'), k(T, 'ruled', T, 'B'), k(T, 'derived', T, 'C'), k(d(1), 'derived', d(1), 'D'), k(T, 'ruled', d(-1), 'E'), k(T, 'ruled', d(-1), 'E', 2)];
    expect([...list].sort(compareDemand).map((x) => x.orderNo + x.lineNo)).toEqual(['C1', 'E1', 'E2', 'B1', 'A1', 'D1']);
  });
});

describe('計算例 (o) 理由を需要ごとに分ける（4-7）', () => {
  it('X社には期限の理由だけ、Y社には棄却時の見込みだけ。Y社には期限の理由を出さず、X社にAの不足の理由は出さない', () => {
    const oa = item(1, 'A', { leadDays: 2, lotMinQty: n(1), lotStepQty: n(1), shelfLifeDays: 20 });
    const os = item(3, 'S', { isSet: true, leadDays: 0, lotMinQty: n(1), lotStepQty: n(1), defaultLineId: 3 });
    const sv = [ver(1, { days: 20 }), ver(3, { lines: [{ c: 1, qty: n(6) }] })];
    const r = plan({
      items: [oa, os], versions: sv, lots: [lot(1, 1, 6, -3, 17)],
      orders: [ord(10, 3, 'released', 0, 1, { bomVersionId: sv[1]!.id })],
      demands: [dem('X', 3, 1, 0, { orderNo: 'SO-X', rule: minDays(18) }), dem('Y', 3, 2, 0, { orderNo: 'SO-Y' })],
    });
    const x = demandRes(r, 3, 'X');
    expect(x.unfilled).toMatchObject({ qty: n(1) });
    expect(x.reasons.map((q) => q.text)).toEqual([`構成品の期限が足りない（PO-010、期限 ${d(17)}）`]);
    const y = demandRes(r, 3, 'Y');
    expect(y.satisfiedQty).toBe(n(1));
    expect(y.unfilled).toMatchObject({ qty: n(1) });
    expect(y.reasons.map((q) => q.text)).toEqual([`棄却時の見込み：構成品の不足：A 12個（当時の見込みでは ${d(2)} から。この分の構成品の案は作っていません）`]);
    expect(casesOf(r, 3)).toHaveLength(0);
    expect(casesOf(r, 1)).toHaveLength(0);
  });
});

describe('計算例 (p) 安全在庫に使った案（手順7）', () => {
  it('安全在庫の目標は製造日の早い P1 から数え、P2 は需要にも安全在庫にも使われず棄却。最終の案は P1 の1箱だけ。受注は構成品の期限が足りないで未充足', () => {
    const pa = item(1, 'A', { leadDays: 2, lotMinQty: n(1), lotStepQty: n(1), shelfLifeDays: 20 });
    const ps = item(3, 'S', { isSet: true, leadDays: 0, lotMinQty: n(1), lotStepQty: n(1), safetyQty: n(1), defaultLineId: 3 });
    const sv = [ver(1, { days: 20 }), ver(3, { lines: [{ c: 1, qty: n(6) }] })];
    const r = plan({ items: [pa, ps], versions: sv, lots: [lot(1, 1, 12, -3, 10)], demands: [dem('q', 3, 1, 1, { rule: minDays(18) })], endOffset: 1 });
    expect(casesOf(r, 3)).toHaveLength(1);
    expect(casesOf(r, 3)[0]).toMatchObject({ plannedDate: T, qty: n(1), expiry: d(10) });
    const tent = r.tentativeCases.filter((t) => t.itemId === 3);
    expect(tent.map((t) => [t.plannedDate, t.qty])).toEqual([[T, n(1)], [d(1), 0]]);
    expect(tent[1]!.shrinks[0]!.kind).toBe('discarded');
    const dr = demandRes(r, 3, 'q');
    expect(dr.unfilled).not.toBeNull();
    expect(dr.reasons.map((x) => x.text)).toEqual([`構成品の期限が足りない（仮の案、期限 ${d(10)}）`]);
    // T・T+1 の安全在庫は P1 の1箱で満たす（2箱・A 12個にはならない）。P2 の理由は安全在庫の欄に出る
    const days = itemPlan(r, 3).days;
    expect(days.map((x) => x.safetyUsed.map((u) => u.qty))).toEqual([[n(1)], [n(1)]]);
    expect(itemPlan(r, 3).safetyReasons[0]!.text).toContain(`棄却時の見込み：構成品の期限が足りない（仮の案、期限 ${d(10)}）`);
    expect(r.setLots.filter((x) => x.kind === 'case')).toHaveLength(1);
    expect(casesOf(r, 1)).toHaveLength(0); // Aの消費見込みは6個（在庫12個の内）
  });
});

describe('計画の基本規則', () => {
  it('ロットサイズの切り上げ・切り下げ：最小以下は最小、それより多ければ 最小＋刻み×n（600→624）', () => {
    expect(roundUpLot(n(48), n(48), n(600))).toBe(n(624));
    expect(roundUpLot(n(48), n(48), n(1))).toBe(n(48));
    expect(roundUpLot(n(100), n(48), n(130))).toBe(n(148));
    expect(roundUpLot(0, 0, n(7))).toBe(n(7));
    expect(roundDownLot(n(1), n(1), n(16))).toBe(n(16));
    expect(roundDownLot(n(48), n(48), n(40))).toBe(0);
  });
  it('安全在庫：目標残に満たない日（T＋lead 以降）に案を作る。前日の残りで満たせる日は作らない。案を同じ日に作っていれば刻みで増やす', () => {
    const si = item(1, 'A', { leadDays: 2, lotMinQty: n(48), lotStepQty: n(48), shelfLifeDays: 20, safetyQty: n(100) });
    const r = plan({ items: [si], versions: [ver(1, { days: 20 })], endOffset: 4 });
    // T+2 に不足100個 → 案144個（48＋48×2）。以後の日は残り144個で満たす
    expect(r.cases).toHaveLength(1);
    expect(r.cases[0]).toMatchObject({ plannedDate: T, qty: n(144) });
    const withDemand = plan({ items: [si], versions: [ver(1, { days: 20 })], endOffset: 4, demands: [dem('o', 1, 10, 2)] });
    // 需要10個を引いても日末残が100個必要：案は 10＋100 ＝ 110 → 48＋48×2＝144個
    expect(withDemand.cases[0]!.qty).toBe(n(144));
    const day2 = itemPlan(withDemand, 1).days[2]!;
    expect(day2.safetyUsed.reduce((a, u) => a + u.qty, 0)).toBe(n(100));
  });
  it('期限切れ・使用可能日前・使えない状態のロットは供給に数えない（除外として表示）', () => {
    const r = plan({
      items: [A], versions: [ver(1, { days: 20 })], demands: [dem('o', 1, 10, 2)],
      lots: [lot(1, 1, 10, -30, 1), lot(2, 1, 10, 0, 20, { usableOffset: 5 }), lot(3, 1, 10, -3, 17, { reasons: ['保留中'] })],
    });
    expect(demandRes(r, 1, 'o').satisfiedQty).toBe(n(10)); // 新しい案で満たす
    expect(r.cases).toHaveLength(1);
    expect(itemPlan(r, 1).excludedLots).toEqual([{ lotNo: 'L3', qty: n(10), reasons: ['保留中'] }]);
    expect(demandRes(r, 1, 'o').rejected.map((x) => [x.supplyLabel, x.why])).toEqual([['L1', 'expired']]);
  });
  it('中間品：製品の案の配合から中間品の需要が出て、中間品の案が作られる（中間品は最後に計算）', () => {
    const med = item(5, 'M', { itemType: 'intermediate', leadDays: 1, lotMinQty: n(10), lotStepQty: n(10), shelfLifeDays: 5 });
    const ia = item(1, 'A', { leadDays: 2, lotMinQty: n(48), lotStepQty: n(48), shelfLifeDays: 20 });
    const sv = [ver(1, { days: 20, base: n(48), lines: [{ c: 5, qty: n(24) }] }), ver(5, { days: 5 })];
    const r = plan({ items: [ia, med], versions: sv, demands: [dem('o', 1, 48, 2)] });
    expect(casesOf(r, 1)).toHaveLength(1);
    // A の案48個（製造日 T）→ 中間品 24個が T の需要 → 中間品のリードタイム1日なので T に間に合わず、T+1 の案（製造予定日 T）、最小10・刻み10 → 30個
    expect(casesOf(r, 5)).toHaveLength(1);
    expect(casesOf(r, 5)[0]).toMatchObject({ qty: n(30), plannedDate: T });
  });
});

// ---- 性質テスト：乱数（固定シード）で作った入力に対して、計算結果が守るべき不変条件を確かめる ----
const SEEDS = Number(process.env.PLAN_SEEDS ?? 60);
function rng(seed: number) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 0x100000000; };
}

describe('性質テスト（固定シードの乱数入力）', () => {
  const build = (seed: number, withSet: boolean, ruleless = false) => {
    const r = rng(seed);
    const pick = <X>(xs: X[]) => xs[Math.floor(r() * xs.length)]!;
    const ri = (a: number, b: number) => a + Math.floor(r() * (b - a + 1));
    const pa = item(1, 'A', { leadDays: ri(0, 3), lotMinQty: n(ri(1, 4) * 12), lotStepQty: n(pick([6, 12, 24])), shelfLifeDays: ri(10, 30), safetyQty: r() < 0.3 ? n(ri(5, 40)) : 0 });
    const pb = item(2, 'B', { leadDays: ri(0, 3), lotMinQty: n(ri(1, 4) * 6), lotStepQty: n(pick([6, 12])), shelfLifeDays: ri(8, 25), safetyQty: 0 });
    const ps = item(3, 'S', { isSet: true, leadDays: ri(0, 1), lotMinQty: n(1), lotStepQty: n(1), shelfLifeDays: r() < 0.5 ? ri(5, 20) : null, safetyQty: r() < 0.25 ? n(ri(1, 3)) : 0, defaultLineId: 3 });
    const items = withSet ? [pa, pb, ps] : [pa, pb];
    const versions = [ver(1, { days: null }), ver(2, { days: null }), ...(withSet ? [ver(3, { days: null, lines: [{ c: 1, qty: n(ri(2, 6)) }, { c: 2, qty: n(ri(2, 6)) }] })] : [])];
    const rules = ruleless ? [NONE] : [NONE, RATIO23, minDays(ri(3, 12)), minDays(ri(1, 20))];
    const demands: PlanDemand[] = [];
    const ids = withSet ? [1, 2, 3] : [1, 2];
    for (let i = 0; i < ri(2, 6); i++) demands.push(dem(`d${i}`, pick(ids), ri(1, 60), ri(-2, 5), { rule: pick(rules), orderNo: `SO-${ri(1, 4)}`, lineNo: i + 1 }));
    const lots: PlanLot[] = [];
    for (let i = 0; i < ri(0, 5); i++) lots.push(lot(i + 1, pick(ids), ri(1, 80), -ri(0, 10), ri(-1, 25), { usableOffset: r() < 0.3 ? ri(0, 3) : undefined }));
    return { items, versions, demands, lots, endOffset: ri(0, 6) };
  };

  for (const withSet of [false, true]) {
    it(`不変条件（${withSet ? '詰め合わせあり' : '製品のみ'}）：供給の使い過ぎがない／割当は使用可能日・期限・納品期限を満たす／案はロットサイズ／同じ入力は同じ結果`, () => {
      for (let seed = 1; seed <= SEEDS; seed++) {
        const inp = build(seed * 7 + (withSet ? 1 : 0), withSet);
        const res = plan(inp);
        const again = plan(inp);
        expect(JSON.stringify(again)).toBe(JSON.stringify(res));
        const byItem = new Map(inp.items.map((i) => [i.id, i]));
        const used = new Map<string, number>();
        for (const ip of res.items) {
          const itm = byItem.get(ip.itemId)!;
          for (const dr of ip.demands) {
            for (const a of dr.assigned) {
              expect(a.day >= dr.judgeDate, `seed ${seed}: 割当日が判定日より前`).toBe(true);
              expect(a.qty).toBeGreaterThan(0);
              if (a.supplyKind === 'lot') {
                const l = inp.lots.find((x) => x.lotNo === a.supplyLabel && x.itemId === ip.itemId)!;
                expect(a.day >= l.usableFrom, `seed ${seed}: ロットの使用可能日前`).toBe(true);
                expect(l.expiryDate === null || l.expiryDate >= a.day, `seed ${seed}: 期限切れのロットを割当`).toBe(true);
                const src = inp.demands.find((x) => x.id === dr.id);
                if (src) expect(meetsDelivery(src.rule, l.expiryDate, l.madeOn, a.day), `seed ${seed}: 納品期限を満たさないロットを割当`).toBe(true);
                used.set(`${ip.itemId}:${l.lotId}`, (used.get(`${ip.itemId}:${l.lotId}`) ?? 0) + a.qty);
              }
            }
            if (!itm.isSet && !dr.derived) {
              const unsat = dr.unsatisfiable?.qty ?? 0;
              expect(dr.satisfiedQty + unsat, `seed ${seed}: 製品の需要は充足か「条件を満たせない」のどちらか`).toBe(dr.qty);
            }
          }
        }
        for (const [k, q] of used) {
          const [itemId, lotId] = k.split(':').map(Number);
          expect(q <= inp.lots.find((x) => x.lotId === lotId && x.itemId === itemId)!.freeQty, `seed ${seed}: ロットの使い過ぎ`).toBe(true);
        }
        for (const c of res.cases) {
          const itm = byItem.get(c.itemId)!;
          expect(c.plannedDate >= T, `seed ${seed}: 案の製造予定日は業務日付以降`).toBe(true);
          expect(c.qty > 0).toBe(true);
          if (!itm.isSet) {
            expect(c.qty >= itm.lotMinQty && (itm.lotStepQty === 0 || (c.qty - itm.lotMinQty) % itm.lotStepQty === 0), `seed ${seed}: ロットサイズ ${c.qty}`).toBe(true);
          }
        }
      }
    });

    it(`再作成で増えない（${withSet ? '詰め合わせあり：詰め合わせの案' : '製品のみ'}、納品期限ルールなし）：作った案を固定した案として入れて再計算しても、新しい案は出ない`, () => {
      let checked = 0;
      for (let seed = 1; seed <= SEEDS; seed++) {
        const inp = build(seed * 13 + (withSet ? 5 : 0), withSet, true);
        const first = plan(inp);
        if (first.cases.length === 0) continue;
        const orders: PlanOrder[] = first.cases.map((c, i) => ord(500 + i, c.itemId, 'planned', diffDaysT(c.plannedDate), c.qty / 1000, { isLocked: true, bomVersionId: c.versionId }));
        const second = plan({ ...inp, orders });
        // 詰め合わせがあるときは、構成品の仮配分を単品の受注より先に行う設計（D-22、8章 No.23。手順4-1）のため、
        // 構成品の案を確定した後の再計算で、構成品の単品需要に不足が出て構成品の案が増えることがある（known-issues 参照）。
        // 納品期限ルールのある得意先が混ざると、FEFO（期限の早い順）の割当が実ロットと案の順で入れ替わり、同じ総量でも条件を満たせない端数が出ることがある
        // （D-31：配分の最適化はしない）。そのため、この性質は納品期限ルールなしの入力で確かめる。
        // そのため詰め合わせあり：詰め合わせ自身の案が増えないことを確かめる。製品のみ：どの案も増えないことを確かめる。
        const fresh = withSet ? second.cases.filter((c) => c.itemId === 3) : second.cases;
        expect(fresh.length, `seed ${seed}: 2回目に新しい案が出た ${JSON.stringify(second.cases.map((c) => [c.itemId, c.plannedDate, c.qty]))} / 1回目 ${JSON.stringify(first.cases.map((c) => [c.itemId, c.plannedDate, c.qty]))} / 入力 ${JSON.stringify({ items: inp.items.map((i) => [i.id, i.leadDays, i.lotMinQty, i.lotStepQty, i.shelfLifeDays, i.safetyQty]), d: inp.demands.map((x) => [x.itemId, x.qty, x.shipDate, x.rule, x.orderNo]), l: inp.lots.map((x) => [x.itemId, x.freeQty, x.madeOn, x.expiryDate, x.usableFrom]), v: inp.versions.map((v) => v.lines.map((l) => [l.componentItemId, l.qty])), e: inp.endOffset })}`).toBe(0);
        checked++;
      }
      expect(checked).toBeGreaterThan(5);
    });
  }
});

import { meetsDeliveryShelfLife as meetsDelivery, diffDays as diffD } from '../src';
const diffDaysT = (date: string) => diffD(date, T);

describe('独立検証：計算と表示の境界', () => {
  it('手順7 使用可能日に期限切れなら安全在庫の補充案を作らない', () => {
    const r = plan({ items: [{ ...A, safetyQty: n(1) }], versions: [ver(1, { days: 1 })] });
    expect(r.cases).toEqual([]);
    expect(itemPlan(r,1).notes.join()).toContain('期限切れ');
    expect(itemPlan(r,1).days[2].safetyShortQty).toBe(n(1));
  });
  it('手順0 表示順も条件あり優先、派生需要どうしでは表示名よりセット処理順を優先', () => {
    const r = plan({ items: [A], versions: [ver(1)], demands: [dem('X',1,1,-1),dem('Y',1,1,0,{rule:RATIO23})] });
    expect(itemPlan(r,1).demands.map(x=>x.id)).toEqual(['Y','X']);
    const base = { judgeDate: T, shipDate: T, kind: 'derived' as const };
    expect(compareDemand({ ...base, orderNo: 'Z', lineNo: 0, seq: 0 },{ ...base, orderNo: 'A', lineNo: 1, seq: 1 })).toBeLessThan(0);
  });
  it('手順4-7 カード用の②は他の需要で使い切っても判定時点の残数・日・需要を保持する', () => {
    const r = plan({ items: [A,item(2,'S',{isSet:true})], versions:[ver(1),ver(2,{id:20,lines:[{c:1,qty:6000}]})],
      demands:[dem('X',2,1,0,{rule:minDays(18)}),dem('Y',2,1,0)],orders:[ord(1,2,'released',0,1,{bomVersionId:20})],lots:[lot(1,1,6,-3,17)] });
    expect(r.setLots[0].misfits).toMatchObject([{ demandId:'X', day:T, qty:1000, expiry:d(17) }]);
    expect(r.setLots[0].components[0].distributed).toBe(6000);
  });
});

it('独立検証 N19 実在セットの保存期限は構成品に帰責しない', () => {
  const r = plan({
    items: [A, item(2, 'S', { isSet: true })],
    versions: [ver(1), ver(2, { lines: [{ c: 1, qty: n(6) }] })],
    demands: [dem('X', 2, 1, 0, { rule: minDays(18) })],
    lots: [lot(1, 2, 1, -1, 5)],
  });
  expect(demandRes(r, 2, 'X').reasons[0].text).toBe(`詰め合わせの期限が足りない（L1、期限 ${d(5)}）`);
});

it('ステップ6 独立検証 N19 予定セット自身の上限が先または同日のときに構成品だけを原因にしない', () => {
  for (const componentExpiry of [4, 5, 17]) {
    const r = plan({
      items: [A, item(2, 'S', { isSet: true })],
      versions: [ver(1), ver(2, { id: 20, days: 5, lines: [{ c: 1, qty: n(6) }] })],
      demands: [dem('X', 2, 1, 1, { rule: minDays(5) })],
      orders: [ord(1, 2, 'released', 0, 1, { bomVersionId: 20 })],
      lots: [lot(1, 1, 6, -3, componentExpiry)],
    });
    const why = demandRes(r, 2, 'X').reasons.filter(x => x.code === 'expiry_misfit');
    expect(why.map(x => x.text)).toEqual([`${componentExpiry < 5 ? '構成品' : '詰め合わせ'}の期限が足りない（PO-001、期限 ${d(Math.min(5, componentExpiry))}）`]);
  }
});
