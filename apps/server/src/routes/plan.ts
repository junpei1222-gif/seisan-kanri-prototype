// P01 生産計画ボード・P02 原材料所要量（3.5、D-10、4.4項8）。計算は domain（computePlan／computeRequirements）、ここはAPIの入出口。
import { Hono } from 'hono';
import { eq, inArray } from 'drizzle-orm';
import { schema, getBusinessDate } from '@koume/db';
import { computePlan, diffBom, addDays, isValidDate, type BomContentLite } from '@koume/domain';
import { planGenerateInput, productionOrderCreateInput, productionOrderUpdateInput, productionOrderReleaseInput } from '@koume/shared';
import { requirePerm, requireUser } from '../auth';
import { HttpError, mustFind, readJson, type AppEnv } from '../lib';
import {
  buildBoard, buildRequirements, createManualOrder, deleteOrder, generatePlan, loadPlanInput, releaseOrder, unreleaseOrder, updateOrder,
} from '../plan-service';

export const plan = new Hono<AppEnv>();
plan.use('/*', requireUser);

function range(c: { req: { query(k: string): string | undefined } }, T: string) {
  const from = c.req.query('from') ?? T;
  const to = c.req.query('to') ?? addDays(T, 7);
  if (!isValidDate(from) || !isValidDate(to)) throw new HttpError(400, '期間は実在する日付を YYYY-MM-DD 形式で指定してください');
  if (to < from) throw new HttpError(400, '期間の終わりは始まり以降にしてください');
  return { from, to };
}

// ---- P01：計算結果（再作成した場合に得られる計算の内訳）とボード ----
plan.get('/plan', (c) => {
  const db = c.var.db;
  const T = getBusinessDate(db);
  const { from, to } = range(c, T);
  // 計算の最終日 E は対象期間の最終日。業務日付より前から始まる期間でも、計算は業務日付 T から始める（4.4項8）
  const result = computePlan(loadPlanInput(db, T, to < T ? T : to));
  const board = buildBoard(db, T, from < T ? from : from, to, result, c.req.query('show_cancelled') === '1');
  const items = Object.fromEntries(db.select().from(schema.items).all().map((i) => [i.id, { id: i.id, code: i.code, name: i.name, is_set: i.is_set, item_type: i.item_type }]));
  const units = new Map(db.select().from(schema.units).all().map((u) => [u.id, u.name] as const));
  const unitOf = Object.fromEntries(db.select().from(schema.items).all().map((i) => [i.id, units.get(i.base_unit_id) ?? '']));
  return c.json({
    business_date: T, from, to, result, items, unit_of: unitOf,
    customers: Object.fromEntries(db.select().from(schema.customers).all().map((x) => [x.id, x.name])),
    lines: db.select().from(schema.production_lines).orderBy(schema.production_lines.code).all(),
    allergens: Object.fromEntries(db.select().from(schema.allergens).all().map((a) => [a.id, a.name])),
    ...board,
  });
});

// カードの配合版を押したときの「前版との差分」（閲覧専用：M03と同じ diffBom）
plan.get('/plan/version-diff/:versionId', (c) => {
  const db = c.var.db;
  const v = mustFind(db.select().from(schema.bom_versions).where(eq(schema.bom_versions.id, Number(c.req.param('versionId')))).get(), '配合の版');
  const prev = db.select().from(schema.bom_versions).where(eq(schema.bom_versions.product_item_id, v.product_item_id)).all()
    .filter((x) => x.version_no < v.version_no && x.status !== 'draft').sort((a, b) => b.version_no - a.version_no)[0] ?? null;
  const content = (ver: typeof v): BomContentLite => ({
    baseOutputQty: ver.base_output_qty, shelfLifeDays: ver.shelf_life_days,
    lines: db.select().from(schema.bom_lines).where(eq(schema.bom_lines.bom_version_id, ver.id)).all().map((l) => ({ componentItemId: l.component_item_id, qty: l.qty, lossRatePermille: l.loss_rate_permille })),
  });
  const itemIds = new Set<number>();
  const cur = content(v);
  const before = prev ? content(prev) : null;
  for (const l of [...cur.lines, ...(before?.lines ?? [])]) itemIds.add(l.componentItemId);
  const names = Object.fromEntries(db.select().from(schema.items).where(inArray(schema.items.id, [...itemIds])).all().map((i) => [i.id, { code: i.code, name: i.name }]));
  const units = new Map(db.select().from(schema.units).all().map((u) => [u.id, u.name] as const));
  const unitOf = Object.fromEntries(db.select().from(schema.items).where(inArray(schema.items.id, [...itemIds])).all().map((i) => [i.id, units.get(i.base_unit_id) ?? '']));
  return c.json({
    version: { id: v.id, version_no: v.version_no, shelf_life_days: v.shelf_life_days, base_output_qty: v.base_output_qty },
    previous: prev ? { id: prev.id, version_no: prev.version_no } : null,
    diff: before ? diffBom(before, cur) : null, names, unit_of: unitOf,
  });
});

plan.post('/plan/generate', requirePerm('plan.write'), async (c) => {
  const db = c.var.db;
  const body = await readJson(c, planGenerateInput);
  const T = getBusinessDate(db);
  if (body.to < T) throw new HttpError(422, '対象期間の最終日は業務日付以降にしてください');
  const r = generatePlan(db, c.get('user'), T, body.to);
  return c.json({ created: r.created, replaced: r.replaced, cases: r.result.cases.length }, 201);
});

// ---- 製造指示（案・確定済み）の操作 ----
plan.post('/production-orders', requirePerm('plan.write'), async (c) => c.json(createManualOrder(c.var.db, c.get('user'), await readJson(c, productionOrderCreateInput)), 201));
plan.put('/production-orders/:id', requirePerm('plan.write'), async (c) => c.json(updateOrder(c.var.db, c.get('user'), Number(c.req.param('id')), await readJson(c, productionOrderUpdateInput))));
plan.delete('/production-orders/:id', requirePerm('plan.write'), (c) => c.json(deleteOrder(c.var.db, c.get('user'), Number(c.req.param('id')))));
plan.post('/production-orders/:id/release', requirePerm('plan.write'), async (c) => {
  const db = c.var.db;
  const body = await readJson(c, productionOrderReleaseInput);
  return c.json(releaseOrder(db, c.get('user'), Number(c.req.param('id')), getBusinessDate(db), body.expected_bom_version_id));
});
plan.post('/production-orders/:id/unrelease', requirePerm('plan.write'), (c) => c.json(unreleaseOrder(c.var.db, c.get('user'), Number(c.req.param('id')))));

// ---- P02：原材料所要量 ----
plan.get('/requirements', (c) => {
  const db = c.var.db;
  const T = getBusinessDate(db);
  const { from, to } = range(c, T);
  const lineId = c.req.query('line_id') ? Number(c.req.query('line_id')) : null;
  return c.json(buildRequirements(db, T, from, to, lineId));
});
