// 生産計画（P01）・原材料所要量（P02）のDB側の処理。計算の中身（4.4項8）は domain の computePlan／computeRequirements に任せ、
// ここはデータの読み込み、案の置き換え（D-30）、指示確定・確定解除（D-07）、カード表示用の組み立てだけを行う。
import { and, eq, inArray, notInArray, sql } from 'drizzle-orm';
import { schema, writeAudit, type Db } from '@koume/db';
import {
  computePlan, computeRequirements, estimateOrder, changeoverRequired, selectBomVersion, BomOverlapError, toBaseQty, UnitError,
  lotUnusableReasons, lotAllergensConfirmed, LOT_UNUSABLE_LABELS, addDays, maxDate, yymmdd,
  type PlanInput, type PlanItem, type PlanBomVersion, type PlanDemand, type PlanLot, type PlanOrder, type PlanReservation, type PlanResult,
  type OrderEstimate, type ReqLot, type ReqOrder, type BomVersionLite,
} from '@koume/domain';
import { HttpError, itemUnitCtx, loadConversionRows, type AuthUser } from './lib';
import { makeAllergenResolver, loadBomVersionsLite } from './derive';

// ===================== 読み込み =====================

type ItemRow = typeof schema.items.$inferSelect;

export function loadPlanItems(db: Db): PlanItem[] {
  const units = new Map(db.select().from(schema.units).all().map((u) => [u.id, u] as const));
  return db.select().from(schema.items).where(inArray(schema.items.item_type, ['product', 'intermediate'])).orderBy(schema.items.code).all().map((i) => planItemOf(i, units));
}

function planItemOf(i: ItemRow, units: Map<number, typeof schema.units.$inferSelect>): PlanItem {
  const u = units.get(i.base_unit_id);
  return {
    id: i.id, code: i.code, name: i.name, itemType: i.item_type, isSet: i.is_set, leadDays: i.lead_days, lotMinQty: i.lot_size_min_qty, lotStepQty: i.lot_size_step_qty,
    safetyQty: i.safety_stock_qty, shelfLifeDays: i.shelf_life_days, defaultLineId: i.default_line_id, qtyUnit: i.is_set || u?.dimension === 'count' ? 1000 : 1, unitName: u?.name ?? '個',
  };
}

/** 有効・廃止の版（固定版は廃止後も参照されるため廃止を含める）と明細。下書きは計画に使わない */
export function loadPlanVersions(db: Db): PlanBomVersion[] {
  const vs = db.select().from(schema.bom_versions).where(inArray(schema.bom_versions.status, ['active', 'retired'])).all();
  const lines = db.select().from(schema.bom_lines).orderBy(schema.bom_lines.seq).all();
  const byVer = new Map<number, typeof lines>();
  for (const l of lines) { const x = byVer.get(l.bom_version_id) ?? []; x.push(l); byVer.set(l.bom_version_id, x); }
  return vs.map((v) => ({
    id: v.id, productItemId: v.product_item_id, versionNo: v.version_no, status: v.status, effectiveFrom: v.effective_from, effectiveTo: v.effective_to,
    shelfLifeDays: v.shelf_life_days, baseOutputQty: v.base_output_qty,
    lines: (byVer.get(v.id) ?? []).map((l) => ({ componentItemId: l.component_item_id, qty: l.qty, lossRatePermille: l.loss_rate_permille })),
  }));
}

/** 確定済み受注の未出荷・未引当の残り（手順2）。引当済みの分は需要からも在庫からも除く */
export function loadPlanDemands(db: Db): PlanDemand[] {
  const rows = db.select({ line: schema.sales_order_lines, order: schema.sales_orders, cust: schema.customers }).from(schema.sales_order_lines)
    .innerJoin(schema.sales_orders, eq(schema.sales_orders.id, schema.sales_order_lines.sales_order_id))
    .innerJoin(schema.customers, eq(schema.customers.id, schema.sales_orders.customer_id))
    .where(and(inArray(schema.sales_orders.status, ['confirmed', 'partially_shipped']), inArray(schema.sales_order_lines.status, ['open', 'partially_shipped'])))
    .orderBy(schema.sales_orders.order_no, schema.sales_order_lines.line_no).all();
  const alloc = new Map<number, number>();
  for (const a of db.select({ id: schema.shipment_lines.sales_order_line_id, q: sql<number>`sum(${schema.shipment_lines.qty})` }).from(schema.shipment_lines)
    .where(eq(schema.shipment_lines.status, 'allocated')).groupBy(schema.shipment_lines.sales_order_line_id).all()) alloc.set(a.id, a.q);
  const out: PlanDemand[] = [];
  for (const r of rows) {
    const remain = r.line.qty - r.line.shipped_qty - (alloc.get(r.line.id) ?? 0);
    if (remain <= 0) continue;
    out.push({
      id: `L${r.line.id}`, salesOrderLineId: r.line.id, orderNo: r.order.order_no, lineNo: r.line.line_no, customerId: r.cust.id, customerName: r.cust.name,
      itemId: r.line.item_id, qty: remain, shipDate: r.order.ship_date,
      rule: { rule: r.cust.shelf_life_rule, minDays: r.cust.shelf_life_min_days, ratioNum: r.cust.shelf_life_min_ratio_num, ratioDen: r.cust.shelf_life_min_ratio_den },
    });
  }
  return out;
}

interface LotWithFree { lot: typeof schema.lots.$inferSelect; free: number; item: ItemRow }

/** 品目種別を絞った在庫（ロット×場所の未引当数の合計が正のもの） */
function loadLotsWithFree(db: Db, types: ItemRow['item_type'][], addBack?: Map<number, number>): LotWithFree[] {
  const rows = db.select({
    lot: schema.lots, item: schema.items, free: sql<number>`coalesce(sum(${schema.inventory_balances.qty} - ${schema.inventory_balances.allocated_qty} - ${schema.inventory_balances.reserved_qty}), 0)`,
  }).from(schema.lots).innerJoin(schema.items, eq(schema.items.id, schema.lots.item_id))
    .leftJoin(schema.inventory_balances, eq(schema.inventory_balances.lot_id, schema.lots.id))
    .where(inArray(schema.items.item_type, types)).groupBy(schema.lots.id).all();
  return rows.map((r) => ({ ...r, free: r.free + (addBack?.get(r.lot.id) ?? 0) })).filter((r) => r.free > 0);
}

const lotCodes = (l: typeof schema.lots.$inferSelect) => lotUnusableReasons({
  status: l.status, expiryConfirmed: l.expiry_confirmed, expiryType: l.expiry_type, expiryDate: l.expiry_date, allergensConfirmed: lotAllergensConfirmed(l),
});

export function loadPlanLots(db: Db, addBack?: Map<number, number>): PlanLot[] {
  return loadLotsWithFree(db, ['product', 'intermediate'], addBack).map(({ lot, free }) => ({
    lotId: lot.id, lotNo: lot.lot_no, itemId: lot.item_id, freeQty: free, expiryDate: lot.expiry_date, madeOn: lot.made_on, usableFrom: lot.usable_from,
    unusableReasons: lotCodes(lot).map((c) => LOT_UNUSABLE_LABELS[c]),
  }));
}

/** 製造指示と、その実績の集計（登録済みの良品数・下書きの有無） */
export function loadPlanOrders(db: Db): PlanOrder[] {
  const orders = db.select().from(schema.production_orders).where(notInArray(schema.production_orders.status, ['completed', 'cancelled'])).orderBy(schema.production_orders.order_no).all();
  const res = db.select().from(schema.production_results).where(inArray(schema.production_results.status, ['draft', 'confirmed'])).all();
  const agg = new Map<number, { good: number; confirmed: boolean; draft: boolean }>();
  for (const r of res) {
    const a = agg.get(r.production_order_id) ?? { good: 0, confirmed: false, draft: false };
    if (r.status === 'confirmed') { a.good += r.good_qty; a.confirmed = true; } else a.draft = true;
    agg.set(r.production_order_id, a);
  }
  return orders.map((o) => ({
    id: o.id, orderNo: o.order_no, itemId: o.item_id, status: o.status, plannedDate: o.planned_date, plannedQty: o.planned_qty,
    registeredGoodQty: agg.get(o.id)?.good ?? 0, hasConfirmedResult: agg.get(o.id)?.confirmed ?? false, hasDraftResult: agg.get(o.id)?.draft ?? false,
    isLocked: o.is_locked, bomVersionId: o.bom_version_id, lineId: o.production_line_id,
  }));
}

/** セットの指示の下書きで投入予約（reserved）済みの構成品（手順4-1） */
export function loadPlanReservations(db: Db): PlanReservation[] {
  const rows = db.select({ c: schema.production_consumptions, r: schema.production_results, lot: schema.lots }).from(schema.production_consumptions)
    .innerJoin(schema.production_results, eq(schema.production_results.id, schema.production_consumptions.production_result_id))
    .innerJoin(schema.lots, eq(schema.lots.id, schema.production_consumptions.lot_id))
    .where(and(eq(schema.production_consumptions.status, 'reserved'), eq(schema.production_results.status, 'draft'))).all();
  return rows.map(({ c, r, lot }) => ({
    orderId: r.production_order_id, componentItemId: lot.item_id, lotId: lot.id, lotNo: lot.lot_no, qty: c.qty, expiryDate: lot.expiry_date, madeOn: lot.made_on, usableFrom: lot.usable_from,
    unusableReasons: lotCodes(lot).map((x) => LOT_UNUSABLE_LABELS[x]),
  }));
}

/**
 * 再確定が必要な指示（予定日超過。登録済みの実績がなく、日をまたいだ下書きだけがある製造中を含む）の下書きの投入予約は、
 * 中止で解放されるものとして「計画だけが使える在庫」へ戻す（手順0の④・手順3①。known-issues N16：現行規則のまま実装）。
 * 戻す量は、その下書きの reserved の投入数量（ロット別）。
 */
export function reservationsReleasedByReconfirm(db: Db, orders: PlanOrder[], versions: PlanBomVersion[], businessDate: string): Map<number, number> {
  const reconfirm = new Set(orders.filter((o) => o.hasDraftResult && estimateOrder(o, businessDate, versions)?.kind === 'reconfirm').map((o) => o.id));
  const back = new Map<number, number>();
  if (reconfirm.size === 0) return back;
  const rows = db.select({ c: schema.production_consumptions, r: schema.production_results }).from(schema.production_consumptions)
    .innerJoin(schema.production_results, eq(schema.production_results.id, schema.production_consumptions.production_result_id))
    .where(and(eq(schema.production_consumptions.status, 'reserved'), eq(schema.production_results.status, 'draft'))).all();
  for (const { c, r } of rows) if (reconfirm.has(r.production_order_id)) back.set(c.lot_id, (back.get(c.lot_id) ?? 0) + c.qty);
  return back;
}

export function loadPlanInput(db: Db, businessDate: string, endDate: string): PlanInput {
  const orders = loadPlanOrders(db);
  const versions = loadPlanVersions(db);
  const addBack = reservationsReleasedByReconfirm(db, orders, versions, businessDate);
  return {
    businessDate, endDate, items: loadPlanItems(db), versions, demands: loadPlanDemands(db), lots: loadPlanLots(db, addBack),
    orders, reservations: loadPlanReservations(db),
  };
}

// ===================== 案の作成・置き換え（D-10、D-30、4.4項8 手順8） =====================

/** 製造指示番号：PO- ＋ 通し番号5桁。取消・削除済みの番号を再利用しない（最大値＋1。削除した最後の番号は再利用され得るが、記録から参照されるのは確定回≥1＝残る行だけ） */
export function nextProductionOrderNo(db: Db): string {
  const rows = db.select({ n: schema.production_orders.order_no }).from(schema.production_orders).all();
  let max = 0;
  for (const r of rows) { const m = /^PO-(\d+)$/.exec(r.n); if (m) max = Math.max(max, Number(m[1])); }
  return `PO-${String(max + 1).padStart(5, '0')}`;
}

function nextSequence(db: Db, lineId: number | null, date: string): number {
  if (lineId === null) return 0;
  const r = db.select({ m: sql<number>`coalesce(max(${schema.production_orders.sequence}), 0)` }).from(schema.production_orders)
    .where(and(eq(schema.production_orders.production_line_id, lineId), eq(schema.production_orders.planned_date, date), notInArray(schema.production_orders.status, ['cancelled']))).get();
  return (r?.m ?? 0) + 1;
}

/** 固定していない案（planned・is_locked＝false）を置き換える：確定回0は削除、確定回≥1は取消にして残す（D-30） */
function replaceUnlockedPlans(db: Db, userId: number): { deleted: number; cancelled: number } {
  const olds = db.select().from(schema.production_orders).where(and(eq(schema.production_orders.status, 'planned'), eq(schema.production_orders.is_locked, false))).all();
  let deleted = 0, cancelled = 0;
  for (const o of olds) {
    if (o.release_no === 0) { db.delete(schema.production_orders).where(eq(schema.production_orders.id, o.id)).run(); deleted++; }
    else { db.update(schema.production_orders).set({ status: 'cancelled', updated_by: userId }).where(eq(schema.production_orders.id, o.id)).run(); cancelled++; }
  }
  return { deleted, cancelled };
}

export function generatePlan(db: Db, user: AuthUser, businessDate: string, to: string) {
  return db.transaction((tx0) => {
    const tx = tx0 as unknown as Db;
    const result = computePlan(loadPlanInput(tx, businessDate, to));
    const replaced = replaceUnlockedPlans(tx, user.id);
    const created: { id: number; order_no: string; item_id: number; planned_date: string; planned_qty: number }[] = [];
    for (const c of result.cases) {
      const orderNo = nextProductionOrderNo(tx);
      const row = tx.insert(schema.production_orders).values({
        order_no: orderNo, item_id: c.itemId, bom_version_id: c.versionId, production_line_id: c.lineId, planned_date: c.plannedDate,
        sequence: nextSequence(tx, c.lineId, c.plannedDate), planned_qty: c.qty, status: 'planned', is_locked: false, release_no: 0, created_by: user.id, updated_by: user.id,
      }).returning().get();
      created.push({ id: row.id, order_no: row.order_no, item_id: row.item_id, planned_date: row.planned_date, planned_qty: row.planned_qty });
    }
    writeAudit(tx, { user_id: user.id, action: 'create', entity: 'production_orders', reason: '計画案を作成', after: { to, replaced, created: created.map((x) => x.order_no) } });
    return { result, replaced, created };
  });
}

// ===================== 手動の追加・変更・削除、確定・確定解除 =====================

const orderOr404 = (db: Db, id: number) => {
  const o = db.select().from(schema.production_orders).where(eq(schema.production_orders.id, id)).get();
  if (!o) throw new HttpError(404, '製造指示が見つかりません');
  return o;
};

export function versionAtDate(db: Db, itemId: number, date: string): BomVersionLite | null {
  const lite = loadBomVersionsLite(db);
  try { return selectBomVersion(lite, itemId, date); } catch (e) { if (e instanceof BomOverlapError) return null; throw e; }
}

function qtyFromInput(db: Db, itemId: number, value: string, unitId: number): number {
  try { return toBaseQty(value, unitId, itemUnitCtx(db, itemId, loadConversionRows(db)), { purpose: 'entry' }).qty; }
  catch (e) { if (e instanceof UnitError) throw new HttpError(422, e.message); throw e; }
}

function checkLine(db: Db, lineId: number | null | undefined): void {
  if (lineId == null) return;
  const l = db.select().from(schema.production_lines).where(eq(schema.production_lines.id, lineId)).get();
  if (!l || !l.is_active) throw new HttpError(422, '製造ラインが見つからない、または無効です');
}

export function createManualOrder(db: Db, user: AuthUser, body: { item_id: number; planned_date: string; planned_qty_value: string; planned_qty_unit_id: number; production_line_id?: number | null; planned_minutes?: number | null }) {
  return db.transaction((tx0) => {
    const tx = tx0 as unknown as Db;
    const item = tx.select().from(schema.items).where(eq(schema.items.id, body.item_id)).get();
    if (!item || !item.is_active) throw new HttpError(422, '品目が見つからない、または無効です');
    if (item.item_type !== 'product' && item.item_type !== 'intermediate') throw new HttpError(422, '製造指示を作れるのは製品・中間品だけです');
    const qty = qtyFromInput(tx, item.id, body.planned_qty_value, body.planned_qty_unit_id);
    if (qty <= 0) throw new HttpError(422, '数量は0より大きい値を入力してください');
    const lineId = body.production_line_id === undefined ? item.default_line_id : body.production_line_id;
    checkLine(tx, lineId);
    const v = versionAtDate(tx, item.id, body.planned_date);
    const row = tx.insert(schema.production_orders).values({
      order_no: nextProductionOrderNo(tx), item_id: item.id, bom_version_id: v?.id ?? null, production_line_id: lineId ?? null, planned_date: body.planned_date,
      sequence: nextSequence(tx, lineId ?? null, body.planned_date), planned_qty: qty, planned_minutes: body.planned_minutes ?? null,
      status: 'planned', is_locked: true, release_no: 0, created_by: user.id, updated_by: user.id,
    }).returning().get();
    writeAudit(tx, { user_id: user.id, action: 'create', entity: 'production_orders', entity_id: row.id, after: { order_no: row.order_no, item_id: row.item_id, planned_date: row.planned_date, planned_qty: row.planned_qty, locked: true } });
    return row;
  });
}

export function updateOrder(db: Db, user: AuthUser, id: number, body: {
  planned_date?: string; production_line_id?: number | null; sequence?: number; planned_qty_value?: string; planned_qty_unit_id?: number; planned_minutes?: number | null; reason?: string;
}) {
  return db.transaction((tx0) => {
    const tx = tx0 as unknown as Db;
    const o = orderOr404(tx, id);
    const patch: Partial<typeof schema.production_orders.$inferInsert> = { updated_by: user.id };
    const qtyGiven = body.planned_qty_value !== undefined;
    let newQty = o.planned_qty;
    if (qtyGiven) {
      if (body.planned_qty_unit_id === undefined) throw new HttpError(422, '数量の単位を選んでください');
      newQty = qtyFromInput(tx, o.item_id, body.planned_qty_value!, body.planned_qty_unit_id);
      if (newQty <= 0) throw new HttpError(422, '数量は0より大きい値を入力してください');
    }
    const dateChanged = body.planned_date !== undefined && body.planned_date !== o.planned_date;
    const lineChanged = body.production_line_id !== undefined && body.production_line_id !== o.production_line_id;
    const seqChanged = body.sequence !== undefined && body.sequence !== o.sequence;
    const qtyChanged = qtyGiven && newQty !== o.planned_qty;
    if (body.planned_minutes !== undefined) patch.planned_minutes = body.planned_minutes;

    if (o.status === 'planned') {
      if (lineChanged) { checkLine(tx, body.production_line_id); patch.production_line_id = body.production_line_id ?? null; }
      if (seqChanged) patch.sequence = body.sequence;
      if (qtyChanged) patch.planned_qty = newQty;
      if (dateChanged) {
        patch.planned_date = body.planned_date;
        // 案の日付を変えると、その日の有効版を選び直す（D-07）
        patch.bom_version_id = versionAtDate(tx, o.item_id, body.planned_date!)?.id ?? null;
        if (!seqChanged) patch.sequence = nextSequence(tx, (patch.production_line_id ?? o.production_line_id) ?? null, body.planned_date!);
      }
      // 手で追加・変更した案（ライン・日付・順番・数量）は固定。確定・確定解除では外れない（D-30）
      if (dateChanged || lineChanged || seqChanged || qtyChanged) patch.is_locked = true;
    } else if (o.status === 'released') {
      if (body.planned_minutes !== undefined && body.planned_minutes !== o.planned_minutes) throw new HttpError(409, '確定済みの指示は数量だけ変更できます');
      if (dateChanged || lineChanged || seqChanged) throw new HttpError(409, '確定済みの指示の日付・ライン・順番は変えられません。確定解除して案に戻してから変更してください');
      if (qtyChanged) {
        if (!body.reason || body.reason.trim() === '') throw new HttpError(422, '確定済みの指示の数量を変えるときは理由を入力してください');
        patch.planned_qty = newQty;
        patch.original_planned_qty = o.original_planned_qty ?? o.planned_qty;
        patch.qty_change_reason = body.reason.trim();
      }
    } else {
      throw new HttpError(409, o.status === 'in_progress' ? '製造中の指示は変更できません' : '完了・取消の指示は変更できません');
    }
    tx.update(schema.production_orders).set(patch).where(eq(schema.production_orders.id, id)).run();
    const after = orderOr404(tx, id);
    writeAudit(tx, { user_id: user.id, action: 'update', entity: 'production_orders', entity_id: id, reason: body.reason ?? null,
      before: { planned_date: o.planned_date, production_line_id: o.production_line_id, sequence: o.sequence, planned_qty: o.planned_qty, is_locked: o.is_locked },
      after: { planned_date: after.planned_date, production_line_id: after.production_line_id, sequence: after.sequence, planned_qty: after.planned_qty, is_locked: after.is_locked } });
    return after;
  });
}

/** P01での削除：固定の有無にかかわらず、確定回0なら削除、確定回≥1なら取消（D-30） */
export function deleteOrder(db: Db, user: AuthUser, id: number) {
  return db.transaction((tx0) => {
    const tx = tx0 as unknown as Db;
    const o = orderOr404(tx, id);
    if (o.status !== 'planned') throw new HttpError(409, '削除できるのは案だけです（確定済みは確定解除してから）');
    if (o.release_no === 0) {
      tx.delete(schema.production_orders).where(eq(schema.production_orders.id, id)).run();
      writeAudit(tx, { user_id: user.id, action: 'delete', entity: 'production_orders', entity_id: id, before: { order_no: o.order_no, planned_date: o.planned_date, planned_qty: o.planned_qty } });
      return { result: 'deleted' as const };
    }
    tx.update(schema.production_orders).set({ status: 'cancelled', updated_by: user.id }).where(eq(schema.production_orders.id, id)).run();
    writeAudit(tx, { user_id: user.id, action: 'cancel', entity: 'production_orders', entity_id: id, before: { status: 'planned', release_no: o.release_no }, after: { status: 'cancelled' } });
    return { result: 'cancelled' as const };
  });
}

/** 指示確定（D-07）：製造予定日の有効版を選び直して版を固定し、含有を記録し、確定回を1増やす */
export function releaseOrder(db: Db, user: AuthUser, id: number, businessDate: string, expectedVersionId: number | null | undefined) {
  return db.transaction((tx0) => {
    const tx = tx0 as unknown as Db;
    const o = orderOr404(tx, id);
    if (o.status !== 'planned') throw new HttpError(409, '確定できるのは案だけです');
    if (o.planned_date < businessDate) throw new HttpError(422, '製造予定日を今日以降に直してから確定してください');
    if (o.production_line_id === null) throw new HttpError(422, '製造ラインを選んでから確定してください');
    checkLine(tx, o.production_line_id);
    const lite = loadBomVersionsLite(tx);
    let v: BomVersionLite | null;
    try { v = selectBomVersion(lite, o.item_id, o.planned_date); }
    catch (e) { if (e instanceof BomOverlapError) throw new HttpError(409, '製造予定日に有効な配合の版が重なっています（M03で確認してください）'); throw e; }
    if (!v) throw new HttpError(409, '製造予定日に有効な配合の版がありません。確定できません');
    const shown = expectedVersionId === undefined ? o.bom_version_id : expectedVersionId;
    if (shown !== v.id) {
      throw new HttpError(409, '配合の版が変わりました。所要量を確認してから確定してください', { code: 'bom_version_changed', shown_version_id: shown, current_version_id: v.id });
    }
    const compIds = tx.select().from(schema.bom_lines).where(eq(schema.bom_lines.bom_version_id, v.id)).all().map((l) => l.component_item_id);
    const al = makeAllergenResolver(tx, o.planned_date)(o.item_id, compIds);
    if (!al.determined) throw new HttpError(409, '含有アレルゲンを確定できません（中間品・構成製品に、製造予定日に有効な配合の版がありません）', al.unresolved);
    tx.update(schema.production_orders).set({
      status: 'released', bom_version_id: v.id, allergen_ids: al.contains, release_no: o.release_no + 1, original_planned_qty: o.planned_qty, updated_by: user.id,
    }).where(eq(schema.production_orders.id, id)).run();
    const after = orderOr404(tx, id);
    writeAudit(tx, { user_id: user.id, action: 'confirm', entity: 'production_orders', entity_id: id, before: { status: 'planned', release_no: o.release_no },
      after: { status: 'released', release_no: after.release_no, bom_version_id: v.id, version_no: v.versionNo, allergen_ids: al.contains } });
    return after;
  });
}

/** 確定解除：案に戻す。確定回は戻さない（D-11）。固定の印は変えない（D-30）。製造中・実績がある指示は不可 */
export function unreleaseOrder(db: Db, user: AuthUser, id: number) {
  return db.transaction((tx0) => {
    const tx = tx0 as unknown as Db;
    const o = orderOr404(tx, id);
    if (o.status === 'in_progress') throw new HttpError(409, '製造中の指示は確定解除できません');
    if (o.status !== 'released') throw new HttpError(409, '確定済みの指示だけ確定解除できます');
    const anyResult = tx.select({ n: sql<number>`count(*)` }).from(schema.production_results).where(and(eq(schema.production_results.production_order_id, id), inArray(schema.production_results.status, ['draft', 'confirmed']))).get()!.n;
    if (anyResult > 0) throw new HttpError(409, '実績（下書き）がある指示は確定解除できません。先に下書きを中止してください');
    // 案に戻すので、版は製造予定日の有効版に戻す（なければ空）。固定版は確定の間だけ
    const v = versionAtDate(tx, o.item_id, o.planned_date);
    tx.update(schema.production_orders).set({ status: 'planned', bom_version_id: v?.id ?? null, allergen_ids: null, updated_by: user.id }).where(eq(schema.production_orders.id, id)).run();
    writeAudit(tx, { user_id: user.id, action: 'update', entity: 'production_orders', entity_id: id, reason: '確定解除', before: { status: 'released', release_no: o.release_no, bom_version_id: o.bom_version_id }, after: { status: 'planned', release_no: o.release_no, bom_version_id: v?.id ?? null } });
    return orderOr404(tx, id);
  });
}

// ===================== P01：カード・切替警告 =====================

export interface BoardCard {
  id: number;
  order_no: string;
  item_id: number;
  item_code: string;
  item_name: string;
  unit_name: string;
  status: string;
  planned_date: string;
  production_line_id: number | null;
  sequence: number;
  planned_qty: number;
  registered_qty: number;
  planned_minutes: number | null;
  is_locked: boolean;
  release_no: number;
  /** 画面に出す版（固定版、または見積もりの版） */
  bom_version_id: number | null;
  version_no: number | null;
  estimate: OrderEstimate | null;
  before_business_date: boolean;
  allergens: { ids: number[]; names: string[]; determined: boolean };
  changeover: { required: boolean; unknown_prev: boolean; removed_names: string[]; prev_label: string | null; first_of_line: boolean } | null;
  set_info: { formable: number; qty: number; shortages: string[] } | null;
  delays: { from: string; to: string; orderNo: string }[];
  notes: string[];
  shrinks: { kind: string; removedQty: number; reasons: string[] }[];
}

export function buildBoard(db: Db, businessDate: string, from: string, to: string, result: PlanResult, showCancelled: boolean) {
  const T = businessDate;
  const items = new Map(db.select().from(schema.items).all().map((i) => [i.id, i] as const));
  const units = new Map(db.select().from(schema.units).all().map((u) => [u.id, u] as const));
  const lines = db.select().from(schema.production_lines).orderBy(schema.production_lines.code).all();
  const allergenNames = new Map(db.select().from(schema.allergens).all().map((a) => [a.id, a.name] as const));
  const versions = loadPlanVersions(db);
  const versionById = new Map(versions.map((v) => [v.id, v] as const));
  const planOrders = new Map(loadPlanOrders(db).map((o) => [o.id, o] as const));
  const all = db.select().from(schema.production_orders).orderBy(schema.production_orders.planned_date, schema.production_orders.sequence, schema.production_orders.id).all();
  const resolvers = new Map<string, ReturnType<typeof makeAllergenResolver>>();
  const resolverAt = (d: string) => { let r = resolvers.get(d); if (!r) { r = makeAllergenResolver(db, d); resolvers.set(d, r); } return r; };

  // ラインごとの「直前」：そのラインで最後に登録された製品ロット（D-11）
  const lastLotOfLine = (lineId: number) => {
    const row = db.select({ lot: schema.lots, order: schema.production_orders }).from(schema.production_results)
      .innerJoin(schema.production_orders, eq(schema.production_orders.id, schema.production_results.production_order_id))
      .innerJoin(schema.lots, eq(schema.lots.production_result_id, schema.production_results.id))
      .where(and(eq(schema.production_orders.production_line_id, lineId), eq(schema.production_results.status, 'confirmed')))
      .orderBy(sql`${schema.production_results.finished_at} desc`, sql`${schema.production_results.id} desc`).limit(1).get();
    return row ?? null;
  };

  const cards = new Map<number, BoardCard>();
  const open = all.filter((o) => o.status !== 'completed' && o.status !== 'cancelled');
  for (const o of all) {
    if (o.status === 'cancelled' && !showCancelled) continue;
    if (o.status === 'completed' && (o.planned_date < from || o.planned_date > to)) continue;
    const item = items.get(o.item_id)!;
    const po = planOrders.get(o.id);
    const est = po ? estimateOrder(po, T, versions) : null;
    const verId = est ? est.versionId : o.bom_version_id;
    const ver = verId !== null ? versionById.get(verId) ?? null : null;
    // 含有：固定版で確定済みならその記録。予定日超過で再確定の版が変わるときと、案は見積もりの版で導出
    const useStored = o.allergen_ids !== null && (est?.kind === 'fixed' || est === null) && o.status !== 'planned';
    let allergens: BoardCard['allergens'];
    if (useStored) allergens = { ids: o.allergen_ids ?? [], names: (o.allergen_ids ?? []).map((a) => allergenNames.get(a) ?? String(a)), determined: true };
    else {
      const d = maxDate(o.planned_date, T);
      const al = resolverAt(d)(o.item_id, ver ? ver.lines.map((l) => l.componentItemId) : undefined);
      allergens = { ids: al.contains, names: al.contains.map((a) => allergenNames.get(a) ?? String(a)), determined: al.determined && (ver !== null || o.status === 'completed') };
    }
    cards.set(o.id, {
      id: o.id, order_no: o.order_no, item_id: o.item_id, item_code: item.code, item_name: item.name, unit_name: units.get(item.base_unit_id)?.name ?? '',
      status: o.status, planned_date: o.planned_date, production_line_id: o.production_line_id, sequence: o.sequence, planned_qty: o.planned_qty,
      registered_qty: po?.registeredGoodQty ?? 0, planned_minutes: o.planned_minutes, is_locked: o.is_locked, release_no: o.release_no,
      bom_version_id: verId, version_no: ver?.versionNo ?? null, estimate: est, before_business_date: o.planned_date < T && o.status === 'planned',
      allergens, changeover: null, set_info: null, delays: [], notes: [], shrinks: [],
    });
  }

  // 計算結果（詰め合わせの成立数・遅れ・縮小の見込み）をカードへ。案は品目×製造予定日で突き合わせる
  const caseByKey = new Map(result.cases.map((c) => [c.key, c] as const));
  for (const card of cards.values()) {
    const key = card.status === 'planned' && !card.is_locked ? `case:${card.item_id}:${card.planned_date}` : `order:${card.id}`;
    const sl = result.setLots.find((x) => x.key === key);
    const c = caseByKey.get(`case:${card.item_id}:${card.planned_date}`);
    if (sl && sl.qty === card.estimate?.remainingQty) {
      card.set_info = { formable: sl.formable, qty: sl.qty, shortages: sl.shortages.map((s) => s.text) };
      for (const m of sl.misfits) card.notes.push(`${m.demandLabel}（${m.day}）の期限条件に不適合。期限 ${m.expiry}`);
    }
    if (card.status === 'planned' && !card.is_locked && (!c || c.qty !== card.planned_qty)) {
      card.notes.push('現在の再計算結果と異なる案です。計画案を再作成してください。');
    }
    if (card.status === 'planned' && !card.is_locked && c && c.qty === card.planned_qty) {
      card.delays = c.delays; card.notes.push(...c.notes);
      card.shrinks = c.shrinks.map((s) => ({ kind: s.kind, removedQty: s.removedQty, reasons: s.reasons.map((r) => r.text) }));
      if (c.formable !== null && !card.set_info) card.set_info = { formable: c.formable, qty: c.qty, shortages: c.notes };
    }
  }

  // 切替警告（D-11）：各ラインの先頭カードは実際に最後に登録された製品ロットとの間で、以降は前のカードとの間で判定する
  const dailyChangeovers: Record<string, number> = {};
  for (const line of lines) {
    const seqCards = open.filter((o) => o.production_line_id === line.id).map((o) => cards.get(o.id)!).filter(Boolean);
    let prev: { allergenIds: number[] | null; itemId: number | null; label: string | null } = { allergenIds: null, itemId: null, label: null };
    const last = lastLotOfLine(line.id);
    if (last) prev = { allergenIds: last.lot.allergens_confirmed ? last.lot.allergen_ids : null, itemId: last.lot.item_id, label: `${last.lot.lot_no}（${items.get(last.lot.item_id)?.name ?? ''}）` };
    let first = true;
    for (const card of seqCards) {
      if (card.status === 'in_progress') {
        prev = { allergenIds: card.allergens.determined ? card.allergens.ids : null, itemId: card.item_id, label: `${card.order_no}（製造中）` };
        first = false;
        continue;
      }
      const r = changeoverRequired({ prevAllergenIds: prev.allergenIds, nextAllergenIds: card.allergens.ids, lineMode: line.changeover_mode, prevItemId: prev.itemId, nextItemId: card.item_id });
      const unknownPrev = prev.itemId !== null && prev.allergenIds === null;
      card.changeover = { required: r.required || unknownPrev, unknown_prev: unknownPrev, removed_names: r.removedAllergenIds.map((a) => allergenNames.get(a) ?? String(a)), prev_label: prev.label, first_of_line: first };
      if (card.changeover.required && card.planned_date >= from && card.planned_date <= to) dailyChangeovers[card.planned_date] = (dailyChangeovers[card.planned_date] ?? 0) + 1;
      prev = { allergenIds: card.allergens.determined ? card.allergens.ids : null, itemId: card.item_id, label: `${card.order_no}` };
      first = false;
    }
  }
  const inRange = [...cards.values()].filter((c) => (c.planned_date >= from && c.planned_date <= to) || (c.status === 'in_progress' && c.planned_date < T && from <= T && to >= T) || (c.estimate?.overdue ?? false) || (c.status === 'planned' && c.before_business_date));
  return { cards: inRange, daily_changeovers: dailyChangeovers };
}

// ===================== P02：原材料所要量 =====================

export function buildRequirements(db: Db, businessDate: string, from: string, to: string, lineId: number | null) {
  const T = businessDate;
  const allItems = new Map(db.select().from(schema.items).all().map((i) => [i.id, i] as const));
  const units = new Map(db.select().from(schema.units).all().map((u) => [u.id, u] as const));
  const planItems: PlanItem[] = db.select().from(schema.items).all().map((i) => planItemOf(i, units));
  const versions = loadPlanVersions(db);
  const orders: ReqOrder[] = [];
  const exclusions: string[] = [];
  const planOrders = loadPlanOrders(db);
  for (const po of planOrders) {
    const est = estimateOrder(po, T, versions);
    if (!est || est.remainingQty <= 0) continue;
    // 期間・ラインの対象外の指示も domain に渡す。中間品の需要を賄う供給としてだけ数え、原材料の所要には出さない（D-44⑤）
    const inScope = (lineId === null || po.lineId === lineId) && est.produceDate >= from && est.produceDate <= to;
    if (!est.counted) {
      if (inScope) exclusions.push(`${po.orderNo}（${allItems.get(po.itemId)?.name}）：${est.excludedText}。所要量の計算から除外しました。`);
      continue;
    }
    orders.push({
      orderId: po.id, orderNo: po.orderNo, itemId: po.itemId, produceDate: est.produceDate, qty: est.remainingQty, versionId: est.versionId, versionNo: est.versionNo,
      versionChange: est.versionChange, overdue: est.overdue, lineId: po.lineId, status: po.status, inScope,
    });
  }
  const lots: ReqLot[] = loadLotsWithFree(db, ['material', 'packaging', 'intermediate']).map(({ lot, free }) => {
    const codes = lotCodes(lot);
    return {
      lotId: lot.id, lotNo: lot.lot_no, itemId: lot.item_id, freeQty: free, expiryDate: lot.expiry_date, madeOn: lot.made_on, usableFrom: lot.usable_from,
      state: codes.length === 0 ? 'ok' as const : codes.length === 1 && codes[0] === 'expiry_unconfirmed' ? 'expiry_unconfirmed' as const : 'other' as const,
      reasons: codes.map((c) => LOT_UNUSABLE_LABELS[c]),
    };
  });
  const r = computeRequirements({ businessDate: T, items: planItems, versions, orders, lots });
  const itemMeta = (id: number) => { const i = allItems.get(id)!; return { code: i.code, name: i.name, unit_name: units.get(i.base_unit_id)?.name ?? '' }; };
  const orderRows = orders.filter((o) => o.inScope).map((o) => {
    const it = allItems.get(o.itemId)!;
    const po = db.select().from(schema.production_orders).where(eq(schema.production_orders.id, o.orderId)).get()!;
    return { ...o, item_code: it.code, item_name: it.name, planned_date: po.planned_date, is_locked: po.is_locked, fixed_version_no: o.versionChange?.fromNo ?? null };
  });
  return {
    business_date: T, from, to, orders: orderRows,
    rows: r.rows.map((row) => ({ ...row, ...itemMeta(row.itemId), details: row.details })),
    notes: [...exclusions, ...r.notes],
  };
}

export { addDays, yymmdd };
