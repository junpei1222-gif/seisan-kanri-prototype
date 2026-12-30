// M01 と M08 で同じ制約を使い、登録済みの配合や数量の意味を保つ。
import { and, eq, ne } from 'drizzle-orm';
import { schema, type Db } from '@koume/db';

type Item = typeof schema.items.$inferSelect;
type Change = Pick<Item, 'base_unit_id' | 'item_type' | 'is_set'>;

export function itemChangeIssue(db: Db, cur: Item, next: Change) {
  const { bom_lines, bom_versions, items, unit_conversions, lots } = schema;
  if (cur.base_unit_id !== next.base_unit_id || cur.item_type !== next.item_type) {
    const usedInBom = db.select().from(bom_lines).where(eq(bom_lines.component_item_id, cur.id)).get()
      || db.select().from(bom_versions).where(eq(bom_versions.product_item_id, cur.id)).get();
    if (cur.item_type !== next.item_type && usedInBom)
      return { column: 'item_type', message: '配合で使われている品目の区分は変更できません' };
    if (cur.base_unit_id !== next.base_unit_id && (usedInBom
      || db.select().from(unit_conversions).where(eq(unit_conversions.item_id, cur.id)).get()
      || db.select().from(lots).where(eq(lots.item_id, cur.id)).get()))
      return { column: 'base_unit', message: '換算・配合・ロットで使われている品目の基準単位は変更できません' };
  }
  if (cur.is_set !== next.is_set) {
    const conflict = db.select({ id: bom_lines.id }).from(bom_lines)
      .innerJoin(bom_versions, eq(bom_versions.id, bom_lines.bom_version_id))
      .innerJoin(items, eq(items.id, bom_lines.component_item_id))
      .where(and(ne(bom_versions.status, 'draft'), next.is_set
        ? eq(bom_lines.component_item_id, cur.id)
        : and(eq(bom_versions.product_item_id, cur.id), eq(items.item_type, 'product')))).get();
    if (conflict) return { column: 'is_set', message: '登録済みの配合が詰め合わせの構成規則に違反するため区分を変更できません（D-22）' };
  }
  return null;
}
