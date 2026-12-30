// I04 ロットトレース（3.7、4.4項7、D-21・D-25）。辺は SQL の再帰CTEで集め、木の組み立てと集計は domain の trace.ts。
// 経路は登録済みの実績（confirmed）と払出し済み（consumed）の投入だけ。出荷先は出荷済み（shipped）の明細だけを1回ずつ数える。
import { and, eq, inArray, sql } from 'drizzle-orm';
import { schema, holdLot, StockError, type Db } from '@koume/db';
import { expandTrace, remainingStockLots, summarizeShipments, lotExpiryView, type TraceNode, type ShippedLineLite } from '@koume/domain';
import { HttpError, type AuthUser } from './lib';

type LotRow = typeof schema.lots.$inferSelect;

/** 辺：投入元ロット → 製造実績 → 製品ロット。同じ（ロット・実績）の投入は合計する */
interface Edge { srcLotId: number; resultId: number; dstLotId: number; qty: number }

/** 起点から順方向に届くすべての辺（再帰CTE。UNION なので循環があっても止まる） */
function forwardEdges(db: Db, rootId: number): Edge[] {
  const rows = db.all<{ src: number; res: number; dst: number; qty: number }>(sql`
    WITH RECURSIVE edges(src, res, dst, qty) AS (
      SELECT c.lot_id, r.id, l.id, SUM(c.qty)
        FROM production_consumptions c
        JOIN production_results r ON r.id = c.production_result_id AND r.status = 'confirmed'
        JOIN lots l ON l.production_result_id = r.id
       WHERE c.status = 'consumed'
       GROUP BY c.lot_id, r.id, l.id
    ), reach(lot_id) AS (
      SELECT ${rootId} UNION SELECT e.dst FROM reach JOIN edges e ON e.src = reach.lot_id
    )
    SELECT src, res, dst, qty FROM edges WHERE src IN (SELECT lot_id FROM reach) ORDER BY res, src`);
  return rows.map((r) => ({ srcLotId: r.src, resultId: r.res, dstLotId: r.dst, qty: r.qty }));
}

/** 起点から逆方向（製品 → 原材料・構成品）に届くすべての辺 */
function backwardEdges(db: Db, rootId: number): Edge[] {
  const rows = db.all<{ src: number; res: number; dst: number; qty: number }>(sql`
    WITH RECURSIVE edges(src, res, dst, qty) AS (
      SELECT c.lot_id, r.id, l.id, SUM(c.qty)
        FROM production_consumptions c
        JOIN production_results r ON r.id = c.production_result_id AND r.status = 'confirmed'
        JOIN lots l ON l.production_result_id = r.id
       WHERE c.status = 'consumed'
       GROUP BY c.lot_id, r.id, l.id
    ), reach(lot_id) AS (
      SELECT ${rootId} UNION SELECT e.src FROM reach JOIN edges e ON e.dst = reach.lot_id
    )
    SELECT src, res, dst, qty FROM edges WHERE dst IN (SELECT lot_id FROM reach) ORDER BY res, src`);
  return rows.map((r) => ({ srcLotId: r.src, resultId: r.res, dstLotId: r.dst, qty: r.qty }));
}

// ---------- 表示用データの読み込み ----------

export interface TraceLot {
  lot_id: number; lot_no: string; item_id: number; item_code: string; item_name: string; item_type: string; unit_name: string; origin: string;
  made_on: string; expiry_type: string; expiry_date: string | null; expiry_confirmed: boolean; status: string; hold_reason: string | null;
  supplier_name: string | null; supplier_lot_no: string | null;
  stock_qty: number; allocated_qty: number; reserved_qty: number;
}

function loadLots(db: Db, ids: number[]): Map<number, TraceLot> {
  const out = new Map<number, TraceLot>();
  if (!ids.length) return out;
  const rows = db.select({ lot: schema.lots, item: schema.items, unit: schema.units, supplier: schema.suppliers }).from(schema.lots)
    .innerJoin(schema.items, eq(schema.items.id, schema.lots.item_id))
    .innerJoin(schema.units, eq(schema.units.id, schema.items.base_unit_id))
    .leftJoin(schema.suppliers, eq(schema.suppliers.id, schema.lots.supplier_id))
    .where(inArray(schema.lots.id, ids)).all();
  const bal = db.select({
    lot_id: schema.inventory_balances.lot_id, qty: sql<number>`coalesce(sum(${schema.inventory_balances.qty}), 0)`,
    allocated: sql<number>`coalesce(sum(${schema.inventory_balances.allocated_qty}), 0)`, reserved: sql<number>`coalesce(sum(${schema.inventory_balances.reserved_qty}), 0)`,
  }).from(schema.inventory_balances).where(inArray(schema.inventory_balances.lot_id, ids)).groupBy(schema.inventory_balances.lot_id).all();
  const balMap = new Map(bal.map((b) => [b.lot_id, b] as const));
  for (const r of rows) {
    const b = balMap.get(r.lot.id);
    out.set(r.lot.id, {
      lot_id: r.lot.id, lot_no: r.lot.lot_no, item_id: r.item.id, item_code: r.item.code, item_name: r.item.name, item_type: r.item.item_type, unit_name: r.unit.name, origin: r.lot.origin,
      made_on: r.lot.made_on, ...lotExpiryView(r.lot),
      status: r.lot.status, hold_reason: r.lot.hold_reason, supplier_name: r.supplier?.name ?? null, supplier_lot_no: r.lot.supplier_lot_no,
      stock_qty: b?.qty ?? 0, allocated_qty: b?.allocated ?? 0, reserved_qty: b?.reserved ?? 0,
    });
  }
  return out;
}

export interface TraceResult {
  result_id: number; order_id: number; order_no: string; release_no: number; business_date: string; started_at: string; finished_at: string | null; good_qty: number; defect_qty: number; revision_no: number;
  line_name: string | null; worker_name: string | null; bom_version_no: number | null; item_name: string;
  /** 開始時に使った切替確認の記録（直前の切替確認：3.7）。なければ null（確認が不要だった実績など） */
  changeover: { id: number; result: string; performed_at: string; performed_by_name: string; confirmed_by_name: string; removed_allergen_names: string[]; swab_test_result: string | null } | null;
}

function loadResults(db: Db, ids: number[]): Map<number, TraceResult> {
  const out = new Map<number, TraceResult>();
  if (!ids.length) return out;
  const users = new Map(db.select().from(schema.users).all().map((u) => [u.id, u.name] as const));
  const allergens = new Map(db.select().from(schema.allergens).all().map((a) => [a.id, a.name] as const));
  const rows = db.select({ r: schema.production_results, o: schema.production_orders, item: schema.items, line: schema.production_lines, ver: schema.bom_versions, cc: schema.changeover_checks }).from(schema.production_results)
    .innerJoin(schema.production_orders, eq(schema.production_orders.id, schema.production_results.production_order_id))
    .innerJoin(schema.items, eq(schema.items.id, schema.production_orders.item_id))
    .leftJoin(schema.production_lines, eq(schema.production_lines.id, schema.production_orders.production_line_id))
    .leftJoin(schema.bom_versions, eq(schema.bom_versions.id, schema.production_orders.bom_version_id))
    .leftJoin(schema.changeover_checks, eq(schema.changeover_checks.id, schema.production_results.changeover_check_id))
    .where(and(inArray(schema.production_results.id, ids), eq(schema.production_results.status, 'confirmed'))).all();
  for (const x of rows) {
    out.set(x.r.id, {
      result_id: x.r.id, order_id: x.o.id, order_no: x.o.order_no, release_no: x.o.release_no, business_date: x.r.business_date, started_at: x.r.started_at, finished_at: x.r.finished_at,
      good_qty: x.r.good_qty, defect_qty: x.r.defect_qty, revision_no: x.r.revision_no, line_name: x.line?.name ?? null, worker_name: x.r.worker_id ? users.get(x.r.worker_id) ?? null : null,
      bom_version_no: x.ver?.version_no ?? null, item_name: x.item.name,
      changeover: x.cc ? {
        id: x.cc.id, result: x.cc.result, performed_at: x.cc.performed_at, performed_by_name: users.get(x.cc.performed_by) ?? String(x.cc.performed_by),
        confirmed_by_name: users.get(x.cc.confirmed_by) ?? String(x.cc.confirmed_by), removed_allergen_names: x.cc.removed_allergen_ids.map((i) => allergens.get(i) ?? String(i)),
        swab_test_result: x.cc.swab_test_result,
      } : null,
    });
  }
  return out;
}

/** 出荷済みの出荷明細（status = shipped のみ。引当中・解除済み・取消済みは数えない：D-25） */
function loadShippedLines(db: Db, lotIds: number[]): (ShippedLineLite & { shippedAt: string | null })[] {
  if (!lotIds.length) return [];
  return db.select({ sl: schema.shipment_lines, lot: schema.lots, item: schema.items, unit: schema.units, sh: schema.shipments, so: schema.sales_orders, cu: schema.customers }).from(schema.shipment_lines)
    .innerJoin(schema.lots, eq(schema.lots.id, schema.shipment_lines.lot_id))
    .innerJoin(schema.items, eq(schema.items.id, schema.lots.item_id))
    .innerJoin(schema.units, eq(schema.units.id, schema.items.base_unit_id))
    .innerJoin(schema.shipments, eq(schema.shipments.id, schema.shipment_lines.shipment_id))
    .innerJoin(schema.sales_orders, eq(schema.sales_orders.id, schema.shipments.sales_order_id))
    .innerJoin(schema.customers, eq(schema.customers.id, schema.sales_orders.customer_id))
    .where(and(inArray(schema.shipment_lines.lot_id, lotIds), eq(schema.shipment_lines.status, 'shipped'), eq(schema.shipments.status, 'shipped'))).all()
    .map((r) => ({
      id: r.sl.id, lotId: r.lot.id, lotNo: r.lot.lot_no, itemId: r.item.id, itemName: r.item.name, unitName: r.unit.name, customerId: r.cu.id, customerName: r.cu.name,
      shipmentNo: r.sh.shipment_no, shipDate: r.sh.ship_date, orderNo: r.so.order_no, qty: r.sl.qty, shippedAt: r.sh.shipped_at,
    }));
}

// ---------- 検索 ----------

export function searchLots(db: Db, q: string) {
  const term = q.trim();
  if (!term) return [];
  const like = `%${term.replace(/[%_\\]/g, (m) => `\\${m}`)}%`;
  const rows = db.select({ id: schema.lots.id }).from(schema.lots)
    .where(sql`${schema.lots.lot_no} LIKE ${like} ESCAPE '\\' OR ${schema.lots.supplier_lot_no} LIKE ${like} ESCAPE '\\'`)
    .orderBy(schema.lots.lot_no).limit(50).all();
  const lots = loadLots(db, rows.map((r) => r.id));
  return rows.map((r) => lots.get(r.id)!).filter(Boolean);
}

/** ロット番号の完全一致（QR読取）。大文字小文字は区別しない */
export function findLotByNo(db: Db, lotNo: string): LotRow | undefined {
  const t = lotNo.trim();
  return db.select().from(schema.lots).where(eq(schema.lots.lot_no, t)).get() ?? db.select().from(schema.lots).where(eq(schema.lots.lot_no, t.toUpperCase())).get();
}

// ---------- 順方向・逆方向 ----------

export interface ForwardData { lot: TraceLot; shipments: ShippedLineLite[] }
export interface BackwardData { lot: TraceLot }

type EdgeVia = { result: TraceResult | null; qty: number };

/** 木のノードをAPI向けの素のオブジェクトにする */
function plain<T extends { lot: TraceLot }>(n: TraceNode<T>): unknown {
  return {
    ...n.data,
    // 合流先の出荷明細は最初の枝にだけ出す。再参照では投入経路だけを残す。
    ...((n.alreadyShown || n.cycle) && 'shipments' in n.data ? { shipments: [] } : {}),
    already_shown: n.alreadyShown, cycle: n.cycle,
    children: n.children.map((c) => ({ via: c.via, node: plain(c.node) })),
  };
}

export function traceLot(db: Db, lotId: number) {
  const root = loadLots(db, [lotId]).get(lotId);
  if (!root) throw new HttpError(404, 'ロットが見つかりません');

  // ---- 順方向 ----
  const fEdges = forwardEdges(db, lotId);
  const fBySrc = new Map<number, Edge[]>();
  for (const e of fEdges) fBySrc.set(e.srcLotId, [...(fBySrc.get(e.srcLotId) ?? []), e]);
  const fLotIds = [...new Set([lotId, ...fEdges.map((e) => e.dstLotId)])];
  const fLots = loadLots(db, fLotIds);
  const fResults = loadResults(db, [...new Set(fEdges.map((e) => e.resultId))]);
  const shipped = loadShippedLines(db, fLotIds);
  const shipsOf = (id: number) => summarizeShipments(shipped.filter((s) => s.lotId === id)).lines;
  const fTree = expandTrace<ForwardData, EdgeVia>({
    rootId: lotId, maxDepth: fLotIds.length,
    dataOf: (id) => ({ lot: fLots.get(id)!, shipments: shipsOf(id) }),
    edgesOf: (id) => (fBySrc.get(id) ?? []).map((e) => ({ toLotId: e.dstLotId, via: { result: fResults.get(e.resultId) ?? null, qty: e.qty } })),
  });
  // 影響範囲・保留は再帰CTEの到達集合を使い、表示の深さや枝の省略に依存させない。
  const impact = summarizeShipments(shipped);
  const relatedLots = fLotIds.map((id) => fLots.get(id)!);
  const rem = remainingStockLots(relatedLots.map((l) => ({ lotId: l.lot_id, status: l.status as 'available' | 'hold' | 'disposed', qty: l.stock_qty, lot: l })));

  // ---- 逆方向 ----
  const bEdges = backwardEdges(db, lotId);
  const bByDst = new Map<number, Edge[]>();
  for (const e of bEdges) bByDst.set(e.dstLotId, [...(bByDst.get(e.dstLotId) ?? []), e]);
  const bLotIds = [...new Set([lotId, ...bEdges.map((e) => e.srcLotId)])];
  const bLots = loadLots(db, bLotIds);
  // 製品ロット → 製造実績（起点や中間品に投入がなくても、製造実績は出す）
  const producedBy = new Map<number, number>();
  for (const r of db.select({ id: schema.lots.id, p: schema.lots.production_result_id }).from(schema.lots).where(inArray(schema.lots.id, bLotIds)).all()) if (r.p !== null) producedBy.set(r.id, r.p);
  const bResults = loadResults(db, [...new Set(producedBy.values())]);
  const bTree = expandTrace<BackwardData & { result: TraceResult | null }, EdgeVia>({
    rootId: lotId, maxDepth: bLotIds.length,
    dataOf: (id) => ({ lot: bLots.get(id)!, result: producedBy.has(id) ? bResults.get(producedBy.get(id)!) ?? null : null }),
    edgesOf: (id) => (bByDst.get(id) ?? []).map((e) => ({ toLotId: e.srcLotId, via: { result: bResults.get(e.resultId) ?? null, qty: e.qty } })),
  });

  return {
    lot: root,
    forward: {
      tree: plain(fTree),
      impact: {
        shipments: impact.lines, by_customer: impact.byCustomer,
        remaining_lots: rem.remaining.map((x) => ({ ...x.lot, holdable: x.status === 'available' })),
        holdable_lot_ids: rem.holdable.map((x) => x.lotId),
        related_lot_count: fLotIds.length,
      },
    },
    backward: { tree: plain(bTree) },
  };
}

// ---------- 関係ロットの一括保留（D-21） ----------

/** 起点から順方向の関係ロットのうち、未出荷の残在庫があり、まだ保留でないものを、1つのトランザクションで保留にする。引当・投入予約は保留処理が自動で解除する */
export function holdRelatedLots(handleDb: Db, user: AuthUser, lotId: number, reason: string, onlyLotIds?: number[]) {
  return handleDb.transaction((tx0) => {
    const tx = tx0 as unknown as Db;
    const t = traceLot(tx, lotId);
    const holdable = new Set(t.forward.impact.holdable_lot_ids);
    const targets = onlyLotIds ? onlyLotIds : [...holdable];
    for (const id of targets) if (!holdable.has(id)) throw new HttpError(422, 'この起点の関係ロットで、保留にできる（未出荷の残在庫があり、保留中でない）ロットだけ指定できます');
    const lotsMap = loadLots(tx, targets);
    const done: { lot_id: number; lot_no: string; item_name: string; released_allocations: number; released_reservations: number; order_lines: { id: number; line_no: number; order_no: string }[] }[] = [];
    try {
      for (const id of targets) {
        const r = holdLot(tx, id, user.id, `トレースからの一括保留（起点 ${t.lot.lot_no}）：${reason}`);
        const l = lotsMap.get(id)!;
        done.push({ lot_id: id, lot_no: l.lot_no, item_name: l.item_name, released_allocations: r.released_allocations, released_reservations: r.released_reservations, order_lines: r.order_lines });
      }
    } catch (e) {
      if (e instanceof StockError) throw new HttpError(409, e.message);
      throw e;
    }
    return {
      held: done, held_count: done.length,
      released_allocations: done.reduce((a, x) => a + x.released_allocations, 0),
      released_reservations: done.reduce((a, x) => a + x.released_reservations, 0),
    };
  });
}
