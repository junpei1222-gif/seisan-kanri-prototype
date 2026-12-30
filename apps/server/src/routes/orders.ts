// O01 受注一覧・O02 受注入力（3.4、D-06、D-10）。受注は「下書き → 確定 → 一部出荷 → 出荷済み（／取消）」（2.2）。
// 出荷・引当（ステップ5）が関わる状態遷移はここでは触らない。判定（納品期限・使用可否）は domain の1関数を通す。
import { isDeepStrictEqual } from 'node:util';
import { Hono } from 'hono';
import { and, eq, inArray, like, sql } from 'drizzle-orm';
import { z } from 'zod';
import { schema, getBusinessDate, writeAudit, type Db } from '@koume/db';
import {
  toBaseQty, sameOrderQuantity, UnitError, parseDecimalToMilli, checkLotUsable, lotAllergensConfirmed, maxDate, yymmdd, type DeliveryRule,
} from '@koume/domain';
import { salesOrderInput, orderCancelInput, orderLineInput } from '@koume/shared';
import { requirePerm, requireUser } from '../auth';
import { HttpError, itemUnitCtx, loadConversionRows, mustFind, readJson, type AppEnv, type AuthUser } from '../lib';

export const orders = new Hono<AppEnv>();
orders.use('/*', requireUser);

type LineIn = z.infer<typeof orderLineInput>;

/** 数量入力（単一 or 混合単位）を基準単位の1/1000へ。概算・換算不可・個数の端数はエラー（D-08・D-09） */
type SavedLine = typeof schema.sales_order_lines.$inferSelect;
function lineQty(db: Db, itemId: number, line: LineIn, where: string, saved?: SavedLine) {
  const ctx = itemUnitCtx(db, itemId, loadConversionRows(db));
  try {
    if (saved) {
      const mixed = !!line.parts?.length;
      const parts = mixed ? line.parts!.map(p => ({
        unitId: p.unit_id, value: p.value, code: db.select().from(schema.units).where(eq(schema.units.id, p.unit_id)).get()?.code ?? '',
      })) : [{ unitId: line.input_unit_id!, value: line.input_value!, code: '' }];
      if (sameOrderQuantity(saved, parts, mixed)) {
        return { qty: saved.qty, input_qty: saved.input_qty, input_unit_id: saved.input_unit_id, breakdown: saved.input_breakdown };
      }
    }
    if (line.parts && line.parts.length > 0) {
      let total = 0;
      const breakdown: Record<string, number> = {};
      for (const p of line.parts) {
        const unit = db.select().from(schema.units).where(eq(schema.units.id, p.unit_id)).get();
        if (!unit) throw new HttpError(422, `${where}単位が見つかりません`);
        total += toBaseQty(p.value, p.unit_id, ctx, { purpose: 'entry', integerOnly: false }).qty;
        breakdown[unit.code] = (breakdown[unit.code] ?? 0) + Number(p.value);
      }
      // 合算した結果が個数の品目で端数になるなら拒否する（D-09）
      if (ctx.baseIsCount && total % 1000 !== 0) throw new HttpError(422, `${where}個数の品目は整数個になるように入力してください`);
      return { qty: total, input_qty: null as number | null, input_unit_id: null as number | null, breakdown };
    }
    const q = toBaseQty(line.input_value!, line.input_unit_id!, ctx, { purpose: 'entry' });
    return { qty: q.qty, input_qty: parseDecimalToMilli(line.input_value!), input_unit_id: line.input_unit_id!, breakdown: null };
  } catch (e) {
    if (e instanceof UnitError) throw new HttpError(422, `${where}${e.message}`);
    throw e;
  }
}

function nextOrderNo(db: Db, orderDate: string): string {
  const prefix = `SO${yymmdd(orderDate)}-`;
  const rows = db.select({ n: schema.sales_orders.order_no }).from(schema.sales_orders).where(like(schema.sales_orders.order_no, `${prefix}%`)).all();
  let max = 0;
  for (const r of rows) { const v = Number(r.n.slice(prefix.length)); if (Number.isInteger(v) && v > max) max = v; }
  return `${prefix}${String(max + 1).padStart(3, '0')}`;
}

// D-49：備考だけの変更なら、得意先・品目マスタが無効化されていても保存できる（allowInactive）。それ以外は従来どおり有効性を検証する。
function validateHeader(db: Db, body: z.infer<typeof salesOrderInput>, allowInactive = false) {
  const cust = db.select().from(schema.customers).where(eq(schema.customers.id, body.customer_id)).get();
  if (!cust || (!cust.is_active && !allowInactive)) throw new HttpError(422, '得意先が見つからない、または無効です');
  if (body.ship_date < body.order_date) throw new HttpError(422, '出荷日は受注日以降にしてください');
  return cust;
}

function buildLines(db: Db, body: z.infer<typeof salesOrderInput>, existingId?: number, allowInactive = false) {
  const saved = existingId === undefined ? [] : db.select().from(schema.sales_order_lines).where(eq(schema.sales_order_lines.sales_order_id, existingId)).all();
  const seen = new Set<number>();
  return body.lines.map((l, idx) => {
    const where = `${idx + 1}行目：`;
    const item = db.select().from(schema.items).where(eq(schema.items.id, l.item_id)).get();
    if (!item || (!item.is_active && !allowInactive)) throw new HttpError(422, `${where}品目が見つからない、または無効です`);
    if (item.item_type !== 'product') throw new HttpError(422, `${where}受注できるのは製品（詰め合わせを含む）だけです`);
    if (seen.has(item.id)) throw new HttpError(422, `${where}同じ品目が重複しています。1行にまとめてください`);
    seen.add(item.id);
    // 取消で履歴に残した品目を再追加するときは、画面と同じく現在の入数で新たに換算する。
    const q = lineQty(db, item.id, l, where, saved.find(x => x.item_id === item.id && x.status !== 'cancelled'));
    if (q.qty <= 0) throw new HttpError(422, `${where}数量は0より大きい値を入力してください`);
    return { item, ...q, unit_price: l.unit_price ?? null, line_no: idx + 1 };
  });
}

function insertLines(db: Db, orderId: number, lines: ReturnType<typeof buildLines>, userId: number) {
  for (const l of lines) {
    db.insert(schema.sales_order_lines).values({
      sales_order_id: orderId, line_no: l.line_no, item_id: l.item.id, qty: l.qty, input_qty: l.input_qty, input_unit_id: l.input_unit_id,
      input_breakdown: l.breakdown, unit_price: l.unit_price, status: 'open', created_by: userId, updated_by: userId,
    }).run();
  }
}

// 得意先・日付・明細（基準数量・単価・入力数量・単位・内訳・行順）が保存済みと同じか。備考と得意先注文番号は見ない。
function structureUnchanged(before: ReturnType<typeof detail>, body: z.infer<typeof salesOrderInput>, lines: ReturnType<typeof buildLines>): boolean {
  if (before.customer_id !== body.customer_id || before.order_date !== body.order_date || before.ship_date !== body.ship_date) return false;
  return before.lines.length === lines.length && lines.every((line, i) => {
    const saved = before.lines[i];
    return saved.item_id === line.item.id && saved.qty === line.qty && saved.unit_price === line.unit_price
      && saved.input_qty === line.input_qty && saved.input_unit_id === line.input_unit_id
      && isDeepStrictEqual(saved.input_breakdown, line.breakdown);
  });
}

// D-48：引当・出荷が済んだ受注で変更できるのは備考だけ。得意先注文番号を含むその他の変更は拒否する。
function onlyNoteChanged(before: ReturnType<typeof detail>, body: z.infer<typeof salesOrderInput>, lines: ReturnType<typeof buildLines>): boolean {
  return before.customer_order_no === body.customer_order_no && structureUnchanged(before, body, lines);
}

/**
 * D-49：この更新が備考だけの変更か。マスタの有効性は見ずに、保存済みの内容（得意先・日付・明細・得意先注文番号）と比べる。
 * 下書きの確定（status が変わる）は備考だけの変更ではない。判定できない（受注なし・状態が違う・明細が組めない）ときは false で、従来の検証・エラーに任せる。
 */
function isNoteOnlyUpdate(db: Db, id: number, body: z.infer<typeof salesOrderInput>): boolean {
  const o = db.select().from(schema.sales_orders).where(eq(schema.sales_orders.id, id)).get();
  if (!o || (o.status !== 'draft' && o.status !== 'confirmed')) return false;
  if (o.status === 'draft' && body.confirm) return false;
  try {
    const before = detail(db, id);
    return onlyNoteChanged(before, body, buildLines(db, body, id, true));
  } catch {
    return false;
  }
}

/**
 * 受注の明細を入力に合わせる（D-47）。同じ品目の既存の明細はIDを保ったまま更新し、新しい品目は追加する。
 * 入力から消えた品目の明細は、出荷明細（引当解除済みなど）の履歴があれば削除せず「取消」で残し、履歴がなければ削除する。
 * 引当中・出荷済みの出荷明細がある受注はここへ来る前に拒否している（hasShipmentActivity）。
 */
function syncLines(db: Db, orderId: number, lines: ReturnType<typeof buildLines>, userId: number) {
  const saved = db.select().from(schema.sales_order_lines).where(eq(schema.sales_order_lines.sales_order_id, orderId)).all();
  let nextNo = saved.reduce((m, l) => Math.max(m, l.line_no), 0);
  const kept = new Set<number>();
  for (const l of lines) {
    const ex = saved.find((x) => x.item_id === l.item.id);
    if (ex) {
      kept.add(ex.id);
      db.update(schema.sales_order_lines).set({
        qty: l.qty, input_qty: l.input_qty, input_unit_id: l.input_unit_id, input_breakdown: l.breakdown, unit_price: l.unit_price,
        status: ex.status === 'cancelled' ? 'open' : ex.status, updated_by: userId,
      }).where(eq(schema.sales_order_lines.id, ex.id)).run();
    } else {
      nextNo += 1;
      insertLines(db, orderId, [{ ...l, line_no: nextNo }], userId);
    }
  }
  for (const ex of saved) {
    if (kept.has(ex.id)) continue;
    const history = db.select({ n: sql<number>`count(*)` }).from(schema.shipment_lines).where(eq(schema.shipment_lines.sales_order_line_id, ex.id)).get()!.n;
    if (history > 0) db.update(schema.sales_order_lines).set({ status: 'cancelled', needs_reallocation: false, updated_by: userId }).where(eq(schema.sales_order_lines.id, ex.id)).run();
    else db.delete(schema.sales_order_lines).where(eq(schema.sales_order_lines.id, ex.id)).run();
  }
}

/** 引当中（allocated）・出荷済み（shipped）の出荷明細があるか。あれば受注の内容は変えられない（出荷済み明細は変更不可：O02） */
function hasShipmentActivity(db: Db, orderId: number): boolean {
  const n = db.select({ n: sql<number>`count(*)` }).from(schema.shipment_lines)
    .innerJoin(schema.sales_order_lines, eq(schema.sales_order_lines.id, schema.shipment_lines.sales_order_line_id))
    .where(and(eq(schema.sales_order_lines.sales_order_id, orderId), inArray(schema.shipment_lines.status, ['allocated', 'shipped']))).get()!.n;
  const shipped = db.select({ n: sql<number>`count(*)` }).from(schema.sales_order_lines).where(and(eq(schema.sales_order_lines.sales_order_id, orderId), sql`${schema.sales_order_lines.shipped_qty} > 0`)).get()!.n;
  return n > 0 || shipped > 0;
}

// ---------- 一覧（O01） ----------

function allocatedByLine(db: Db): Map<number, number> {
  const m = new Map<number, number>();
  for (const a of db.select({ id: schema.shipment_lines.sales_order_line_id, q: sql<number>`sum(${schema.shipment_lines.qty})` }).from(schema.shipment_lines)
    .where(eq(schema.shipment_lines.status, 'allocated')).groupBy(schema.shipment_lines.sales_order_line_id).all()) m.set(a.id, a.q);
  return m;
}

/** 明細の引当状況：未引当／一部引当／引当済み／要再引当（引当数・出荷数から都度判定：2.2） */
export function allocationState(line: { qty: number; shipped_qty: number; needs_reallocation: boolean }, allocated: number): 'none' | 'partial' | 'full' | 'realloc' | 'shipped' {
  if (line.shipped_qty >= line.qty) return 'shipped';
  if (line.needs_reallocation && allocated < line.qty - line.shipped_qty) return 'realloc';
  if (allocated <= 0) return 'none';
  return allocated >= line.qty - line.shipped_qty ? 'full' : 'partial';
}

orders.get('/orders', (c) => {
  const db = c.var.db;
  const T = getBusinessDate(db);
  const q = c.req.query();
  const rows = db.select({ o: schema.sales_orders, cust: schema.customers.name }).from(schema.sales_orders)
    .innerJoin(schema.customers, eq(schema.customers.id, schema.sales_orders.customer_id))
    .orderBy(sql`${schema.sales_orders.ship_date} desc`, sql`${schema.sales_orders.order_no} desc`).all();
  const lines = db.select().from(schema.sales_order_lines).all();
  const alloc = allocatedByLine(db);
  const out = rows.filter(({ o }) => {
    if (q.customer_id && o.customer_id !== Number(q.customer_id)) return false;
    if (q.status && o.status !== q.status) return false;
    if (q.from && o.ship_date < q.from) return false;
    if (q.to && o.ship_date > q.to) return false;
    return true;
  }).map(({ o, cust }) => {
    const ls = lines.filter((l) => l.sales_order_id === o.id && (o.status === 'cancelled' || l.status !== 'cancelled'));
    const states = ls.map((l) => allocationState(l, alloc.get(l.id) ?? 0));
    const open = !['shipped', 'cancelled', 'draft'].includes(o.status);
    return {
      ...o, customer_name: cust, line_count: ls.length, total_qty: ls.reduce((a, l) => a + l.qty, 0), shipped_qty: ls.reduce((a, l) => a + l.shipped_qty, 0),
      allocation: { none: states.filter((s) => s === 'none').length, partial: states.filter((s) => s === 'partial').length, full: states.filter((s) => s === 'full').length, realloc: states.filter((s) => s === 'realloc').length },
      overdue: open && o.ship_date < T,
      // 出荷日を過ぎた未出荷の受注の引当の判定日は業務日付になる（D-06）
      judge_date: maxDate(o.ship_date, T),
    };
  });
  return c.json(out);
});

function detail(db: Db, id: number) {
  const o = mustFind(db.select().from(schema.sales_orders).where(eq(schema.sales_orders.id, id)).get(), '受注');
  const cust = db.select().from(schema.customers).where(eq(schema.customers.id, o.customer_id)).get()!;
  const alloc = allocatedByLine(db);
  const lines = db.select({ l: schema.sales_order_lines, code: schema.items.code, name: schema.items.name, base_unit_id: schema.items.base_unit_id }).from(schema.sales_order_lines)
    .innerJoin(schema.items, eq(schema.items.id, schema.sales_order_lines.item_id)).where(eq(schema.sales_order_lines.sales_order_id, id)).orderBy(schema.sales_order_lines.line_no).all()
    .filter((r) => o.status === 'cancelled' || r.l.status !== 'cancelled')
    .map((r) => ({ ...r.l, item_code: r.code, item_name: r.name, base_unit_id: r.base_unit_id, allocated_qty: alloc.get(r.l.id) ?? 0, allocation_state: allocationState(r.l, alloc.get(r.l.id) ?? 0) }));
  const T = getBusinessDate(db);
  return { ...o, customer_name: cust.name, customer: cust, lines, judge_date: maxDate(o.ship_date, T), editable: (o.status === 'draft' || o.status === 'confirmed') && !hasShipmentActivity(db, id),
    // D-48：引当中でも変更できるのは備考だけ（下書き・確定済みの受注）
    note_editable: o.status === 'draft' || o.status === 'confirmed' };
}

// ---------- この得意先に判定日時点で出せる在庫（O02の数量欄の横に表示：D-06・D-21） ----------

orders.get('/orders/availability', (c) => {
  const db = c.var.db;
  const T = getBusinessDate(db);
  const customerId = Number(c.req.query('customer_id'));
  const itemId = Number(c.req.query('item_id'));
  const shipDate = c.req.query('ship_date') ?? T;
  if (!Number.isInteger(customerId) || !Number.isInteger(itemId)) throw new HttpError(400, '得意先と品目を指定してください');
  const cust = mustFind(db.select().from(schema.customers).where(eq(schema.customers.id, customerId)).get(), '得意先');
  const judge = maxDate(shipDate, T);
  const rule: DeliveryRule = { rule: cust.shelf_life_rule, minDays: cust.shelf_life_min_days, ratioNum: cust.shelf_life_min_ratio_num, ratioDen: cust.shelf_life_min_ratio_den };
  const rows = db.select({ lot: schema.lots, free: sql<number>`coalesce(sum(${schema.inventory_balances.qty} - ${schema.inventory_balances.allocated_qty} - ${schema.inventory_balances.reserved_qty}), 0)` })
    .from(schema.lots).leftJoin(schema.inventory_balances, eq(schema.inventory_balances.lot_id, schema.lots.id))
    .where(eq(schema.lots.item_id, itemId)).groupBy(schema.lots.id).all().filter((r) => r.free > 0);
  let usable = 0, total = 0;
  const excluded = new Map<string, number>();
  for (const { lot, free } of rows) {
    total += free;
    const r = checkLotUsable({
      lot: { status: lot.status, expiryConfirmed: lot.expiry_confirmed, expiryType: lot.expiry_type, expiryDate: lot.expiry_date, usableFrom: lot.usable_from, madeOn: lot.made_on, allergensConfirmed: lotAllergensConfirmed(lot) },
      purpose: 'allocate', targetDate: judge, customerRule: rule,
    });
    if (r.usable) usable += free;
    else for (const x of r.reasons) excluded.set(x.label, (excluded.get(x.label) ?? 0) + free);
  }
  const plan = db.select({ q: sql<number>`coalesce(sum(${schema.production_orders.planned_qty}), 0)` }).from(schema.production_orders)
    .where(and(eq(schema.production_orders.item_id, itemId), inArray(schema.production_orders.status, ['planned', 'released', 'in_progress']))).get()!.q;
  return c.json({
    judge_date: judge, ship_date: shipDate, usable_qty: usable, total_free_qty: total, excluded_qty: total - usable,
    excluded_reasons: [...excluded.entries()].map(([reason, qty]) => ({ reason, qty })), planned_qty: plan,
  });
});

orders.get('/orders/:id', (c) => c.json(detail(c.var.db, Number(c.req.param('id')))));

// ---------- 登録・変更・確定・取消（O02） ----------

function saveOrder(db: Db, user: AuthUser, body: z.infer<typeof salesOrderInput>, existingId?: number) {
  return db.transaction((tx0) => {
    const tx = tx0 as unknown as Db;
    // D-49：備考だけの変更はマスタ無効化後も通す。備考以外が含まれれば従来どおり有効性を検証する
    const noteOnly = existingId !== undefined && isNoteOnlyUpdate(tx, existingId, body);
    validateHeader(tx, body, noteOnly);
    const lines = buildLines(tx, body, existingId, noteOnly);
    let id: number;
    if (existingId === undefined) {
      const row = tx.insert(schema.sales_orders).values({
        order_no: nextOrderNo(tx, body.order_date), customer_id: body.customer_id, order_date: body.order_date, ship_date: body.ship_date,
        customer_order_no: body.customer_order_no, note: body.note, status: body.confirm ? 'confirmed' : 'draft', created_by: user.id, updated_by: user.id,
      }).returning().get();
      id = row.id;
      insertLines(tx, id, lines, user.id);
      writeAudit(tx, { user_id: user.id, action: body.confirm ? 'confirm' : 'create', entity: 'sales_orders', entity_id: id, after: { order_no: row.order_no, customer_id: row.customer_id, ship_date: row.ship_date, lines: lines.map((l) => ({ item_id: l.item.id, qty: l.qty })) } });
    } else {
      const o = mustFind(tx.select().from(schema.sales_orders).where(eq(schema.sales_orders.id, existingId)).get(), '受注');
      if (o.status !== 'draft' && o.status !== 'confirmed') throw new HttpError(409, '下書き・確定済みの受注だけ変更できます');
      const before = detail(tx, existingId);
      // D-48：引当中・出荷済みの明細がある受注は、備考以外（得意先注文番号・明細・日付・得意先）を変えられない。備考だけの更新は明細に触れないので通す（D-47）
      const locked = hasShipmentActivity(tx, existingId);
      if (locked && !onlyNoteChanged(before, body, lines)) {
        throw new HttpError(409, '引当・出荷が済んだ明細がある受注は変更できません。引当を解除してから変更してください（変更できるのは備考だけです）');
      }
      id = existingId;
      // D-47：明細を全削除して作り直さない（解除済みの出荷明細が参照しているため。履歴とIDを残す）。品目ごとにその場で更新する。明細が同じなら触れない
      if (!structureUnchanged(before, body, lines)) syncLines(tx, id, lines, user.id);
      tx.update(schema.sales_orders).set({
        customer_id: body.customer_id, order_date: body.order_date, ship_date: body.ship_date, customer_order_no: body.customer_order_no, note: body.note,
        status: body.confirm ? 'confirmed' : o.status, updated_by: user.id,
      }).where(eq(schema.sales_orders.id, id)).run();
      writeAudit(tx, { user_id: user.id, action: 'update', entity: 'sales_orders', entity_id: id,
        before: { ship_date: before.ship_date, status: before.status, lines: before.lines.map((l) => ({ item_id: l.item_id, qty: l.qty })) },
        after: { ship_date: body.ship_date, lines: lines.map((l) => ({ item_id: l.item.id, qty: l.qty })) } });
    }
    return detail(tx, id);
  });
}

orders.post('/orders', requirePerm('order.write'), async (c) => c.json(saveOrder(c.var.db, c.get('user'), await readJson(c, salesOrderInput)), 201));
orders.put('/orders/:id', requirePerm('order.write'), async (c) => c.json(saveOrder(c.var.db, c.get('user'), await readJson(c, salesOrderInput), Number(c.req.param('id')))));

orders.post('/orders/:id/confirm', requirePerm('order.write'), (c) => {
  const db = c.var.db; const u = c.get('user'); const id = Number(c.req.param('id'));
  const o = mustFind(db.select().from(schema.sales_orders).where(eq(schema.sales_orders.id, id)).get(), '受注');
  if (o.status !== 'draft') throw new HttpError(409, '下書きの受注だけ確定できます');
  const n = db.select({ n: sql<number>`count(*)` }).from(schema.sales_order_lines).where(eq(schema.sales_order_lines.sales_order_id, id)).get()!.n;
  if (n === 0) throw new HttpError(422, '明細がない受注は確定できません');
  db.transaction((tx) => {
    tx.update(schema.sales_orders).set({ status: 'confirmed', updated_by: u.id }).where(eq(schema.sales_orders.id, id)).run();
    writeAudit(tx, { user_id: u.id, action: 'confirm', entity: 'sales_orders', entity_id: id, before: { status: 'draft' }, after: { status: 'confirmed' } });
  });
  return c.json(detail(db, id));
});

orders.post('/orders/:id/cancel', requirePerm('order.write'), async (c) => {
  const db = c.var.db; const u = c.get('user'); const id = Number(c.req.param('id'));
  const body = await readJson(c, orderCancelInput);
  const o = mustFind(db.select().from(schema.sales_orders).where(eq(schema.sales_orders.id, id)).get(), '受注');
  if (o.status === 'cancelled') throw new HttpError(409, 'すでに取消済みです');
  if (o.status === 'shipped') throw new HttpError(409, '出荷済みの受注は取り消せません（出荷取消は管理者：H02）');
  if (hasShipmentActivity(db, id)) throw new HttpError(409, '引当・出荷が済んだ明細がある受注は取り消せません。引当を解除してください');
  db.transaction((tx) => {
    tx.update(schema.sales_orders).set({ status: 'cancelled', updated_by: u.id }).where(eq(schema.sales_orders.id, id)).run();
    tx.update(schema.sales_order_lines).set({ status: 'cancelled', updated_by: u.id }).where(eq(schema.sales_order_lines.sales_order_id, id)).run();
    writeAudit(tx, { user_id: u.id, action: 'cancel', entity: 'sales_orders', entity_id: id, reason: body.reason, before: { status: o.status }, after: { status: 'cancelled' } });
  });
  return c.json(detail(db, id));
});

