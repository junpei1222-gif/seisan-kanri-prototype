import { describe, it, expect } from 'vitest';
import { deriveProductAllergens, type ItemAllergenSource } from '../src';

const D = '2026-12-01';
// アレルゲン：1=小麦 2=卵 3=乳 4=落花生
const own: Record<number, { allergenId: number; source: ItemAllergenSource }[]> = {
  100: [{ allergenId: 4, source: 'advisory' }, { allergenId: 3, source: 'advisory' }], // 製品：栗あんまんじゅう（落花生・乳を注意喚起）
  1: [{ allergenId: 1, source: 'material' }], // 小麦粉
  2: [{ allergenId: 2, source: 'material' }], // 鶏卵
  3: [], // 砂糖
  4: [{ allergenId: 3, source: 'material' }], // バター
  200: [{ allergenId: 3, source: 'material' }], // 中間品（あん）に乳のある原料
  300: [{ allergenId: 4, source: 'manual' }], // セット：手動追加（落花生）
};
const boms: Record<number, number[]> = { 100: [1, 2, 3, 200], 200: [4], 300: [100, 101], 101: [1] };
const deps = {
  getItemAllergens: (id: number) => own[id] ?? [],
  getBomComponentIds: (id: number) => boms[id] ?? null,
};

describe('製品アレルゲンの導出（D-12）', () => {
  it('明細品目の含有の和集合（中間品は再帰）。注意喚起は含有に入れない', () => {
    const r = deriveProductAllergens(100, deps, D);
    expect(r.contains).toEqual([1, 2, 3]); // 小麦・卵・乳（乳は中間品の原料由来）
    expect(r.advisory).toEqual([4]);      // 乳は含有なので注意喚起から外れる
    expect(r.cycleDetected).toBe(false);
  });
  it('詰め合わせは構成製品の含有の和集合に、セット自身の手動の含有追加を加える', () => {
    const r = deriveProductAllergens(300, deps, D);
    expect(r.contains).toEqual([1, 2, 3, 4]);
  });
  it('製品に manual で付けた含有は配合がなくても含有になる', () => {
    const r = deriveProductAllergens(300, { ...deps, getBomComponentIds: () => null }, D);
    expect(r.contains).toEqual([4]);
  });
  it('配合版がない製品は、自分の含有だけ', () => {
    const r = deriveProductAllergens(100, { ...deps, getBomComponentIds: () => null }, D);
    expect(r.contains).toEqual([]);
    expect(r.advisory).toEqual([3, 4]);
  });
  it('循環参照があっても止まり、検出を返す', () => {
    const r = deriveProductAllergens(100, { ...deps, getBomComponentIds: (id) => (id === 100 ? [200] : id === 200 ? [100] : null) }, D);
    expect(r.cycleDetected).toBe(true);
  });
});

it('D-12 同じ中間品に複数経路で到達し一部が循環しても、手動含有は一度だけ、注意喚起は親だけ', () => {
  const lines: Record<number, number[]> = { 1: [2, 3], 2: [4], 3: [4], 4: [2] };
  expect(deriveProductAllergens(1, {
    getBomComponentIds: i => lines[i] ?? null,
    getItemAllergens: i => [{ allergenId:i, source:i === 1 || i === 3 ? 'advisory' : i === 4 ? 'manual' : 'material' }],
  }, D)).toEqual({ evaluationDate: D, determined: true, unresolved: [], contains:[2, 4], advisory:[1], cycleDetected:true });
});

describe('D-32 評価日と未確定', () => {
  const own2: Record<number, { allergenId: number; source: ItemAllergenSource }[]> = { 10: [{ allergenId: 1, source: 'material' }] };
  const base = { getItemAllergens: (id: number) => own2[id] ?? [], getBomComponentIds: (id: number) => (id === 1 ? [2, 10] : id === 2 ? [] : null) };
  it('評価日を結果に含める', () => {
    expect(deriveProductAllergens(1, base, '2027-01-05').evaluationDate).toBe('2027-01-05');
  });
  it('評価日に子の有効版がなければ含有を空にせず未確定として返す', () => {
    const r = deriveProductAllergens(1, { ...base, getBomUnresolved: (id) => (id === 2 ? 'missing' : null) }, D);
    expect(r.determined).toBe(false);
    expect(r.unresolved).toEqual([{ itemId: 2, reason: 'missing' }]);
    expect(r.contains).toEqual([1]); // 確定している分は残すが、determined=false で「全体は未確定」を伝える
  });
  it('版が重複していても同じく未確定（理由は overlap）', () => {
    const r = deriveProductAllergens(1, { ...base, getBomUnresolved: (id) => (id === 2 ? 'overlap' : null) }, D);
    expect(r.unresolved).toEqual([{ itemId: 2, reason: 'overlap' }]);
    expect(r.determined).toBe(false);
  });
  it('解決済みの子だけなら確定', () => {
    expect(deriveProductAllergens(1, { ...base, getBomUnresolved: () => null }, D).determined).toBe(true);
  });
});
