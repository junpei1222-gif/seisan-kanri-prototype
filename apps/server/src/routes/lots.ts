// ロットの含有アレルゲンの確認（D-33）。期首の移行ロットなどは含有未確定で作られ、ここで設定するまで使用可否判定は「要確認」。
import { Hono } from 'hono';
import { eq, inArray } from 'drizzle-orm';
import { schema, writeAudit, nowIso } from '@koume/db';
import { lotAllergenInput } from '@koume/shared';
import { lotAllergensConfirmed } from '@koume/domain';
import { requirePerm, requireUser } from '../auth';
import { HttpError, readJson, mustFind, type AppEnv } from '../lib';

export const lots = new Hono<AppEnv>();
lots.use('/*', requireUser);

/** 含有が未確定のロット（在庫のあるもの） */
lots.get('/lots/allergen-pending', (c) => {
  const db = c.var.db;
  const rows = db.select({ lot: schema.lots, item_code: schema.items.code, item_name: schema.items.name }).from(schema.lots)
    .innerJoin(schema.items, eq(schema.items.id, schema.lots.item_id)).orderBy(schema.lots.lot_no).all()
    .filter((r) => !lotAllergensConfirmed(r.lot)); // フラグだけでなく確認の記録も見る（D-38）
  return c.json(rows.map((r) => ({ lot_id: r.lot.id, lot_no: r.lot.lot_no, item_id: r.lot.item_id, item_code: r.item_code, item_name: r.item_name, made_on: r.lot.made_on, expiry_date: r.lot.expiry_date })));
});

lots.put('/lots/:id/allergens', requirePerm('lot.allergen_set'), async (c) => {
  const id = Number(c.req.param('id'));
  const body = await readJson(c, lotAllergenInput);
  const db = c.var.db;
  const u = c.get('user');
  const ids = [...new Set(body.allergen_ids)].sort((a, b) => a - b);
  const out = db.transaction((tx) => {
    const lot = mustFind(tx.select().from(schema.lots).where(eq(schema.lots.id, id)).get(), 'ロット');
    // S02 を開いたまま別の担当者が先に確定した場合も、確定済みの含有を上書きしない。
    if (lotAllergensConfirmed(lot) || lot.origin !== 'opening')
      throw new HttpError(409, '含有未確定の期首ロットだけ設定できます。一覧を更新してください');
    if (ids.length) {
      const found = tx.select().from(schema.allergens).where(inArray(schema.allergens.id, ids)).all();
      if (found.length !== ids.length) throw new HttpError(422, '存在しないアレルゲンが含まれています');
    }
    const now = nowIso();
    tx.update(schema.lots).set({ allergen_ids: ids, allergens_confirmed: true, allergens_confirmed_by: u.id, allergens_confirmed_at: now, updated_by: u.id }).where(eq(schema.lots.id, id)).run();
    writeAudit(tx, {
      user_id: u.id, action: 'update', entity: 'lots', entity_id: id, reason: body.reason,
      before: { allergen_ids: lot.allergen_ids, allergens_confirmed: lotAllergensConfirmed(lot) }, after: { allergen_ids: ids, allergens_confirmed: true },
    });
    return tx.select().from(schema.lots).where(eq(schema.lots.id, id)).get()!;
  });
  return c.json(out);
});
