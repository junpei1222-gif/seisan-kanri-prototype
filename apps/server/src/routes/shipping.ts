// 出荷（H01 出荷引当・H02 出荷確定・出荷取消）の API。判定・並び・計画は domain（allocation.ts）と shipping-service.ts。
import { Hono } from 'hono';
import { desc, eq, inArray } from 'drizzle-orm';
import { schema, getBusinessDate } from '@koume/db';
import { allocationJudgeDate, checkLotUsable, demandClassOf, sortDemands } from '@koume/domain';
import { shipAutoAllocateInput, shipAllocateInput, shipReleaseInput, shipScanInput, shipPickInput, shipConfirmInput, shipCancelInput } from '@koume/shared';
import { requirePerm, requireUser } from '../auth';
import { mustFind, readJson, type AppEnv } from '../lib';
import {
  loadTargetLines, computeAllocationPlan, candidatesForLine, autoAllocate, allocateManually, releaseAllocationLine,
  setPicked, scanLot, confirmShipment, cancelShipment, packagingText, lotLiteOf,
} from '../shipping-service';
import { allocationState } from './orders';

export const shipping = new Hono<AppEnv>();
shipping.use('/*', requireUser);

const SHIPMENT_STATUS_LABEL = { allocated: '引当中', shipped: '出荷済み', cancelled: '取消' } as const;

// ---------- H01：対象の受注明細 ----------

shipping.get('/h01/lines', (c) => {
  const db = c.var.db;
  const T = getBusinessDate(db);
  const q = c.req.query();
  const filter = {
    from: q.from || undefined, to: q.to || undefined,
    customer_id: q.customer_id ? Number(q.customer_id) : undefined,
  };
  const all = loadTargetLines(db);
  // 欠品・提案は、絞り込みに関係なく全体の需要で（同じ在庫を取り合うため）計算し、表示だけ絞る
  const { plan } = computeAllocationPlan(db, T, {});
  const proposed = new Map<number, number>();
  for (const p of plan.picks) proposed.set(p.demandId, (proposed.get(p.demandId) ?? 0) + p.qty);
  // 表示の並び：自動引当と同じ並び（判定日 → 納品期限ルールの有無 → 元の出荷日 → 受注番号・明細行：D-31）。引当済みになっても順序は変えない
  const orderIndex = new Map(sortDemands(all.map((t) => ({
    id: t.line.id, judgeDate: allocationJudgeDate(t.order.ship_date, T), kind: demandClassOf(t.customer.shelf_life_rule), shipDate: t.order.ship_date, orderNo: t.order.order_no, lineNo: t.line.line_no,
  }))).map((x, i) => [x.id, i] as const));
  const active = db.select({ sl: schema.shipment_lines, lot: schema.lots, loc: schema.locations, sh: schema.shipments }).from(schema.shipment_lines)
    .innerJoin(schema.lots, eq(schema.lots.id, schema.shipment_lines.lot_id))
    .innerJoin(schema.locations, eq(schema.locations.id, schema.shipment_lines.location_id))
    .innerJoin(schema.shipments, eq(schema.shipments.id, schema.shipment_lines.shipment_id))
    .where(eq(schema.shipment_lines.status, 'allocated')).all();
  const rows = all.filter((t) => {
    if (filter.from && t.order.ship_date < filter.from) return false;
    if (filter.to && t.order.ship_date > filter.to) return false;
    if (filter.customer_id && t.customer.id !== filter.customer_id) return false;
    return true;
  }).map((t) => {
    const judge = allocationJudgeDate(t.order.ship_date, T);
    const mine = active.filter((a) => a.sl.sales_order_line_id === t.line.id);
    return {
      sales_order_line_id: t.line.id, order_id: t.order.id, order_no: t.order.order_no, line_no: t.line.line_no, customer_id: t.customer.id, customer_name: t.customer.name,
      delivery_rule: t.customer.shelf_life_rule, item_id: t.item.id, item_code: t.item.code, item_name: t.item.name, base_unit_id: t.item.base_unit_id,
      ship_date: t.order.ship_date, judge_date: judge, overdue: t.order.ship_date < T,
      qty: t.line.qty, shipped_qty: t.line.shipped_qty, allocated_qty: t.allocated, unallocated_qty: t.unallocated,
      needs_reallocation: t.line.needs_reallocation, state: allocationState(t.line, t.allocated),
      shortage_qty: plan.shortages.get(t.line.id) ?? 0, proposed_qty: proposed.get(t.line.id) ?? 0, order_rank: orderIndex.get(t.line.id)! + 1,
      allocations: mine.map((a) => ({
        id: a.sl.id, shipment_id: a.sh.id, shipment_no: a.sh.shipment_no, lot_id: a.lot.id, lot_no: a.lot.lot_no, expiry_date: a.lot.expiry_date,
        location_id: a.loc.id, location_code: a.loc.code, location_name: a.loc.name, qty: a.sl.qty, fefo_rank: a.sl.fefo_rank, override_reason: a.sl.override_reason, picked: a.sl.picked,
      })),
    };
  });
  rows.sort((a, b) => a.order_rank - b.order_rank);
  return c.json({ business_date: T, lines: rows });
});

// ---------- H01：引当候補（ロット×保管場所） ----------

shipping.get('/h01/lines/:id/candidates', (c) => {
  const db = c.var.db;
  const id = Number(c.req.param('id'));
  const replace = c.req.query('replace') === '1';
  const r = candidatesForLine(db, id, replace);
  const locs = new Map(db.select().from(schema.locations).all().map((l) => [l.id, l] as const));
  const lots = new Map(db.select().from(schema.lots).where(inArray(schema.lots.id, [...new Set(r.candidates.map((x) => x.lotId))].length ? [...new Set(r.candidates.map((x) => x.lotId))] : [-1])).all().map((l) => [l.id, l] as const));
  return c.json({
    sales_order_line_id: id, judge_date: r.judgeDate, ship_date: r.target.order.ship_date, need_qty: r.target.unallocated,
    business_date: getBusinessDate(db),
    candidates: r.candidates.map((x) => ({
      lot_id: x.lotId, lot_no: x.lotNo, expiry_date: x.expiryDate, made_on: x.madeOn, usable_from: lots.get(x.lotId)?.usable_from ?? null,
      location_id: x.locationId, location_code: x.locationCode, location_name: locs.get(x.locationId)?.name ?? '', is_shipping_location: x.isShippingLocation,
      free_qty: x.free, usable: x.usable, reasons: x.reasons, fefo_rank: x.fefoRank,
    })),
  });
});

shipping.post('/h01/auto-allocate', requirePerm('ship.allocate'), async (c) => {
  const body = await readJson(c, shipAutoAllocateInput);
  return c.json(autoAllocate(c.var.db, c.get('user'), body));
});

shipping.post('/h01/allocate', requirePerm('ship.allocate'), async (c) => {
  const body = await readJson(c, shipAllocateInput);
  return c.json(allocateManually(c.var.db, c.get('user'), body.sales_order_line_id, body.replace, body.picks), 201);
});

shipping.post('/h01/shipment-lines/:id/release', requirePerm('ship.allocate'), async (c) => {
  const body = await readJson(c, shipReleaseInput);
  return c.json(releaseAllocationLine(c.var.db, c.get('user'), Number(c.req.param('id')), body.reason));
});

// ---------- H02：出荷（伝票）の一覧・詳細 ----------

function shipmentView(db: AppEnv['Variables']['db'], shipmentId: number) {
  const T = getBusinessDate(db);
  const sh = mustFind(db.select().from(schema.shipments).where(eq(schema.shipments.id, shipmentId)).get(), '出荷');
  const o = db.select({ o: schema.sales_orders, cust: schema.customers }).from(schema.sales_orders)
    .innerJoin(schema.customers, eq(schema.customers.id, schema.sales_orders.customer_id)).where(eq(schema.sales_orders.id, sh.sales_order_id)).get()!;
  const rows = db.select({ sl: schema.shipment_lines, lot: schema.lots, loc: schema.locations, ol: schema.sales_order_lines, item: schema.items }).from(schema.shipment_lines)
    .innerJoin(schema.lots, eq(schema.lots.id, schema.shipment_lines.lot_id))
    .innerJoin(schema.locations, eq(schema.locations.id, schema.shipment_lines.location_id))
    .innerJoin(schema.sales_order_lines, eq(schema.sales_order_lines.id, schema.shipment_lines.sales_order_line_id))
    .innerJoin(schema.items, eq(schema.items.id, schema.sales_order_lines.item_id))
    .where(eq(schema.shipment_lines.shipment_id, shipmentId)).orderBy(schema.sales_order_lines.line_no, schema.shipment_lines.id).all();
  const rule = { rule: o.cust.shelf_life_rule, minDays: o.cust.shelf_life_min_days, ratioNum: o.cust.shelf_life_min_ratio_num, ratioDen: o.cust.shelf_life_min_ratio_den };
  const lines = rows.map((r) => {
    // 確定前の確認用：業務日付での使用可否（確定時にもう一度判定する：D-21）
    const chk = r.sl.status === 'allocated' ? checkLotUsable({ lot: lotLiteOf(r.lot), purpose: 'ship', targetDate: T, customerRule: rule }) : null;
    return {
      id: r.sl.id, status: r.sl.status, release_reason: r.sl.release_reason, picked: r.sl.picked, qty: r.sl.qty, qty_text: packagingText(db, r.item.id, r.sl.qty),
      sales_order_line_id: r.ol.id, line_no: r.ol.line_no, item_id: r.item.id, item_code: r.item.code, item_name: r.item.name,
      lot_id: r.lot.id, lot_no: r.lot.lot_no, lot_status: r.lot.status, hold_reason: r.lot.hold_reason, expiry_date: r.lot.expiry_date, made_on: r.lot.made_on,
      location_id: r.loc.id, location_code: r.loc.code, location_name: r.loc.name, fefo_rank: r.sl.fefo_rank, override_reason: r.sl.override_reason,
      usable_now: chk ? chk.usable : null, unusable_reasons: chk ? chk.reasons.map((x) => x.label) : [],
    };
  });
  const active = lines.filter((l) => l.status === 'allocated');
  return {
    id: sh.id, shipment_no: sh.shipment_no, status: sh.status, status_label: SHIPMENT_STATUS_LABEL[sh.status], ship_date: sh.ship_date, shipped_at: sh.shipped_at,
    cancelled_at: sh.cancelled_at, cancel_reason: sh.cancel_reason,
    order_id: o.o.id, order_no: o.o.order_no, order_ship_date: o.o.ship_date, customer_id: o.cust.id, customer_name: o.cust.name, customer_address: o.cust.address ?? null,
    judge_date: allocationJudgeDate(o.o.ship_date, T), business_date: T,
    lines, active_count: active.length, picked_count: active.filter((l) => l.picked).length,
    total_qty: active.reduce((a, l) => a + l.qty, 0),
  };
}

shipping.get('/h02/shipments', (c) => {
  const db = c.var.db;
  const q = c.req.query();
  const status = q.status ?? 'allocated';
  const rows = db.select({ sh: schema.shipments }).from(schema.shipments)
    .where(status === 'all' ? undefined : eq(schema.shipments.status, status as 'allocated' | 'shipped' | 'cancelled'))
    .orderBy(desc(schema.shipments.ship_date), desc(schema.shipments.id)).all();
  const out = rows.map((r) => shipmentView(db, r.sh.id)).filter((s) => {
    // 引当中で明細がすべて解除済みの伝票（空）は出さない（再引当すると同じ伝票に追加される）
    if (s.status === 'allocated' && s.active_count === 0) return false;
    if (q.from && s.order_ship_date < q.from) return false;
    if (q.to && s.order_ship_date > q.to) return false;
    if (q.customer_id && s.customer_id !== Number(q.customer_id)) return false;
    return true;
  });
  return c.json({ business_date: getBusinessDate(db), shipments: out });
});

shipping.get('/h02/shipments/:id', (c) => c.json(shipmentView(c.var.db, Number(c.req.param('id')))));

shipping.post('/h02/shipments/:id/scan', requirePerm('ship.confirm'), async (c) => {
  const body = await readJson(c, shipScanInput);
  const id = Number(c.req.param('id'));
  const r = scanLot(c.var.db, c.get('user'), id, body.lot_no);
  return c.json({ ...r, shipment: shipmentView(c.var.db, id) });
});

shipping.post('/h02/shipment-lines/:id/pick', requirePerm('ship.confirm'), async (c) => {
  const body = await readJson(c, shipPickInput);
  return c.json(setPicked(c.var.db, c.get('user'), Number(c.req.param('id')), body.picked));
});

shipping.post('/h02/shipments/:id/confirm', requirePerm('ship.confirm'), async (c) => {
  const body = c.req.raw.body ? await readJson(c, shipConfirmInput) : {};
  return c.json(confirmShipment(c.var.db, c.get('user'), Number(c.req.param('id')), body.expected_line_ids));
});

shipping.post('/h02/shipments/:id/cancel', requirePerm('ship.cancel'), async (c) => {
  const body = await readJson(c, shipCancelInput);
  return c.json(cancelShipment(c.var.db, c.get('user'), Number(c.req.param('id')), body.reason));
});
