// アレルゲン切替の要否判定（D-11、4.4項6の3）。計画ボード（P01）の警告表示と、ステップ4の開始判定が同じ式を使う。
export interface ChangeoverInput {
  /** 直前の製品ロットの実際の含有（A）。ライン初回（直前なし）は null */
  prevAllergenIds: number[] | null;
  /** 次の指示の含有（B：固定版から導出） */
  nextAllergenIds: number[];
  /** ラインの切替方式。always＝品目が変わるたびに常に確認する */
  lineMode: 'allergen_diff' | 'always';
  prevItemId: number | null;
  nextItemId: number;
}

export interface ChangeoverResult {
  required: boolean;
  /** 除去が必要なアレルゲン（A − B）。注意喚起は含めない */
  removedAllergenIds: number[];
}

/** 切替確認が必要 ⇔ A − B ≠ ∅、またはライン設定が always で直前の品目 ≠ 次の品目。ライン初回は不要 */
export function changeoverRequired(i: ChangeoverInput): ChangeoverResult {
  if (i.prevAllergenIds === null || i.prevItemId === null) return { required: false, removedAllergenIds: [] };
  const next = new Set(i.nextAllergenIds);
  const removed = [...new Set(i.prevAllergenIds)].filter((a) => !next.has(a)).sort((a, b) => a - b);
  const required = removed.length > 0 || (i.lineMode === 'always' && i.prevItemId !== i.nextItemId);
  return { required, removedAllergenIds: removed };
}
