// 需要の並び順（D-31）。計画（P01）の日ごとの割り当てと、出荷引当（H01の自動引当：ステップ5）が**同じ1つの関数**で需要を並べる。
// 判定日（D-06）の早い順 → 区分（詰め合わせの派生需要〈計画だけ〉→ 納品期限ルールがある得意先 → ない得意先）
// → 元の出荷日の早い順 → 受注番号 → 明細行番号（派生需要は処理順）。

export type DemandClass = 'derived' | 'ruled' | 'plain';

export interface DemandOrderKey {
  /** 判定日（D-06）＝max(出荷日, 業務日付)。計画で持ち越した遅れ需要は持ち越し先の日 */
  judgeDate: string;
  kind: DemandClass;
  /** 元の出荷日（派生需要は組み立て日） */
  shipDate: string;
  orderNo: string;
  lineNo: number;
  /** 派生需要の処理順（手順4のセットの予定ロットの処理順）。同じ区分・日付では表示用の番号より優先 */
  seq?: number;
}

const CLASS_RANK: Record<DemandClass, number> = { derived: 0, ruled: 1, plain: 2 };
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** 納品期限ルールの有無から区分を決める（H01・計画で共通） */
export function demandClassOf(rule: 'none' | 'min_days' | 'min_ratio' | undefined | null, derived = false): DemandClass {
  if (derived) return 'derived';
  return rule && rule !== 'none' ? 'ruled' : 'plain';
}

/** 需要の並び順の比較関数（D-31）。計画も出荷引当もこれだけを使う */
export function compareDemand(a: DemandOrderKey, b: DemandOrderKey): number {
  return (
    cmp(a.judgeDate, b.judgeDate) ||
    CLASS_RANK[a.kind] - CLASS_RANK[b.kind] ||
    cmp(a.shipDate, b.shipDate) ||
    (a.kind === 'derived' && b.kind === 'derived' ? (a.seq ?? a.lineNo) - (b.seq ?? b.lineNo) : 0) ||
    cmp(a.orderNo, b.orderNo) ||
    a.lineNo - b.lineNo ||
    (a.seq ?? 0) - (b.seq ?? 0)
  );
}

export function sortDemands<T extends DemandOrderKey>(list: readonly T[]): T[] {
  return [...list].sort(compareDemand);
}
