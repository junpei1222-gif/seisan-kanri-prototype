// M03 配合（BOM）・版管理（D-07、D-22）。判定は domain（checkActivation など）に任せ、ここではDBの読み書きだけ行う
import { Hono } from 'hono';
import { eq, and, desc, inArray } from 'drizzle-orm';
import { schema, writeAudit, getBusinessDate, nowIso, type Db } from '@koume/db';
import {
  checkActivation, checkEndDateChange, checkRetire, diffBom, selectBomVersion, toBaseQty, resolveToBase, parseDecimalToMilli, UnitError,
  type OrderRef, type ItemLite, type BomVersionLite,
} from '@koume/domain';
import { bomActivateInput, bomEndDateInput, bomRetireInput, bomVersionInput, bomCreateInput } from '@koume/shared';
import { requirePerm, requireUser } from '../auth';
import { HttpError, readJson, mustFind, itemUnitCtx, loadConversionRows, evaluationDateOf, type AppEnv } from '../lib';
import { deriveAllergens, loadBomVersionsLite } from '../derive';

export const boms = new Hono<AppEnv>();
boms.use('/*', requireUser);

const orderRefs = (db: Db, itemId?: number): OrderRef[] =>
  db.select().from(schema.production_orders).where(itemId === undefined ? undefined : eq(schema.production_orders.item_id, itemId)).all()
    .map((o) => ({ id: o.id, orderNo: o.order_no, itemId: o.item_id, bomVersionId: o.bom_version_id, plannedDate: o.planned_date, status: o.status }));

const liteOf = (v: typeof schema.bom_versions.$inferSelect): BomVersionLite => ({
  id: v.id, productItemId: v.product_item_id, versionNo: v.version_no, status: v.status, effectiveFrom: v.effective_from, effectiveTo: v.effective_to,
});

function linesOf(db: Db, versionId: number) {
  return db.select({
    line: schema.bom_lines, component_code: schema.items.code, component_name: schema.items.name, component_type: schema.items.item_type, component_is_set: schema.items.is_set,
  }).from(schema.bom_lines).innerJoin(schema.items, eq(schema.items.id, schema.bom_lines.component_item_id))
    .where(eq(schema.bom_lines.bom_version_id, versionId)).orderBy(schema.bom_lines.seq).all()
    .map((r) => ({ ...r.line, component_code: r.component_code, component_name: r.component_name, component_type: r.component_type, component_is_set: r.component_is_set }));
}

// 製品・中間品の一覧と、版の要約
boms.get('/bom-products', (c) => {
  const db = c.var.db;
  const today = getBusinessDate(db);
  const prods = db.select().from(schema.items).where(inArray(schema.items.item_type, ['product', 'intermediate'])).orderBy(schema.items.code).all();
  const vs = db.select().from(schema.bom_versions).orderBy(schema.bom_versions.version_no).all();
  const lite = loadBomVersionsLite(db);
  return c.json(prods.map((p) => {
    let cur: BomVersionLite | null = null;
    try { cur = selectBomVersion(lite, p.id, today); } catch { cur = null; }
    return {
      id: p.id, code: p.code, name: p.name, item_type: p.item_type, is_set: p.is_set, is_active: p.is_active,
      current_version_no: cur?.versionNo ?? null,
      versions: vs.filter((v) => v.product_item_id === p.id).map((v) => ({ id: v.id, version_no: v.version_no, status: v.status, effective_from: v.effective_from, effective_to: v.effective_to })),
    };
  }));
});

function detail(db: Db, id: number, evalDate?: string) {
  const v = mustFind(db.select().from(schema.bom_versions).where(eq(schema.bom_versions.id, id)).get(), '配合の版');
  const product = mustFind(db.select().from(schema.items).where(eq(schema.items.id, v.product_item_id)).get(), '製品');
  // 含有の導出は評価日を明示する（D-32）：既定は業務日付。子（中間品・構成製品）の版は評価日の有効版で選ぶ
  const evaluationDate = evalDate ?? getBusinessDate(db);
  const lines = linesOf(db, id);
  const derived = deriveAllergens(db, product.id, evaluationDate, lines.map((l) => l.component_item_id));
  // 前版（版番号が1つ小さい版）との差分
  const prev = db.select().from(schema.bom_versions)
    .where(and(eq(schema.bom_versions.product_item_id, product.id))).orderBy(desc(schema.bom_versions.version_no)).all()
    .find((x) => x.version_no < v.version_no);
  let diff = null;
  if (prev) {
    const pl = linesOf(db, prev.id);
    const d = diffBom(
      { baseOutputQty: prev.base_output_qty, shelfLifeDays: prev.shelf_life_days, lines: pl.map((l) => ({ componentItemId: l.component_item_id, qty: l.qty, lossRatePermille: l.loss_rate_permille })) },
      { baseOutputQty: v.base_output_qty, shelfLifeDays: v.shelf_life_days, lines: lines.map((l) => ({ componentItemId: l.component_item_id, qty: l.qty, lossRatePermille: l.loss_rate_permille })) },
    );
    const info = (l: ReturnType<typeof linesOf>[number] | undefined) => (l ? { qty: l.qty, input_qty: l.input_qty, input_unit_id: l.input_unit_id, loss_rate_permille: l.loss_rate_permille } : null);
    diff = {
      against_version_id: prev.id, against_version_no: prev.version_no, base_output_changed: d.baseOutputChanged, shelf_life_changed: d.shelfLifeChanged,
      before_base_output_qty: prev.base_output_qty, before_shelf_life_days: prev.shelf_life_days,
      lines: d.lines.map((l) => {
        const src = lines.find((x) => x.component_item_id === l.componentItemId) ?? pl.find((x) => x.component_item_id === l.componentItemId)!;
        return {
          kind: l.kind, component_item_id: l.componentItemId, component_code: src.component_code, component_name: src.component_name,
          before: info(pl.find((x) => x.component_item_id === l.componentItemId)), after: info(lines.find((x) => x.component_item_id === l.componentItemId)),
        };
      }),
    };
  }
  const orders = orderRefs(db, product.id).filter((o) => o.bomVersionId === id);
  return { version: v, product, lines, derived_allergens: derived, diff, used_by_orders: orders.length };
}

boms.get('/boms/:id', (c) => c.json(detail(c.var.db, Number(c.req.param('id')), evaluationDateOf(c, getBusinessDate(c.var.db)))));

/** 新しい下書き版を作る（既存版のコピー、または空） */
boms.post('/boms', requirePerm('bom.edit'), async (c) => {
  const body = await readJson(c, bomCreateInput);
  const db = c.var.db;
  const u = c.get('user');
  const product = mustFind(db.select().from(schema.items).where(eq(schema.items.id, body.product_item_id)).get(), '品目');
  if (product.item_type !== 'product' && product.item_type !== 'intermediate') throw new HttpError(400, '配合を持てるのは製品・中間品です');
  const id = db.transaction((tx) => {
    const all = tx.select().from(schema.bom_versions).where(eq(schema.bom_versions.product_item_id, product.id)).all();
    if (all.some((v) => v.status === 'draft')) throw new HttpError(409, 'すでに下書きの版があります。先にその版を有効化または削除してください');
    const next = all.reduce((m, v) => Math.max(m, v.version_no), 0) + 1;
    const src = body.copy_from_version_id ? mustFind(tx.select().from(schema.bom_versions).where(eq(schema.bom_versions.id, body.copy_from_version_id)).get(), 'コピー元の版') : null;
    if (src && src.product_item_id !== product.id) throw new HttpError(400, '別の製品の版はコピーできません');
    const nv = tx.insert(schema.bom_versions).values({
      product_item_id: product.id, version_no: next, status: 'draft', base_output_qty: src?.base_output_qty ?? 1000 * (product.is_set ? 1 : 100),
      shelf_life_days: src?.shelf_life_days ?? null, change_reason: src ? `第${src.version_no}版をコピー` : '', created_by: u.id, updated_by: u.id,
    }).returning().get();
    if (src) {
      for (const l of linesOf(tx as never, src.id)) {
        tx.insert(schema.bom_lines).values({
          bom_version_id: nv.id, seq: l.seq, component_item_id: l.component_item_id, qty: l.qty, input_qty: l.input_qty, input_unit_id: l.input_unit_id,
          loss_rate_permille: l.loss_rate_permille, unit_price: l.unit_price, note: l.note, created_by: u.id, updated_by: u.id,
        }).run();
      }
    }
    writeAudit(tx, { user_id: u.id, action: 'create', entity: 'bom_versions', entity_id: nv.id, after: { product_item_id: product.id, version_no: next, copy_from: src?.id ?? null } });
    return nv.id;
  });
  return c.json(detail(db, id), 201);
});

/** 下書き版の内容を保存する（ヘッダと明細を丸ごと置き換え） */
boms.put('/boms/:id', requirePerm('bom.edit'), async (c) => {
  const id = Number(c.req.param('id'));
  const body = await readJson(c, bomVersionInput);
  const db = c.var.db;
  const u = c.get('user');
  const conv = loadConversionRows(db);
  db.transaction((tx) => {
    const v = mustFind(tx.select().from(schema.bom_versions).where(eq(schema.bom_versions.id, id)).get(), '配合の版');
    if (v.status !== 'draft') throw new HttpError(409, '有効化した版の内容は凍結されています。新しい版を作ってください（D-07）');
    const product = mustFind(tx.select().from(schema.items).where(eq(schema.items.id, v.product_item_id)).get(), '製品');
    const seen = new Set<number>();
    let baseOut: number;
    try { baseOut = toBaseQty(body.base_output_value, body.base_output_unit_id, itemUnitCtx(tx as never, product.id, conv), { purpose: 'entry' }).qty; }
    catch (e) { if (e instanceof UnitError) throw new HttpError(422, `基準出来高: ${e.message}`); throw e; }
    if (baseOut <= 0) throw new HttpError(422, '基準出来高は正の値です');
    const newLines = body.lines.map((l, i) => {
      if (seen.has(l.component_item_id)) throw new HttpError(422, `${i + 1}行目：同じ品目が重複しています`);
      seen.add(l.component_item_id);
      const comp = tx.select().from(schema.items).where(eq(schema.items.id, l.component_item_id)).get();
      if (!comp) throw new HttpError(422, `${i + 1}行目：品目が見つかりません`);
      if (comp.id === product.id) throw new HttpError(422, `${i + 1}行目：自分自身は構成に入れられません`);
      let qty: number;
      try { qty = toBaseQty(l.input_value, l.input_unit_id, itemUnitCtx(tx as never, comp.id, conv), { purpose: 'entry', integerOnly: false }).qty; }
      catch (e) { if (e instanceof UnitError) throw new HttpError(422, `${i + 1}行目（${comp.name}）：${e.message}`); throw e; }
      if (qty <= 0) throw new HttpError(422, `${i + 1}行目（${comp.name}）：数量は正の値です`);
      return { comp, qty, l };
    });
    tx.update(schema.bom_versions).set({ base_output_qty: baseOut, shelf_life_days: body.shelf_life_days ?? null, change_reason: body.change_reason, updated_by: u.id }).where(eq(schema.bom_versions.id, id)).run();
    tx.delete(schema.bom_lines).where(eq(schema.bom_lines.bom_version_id, id)).run();
    newLines.forEach(({ comp, qty, l }, i) => {
      tx.insert(schema.bom_lines).values({
        bom_version_id: id, seq: i + 1, component_item_id: comp.id, qty, input_qty: parseDecimalToMilli(l.input_value), input_unit_id: l.input_unit_id,
        loss_rate_permille: l.loss_rate_permille, unit_price: l.unit_price ?? null, note: l.note, created_by: u.id, updated_by: u.id,
      }).run();
    });
    writeAudit(tx, { user_id: u.id, action: 'update', entity: 'bom_versions', entity_id: id, after: { base_output_qty: baseOut, lines: newLines.length, change_reason: body.change_reason } });
  });
  return c.json(detail(db, id));
});

boms.delete('/boms/:id', requirePerm('bom.edit'), (c) => {
  const id = Number(c.req.param('id'));
  const u = c.get('user');
  c.var.db.transaction((tx) => {
    const v = mustFind(tx.select().from(schema.bom_versions).where(eq(schema.bom_versions.id, id)).get(), '配合の版');
    if (v.status !== 'draft') throw new HttpError(409, '下書きの版だけ削除できます（有効・廃止の版は履歴として残します）');
    tx.delete(schema.bom_versions).where(eq(schema.bom_versions.id, id)).run(); // 明細は ON DELETE CASCADE
    writeAudit(tx, { user_id: u.id, action: 'delete', entity: 'bom_versions', entity_id: id, before: v });
  });
  return c.json({ ok: true });
});

// ---- 有効化 ----

function buildActivation(db: Db, id: number, effectiveFrom: string) {
  const v = mustFind(db.select().from(schema.bom_versions).where(eq(schema.bom_versions.id, id)).get(), '配合の版');
  const itemsAll = db.select().from(schema.items).all();
  const items = new Map<number, ItemLite>(itemsAll.map((i) => [i.id, { id: i.id, code: i.code, name: i.name, itemType: i.item_type, isSet: i.is_set }]));
  const product = mustFind(items.get(v.product_item_id), '製品');
  const conv = loadConversionRows(db);
  const lines = linesOf(db, id).map((l) => ({
    componentItemId: l.component_item_id,
    convertible: l.input_unit_id !== null && resolveToBase(itemUnitCtx(db, l.component_item_id, conv), l.input_unit_id)?.approximate === false,
  }));
  const allVersions = db.select().from(schema.bom_versions).all();
  const allLines = db.select().from(schema.bom_lines).all();
  const activeIds = new Set(allVersions.filter((x) => x.status === 'active').map((x) => x.id));
  const result = checkActivation({
    version: liteOf(v), product, lines, items, newEffectiveFrom: effectiveFrom, businessDate: getBusinessDate(db),
    otherVersions: allVersions.filter((x) => x.product_item_id === v.product_item_id && x.id !== v.id).map(liteOf),
    getActiveComponentIds: (itemId) => {
      const vids = allVersions.filter((x) => x.product_item_id === itemId && activeIds.has(x.id)).map((x) => x.id);
      return [...new Set(allLines.filter((l) => vids.includes(l.bom_version_id)).map((l) => l.component_item_id))];
    },
    orders: orderRefs(db, v.product_item_id),
  });
  return { v, result };
}

boms.post('/boms/:id/activation-check', async (c) => {
  const id = Number(c.req.param('id'));
  const { effective_from } = await readJson(c, bomActivateInput);
  const { result } = buildActivation(c.var.db, id, effective_from);
  return c.json(result);
});

boms.post('/boms/:id/activate', requirePerm('bom.activate'), async (c) => {
  const id = Number(c.req.param('id'));
  const { effective_from } = await readJson(c, bomActivateInput);
  const db = c.var.db;
  const u = c.get('user');
  db.transaction((tx) => {
    // 検査・旧版の終了日・案の版の選び直しは1つのトランザクションで行う（D-07）
    const { v, result } = buildActivation(tx as never, id, effective_from);
    if (!result.ok) throw new HttpError(409, '有効化できません', result);
    for (const t of result.plan.truncations) {
      const before = tx.select().from(schema.bom_versions).where(eq(schema.bom_versions.id, t.versionId)).get()!;
      tx.update(schema.bom_versions).set({ effective_to: t.newEffectiveTo, updated_by: u.id }).where(eq(schema.bom_versions.id, t.versionId)).run();
      writeAudit(tx, { user_id: u.id, action: 'end_date', entity: 'bom_versions', entity_id: t.versionId, reason: `第${v.version_no}版の有効化に伴い適用終了日を設定`, before: { effective_to: before.effective_to }, after: { effective_to: t.newEffectiveTo } });
    }
    tx.update(schema.bom_versions).set({ status: 'active', effective_from, effective_to: null, approved_by: u.id, approved_at: nowIso(), updated_by: u.id }).where(eq(schema.bom_versions.id, id)).run();
    const lite = loadBomVersionsLite(tx as never);
    for (const oid of result.plan.reselectOrderIds) {
      const o = tx.select().from(schema.production_orders).where(eq(schema.production_orders.id, oid)).get()!;
      const sel = selectBomVersion(lite, o.item_id, o.planned_date);
      tx.update(schema.production_orders).set({ bom_version_id: sel?.id ?? null, updated_by: u.id }).where(eq(schema.production_orders.id, oid)).run();
    }
    writeAudit(tx, { user_id: u.id, action: 'activate', entity: 'bom_versions', entity_id: id, reason: v.change_reason, after: { effective_from, truncated: result.plan.truncations, reselected_orders: result.plan.reselectOrderIds } });
  });
  return c.json(detail(db, id));
});

boms.post('/boms/:id/end-date', requirePerm('bom.end_date'), async (c) => {
  const id = Number(c.req.param('id'));
  const body = await readJson(c, bomEndDateInput);
  const db = c.var.db;
  const u = c.get('user');
  db.transaction((tx) => {
    const v = mustFind(tx.select().from(schema.bom_versions).where(eq(schema.bom_versions.id, id)).get(), '配合の版');
    const issues = checkEndDateChange({
      version: liteOf(v), newEffectiveTo: body.effective_to,
      otherVersions: tx.select().from(schema.bom_versions).where(eq(schema.bom_versions.product_item_id, v.product_item_id)).all().filter((x) => x.id !== id).map(liteOf),
      orders: orderRefs(tx as never, v.product_item_id),
    });
    if (issues.length) throw new HttpError(409, issues[0]!.message, { issues });
    tx.update(schema.bom_versions).set({ effective_to: body.effective_to, retired_reason: body.reason, updated_by: u.id }).where(eq(schema.bom_versions.id, id)).run();
    writeAudit(tx, { user_id: u.id, action: 'end_date', entity: 'bom_versions', entity_id: id, reason: body.reason, before: { effective_to: v.effective_to }, after: { effective_to: body.effective_to } });
  });
  return c.json(detail(db, id));
});

boms.post('/boms/:id/retire', requirePerm('bom.retire'), async (c) => {
  const id = Number(c.req.param('id'));
  const body = await readJson(c, bomRetireInput);
  const db = c.var.db;
  const u = c.get('user');
  db.transaction((tx) => {
    const v = mustFind(tx.select().from(schema.bom_versions).where(eq(schema.bom_versions.id, id)).get(), '配合の版');
    const issues = checkRetire({ version: liteOf(v), orders: orderRefs(tx as never, v.product_item_id) });
    if (issues.length) throw new HttpError(409, issues[0]!.message, { issues });
    tx.update(schema.bom_versions).set({ status: 'retired', retired_reason: body.reason, updated_by: u.id }).where(eq(schema.bom_versions.id, id)).run();
    writeAudit(tx, { user_id: u.id, action: 'retire', entity: 'bom_versions', entity_id: id, reason: body.reason, before: { status: v.status }, after: { status: 'retired' } });
  });
  return c.json(detail(db, id));
});
