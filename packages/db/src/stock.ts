// 在庫の受払と残高の更新（D-01、D-24）。受払・引当明細・投入予約の登録と同一DBトランザクション内で、残高を一緒に更新する。
// 判定の中身（利用可能数・不変条件・再計算）は domain の関数を使う。ここは DB への書き込みだけ。
import { and, eq, sql } from 'drizzle-orm';
import { balanceViolations, diffBalances, recomputeBalances, type BalanceDiff, type BalanceRow } from '@koume/domain';
import type { Db } from './client';
import * as s from './schema';
import { nowIso } from './schema';
import { writeAudit } from './audit';

/** db.transaction の中の tx も、Db 本体も受け付ける */
export type DbLike = Db | Parameters<Parameters<Db['transaction']>[0]>[0];

/** 在庫の更新が不変条件（実在庫 ≥ 引当＋投入予約 ≥ 0）に反する。呼び出し側のトランザクションごと取り消す */
export class StockError extends Error {
  constructor(public code: 'negative' | 'over_reserved' | 'not_found', message: string) {
    super(message);
    this.name = 'StockError';
  }
}

type TxType = (typeof s.inventory_transactions.$inferInsert)['tx_type'];

export interface PostTxInput {
  tx_type: TxType;
  lot_id: number;
  location_id: number;
  /** 符号付き（入庫＋／出庫−）。基準単位の1/1000 */
  qty: number;
  user_id?: number | null;
  occurred_at?: string;
  ref_type?: string | null;
  ref_id?: number | null;
  input_qty?: number | null;
  input_unit_id?: number | null;
  reason?: string | null;
}

function ensureBalance(db: DbLike, lotId: number, locationId: number) {
  const ex = db.select().from(s.inventory_balances).where(and(eq(s.inventory_balances.lot_id, lotId), eq(s.inventory_balances.location_id, locationId))).get();
  if (ex) return ex;
  return db.insert(s.inventory_balances).values({ lot_id: lotId, location_id: locationId, qty: 0, allocated_qty: 0, reserved_qty: 0 }).returning().get();
}

function toRow(b: typeof s.inventory_balances.$inferSelect): BalanceRow {
  return { lotId: b.lot_id, locationId: b.location_id, qty: b.qty, allocatedQty: b.allocated_qty, reservedQty: b.reserved_qty };
}

/** 残高を差分で更新する。更新後が不変条件に反すれば StockError（何も書かない） */
export function applyBalanceDelta(
  db: DbLike, lotId: number, locationId: number, delta: { qty?: number; allocated?: number; reserved?: number }, userId?: number | null,
): BalanceRow {
  const b = ensureBalance(db, lotId, locationId);
  const next: BalanceRow = {
    lotId, locationId, qty: b.qty + (delta.qty ?? 0), allocatedQty: b.allocated_qty + (delta.allocated ?? 0), reservedQty: b.reserved_qty + (delta.reserved ?? 0),
  };
  const v = balanceViolations(next);
  if (v.length) throw new StockError(next.qty < 0 ? 'negative' : 'over_reserved', v.join('。'));
  db.update(s.inventory_balances).set({ qty: next.qty, allocated_qty: next.allocatedQty, reserved_qty: next.reservedQty, updated_by: userId ?? null })
    .where(eq(s.inventory_balances.id, b.id)).run();
  return next;
}

/** 受払を1件記録し、同じ呼び出しの中で実在庫の残高を更新する（受払が正、残高は派生：D-01）。作った受払のIDを返す */
export function postStockTx(db: DbLike, p: PostTxInput): number {
  // 単独ではトランザクション、入荷・移動の処理内ではセーブポイントになる。
  return db.transaction((tx) => {
    applyBalanceDelta(tx, p.lot_id, p.location_id, { qty: p.qty }, p.user_id);
    return tx.insert(s.inventory_transactions).values({
      occurred_at: p.occurred_at ?? nowIso(), tx_type: p.tx_type, lot_id: p.lot_id, location_id: p.location_id, qty: p.qty,
      ref_type: p.ref_type ?? null, ref_id: p.ref_id ?? null, input_qty: p.input_qty ?? null, input_unit_id: p.input_unit_id ?? null,
      reason: p.reason ?? null, user_id: p.user_id ?? null, created_by: p.user_id ?? null, updated_by: p.user_id ?? null,
    }).returning({ id: s.inventory_transactions.id }).get().id;
  });
}

/** 引当・投入予約の増減（H01・T03が使う）。受払は作らない */
export function reserveStock(db: DbLike, lotId: number, locationId: number, kind: 'allocated' | 'reserved', delta: number, userId?: number | null): BalanceRow {
  return applyBalanceDelta(db, lotId, locationId, kind === 'allocated' ? { allocated: delta } : { reserved: delta }, userId);
}

// ---------- 履歴からの再計算（D-01） ----------

/** 受払履歴・引当明細・投入予約から残高を求め直す（保存した残高は見ない） */
export function recomputeBalancesFromHistory(db: DbLike): BalanceRow[] {
  const txs = db.select({ lotId: s.inventory_transactions.lot_id, locationId: s.inventory_transactions.location_id, qty: sql<number>`sum(${s.inventory_transactions.qty})` })
    .from(s.inventory_transactions).groupBy(s.inventory_transactions.lot_id, s.inventory_transactions.location_id).all();
  const alloc = db.select({ lotId: s.shipment_lines.lot_id, locationId: s.shipment_lines.location_id, qty: sql<number>`sum(${s.shipment_lines.qty})` })
    .from(s.shipment_lines).where(eq(s.shipment_lines.status, 'allocated')).groupBy(s.shipment_lines.lot_id, s.shipment_lines.location_id).all();
  const resv = db.select({ lotId: s.production_consumptions.lot_id, locationId: s.production_consumptions.location_id, qty: sql<number>`sum(${s.production_consumptions.qty})` })
    .from(s.production_consumptions).where(eq(s.production_consumptions.status, 'reserved')).groupBy(s.production_consumptions.lot_id, s.production_consumptions.location_id).all();
  return recomputeBalances(txs, alloc, resv);
}

/** 保存した残高と、履歴からの再計算結果の食い違い（空なら一致） */
export function verifyBalances(db: DbLike): BalanceDiff[] {
  const stored = db.select().from(s.inventory_balances).all().map(toRow);
  return diffBalances(stored, recomputeBalancesFromHistory(db));
}

/** 残高を再計算結果に合わせて直す。直した行の数を返す。再計算結果が不変条件に反する場合は StockError（データ自体の異常） */
export function rebuildBalances(db: DbLike, userId?: number | null): { fixed: number; diffs: BalanceDiff[] } {
  const diffs = verifyBalances(db);
  for (const d of diffs) {
    const e = d.expected ?? { lotId: d.lotId, locationId: d.locationId, qty: 0, allocatedQty: 0, reservedQty: 0 };
    const v = balanceViolations(e);
    if (v.length) throw new StockError('over_reserved', `ロット${d.lotId}・場所${d.locationId}：${v.join('。')}（履歴の側に異常があります）`);
  }
  for (const d of diffs) {
    const e = d.expected ?? { lotId: d.lotId, locationId: d.locationId, qty: 0, allocatedQty: 0, reservedQty: 0 };
    const b = ensureBalance(db, d.lotId, d.locationId);
    // 3列を1回の UPDATE で書く（途中の状態でCHECK制約に触れない）
    db.update(s.inventory_balances).set({ qty: e.qty, allocated_qty: e.allocatedQty, reserved_qty: e.reservedQty, updated_by: userId ?? null })
      .where(eq(s.inventory_balances.id, b.id)).run();
  }
  return { fixed: diffs.length, diffs };
}

/** ロット全体の実在庫（全保管場所の合計） */
export function lotTotalQty(db: DbLike, lotId: number): number {
  return db.select({ q: sql<number>`coalesce(sum(${s.inventory_balances.qty}), 0)` }).from(s.inventory_balances).where(eq(s.inventory_balances.lot_id, lotId)).get()!.q;
}

// ---------- 保留・保留解除（D-21 保留時の連動） ----------

export interface HoldResult {
  released_allocations: number;
  released_reservations: number;
  /** 要再引当になった受注明細 */
  order_lines: { id: number; order_no: string; line_no: number }[];
}

/**
 * ロットを保留にする。同じトランザクションで、①そのロットの allocated の出荷明細を released（release_reason＝hold）にして受注明細を要再引当にし、
 * ②reserved の投入を released にし、③残高の引当・投入予約を減らす。呼び出し側が db.transaction の中で呼ぶこと。
 */
export function holdLot(db: DbLike, lotId: number, userId: number, reason: string): HoldResult {
  const lot = db.select().from(s.lots).where(eq(s.lots.id, lotId)).get();
  if (!lot) throw new StockError('not_found', 'ロットが見つかりません');
  const now = nowIso();
  const allocs = db.select().from(s.shipment_lines).where(and(eq(s.shipment_lines.lot_id, lotId), eq(s.shipment_lines.status, 'allocated'))).all();
  const resvs = db.select().from(s.production_consumptions).where(and(eq(s.production_consumptions.lot_id, lotId), eq(s.production_consumptions.status, 'reserved'))).all();
  const orderLines: HoldResult['order_lines'] = [];
  for (const a of allocs) {
    db.update(s.shipment_lines).set({ status: 'released', release_reason: 'hold', updated_by: userId }).where(eq(s.shipment_lines.id, a.id)).run();
    applyBalanceDelta(db, a.lot_id, a.location_id, { allocated: -a.qty }, userId);
    db.update(s.sales_order_lines).set({ needs_reallocation: true, updated_by: userId }).where(eq(s.sales_order_lines.id, a.sales_order_line_id)).run();
    if (!orderLines.some((x) => x.id === a.sales_order_line_id)) {
      const ol = db.select({ id: s.sales_order_lines.id, line_no: s.sales_order_lines.line_no, order_no: s.sales_orders.order_no })
        .from(s.sales_order_lines).innerJoin(s.sales_orders, eq(s.sales_orders.id, s.sales_order_lines.sales_order_id))
        .where(eq(s.sales_order_lines.id, a.sales_order_line_id)).get();
      if (ol) orderLines.push(ol);
    }
  }
  for (const r of resvs) {
    db.update(s.production_consumptions).set({ status: 'released', updated_by: userId }).where(eq(s.production_consumptions.id, r.id)).run();
    applyBalanceDelta(db, r.lot_id, r.location_id, { reserved: -r.qty }, userId);
  }
  db.update(s.lots).set({ status: 'hold', hold_reason: reason, held_by: userId, held_at: now, updated_by: userId }).where(eq(s.lots.id, lotId)).run();
  const result: HoldResult = { released_allocations: allocs.length, released_reservations: resvs.length, order_lines: orderLines };
  writeAudit(db, {
    user_id: userId, action: 'hold', entity: 'lots', entity_id: lotId, reason,
    before: { status: lot.status }, after: { status: 'hold', ...result },
  });
  return result;
}

/** 保留を解除する。引当・投入予約は自動では戻さない（H01で再引当：D-21） */
export function releaseLotHold(db: DbLike, lotId: number, userId: number, reason: string): void {
  const lot = db.select().from(s.lots).where(eq(s.lots.id, lotId)).get();
  if (!lot) throw new StockError('not_found', 'ロットが見つかりません');
  db.update(s.lots).set({ status: 'available', hold_reason: null, held_by: null, held_at: null, updated_by: userId }).where(eq(s.lots.id, lotId)).run();
  writeAudit(db, {
    user_id: userId, action: 'release', entity: 'lots', entity_id: lotId, reason,
    before: { status: lot.status, hold_reason: lot.hold_reason, held_by: lot.held_by, held_at: lot.held_at }, after: { status: 'available' },
  });
}
