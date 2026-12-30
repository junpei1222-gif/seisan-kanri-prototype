import { describe, it, expect } from 'vitest';
import { addDays, diffDays, todayJst, advanceBusinessDate, isValidDate, maxDate } from '../src';

describe('業務日付（D-23）', () => {
  it('日付計算は月・年またぎ・うるう年でも正しい', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
    expect(addDays('2026-12-27', -30)).toBe('2026-11-27');
    expect(diffDays('2026-12-29', '2026-12-27')).toBe(2);
    expect(maxDate('2026-12-01', '2026-12-02')).toBe('2026-12-02');
  });
  it('不正な日付', () => {
    expect(isValidDate('2026-02-30')).toBe(false);
    expect(isValidDate('2026-2-3')).toBe(false);
    expect(() => addDays('x', 1)).toThrow();
  });
  it('システム日付は日本時間', () => {
    expect(todayJst(new Date('2026-12-27T16:00:00Z'))).toBe('2026-12-28');
    expect(todayJst(new Date('2026-12-27T14:59:00Z'))).toBe('2026-12-27');
  });
  it('日付送り：許可されている場合のみ、1日以上', () => {
    expect(advanceBusinessDate('2026-12-27', 1, true)).toBe('2026-12-28');
    expect(advanceBusinessDate('2026-12-27', 2, true)).toBe('2026-12-29');
    expect(() => advanceBusinessDate('2026-12-27', 1, false)).toThrow();
    expect(() => advanceBusinessDate('2026-12-27', 0, true)).toThrow();
  });
});

it('D-23 日本時間の年越しの直前と直後、世紀末のうるう年', () => {
  expect(todayJst(new Date('2026-12-31T14:59:59.999Z'))).toBe('2026-12-31');
  expect(todayJst(new Date('2026-12-31T15:00:00.000Z'))).toBe('2027-01-01');
  expect(isValidDate('2100-02-29')).toBe(false);
  expect(isValidDate('2000-02-29')).toBe(true);
  expect(addDays('2028-03-01', -1)).toBe('2028-02-29');
});
