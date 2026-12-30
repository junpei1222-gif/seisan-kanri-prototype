// M01 品目マスタ
import { itemChangeIssue } from '../item-protection';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { schema, writeAudit, getBusinessDate, type Db } from '@koume/db';
import { itemInput } from '@koume/shared';
import { requirePerm, requireUser } from '../auth';
import { HttpError, readJson, mustFind, unitDimension, evaluationDateOf, type AppEnv } from '../lib';
import { makeAllergenResolver, deriveAllergens, loadBomVersionsLite, activeVersionAt } from '../derive';

export const items = new Hono<AppEnv>();
items.use('/*', requireUser);

function allergenRows(db: Db, itemId: number) {
  return db.select({ allergen_id: schema.item_allergens.allergen_id, source: schema.item_allergens.source, note: schema.item_allergens.note })
    .from(schema.item_allergens).where(eq(schema.item_allergens.item_id, itemId)).all();
}

items.get('/items', (c) => {
  const db = c.var.db;
  const type = c.req.query('type');
  const q = (c.req.query('q') ?? '').trim();
  const active = c.req.query('active');
  let rows = db.select().from(schema.items).orderBy(schema.items.code).all();
  if (type) rows = rows.filter((r) => r.item_type === type);
  if (active === '1') rows = rows.filter((r) => r.is_active);
  if (active === '0') rows = rows.filter((r) => !r.is_active);
  if (q) rows = rows.filter((r) => r.code.includes(q) || r.name.includes(q));
  const ia = db.select().from(schema.item_allergens).all();
  const derive = makeAllergenResolver(db, getBusinessDate(db));
  return c.json(rows.map((r) => ({ ...r,
    derived_allergens: r.item_type === 'product' || r.item_type === 'intermediate' ? derive(r.id) : null,
    allergens: ia.filter((a) => a.item_id === r.id).map((a) => ({ allergen_id: a.allergen_id, source: a.source })) })));
});

items.get('/items/:id', (c) => {
  const db = c.var.db;
  const id = Number(c.req.param('id'));
  const it = mustFind(db.select().from(schema.items).where(eq(schema.items.id, id)).get(), '品目');
  const today = getBusinessDate(db);
  const evalDate = evaluationDateOf(c, today); // D-32：既定は業務日付
  const versions = loadBomVersionsLite(db);
  const cur = activeVersionAt(versions, id, evalDate);
  const derived = it.item_type === 'product' || it.item_type === 'intermediate' ? deriveAllergens(db, id, evalDate) : null;
  return c.json({
    ...it, allergens: allergenRows(db, id), derived_allergens: derived, derived_from_version_no: cur?.versionNo ?? null,
    conversions: db.select().from(schema.unit_conversions).where(eq(schema.unit_conversions.item_id, id)).all(),
  });
});

function validateItem(db: Db, v: ReturnType<typeof itemInput.parse>, existingId?: number) {
  const base = unitDimension(db, v.base_unit_id);
  if (!base) throw new HttpError(400, '基準単位が見つかりません');
  if (!unitDimension(db, v.default_unit_id)) throw new HttpError(400, '既定の入出力単位が見つかりません');
  if (base === 'count') {
    for (const [k, label] of [['safety_stock_qty', '安全在庫'], ['lot_size_min_qty', 'ロットサイズ（最小）'], ['lot_size_step_qty', 'ロットサイズ（刻み）']] as const)
      if (v[k] % 1000 !== 0) throw new HttpError(400, `${label}は個数の品目では整数で入力してください`);
  }
  // 手動の含有追加・注意喚起は製品・中間品にだけ付けられる。原材料等は material のみ（D-12）
  for (const a of v.allergens) {
    if ((v.item_type === 'material' || v.item_type === 'packaging') && a.source !== 'material')
      throw new HttpError(400, '原材料・資材のアレルゲンは「原材料として含有」だけ指定できます');
    if ((v.item_type === 'product' || v.item_type === 'intermediate') && a.source === 'material')
      throw new HttpError(400, '製品・中間品の含有は配合から自動導出されます。手動の含有追加か注意喚起を指定してください（D-12）');
  }
  const seen = new Set<number>();
  for (const a of v.allergens) { if (seen.has(a.allergen_id)) throw new HttpError(400, '同じアレルゲンを重複して指定できません'); seen.add(a.allergen_id); }
  if (existingId !== undefined) {
    const cur = mustFind(db.select().from(schema.items).where(eq(schema.items.id, existingId)).get(), '品目');
    const issue = itemChangeIssue(db, cur, v);
    if (issue) throw new HttpError(409, issue.message);
  }
}

function saveAllergens(db: Pick<Db, 'delete' | 'insert'>, itemId: number, list: { allergen_id: number; source: 'material' | 'manual' | 'advisory'; note?: string }[], userId: number) {
  db.delete(schema.item_allergens).where(eq(schema.item_allergens.item_id, itemId)).run();
  for (const a of list) db.insert(schema.item_allergens).values({ item_id: itemId, allergen_id: a.allergen_id, source: a.source, note: a.note ?? '', created_by: userId, updated_by: userId }).run();
}

items.post('/items', requirePerm('item.write'), async (c) => {
  const body = await readJson(c, itemInput);
  const db = c.var.db;
  validateItem(db, body);
  const u = c.get('user');
  const { allergens, ...cols } = body;
  const row = db.transaction((tx) => {
    const r = tx.insert(schema.items).values({ ...cols, shelf_life_days: cols.shelf_life_days ?? null, created_by: u.id, updated_by: u.id }).returning().get();
    saveAllergens(tx, r.id, allergens, u.id);
    writeAudit(tx, { user_id: u.id, action: 'create', entity: 'items', entity_id: r.id, after: { ...r, allergens } });
    return r;
  });
  return c.json(row, 201);
});

items.put('/items/:id', requirePerm('item.write'), async (c) => {
  const id = Number(c.req.param('id'));
  const body = await readJson(c, itemInput);
  const db = c.var.db;
  validateItem(db, body, id);
  const u = c.get('user');
  const { allergens, ...cols } = body;
  const row = db.transaction((tx) => {
    const before = mustFind(tx.select().from(schema.items).where(eq(schema.items.id, id)).get(), '品目');
    const beforeAll = allergenRows(tx as never, id);
    const r = tx.update(schema.items).set({ ...cols, shelf_life_days: cols.shelf_life_days ?? null, updated_by: u.id }).where(eq(schema.items.id, id)).returning().get();
    saveAllergens(tx, id, allergens, u.id);
    // 期限は作成時にロットへ確定保存されるため、品目の日数を変えても既存ロットは変わらない（D-03）
    writeAudit(tx, { user_id: u.id, action: 'update', entity: 'items', entity_id: id, before: { ...before, allergens: beforeAll }, after: { ...r, allergens } });
    return r;
  });
  return c.json(row);
});

