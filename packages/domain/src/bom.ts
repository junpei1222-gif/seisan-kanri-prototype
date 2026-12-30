// 配合の版管理（D-07、D-22）：版の選択、有効化時の検査、適用終了日・廃止の検査、前版との差分。
import { addDays } from './dates';

export type BomStatus = 'draft' | 'active' | 'retired';

export interface BomVersionLite {
  id: number;
  productItemId: number;
  versionNo: number;
  status: BomStatus;
  effectiveFrom: string | null;
  /** NULL＝無期限 */
  effectiveTo: string | null;
}

export class BomOverlapError extends Error {
  constructor(public productItemId: number, public date: string, public versionIds: number[]) {
    super(`適用期間が重なる有効版があります（品目 ${productItemId}、${date}）`);
    this.name = 'BomOverlapError';
  }
}

/** 製造予定日で版を選ぶ：status＝active かつ effective_from ≤ 日付 ≤ effective_to（NULLは無期限）。なければ null */
export function selectBomVersion<T extends BomVersionLite>(versions: T[], productItemId: number, date: string): T | null {
  const hits = versions.filter(
    (v) => v.productItemId === productItemId && v.status === 'active' && v.effectiveFrom !== null && v.effectiveFrom <= date && (v.effectiveTo === null || date <= v.effectiveTo),
  );
  if (hits.length === 0) return null;
  if (hits.length > 1) throw new BomOverlapError(productItemId, date, hits.map((h) => h.id));
  return hits[0]!;
}

// ---- 前版との差分 ----

export interface BomLineLite {
  componentItemId: number;
  /** 基準出来高あたりの数量（基準単位の1/1000） */
  qty: number;
  lossRatePermille: number;
}
export interface BomContentLite {
  baseOutputQty: number;
  shelfLifeDays: number | null;
  lines: BomLineLite[];
}
export type BomDiffKind = 'added' | 'removed' | 'changed' | 'unchanged';
export interface BomLineDiff {
  kind: BomDiffKind;
  componentItemId: number;
  before: BomLineLite | null;
  after: BomLineLite | null;
}
export interface BomDiff {
  lines: BomLineDiff[];
  baseOutputChanged: boolean;
  shelfLifeChanged: boolean;
}

/** 数量は基準出来高が違っても比べられるよう、交差乗算で等しさを判定する（表示は元の値） */
export function diffBom(before: BomContentLite, after: BomContentLite): BomDiff {
  const b = new Map(before.lines.map((l) => [l.componentItemId, l]));
  const a = new Map(after.lines.map((l) => [l.componentItemId, l]));
  const ids = [...new Set([...b.keys(), ...a.keys()])];
  const lines: BomLineDiff[] = ids.map((id) => {
    const bl = b.get(id) ?? null;
    const al = a.get(id) ?? null;
    let kind: BomDiffKind;
    if (!bl) kind = 'added';
    else if (!al) kind = 'removed';
    else {
      const sameQty = BigInt(bl.qty) * BigInt(after.baseOutputQty) === BigInt(al.qty) * BigInt(before.baseOutputQty);
      kind = sameQty && bl.lossRatePermille === al.lossRatePermille ? 'unchanged' : 'changed';
    }
    return { kind, componentItemId: id, before: bl, after: al };
  });
  const order: Record<BomDiffKind, number> = { changed: 0, added: 1, removed: 2, unchanged: 3 };
  lines.sort((x, y) => order[x.kind] - order[y.kind] || x.componentItemId - y.componentItemId);
  return {
    lines,
    baseOutputChanged: before.baseOutputQty !== after.baseOutputQty,
    shelfLifeChanged: before.shelfLifeDays !== after.shelfLifeDays,
  };
}

// ---- 有効化時の検査 ----

export type OrderStatus = 'planned' | 'released' | 'in_progress' | 'completed' | 'cancelled';
export interface OrderRef {
  id: number;
  orderNo: string;
  itemId: number;
  bomVersionId: number | null;
  plannedDate: string;
  status: OrderStatus;
}

export interface ItemLite {
  id: number;
  code: string;
  name: string;
  itemType: 'product' | 'intermediate' | 'material' | 'packaging';
  isSet: boolean;
}

export type ActivationIssueCode =
  | 'start_before_business_date'
  | 'no_lines'
  | 'not_draft'
  | 'set_in_set'
  | 'product_in_non_set'
  | 'self_reference'
  | 'cycle'
  | 'unit_not_convertible'
  | 'start_not_after_existing'
  | 'orders_block';

export interface ActivationIssue {
  code: ActivationIssueCode;
  message: string;
  /** 関係する品目・指示（画面で一覧表示する） */
  itemIds?: number[];
  orders?: OrderRef[];
}

export interface ActivationInput {
  version: BomVersionLite;
  product: ItemLite;
  lines: { componentItemId: number; convertible: boolean }[];
  items: Map<number, ItemLite>;
  /** 同じ製品の他の版 */
  otherVersions: BomVersionLite[];
  /** 品目の「有効版（active）」の明細品目ID（中間品・構成製品をたどるため）。複数の有効版があれば和集合 */
  getActiveComponentIds(itemId: number): number[];
  /** この製品の指示（取消を含んでよい） */
  orders: OrderRef[];
  newEffectiveFrom: string;
  businessDate: string;
}

export interface ActivationPlan {
  /** 旧版の適用終了日を新版の開始日の前日にする */
  truncations: { versionId: number; newEffectiveTo: string }[];
  /** 開始日以降の案（status＝planned）で版を選び直す対象 */
  reselectOrderIds: number[];
}

export interface ActivationResult {
  ok: boolean;
  issues: ActivationIssue[];
  plan: ActivationPlan;
}

const LOCKING: OrderStatus[] = ['released', 'in_progress', 'completed'];

export function checkActivation(inp: ActivationInput): ActivationResult {
  const issues: ActivationIssue[] = [];
  const { version, product, newEffectiveFrom } = inp;

  if (version.status !== 'draft') issues.push({ code: 'not_draft', message: '下書きの版だけ有効化できます' });
  if (newEffectiveFrom < inp.businessDate)
    issues.push({ code: 'start_before_business_date', message: `適用開始日は業務日付（${inp.businessDate}）以降にしてください` });
  if (inp.lines.length === 0) issues.push({ code: 'no_lines', message: '明細がありません' });

  // 詰め合わせの段数・製品の混入（D-22）
  for (const l of inp.lines) {
    const c = inp.items.get(l.componentItemId);
    if (!c) continue;
    if (l.componentItemId === product.id)
      issues.push({ code: 'self_reference', message: `${c.name} は自分自身を構成に含められません`, itemIds: [c.id] });
    else if (c.isSet)
      issues.push({ code: 'set_in_set', message: `${c.name} は詰め合わせです。詰め合わせの中に詰め合わせは入れられません（1段まで：D-22）`, itemIds: [c.id] });
    else if (c.itemType === 'product' && !product.isSet)
      issues.push({ code: 'product_in_non_set', message: `${c.name} は製品です。製品を構成に入れられるのは詰め合わせだけです（D-22）`, itemIds: [c.id] });
    if (!l.convertible)
      issues.push({ code: 'unit_not_convertible', message: `${c.name} の明細の単位が基準単位へ正確に換算できません（概算は使用不可）`, itemIds: [c.id] });
  }

  // 循環参照：中間品・構成製品の有効版をたどって自分に戻らないか
  const cyc = findCycle(product.id, inp.lines.map((l) => l.componentItemId), inp.getActiveComponentIds);
  if (cyc) {
    const names = cyc.map((id) => inp.items.get(id)?.name ?? String(id));
    issues.push({ code: 'cycle', message: `循環参照があります：${names.join(' → ')}`, itemIds: cyc });
  }

  // 他の有効版との関係
  const truncations: ActivationPlan['truncations'] = [];
  const oldIds = new Set(inp.otherVersions.filter(o => o.productItemId === product.id && o.status !== 'draft').map(o => o.id));
  for (const o of inp.otherVersions) {
    if (o.status !== 'active' || o.effectiveFrom === null) continue;
    if (o.effectiveFrom >= newEffectiveFrom) {
      issues.push({ code: 'start_not_after_existing', message: `第${o.versionNo}版（有効：${o.effectiveFrom}〜）の開始日より後の日付にしてください` });
    } else if (o.effectiveTo === null || o.effectiveTo >= newEffectiveFrom) {
      truncations.push({ versionId: o.id, newEffectiveTo: addDays(newEffectiveFrom, -1) });
    }
  }

  // 旧版を固定した指示（確定済み・製造中・完了）で製造予定日が新版の開始日以降のものがあれば止める（D-07）
  const blocking = inp.orders.filter(
    (o) => o.bomVersionId !== null && oldIds.has(o.bomVersionId) && LOCKING.includes(o.status) && o.plannedDate >= newEffectiveFrom,
  );
  if (blocking.length)
    issues.push({
      code: 'orders_block',
      message: `旧版を固定した指示が ${blocking.length} 件あります。確定解除してから有効化してください（製造中・完了の指示は開始日を後ろにずらします）`,
      orders: blocking,
    });

  const reselectOrderIds = inp.orders.filter((o) => o.status === 'planned' && o.plannedDate >= newEffectiveFrom).map((o) => o.id);
  return { ok: issues.length === 0, issues, plan: { truncations, reselectOrderIds } };
}

/** rootId から start 群をたどり、rootId に戻る経路（または途中で閉じる輪）を返す。なければ null */
export function findCycle(rootId: number, startIds: number[], getComponentIds: (itemId: number) => number[]): number[] | null {
  const visit = (id: number, path: number[]): number[] | null => {
    if (id === rootId) return [...path, id];
    if (path.includes(id)) return null; // 別の輪は対象外（有効版どうしで有効化時に検査済み）
    for (const c of getComponentIds(id)) {
      const r = visit(c, [...path, id]);
      if (r) return r;
    }
    return null;
  };
  for (const s of startIds) {
    if (s === rootId) continue; // 自己参照は別の検査
    const r = visit(s, [rootId]);
    if (r) return r;
  }
  return null;
}

// ---- 適用終了日の変更・廃止 ----

export interface SimpleIssue { message: string; orders?: OrderRef[] }

export function checkEndDateChange(args: {
  version: BomVersionLite;
  newEffectiveTo: string | null;
  /** 同じ製品の他の版 */
  otherVersions: BomVersionLite[];
  /** この版を固定している指示 */
  orders: OrderRef[];
}): SimpleIssue[] {
  const { version, newEffectiveTo } = args;
  const issues: SimpleIssue[] = [];
  if (version.status !== 'active') return [{ message: '有効な版だけ適用終了日を変更できます' }];
  if (newEffectiveTo !== null && version.effectiveFrom !== null && newEffectiveTo < version.effectiveFrom)
    issues.push({ message: '適用終了日は適用開始日以降にしてください' });
  const blocking = args.orders.filter(
    (o) => o.bomVersionId === version.id && LOCKING.includes(o.status) && (newEffectiveTo !== null && o.plannedDate > newEffectiveTo),
  );
  if (blocking.length)
    issues.push({ message: `この版を固定した指示のうち、製造予定日が新しい終了日より後のものが ${blocking.length} 件あります（確定解除が必要です）`, orders: blocking });
  // 次の有効版との重なり
  for (const o of args.otherVersions) {
    if (o.status !== 'active' || o.effectiveFrom === null || version.effectiveFrom === null) continue;
    if (o.effectiveFrom > version.effectiveFrom && (newEffectiveTo === null || newEffectiveTo >= o.effectiveFrom))
      issues.push({ message: `第${o.versionNo}版（${o.effectiveFrom}〜）と適用期間が重なります` });
  }
  return issues;
}

export function checkRetire(args: { version: BomVersionLite; orders: OrderRef[] }): SimpleIssue[] {
  if (args.version.status !== 'active') return [{ message: '有効な版だけ廃止できます' }];
  const open = args.orders.filter((o) => o.bomVersionId === args.version.id && (o.status === 'released' || o.status === 'in_progress'));
  if (open.length) return [{ message: `この版を固定した確定済み・製造中の指示が ${open.length} 件あります。先に確定解除・終了してください`, orders: open }];
  return [];
}

/** 有効化済み・廃止済みの版は内容を編集できない（D-07） */
export function isEditable(status: BomStatus): boolean {
  return status === 'draft';
}

// ---- 配合明細1行の所要量（D-45：ロス率の適用範囲） ----

/**
 * 親の製造量 `parentQty`（基準単位）に対する、配合明細1行の構成品の量。端数は切り上げる。
 * ロス率は原材料・資材・中間品の消費量にだけ、明細1行につき1回だけかける。製品（詰め合わせの構成製品）の個数にはかけない
 * （P01の構成個数＝ロスを含まない製造個数。P02の「計画の需要へ」も同じ個数：D-45）。
 * P01の中間品の需要とP02の所要量はこの関数を共通に使う。
 */
export function bomLineNeed(parentQty: number, line: BomLineLite, baseOutputQty: number, componentType: 'product' | 'intermediate' | 'material' | 'packaging'): number {
  const base = Math.ceil((parentQty * line.qty) / baseOutputQty);
  if (componentType === 'product') return base;
  return Math.ceil((base * (1000 + line.lossRatePermille)) / 1000);
}
