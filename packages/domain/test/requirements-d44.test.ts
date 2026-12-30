// R3-H1（D-44：P02で中間品の原材料所要を二重に数えない）と R3-M8（D-45：ロス率の適用範囲）の単体テスト。
// 数量は基準単位の1/1000（1kg＝1000、1個＝1000）。
import { describe, it, expect } from 'vitest';
import { bomLineNeed, computePlan, computeRequirements, requirementCells, addDays, type PlanBomVersion, type PlanItem, type PlanOrder, type ReqLot, type ReqOrder, type RequirementRow } from '../src';

const T = '2026-12-27';
const d = (k: number) => addDays(T, k);
const n = (x: number) => x * 1000;

const PROD = 1, MID = 2, RAW = 3, MID2 = 4, RAW2 = 5;
const mk = (id: number, code: string, itemType: PlanItem['itemType'], o: Partial<PlanItem> = {}): PlanItem => ({
  id, code, name: code, itemType, isSet: false, leadDays: 0, lotMinQty: 0, lotStepQty: 0, safetyQty: 0, shelfLifeDays: null, defaultLineId: 1, qtyUnit: 1000, unitName: 'kg', ...o,
});
const v = (id: number, itemId: number, lines: { c: number; qty: number; loss?: number }[], o: { from?: string; to?: string | null; no?: number } = {}): PlanBomVersion => ({
  id, productItemId: itemId, versionNo: o.no ?? 1, status: 'active', effectiveFrom: o.from ?? '2020-01-01', effectiveTo: o.to ?? null, shelfLifeDays: null, baseOutputQty: n(1),
  lines: lines.map((l) => ({ componentItemId: l.c, qty: l.qty, lossRatePermille: l.loss ?? 0 })),
});
const ord = (id: number, itemId: number, date: string, qty: number, versionId: number, o: Partial<ReqOrder> = {}): ReqOrder => ({
  orderId: id, orderNo: `PO-${id}`, itemId, produceDate: date, qty: n(qty), versionId, versionNo: 1, versionChange: null, overdue: false, lineId: 1, status: 'planned', ...o,
});
const lot = (id: number, itemId: number, kg: number, expiryOff: number | null = 60, state: ReqLot['state'] = 'ok'): ReqLot => ({
  lotId: id, lotNo: `L${id}`, itemId, freeQty: n(kg), expiryDate: expiryOff === null ? null : d(expiryOff), madeOn: d(-5), usableFrom: d(-5), state, reasons: state === 'ok' ? [] : ['x'],
});

// 製品1個 → 中間品1kg、中間品1kg → 原料1kg（ロス・リードタイム0）
const items = [mk(PROD, 'T-PROD', 'product', { unitName: '個' }), mk(MID, 'T-MID', 'intermediate'), mk(RAW, 'T-RAW', 'material')];
const versions = [v(1, PROD, [{ c: MID, qty: n(1) }]), v(2, MID, [{ c: RAW, qty: n(1) }])];
const run = (orders: ReqOrder[], lots: ReqLot[], over: { items?: PlanItem[]; versions?: PlanBomVersion[] } = {}) =>
  computeRequirements({ businessDate: T, items: over.items ?? items, versions: over.versions ?? versions, orders, lots });
const row = (r: ReturnType<typeof run>, id: number) => r.rows.find((x) => x.itemId === id)!;

describe('D-44 中間品の二重集計の解消（R3-H1）', () => {
  it('基本例：製品4個→中間品4kg→原料4kg。中間品の指示4kgがあっても所要4kg・在庫5kgで不足0（二重の8kgにしない）。在庫3kgなら不足1kg', () => {
    const orders = [ord(1, PROD, T, 4, 1), ord(2, MID, T, 4, 2)];
    const ok = run(orders, [lot(1, RAW, 5)]);
    expect(row(ok, RAW)).toMatchObject({ requiredQty: n(4), usableStockQty: n(5), shortageQty: 0, unscheduledQty: 0 });
    expect(row(ok, RAW).details).toHaveLength(1);
    expect(row(ok, RAW).details[0]).toMatchObject({ orderNo: 'PO-2', requiredQty: n(4) }); // 指示PO-2だけから展開
    expect(row(ok, MID)).toMatchObject({ kind: 'intermediate', requiredQty: n(4), scheduledQty: n(4), unscheduledQty: 0, shortageQty: 0 });
    const low = run(orders, [lot(1, RAW, 3)]);
    expect(row(low, RAW)).toMatchObject({ requiredQty: n(4), shortageQty: n(1) });
  });

  it('中間品の指示がない場合：不足分を製造する前提で原料を計算し「指示なし」として区別する（二重にしない）', () => {
    const r = run([ord(1, PROD, T, 4, 1)], [lot(1, RAW, 5)]);
    expect(row(r, RAW)).toMatchObject({ requiredQty: n(4), shortageQty: 0, unscheduledQty: n(4) });
    expect(row(r, RAW).details).toEqual([expect.objectContaining({ requiredQty: n(4), unscheduled: true, via: expect.stringContaining('T-MID') })]);
    expect(row(r, RAW).details[0]!.orderNo).toContain('指示なし');
    expect(row(r, MID)).toMatchObject({ requiredQty: n(4), scheduledQty: 0, unscheduledQty: n(4) });
  });

  it('指示が部分的：指示分は指示から、足りない分だけ「指示なし」。合計は実際に作る量（1回だけ）', () => {
    const r = run([ord(1, PROD, T, 4, 1), ord(2, MID, T, 1, 2)], [lot(1, RAW, 10)]);
    expect(row(r, RAW)).toMatchObject({ requiredQty: n(4), unscheduledQty: n(3) });
    expect(row(r, MID)).toMatchObject({ scheduledQty: n(1), unscheduledQty: n(3) });
  });

  it('手持ちの中間品在庫は差し引く：在庫3kg・指示なし → 不足1kgだけ製造する前提。在庫が足りれば原料は0', () => {
    const r = run([ord(1, PROD, T, 4, 1)], [lot(1, RAW, 10), lot(2, MID, 3)]);
    expect(row(r, MID)).toMatchObject({ requiredQty: n(4), availableQty: n(3), unscheduledQty: n(1) });
    expect(row(r, RAW)).toMatchObject({ requiredQty: n(1), unscheduledQty: n(1) });
    const full = run([ord(1, PROD, T, 4, 1)], [lot(1, RAW, 10), lot(2, MID, 5)]);
    expect(full.rows.some((x) => x.itemId === RAW)).toBe(false);
    // 在庫の一部と指示で賄う：在庫3＋指示1＝需要4
    const mix = run([ord(1, PROD, T, 4, 1), ord(2, MID, T, 1, 2)], [lot(1, RAW, 10), lot(2, MID, 3)]);
    expect(row(mix, RAW)).toMatchObject({ requiredQty: n(1), unscheduledQty: 0 });
  });

  it('ロット丸め：指示の余りはその指示の展開に1回だけ含める（指示6kgで需要4kg → 原料6kg）。指示なしの製造量は品目のロット単位に切り上げる', () => {
    const r = run([ord(1, PROD, T, 4, 1), ord(2, MID, T, 6, 2)], [lot(1, RAW, 10)]);
    expect(row(r, RAW)).toMatchObject({ requiredQty: n(6), unscheduledQty: 0 });
    const lotItems = [items[0]!, mk(MID, 'T-MID', 'intermediate', { lotMinQty: n(5), lotStepQty: n(5) }), items[2]!];
    const u = run([ord(1, PROD, T, 4, 1)], [lot(1, RAW, 10)], { items: lotItems });
    expect(row(u, RAW)).toMatchObject({ requiredQty: n(5), unscheduledQty: n(5) }); // 4kg → 最小5kg
    const u2 = run([ord(1, PROD, T, 4, 1), ord(3, PROD, T, 3, 1)], [lot(1, RAW, 20)], { items: lotItems });
    expect(row(u2, RAW)).toMatchObject({ requiredQty: n(10) }); // 需要7kg → 5＋5
  });

  it('別日・別版：指示が親と別の日で別の版なら、指示の日・版で1回だけ展開する', () => {
    // 第2版（D+1から）は中間品1kgあたり原料2kg
    const vs = [v(1, PROD, [{ c: MID, qty: n(1) }]), v(2, MID, [{ c: RAW, qty: n(1) }], { to: d(0), no: 1 }), v(3, MID, [{ c: RAW, qty: n(2) }], { from: d(1), no: 2 })];
    const r = run([ord(1, PROD, T, 4, 1), ord(2, MID, d(1), 4, 3, { versionNo: 2 })], [lot(1, RAW, 20)], { versions: vs });
    expect(row(r, RAW)).toMatchObject({ requiredQty: n(8), unscheduledQty: 0 });
    expect(row(r, RAW).details).toEqual([expect.objectContaining({ orderNo: 'PO-2', produceDate: d(1), requiredQty: n(8) })]);
    expect(r.notes.join('\n')).toContain('より後の製造日'); // 指示が親の製造より後のときは知らせる
    // 指示がなければ、親の製造日（T）の有効版（第1版）で「指示なし」
    const none = run([ord(1, PROD, T, 4, 1)], [lot(1, RAW, 20)], { versions: vs });
    expect(row(none, RAW)).toMatchObject({ requiredQty: n(4), unscheduledQty: n(4) });
  });

  it('別ライン：期間・ラインの対象外の指示は中間品の需要を賄うが、原料の所要には出さない。対象の指示は表示する', () => {
    const parent = ord(1, PROD, T, 4, 1, { lineId: 1 });
    const other = ord(2, MID, T, 4, 2, { lineId: 2, inScope: false });
    const shown = run([parent, other], [lot(1, RAW, 10)]);
    expect(shown.rows.some((x) => x.itemId === RAW)).toBe(false); // ライン1だけ見ると原料の所要は出ない（ライン2の製造分）
    expect(row(shown, MID)).toMatchObject({ requiredQty: n(4), scheduledQty: n(4), unscheduledQty: 0 }); // 「指示なし」にはならない
    const all = run([parent, { ...other, inScope: true }], [lot(1, RAW, 10)]);
    expect(row(all, RAW)).toMatchObject({ requiredQty: n(4) });
  });

  it('多段の中間品：上位の指示から下位の需要が出て、下位は同じ規則で処理する（指示なし）。同じ原料を二度数えない', () => {
    const its = [...items, mk(MID2, 'T-MID2', 'intermediate'), mk(RAW2, 'T-RAW2', 'material')];
    const vs = [v(1, PROD, [{ c: MID, qty: n(1) }]), v(2, MID, [{ c: MID2, qty: n(1) }, { c: RAW, qty: n(1) }]), v(3, MID2, [{ c: RAW2, qty: n(3) }])];
    const r = run([ord(1, PROD, T, 2, 1), ord(2, MID, T, 2, 2)], [lot(1, RAW, 10), lot(2, RAW2, 10)], { items: its, versions: vs });
    expect(row(r, RAW)).toMatchObject({ requiredQty: n(2), unscheduledQty: 0 });
    expect(row(r, MID2)).toMatchObject({ requiredQty: n(2), unscheduledQty: n(2) }); // MID2の指示はない
    expect(row(r, RAW2)).toMatchObject({ requiredQty: n(6), unscheduledQty: n(6) });
  });

  it('循環する配合は無限に展開せず注記する', () => {
    const its = [...items, mk(MID2, 'T-MID2', 'intermediate')];
    const vs = [v(1, PROD, [{ c: MID, qty: n(1) }]), v(2, MID, [{ c: MID2, qty: n(1) }]), v(3, MID2, [{ c: MID, qty: n(1) }])];
    const r = run([ord(1, PROD, T, 1, 1)], [], { items: its, versions: vs });
    expect(r.notes.join('\n')).toContain('循環');
  });

  it('画面とCSVは同じ列定義（requirementCells）から作る。原材料は全列、中間品・構成製品は在庫・不足が該当なし（null）', () => {
    const r = run([ord(1, PROD, T, 4, 1)], [lot(1, RAW, 3)]);
    const raw = requirementCells(row(r, RAW) as RequirementRow);
    expect(raw).toEqual({ requiredQty: n(4), stockQty: n(3), unconfirmedQty: 0, expiringQty: 0, shortageQty: n(1), unscheduledQty: n(4) });
    expect(requirementCells(row(r, MID) as RequirementRow)).toEqual({ requiredQty: n(4), stockQty: null, unconfirmedQty: null, expiringQty: null, shortageQty: null, unscheduledQty: n(4) });
  });
});

describe('D-45 ロス率の適用範囲（R3-M8）', () => {
  it('bomLineNeed：製品（構成製品）にはロス率をかけない。原材料・資材・中間品には1回だけかけ、端数は切り上げる', () => {
    const line = { componentItemId: 9, qty: n(6), lossRatePermille: 100 };
    expect(bomLineNeed(n(1), line, n(1), 'product')).toBe(n(6));
    expect(bomLineNeed(n(1), line, n(1), 'material')).toBe(6600);
    expect(bomLineNeed(n(1), line, n(1), 'intermediate')).toBe(6600);
    expect(bomLineNeed(n(1), line, n(1), 'packaging')).toBe(6600);
    expect(bomLineNeed(1, { componentItemId: 9, qty: 1, lossRatePermille: 100 }, n(1), 'material')).toBe(2); // 配合量で切り上げ（1）→ ロス込みで切り上げ（1.1→2）。従来と同じ2段
  });

  it('構成製品6個にロス率100‰：P01の構成個数もP02の「計画の需要へ」も6個（6.6個にならない）。原材料のロスは従来どおりP02だけ', () => {
    const A = mk(1, 'A', 'product', { unitName: '個', leadDays: 2, lotMinQty: n(48), lotStepQty: n(48), shelfLifeDays: 20 });
    const B = mk(2, 'B', 'packaging', { unitName: '枚' });
    const S = mk(3, 'S', 'product', { isSet: true, unitName: '箱', lotMinQty: n(1), lotStepQty: n(1), defaultLineId: 3 });
    const sv = [v(1, 1, [], {}), v(3, 3, [{ c: 1, qty: n(6), loss: 100 }, { c: 2, qty: n(1), loss: 100 }])];
    const setOrder: PlanOrder = {
      id: 10, orderNo: 'PO-010', itemId: 3, status: 'released', plannedDate: T, plannedQty: n(1), registeredGoodQty: 0, hasConfirmedResult: false, hasDraftResult: false, isLocked: false, bomVersionId: 3, lineId: 3,
    };
    const p = computePlan({ businessDate: T, endDate: d(2), items: [A, B, S], versions: sv, demands: [], lots: [], orders: [setOrder] });
    expect(p.setLots[0]!.components.find((c) => c.itemId === 1)!.need).toBe(n(6)); // P01：ロスを含まない
    const r = computeRequirements({ businessDate: T, items: [A, B, S], versions: sv, lots: [], orders: [ord(10, 3, T, 1, 3, { lineId: 3 })] });
    expect(row(r, 1)).toMatchObject({ kind: 'passed_to_plan', requiredQty: n(6) }); // P02：P01と同じ個数
    expect(row(r, 2)).toMatchObject({ kind: 'material', requiredQty: 1100 }); // 資材のロスは所要量にだけ反映（1×1.1）
  });
});

describe('D-44④ 中間品の処理順は有効な配合で決める', () => {
  // 現在の配合は製品 → A → B → 原料。廃止した B の旧版だけが A を使っていた。
  const chain = [...items, mk(MID2, 'Z-MID2', 'intermediate')];
  const vs: PlanBomVersion[] = [
    v(1, PROD, [{ c: MID, qty: n(1) }]),
    v(2, MID, [{ c: MID2, qty: n(1) }]),
    { ...v(3, MID2, [{ c: MID, qty: n(1) }], { to: d(-1) }), status: 'retired' },
    v(4, MID2, [{ c: RAW, qty: n(1) }], { no: 2, from: T }),
  ];

  it('P02で旧版の逆向きの参照を循環と誤認せず、指示なしの原料まで展開する', () => {
    const r = run([ord(1, PROD, T, 4, 1)], [], { items: chain, versions: vs });
    expect(r.notes).toEqual([]);
    expect(row(r, RAW)).toMatchObject({ requiredQty: n(4), unscheduledQty: n(4) });
  });

  it('P01でも上位の案から下位の案まで作る', () => {
    const p = computePlan({
      businessDate: T, endDate: T, items: chain, versions: vs, lots: [], demands: [],
      orders: [{ id: 1, orderNo: 'PO-1', itemId: PROD, status: 'released', plannedDate: T, plannedQty: n(4),
        registeredGoodQty: 0, hasConfirmedResult: false, hasDraftResult: false, isLocked: false, bomVersionId: 1, lineId: 1 }],
    });
    expect(p.cases.map(c => [c.itemId, c.qty])).toEqual([[MID, n(4)], [MID2, n(4)]]);
  });
});
