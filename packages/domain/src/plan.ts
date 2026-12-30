// 生産計画の計算（設計書 4.4項8、D-10・D-22・D-29・D-30・D-31）。DBに触らない純粋関数。
// 手順中の仮配分・派生需要・仮の案・割り当ての記録・理由は計算の中だけの値で、呼び出し側がDBに書くのは最終の案（cases）だけ。
// 同じ入力（業務日付・受注・在庫・指示・マスタ）からは常に同じ案・割当・理由が出る（並び順はすべて決定的）。
import { addDays, diffDays, maxDate } from './dates';
import { checkLotDates, type DeliveryRule } from './lots';
import { selectBomVersion, BomOverlapError, bomLineNeed, type BomVersionLite } from './bom';
import { compareDemand, demandClassOf, type DemandClass } from './demand-order';
import { formatMilli } from './units';

// ===================== 入力 =====================

export interface PlanItem {
  id: number;
  code: string;
  name: string;
  itemType: 'product' | 'intermediate' | 'material' | 'packaging';
  isSet: boolean;
  leadDays: number;
  lotMinQty: number;
  lotStepQty: number;
  safetyQty: number;
  /** 品目の既定期限日数（版の値があればそちらが優先：D-04） */
  shelfLifeDays: number | null;
  defaultLineId: number | null;
  /** 数量の最小単位（個数の基準単位なら 1000＝1個、それ以外は 1）。詰め合わせの成立数を整数個に揃えるのに使う（D-09） */
  qtyUnit: number;
  /** 表示用の基準単位名（既定「個」） */
  unitName?: string;
}

export interface PlanBomLine { componentItemId: number; qty: number; lossRatePermille: number }
export interface PlanBomVersion extends BomVersionLite {
  shelfLifeDays: number | null;
  baseOutputQty: number;
  lines: PlanBomLine[];
}

export interface PlanDemand {
  id: string;
  salesOrderLineId?: number;
  orderNo: string;
  lineNo: number;
  customerId: number | null;
  customerName?: string;
  itemId: number;
  /** 需要の残り＝qty − shipped_qty − 引当中の数量（引当済みは需要からも在庫からも除く：手順2） */
  qty: number;
  shipDate: string;
  rule: DeliveryRule;
}

export interface PlanLot {
  lotId: number;
  lotNo: string;
  itemId: number;
  /** 未引当在庫＝Σ(qty − allocated − reserved)（ロット×保管場所の合計） */
  freeQty: number;
  expiryDate: string | null;
  madeOn: string;
  usableFrom: string;
  /** 状態・期限未確認・含有未確定など、日付に依らず使えない理由（空なら使える）。使えないロットは供給に数えず「除外」として出す */
  unusableReasons: string[];
}

export interface PlanOrder {
  id: number;
  orderNo: string;
  itemId: number;
  status: 'planned' | 'released' | 'in_progress' | 'completed' | 'cancelled';
  plannedDate: string;
  plannedQty: number;
  /** 登録済み（confirmed）の実績の良品数の合計 */
  registeredGoodQty: number;
  hasConfirmedResult: boolean;
  hasDraftResult: boolean;
  isLocked: boolean;
  bomVersionId: number | null;
  lineId: number | null;
}

/** セットの指示の下書きで投入予約（reserved）済みの構成品（手順4-1）。ロットの情報も持つ（予約したロットは未引当在庫から外れている） */
export interface PlanReservation {
  orderId: number;
  componentItemId: number;
  lotId: number;
  lotNo: string;
  qty: number;
  expiryDate: string | null;
  madeOn: string;
  usableFrom: string;
  unusableReasons: string[];
}

export interface PlanInput {
  /** 業務日付 T */
  businessDate: string;
  /** 対象期間の最終日 E */
  endDate: string;
  items: PlanItem[];
  versions: PlanBomVersion[];
  demands: PlanDemand[];
  lots: PlanLot[];
  orders: PlanOrder[];
  reservations?: PlanReservation[];
}

// ===================== 出力 =====================

export type OrderEstimateKind = 'fixed' | 'estimate' | 'reconfirm';

/** 予定ロットの版（手順0）。P01・P02の表示にも使う */
export interface OrderEstimate {
  orderId: number;
  orderNo: string;
  itemId: number;
  status: PlanOrder['status'];
  kind: OrderEstimateKind;
  /** 予定ロットの製造日＝max(製造予定日, T) */
  produceDate: string;
  fixedVersionId: number | null;
  /** 見積もりに使った版（固定版、または製造日の有効版）。決まらなければ null */
  versionId: number | null;
  versionNo: number | null;
  /** 再確定で版が変わる見込み（予定日超過のみ） */
  versionChange: { fromNo: number | null; toNo: number } | null;
  remainingQty: number;
  /** 供給に数えるか */
  counted: boolean;
  excluded: null | 'no_version_reconfirm' | 'no_version_locked' | 'no_version_plan';
  excludedText: string | null;
  /** 予定日超過（製造予定日を過ぎた未開始の確定済み指示：再確定が必要） */
  overdue: boolean;
}

export type ReasonCode = 'expiry_misfit' | 'component_shortage' | 'unused_case' | 'earlier_demand' | 'unsatisfiable';
export interface UnmetReason {
  code: ReasonCode;
  /** current＝今回の計算の理由、shrunk／discarded＝縮小・棄却した仮の案の「当時の見込み」 */
  scope: 'current' | 'shrunk' | 'discarded';
  text: string;
  componentItemId?: number;
  qty?: number;
  availableFrom?: string | null;
  supplyLabel?: string;
  expiry?: string | null;
  /** 期限の不適合（②）を判定した需要。その需要にだけ出す（手順4-7） */
  demandId?: string;
}

export interface AssignRecord {
  demandId: string;
  supplyKey: string;
  supplyLabel: string;
  supplyKind: 'lot' | 'order' | 'case';
  day: string;
  qty: number;
  /** 5＝既存の供給から、6＝その日に作った新しい案から */
  step: 5 | 6;
}

export interface DemandResult {
  id: string;
  salesOrderLineId?: number;
  orderNo: string;
  lineNo: number;
  customerId: number | null;
  customerName?: string;
  derived: boolean;
  derivedFrom?: string;
  shipDate: string;
  judgeDate: string;
  qty: number;
  assigned: AssignRecord[];
  satisfiedQty: number;
  /** 条件を満たせない需要（以後持ち越さない） */
  unsatisfiable: { qty: number; day: string; text: string } | null;
  /** 詰め合わせの未充足（案を作らずに確定した結果） */
  unfilled: { qty: number; day: string } | null;
  /** 充当日が元の出荷日より後の場合：元の出荷日 → 充当日 */
  delayed: { from: string; to: string } | null;
  /** 未充足の理由（手順4-7）。詰め合わせの需要だけ */
  reasons: UnmetReason[];
  /** その需要の判定で条件に合わなかった供給（理由別の「条件外で使えない在庫」） */
  rejected: { supplyLabel: string; qty: number; day: string; why: 'expired' | 'delivery'; expiry: string | null }[];
}

export interface DayRow {
  date: string;
  /** その日が判定日の需要の合計（持ち越しを除く） */
  demandQty: number;
  carriedInQty: number;
  fromStockQty: number;
  fromOrdersQty: number;
  fromCasesQty: number;
  carriedOutQty: number;
  unsatisfiableQty: number;
  unfilledQty: number;
  /** その日に新しく作った案の数量（安全在庫の補充を含む） */
  newCaseQty: number;
  /** 安全在庫の不足（日末残が目標に満たなかった量）。案を作らなかった場合も出す */
  safetyShortQty: number;
  /** 日末残（使用可能日が当日以前で当日に期限切れでない供給の合計） */
  endingQty: number;
  safetyUsed: { supplyLabel: string; supplyKind: 'lot' | 'order' | 'case'; qty: number }[];
}

export interface PlanCase {
  key: string;
  itemId: number;
  plannedDate: string;
  qty: number;
  expiry: string | null;
  usableFrom: string;
  versionId: number | null;
  versionNo: number | null;
  lineId: number | null;
  /** 持ち越した遅れ需要に充てた分：出荷遅れの見込み（元の出荷日 → 充当日） */
  delays: { from: string; to: string; orderNo: string }[];
  /** 詰め合わせ：成立数（手順4-3）と、成立しない構成品の不足 */
  formable: number | null;
  notes: string[];
  /** 縮小・棄却の記録（縮小後に残った案に付く） */
  shrinks: ShrinkRecord[];
}

export interface ShrinkRecord {
  kind: 'shrunk' | 'discarded';
  removedQty: number;
  /** 縮小・棄却前の数量 */
  fromQty: number;
  assemblyDate: string;
  usableFrom: string;
  reasons: UnmetReason[];
  /** 1-1 でこの案を割り当てた需要 */
  demandIds: string[];
}

export interface SetLotResult {
  key: string;
  kind: 'order' | 'case';
  orderId?: number;
  label: string;
  itemId: number;
  assemblyDate: string;
  qty: number;
  formable: number;
  expiry: string | null;
  usableFrom: string;
  /** その回（最後の回）の理由①：構成品の不足 */
  shortages: UnmetReason[];
  misfits: (Misfit & { demandLabel: string })[];
  /** 構成品ごとの確保（仮配分・予約・派生需要からの割当）の内訳 */
  components: { itemId: number; need: number; reserved: number; distributed: number; derivedAssigned: number; derivedQty: number }[];
}

export interface ItemPlan {
  itemId: number;
  endDate: string;
  days: DayRow[];
  demands: DemandResult[];
  excludedLots: { lotNo: string; qty: number; reasons: string[] }[];
  /** 版・日付を選べないため計算できなかったことなどの注記 */
  notes: string[];
  /** 詰め合わせ：どの需要にも充てていない仮の案（安全在庫だけの案）を縮小・棄却した理由。需要表の安全在庫の欄に出す（手順4-7） */
  safetyReasons: UnmetReason[];
}

export interface PlanResult {
  businessDate: string;
  endDate: string;
  items: ItemPlan[];
  cases: PlanCase[];
  orderEstimates: OrderEstimate[];
  setLots: SetLotResult[];
  /** 詰め合わせの仮の案（縮小・棄却して数量0になったものを含む）。画面に「縮小時／棄却時の見込み」を出すため */
  tentativeCases: { key: string; itemId: number; plannedDate: string; qty: number; shrinks: ShrinkRecord[]; demandIds: string[] }[];
}

// ===================== 内部の型 =====================

interface DemandRec {
  id: string;
  sales?: PlanDemand;
  itemId: number;
  orderNo: string;
  lineNo: number;
  customerId: number | null;
  customerName?: string;
  kind: DemandClass;
  shipDate: string;
  judgeDate: string;
  rule: DeliveryRule;
  qty: number;
  remaining: number;
  derivedFrom?: string;
  seq?: number;
}

interface Supply {
  key: string;
  itemId: number;
  kind: 'lot' | 'order' | 'case';
  label: string;
  qty: number;
  expiry: string | null;
  madeOn: string;
  usableFrom: string;
  /** 同じ種類の中の最終的な決め手（ロット番号・指示番号・処理順） */
  tie: string;
}

function supplyRejections(s: Supply, day: string, rule?: DeliveryRule) {
  return checkLotDates({ expiryDate: s.expiry, madeOn: s.madeOn, usableFrom: s.usableFrom }, day, 'plan', rule);
}

const KIND_RANK = { lot: 0, order: 1, case: 2 } as const;
const cmpStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
function cmpExpiry(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return cmpStr(a, b);
}
/** 手順5の供給の並び：期限 → 製造日 → 実在のロットを予定ロットより先 → ロット番号・指示番号 */
function fefoCmp(a: Supply, b: Supply): number {
  return cmpExpiry(a.expiry, b.expiry) || cmpStr(a.madeOn, b.madeOn) || KIND_RANK[a.kind] - KIND_RANK[b.kind] || cmpStr(a.tie, b.tie);
}
/** 手順7の安全在庫に数える順：実在のロット（期限 → 製造日 → ロット番号）→ 既存の指示（製造日 → 指示番号）→ 新しい案・仮の案（製造日 → 処理順） */
function safetyCmp(a: Supply, b: Supply): number {
  if (a.kind !== b.kind) return KIND_RANK[a.kind] - KIND_RANK[b.kind];
  if (a.kind === 'lot') return cmpExpiry(a.expiry, b.expiry) || cmpStr(a.madeOn, b.madeOn) || cmpStr(a.tie, b.tie);
  return cmpStr(a.madeOn, b.madeOn) || cmpStr(a.tie, b.tie);
}

const pad = (n: number, w = 6) => String(n).padStart(w, '0');
const ceilDiv = (a: number, b: number) => Math.ceil(a / b);

/** 品目のロットサイズへ切り上げ：最小以下は最小、それより多ければ 最小＋刻み×n（刻み未設定は端数のまま） */
export function roundUpLot(min: number, step: number, need: number): number {
  if (need <= 0) return 0;
  if (min > 0 && need <= min) return min;
  if (step <= 0) return Math.max(need, min);
  return min + ceilDiv(need - min, step) * step;
}

/** 刻みへ切り下げ（詰め合わせの仮の案の上限：手順4-6）。最小未満は0 */
export function roundDownLot(min: number, step: number, qty: number): number {
  if (qty <= 0 || qty < min) return 0;
  if (step <= 0) return qty;
  return min + Math.floor((qty - min) / step) * step;
}

interface CalcCase {
  key: string;
  itemId: number;
  plannedDate: string;
  qty: number;
  expiry: string | null;
  usableFrom: string;
  versionId: number | null;
  versionNo: number | null;
  supply: Supply;
  /** 安全在庫の補充のために作った（または増やした）分があるか */
  safetyTopUp: boolean;
}

interface Misfit { demandId: string; supplyKey: string; supplyLabel: string; supplyKind: Supply['kind']; qty: number; day: string; expiry: string | null; why: 'expired' | 'delivery' }

interface ItemCalc {
  item: PlanItem;
  endDate: string;
  demands: DemandRec[];
  assignments: AssignRecord[];
  cases: CalcCase[];
  unsatisfiable: Map<string, { qty: number; day: string; text: string }>;
  unfilled: Map<string, { qty: number; day: string }>;
  misfits: Misfit[];
  safetyUse: { day: string; supplyKey: string; supplyLabel: string; supplyKind: Supply['kind']; qty: number }[];
  days: DayRow[];
  notes: string[];
  supplies: Supply[];
}

interface TentCase {
  key: string;
  itemId: number;
  plannedDate: string;
  qty: number;
  versionId: number | null;
  versionNo: number | null;
  lineId: number | null;
  /** 1-1 でこの案を割り当てた需要（処理順に最初のものが先頭） */
  assigned: { day: string; demand: DemandRec }[];
  usedForSafety1: boolean;
  shrinks: ShrinkRecord[];
}

interface SetLot {
  key: string;
  itemId: number;
  kind: 'order' | 'case';
  label: string;
  /** 組み立て日 p */
  p: string;
  qty: number;
  version: PlanBomVersion | null;
  orderId?: number;
  tent?: TentCase;
  tie: string;
}

interface RoundSetInfo {
  lot: SetLot;
  formable: number;
  expiry: string | null;
  usableFrom: string;
  shortages: UnmetReason[];
  components: SetLotResult['components'];
}

/**
 * 予定ロットの版の見積もり（手順0、D-07）。計画の計算、P01のカード、P02の所要量が同じ判定を使う。
 * 固定版：①確定済み・製造中で製造予定日≥T、②製造中で登録済みの実績がある。
 * 製造日 max(製造予定日, T) の有効版：③案（固定した案を含む）、④再確定が必要な指示（予定日超過）。
 */
export function estimateOrder(o: PlanOrder, T: string, versions: PlanBomVersion[]): OrderEstimate | null {
  if (o.status === 'completed' || o.status === 'cancelled') return null;
  const versionById = new Map(versions.map((v) => [v.id, v] as const));
  const versionAt = (itemId: number, date: string): PlanBomVersion | null => {
    try { return (selectBomVersion(versions, itemId, date) as PlanBomVersion | null) ?? null; }
    catch (e) { if (e instanceof BomOverlapError) return null; throw e; }
  };
  const remaining = Math.max(o.plannedQty - o.registeredGoodQty, 0);
  const p = maxDate(o.plannedDate, T);
  const fixed = ((o.status === 'released' || o.status === 'in_progress') && o.plannedDate >= T) || (o.status === 'in_progress' && o.hasConfirmedResult);
  const reconfirm = !fixed && (o.status === 'released' || o.status === 'in_progress') && o.plannedDate < T && !o.hasConfirmedResult;
  const fixedVersion = o.bomVersionId !== null ? versionById.get(o.bomVersionId) ?? null : null;
  const e: OrderEstimate = {
    orderId: o.id, orderNo: o.orderNo, itemId: o.itemId, status: o.status,
    kind: fixed ? 'fixed' : reconfirm ? 'reconfirm' : 'estimate',
    produceDate: p, fixedVersionId: o.bomVersionId, versionId: null, versionNo: null, versionChange: null,
    remainingQty: remaining, counted: false, excluded: null, excludedText: null, overdue: reconfirm && o.status === 'released',
  };
  if (fixed) {
    e.versionId = fixedVersion?.id ?? null;
    e.versionNo = fixedVersion?.versionNo ?? null;
    e.counted = remaining > 0;
  } else {
    const v = versionAt(o.itemId, p);
    if (v) {
      e.versionId = v.id; e.versionNo = v.versionNo; e.counted = remaining > 0;
      if (reconfirm && v.id !== o.bomVersionId) e.versionChange = { fromNo: fixedVersion?.versionNo ?? null, toNo: v.versionNo };
    } else if (reconfirm) {
      e.excluded = 'no_version_reconfirm'; e.excludedText = '再確定できる版がありません';
    } else if (!o.isLocked) {
      e.excluded = 'no_version_plan'; e.excludedText = '製造日に有効な配合の版がありません';
    } else {
      // N15（known-issues）：版を選べない固定案は供給に数えない（明示的に除外として表示する）
      e.excluded = 'no_version_locked'; e.excludedText = '版を選べない固定案のため供給に数えていません（製造日に有効な配合の版がありません）';
    }
  }
  return e;
}

// ===================== 計算本体 =====================

export function computePlan(input: PlanInput): PlanResult {
  const T = input.businessDate;
  const E = input.endDate;
  const itemById = new Map(input.items.map((i) => [i.id, i] as const));
  const unitOf = (itemId: number) => itemById.get(itemId)?.unitName ?? '個';
  const nameOf = (itemId: number) => itemById.get(itemId)?.name ?? String(itemId);
  const fmtQty = (itemId: number, qty: number) => `${formatMilli(qty)}${unitOf(itemId)}`;
  const versionById = new Map(input.versions.map((v) => [v.id, v] as const));

  /** 製造日の有効版（重複は「選べない」として扱う） */
  const versionAt = (itemId: number, date: string): PlanBomVersion | null => {
    try { return (selectBomVersion(input.versions, itemId, date) as PlanBomVersion | null) ?? null; }
    catch (e) { if (e instanceof BomOverlapError) return null; throw e; }
  };
  const shelfDays = (item: PlanItem, v: PlanBomVersion | null): number | null => (v?.shelfLifeDays ?? item.shelfLifeDays ?? null);

  // ---------- 手順0：予定ロットの版（指示ごとの見積もり） ----------
  const estimates: OrderEstimate[] = [];
  for (const o of [...input.orders].sort((a, b) => cmpStr(a.orderNo, b.orderNo))) {
    if (o.status === 'planned' && !o.isLocked) continue; // 固定していない案は再作成で置き換える（手順8）
    const e = estimateOrder(o, T, input.versions);
    if (e) estimates.push(e);
  }
  const estimateByOrder = new Map(estimates.map((e) => [e.orderId, e] as const));
  const orderById = new Map(input.orders.map((o) => [o.id, o] as const));

  // ---------- 供給の雛形（ラウンドごとに複製して使う） ----------
  const usableLots = input.lots.filter((l) => l.freeQty > 0);
  const lotSupplies = (itemId: number): Supply[] =>
    usableLots.filter((l) => l.itemId === itemId && l.unusableReasons.length === 0).map((l) => ({
      key: `lot:${l.lotId}`, itemId, kind: 'lot' as const, label: l.lotNo, qty: l.freeQty, expiry: l.expiryDate, madeOn: l.madeOn, usableFrom: l.usableFrom, tie: l.lotNo,
    }));
  const orderSupplyOf = (e: OrderEstimate): Supply | null => {
    if (!e.counted) return null;
    const item = itemById.get(e.itemId)!;
    const v = e.versionId !== null ? versionById.get(e.versionId) ?? null : null;
    const days = shelfDays(item, v);
    return {
      key: `order:${e.orderId}`, itemId: e.itemId, kind: 'order', label: e.orderNo, qty: e.remainingQty,
      expiry: days === null ? null : addDays(e.produceDate, days), madeOn: e.produceDate, usableFrom: addDays(e.produceDate, item.leadDays), tie: e.orderNo,
    };
  };
  const baseSupplies = (itemId: number): Supply[] => {
    const out = lotSupplies(itemId);
    for (const e of estimates) {
      if (e.itemId !== itemId) continue;
      const s = orderSupplyOf(e);
      if (s) out.push(s);
    }
    return out;
  };
  const excludedLotsOf = (itemId: number) =>
    input.lots.filter((l) => l.itemId === itemId && l.freeQty > 0 && l.unusableReasons.length > 0).map((l) => ({ lotNo: l.lotNo, qty: l.freeQty, reasons: l.unusableReasons }));

  // ---------- 需要 ----------
  const salesDemandRecs = (itemId: number): DemandRec[] =>
    input.demands.filter((d) => d.itemId === itemId && d.qty > 0).map((d) => ({
      id: d.id, sales: d, itemId, orderNo: d.orderNo, lineNo: d.lineNo, customerId: d.customerId, customerName: d.customerName,
      kind: demandClassOf(d.rule.rule), shipDate: d.shipDate, judgeDate: maxDate(d.shipDate, T), rule: d.rule, qty: d.qty, remaining: d.qty,
    }));

  // ---------- 新しい案の仕様（手順6） ----------
  interface CaseSpec { produceDate: string; version: PlanBomVersion | null; expiry: string | null; error: string | null }
  const caseSpec = (item: PlanItem, d: string): CaseSpec => {
    const produceDate = addDays(d, -item.leadDays);
    const v = versionAt(item.id, produceDate);
    if (!v) return { produceDate, version: null, expiry: null, error: '製造予定日に有効な配合の版がない' };
    const days = shelfDays(item, v);
    return { produceDate, version: v, expiry: days === null ? null : addDays(produceDate, days), error: null };
  };

  let caseSeq = 0;

  /**
   * 1品目の日ごとの計算（手順5〜7）。mode='confirm' は詰め合わせの充足の確定（手順4-5）：新しい案を作らず、
   * d ≥ T＋lead で割り当てられなかった需要は未充足にする（持ち越さない）。
   */
  function calcItem(item: PlanItem, demandsIn: DemandRec[], supplies: Supply[], mode: 'normal' | 'confirm'): ItemCalc {
    const firstLead = addDays(T, item.leadDays);
    const maxDerived = demandsIn.filter((d) => d.kind === 'derived').reduce<string>((m, d) => (d.judgeDate > m ? d.judgeDate : m), T);
    const E2 = maxDate(maxDate(E, firstLead), maxDerived);
    // 計算の最終日 E′ より後の判定日の需要は、この計算の対象外（対象期間の外）
    const demands = demandsIn.filter((d) => d.judgeDate <= E2).sort(compareDemand).map((d) => ({ ...d, remaining: d.qty }));
    const calc: ItemCalc = {
      item, endDate: E2, demands, assignments: [], cases: [], unsatisfiable: new Map(), unfilled: new Map(), misfits: [], safetyUse: [], days: [], notes: [], supplies,
    };
    let carry: DemandRec[] = [];

    const record = (q: DemandRec, s: Supply, day: string, qty: number, step: 5 | 6) =>
      calc.assignments.push({ demandId: q.id, supplyKey: s.key, supplyLabel: s.label, supplyKind: s.kind, day, qty, step });

    const takeFrom = (q: DemandRec, cands: Supply[], d: string, step: 5 | 6, row: DayRow) => {
      for (const s of cands) {
        // 4-7②は、この需要に充当できた場合も判定時点の不適合を残す。
        if (q.remaining <= 0 && mode !== 'confirm') break;
        if (s.qty <= 0) continue;
        const rejected = supplyRejections(s, d, q.rule);
        if (rejected.some(x => x.code === 'not_yet_usable')) continue;
        if (rejected.length) {
          const expiryOk = !rejected.some(x => x.code === 'expired');
          calc.misfits.push({ demandId: q.id, supplyKey: s.key, supplyLabel: s.label, supplyKind: s.kind, qty: s.qty, day: d, expiry: s.expiry, why: expiryOk ? 'delivery' : 'expired' });
          continue;
        }
        if (q.remaining <= 0) continue;
        const take = Math.min(s.qty, q.remaining);
        s.qty -= take; q.remaining -= take;
        record(q, s, d, take, step);
        if (s.kind === 'lot') row.fromStockQty += take; else if (s.kind === 'order') row.fromOrdersQty += take; else row.fromCasesQty += take;
      }
    };

    const makeCase = (d: string, spec: CaseSpec, qty: number, safety: boolean): CalcCase => {
      const key = `case:${item.id}:${spec.produceDate}`;
      const s: Supply = { key, itemId: item.id, kind: 'case', label: `案 ${spec.produceDate}`, qty, expiry: spec.expiry, madeOn: spec.produceDate, usableFrom: d, tie: pad(++caseSeq) };
      const c: CalcCase = { key, itemId: item.id, plannedDate: spec.produceDate, qty, expiry: spec.expiry, usableFrom: d, versionId: spec.version?.id ?? null, versionNo: spec.version?.versionNo ?? null, supply: s, safetyTopUp: safety };
      calc.cases.push(c);
      supplies.push(s);
      return c;
    };

    for (let d = T; d <= E2; d = addDays(d, 1)) {
      const row: DayRow = {
        date: d, demandQty: 0, carriedInQty: 0, fromStockQty: 0, fromOrdersQty: 0, fromCasesQty: 0, carriedOutQty: 0, unsatisfiableQty: 0, unfilledQty: 0,
        newCaseQty: 0, safetyShortQty: 0, endingQty: 0, safetyUsed: [],
      };
      const fresh = demands.filter((q) => q.judgeDate === d);
      row.demandQty = fresh.reduce((a, q) => a + q.qty, 0);
      row.carriedInQty = carry.reduce((a, q) => a + q.remaining, 0);
      const today = [...fresh, ...carry].sort((a, b) => compareDemand({ ...a, judgeDate: d }, { ...b, judgeDate: d }));
      carry = [];

      // 手順5：使用可能日が d 以前で d 時点の判定を満たす供給から、期限の早い順に
      for (const q of today) takeFrom(q, [...supplies].sort(fefoCmp), d, 5, row);

      // 手順6：不足
      const unmet = today.filter((q) => q.remaining > 0);
      let caseToday: CalcCase | null = null;
      if (unmet.length > 0) {
        if (d < firstLead) {
          carry = unmet;
          row.carriedOutQty = unmet.reduce((a, q) => a + q.remaining, 0);
        } else {
          const spec = caseSpec(item, d);
          const satisfiable: DemandRec[] = [];
          for (const q of unmet) {
            const rejected = checkLotDates({ expiryDate: spec.expiry, madeOn: spec.produceDate, usableFrom: d }, d, 'plan', q.rule);
            let why: string | null = null;
            if (spec.error) why = spec.error;
            else if (rejected.some(x => x.code === 'expired')) why = `新しく作っても期限切れ（期限 ${spec.expiry}）`;
            else if (rejected.length) {
              const remain = spec.expiry === null ? 0 : diffDays(spec.expiry, d);
              why = q.rule.rule === 'min_days' ? `新しく作っても残存${remain}日＜${q.rule.minDays}日` : `新しく作っても最低残存率 ${q.rule.ratioNum}/${q.rule.ratioDen} を満たせない（残存${remain}日）`;
            }
            if (why) {
              calc.unsatisfiable.set(q.id, { qty: q.remaining, day: d, text: `条件を満たせない（${why}）` });
              row.unsatisfiableQty += q.remaining;
            } else satisfiable.push(q);
          }
          const sum = satisfiable.reduce((a, q) => a + q.remaining, 0);
          if (sum > 0) {
            if (mode === 'normal') {
              const qty = roundUpLot(item.lotMinQty, item.lotStepQty, sum);
              caseToday = makeCase(d, spec, qty, false);
              row.newCaseQty += qty;
              for (const q of satisfiable) takeFrom(q, [caseToday.supply], d, 6, row);
            } else {
              for (const q of satisfiable) {
                calc.unfilled.set(q.id, { qty: q.remaining, day: d });
                row.unfilledQty += q.remaining;
              }
            }
          }
        }
      }

      // 手順7：安全在庫（d ≥ T＋lead の日だけ）
      const eligibleAt = () => supplies.filter((s) => s.qty > 0 && !supplyRejections(s, d).length);
      if (d >= firstLead && item.safetyQty > 0) {
        const total = eligibleAt().reduce((a, s) => a + s.qty, 0);
        if (total < item.safetyQty) {
          const delta = item.safetyQty - total;
          row.safetyShortQty = delta;
          if (mode === 'normal') {
            if (caseToday) {
              const inc = item.lotStepQty > 0 ? ceilDiv(delta, item.lotStepQty) * item.lotStepQty : delta;
              caseToday.qty += inc; caseToday.supply.qty += inc; caseToday.safetyTopUp = true; row.newCaseQty += inc;
            } else {
              const spec = caseSpec(item, d);
              if (spec.error) calc.notes.push(`${d}：安全在庫の補充案を作れません（${spec.error}）`);
              else if (checkLotDates({ expiryDate: spec.expiry, madeOn: spec.produceDate, usableFrom: d }, d, 'plan').length) calc.notes.push(`${d}：安全在庫の補充案を作れません（使用可能日に期限切れ）`);
              else {
                const c = makeCase(d, spec, roundUpLot(item.lotMinQty, item.lotStepQty, delta), true);
                row.newCaseQty += c.qty;
              }
            }
          }
        }
        // 安全在庫に使った供給を記録（目標分を、前から残っている供給の順に数える）
        let left = item.safetyQty;
        for (const s of eligibleAt().sort(safetyCmp)) {
          if (left <= 0) break;
          const use = Math.min(s.qty, left);
          left -= use;
          calc.safetyUse.push({ day: d, supplyKey: s.key, supplyLabel: s.label, supplyKind: s.kind, qty: use });
          row.safetyUsed.push({ supplyLabel: s.kind === 'case' ? `製造日 ${s.madeOn}` : s.label, supplyKind: s.kind, qty: use });
        }
      }
      row.endingQty = eligibleAt().reduce((a, s) => a + s.qty, 0);
      calc.days.push(row);
    }
    return calc;
  }

  // ---------- 結果の組み立て用 ----------
  const toDemandResult = (calc: ItemCalc, q: DemandRec, reasons: UnmetReason[]): DemandResult => {
    const assigned = calc.assignments.filter((a) => a.demandId === q.id);
    const lastDay = assigned.reduce<string | null>((m, a) => (m === null || a.day > m ? a.day : m), null);
    const rejDay = calc.unfilled.get(q.id)?.day ?? calc.unsatisfiable.get(q.id)?.day ?? lastDay;
    const rejected = rejDay === null ? [] : calc.misfits.filter((m) => m.demandId === q.id && m.day === rejDay).map((m) => ({ supplyLabel: m.supplyLabel, qty: m.qty, day: m.day, why: m.why, expiry: m.expiry }));
    return {
      id: q.id, salesOrderLineId: q.sales?.salesOrderLineId, orderNo: q.orderNo, lineNo: q.lineNo, customerId: q.customerId, customerName: q.customerName,
      derived: q.kind === 'derived', derivedFrom: q.derivedFrom, shipDate: q.shipDate, judgeDate: q.judgeDate, qty: q.qty, assigned,
      satisfiedQty: assigned.reduce((a, r) => a + r.qty, 0),
      unsatisfiable: calc.unsatisfiable.get(q.id) ?? null, unfilled: calc.unfilled.get(q.id) ?? null,
      delayed: lastDay !== null && lastDay > q.shipDate ? { from: q.shipDate, to: lastDay } : null,
      reasons, rejected,
    };
  };

  // ---------- 詰め合わせ以外の品目 ----------
  const setItems = input.items.filter((i) => i.isSet && i.itemType === 'product').sort((a, b) => cmpStr(a.code, b.code));
  const productItems = input.items.filter((i) => i.itemType === 'product' && !i.isSet).sort((a, b) => cmpStr(a.code, b.code));
  const intermediateItems = input.items.filter((i) => i.itemType === 'intermediate').sort((a, b) => cmpStr(a.code, b.code));
  const setItemIds = new Set(setItems.map((i) => i.id));

  // ---------- 手順1-1：詰め合わせの仮計算（以後のやり直しでは作り直さない） ----------
  const tentCases: TentCase[] = [];
  /** 1-1 で需要に割り当てたセットの予定ロット（既存の指示・仮の案）。未充足の理由（手順4-7 (2)）の対象を決める */
  const provisionalAssign = new Map<string, string[]>();
  const setProvisional = (item: PlanItem): void => {
    const supplies = lotSupplies(item.id);
    for (const e of estimates) {
      if (e.itemId !== item.id) continue;
      const s = orderSupplyOf(e); // 構成品がそろうものとして未完了の数どおりに数える
      if (s) supplies.push(s);
    }
    const calc = calcItem(item, salesDemandRecs(item.id), supplies, 'normal');
    for (const a of calc.assignments) {
      if (!a.supplyKey.startsWith('order:') && !a.supplyKey.startsWith('case:')) continue;
      const l = provisionalAssign.get(a.demandId) ?? [];
      if (!l.includes(a.supplyKey)) l.push(a.supplyKey);
      provisionalAssign.set(a.demandId, l);
    }
    for (const c of calc.cases) {
      const assigned = calc.assignments.filter((a) => a.supplyKey === c.key)
        .map((a) => ({ day: a.day, demand: calc.demands.find((q) => q.id === a.demandId)! }))
        .sort((x, y) => cmpStr(x.day, y.day) || compareDemand({ ...x.demand, judgeDate: x.day }, { ...y.demand, judgeDate: y.day }));
      tentCases.push({
        key: c.key, itemId: item.id, plannedDate: c.plannedDate, qty: c.qty, versionId: c.versionId, versionNo: c.versionNo, lineId: item.defaultLineId,
        assigned, usedForSafety1: calc.safetyUse.some((u) => u.supplyKey === c.key), shrinks: [],
      });
    }
  };
  for (const it of setItems) setProvisional(it);

  // ---------- 1ラウンド（手順1-2 〜 4-6） ----------
  interface RoundResult {
    calcs: Map<number, ItemCalc>;
    setInfos: RoundSetInfo[];
    setCalcs: Map<number, ItemCalc>;
    derivedDemands: DemandRec[];
    changed: boolean;
  }

  const setLotsOf = (): SetLot[] => {
    const existing: SetLot[] = [];
    for (const e of estimates) {
      if (!setItemIds.has(e.itemId) || !e.counted) continue;
      existing.push({ key: `order:${e.orderId}`, itemId: e.itemId, kind: 'order', label: e.orderNo, p: e.produceDate, qty: e.remainingQty, version: e.versionId !== null ? versionById.get(e.versionId) ?? null : null, orderId: e.orderId, tie: e.orderNo });
    }
    existing.sort((a, b) => cmpStr(a.p, b.p) || cmpStr(a.tie, b.tie));
    const cases: SetLot[] = tentCases.filter((t) => t.qty > 0).map((t) => ({
      key: t.key, itemId: t.itemId, kind: 'case' as const, label: `仮の案 ${t.plannedDate}`, p: t.plannedDate, qty: t.qty, version: t.versionId !== null ? versionById.get(t.versionId) ?? null : null, tent: t, tie: t.key,
    }));
    const firstOf = (l: SetLot) => l.tent?.assigned[0] ?? null;
    cases.sort((a, b) => {
      if (a.p !== b.p) return cmpStr(a.p, b.p);
      const fa = firstOf(a), fb = firstOf(b);
      if (fa && fb) {
        const c = cmpStr(fa.day, fb.day) || compareDemand({ ...fa.demand, judgeDate: fa.day }, { ...fb.demand, judgeDate: fb.day });
        if (c) return c;
      } else if (fa || fb) return fa ? -1 : 1; // どの需要にも割り当てていない案は同じ p の最後
      return cmpStr(nameCode(a.itemId), nameCode(b.itemId));
    });
    return [...existing, ...cases];
  };
  const nameCode = (itemId: number) => itemById.get(itemId)?.code ?? '';

  const reservationsFor = (orderId: number, compId: number) => (input.reservations ?? []).filter((r) => r.orderId === orderId && r.componentItemId === compId);

  // N19 実ロットの保存期限やセット自身の上限を、構成品の期限とは断定しない。
  function expiryReason(m: Misfit, lot?: SetLot): UnmetReason {
    const days = lot && shelfDays(itemById.get(lot.itemId)!, lot.version);
    const component = lot && (days == null || (m.expiry !== null && m.expiry < addDays(lot.p, days)));
    const text = `${component ? '構成品' : '詰め合わせ'}の期限が足りない（${m.supplyLabel}、期限 ${m.expiry ?? 'なし'}）`;
    return { code: 'expiry_misfit', scope: 'current', supplyLabel: m.supplyLabel,
      expiry: m.expiry, demandId: m.demandId, qty: m.qty, text };
  }

  function runRound(): RoundResult {
    const pools = new Map<number, Supply[]>();
    const poolOf = (itemId: number) => {
      let p = pools.get(itemId);
      if (!p) { p = baseSupplies(itemId); pools.set(itemId, p); }
      return p;
    };
    const lots = setLotsOf();
    const derivedDemands: DemandRec[] = [];
    interface Dist { supply: Supply; qty: number }
    interface CompState { itemId: number; line: PlanBomLine; need: number; reserved: { expiry: string | null; qty: number }[]; reservedQty: number; dist: Dist[]; derived: DemandRec | null }
    const compStates = new Map<string, CompState[]>();

    // 手順4-1・4-2：構成品の仮配分と派生需要
    lots.forEach((lot, idx) => {
      const states: CompState[] = [];
      compStates.set(lot.key, states);
      if (!lot.version) return;
      for (const line of lot.version.lines) {
        const comp = itemById.get(line.componentItemId);
        if (!comp || comp.itemType !== 'product') continue;
        const needTotal = ceilDiv(lot.qty * line.qty, lot.version.baseOutputQty);
        // 自指示の投入予約のうち、p で投入の判定（状態・期限・使用可能日）を満たす分（上限は必要数）
        const reserved: { expiry: string | null; qty: number }[] = [];
        let reservedQty = 0;
        if (lot.orderId !== undefined) {
          const est = estimateByOrder.get(lot.orderId);
          if (est && est.kind !== 'reconfirm') {
            for (const r of reservationsFor(lot.orderId, comp.id)) {
              if (r.unusableReasons.length > 0 || checkLotDates(r, lot.p, 'consume').length) continue;
              const take = Math.min(r.qty, needTotal - reservedQty);
              if (take <= 0) break;
              reserved.push({ expiry: r.expiryDate, qty: take }); reservedQty += take;
            }
          }
        }
        let need = needTotal - reservedQty;
        const dist: Dist[] = [];
        const pool = poolOf(comp.id).filter((s) => s.qty > 0 && !supplyRejections(s, lot.p).length).sort(fefoCmp);
        for (const s of pool) {
          if (need <= 0) break;
          const take = Math.min(s.qty, need);
          s.qty -= take; need -= take;
          dist.push({ supply: s, qty: take });
        }
        let derived: DemandRec | null = null;
        if (need > 0) {
          derived = {
            id: `derived:${lot.key}:${comp.id}`, itemId: comp.id, orderNo: lot.label, lineNo: idx, kind: 'derived', shipDate: lot.p, judgeDate: lot.p,
            customerId: null, rule: { rule: 'none' }, qty: need, remaining: need, derivedFrom: lot.key, seq: idx,
          };
          derivedDemands.push(derived);
        }
        states.push({ itemId: comp.id, line, need: needTotal, reserved, reservedQty, dist, derived });
      }
    });

    // 手順1-3：製品の計算（構成品の派生需要を含む）
    const calcs = new Map<number, ItemCalc>();
    for (const item of productItems) {
      const demands = [...salesDemandRecs(item.id), ...derivedDemands.filter((d) => d.itemId === item.id)];
      const supplies = poolOf(item.id);
      if (demands.length === 0 && item.safetyQty <= 0 && estimates.every((e) => e.itemId !== item.id)) continue;
      calcs.set(item.id, calcItem(item, demands, supplies, 'normal'));
    }
    const supplyIndex = new Map<string, Supply>();
    for (const c of calcs.values()) for (const s of c.supplies) supplyIndex.set(s.key, s);

    // 手順4-3・4-4：成立数と期限
    const setInfos: RoundSetInfo[] = [];
    for (const lot of lots) {
      const item = itemById.get(lot.itemId)!;
      const states = compStates.get(lot.key) ?? [];
      const ver = lot.version;
      let formable = lot.qty;
      const shortages: UnmetReason[] = [];
      const components: SetLotResult['components'] = [];
      const usableByComp = new Map<number, { expiry: string | null; qty: number }[]>();
      for (const st of states) {
        const derivedAssigned = st.derived
          ? (calcs.get(st.itemId)?.assignments ?? []).filter((a) => a.demandId === st.derived!.id && a.day === lot.p)
          : [];
        const sources: { expiry: string | null; qty: number }[] = [
          ...st.reserved,
          ...st.dist.map((d) => ({ expiry: d.supply.expiry, qty: d.qty })),
          ...derivedAssigned.map((a) => ({ expiry: supplyIndex.get(a.supplyKey)?.expiry ?? null, qty: a.qty })),
        ];
        usableByComp.set(st.itemId, sources);
        const usable = sources.reduce((a, s) => a + s.qty, 0);
        const distQty = st.dist.reduce((a, d) => a + d.qty, 0);
        const dAssignedAll = st.derived ? (calcs.get(st.itemId)?.assignments ?? []).filter((a) => a.demandId === st.derived!.id) : [];
        components.push({ itemId: st.itemId, need: st.need, reserved: st.reservedQty, distributed: distQty, derivedAssigned: derivedAssigned.reduce((a, r) => a + r.qty, 0), derivedQty: st.derived?.qty ?? 0 });
        formable = Math.min(formable, Math.floor((usable * ver!.baseOutputQty) / st.line.qty));
        if (usable < st.need) {
          const short = st.need - usable;
          const allAssigned = st.derived !== null && dAssignedAll.reduce((a, r) => a + r.qty, 0) >= st.derived.qty;
          const from = allAssigned ? dAssignedAll.reduce<string>((m, r) => (r.day > m ? r.day : m), lot.p) : null;
          shortages.push({
            code: 'component_shortage', scope: 'current', componentItemId: st.itemId, qty: short, availableFrom: from,
            text: `構成品の不足：${nameOf(st.itemId)} ${fmtQty(st.itemId, short)}、${from ?? '期間内に見込みなし'}${from ? ' から' : ''}`,
          });
        }
      }
      formable = Math.max(0, Math.min(lot.qty, formable - (formable % item.qtyUnit)));
      // 期限：成立分に充てる構成品を期限の早い順に取り、最短を採る（4-4）
      let expiry: string | null = null;
      if (formable > 0 && ver) {
        for (const st of states) {
          let need = ceilDiv(formable * st.line.qty, ver.baseOutputQty);
          for (const s of [...(usableByComp.get(st.itemId) ?? [])].sort((a, b) => cmpExpiry(a.expiry, b.expiry))) {
            if (need <= 0) break;
            const take = Math.min(s.qty, need);
            need -= take;
            if (take > 0 && s.expiry !== null && (expiry === null || s.expiry < expiry)) expiry = s.expiry;
          }
        }
      }
      const days = shelfDays(item, ver);
      if (days !== null) { const own = addDays(lot.p, days); if (expiry === null || own < expiry) expiry = own; }
      setInfos.push({ lot, formable, expiry, usableFrom: addDays(lot.p, item.leadDays), shortages, components });
    }

    // 手順4-5：充足の確定（新しい案を作らない）
    const setCalcs = new Map<number, ItemCalc>();
    for (const item of setItems) {
      const supplies = lotSupplies(item.id);
      lots.forEach((lot, idx) => {
        if (lot.itemId !== item.id) return;
        const info = setInfos.find((i) => i.lot.key === lot.key)!;
        if (info.formable <= 0) return;
        supplies.push({ key: lot.key, itemId: item.id, kind: lot.kind === 'order' ? 'order' : 'case', label: lot.kind === 'order' ? lot.label : `仮の案`, qty: info.formable, expiry: info.expiry, madeOn: lot.p, usableFrom: info.usableFrom, tie: lot.kind === 'order' ? lot.label : pad(idx) });
      });
      setCalcs.set(item.id, calcItem(item, salesDemandRecs(item.id), supplies, 'confirm'));
    }

    // 手順4-6：仮の案の縮小・棄却
    let changed = false;
    for (const info of setInfos) {
      const t = info.lot.tent;
      if (!t) continue;
      const item = itemById.get(t.itemId)!;
      const calc = setCalcs.get(t.itemId)!;
      const used = calc.assignments.some((a) => a.supplyKey === t.key && a.qty > 0) || calc.safetyUse.some((u) => u.supplyKey === t.key && u.qty > 0);
      let cap = roundDownLot(item.lotMinQty, item.lotStepQty, info.formable);
      if (!used) cap = 0;
      if (cap >= t.qty) continue;
      const reasons: UnmetReason[] = [];
      for (const s of info.shortages) reasons.push({ ...s });
      for (const m of calc.misfits.filter((x) => x.supplyKey === t.key)) {
        reasons.push(expiryReason(m, info.lot));
      }
      const kind: ShrinkRecord['kind'] = cap === 0 ? 'discarded' : 'shrunk';
      if (reasons.length === 0) reasons.push({ code: 'unused_case', scope: 'current', text: '需要にも安全在庫にも使われない' });
      const rec: ShrinkRecord = {
        kind, removedQty: t.qty - cap, fromQty: t.qty, assemblyDate: t.plannedDate, usableFrom: info.usableFrom,
        reasons: reasons.map((r) => ({ ...r, scope: kind })), demandIds: t.assigned.map((a) => a.demand.id),
      };
      t.shrinks.push(rec);
      t.qty = cap;
      changed = true;
    }
    return { calcs, setInfos, setCalcs, derivedDemands, changed };
  }

  // 上限は下がる一方なので、やり直しは仮の案の数量の合計回以内で必ず終わる
  let round = runRound();
  let guard = tentCases.reduce((a, t) => a + t.qty, 0) + tentCases.length + 5;
  while (round.changed && guard-- > 0) round = runRound();

  // ---------- 最終の案・指示の一覧（中間品の需要に使う） ----------
  interface FinalOrder { itemId: number; p: string; qty: number; version: PlanBomVersion | null }
  const finalOrders: FinalOrder[] = [];
  for (const e of estimates) if (e.counted) finalOrders.push({ itemId: e.itemId, p: e.produceDate, qty: e.remainingQty, version: e.versionId !== null ? versionById.get(e.versionId) ?? null : null });

  const planCases: PlanCase[] = [];
  const itemPlans: ItemPlan[] = [];
  const delaysOf = (calc: ItemCalc, key: string) => {
    const out: PlanCase['delays'] = [];
    for (const a of calc.assignments.filter((x) => x.supplyKey === key)) {
      const q = calc.demands.find((d) => d.id === a.demandId)!;
      if (q.kind !== 'derived' && a.day > q.shipDate && !out.some((o) => o.from === q.shipDate && o.to === a.day && o.orderNo === q.orderNo)) out.push({ from: q.shipDate, to: a.day, orderNo: q.orderNo });
    }
    return out;
  };

  // 詰め合わせの結果
  const setLotResults: SetLotResult[] = [];
  for (const info of round.setInfos) {
    const calc = round.setCalcs.get(info.lot.itemId)!;
    const misfits = calc.misfits.filter((m) => m.supplyKey === info.lot.key).map((m) => {
      const q = calc.demands.find((d) => d.id === m.demandId)!;
      return { ...m, demandLabel: `${q.orderNo}-${q.lineNo} ${q.customerName ?? ''}`.trim() };
    });
    setLotResults.push({
      misfits,
      key: info.lot.key, kind: info.lot.kind, orderId: info.lot.orderId, label: info.lot.label, itemId: info.lot.itemId, assemblyDate: info.lot.p,
      qty: info.lot.qty, formable: info.formable, expiry: info.expiry, usableFrom: info.usableFrom, shortages: info.shortages, components: info.components,
    });
  }
  const projected = (r: UnmetReason, sh: ShrinkRecord): UnmetReason => {
    const prefix = sh.kind === 'shrunk' ? '縮小時の見込み：' : '棄却時の見込み：';
    const from = r.availableFrom ? `当時の見込みでは ${r.availableFrom} から` : '当時の見込みでは期間内に見込みなし';
    const text = r.code === 'component_shortage'
      ? `構成品の不足：${nameOf(r.componentItemId!)} ${fmtQty(r.componentItemId!, r.qty!)}（${from}。この分の構成品の案は作っていません）`
      : r.text;
    return { ...r, scope: sh.kind, text: prefix + text };
  };
  for (const item of setItems) {
    const calc = round.setCalcs.get(item.id);
    if (!calc) continue;
    if (calc.demands.length === 0 && item.safetyQty <= 0 && !round.setInfos.some((i) => i.lot.itemId === item.id)) continue; // 動きのない品目は出さない
    // 手順4-7：未充足の需要に付ける理由
    const demandResults = calc.demands.map((q) => {
      const reasons: UnmetReason[] = [];
      const u = calc.unfilled.get(q.id);
      if (u) {
        const mine = calc.misfits.filter((m) => m.demandId === q.id && m.day === u.day);
        for (const m of mine) reasons.push(expiryReason(m, round.setInfos.find(i => i.lot.key === m.supplyKey)?.lot));
        // (2) 1-1 で q に充てていたセットの予定ロット
        for (const key of [...(provisionalAssign.get(q.id) ?? [])].sort()) {
          const info = round.setInfos.find((i) => i.lot.key === key);
          const tent = tentCases.find((t) => t.key === key);
          if (info && info.lot.kind === 'order' && info.formable < info.lot.qty) for (const s of info.shortages) reasons.push(s);
          if (tent) for (const sh of tent.shrinks) {
            for (const r of sh.reasons) {
              if (r.code !== 'expiry_misfit' || r.demandId === q.id) reasons.push(projected(r, sh));
            }
          }
        }
        if (reasons.length === 0) reasons.push({ code: 'earlier_demand', scope: 'current', text: '使える詰め合わせは、並び順が先の需要に充てました' });
      }
      return toDemandResult(calc, q, reasons);
    });
    const safetyReasons: UnmetReason[] = [];
    for (const t of tentCases) {
      if (t.itemId !== item.id || t.assigned.length > 0) continue;
      for (const sh of t.shrinks) for (const r of sh.reasons) safetyReasons.push(projected(r, sh));
    }
    for (const c of tentCases.filter((t) => t.itemId === item.id && t.qty > 0)) {
      const row = calc.days.find((d) => d.date === addDays(c.plannedDate, item.leadDays));
      if (row) row.newCaseQty += c.qty;
    }
    itemPlans.push({ itemId: item.id, endDate: calc.endDate, days: calc.days, demands: demandResults, excludedLots: excludedLotsOf(item.id), notes: calc.notes, safetyReasons });
  }
  // 詰め合わせの案（縮小後の数量）
  for (const t of tentCases) {
    if (t.qty <= 0) continue;
    const item = itemById.get(t.itemId)!;
    const info = round.setInfos.find((i) => i.lot.key === t.key);
    const calc = round.setCalcs.get(t.itemId)!;
    const v = t.versionId !== null ? versionById.get(t.versionId) ?? null : null;
    const days = shelfDays(item, v);
    planCases.push({
      key: t.key, itemId: t.itemId, plannedDate: t.plannedDate, qty: t.qty, expiry: info?.expiry ?? (days === null ? null : addDays(t.plannedDate, days)),
      usableFrom: info?.usableFrom ?? addDays(t.plannedDate, item.leadDays), versionId: t.versionId, versionNo: t.versionNo, lineId: item.defaultLineId,
      delays: delaysOf(calc, t.key), formable: info?.formable ?? null, notes: info?.shortages.map((s) => s.text) ?? [],
      shrinks: t.shrinks.map(sh => ({ ...sh, reasons: sh.reasons.map(r => projected(r, sh)) })),
    });
    finalOrders.push({ itemId: t.itemId, p: t.plannedDate, qty: t.qty, version: v });
  }

  // 製品の結果
  for (const item of productItems) {
    const calc = round.calcs.get(item.id);
    if (!calc) continue;
    itemPlans.push({ itemId: item.id, endDate: calc.endDate, days: calc.days, demands: calc.demands.map((q) => toDemandResult(calc, q, [])), excludedLots: excludedLotsOf(item.id), notes: calc.notes, safetyReasons: [] });
    for (const c of calc.cases) {
      const v = c.versionId !== null ? versionById.get(c.versionId) ?? null : null;
      planCases.push({
        key: c.key, itemId: item.id, plannedDate: c.plannedDate, qty: c.qty, expiry: c.expiry, usableFrom: c.usableFrom, versionId: c.versionId, versionNo: c.versionNo,
        lineId: item.defaultLineId, delays: delaysOf(calc, c.key), formable: null, notes: [], shrinks: [],
      });
      finalOrders.push({ itemId: item.id, p: c.plannedDate, qty: c.qty, version: v });
    }
  }
  // 構成品の案には「セット指示の組み立て日に間に合わない」を添える（計画担当が組み立て日を変えるための情報）
  for (const c of planCases) {
    const calc = round.calcs.get(c.itemId);
    if (!calc) continue;
    for (const a of calc.assignments.filter((x) => x.supplyKey === c.key)) {
      const q = calc.demands.find((d) => d.id === a.demandId)!;
      if (q.kind === 'derived' && a.day > q.judgeDate) {
        const note = `セット指示 ${q.orderNo} の組み立て日 ${q.judgeDate} に間に合わない（使える日 ${a.day}）`;
        if (!c.notes.includes(note)) c.notes.push(note);
      }
    }
  }

  // ---------- 手順1-5：中間品（上位の計画から下位の需要が出るため最後） ----------
  // 新しい案・指示なしの展開順は有効版から決める。廃止版の逆向きの参照は現行の循環ではない。
  const parentsOf = (itemId: number) => new Set(input.versions.filter((v) => v.status === 'active' && v.lines.some((l) => l.componentItemId === itemId)).map((v) => v.productItemId));
  const interOrder: PlanItem[] = [];
  {
    const placed = new Set<number>();
    const visit = (it: PlanItem, stack: Set<number>) => {
      if (placed.has(it.id) || stack.has(it.id)) return;
      stack.add(it.id);
      for (const par of parentsOf(it.id)) {
        const pi = itemById.get(par);
        if (pi && pi.itemType === 'intermediate') visit(pi, stack);
      }
      stack.delete(it.id);
      placed.add(it.id);
      interOrder.push(it);
    };
    for (const it of intermediateItems) visit(it, new Set());
  }
  for (const item of interOrder) {
    const demands: DemandRec[] = [...salesDemandRecs(item.id)];
    let seq = 0;
    for (const fo of finalOrders) {
      if (!fo.version) continue;
      for (const line of fo.version.lines) {
        if (line.componentItemId !== item.id) continue;
        const qty = bomLineNeed(fo.qty, line, fo.version.baseOutputQty, 'intermediate'); // D-45：ロス率は消費量にだけ1回
        if (qty <= 0) continue;
        demands.push({
          id: `derived:int:${item.id}:${fo.itemId}:${fo.p}:${seq}`, itemId: item.id, orderNo: `${nameOf(fo.itemId)} ${fo.p}`, lineNo: seq, kind: 'derived', shipDate: fo.p, judgeDate: fo.p,
          customerId: null, rule: { rule: 'none' }, qty, remaining: qty, derivedFrom: `${fo.itemId}:${fo.p}`, seq: seq++,
        });
      }
    }
    if (demands.length === 0 && item.safetyQty <= 0 && estimates.every((e) => e.itemId !== item.id)) continue;
    const calc = calcItem(item, demands, baseSupplies(item.id), 'normal');
    itemPlans.push({ itemId: item.id, endDate: calc.endDate, days: calc.days, demands: calc.demands.map((q) => toDemandResult(calc, q, [])), excludedLots: excludedLotsOf(item.id), notes: calc.notes, safetyReasons: [] });
    for (const c of calc.cases) {
      const v = c.versionId !== null ? versionById.get(c.versionId) ?? null : null;
      planCases.push({
        key: c.key, itemId: item.id, plannedDate: c.plannedDate, qty: c.qty, expiry: c.expiry, usableFrom: c.usableFrom, versionId: c.versionId, versionNo: c.versionNo,
        lineId: item.defaultLineId, delays: delaysOf(calc, c.key), formable: null, notes: [], shrinks: [],
      });
      finalOrders.push({ itemId: item.id, p: c.plannedDate, qty: c.qty, version: v });
    }
  }

  planCases.sort((a, b) => cmpStr(a.plannedDate, b.plannedDate) || cmpStr(nameCode(a.itemId), nameCode(b.itemId)));
  itemPlans.sort((a, b) => cmpStr(nameCode(a.itemId), nameCode(b.itemId)));
  return {
    businessDate: T, endDate: E, items: itemPlans, cases: planCases, orderEstimates: estimates, setLots: setLotResults,
    tentativeCases: tentCases.map((t) => ({ key: t.key, itemId: t.itemId, plannedDate: t.plannedDate, qty: t.qty, shrinks: t.shrinks, demandIds: t.assigned.map((a) => a.demand.id) })),
  };
}
