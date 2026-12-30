// 製品アレルゲンの導出（D-12）。含有＝配合版の明細品目の含有（material・manual）の和集合（中間品・構成製品は再帰）＋製品の手動の含有。
// 注意喚起（advisory）は表示用で、切替判定には使わない。
export type ItemAllergenSource = 'material' | 'manual' | 'advisory';

export interface AllergenDeps {
  /** その品目に直接付いたアレルゲン */
  getItemAllergens(itemId: number): { allergenId: number; source: ItemAllergenSource }[];
  /** その品目の配合（導出に使う版）の明細品目ID。配合を持たない（原材料など）、または版がなければ null */
  getBomComponentIds(itemId: number): number[] | null;
  /**
   * 評価日に使える版が決まらない品目（製品・中間品で、評価日に有効な版がない／重なっている）の理由。決まっていれば null。
   * 返した品目は含有を空と扱わず「未確定」として返す（D-32）。省略時はすべて確定とみなす。
   */
  getBomUnresolved?(itemId: number): UnresolvedReason | null;
}

export type UnresolvedReason = 'missing' | 'overlap';
export interface UnresolvedBom { itemId: number; reason: UnresolvedReason }

export interface DerivedAllergens {
  /** 評価日（YYYY-MM-DD）。配合の版はこの日の有効版で選ぶ（D-32） */
  evaluationDate: string;
  /** false＝評価日に子の有効版がない／重複していて確定できない（含有を「なし」と読んではならない：D-32） */
  determined: boolean;
  /** 確定できなかった品目と理由（determined=false のとき1件以上） */
  unresolved: UnresolvedBom[];
  /** 含有（昇順・重複なし） */
  contains: number[];
  /** 注意喚起（含有に含まれるものを除く。昇順） */
  advisory: number[];
  /** 循環参照を検出した場合 true（その枝は打ち切る） */
  cycleDetected: boolean;
}

/** evaluationDate は必須（D-32）：どの日の配合で導出したかを呼び出し側が明示する */
export function deriveProductAllergens(rootItemId: number, deps: AllergenDeps, evaluationDate: string): DerivedAllergens {
  const contains = new Set<number>();
  const unresolved: UnresolvedBom[] = [];
  let cycle = false;

  const visit = (itemId: number, path: Set<number>) => {
    for (const a of deps.getItemAllergens(itemId)) {
      if (a.source === 'material' || a.source === 'manual') contains.add(a.allergenId);
    }
    const reason = deps.getBomUnresolved?.(itemId) ?? null;
    if (reason) { if (!unresolved.some((u) => u.itemId === itemId)) unresolved.push({ itemId, reason }); return; }
    const comps = deps.getBomComponentIds(itemId);
    if (!comps) return;
    for (const c of comps) {
      if (path.has(c)) { cycle = true; continue; }
      const next = new Set(path);
      next.add(c);
      visit(c, next);
    }
  };
  visit(rootItemId, new Set([rootItemId]));

  const advisory = new Set<number>();
  for (const a of deps.getItemAllergens(rootItemId)) {
    if (a.source === 'advisory' && !contains.has(a.allergenId)) advisory.add(a.allergenId);
  }
  const asc = (s: Set<number>) => [...s].sort((x, y) => x - y);
  return { evaluationDate, determined: unresolved.length === 0, unresolved, contains: asc(contains), advisory: asc(advisory), cycleDetected: cycle };
}
