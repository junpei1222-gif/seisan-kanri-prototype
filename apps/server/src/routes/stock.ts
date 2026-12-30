// 入荷（I01）・在庫一覧（I02）・在庫調整／廃棄／移動（I03）・ロットのラベル。判定は domain、更新は stock-service／@koume/db。
import { Hono } from 'hono';
import { and, desc, eq, inArray } from 'drizzle-orm';
import QRCode from 'qrcode';
import { schema, getBusinessDate, getSetting, writeAudit, holdLot, releaseLotHold, verifyBalances, rebuildBalances, StockError, type Db } from '@koume/db';
import {
  checkLotUsable, lotExpiryView, lotAllergensConfirmed, fefoSort, diffDays, availableQty, formatMilli, type CheckLotLite, type LotReject, type FefoCandidate,
} from '@koume/domain';
import { receiptInput, stockOpInput, lotHoldInput, lotExpiryConfirmInput } from '@koume/shared';
import { requirePerm, requireUser } from '../auth';
import { HttpError, mustFind, readJson, type AppEnv } from '../lib';
import { receiveMaterials, confirmLotExpiry, applyStockOperation } from '../stock-service';

export const stock = new Hono<AppEnv>();
stock.use('/*', requireUser);

type LotRow = typeof schema.lots.$inferSelect;

/** domain の使用可否判定に渡す形へ */
function lotLite(l: LotRow): CheckLotLite {
  return { status: l.status, expiryConfirmed: l.expiry_confirmed, expiryType: l.expiry_type, allergensConfirmed: lotAllergensConfirmed(l), expiryDate: l.expiry_date, usableFrom: l.usable_from, madeOn: l.made_on };
}

type ExpiryState = 'none' | 'unconfirmed' | 'expired' | 'warning' | 'ok';
function expiryState(lot: LotRow, today: string, warnDays: number): ExpiryState {
  const expiry = lot.expiry_date;
  if (expiry === null) return lot.expiry_type === 'none' ? 'none' : 'unconfirmed';
  if (expiry < today) return 'expired';
  return diffDays(expiry, today) <= warnDays ? 'warning' : 'ok';
}

// ---------- I02 在庫一覧（ロット×保管場所） ----------

stock.get('/stock', (c) => {
  const db = c.var.db;
  const today = getBusinessDate(db);
  const warn = getSetting<number>(db, 'expiry_warning_days') ?? 7;
  const q = c.req.query();
  const status = q.status ?? 'all';
  const rows = db.select({
    b: schema.inventory_balances, lot: schema.lots, item: schema.items, loc: schema.locations, unit_name: schema.units.name, supplier_name: schema.suppliers.name,
  }).from(schema.inventory_balances)
    .innerJoin(schema.lots, eq(schema.lots.id, schema.inventory_balances.lot_id))
    .innerJoin(schema.items, eq(schema.items.id, schema.lots.item_id))
    .innerJoin(schema.locations, eq(schema.locations.id, schema.inventory_balances.location_id))
    .innerJoin(schema.units, eq(schema.units.id, schema.items.base_unit_id))
    .leftJoin(schema.suppliers, eq(schema.suppliers.id, schema.lots.supplier_id)).all();

  const list = rows.map(r => ({ ...r, lot: { ...r.lot, ...lotExpiryView(r.lot) } })).filter((r) => {
    if (q.include_zero !== '1' && r.b.qty === 0) return false;
    if (q.item_id && r.item.id !== Number(q.item_id)) return false;
    if (q.item_type && r.item.item_type !== q.item_type) return false;
    if (q.location_id && r.loc.id !== Number(q.location_id)) return false;
    if (status !== 'all' && r.lot.status !== status) return false;
    if (q.expiry_from && (r.lot.expiry_date === null || r.lot.expiry_date < q.expiry_from)) return false;
    if (q.expiry_to && (r.lot.expiry_date === null || r.lot.expiry_date > q.expiry_to)) return false;
    if (q.unconfirmed === '1' && r.lot.expiry_confirmed) return false;
    if (q.q && !(r.item.code.includes(q.q) || r.item.name.includes(q.q) || r.lot.lot_no.includes(q.q))) return false;
    return true;
  });

  // 品目コード順 → FEFO（期限の早い順。期限なしは最後 → 製造日 → ロット番号 → 場所）。品目ごとの合計行を付ける
  const ordered = [...list].sort((a, b) => (a.item.code < b.item.code ? -1 : a.item.code > b.item.code ? 1 : 0));
  const byItem = new Map<number, typeof list>();
  for (const r of ordered) byItem.set(r.item.id, [...(byItem.get(r.item.id) ?? []), r]);
  const out: Record<string, unknown>[] = [];
  const totals: Record<string, unknown>[] = [];
  for (const group of byItem.values()) {
    const cands = group.map((r) => ({
      r, lotId: r.lot.id, lotNo: r.lot.lot_no, expiryDate: r.lot.expiry_date, madeOn: r.lot.made_on, locationId: r.loc.id, locationCode: r.loc.code,
      isDefaultLocation: r.item.default_location_id === r.loc.id, isShippingLocation: r.loc.location_type === 'shipping',
    } satisfies FefoCandidate & { r: (typeof list)[number] }));
    let qty = 0, allocated = 0, reserved = 0;
    for (const { r } of fefoSort(cands, 'consume')) {
      const bal = { qty: r.b.qty, allocatedQty: r.b.allocated_qty, reservedQty: r.b.reserved_qty };
      const check = checkLotUsable({ lot: lotLite(r.lot), balance: bal, purpose: 'consume', targetDate: today });
      const reasons: LotReject[] = check.reasons;
      qty += r.b.qty; allocated += r.b.allocated_qty; reserved += r.b.reserved_qty;
      out.push({
        balance_id: r.b.id, lot_id: r.lot.id, lot_no: r.lot.lot_no, item_id: r.item.id, item_code: r.item.code, item_name: r.item.name, item_type: r.item.item_type,
        unit_name: r.unit_name, base_unit_id: r.item.base_unit_id, location_id: r.loc.id, location_code: r.loc.code, location_name: r.loc.name,
        qty: r.b.qty, allocated_qty: r.b.allocated_qty, reserved_qty: r.b.reserved_qty, available_qty: availableQty({ ...bal }),
        made_on: r.lot.made_on, usable_from: r.lot.usable_from, expiry_date: r.lot.expiry_date,
        days_left: r.lot.expiry_date ? diffDays(r.lot.expiry_date, today) : null, expiry_state: expiryState(r.lot, today, warn),
        expiry_type: r.lot.expiry_type, expiry_confirmed: r.lot.expiry_confirmed, allergens_confirmed: lotAllergensConfirmed(r.lot), status: r.lot.status, hold_reason: r.lot.hold_reason,
        origin: r.lot.origin, supplier_name: r.supplier_name, supplier_lot_no: r.lot.supplier_lot_no,
        usable: check.usable, unusable_reasons: reasons,
      });
    }
    const first = group[0]!;
    totals.push({ item_id: first.item.id, item_code: first.item.code, item_name: first.item.name, unit_name: first.unit_name, base_unit_id: first.item.base_unit_id, lot_count: new Set(group.map((r) => r.lot.id)).size, qty, allocated_qty: allocated, reserved_qty: reserved, available_qty: qty - allocated - reserved });
  }
  return c.json({ business_date: today, expiry_warning_days: warn, rows: out, totals });
});

// ---------- 残高と履歴の突き合わせ（D-01） ----------

stock.get('/stock/balance-check', (c) => {
  const diffs = verifyBalances(c.var.db);
  return c.json({ ok: diffs.length === 0, diffs });
});

stock.post('/stock/balance-rebuild', requirePerm('stock.rebuild'), (c) => {
  const u = c.get('user');
  try {
    const r = c.var.db.transaction((tx) => {
      const res = rebuildBalances(tx, u.id);
      if (res.fixed > 0) writeAudit(tx, { user_id: u.id, action: 'update', entity: 'inventory_balances', reason: '履歴からの再計算で残高を修復', after: { fixed: res.fixed, diffs: res.diffs } });
      return res;
    });
    return c.json({ fixed: r.fixed, diffs: r.diffs });
  } catch (e) {
    if (e instanceof StockError) throw new HttpError(409, e.message);
    throw e;
  }
});

// ---------- ロットの詳細・検索・ラベル ----------

function lotDetail(db: Db, lot: LotRow) {
  const today = getBusinessDate(db);
  const item = db.select().from(schema.items).where(eq(schema.items.id, lot.item_id)).get()!;
  const unit = db.select().from(schema.units).where(eq(schema.units.id, item.base_unit_id)).get()!;
  const supplier = lot.supplier_id ? db.select().from(schema.suppliers).where(eq(schema.suppliers.id, lot.supplier_id)).get() : undefined;
  const balances = db.select({ b: schema.inventory_balances, loc: schema.locations }).from(schema.inventory_balances)
    .innerJoin(schema.locations, eq(schema.locations.id, schema.inventory_balances.location_id))
    .where(eq(schema.inventory_balances.lot_id, lot.id)).all()
    .map((r) => ({
      location_id: r.loc.id, location_code: r.loc.code, location_name: r.loc.name, is_default: item.default_location_id === r.loc.id,
      qty: r.b.qty, allocated_qty: r.b.allocated_qty, reserved_qty: r.b.reserved_qty, available_qty: availableQty({ qty: r.b.qty, allocatedQty: r.b.allocated_qty, reservedQty: r.b.reserved_qty }),
    }))
    .sort((a, b) => Number(b.is_default) - Number(a.is_default) || (a.location_code < b.location_code ? -1 : 1)); // 既定場所 → その他（4.4項9）
  const total = balances.reduce((s, b) => s + b.qty, 0);
  const txs = db.select({ t: schema.inventory_transactions, loc_name: schema.locations.name, user_name: schema.users.name, unit_name: schema.units.name })
    .from(schema.inventory_transactions)
    .innerJoin(schema.locations, eq(schema.locations.id, schema.inventory_transactions.location_id))
    .leftJoin(schema.users, eq(schema.users.id, schema.inventory_transactions.user_id))
    .leftJoin(schema.units, eq(schema.units.id, schema.inventory_transactions.input_unit_id))
    .where(eq(schema.inventory_transactions.lot_id, lot.id)).orderBy(desc(schema.inventory_transactions.id)).all()
    .map((r) => ({ ...r.t, location_name: r.loc_name, user_name: r.user_name, input_unit_name: r.unit_name }));
  const check = checkLotUsable({ lot: lotLite(lot), purpose: 'consume', targetDate: today });
  const allergenNames = lot.allergen_ids.length
    ? db.select().from(schema.allergens).where(inArray(schema.allergens.id, lot.allergen_ids)).all().map((a) => a.name)
    : [];
  return {
    lot, expiry: lotExpiryView(lot), item: { id: item.id, code: item.code, name: item.name, item_type: item.item_type, expiry_type: item.expiry_type, lot_expiry_type: lot.expiry_type, base_unit_id: item.base_unit_id, storage_temp: item.storage_temp },
    unit_name: unit.name, supplier_name: supplier?.name ?? null, balances, total_qty: total, transactions: txs,
    usable: check.usable, unusable_reasons: check.reasons, allergens_confirmed: lotAllergensConfirmed(lot), allergen_names: allergenNames, business_date: today,
  };
}

stock.get('/lots/by-no/:lotNo', (c) => {
  const no = decodeURIComponent(c.req.param('lotNo')).trim();
  const db = c.var.db;
  const lot = db.select().from(schema.lots).where(eq(schema.lots.lot_no, no)).get() ?? db.select().from(schema.lots).where(eq(schema.lots.lot_no, no.toUpperCase())).get();
  return c.json(lotDetail(db, mustFind(lot, 'ロット')));
});

stock.get('/lots/:id', (c) => {
  const db = c.var.db;
  return c.json(lotDetail(db, mustFind(db.select().from(schema.lots).where(eq(schema.lots.id, Number(c.req.param('id')))).get(), 'ロット')));
});

/** ラベル（QR付き）の内容。QRにはロット番号を入れる（QR読取でロット番号を入力する運用：I03・H02・T03）。製造ロット（製品ラベル）は製造日・ライン・数量を出す */
stock.get('/lots/:id/label', async (c) => {
  const db = c.var.db;
  const lot = mustFind(db.select().from(schema.lots).where(eq(schema.lots.id, Number(c.req.param('id')))).get(), 'ロット');
  const item = db.select().from(schema.items).where(eq(schema.items.id, lot.item_id)).get()!;
  const supplier = lot.supplier_id ? db.select().from(schema.suppliers).where(eq(schema.suppliers.id, lot.supplier_id)).get() : undefined;
  const receipt = lot.material_receipt_id ? db.select().from(schema.material_receipts).where(eq(schema.material_receipts.id, lot.material_receipt_id)).get() : undefined;
  const baseUnit = db.select().from(schema.units).where(eq(schema.units.id, item.base_unit_id)).get()!;
  const unitName = (id: number | null) => (id ? db.select().from(schema.units).where(eq(schema.units.id, id)).get()?.name ?? '' : '');
  let loc = receipt ? db.select().from(schema.locations).where(eq(schema.locations.id, receipt.location_id)).get() : undefined;
  let qtyText = receipt?.input_qty != null && receipt.input_unit_id
    ? `${formatMilli(receipt.input_qty)} ${unitName(receipt.input_unit_id)}`
    : receipt ? `${formatMilli(receipt.qty)} ${baseUnit.name}` : null;
  let lineName: string | null = null;
  let orderNo: string | null = null;
  if (lot.origin === 'produced' && lot.production_result_id) {
    // 製品ラベル：今回分の数量（登録時の換算後。入力単位の内訳があれば併記）、入庫先、製造ライン
    const res = db.select().from(schema.production_results).where(eq(schema.production_results.id, lot.production_result_id)).get();
    const po = res ? db.select().from(schema.production_orders).where(eq(schema.production_orders.id, res.production_order_id)).get() : undefined;
    const ln = po?.production_line_id ? db.select().from(schema.production_lines).where(eq(schema.production_lines.id, po.production_line_id)).get() : undefined;
    const tx = db.select().from(schema.inventory_transactions).where(and(eq(schema.inventory_transactions.ref_type, 'production_results'), eq(schema.inventory_transactions.ref_id, lot.production_result_id), eq(schema.inventory_transactions.tx_type, 'produce'))).get();
    loc = tx ? db.select().from(schema.locations).where(eq(schema.locations.id, tx.location_id)).get() : loc;
    lineName = ln?.name ?? null;
    orderNo = po?.order_no ?? null;
    if (res) {
      const units = new Map(db.select().from(schema.units).all().map((u) => [u.code, u.name] as const));
      const parts = Object.entries(res.good_input ?? {}).map(([k, n]) => `${n}${units.get(k) ?? k}`).join('＋');
      qtyText = `${formatMilli(res.good_qty)} ${baseUnit.name}${parts ? `（${parts}）` : ''}`;
    }
  }
  const allergenNames = lot.allergen_ids.length ? db.select().from(schema.allergens).where(inArray(schema.allergens.id, lot.allergen_ids)).all().map((a) => a.name) : [];
  const svg = await QRCode.toString(lot.lot_no, { type: 'svg', margin: 0, errorCorrectionLevel: 'M' });
  return c.json({
    lot_id: lot.id, lot_no: lot.lot_no, origin: lot.origin, item_code: item.code, item_name: item.name, made_on: lot.made_on, usable_from: lot.usable_from, ...lotExpiryView(lot),
    supplier_name: supplier?.name ?? null, supplier_lot_no: lot.supplier_lot_no, qty_text: qtyText, location_name: loc?.name ?? null, line_name: lineName, production_order_no: orderNo,
    storage_temp: item.storage_temp, allergens: lotAllergensConfirmed(lot) ? allergenNames : null, qr_text: lot.lot_no, qr_svg: svg,
  });
});

// ---------- I01 原材料入荷 ----------

stock.post('/receipts', requirePerm('stock.receive'), async (c) => {
  const body = await readJson(c, receiptInput);
  const db = c.var.db;
  const lots = receiveMaterials(db, c.get('user'), body, getBusinessDate(db));
  return c.json({ lots }, 201);
});

stock.get('/receipts', (c) => {
  const db = c.var.db;
  const limit = Math.min(Number(c.req.query('limit') ?? 30) || 30, 200);
  const rows = db.select({
    rc: schema.material_receipts, lot: schema.lots, item_name: schema.items.name, item_code: schema.items.code, supplier_name: schema.suppliers.name,
    location_name: schema.locations.name, unit_name: schema.units.name,
  }).from(schema.material_receipts)
    .innerJoin(schema.lots, eq(schema.lots.material_receipt_id, schema.material_receipts.id))
    .innerJoin(schema.items, eq(schema.items.id, schema.material_receipts.item_id))
    .leftJoin(schema.suppliers, eq(schema.suppliers.id, schema.material_receipts.supplier_id))
    .innerJoin(schema.locations, eq(schema.locations.id, schema.material_receipts.location_id))
    .leftJoin(schema.units, eq(schema.units.id, schema.material_receipts.input_unit_id))
    .orderBy(desc(schema.material_receipts.id)).limit(limit).all();
  return c.json(rows.map((r) => ({
    receipt_id: r.rc.id, receipt_no: r.rc.receipt_no, received_on: r.rc.received_on, item_code: r.item_code, item_name: r.item_name, supplier_name: r.supplier_name,
    qty: r.rc.qty, input_qty: r.rc.input_qty, input_unit_name: r.unit_name, location_name: r.location_name, inspection: r.rc.inspection,
    lot_id: r.lot.id, lot_no: r.lot.lot_no, ...lotExpiryView(r.lot),
  })));
});

// ---------- I02 保留・保留解除・期限の確認 ----------

stock.post('/lots/:id/hold', requirePerm('lot.hold'), async (c) => {
  const id = Number(c.req.param('id'));
  const body = await readJson(c, lotHoldInput);
  const u = c.get('user');
  try {
    const result = c.var.db.transaction((tx) => {
      const lot = mustFind(tx.select().from(schema.lots).where(eq(schema.lots.id, id)).get(), 'ロット');
      if (lot.status === 'hold') throw new HttpError(409, 'すでに保留中です');
      if (lot.status === 'disposed') throw new HttpError(409, '廃棄済みのロットは保留にできません');
      return holdLot(tx, id, u.id, body.reason);
    });
    return c.json(result);
  } catch (e) {
    if (e instanceof StockError) throw new HttpError(409, e.message);
    throw e;
  }
});

stock.post('/lots/:id/release', requirePerm('lot.hold'), async (c) => {
  const id = Number(c.req.param('id'));
  const body = await readJson(c, lotHoldInput);
  const u = c.get('user');
  c.var.db.transaction((tx) => {
    const lot = mustFind(tx.select().from(schema.lots).where(eq(schema.lots.id, id)).get(), 'ロット');
    if (lot.status !== 'hold') throw new HttpError(409, '保留中のロットではありません');
    releaseLotHold(tx, id, u.id, body.reason);
  });
  return c.json({ ok: true, note: '引当・投入予約は自動では戻りません。出荷引当（H01）で再引当してください' });
});

stock.post('/lots/:id/expiry-confirm', requirePerm('lot.expiry_confirm'), async (c) => {
  const body = await readJson(c, lotExpiryConfirmInput);
  return c.json(confirmLotExpiry(c.var.db, c.get('user'), Number(c.req.param('id')), body));
});

// ---------- I03 在庫調整・廃棄・移動 ----------

stock.post('/stock/operations', requirePerm('stock.adjust'), async (c) => {
  const body = await readJson(c, stockOpInput);
  return c.json(applyStockOperation(c.var.db, c.get('user'), body), 201);
});
