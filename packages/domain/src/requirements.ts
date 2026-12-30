// 原材料所要量の計算（P02、4.4項8 の末尾）。指示ごとに、予定ロットの版（手順0）で配合を展開し、
// 製造予定日（過ぎていれば業務日付）を対象日として、期限確認済みの在庫から期限の早い順に仮配分する。DBに触らない純粋関数。
// 配合の展開は「実際に製造する量」に対して1回だけ行う（D-44）：親の展開では自社製造の中間品は中間品への需要として止め、
// 中間品の原材料所要は、その中間品の製造指示（未完了数量）からだけ展開する。手持ち在庫と指示で賄えない需要は
// 「指示なし」として区別し、不足分を製造する前提（ロット単位に切り上げ）で展開する（確定した供給には数えない）。
import { selectBomVersion, BomOverlapError, bomLineNeed } from './bom';
import { checkLotDates } from './lots';
import { roundUpLot, type PlanBomVersion, type PlanItem } from './plan';

export interface ReqOrder {
  orderId: number;
  orderNo: string;
  itemId: number;
  /** 製造日（＝max(製造予定日, 業務日付)）。使用可否の対象日 */
  produceDate: string;
  /** 未完了の数量 */
  qty: number;
  /** 見積もりに使う版（予定ロットの版）。決まらなければ null */
  versionId: number | null;
  /** 画面に出す版の情報（固定版と違えば「再確定で版が変わる見込み」） */
  versionNo: number | null;
  versionChange: { fromNo: number | null; toNo: number } | null;
  overdue: boolean;
  lineId: number | null;
  status: string;
  /** 画面で指定した期間・ラインの対象か（省略は対象）。対象外の指示は、中間品の需要を賄う供給としてだけ数え、原材料の所要には出さない（D-44⑤） */
  inScope?: boolean;
}

export interface ReqLot {
  lotId: number;
  lotNo: string;
  itemId: number;
  freeQty: number;
  expiryDate: string | null;
  madeOn: string;
  usableFrom: string;
  /** 使えない理由。期限未確認だけなら 'expiry_unconfirmed'（確認すれば使える量として別に出す）、ほかの理由があれば 'other'、なければ 'ok' */
  state: 'ok' | 'expiry_unconfirmed' | 'other';
  reasons: string[];
}

export interface RequirementDetail {
  orderId: number;
  orderNo: string;
  produceDate: string;
  requiredQty: number;
  /** 中間品経由の場合は経路（例：栗あんまんじゅう → 白あん生地） */
  via: string | null;
  allocated: { lotNo: string; qty: number }[];
  shortageQty: number;
  /** 原材料：この所要が「指示なし」（中間品の製造指示がなく、不足分を製造する前提）の展開からか（D-44③） */
  unscheduled?: boolean;
  /** 中間品：製造指示で賄える量／手持ち在庫・指示で賄えず「指示なし」の量 */
  scheduledQty?: number;
  unscheduledQty?: number;
}

export interface RequirementRow {
  itemId: number;
  itemType: PlanItem['itemType'];
  /** passed＝詰め合わせの構成製品（製品の需要として計画に渡す。所要量には展開しない） */
  kind: 'material' | 'intermediate' | 'passed_to_plan';
  requiredQty: number;
  /** 使用可否判定を通る在庫から充当できた量 */
  availableQty: number;
  /** いずれかの使用日に使える未確保在庫。ロットごとに1回だけ集計。 */
  usableStockQty: number;
  /** 期限未確認で使えない量のうち、確認すれば使える量（別に表示） */
  unconfirmedQty: number;
  /** 使用予定日までに期限が切れる量 */
  expiringBeforeUseQty: number;
  shortageQty: number;
  /** 期限未確認の在庫を確認した場合の不足量 */
  shortageIfConfirmedQty: number;
  /** 原材料：所要量のうち「指示なし」の中間品製造からの量（D-44③）。中間品：手持ち在庫と指示で賄えない需要の量 */
  unscheduledQty: number;
  /** 中間品：製造指示で賄える需要の量 */
  scheduledQty: number;
  details: RequirementDetail[];
}

export interface RequirementsResult {
  rows: RequirementRow[];
  notes: string[];
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const ceilDiv = (a: number, b: number) => Math.ceil(a / b);
const cmpExpiry = (a: string | null, b: string | null) => (a === b ? 0 : a === null ? 1 : b === null ? -1 : cmp(a, b));

export function computeRequirements(i: {
  businessDate: string;
  items: PlanItem[];
  versions: PlanBomVersion[];
  orders: ReqOrder[];
  lots: ReqLot[];
}): RequirementsResult {
  const itemById = new Map(i.items.map((x) => [x.id, x] as const));
  const versionById = new Map(i.versions.map((v) => [v.id, v] as const));
  const notes: string[] = [];
  const noted = new Set<string>();
  const note = (t: string) => { if (!noted.has(t)) { noted.add(t); notes.push(t); } };
  interface Need { itemId: number; orderId: number; orderNo: string; date: string; qty: number; via: string | null; kind: RequirementRow['kind']; inScope: boolean; unscheduled: boolean }
  interface InterDemand { orderId: number; orderNo: string; date: string; qty: number; via: string; inScope: boolean }
  const needs: Need[] = [];
  const interDemands = new Map<number, InterDemand[]>();
  const processed = new Set<number>();

  const versionAt = (itemId: number, date: string): PlanBomVersion | null => {
    try { return (selectBomVersion(i.versions, itemId, date) as PlanBomVersion | null) ?? null; }
    catch (e) { if (e instanceof BomOverlapError) return null; throw e; }
  };

  /** 1回の製造（指示、または指示なしの製造）の配合を1段だけ展開する。中間品は展開せず、中間品への需要として止める（D-44①） */
  const expand = (o: { orderId: number; orderNo: string; date: string; inScope: boolean; unscheduled: boolean }, itemId: number, v: PlanBomVersion | null, qty: number, via: string) => {
    if (!v) { if (o.inScope) note(`${o.orderNo}：${itemById.get(itemId)?.name ?? itemId} の配合の版が決まらないため所要量を出せません`); return; }
    for (const l of v.lines) {
      const c = itemById.get(l.componentItemId);
      if (!c) continue;
      const need = bomLineNeed(qty, l, v.baseOutputQty, c.itemType);
      if (need <= 0) continue;
      const base = { orderId: o.orderId, orderNo: o.orderNo, date: o.date, qty: need, via, inScope: o.inScope, unscheduled: o.unscheduled };
      if (c.itemType === 'product') {
        // 詰め合わせの構成製品：製品の需要として計画に渡す（ロス率は適用しない：D-45）
        needs.push({ ...base, itemId: c.id, kind: 'passed_to_plan' });
      } else if (c.itemType === 'intermediate') {
        if (processed.has(c.id)) { note(`${o.orderNo}：配合が循環しています（${via} → ${c.name}）`); continue; }
        const l2 = interDemands.get(c.id) ?? [];
        l2.push({ orderId: o.orderId, orderNo: o.orderNo, date: o.date, qty: need, via: `${via} → ${c.name}`, inScope: o.inScope });
        interDemands.set(c.id, l2);
      } else {
        needs.push({ ...base, itemId: c.id, kind: 'material' });
      }
    }
  };

  const sortedOrders = [...i.orders].sort((a, b) => cmp(a.produceDate, b.produceDate) || cmp(a.orderNo, b.orderNo));
  for (const o of sortedOrders) {
    const root = itemById.get(o.itemId);
    if (!root) continue;
    expand({ orderId: o.orderId, orderNo: o.orderNo, date: o.produceDate, inScope: o.inScope !== false, unscheduled: false }, o.itemId,
      o.versionId !== null ? versionById.get(o.versionId) ?? null : null, o.qty, root.name);
  }

  // ---- 中間品：上位から順に、需要を手持ち在庫と製造指示で賄い、残りを「指示なし」の製造として展開する（D-44②③④） ----
  // 新しい案・指示なしの展開順は有効版から決める。廃止版の逆向きの参照は現行の循環ではない。
  const parentsOf = (itemId: number) => new Set(i.versions.filter((v) => v.status === 'active' && v.lines.some((l) => l.componentItemId === itemId)).map((v) => v.productItemId));
  const interOrder: PlanItem[] = [];
  {
    const placed = new Set<number>();
    const visit = (it: PlanItem, stack: Set<number>) => {
      if (placed.has(it.id) || stack.has(it.id)) return;
      stack.add(it.id);
      for (const par of parentsOf(it.id)) { const pi = itemById.get(par); if (pi && pi.itemType === 'intermediate') visit(pi, stack); }
      stack.delete(it.id);
      placed.add(it.id);
      interOrder.push(it);
    };
    for (const it of [...i.items].filter((x) => x.itemType === 'intermediate').sort((a, b) => cmp(a.code, b.code))) visit(it, new Set());
  }
  const interRows: RequirementRow[] = [];
  const fefo = (a: ReqLot, b: ReqLot) => cmpExpiry(a.expiryDate, b.expiryDate) || cmp(a.madeOn, b.madeOn) || cmp(a.lotNo, b.lotNo);
  const eligible = (l: ReqLot, date: string) => checkLotDates(l, date, 'consume').length === 0;
  for (const item of interOrder) {
    processed.add(item.id);
    const demands = (interDemands.get(item.id) ?? []).sort((a, b) => cmp(a.date, b.date) || cmp(a.orderNo, b.orderNo) || cmp(a.via, b.via));
    if (demands.length === 0) continue;
    // ①使用可能な手持ち在庫（状態が使用可のロットだけ。親の製造日で使用可否を判定）を期限の早い順に充当
    const stockLots = i.lots.filter((l) => l.itemId === item.id && l.freeQty > 0 && l.state === 'ok').sort(fefo);
    const remain = new Map(stockLots.map((l) => [l.lotId, l.freeQty]));
    const unmet: number[] = [];
    const allocs: RequirementDetail['allocated'][] = [];
    for (const d of demands) {
      let left = d.qty;
      const allocated: RequirementDetail['allocated'] = [];
      for (const l of stockLots) {
        if (!left) break;
        if (!eligible(l, d.date)) continue;
        const take = Math.min(left, remain.get(l.lotId)!);
        if (!take) continue;
        remain.set(l.lotId, remain.get(l.lotId)! - take);
        left -= take;
        allocated.push({ lotNo: l.lotNo, qty: take });
      }
      unmet.push(left);
      allocs.push(allocated);
    }
    // ②中間品の製造指示（日付・ラインを問わない未完了数量）で賄う。指示の原材料はすでに指示ごとに展開済みなので、ここでは数だけ対応付ける
    const instr = sortedOrders.filter((o) => o.itemId === item.id && o.qty > 0).map((o) => ({ o, left: o.qty }));
    const covered = demands.map(() => 0);
    for (let k = 0; k < demands.length; k++) {
      for (const ins of instr) {
        const rest = unmet[k]! - covered[k]!;
        if (rest <= 0) break;
        const take = Math.min(rest, ins.left);
        if (take <= 0) continue;
        ins.left -= take;
        covered[k]! += take;
        if (ins.o.produceDate > demands[k]!.date) {
          note(`${item.name}：指示 ${ins.o.orderNo}（製造日 ${ins.o.produceDate}）は、使う製造（${demands[k]!.orderNo}、${demands[k]!.date}）より後の製造日です`);
        }
      }
    }
    const leftover = demands.map((_, k) => unmet[k]! - covered[k]!);
    const U = leftover.reduce((a, b) => a + b, 0);
    // ③賄えない分は、不足分を製造する前提（ロット単位に切り上げ。製造日は賄えない需要の最も早い日、版はその日の有効版）で展開する
    if (U > 0) {
      const firstK = leftover.findIndex((x) => x > 0);
      const date = demands[firstK]!.date;
      const origins = [...new Set(demands.filter((_, k) => leftover[k]! > 0).map((d) => d.orderNo))];
      const qty = roundUpLot(item.lotMinQty, item.lotStepQty, U);
      const inScope = demands.some((d, k) => leftover[k]! > 0 && d.inScope);
      expand({ orderId: demands[firstK]!.orderId, orderNo: `指示なし（${origins.join('・')}）`, date, inScope, unscheduled: true }, item.id, versionAt(item.id, date), qty, demands[firstK]!.via);
    }
    const shown = demands.map((d, k) => ({ d, k })).filter((x) => x.d.inScope);
    if (shown.length > 0) {
      interRows.push({
        itemId: item.id, itemType: item.itemType, kind: 'intermediate',
        requiredQty: shown.reduce((a, x) => a + x.d.qty, 0),
        availableQty: shown.reduce((a, x) => a + (x.d.qty - unmet[x.k]!), 0),
        usableStockQty: 0, unconfirmedQty: 0, expiringBeforeUseQty: 0, shortageQty: 0, shortageIfConfirmedQty: 0,
        scheduledQty: shown.reduce((a, x) => a + covered[x.k]!, 0),
        unscheduledQty: shown.reduce((a, x) => a + leftover[x.k]!, 0),
        details: shown.map((x) => ({ orderId: x.d.orderId, orderNo: x.d.orderNo, produceDate: x.d.date, requiredQty: x.d.qty, via: x.d.via, allocated: allocs[x.k]!, shortageQty: 0, scheduledQty: covered[x.k]!, unscheduledQty: leftover[x.k]! })),
      });
    }
  }

  // ---- 品目ごとに集計して在庫を仮配分する（原材料・資材だけ。構成製品は必要量だけ示す。対象外の指示の分は出さない） ----
  const byItem = new Map<number, Need[]>();
  for (const n of needs) { if (!n.inScope) continue; const l = byItem.get(n.itemId) ?? []; l.push(n); byItem.set(n.itemId, l); }
  const rows: RequirementRow[] = [...interRows];
  for (const [itemId, list] of [...byItem.entries()].sort((a, b) => cmp(itemById.get(a[0])?.code ?? '', itemById.get(b[0])?.code ?? ''))) {
    const item = itemById.get(itemId)!;
    const kind = list[0]!.kind;
    const required = list.reduce((a, n) => a + n.qty, 0);
    const unscheduledQty = list.reduce((a, n) => a + (n.unscheduled ? n.qty : 0), 0);
    if (kind !== 'material') {
      rows.push({ itemId, itemType: item.itemType, kind, requiredQty: required, availableQty: 0, usableStockQty: 0, unconfirmedQty: 0, expiringBeforeUseQty: 0, shortageQty: 0, shortageIfConfirmedQty: 0, unscheduledQty: 0, scheduledQty: 0,
        details: list.map((n) => ({ orderId: n.orderId, orderNo: n.orderNo, produceDate: n.date, requiredQty: n.qty, via: n.via, allocated: [], shortageQty: 0 })) });
      continue;
    }
    const lots = i.lots.filter((l) => l.itemId === itemId && l.freeQty > 0);
    // 同じ日は、確定した指示の所要を先に、「指示なし」の所要を後に充当する（指示なしは確定した供給・需要として扱わない）
    const ordered = list.sort((a, b) => cmp(a.date, b.date) || Number(a.unscheduled) - Number(b.unscheduled) || cmp(a.orderNo, b.orderNo));
    const usable = lots.filter(l => ordered.some(n => eligible(l, n.date))).sort(fefo);
    const stock = (state: ReqLot['state']) => usable.filter(l => l.state === state).reduce((sum,l) => sum + l.freeQty, 0);
    // 期限を確認した場合は初日のFEFOも変わるので、元の不足だけを埋めず全日を再計算する。
    function allocate(confirmed: boolean) {
      const remain = new Map(usable.map(l => [l.lotId, l.freeQty]));
      const details: RequirementDetail[] = [];
      let shortage = 0;
      for (const n of ordered) {
        let left = n.qty;
        const allocated: RequirementDetail['allocated'] = [];
        for (const l of usable) {
          if (!left) break;
          if (l.state !== 'ok' && !(confirmed && l.state === 'expiry_unconfirmed')) continue;
          if (!eligible(l, n.date)) continue;
          const free = remain.get(l.lotId)!;
          const take = Math.min(left, free);
          if (!take) continue;
          remain.set(l.lotId, free - take);
          left -= take;
          allocated.push({ lotNo: l.lotNo, qty: take });
        }
        shortage += left;
        details.push({ orderId: n.orderId, orderNo: n.orderNo, produceDate: n.date, requiredQty: n.qty, via: n.via, allocated, shortageQty: left, ...(n.unscheduled ? { unscheduled: true } : {}) });
      }
      return { details, shortage, remain };
    }
    const { details, shortage, remain } = allocate(false);
    const unconfirmed = stock('expiry_unconfirmed');
    const shortageIfConfirmedQty = unconfirmed ? allocate(true).shortage : shortage;
    const lastUse = list.reduce((m, n) => (n.date > m ? n.date : m), i.businessDate);
    const expiring = lots.filter((l) => l.state === 'ok' && l.expiryDate !== null && l.expiryDate < lastUse).reduce((a, l) => a + (remain.get(l.lotId) ?? l.freeQty), 0);
    rows.push({ itemId, itemType: item.itemType, kind, requiredQty: required, availableQty: required - shortage, usableStockQty: stock('ok'), unconfirmedQty: unconfirmed, expiringBeforeUseQty: expiring, shortageQty: shortage, shortageIfConfirmedQty, unscheduledQty, scheduledQty: 0, details });
  }
  rows.sort((a, b) => cmp(itemById.get(a.itemId)?.code ?? '', itemById.get(b.itemId)?.code ?? ''));
  return { rows, notes };
}

/** 画面（P02の表）とCSV（発注検討用）が同じ数量を出すための共通の列定義（D-44⑥）。null は「該当なし」（画面は「―」、CSVは空欄） */
export interface RequirementCells {
  requiredQty: number;
  stockQty: number | null;
  unconfirmedQty: number | null;
  expiringQty: number | null;
  shortageQty: number | null;
  /** 原材料：所要量のうち「指示なし」の中間品製造からの量。中間品：手持ち在庫・指示で賄えない需要の量。それ以外は null */
  unscheduledQty: number | null;
}
export function requirementCells(r: RequirementRow): RequirementCells {
  const material = r.kind === 'material';
  return {
    requiredQty: r.requiredQty,
    stockQty: material ? r.usableStockQty : null,
    unconfirmedQty: material ? r.unconfirmedQty : null,
    expiringQty: material ? r.expiringBeforeUseQty : null,
    shortageQty: material ? r.shortageQty : null,
    unscheduledQty: material || r.kind === 'intermediate' ? r.unscheduledQty : null,
  };
}
