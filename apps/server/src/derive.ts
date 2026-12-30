// 製品アレルゲンの導出をDBに適用する（domain の deriveProductAllergens を呼ぶだけ：判定は domain に置く）
import { schema, type Db } from '@koume/db';
import { deriveProductAllergens, selectBomVersion, BomOverlapError, type BomVersionLite, type DerivedAllergens, type UnresolvedReason } from '@koume/domain';

export function loadBomVersionsLite(db: Db): BomVersionLite[] {
  return db.select().from(schema.bom_versions).all().map((v) => ({
    id: v.id, productItemId: v.product_item_id, versionNo: v.version_no, status: v.status, effectiveFrom: v.effective_from, effectiveTo: v.effective_to,
  }));
}

/** 配合を持つ品目の、指定日の有効版（なければ null。重なりがあれば例外） */
export function activeVersionAt(versions: BomVersionLite[], itemId: number, date: string): BomVersionLite | null {
  try { return selectBomVersion(versions, itemId, date); }
  catch (e) { if (e instanceof BomOverlapError) return null; throw e; }
}

/** 評価日の版の状態：決まった版／版なし／重複 */
export function bomStateAt(versions: BomVersionLite[], itemId: number, date: string): { version: BomVersionLite | null; unresolved: UnresolvedReason | null } {
  try {
    const v = selectBomVersion(versions, itemId, date);
    return v ? { version: v, unresolved: null } : { version: null, unresolved: 'missing' };
  } catch (e) {
    if (e instanceof BomOverlapError) return { version: null, unresolved: 'overlap' };
    throw e;
  }
}

/**
 * rootItemId の含有・注意喚起を導出する。date は評価日（D-32：呼び出し側が必ず明示する。画面の現在表示は業務日付、
 * 将来の製造予定日で版を選ぶ文脈ではその製造予定日）。
 * rootComponentIds を渡すとその明細（版の編集中・指定版）で、渡さなければ date の有効版で導出する。
 * 中間品・構成製品は date の有効版をたどり、版がない／重複していれば含有を空とせず「未確定」にする。
 */
export function deriveAllergens(db: Db, rootItemId: number, date: string, rootComponentIds?: number[]): DerivedAllergens {
  return makeAllergenResolver(db, date)(rootItemId, rootComponentIds);
}

/** 一覧でも同じ業務日付と参照データを共有する。 */
export function makeAllergenResolver(db: Db, date: string) {
  const ia = db.select().from(schema.item_allergens).all();
  const byItem = new Map<number, { allergenId: number; source: 'material' | 'manual' | 'advisory' }[]>();
  for (const a of ia) {
    const l = byItem.get(a.item_id) ?? [];
    l.push({ allergenId: a.allergen_id, source: a.source });
    byItem.set(a.item_id, l);
  }
  const versions = loadBomVersionsLite(db);
  const lines = db.select().from(schema.bom_lines).all();
  const components = new Map<number, number[]>();
  for (const l of lines) {
    const ids = components.get(l.bom_version_id) ?? [];
    ids.push(l.component_item_id);
    components.set(l.bom_version_id, ids);
  }
  const itemType = new Map(db.select().from(schema.items).all().map((i) => [i.id, i.item_type] as const));
  const hasBom = (id: number) => { const t = itemType.get(id); return t === 'product' || t === 'intermediate'; };
  const state = new Map<number, ReturnType<typeof bomStateAt>>();
  const stateOf = (id: number) => {
    if (!state.has(id)) state.set(id, bomStateAt(versions, id, date));
    return state.get(id)!;
  };
  return (rootItemId: number, rootComponentIds?: number[]) => deriveProductAllergens(rootItemId, {
    getItemAllergens: (id) => byItem.get(id) ?? [],
    getBomComponentIds: (id) => {
      if (id === rootItemId && rootComponentIds) return rootComponentIds;
      const v = stateOf(id).version;
      return v ? components.get(v.id) ?? [] : null;
    },
    getBomUnresolved: (id) => (id === rootItemId && rootComponentIds) || !hasBom(id) ? null : stateOf(id).unresolved,
  }, date);
}
