// 単純なマスタのCRUD（得意先・仕入先・ライン・保管場所・アレルゲン・単位）と単位換算
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import type { SQLiteTable } from 'drizzle-orm/sqlite-core';
import { schema, writeAudit, type Db } from '@koume/db';
import { toBaseQty, fromBaseQty, breakdown, formatMilli, UnitError, countFactorWarning, resolveToBase, type ItemUnitCtx } from '@koume/domain';
import {
  customerInput, supplierInput, lineInput, locationInput, allergenInput, unitInput, unitConversionInput, type Permission,
} from '@koume/shared';
import { z } from 'zod';
import { requirePerm, requireUser } from '../auth';
import { HttpError, readJson, mustFind, itemUnitCtx, unitDimension, type AppEnv } from '../lib';

export const masters = new Hono<AppEnv>();
masters.use('/*', requireUser);

interface CrudOpts {
  path: string;
  table: SQLiteTable & { id: any };
  entity: string;
  perm: Permission;
  input: z.ZodType<any>;
  order?: any;
}

function crud(o: CrudOpts) {
  const t = o.table as any;
  masters.get(`/${o.path}`, (c) => c.json(c.var.db.select().from(t).orderBy(o.order ?? t.id).all()));
  masters.get(`/${o.path}/:id`, (c) => c.json(mustFind(c.var.db.select().from(t).where(eq(t.id, Number(c.req.param('id')))).get(), o.entity)));
  masters.post(`/${o.path}`, requirePerm(o.perm), async (c) => {
    const body = await readJson(c, o.input);
    const u = c.get('user');
    const db = c.var.db;
    const row = db.transaction((tx) => {
      const r = tx.insert(t).values({ ...body, created_by: u.id, updated_by: u.id }).returning().get();
      writeAudit(tx, { user_id: u.id, action: 'create', entity: o.entity, entity_id: r.id, after: r });
      return r;
    });
    return c.json(row, 201);
  });
  masters.put(`/${o.path}/:id`, requirePerm(o.perm), async (c) => {
    const id = Number(c.req.param('id'));
    const body = await readJson(c, o.input);
    const u = c.get('user');
    const db = c.var.db;
    const row = db.transaction((tx) => {
      const before = mustFind(tx.select().from(t).where(eq(t.id, id)).get(), o.entity);
      const r = tx.update(t).set({ ...body, updated_by: u.id }).where(eq(t.id, id)).returning().get();
      writeAudit(tx, { user_id: u.id, action: 'update', entity: o.entity, entity_id: id, before, after: r });
      return r;
    });
    return c.json(row);
  });
}

crud({ path: 'customers', table: schema.customers, entity: 'customers', perm: 'customer.write', input: customerInput, order: schema.customers.code });
crud({ path: 'suppliers', table: schema.suppliers, entity: 'suppliers', perm: 'supplier.write', input: supplierInput, order: schema.suppliers.code });
crud({ path: 'lines', table: schema.production_lines, entity: 'production_lines', perm: 'line.write', input: lineInput, order: schema.production_lines.code });
crud({ path: 'locations', table: schema.locations, entity: 'locations', perm: 'location.write', input: locationInput, order: schema.locations.code });
crud({ path: 'allergens', table: schema.allergens, entity: 'allergens', perm: 'allergen.write', input: allergenInput, order: schema.allergens.sort_order });
crud({ path: 'units', table: schema.units, entity: 'units', perm: 'unit.write', input: unitInput, order: schema.units.id });

// ---- 単位換算（M02） ----

function conversionWarnings(db: Db, itemId: number | null, fromUnitId: number): string[] {
  const w: string[] = [];
  if (itemId !== null) {
    const ctx = itemUnitCtx(db, itemId);
    if (countFactorWarning(ctx, fromUnitId)) w.push('個数の品目で、この換算は端数の個数になる場合があります（製造・引当・出荷は整数個に限ります）');
  }
  return w;
}

function validateConversion(db: Db, v: z.infer<typeof unitConversionInput>) {
  if (v.from_unit_id === v.to_unit_id) throw new HttpError(400, '換算元と換算先が同じです');
  if (v.item_id != null) {
    const it = mustFind(db.select().from(schema.items).where(eq(schema.items.id, v.item_id)).get(), '品目');
    if (v.to_unit_id !== it.base_unit_id) throw new HttpError(400, '品目別の換算先は、その品目の基準単位にしてください（D-08）');
    if (v.from_unit_id === it.base_unit_id) throw new HttpError(400, '基準単位自身の換算は登録できません');
  } else {
    if (unitDimension(db, v.from_unit_id) !== unitDimension(db, v.to_unit_id)) throw new HttpError(400, '共通換算は同じ種別の単位どうしで登録してください（例：kg と g）');
    if (v.is_approximate) throw new HttpError(400, '共通換算に概算は使えません（品目別の換算にだけ付けられます）');
  }
}

masters.get('/unit-conversions', (c) => {
  const itemId = c.req.query('item_id');
  const db = c.var.db;
  const rows = db.select().from(schema.unit_conversions).all();
  const f = itemId === undefined ? rows : itemId === 'common' ? rows.filter((r) => r.item_id === null) : rows.filter((r) => r.item_id === Number(itemId));
  return c.json(f);
});

masters.post('/unit-conversions', requirePerm('unit.write'), async (c) => {
  const body = await readJson(c, unitConversionInput);
  const db = c.var.db;
  validateConversion(db, body);
  const u = c.get('user');
  const row = db.transaction((tx) => {
    const r = tx.insert(schema.unit_conversions).values({ ...body, item_id: body.item_id ?? null, created_by: u.id, updated_by: u.id }).returning().get();
    writeAudit(tx, { user_id: u.id, action: 'create', entity: 'unit_conversions', entity_id: r.id, after: r });
    return r;
  });
  return c.json({ ...row, warnings: conversionWarnings(db, row.item_id, row.from_unit_id) }, 201);
});

masters.put('/unit-conversions/:id', requirePerm('unit.write'), async (c) => {
  const id = Number(c.req.param('id'));
  const body = await readJson(c, unitConversionInput);
  const db = c.var.db;
  validateConversion(db, body);
  const u = c.get('user');
  const row = db.transaction((tx) => {
    const before = mustFind(tx.select().from(schema.unit_conversions).where(eq(schema.unit_conversions.id, id)).get(), '単位換算');
    const r = tx.update(schema.unit_conversions).set({ ...body, item_id: body.item_id ?? null, updated_by: u.id }).where(eq(schema.unit_conversions.id, id)).returning().get();
    // 伝票側は換算後の数量(qty)と入力値を保存済みのため、係数を変えても既存伝票は変わらない（D-09）
    writeAudit(tx, { user_id: u.id, action: 'update', entity: 'unit_conversions', entity_id: id, before, after: r });
    return r;
  });
  return c.json({ ...row, warnings: conversionWarnings(db, row.item_id, row.from_unit_id) });
});

masters.delete('/unit-conversions/:id', requirePerm('unit.write'), (c) => {
  const id = Number(c.req.param('id'));
  const u = c.get('user');
  c.var.db.transaction((tx) => {
    const before = mustFind(tx.select().from(schema.unit_conversions).where(eq(schema.unit_conversions.id, id)).get(), '単位換算');
    tx.delete(schema.unit_conversions).where(eq(schema.unit_conversions.id, id)).run();
    writeAudit(tx, { user_id: u.id, action: 'delete', entity: 'unit_conversions', entity_id: id, before });
  });
  return c.json({ ok: true });
});

/** 換算テスト：「3ケース＝？個」「100個＝？箱」。単位A → 基準単位 → 単位B（割り算・四捨五入）。端数は包装の段で示す */
const testInput = z.object({ item_id: z.number().int(), value: z.union([z.string(), z.number()]), from_unit_id: z.number().int(), to_unit_id: z.number().int().optional() });
masters.post('/unit-conversions/test', async (c) => {
  const body = await readJson(c, testInput);
  const db = c.var.db;
  const ctx = itemUnitCtx(db, body.item_id);
  const units = db.select().from(schema.units).all();
  const uname = (id: number) => units.find((x) => x.id === id)?.name ?? '';
  try {
    const base = toBaseQty(body.value, body.from_unit_id, ctx, { purpose: 'estimate', integerOnly: false });
    const baseUnitId = ctx.baseUnitId;
    let result: { value: string; unit: string; approximate: boolean } | null = null;
    if (body.to_unit_id !== undefined) {
      const r = fromBaseQty(base.qty, body.to_unit_id, ctx);
      result = { value: formatMilli(r.valueMilli), unit: uname(body.to_unit_id), approximate: r.approximate || base.approximate };
    }
    // 包装の段（大きい単位から）。概算の単位は含めない
    const pkgUnits = units.filter((u) => u.id !== baseUnitId && resolveToBase(ctx, u.id) && !resolveToBase(ctx, u.id)!.approximate).map((u) => u.id);
    const bd = breakdown(base.qty, pkgUnits, ctx);
    const text = bd.parts.map((p) => `${p.count}${uname(p.unitId)}`).concat(bd.remainder ? [`${formatMilli(bd.remainder)}${uname(baseUnitId)}`] : []).join('＋');
    return c.json({
      base_qty: base.qty, base_display: `${formatMilli(base.qty)}${uname(baseUnitId)}`, approximate: base.approximate,
      result, breakdown_text: bd.parts.length ? text : '',
      warnings: base.qty % 1000 !== 0 && ctx.baseIsCount ? ['個数の品目で端数になります。製造・引当・出荷の数量入力にはできません（D-09）'] : [],
    });
  } catch (e) {
    if (e instanceof UnitError) throw new HttpError(422, e.message, { code: e.code });
    throw e;
  }
});

