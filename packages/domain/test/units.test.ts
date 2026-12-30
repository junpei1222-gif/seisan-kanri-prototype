import { describe, it, expect } from 'vitest';
import { toBaseQty, fromBaseQty, breakdown, parseDecimalToMilli, formatMilli, UnitError, canConvert, countFactorWarning, type ItemUnitCtx, type ConversionRow } from '../src';

// 単位ID：g=1 kg=2 pc=3 box=4 case=5 bag=6
const G = 1, KG = 2, PC = 3, BOX = 4, CASE = 5, BAG = 6;
const common: ConversionRow[] = [{ itemId: null, fromUnitId: KG, toUnitId: G, factorMilli: 1_000_000, isApproximate: false }];

const flour: ItemUnitCtx = { itemId: 10, baseUnitId: G, baseIsCount: false, conversions: [...common, { itemId: 10, fromUnitId: BAG, toUnitId: G, factorMilli: 25_000_000, isApproximate: false }] };
const egg: ItemUnitCtx = { itemId: 11, baseUnitId: G, baseIsCount: false, conversions: [...common, { itemId: 11, fromUnitId: PC, toUnitId: G, factorMilli: 60_000, isApproximate: true }] };
const manju: ItemUnitCtx = {
  itemId: 12, baseUnitId: PC, baseIsCount: true,
  conversions: [{ itemId: 12, fromUnitId: BOX, toUnitId: PC, factorMilli: 6_000, isApproximate: false }, { itemId: 12, fromUnitId: CASE, toUnitId: PC, factorMilli: 72_000, isApproximate: false }],
};
// 基準単位が kg の品目（共通換算 kg→g を逆向きに使う）
const chestnut: ItemUnitCtx = { itemId: 13, baseUnitId: KG, baseIsCount: false, conversions: [...common, { itemId: 13, fromUnitId: BOX, toUnitId: KG, factorMilli: 10_000, isApproximate: false }] };

describe('十進数 ⇔ 1/1000整数', () => {
  it('小数3桁まで読める', () => {
    expect(parseDecimalToMilli('1.25')).toBe(1250);
    expect(parseDecimalToMilli('0.001')).toBe(1);
    expect(parseDecimalToMilli(6.24)).toBe(6240);
    expect(parseDecimalToMilli('1.2500')).toBe(1250);
  });
  it('4桁目以降の小数・非数はエラー', () => {
    expect(() => parseDecimalToMilli('0.0005')).toThrow(UnitError);
    expect(() => parseDecimalToMilli('abc')).toThrow(UnitError);
    expect(() => parseDecimalToMilli('')).toThrow(UnitError);
  });
  it('formatMilli', () => {
    expect(formatMilli(1250)).toBe('1.25');
    expect(formatMilli(6240)).toBe('6.24');
    expect(formatMilli(72000)).toBe('72');
    expect(formatMilli(-500)).toBe('-0.5');
  });
});

describe('toBaseQty（D-08, D-09）', () => {
  it('1.25kg = 1,250g = 1,250,000', () => {
    expect(toBaseQty('1.25', KG, flour).qty).toBe(1_250_000);
  });
  it('品目別換算：小麦粉 1袋 = 25kg = 25,000,000', () => {
    expect(toBaseQty('1', BAG, flour).qty).toBe(25_000_000);
  });
  it('個数品目：3ケース = 216個、2箱 = 12個', () => {
    expect(toBaseQty('3', CASE, manju).qty).toBe(216_000);
    expect(toBaseQty('2', BOX, manju).qty).toBe(12_000);
  });
  it('個数品目で端数になる入力はエラー（0.3箱 = 1.8個）', () => {
    expect(() => toBaseQty('0.3', BOX, manju)).toThrow(/整数個/);
    expect(toBaseQty('0.5', BOX, manju).qty).toBe(3_000);
  });
  it('個数品目でも integerOnly=false なら端数を許す（配合明細など）', () => {
    expect(toBaseQty('0.3', BOX, manju, { integerOnly: false }).qty).toBe(1_800);
  });
  it('概算の換算は数量入力に使えない（鶏卵 1個≒60g）が、目安の計算では使える', () => {
    expect(() => toBaseQty('2', PC, egg)).toThrowError(expect.objectContaining({ code: 'approximate_not_allowed' }));
    const r = toBaseQty('2', PC, egg, { purpose: 'estimate' });
    expect(r).toEqual({ qty: 120_000, approximate: true });
  });
  it('基準単位への換算経路がなければエラー', () => {
    expect(() => toBaseQty('1', CASE, flour)).toThrowError(expect.objectContaining({ code: 'no_conversion' }));
    expect(canConvert(flour, CASE)).toBe(false);
    expect(canConvert(flour, KG)).toBe(true);
  });
  it('共通換算を逆向きに使う：基準単位 kg の品目で 500g = 0.5kg', () => {
    expect(toBaseQty('500', G, chestnut).qty).toBe(500);
    expect(toBaseQty('1', BOX, chestnut).qty).toBe(10_000);
  });
  it('基準単位と同じ単位はそのまま', () => {
    expect(toBaseQty('48', PC, manju).qty).toBe(48_000);
  });
  it('1/1000未満の端数は四捨五入（1/3 係数）', () => {
    const odd: ItemUnitCtx = { itemId: 99, baseUnitId: G, baseIsCount: false, conversions: [{ itemId: 99, fromUnitId: BAG, toUnitId: G, factorMilli: 333, isApproximate: false }] };
    // 1袋 = 0.333g。0.001袋 = 0.000333g = 0.333 milli → 0
    expect(toBaseQty('0.001', BAG, odd).qty).toBe(0);
    // 0.002袋 = 0.666 milli → 1
    expect(toBaseQty('0.002', BAG, odd).qty).toBe(1);
  });
  it('大きな値でも浮動小数の誤差が出ない', () => {
    expect(toBaseQty('123456.789', KG, flour).qty).toBe(123_456_789_000);
  });
});

describe('fromBaseQty と包装の段', () => {
  it('逆向きは割り算で求め、端数は四捨五入', () => {
    expect(fromBaseQty(100_000, BOX, manju)).toEqual({ valueMilli: 16_667, approximate: false }); // 16.667箱
    expect(fromBaseQty(1_250_000, KG, flour).valueMilli).toBe(1_250);
  });
  it('100個 → 16箱＋4個（M02 の表示）', () => {
    const b = breakdown(100_000, [BOX], manju);
    expect(b.parts).toEqual([{ unitId: BOX, count: 16 }]);
    expect(b.remainder).toBe(4_000);
  });
  it('100個 → ケースも使えるなら 1ケース＋4箱＋4個', () => {
    const b = breakdown(100_000, [BOX, CASE], manju);
    expect(b.parts).toEqual([{ unitId: CASE, count: 1 }, { unitId: BOX, count: 4 }]);
    expect(b.remainder).toBe(4_000);
  });
  it('720個 → 10ケース', () => {
    const b = breakdown(720_000, [BOX, CASE], manju);
    expect(b.parts).toEqual([{ unitId: CASE, count: 10 }]);
    expect(b.remainder).toBe(0);
  });
  it('606個 → 8ケース＋5箱（出来高の単位別表示）', () => {
    const b = breakdown(606_000, [BOX, CASE], manju);
    expect(b.parts).toEqual([{ unitId: CASE, count: 8 }, { unitId: BOX, count: 5 }]);
    expect(b.remainder).toBe(0);
  });
  it('概算の単位は包装の段に使わない', () => {
    expect(breakdown(120_000, [PC], egg).parts).toEqual([]);
  });
  it('個数品目で端数になる係数は警告対象', () => {
    const weird: ItemUnitCtx = { itemId: 1, baseUnitId: PC, baseIsCount: true, conversions: [{ itemId: 1, fromUnitId: BOX, toUnitId: PC, factorMilli: 6_500, isApproximate: false }] };
    expect(countFactorWarning(weird, BOX)).toBe(true);
    expect(countFactorWarning(manju, BOX)).toBe(false);
    expect(countFactorWarning(flour, BAG)).toBe(false);
  });
});

describe('D-09 丸め境界と安全な整数範囲', () => {
  const odd = { ...manju, conversions: [{...manju.conversions[0]!, factorMilli: 333}] };
  it('3.003 × 0.333 = 0.999999 個は四捨五入前に端数を検出する', () => {
    expect(() => toBaseQty('3.003', BOX, odd)).toThrow(/整数個/);
  });
  it('重量は正負とも半端のちょうど半分で切り上げる', () => {
    expect(toBaseQty('0.5', G, chestnut).qty).toBe(1);
    expect(toBaseQty('-0.5', G, chestnut).qty).toBe(-1);
  });
  it('換算後に安全な整数範囲を超える値を拒否する', () => {
    expect(() => toBaseQty('9007199254740.991', BAG, flour)).toThrow(UnitError);
    expect(() => fromBaseQty(Number.MAX_SAFE_INTEGER, G, chestnut)).toThrow(UnitError);
  });
});
