// D-36：0002 までを適用した旧DBに 0003 を適用したとき、確認の記録がない期首の製品・中間品ロットが「未確認」に戻る。
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { MIGRATIONS_DIR, openDb, resetDemo, schema } from '../src';
import * as s from '../src/schema';


/**
 * 現行のシードを旧スキーマ（0006より前）のDBに流すための互換シム（試験専用）。
 * 現行のシードは lots.expiry_type（D-39）を書き、items.provisional_shelf_life_days に NULL（未設定：D-41）を書く。
 * 旧スキーマは前者の列がなく、後者が NOT NULL なので、シードの間だけ列を足し NOT NULL を外す。シード後に元へ戻す。
 * 戻した後に移行 0006 が当たるのは実運用と同じ経路。DBは空であること（items の作り直しで行が消える）。
 */
function withLegacySeedShim(sqlite: Database.Database, seed: () => void): () => void {
  const itemsDdl = sqlite.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='items'").pluck().get() as string;
  const itemsIdx = sqlite.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='items' AND sql IS NOT NULL").pluck().all() as string[];
  const relaxed = itemsDdl.replace(/(`provisional_shelf_life_days` integer DEFAULT 0) NOT NULL/, '$1');
  if (relaxed === itemsDdl) throw new Error('互換シム：items の暫定期限日数の定義が見つかりません');
  sqlite.pragma('foreign_keys = OFF');
  sqlite.exec('DROP TABLE items');
  sqlite.exec(relaxed);
  for (const ddl of itemsIdx) sqlite.exec(ddl);
  sqlite.pragma('foreign_keys = ON');
  sqlite.exec("ALTER TABLE lots ADD COLUMN expiry_type text NOT NULL DEFAULT 'best_before'");
  seed();
  // 戻すのは呼び出し側の仕事。items 側の NOT NULL は、後続の移行 0006（列の付け替え）が NULL 可の列に置き換える。
  return () => { sqlite.exec('ALTER TABLE lots DROP COLUMN expiry_type'); };
}

describe('マイグレーション 0003（D-36）', () => {
  it('新規DBで、含有確認の既定値は false（未確認）', () => {
    const h = openDb(':memory:');
    resetDemo(h, '2026-12-27');
    const lot = h.db.select().from(schema.lots).get()!;
    const { id: _id, lot_no, opening_source_key: _o, production_result_id: _p, ...rest } = lot;
    const { allergens_confirmed: _c, ...withoutFlag } = rest;
    const inserted = h.db.insert(schema.lots).values({ ...withoutFlag, lot_no: lot_no + '-X' }).returning().get();
    expect(inserted.allergens_confirmed).toBe(false);
    h.sqlite.close();
  });

  it('旧DBの期首ロット：確認の記録がないものは区分に関係なく未確認へ、記録のあるもの・入荷・製造は保持（D-38）', () => {
    // 0000〜0002 だけのマイグレーション一式を一時フォルダに作って適用する
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'koume-mig-'));
    fs.mkdirSync(path.join(tmp, 'meta'));
    const journal = JSON.parse(fs.readFileSync(path.join(MIGRATIONS_DIR, 'meta/_journal.json'), 'utf8'));
    const old = { ...journal, entries: journal.entries.slice(0, 3) };
    fs.writeFileSync(path.join(tmp, 'meta/_journal.json'), JSON.stringify(old));
    for (const e of old.entries) fs.copyFileSync(path.join(MIGRATIONS_DIR, e.tag + '.sql'), path.join(tmp, e.tag + '.sql'));

    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    const db = drizzle(sqlite, { schema: s });
    migrate(db, { migrationsFolder: tmp });
    expect(sqlite.prepare("SELECT dflt_value FROM pragma_table_info('lots') WHERE name='allergens_confirmed'").get()).toEqual({ dflt_value: 'true' });
    withLegacySeedShim(sqlite, () => resetDemo({ db, sqlite, path: ':memory:' }, '2026-12-27'))();

    const item = (code: string) => (sqlite.prepare('SELECT id FROM items WHERE code=?').get(code) as { id: number }).id;
    const ins = sqlite.prepare(`INSERT INTO lots (lot_no,item_id,origin,opening_source_key,made_on,usable_from,allergen_ids,allergens_confirmed,allergens_confirmed_by,allergens_confirmed_at,created_at,updated_at)
      VALUES (@lot_no,@item_id,@origin,@key,'2026-12-20','2026-12-20',@ids,1,@by,@at,'2026-12-20T00:00:00+09:00','2026-12-20T00:00:00+09:00')`);
    const add = (lot_no: string, code: string, origin: string, by: number | null, ids = '[]') =>
      ins.run({ lot_no, item_id: item(code), origin, key: origin === 'opening' ? lot_no : null, ids, by, at: by ? '2026-12-21T09:00:00+09:00' : null });
    add('OLD-P', 'P001', 'opening', null);              // 0002 の既定値 true のまま入った旧期首製品（確認の記録なし）
    add('OLD-S', 'S001', 'opening', null);              // 同・セット（製品）
    add('OLD-P-OK', 'P001', 'opening', 8, '[4]');        // 品質管理が根拠付きで確認済み
    add('OLD-P-NONE', 'P001', 'opening', 7, '[]');       // 倉庫が「含有なし」と根拠付きで確認済み
    add('OLD-M', 'M001', 'opening', null, '[4]');        // 期首の原材料。記録なし＝区分変更後のロットと区別できないので未確認へ（D-38）
    add('OLD-K', 'K001', 'opening', null);              // 同・資材
    add('OLD-M-REC', 'M001', 'opening', 8, '[4]');       // 期首取込で品目マスタから導出し、実施者・日時が残っている原材料
    add('RCV-P', 'K001', 'received', null);             // 入荷の記録から導出（D-12・D-38）
    const receipt = db.insert(s.material_receipts).values({
      receipt_no: 'R-OLD', item_id: item('K001'), received_on: '2026-12-20', qty: 1000, location_id: 1, received_by: 7,
    }).returning().get();
    sqlite.prepare("UPDATE lots SET material_receipt_id=? WHERE lot_no='RCV-P'").run(receipt.id);
    const before = sqlite.prepare('SELECT count(*) AS n FROM lots').get() as { n: number };

    migrate(db, { migrationsFolder: MIGRATIONS_DIR }); // 0003以降を適用
    const flags = Object.fromEntries((sqlite.prepare("SELECT lot_no, allergens_confirmed AS c, allergens_confirmed_by AS by, allergen_ids AS ids FROM lots WHERE lot_no LIKE 'OLD-%' OR lot_no='RCV-P'").all() as any[]).map((r) => [r.lot_no, r]));
    expect(flags['OLD-P'].c).toBe(0);
    expect(flags['OLD-S'].c).toBe(0);
    expect(flags['OLD-P-OK']).toMatchObject({ c: 1, by: 8, ids: '[4]' });
    expect(flags['OLD-P-NONE']).toMatchObject({ c: 1, by: 7, ids: '[]' }); // 「確認済み・含有なし」と「未確認」はデータで区別できる
    expect(flags['OLD-M']).toMatchObject({ c: 0, ids: '[4]' }); // 旧含有の値は消さない
    expect(flags['OLD-K'].c).toBe(0);
    expect(flags['OLD-M-REC']).toMatchObject({ c: 1, by: 8 });
    expect(flags['RCV-P'].c).toBe(1);
    // シードの入荷ロット（原材料）は保持。行数・外部キー・整合性も変わらない
    expect(sqlite.prepare("SELECT count(*) AS n FROM lots WHERE origin='received' AND allergens_confirmed=0").get()).toEqual({ n: 0 });
    expect(sqlite.prepare('SELECT count(*) AS n FROM lots').get()).toEqual(before);
    expect(sqlite.pragma('foreign_key_check')).toEqual([]);
    expect(sqlite.pragma('integrity_check')).toEqual([{ integrity_check: 'ok' }]);
    expect(sqlite.prepare("SELECT dflt_value FROM pragma_table_info('lots') WHERE name='allergens_confirmed'").get()).toEqual({ dflt_value: 'false' });
    sqlite.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
});
