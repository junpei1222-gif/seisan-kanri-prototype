// ロットトレース（I04：4.4項7、D-25）の純関数。DBの読み込み（再帰CTEで辺を取る）は server の trace-service.ts。
// ここは「辺から木を組む」「出荷先・残在庫・一括保留の対象を集計する」だけを持つ。

/** 木のノード。同じロットが別の枝で既に展開済みなら `alreadyShown` にして先は広げない（二重表示と数え直しを防ぐ） */
export interface TraceNode<T> {
  lotId: number;
  data: T;
  /** 同じロットを別の枝で既に展開している（先は展開しない） */
  alreadyShown: boolean;
  /** 祖先に同じロットがある（循環。通常は起きない防御） */
  cycle: boolean;
  /** このノードから先へ進む辺（製造実績ごと）ごとの子 */
  children: { via: unknown; node: TraceNode<T> }[];
}

export interface ExpandOptions<T, E> {
  rootId: number;
  /** ロットの表示用データ */
  dataOf: (lotId: number) => T;
  /** あるロットから先へ進む辺（順方向なら投入先の実績と製品ロット、逆方向なら投入元のロット）。ロットIDと辺の表示用データを返す */
  edgesOf: (lotId: number) => { toLotId: number; via: E }[];
  maxDepth?: number;
}

/**
 * 辺をたどって木にする（深さ優先）。祖先に同じロットが戻ってきたら cycle、別の枝で展開済みなら alreadyShown とし、そこで止める。
 * 木のノード数は「辿れるロット数 + 重複参照」で有限になる。
 */
export function expandTrace<T, E>(opt: ExpandOptions<T, E>): TraceNode<T> {
  const max = opt.maxDepth ?? 30;
  const expanded = new Set<number>();
  const walk = (lotId: number, ancestors: ReadonlySet<number>, depth: number): TraceNode<T> => {
    const base = { lotId, data: opt.dataOf(lotId) };
    if (ancestors.has(lotId)) return { ...base, alreadyShown: false, cycle: true, children: [] };
    if (expanded.has(lotId)) return { ...base, alreadyShown: true, cycle: false, children: [] };
    expanded.add(lotId);
    if (depth >= max) return { ...base, alreadyShown: false, cycle: false, children: [] };
    const next = new Set(ancestors).add(lotId);
    return {
      ...base, alreadyShown: false, cycle: false,
      children: opt.edgesOf(lotId).map((e) => ({ via: e.via, node: walk(e.toLotId, next, depth + 1) })),
    };
  };
  return walk(opt.rootId, new Set(), 0);
}

/** 木に含まれる（重複なしの）ロットIDを、起点から近い順に返す */
export function lotIdsOfTrace<T>(root: TraceNode<T>): number[] {
  const out: number[] = [];
  const seen = new Set<number>();
  const queue: TraceNode<T>[] = [root];
  while (queue.length) {
    const n = queue.shift()!;
    if (!seen.has(n.lotId)) { seen.add(n.lotId); out.push(n.lotId); }
    for (const c of n.children) queue.push(c.node);
  }
  return out;
}

// ---------- 影響範囲（順方向） ----------

export interface ShippedLineLite {
  /** 出荷明細ID（1回ずつ数えるためのキー：D-25） */
  id: number;
  lotId: number;
  lotNo: string;
  itemId: number;
  itemName: string;
  unitName: string;
  customerId: number;
  customerName: string;
  shipmentNo: string;
  shipDate: string;
  orderNo: string;
  qty: number;
}

export interface ImpactByCustomer {
  customerId: number;
  customerName: string;
  /** 品目ごとの合計（単位が違う品目を足さない） */
  items: { itemId: number; itemName: string; unitName: string; qty: number; lines: number }[];
}

/** 出荷先別の数量。出荷明細IDで重複を除き、1明細を1回だけ数える（D-25）。出荷先は得意先ID順 */
export function summarizeShipments(lines: readonly ShippedLineLite[]): { lines: ShippedLineLite[]; byCustomer: ImpactByCustomer[] } {
  const uniq = new Map<number, ShippedLineLite>();
  for (const l of lines) if (!uniq.has(l.id)) uniq.set(l.id, l);
  const list = [...uniq.values()].sort((a, b) => a.shipDate.localeCompare(b.shipDate) || a.customerId - b.customerId || a.id - b.id);
  const byC = new Map<number, ImpactByCustomer>();
  for (const l of list) {
    const c = byC.get(l.customerId) ?? { customerId: l.customerId, customerName: l.customerName, items: [] };
    const it = c.items.find((x) => x.itemId === l.itemId);
    if (it) { it.qty += l.qty; it.lines += 1; } else c.items.push({ itemId: l.itemId, itemName: l.itemName, unitName: l.unitName, qty: l.qty, lines: 1 });
    byC.set(l.customerId, c);
  }
  return { lines: list, byCustomer: [...byC.values()].sort((a, b) => a.customerId - b.customerId) };
}

export interface RemainingLotLite { lotId: number; status: 'available' | 'hold' | 'disposed'; qty: number }

/** 関係ロットのうち未出荷の残在庫があるもの（廃棄済みは除く）と、そのうち一括保留の対象（まだ保留でないもの） */
export function remainingStockLots<T extends RemainingLotLite>(lots: readonly T[]): { remaining: T[]; holdable: T[] } {
  const remaining = lots.filter((l) => l.qty > 0 && l.status !== 'disposed');
  return { remaining, holdable: remaining.filter((l) => l.status === 'available') };
}
