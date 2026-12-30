// 申し送り（D-36）：ロットを作るすべての箇所は、含有の確定状態 allergens_confirmed を明示して書くこと（既定値は false＝未確認）。
// 後続ステップ（製造ロット：ステップ4）で書き忘れると、確定すべきロットが「要確認」のまま使えなくなる（逆に既定値に頼ると確認の記録が曖昧になる）。
// ソースを走査して、ロットの INSERT ごとに allergens_confirmed の指定があることを機械的に確かめる。
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '../../..');
function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === 'dist' || e.name === 'test') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out); else if (/\.(ts|tsx)$/.test(e.name)) out.push(p);
  }
  return out;
}

describe('ロット作成の申し送り（allergens_confirmed の明示）', () => {
  const files = [...walk(path.join(root, 'apps/server/src')), ...walk(path.join(root, 'packages/db/src'))];
  const sites: { file: string; line: number; ok: boolean; hasType: boolean }[] = [];
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    for (const m of src.matchAll(/\.insert\((?:schema|s)\.lots\)\s*\.values\(/g)) {
      // その .values( から、対応する閉じ括弧までの本文を取り出す
      let depth = 1, i = m.index! + m[0].length;
      while (i < src.length && depth > 0) { const ch = src[i++]; if (ch === '(') depth++; else if (ch === ')') depth--; }
      const body = src.slice(m.index!, i);
      sites.push({ file: path.relative(root, f), line: src.slice(0, m.index).split('\n').length, ok: /allergens_confirmed\s*:/.test(body), hasType: /expiry_type\s*:/.test(body) });
    }
  }
  it('ロットを作る箇所が見つかる（走査が空振りしていない）', () => {
    expect(sites.length).toBeGreaterThanOrEqual(3); // シード・入荷（I01）・期首取込
  });
  it('すべての箇所が allergens_confirmed を明示している', () => {
    expect(sites.filter((s) => !s.ok)).toEqual([]);
  });
  it('すべての箇所が expiry_type（作成時の品目の期限種別：D-39）を明示している。製造ロット（ステップ4）も同じ', () => {
    expect(sites.filter((s) => !s.hasType)).toEqual([]);
  });
});
