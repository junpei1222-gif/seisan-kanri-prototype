// S02 ダッシュボード（3.2）：今日やるべきことと注意点。判定は各画面と同じ関数（原材料不足＝P02、差異＝A01、切替＝T01）を呼び、数え方を二重に持たない。
import { and, eq, gt, inArray, lt, ne, or, sql } from 'drizzle-orm';
import { schema, type Db } from '@koume/db';
import { addDays, requirementCells, isDraftStale, type RequirementRow } from '@koume/domain';
import { buildRequirements } from './plan-service';
import { floorBoard } from './production-service';
import { a01Variance } from './variance-service';
import { allocationState } from './routes/orders';

type Row = Record<string, unknown>;

/** 本日の製造指示（ライン別・進捗）：確定済み・製造中で、今日が予定日または製造中のもの。予定日超過は別カード */
function todayOrders(db: Db, T: string) {
  const lines = db.select().from(schema.production_lines).where(eq(schema.production_lines.is_active, true)).orderBy(schema.production_lines.code).all();
  const out: Row[] = [];
  for (const l of lines) {
    const cards = floorBoard(db, l.id, T).cards.filter((c) => c.kind === 'today' || c.kind === 'in_progress');
    out.push({
      line_id: l.id, line_name: l.name,
      orders: cards.map((c) => ({
        order_id: c.order_id, order_no: c.order_no, item_name: c.item_name, unit_name: c.unit_name, planned_qty: c.planned_qty, registered_qty: c.registered_qty, status: c.status,
        planned_date: c.planned_date, kind: c.kind, blocked_reason: c.blocked_reason, changeover_required: c.changeover?.required ?? false, changeover_state: c.changeover?.state ?? null,
      })),
    });
  }
  return out;
}

/** 本日・翌日の出荷予定と引当状況（要再引当を強調）。明後日以降の要再引当も別に返す（3.7 I02） */
function shippingAlerts(db: Db, T: string) {
  const dates = [T, addDays(T, 1)];
  const rows = db.select({ l: schema.sales_order_lines, o: schema.sales_orders, item: schema.items, unit: schema.units, cu: schema.customers }).from(schema.sales_order_lines)
    .innerJoin(schema.sales_orders, eq(schema.sales_orders.id, schema.sales_order_lines.sales_order_id))
    .innerJoin(schema.items, eq(schema.items.id, schema.sales_order_lines.item_id)).innerJoin(schema.units, eq(schema.units.id, schema.items.base_unit_id))
    .innerJoin(schema.customers, eq(schema.customers.id, schema.sales_orders.customer_id))
    .where(and(or(inArray(schema.sales_orders.ship_date, dates), and(gt(schema.sales_orders.ship_date, dates[1]!), eq(schema.sales_order_lines.needs_reallocation, true))), inArray(schema.sales_orders.status, ['confirmed', 'partially_shipped']), ne(schema.sales_order_lines.status, 'cancelled'))).all();
  const alloc = new Map<number, number>();
  const active = db.select().from(schema.shipment_lines).where(eq(schema.shipment_lines.status, 'allocated')).all();
  for (const a of active) alloc.set(a.sales_order_line_id, (alloc.get(a.sales_order_line_id) ?? 0) + a.qty);
  return rows.map((x) => {
    const allocated = alloc.get(x.l.id) ?? 0;
    return {
      sales_order_line_id: x.l.id, order_no: x.o.order_no, line_no: x.l.line_no, customer_name: x.cu.name, item_name: x.item.name, unit_name: x.unit.name, ship_date: x.o.ship_date,
      qty: x.l.qty, shipped_qty: x.l.shipped_qty, allocated_qty: allocated, needs_reallocation: x.l.needs_reallocation, state: allocationState(x.l, allocated),
    };
  }).sort((a, b) => a.ship_date.localeCompare(b.ship_date) || Number(b.needs_reallocation) - Number(a.needs_reallocation) || a.order_no.localeCompare(b.order_no) || a.line_no - b.line_no);
}

/** 原材料不足：今日から7日間の計画（P02と同じ計算）で不足がある原材料・資材 */
function materialShortages(db: Db, T: string) {
  const r = buildRequirements(db, T, T, addDays(T, 6), null);
  return (r.rows as (RequirementRow & { code: string; name: string; unit_name: string })[])
    .map((row) => ({ row, cells: requirementCells(row) }))
    .filter((x) => x.cells.shortageQty !== null && x.cells.shortageQty > 0)
    .map((x) => ({ item_id: x.row.itemId, code: x.row.code, name: x.row.name, unit_name: x.row.unit_name, required_qty: x.cells.requiredQty, stock_qty: x.cells.stockQty, shortage_qty: x.cells.shortageQty }));
}

export function dashboardExtras(db: Db, T: string, rangeDays = 7) {
  // 日をまたいだ製造実績の下書き（D-13）：作成した業務日付が今日より前
  const drafts = db.select({ r: schema.production_results, o: schema.production_orders, item: schema.items }).from(schema.production_results)
    .innerJoin(schema.production_orders, eq(schema.production_orders.id, schema.production_results.production_order_id))
    .innerJoin(schema.items, eq(schema.items.id, schema.production_orders.item_id))
    .where(eq(schema.production_results.status, 'draft')).all()
    .filter((x) => isDraftStale(x.r.business_date, T))
    .map((x) => ({ result_id: x.r.id, order_id: x.o.id, order_no: x.o.order_no, item_name: x.item.name, business_date: x.r.business_date }));
  // 予定日超過の指示：製造予定日を過ぎた未開始の確定済み指示（計画担当が日付を直して確定し直す：D-13）
  const overdue = db.select({ o: schema.production_orders, item: schema.items }).from(schema.production_orders)
    .innerJoin(schema.items, eq(schema.items.id, schema.production_orders.item_id))
    .where(and(eq(schema.production_orders.status, 'released'), lt(schema.production_orders.planned_date, T))).all()
    .map((x) => ({ order_id: x.o.id, order_no: x.o.order_no, item_name: x.item.name, planned_date: x.o.planned_date, planned_qty: x.o.planned_qty }));
  // 出荷日を過ぎた未出荷の受注（明細に未出荷数が残るもの）
  const lateShip = db.select({ l: schema.sales_order_lines, o: schema.sales_orders, item: schema.items, cu: schema.customers }).from(schema.sales_order_lines)
    .innerJoin(schema.sales_orders, eq(schema.sales_orders.id, schema.sales_order_lines.sales_order_id))
    .innerJoin(schema.items, eq(schema.items.id, schema.sales_order_lines.item_id)).innerJoin(schema.customers, eq(schema.customers.id, schema.sales_orders.customer_id))
    .where(and(lt(schema.sales_orders.ship_date, T), inArray(schema.sales_orders.status, ['confirmed', 'partially_shipped']), ne(schema.sales_order_lines.status, 'cancelled'), sql`${schema.sales_order_lines.shipped_qty} < ${schema.sales_order_lines.qty}`)).all()
    .map((x) => ({ sales_order_line_id: x.l.id, order_no: x.o.order_no, line_no: x.l.line_no, customer_name: x.cu.name, item_name: x.item.name, ship_date: x.o.ship_date, rest_qty: x.l.qty - x.l.shipped_qty, needs_reallocation: x.l.needs_reallocation }))
    .sort((a, b) => a.ship_date.localeCompare(b.ship_date) || a.order_no.localeCompare(b.order_no));
  // 計画実績差異の大きい指示：直近 rangeDays 日の実績で閾値超え（A01と同じ計算）
  const v = a01Variance(db, { from: addDays(T, 1 - rangeDays), to: T }, T);
  const bigVariance = v.orders.filter((o) => o.exceeds || o.material_exceeds || o.minutes_exceeds || o.below_target).map((o) => ({
    order_id: o.order_id, order_no: o.order_no, item_name: o.item_name, unit_name: o.unit_name, diff: o.diff, diff_percent: o.diff_percent,
    reasons: [o.exceeds && '数量差異', o.material_exceeds && '原材料の使用量', o.minutes_exceeds && '作業時間', o.below_target && '良品率が目標未満'].filter(Boolean) as string[],
  }));
  // 未完了の切替確認：確定済み・製造中の指示のうち、切替確認が必要で、まだ開始に使えるOKがないもの（T01の判定と同じ）
  const pendingChangeover: Row[] = [];
  for (const l of db.select().from(schema.production_lines).where(eq(schema.production_lines.is_active, true)).all()) {
    for (const c of floorBoard(db, l.id, T).cards) {
      if (c.kind === 'overdue') continue;
      if (c.changeover?.required && c.changeover.state !== 'ok') {
        pendingChangeover.push({ order_id: c.order_id, order_no: c.order_no, line_name: l.name, item_name: c.item_name, state: c.changeover.state, removed_names: c.changeover.removed_names });
      }
    }
  }
  const shipments = shippingAlerts(db, T);
  const tomorrow = addDays(T, 1);
  return {
    today_orders: todayOrders(db, T),
    upcoming_shipments: shipments.filter((s) => s.ship_date <= tomorrow),
    later_reallocations: shipments.filter((s) => s.ship_date > tomorrow && s.state === 'realloc'),
    material_shortages: materialShortages(db, T),
    big_variance: bigVariance, variance_range_days: rangeDays,
    pending_changeovers: pendingChangeover,
    stale_drafts: drafts, overdue_orders: overdue, late_shipments: lateShip,
  };
}
