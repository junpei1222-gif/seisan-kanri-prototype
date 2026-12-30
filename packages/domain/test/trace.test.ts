// I04 トレースの純関数（4.4項7、D-25）
import { describe, it, expect } from 'vitest';
import { expandTrace, lotIdsOfTrace, summarizeShipments, remainingStockLots } from '../src';

describe('expandTrace：辺から木を組む', () => {
  const edges: Record<number, number[]> = { 1: [2, 3], 2: [4], 3: [4], 4: [] };
  const mk = (e: Record<number, number[]>) => expandTrace({ rootId: 1, dataOf: (id) => ({ id }), edgesOf: (id) => (e[id] ?? []).map((t) => ({ toLotId: t, via: `r${id}-${t}` })) });
  it('段をたどる。別の枝で展開済みのロットは alreadyShown にして先を広げない', () => {
    const root = mk(edges);
    expect(root.children.map((c) => c.node.lotId)).toEqual([2, 3]);
    expect(root.children[0]!.node.children[0]!.node.alreadyShown).toBe(false);
    expect(root.children[1]!.node.children[0]!.node.alreadyShown).toBe(true);
    expect(lotIdsOfTrace(root)).toEqual([1, 2, 3, 4]);
  });
  it('循環があっても止まる', () => {
    const root = mk({ 1: [2], 2: [1] });
    expect(root.children[0]!.node.children[0]!.node.cycle).toBe(true);
    expect(lotIdsOfTrace(root)).toEqual([1, 2]);
  });
  it('深さの上限で止まる', () => {
    const chain: Record<number, number[]> = {};
    for (let i = 1; i < 100; i++) chain[i] = [i + 1];
    expect(lotIdsOfTrace(expandTrace({ rootId: 1, dataOf: (id) => id, edgesOf: (id) => (chain[id] ?? []).map((t) => ({ toLotId: t, via: null })), maxDepth: 5 }))).toHaveLength(6);
  });
});

describe('summarizeShipments：出荷先別（出荷明細を1回ずつ）', () => {
  const base = { itemId: 1, itemName: '栗あんまんじゅう', unitName: '個', shipmentNo: 'S1', shipDate: '2026-12-29', orderNo: 'SO1', lotId: 1, lotNo: 'L1' };
  it('同じ明細IDは1回だけ。得意先ごと・品目ごとに合計し、単位の違う品目は足さない', () => {
    const r = summarizeShipments([
      { ...base, id: 1, customerId: 2, customerName: 'B社', qty: 10_000 },
      { ...base, id: 1, customerId: 2, customerName: 'B社', qty: 10_000 },
      { ...base, id: 2, customerId: 1, customerName: 'A社', qty: 5_000 },
      { ...base, id: 3, customerId: 1, customerName: 'A社', qty: 7_000 },
      { ...base, id: 4, customerId: 1, customerName: 'A社', itemId: 9, itemName: '詰め合わせ', unitName: '箱', qty: 2_000 },
    ]);
    expect(r.lines).toHaveLength(4);
    expect(r.byCustomer.map((c) => c.customerName)).toEqual(['A社', 'B社']);
    expect(r.byCustomer[0]!.items).toEqual([
      { itemId: 1, itemName: '栗あんまんじゅう', unitName: '個', qty: 12_000, lines: 2 },
      { itemId: 9, itemName: '詰め合わせ', unitName: '箱', qty: 2_000, lines: 1 },
    ]);
    expect(r.byCustomer[1]!.items[0]!.qty).toBe(10_000);
  });
});

describe('remainingStockLots：残在庫と一括保留の対象', () => {
  it('在庫がないもの・廃棄済みは除き、保留済みは残在庫には出るが対象外', () => {
    const r = remainingStockLots([
      { lotId: 1, status: 'available', qty: 6000 }, { lotId: 2, status: 'hold', qty: 100 },
      { lotId: 3, status: 'available', qty: 0 }, { lotId: 4, status: 'disposed', qty: 50 },
    ]);
    expect(r.remaining.map((x) => x.lotId)).toEqual([1, 2]);
    expect(r.holdable.map((x) => x.lotId)).toEqual([1]);
  });
});
