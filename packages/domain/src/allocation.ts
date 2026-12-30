// 出荷引当の計画（H01、4.4項3・4・8 手順0・9、D-05・D-06・D-21・D-24・D-31）。
// 需要の並びは計画（P01）と同じ `sortDemands`（D-31）、使えるロットの判定は同じ `checkLotUsable`、FEFOの並びは同じ `fefoSort` を使う。
// ここは DB を読まない：呼び出し側（サーバ）が、未引当の受注明細とロット×保管場所の空き在庫を渡す。
import { maxDate } from './dates';
import { checkLotUsable, type CheckLotLite, type DeliveryRule, type LotReject } from './lots';
import { demandClassOf, sortDemands, type DemandOrderKey } from './demand-order';
import { fefoRanks, fefoSort, type FefoCandidate } from './stock';

/** 引当の判定日（D-06）：出荷日。出荷日を過ぎた受注は業務日付 */
export const allocationJudgeDate = (shipDate: string, businessDate: string): string => maxDate(shipDate, businessDate);

export interface AllocDemand {
  id: number;
  orderNo: string;
  lineNo: number;
  itemId: number;
  /** 元の出荷日 */
  shipDate: string;
  /** 未引当の数量（基準単位の1/1000。受注数−出荷済み−引当済み） */
  qty: number;
  rule: DeliveryRule;
}

/** ロット×保管場所の引当元。free＝実在庫−引当−投入予約（呼び出し側が、自分の引当を戻した分を足してもよい） */
export interface AllocSupply extends FefoCandidate {
  itemId: number;
  lot: CheckLotLite;
  free: number;
}

export interface AllocCandidate extends AllocSupply {
  usable: boolean;
  reasons: LotReject[];
  /** 使える候補ロットの中でのロット単位の順位（使えない候補は null） */
  fefoRank: number | null;
}

/** 1つの需要に対する引当元の候補（使える順 → 使えないもの）。空き0の（ロット×場所）は含めない */
export function allocationCandidates(
  demand: Pick<AllocDemand, 'itemId' | 'rule' | 'shipDate'>, supplies: readonly AllocSupply[], businessDate: string,
): AllocCandidate[] {
  const judge = allocationJudgeDate(demand.shipDate, businessDate);
  const mine = supplies.filter((s) => s.itemId === demand.itemId && s.free > 0);
  const judged = mine.map((s) => {
    const r = checkLotUsable({ lot: s.lot, purpose: 'allocate', targetDate: judge, customerRule: demand.rule });
    return { s, r };
  });
  const usable = fefoSort(judged.filter((j) => j.r.usable).map((j) => j.s), 'allocate');
  const ranks = fefoRanks(usable);
  const out: AllocCandidate[] = usable.map((s) => ({ ...s, usable: true, reasons: [], fefoRank: ranks.get(s.lotId) ?? null }));
  const unusable = fefoSort(judged.filter((j) => !j.r.usable).map((j) => j.s), 'allocate');
  for (const s of unusable) out.push({ ...s, usable: false, reasons: judged.find((j) => j.s === s)!.r.reasons, fefoRank: null });
  return out;
}

export interface AllocPick {
  demandId: number;
  lotId: number;
  locationId: number;
  qty: number;
  /** 引当時点の、使える候補ロットの中での順位（ロット単位。前の候補を使い切って進んだ場合も1：D-05） */
  fefoRank: number;
}

export interface AllocationPlan {
  /** 処理順（D-31）の需要ID */
  order: number[];
  picks: AllocPick[];
  /** 需要ごとの不足（欠品）数量。不足なしは入れない */
  shortages: Map<number, number>;
}

const keyOf = (lotId: number, locationId: number) => `${lotId}:${locationId}`;

/**
 * 自動引当（H01）：判定日の早い順に、同じ判定日の中は D-31 の並び（納品期限ルールがある得意先 → ない得意先 → 元の出荷日 → 受注番号・明細行）で、
 * 使用可否判定（D-21）を通ったロットを FEFO（期限 → 製造日 → ロット番号。同じロットの中の場所は 出荷待ち → 既定場所 → その他：4.4項9）に割り当てる。
 * 計画（P01）の日 T の割り当てと同じ並び・同じ判定・同じ順なので、同じ初期在庫に対して受注ごとの割当・不足が一致する（4.4項8 (n)）。
 */
export function planAllocation(demands: readonly AllocDemand[], supplies: readonly AllocSupply[], businessDate: string): AllocationPlan {
  const free = new Map<string, number>();
  for (const s of supplies) free.set(keyOf(s.lotId, s.locationId), s.free);
  const keyed = demands.map((d) => ({
    d,
    judgeDate: allocationJudgeDate(d.shipDate, businessDate),
    kind: demandClassOf(d.rule.rule),
    shipDate: d.shipDate,
    orderNo: d.orderNo,
    lineNo: d.lineNo,
  } satisfies DemandOrderKey & { d: AllocDemand }));
  const ordered = sortDemands(keyed);

  const picks: AllocPick[] = [];
  const shortages = new Map<number, number>();
  for (const { d } of ordered) {
    let remaining = d.qty;
    while (remaining > 0) {
      const live = supplies.map((s) => ({ ...s, free: free.get(keyOf(s.lotId, s.locationId)) ?? 0 }));
      const cand = allocationCandidates(d, live, businessDate).filter((c) => c.usable);
      const first = cand[0];
      if (!first) break;
      const take = Math.min(first.free, remaining);
      free.set(keyOf(first.lotId, first.locationId), first.free - take);
      remaining -= take;
      picks.push({ demandId: d.id, lotId: first.lotId, locationId: first.locationId, qty: take, fefoRank: first.fefoRank ?? 1 });
    }
    if (remaining > 0) shortages.set(d.id, remaining);
  }
  return { order: ordered.map((x) => x.d.id), picks, shortages };
}
