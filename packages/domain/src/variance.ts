// A01 計画実績差異（D-28）の計算規則。DBの読み込みは server の variance-service.ts。
// 閾値の比較は端数のまま（整数の交差乗算で厳密に）、表示だけ整数％（絶対値で四捨五入）にする。

/** 差異率を整数％で表示する値：絶対値を四捨五入（半分は切り上げ）して符号を戻す。例：−18/624＝−2.88% → −3。基準が0なら null */
export function variancePercent(diff: number, base: number): number | null {
  if (base <= 0) return null;
  const abs = Math.abs(diff);
  const pct = Math.floor((abs * 200 + base) / (2 * base)); // round(abs * 100 / base)
  return diff < 0 ? -pct : pct;
}

/**
 * 差異が閾値（千分率。既定50＝±5%）を超えるか。端数のまま比較する（−2.88% は±5%を超えない／5.0%ちょうどは超えない）。
 * 基準が0のときは、差があれば超える（率を計算できないため）。
 */
export function exceedsVariance(diff: number, base: number, thresholdPermille: number): boolean {
  if (base <= 0) return diff !== 0;
  return Math.abs(diff) * 1000 > thresholdPermille * base;
}

/** 良品率（千分率。端数は切り捨てず、比較は belowTargetYield で厳密に行う）。製造数が0なら null */
export function yieldPermille(good: number, defect: number): number | null {
  const total = good + defect;
  return total > 0 ? (good * 1000) / total : null;
}

/** 良品率が目標（千分率。品目に設定がある場合のみ）を下回るか。端数のまま厳密に比較する。目標なし・製造数0は false（比較対象外） */
export function belowTargetYield(good: number, defect: number, targetPermille: number | null | undefined): boolean {
  if (targetPermille == null) return false;
  const total = good + defect;
  if (total <= 0) return false;
  return good * 1000 < targetPermille * total;
}

/** 良品率の表示（小数1桁の％。例：0.9615 → 96.2%）。製造数が0なら null */
export function yieldPercentText(good: number, defect: number): string | null {
  const total = good + defect;
  if (total <= 0) return null;
  return `${(Math.round((good * 1000) / total) / 10).toFixed(1)}%`;
}

export interface WorkSpan { startedAt: string; finishedAt: string | null }

/** 実作業時間（ミリ秒）＝各実績の開始〜登録の合計。登録前（終了なし）の実績は含めない。差異の判定では丸めない */
export function workMilliseconds(spans: readonly WorkSpan[]): number {
  let ms = 0;
  for (const s of spans) {
    if (!s.finishedAt) continue;
    const d = Date.parse(s.finishedAt) - Date.parse(s.startedAt);
    if (Number.isFinite(d) && d > 0) ms += d;
  }
  return ms;
}

/** 表示用の分だけを四捨五入する。 */
export function workMinutes(spans: readonly WorkSpan[]): number {
  return Math.round(workMilliseconds(spans) / 60_000);
}
