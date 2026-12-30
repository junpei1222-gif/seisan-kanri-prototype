// 出荷（H01 出荷引当・H02 出荷確定・出荷取消）。設計 3.8、4.4項3・4・9・10、D-05・D-06・D-21・D-24・D-25・D-31。
// 判定・並び・FEFO・自動引当の計画は domain（allocation.ts ＋ P01 と共通の需要の並び・使用可否判定）。ここは DB の読み書きだけ。
import { and, eq, inArray, like, sql } from 'drizzle-orm';
import {
  schema, getBusinessDate, writeAudit, applyBalanceDelta, postStockTx, reserveStock, nowIso, type Db,
} from '@koume/db';
import {
  planAllocation, allocationCandidates, allocationJudgeDate, checkLotUsable, lotAllergensConfirmed, toBaseQty, breakdown, UnitError, yymmdd,
  formatMilli, type AllocDemand, type AllocSupply, type CheckLotLite, type DeliveryRule, type AllocCandidate, type ItemUnitCtx,
} from '@koume/domain';
import { HttpError, itemUnitCtx, loadConversionRows, type AuthUser } from './lib';

type LotRow = typeof schema.lots.$inferSelect;
type Tx = Db;

export function lotLiteOf(l: LotRow): CheckLotLite {
  return { status: l.status, expiryConfirmed: l.expiry_confirmed, expiryType: l.expiry_type, allergensConfirmed: lotAllergensConfirmed(l), expiryDate: l.expiry_date, usableFrom: l.usable_from, madeOn: l.made_on };
}
const ruleOf = (c: typeof schema.customers.$inferSelect): DeliveryRule => ({ rule: c.shelf_life_rule, minDays: c.shelf_life_min_days, ratioNum: c.shelf_life_min_ratio_num, ratioDen: c.shelf_life_min_ratio_den });

// ---------- 読み込み ----------

export interface TargetLine {
  line: typeof schema.sales_order_lines.$inferSelect;
  order: typeof schema.sales_orders.$inferSelect;
  customer: typeof schema.customers.$inferSelect;
  item: typeof schema.items.$inferSelect;
  /** 引当中（allocated）の合計 */
  allocated: number;
  /** 未引当の残り＝数量−出荷済み−引当中 */
  unallocated: number;
}

/** 引当の対象になる受注明細（確定済み・一部出荷の受注の、未出荷が残る明細）。計画（loadPlanDemands）と同じ対象 */
export function loadTargetLines(db: Db): TargetLine[] {
  const rows = db.select({ line: schema.sales_order_lines, order: schema.sales_orders, customer: schema.customers, item: schema.items }).from(schema.sales_order_lines)
    .innerJoin(schema.sales_orders, eq(schema.sales_orders.id, schema.sales_order_lines.sales_order_id))
    .innerJoin(schema.customers, eq(schema.customers.id, schema.sales_orders.customer_id))
    .innerJoin(schema.items, eq(schema.items.id, schema.sales_order_lines.item_id))
    .where(and(inArray(schema.sales_orders.status, ['confirmed', 'partially_shipped']), inArray(schema.sales_order_lines.status, ['open', 'partially_shipped'])))
    .orderBy(schema.sales_orders.order_no, schema.sales_order_lines.line_no).all();
  const alloc = allocatedByLine(db);
  return rows.map((r) => ({ ...r, allocated: alloc.get(r.line.id) ?? 0, unallocated: r.line.qty - r.line.shipped_qty - (alloc.get(r.line.id) ?? 0) }))
    .filter((r) => r.line.qty - r.line.shipped_qty > 0);
}

export function allocatedByLine(db: Db): Map<number, number> {
  const m = new Map<number, number>();
  for (const a of db.select({ id: schema.shipment_lines.sales_order_line_id, q: sql<number>`sum(${schema.shipment_lines.qty})` }).from(schema.shipment_lines)
    .where(eq(schema.shipment_lines.status, 'allocated')).groupBy(schema.shipment_lines.sales_order_line_id).all()) m.set(a.id, a.q);
  return m;
}

/** ロット×保管場所の空き在庫（実在庫−引当−投入予約）。itemIds を渡すとその品目だけ。addBack は自分の引当を戻した分（引当ロットの変更用） */
export function loadSupplies(db: Db, itemIds?: number[], addBack?: Map<string, number>): AllocSupply[] {
  const rows = db.select({ b: schema.inventory_balances, lot: schema.lots, loc: schema.locations, item: schema.items }).from(schema.inventory_balances)
    .innerJoin(schema.lots, eq(schema.lots.id, schema.inventory_balances.lot_id))
    .innerJoin(schema.locations, eq(schema.locations.id, schema.inventory_balances.location_id))
    .innerJoin(schema.items, eq(schema.items.id, schema.lots.item_id))
    .where(itemIds ? inArray(schema.lots.item_id, itemIds) : undefined).all();
  const out: AllocSupply[] = [];
  for (const r of rows) {
    if (!r.loc.is_active && r.b.qty === 0) continue;
    const free = r.b.qty - r.b.allocated_qty - r.b.reserved_qty + (addBack?.get(`${r.lot.id}:${r.loc.id}`) ?? 0);
    if (free <= 0) continue;
    out.push({
      lotId: r.lot.id, lotNo: r.lot.lot_no, expiryDate: r.lot.expiry_date, madeOn: r.lot.made_on, locationId: r.loc.id, locationCode: r.loc.code,
      isDefaultLocation: r.item.default_location_id === r.loc.id, isShippingLocation: r.loc.location_type === 'shipping',
      itemId: r.lot.item_id, lot: lotLiteOf(r.lot), free,
    });
  }
  return out;
}

export function demandOf(t: TargetLine): AllocDemand {
  return { id: t.line.id, orderNo: t.order.order_no, lineNo: t.line.line_no, itemId: t.line.item_id, shipDate: t.order.ship_date, qty: t.unallocated, rule: ruleOf(t.customer) };
}

/** 数量の表示（ケース・箱などの包装の段＋端数。D-09）。換算できる包装がなければ基準単位 */
export function packagingText(db: Db, itemId: number, qty: number, cache?: { ctx: Map<number, ItemUnitCtx>; units: Map<number, string>; conv: ReturnType<typeof loadConversionRows> }): string {
  const conv = cache?.conv ?? loadConversionRows(db);
  const ctx = cache?.ctx.get(itemId) ?? itemUnitCtx(db, itemId, conv);
  cache?.ctx.set(itemId, ctx);
  const units = cache?.units ?? new Map(db.select().from(schema.units).all().map((u) => [u.id, u.name] as const));
  const packUnits = [...new Set(conv.filter((c) => c.itemId === itemId && c.toUnitId === ctx.baseUnitId && !c.isApproximate).map((c) => c.fromUnitId))];
  const base = units.get(ctx.baseUnitId) ?? '';
  const { parts, remainder } = breakdown(qty, packUnits, ctx);
  const segs = parts.map((p) => `${p.count}${units.get(p.unitId) ?? ''}`);
  if (remainder > 0 || segs.length === 0) segs.push(`${formatMilli(remainder)}${base}`);
  return segs.join('＋');
}

// ---------- 出荷（伝票）の用意・状態の再計算 ----------

function nextShipmentNo(db: Db, T: string): string {
  const prefix = `SH${yymmdd(T)}-`;
  let max = 0;
  for (const r of db.select({ n: schema.shipments.shipment_no }).from(schema.shipments).where(like(schema.shipments.shipment_no, `${prefix}%`)).all()) {
    const v = Number(r.n.slice(prefix.length));
    if (Number.isInteger(v) && v > max) max = v;
  }
  return `${prefix}${String(max + 1).padStart(3, '0')}`;
}

/** 受注の引当中の出荷（allocated）を返す。なければ作る（1受注に引当中の出荷は1つ） */
function openShipment(db: Db, order: typeof schema.sales_orders.$inferSelect, userId: number, T: string) {
  const ex = db.select().from(schema.shipments).where(and(eq(schema.shipments.sales_order_id, order.id), eq(schema.shipments.status, 'allocated'))).get();
  if (ex) return ex;
  return db.insert(schema.shipments).values({
    shipment_no: nextShipmentNo(db, T), sales_order_id: order.id, ship_date: order.ship_date, status: 'allocated', created_by: userId, updated_by: userId,
  }).returning().get();
}

/** 受注明細・受注の状態を、出荷数から再計算する（出荷確定・取消と同じ処理の中で呼ぶ） */
export function recalcOrderStatus(db: Db, orderId: number, userId: number): void {
  const o = db.select().from(schema.sales_orders).where(eq(schema.sales_orders.id, orderId)).get();
  if (!o || o.status === 'cancelled') return;
  const lines = db.select().from(schema.sales_order_lines).where(eq(schema.sales_order_lines.sales_order_id, orderId)).all().filter((l) => l.status !== 'cancelled');
  for (const l of lines) {
    const st = l.shipped_qty >= l.qty ? 'shipped' : l.shipped_qty > 0 ? 'partially_shipped' : 'open';
    if (st !== l.status) db.update(schema.sales_order_lines).set({ status: st, updated_by: userId }).where(eq(schema.sales_order_lines.id, l.id)).run();
  }
  const allShipped = lines.length > 0 && lines.every((l) => l.shipped_qty >= l.qty);
  const anyShipped = lines.some((l) => l.shipped_qty > 0);
  const st = allShipped ? 'shipped' : anyShipped ? 'partially_shipped' : 'confirmed';
  if (st !== o.status) db.update(schema.sales_orders).set({ status: st, updated_by: userId }).where(eq(schema.sales_orders.id, orderId)).run();
}

function insertAllocation(
  db: Db, user: AuthUser, t: TargetLine, p: { lotId: number; locationId: number; qty: number; fefoRank: number; overrideReason: string | null }, T: string,
): number {
  const sh = openShipment(db, t.order, user.id, T);
  const row = db.insert(schema.shipment_lines).values({
    shipment_id: sh.id, sales_order_line_id: t.line.id, lot_id: p.lotId, location_id: p.locationId, qty: p.qty, status: 'allocated',
    fefo_rank: p.fefoRank, override_reason: p.overrideReason, picked: false, created_by: user.id, updated_by: user.id,
  }).returning({ id: schema.shipment_lines.id }).get();
  // ロット×保管場所ごとに 実在庫 ≥ 引当＋投入予約 を保つ（違反すると StockError でトランザクションごと取り消し：D-24）
  reserveStock(db, p.lotId, p.locationId, 'allocated', p.qty, user.id);
  return row.id;
}

/** 引当後：その明細の引当が残り全量に達したら「要再引当」を外す（再引当で false：4.3） */
function refreshReallocFlag(db: Db, lineId: number, userId: number): void {
  const l = db.select().from(schema.sales_order_lines).where(eq(schema.sales_order_lines.id, lineId)).get();
  if (!l || !l.needs_reallocation) return;
  const a = allocatedByLine(db).get(lineId) ?? 0;
  if (a >= l.qty - l.shipped_qty) db.update(schema.sales_order_lines).set({ needs_reallocation: false, updated_by: userId }).where(eq(schema.sales_order_lines.id, lineId)).run();
}

// ---------- 自動引当（H01） ----------

export interface AutoAllocateFilter { from?: string; to?: string; customer_id?: number; sales_order_line_ids?: number[] }

function filterTargets(targets: TargetLine[], f: AutoAllocateFilter): TargetLine[] {
  return targets.filter((t) => {
    if (f.from && t.order.ship_date < f.from) return false;
    if (f.to && t.order.ship_date > f.to) return false;
    if (f.customer_id && t.customer.id !== f.customer_id) return false;
    if (f.sales_order_line_ids && !f.sales_order_line_ids.includes(t.line.id)) return false;
    return true;
  });
}

/** 画面の「欠品」「提案」と自動引当が同じ計画を使うための共通の計算（DBは変えない） */
export function computeAllocationPlan(db: Db, T: string, f: AutoAllocateFilter = {}) {
  const targets = filterTargets(loadTargetLines(db), f).filter((t) => t.unallocated > 0);
  const supplies = loadSupplies(db, [...new Set(targets.map((t) => t.line.item_id))]);
  const plan = planAllocation(targets.map(demandOf), supplies, T);
  return { targets, plan };
}

export function autoAllocate(db: Db, user: AuthUser, f: AutoAllocateFilter) {
  return db.transaction((tx0) => {
    const tx = tx0 as unknown as Tx;
    const T = getBusinessDate(tx);
    const { targets, plan } = computeAllocationPlan(tx, T, f);
    const byLine = new Map(targets.map((t) => [t.line.id, t] as const));
    const touched = new Set<number>();
    for (const p of plan.picks) {
      const t = byLine.get(p.demandId)!;
      insertAllocation(tx, user, t, { lotId: p.lotId, locationId: p.locationId, qty: p.qty, fefoRank: p.fefoRank, overrideReason: null }, T);
      touched.add(t.line.id);
    }
    for (const id of touched) refreshReallocFlag(tx, id, user.id);
    const result = {
      business_date: T,
      allocated_lines: touched.size,
      allocated_qty: plan.picks.reduce((a, p) => a + p.qty, 0),
      shortages: [...plan.shortages.entries()].map(([id, qty]) => ({ sales_order_line_id: id, order_no: byLine.get(id)!.order.order_no, line_no: byLine.get(id)!.line.line_no, shortage_qty: qty })),
    };
    writeAudit(tx, { user_id: user.id, action: 'allocate', entity: 'shipments', after: { auto: true, filter: f, ...result } });
    return result;
  });
}

// ---------- 明細ごとの引当（手動・ロット変更）・解除 ----------

function mustTarget(db: Db, lineId: number): TargetLine {
  const t = loadTargetLines(db).find((x) => x.line.id === lineId);
  if (!t) throw new HttpError(404, '引当できる受注明細が見つかりません（確定済みで未出荷の明細だけが対象です）');
  return t;
}

export function releaseAllocationLine(db: Db, user: AuthUser, shipmentLineId: number, reason: string) {
  return db.transaction((tx0) => {
    const tx = tx0 as unknown as Tx;
    const sl = tx.select().from(schema.shipment_lines).where(eq(schema.shipment_lines.id, shipmentLineId)).get();
    if (!sl) throw new HttpError(404, '出荷明細が見つかりません');
    if (sl.status !== 'allocated') throw new HttpError(409, '引当中の明細だけ解除できます');
    releaseOne(tx, user, sl, reason);
    return { id: sl.id, status: 'released' as const };
  });
}

/** 引当中の出荷明細を解除済み（released）にする。明細は消さず、ID・履歴を残す（D-47） */
function releaseOne(tx: Tx, user: AuthUser, sl: typeof schema.shipment_lines.$inferSelect, reason: string) {
  tx.update(schema.shipment_lines).set({ status: 'released', release_reason: 'manual', picked: false, updated_by: user.id }).where(eq(schema.shipment_lines.id, sl.id)).run();
  applyBalanceDelta(tx, sl.lot_id, sl.location_id, { allocated: -sl.qty }, user.id);
  writeAudit(tx, { user_id: user.id, action: 'release', entity: 'shipment_lines', entity_id: sl.id, reason: reason || null, before: { status: 'allocated', qty: sl.qty, lot_id: sl.lot_id, location_id: sl.location_id }, after: { status: 'released' } });
}

/** 受注明細ごとの引当元の候補（H01）。replace なら自分の引当を戻した前提 */
export function candidatesForLine(db: Db, lineId: number, replace: boolean): { target: TargetLine; judgeDate: string; candidates: AllocCandidate[]; own: { lotId: number; locationId: number; qty: number }[] } {
  const T = getBusinessDate(db);
  const t = mustTarget(db, lineId);
  const own = db.select().from(schema.shipment_lines).where(and(eq(schema.shipment_lines.sales_order_line_id, lineId), eq(schema.shipment_lines.status, 'allocated'))).all();
  const addBack = new Map<string, number>();
  if (replace) for (const o of own) addBack.set(`${o.lot_id}:${o.location_id}`, (addBack.get(`${o.lot_id}:${o.location_id}`) ?? 0) + o.qty);
  const supplies = loadSupplies(db, [t.line.item_id], addBack);
  const unallocated = replace ? t.line.qty - t.line.shipped_qty : t.unallocated;
  const d = { ...demandOf(t), qty: unallocated };
  return {
    target: { ...t, unallocated }, judgeDate: allocationJudgeDate(t.order.ship_date, T), candidates: allocationCandidates(d, supplies, T),
    own: own.map((o) => ({ lotId: o.lot_id, locationId: o.location_id, qty: o.qty })),
  };
}

export interface ManualPick { lot_id: number; location_id: number; input_value: string; input_unit_id?: number; override_reason?: string }

export function allocateManually(db: Db, user: AuthUser, lineId: number, replace: boolean, picks: ManualPick[]) {
  return db.transaction((tx0) => {
    const tx = tx0 as unknown as Tx;
    const T = getBusinessDate(tx);
    const t0 = mustTarget(tx, lineId);
    if (replace) {
      for (const sl of tx.select().from(schema.shipment_lines).where(and(eq(schema.shipment_lines.sales_order_line_id, lineId), eq(schema.shipment_lines.status, 'allocated'))).all())
        releaseOne(tx, user, sl, '引当ロットの変更');
    }
    const t = mustTarget(tx, lineId);
    void t0;
    const ctx = itemUnitCtx(tx, t.line.item_id, loadConversionRows(tx));
    const judge = allocationJudgeDate(t.order.ship_date, T);
    const rule = ruleOf(t.customer);
    let left = t.unallocated;
    const made: { id: number; lot_no: string; qty: number; fefo_rank: number }[] = [];
    for (const [i, p] of picks.entries()) {
      const where = `${i + 1}件目：`;
      const lot = tx.select().from(schema.lots).where(eq(schema.lots.id, p.lot_id)).get();
      if (!lot || lot.item_id !== t.line.item_id) throw new HttpError(422, `${where}この明細の品目のロットを選んでください`);
      const bal = tx.select().from(schema.inventory_balances).where(and(eq(schema.inventory_balances.lot_id, p.lot_id), eq(schema.inventory_balances.location_id, p.location_id))).get();
      if (!bal) throw new HttpError(422, `${where}そのロットはこの保管場所にありません`);
      let qty: number;
      try { qty = toBaseQty(p.input_value, p.input_unit_id ?? ctx.baseUnitId, ctx, { purpose: 'entry' }).qty; }
      catch (e) { if (e instanceof UnitError) throw new HttpError(422, `${where}${e.message}`); throw e; }
      if (qty <= 0) throw new HttpError(422, `${where}数量は0より大きい値を入力してください`);
      if (qty > left) throw new HttpError(422, `${where}受注の未引当の数量（${formatMilli(left)}）を超える引当はできません`);
      // 使用可否判定（D-21）：使用不可のロットは理由を入れても選べない（D-05）。数量は他の確保分を引いた残りで判定
      const r = checkLotUsable({ lot: lotLiteOf(lot), balance: { qty: bal.qty, allocatedQty: bal.allocated_qty, reservedQty: bal.reserved_qty }, purpose: 'allocate', targetDate: judge, customerRule: rule, needQty: qty });
      if (!r.usable) throw new HttpError(422, `${where}このロットは引当できません（${r.reasons.map((x) => x.label).join('、')}）`, { lot_no: lot.lot_no, reasons: r.reasons });
      // FEFOの順位（ロット単位：D-05・D-24）：その時点で使える候補ロットの中での順位。1以外は理由が必須
      const supplies = loadSupplies(tx, [t.line.item_id]);
      const cands = allocationCandidates({ itemId: t.line.item_id, rule, shipDate: t.order.ship_date }, supplies, T);
      const rank = cands.find((c) => c.lotId === lot.id && c.usable)?.fefoRank ?? 1;
      const reason = p.override_reason?.trim() ?? '';
      if (rank !== 1 && !reason) throw new HttpError(422, `${where}FEFOの第1候補ではないロットです（順位 ${rank}）。理由を入力してください`, { lot_no: lot.lot_no, fefo_rank: rank });
      const id = insertAllocation(tx, user, t, { lotId: lot.id, locationId: p.location_id, qty, fefoRank: rank, overrideReason: rank !== 1 ? reason : null }, T);
      left -= qty;
      made.push({ id, lot_no: lot.lot_no, qty, fefo_rank: rank });
      // 次の選択のために t の未引当を更新
      t.unallocated = left;
    }
    refreshReallocFlag(tx, lineId, user.id);
    writeAudit(tx, { user_id: user.id, action: 'allocate', entity: 'sales_order_lines', entity_id: lineId, after: { replace, picks: made } });
    return { sales_order_line_id: lineId, allocations: made };
  });
}

// ---------- H02：照合（QR）・ピッキング・確定 ----------

type SLine = typeof schema.shipment_lines.$inferSelect;

function shipmentOr404(db: Db, id: number) {
  const s = db.select().from(schema.shipments).where(eq(schema.shipments.id, id)).get();
  if (!s) throw new HttpError(404, '出荷が見つかりません');
  return s;
}

export function setPicked(db: Db, user: AuthUser, shipmentLineId: number, picked: boolean) {
  const sl = db.select().from(schema.shipment_lines).where(eq(schema.shipment_lines.id, shipmentLineId)).get();
  if (!sl) throw new HttpError(404, '出荷明細が見つかりません');
  if (sl.status !== 'allocated') throw new HttpError(409, '引当中の明細だけピッキングの確認ができます');
  db.update(schema.shipment_lines).set({ picked, updated_by: user.id }).where(eq(schema.shipment_lines.id, shipmentLineId)).run();
  return { id: sl.id, picked };
}

function customerRuleOfShipment(db: Db, shipmentId: number): DeliveryRule {
  const c = db.select({ c: schema.customers }).from(schema.shipments)
    .innerJoin(schema.sales_orders, eq(schema.sales_orders.id, schema.shipments.sales_order_id))
    .innerJoin(schema.customers, eq(schema.customers.id, schema.sales_orders.customer_id)).where(eq(schema.shipments.id, shipmentId)).get()!.c;
  return ruleOf(c);
}

/**
 * ロットラベルのQR読取による照合（H02）。引当と違うロットは警告（result='mismatch'）、保留中・廃棄済み・解除済み・期限切れなど
 * 使用可否判定を通らないロットは「出荷できません（理由）」で止める（409）。一致したら該当明細をピッキング済みにする。
 */
export function scanLot(db: Db, user: AuthUser, shipmentId: number, lotNo: string) {
  const T = getBusinessDate(db);
  const sh = shipmentOr404(db, shipmentId);
  if (sh.status !== 'allocated') throw new HttpError(409, 'この出荷はピッキングできる状態ではありません');
  const lot = db.select().from(schema.lots).where(eq(schema.lots.lot_no, lotNo)).get();
  if (!lot) throw new HttpError(404, `ロット「${lotNo}」が見つかりません`);
  const lines = db.select().from(schema.shipment_lines).where(eq(schema.shipment_lines.shipment_id, shipmentId)).all();
  const mine = lines.filter((l) => l.lot_id === lot.id && l.status === 'allocated');
  const rule = customerRuleOfShipment(db, shipmentId);
  // 使用可否判定（出荷：対象日＝業務日付）。保留・廃棄・期限切れ・使用可能日前・納品期限・期限未確認・含有未確定はここで止める
  const r = checkLotUsable({ lot: lotLiteOf(lot), purpose: 'ship', targetDate: T, customerRule: rule });
  if (!r.usable) {
    const releasedHere = lines.some((l) => l.lot_id === lot.id && l.status === 'released');
    const extra = lot.status === 'hold' && lot.hold_reason ? `：${lot.hold_reason}` : '';
    const labels = r.reasons.map((x) => (x.code === 'hold' ? `${x.label}${extra}` : x.label));
    if (releasedHere) labels.push('この出荷の引当は解除されています');
    throw new HttpError(409, `出荷できません（${labels.join('、')}）`, { lot_no: lot.lot_no, reasons: r.reasons, released_here: releasedHere });
  }
  if (mine.length === 0) {
    const releasedHere = lines.find((l) => l.lot_id === lot.id && l.status === 'released');
    if (releasedHere) throw new HttpError(409, `出荷できません（この出荷の引当は解除されています：${releasedHere.release_reason === 'hold' ? 'ロット保留による自動解除' : '手動で解除'}）`, { lot_no: lot.lot_no });
    return { result: 'mismatch' as const, message: `警告：ロット ${lot.lot_no} はこの出荷の引当と違います。引当どおりのロットをピッキングしてください`, lot_no: lot.lot_no, line_ids: [] as number[] };
  }
  for (const l of mine) db.update(schema.shipment_lines).set({ picked: true, updated_by: user.id }).where(eq(schema.shipment_lines.id, l.id)).run();
  return { result: 'ok' as const, message: `ロット ${lot.lot_no} を照合しました`, lot_no: lot.lot_no, line_ids: mine.map((l) => l.id) };
}

export interface ConfirmFailure { shipment_line_id: number; sales_order_line_id: number; lot_no: string; location_code: string; reasons: string[] }

/** 出荷確定の再判定（D-21）：1明細ごとに、業務日付で使えるか・他の確保分を引いた残りで自分の引当分を賄えるかを判定する */
function rejudge(db: Db, T: string, rule: DeliveryRule, lines: SLine[]): ConfirmFailure[] {
  const failures: ConfirmFailure[] = [];
  // 自分の引当分は、同じ（ロット×場所）の合計で数量を判定する（自分の確保分を足して必要数と比べる）
  const own = new Map<string, number>();
  for (const l of lines) own.set(`${l.lot_id}:${l.location_id}`, (own.get(`${l.lot_id}:${l.location_id}`) ?? 0) + l.qty);
  for (const l of lines) {
    const lot = db.select().from(schema.lots).where(eq(schema.lots.id, l.lot_id)).get()!;
    const loc = db.select().from(schema.locations).where(eq(schema.locations.id, l.location_id)).get()!;
    const b = db.select().from(schema.inventory_balances).where(and(eq(schema.inventory_balances.lot_id, l.lot_id), eq(schema.inventory_balances.location_id, l.location_id))).get();
    const groupQty = own.get(`${l.lot_id}:${l.location_id}`) ?? l.qty;
    const r = checkLotUsable({
      lot: lotLiteOf(lot), balance: b ? { qty: b.qty, allocatedQty: b.allocated_qty, reservedQty: b.reserved_qty } : null,
      purpose: 'ship', targetDate: T, customerRule: rule, needQty: groupQty, ownHeldQty: groupQty,
    });
    if (!r.usable) failures.push({ shipment_line_id: l.id, sales_order_line_id: l.sales_order_line_id, lot_no: lot.lot_no, location_code: loc.code, reasons: r.reasons.map((x) => x.label) });
  }
  return failures;
}

export function confirmShipment(db: Db, user: AuthUser, shipmentId: number, expectedLineIds?: number[]) {
  return db.transaction((tx0) => {
    const tx = tx0 as unknown as Tx;
    const T = getBusinessDate(tx);
    const sh = shipmentOr404(tx, shipmentId);
    if (sh.status !== 'allocated') throw new HttpError(409, sh.status === 'shipped' ? 'すでに出荷済みです' : '取消済みの出荷は確定できません');
    const order = tx.select().from(schema.sales_orders).where(eq(schema.sales_orders.id, sh.sales_order_id)).get()!;
    if (order.status === 'cancelled') throw new HttpError(409, '取消済みの受注は出荷できません');
    const lines = tx.select().from(schema.shipment_lines).where(and(eq(schema.shipment_lines.shipment_id, shipmentId), eq(schema.shipment_lines.status, 'allocated'))).all();
    // 画面で確認した明細の一部が保留・解除されたとき、残りだけを誤って確定しない。
    if (expectedLineIds) {
      const expected = new Set(expectedLineIds);
      if (expectedLineIds.length !== lines.length || lines.some((l) => !expected.has(l.id))) {
        throw new HttpError(409, '引当明細が変更されました（保留・解除・追加など）。払出しはしていません。画面を再読み込みし、明細を確認してください。');
      }
    }
    if (lines.length === 0) {
      const needs = tx.select().from(schema.sales_order_lines).where(eq(schema.sales_order_lines.sales_order_id, order.id)).all().some((l) => l.needs_reallocation);
      throw new HttpError(409, `出荷できる引当がありません（払出しはしていません）${needs ? '。要再引当の明細があります。H01で再引当してください' : ''}`);
    }
    const unpicked = lines.filter((l) => !l.picked);
    if (unpicked.length > 0) {
      throw new HttpError(409, `ピッキング済みになっていない明細があります（${unpicked.length}件）。全明細を照合・チェックしてから確定してください`, { unpicked: unpicked.map((l) => l.id) });
    }
    // 同じトランザクション内で明細ごとに再判定（D-21）。1明細でも不可なら全体を確定しない（払出しゼロ）
    const failures = rejudge(tx, T, ruleOf(tx.select().from(schema.customers).where(eq(schema.customers.id, order.customer_id)).get()!), lines);
    if (failures.length > 0) {
      throw new HttpError(409, `出荷を確定できません（払出しはしていません）：${failures.map((f) => `${f.lot_no}（${f.reasons.join('、')}）`).join('、')}`, { failures });
    }
    const now = nowIso();
    for (const l of lines) {
      // 引当を先に減らしてから実在庫を払い出す（途中で 実在庫 ≥ 引当＋投入予約 を崩さない）
      reserveStock(tx, l.lot_id, l.location_id, 'allocated', -l.qty, user.id);
      postStockTx(tx, { tx_type: 'ship', lot_id: l.lot_id, location_id: l.location_id, qty: -l.qty, user_id: user.id, occurred_at: now, ref_type: 'shipment_lines', ref_id: l.id, reason: `出荷 ${sh.shipment_no}` });
      tx.update(schema.shipment_lines).set({ status: 'shipped', picked: true, updated_by: user.id }).where(eq(schema.shipment_lines.id, l.id)).run();
      const ol = tx.select().from(schema.sales_order_lines).where(eq(schema.sales_order_lines.id, l.sales_order_line_id)).get()!;
      tx.update(schema.sales_order_lines).set({ shipped_qty: ol.shipped_qty + l.qty, updated_by: user.id }).where(eq(schema.sales_order_lines.id, ol.id)).run();
    }
    tx.update(schema.shipments).set({ status: 'shipped', ship_date: T, shipped_at: now, shipped_by: user.id, updated_by: user.id }).where(eq(schema.shipments.id, shipmentId)).run();
    recalcOrderStatus(tx, order.id, user.id);
    writeAudit(tx, { user_id: user.id, action: 'ship', entity: 'shipments', entity_id: shipmentId, before: { status: 'allocated' }, after: { status: 'shipped', ship_date: T, lines: lines.map((l) => ({ id: l.id, lot_id: l.lot_id, location_id: l.location_id, qty: l.qty })) } });
    return { shipment_id: shipmentId, shipment_no: sh.shipment_no, status: 'shipped' as const, ship_date: T, shipped_lines: lines.length, shipped_qty: lines.reduce((a, l) => a + l.qty, 0) };
  });
}

/**
 * 出荷取消（管理者のみ。誤って確定した出荷の取消に限る：D-25、4.4項10）。取消の直前に shipped の出荷明細だけを対象に、
 * 元のロット・保管場所へ ship_cancel の受払（ref＝その出荷明細）を記録し、明細と出荷を「取消」にし、受注明細の出荷数・状態を戻す。
 */
export function cancelShipment(db: Db, user: AuthUser, shipmentId: number, reason: string) {
  return db.transaction((tx0) => {
    const tx = tx0 as unknown as Tx;
    const sh = shipmentOr404(tx, shipmentId);
    if (sh.status === 'cancelled') throw new HttpError(409, 'すでに取消済みの出荷です（再取消はできません）');
    if (sh.status !== 'shipped') throw new HttpError(409, '出荷済みの出荷だけ取り消せます。引当中の出荷は引当を解除してください');
    const lines = tx.select().from(schema.shipment_lines).where(and(eq(schema.shipment_lines.shipment_id, shipmentId), eq(schema.shipment_lines.status, 'shipped'))).all();
    const now = nowIso();
    for (const l of lines) {
      postStockTx(tx, { tx_type: 'ship_cancel', lot_id: l.lot_id, location_id: l.location_id, qty: l.qty, user_id: user.id, occurred_at: now, ref_type: 'shipment_lines', ref_id: l.id, reason: `出荷取消 ${sh.shipment_no}：${reason}` });
      tx.update(schema.shipment_lines).set({ status: 'cancelled', picked: false, updated_by: user.id }).where(eq(schema.shipment_lines.id, l.id)).run();
      const ol = tx.select().from(schema.sales_order_lines).where(eq(schema.sales_order_lines.id, l.sales_order_line_id)).get()!;
      tx.update(schema.sales_order_lines).set({ shipped_qty: ol.shipped_qty - l.qty, updated_by: user.id }).where(eq(schema.sales_order_lines.id, ol.id)).run();
    }
    tx.update(schema.shipments).set({ status: 'cancelled', cancelled_at: now, cancelled_by: user.id, cancel_reason: reason, updated_by: user.id }).where(eq(schema.shipments.id, shipmentId)).run();
    recalcOrderStatus(tx, sh.sales_order_id, user.id);
    writeAudit(tx, { user_id: user.id, action: 'ship_cancel', entity: 'shipments', entity_id: shipmentId, reason, before: { status: 'shipped' }, after: { status: 'cancelled', returned: lines.map((l) => ({ id: l.id, lot_id: l.lot_id, location_id: l.location_id, qty: l.qty })) } });
    return { shipment_id: shipmentId, status: 'cancelled' as const, returned_lines: lines.length, returned_qty: lines.reduce((a, l) => a + l.qty, 0) };
  });
}
