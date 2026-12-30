// A01 計画実績差異の規則（D-28）
import { describe, it, expect } from 'vitest';
import { variancePercent, exceedsVariance, yieldPermille, belowTargetYield, yieldPercentText, workMinutes } from '../src';

describe('差異率の表示と閾値比較（D-28）', () => {
  it('表示は整数％（絶対値で四捨五入）：−18/624＝−2.88% → −3、半分は切り上げ', () => {
    expect(variancePercent(-18, 624)).toBe(-3);
    expect(variancePercent(5, 1000)).toBe(1); // 0.5% → 1%
    expect(variancePercent(-5, 1000)).toBe(-1);
    expect(variancePercent(4, 1000)).toBe(0);
    expect(variancePercent(0, 100)).toBe(0);
    expect(variancePercent(10, 0)).toBeNull();
  });
  it('閾値比較は端数のまま：5.0%ちょうどは超えない、5.001%は超える。表示の丸めに影響されない', () => {
    expect(exceedsVariance(-18, 624, 50)).toBe(false); // −2.88%
    expect(exceedsVariance(50, 1000, 50)).toBe(false); // ちょうど5%
    expect(exceedsVariance(50_001, 1_000_000, 50)).toBe(true);
    expect(exceedsVariance(-31, 624, 50)).toBe(false); // −4.97%（表示は−5%だが超えない）
    expect(variancePercent(-31, 624)).toBe(-5);
    expect(exceedsVariance(-32, 624, 50)).toBe(true); // −5.13%
    expect(exceedsVariance(0, 0, 50)).toBe(false);
    expect(exceedsVariance(1, 0, 50)).toBe(true);
  });
});

describe('良品率（良品÷（良品＋不良））と目標', () => {
  it('良品率と表示', () => {
    expect(yieldPermille(900, 100)).toBe(900);
    expect(yieldPermille(0, 0)).toBeNull();
    expect(yieldPercentText(606, 24)).toBe('96.2%');
    expect(yieldPercentText(0, 0)).toBeNull();
  });
  it('目標は設定がある品目だけ。端数のまま厳密に比較（目標ちょうどは下回らない）', () => {
    expect(belowTargetYield(95, 5, 950)).toBe(false);
    expect(belowTargetYield(94, 6, 950)).toBe(true);
    expect(belowTargetYield(94, 6, null)).toBe(false);
    expect(belowTargetYield(0, 0, 950)).toBe(false);
  });
});

describe('実作業時間：開始〜登録の合計', () => {
  it('登録前の実績は含めない。複数ロットは合計', () => {
    expect(workMinutes([
      { startedAt: '2026-12-27T09:00:00+09:00', finishedAt: '2026-12-27T10:30:00+09:00' },
      { startedAt: '2026-12-27T11:00:00+09:00', finishedAt: '2026-12-27T11:45:30+09:00' },
      { startedAt: '2026-12-27T13:00:00+09:00', finishedAt: null },
    ])).toBe(136);
    expect(workMinutes([])).toBe(0);
  });
});
