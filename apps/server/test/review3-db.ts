// 旧DBと、指定した版までの移行を一時ディレクトリに用意する。
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { MIGRATIONS_DIR, schema, seedDemo, type Db } from '@koume/db';
import { createApp } from '../src/app';
import { U } from './helpers';


/**
 * 現行のシードを旧スキーマ（0006より前）のDBに流すための互換シム（試験専用）。
 * 現行のシードは lots.expiry_type（D-39）を書き、items.provisional_shelf_life_days に NULL（未設定：D-41）を書く。
 * 旧スキーマは前者の列がなく、後者が NOT NULL なので、シードの間だけ列を足し NOT NULL を外す。シード後に元へ戻す。
 * 戻した後に移行 0006 が当たるのは実運用と同じ経路。DBは空であること（items の作り直しで行が消える）。
 */
export function withLegacySeedShim(sqlite: Database.Database, seed: () => void): () => void {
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
  // 戻すのは呼び出し側の仕事（旧スキーマに対してアプリを動かす試験は、その間 lots.expiry_type が要る）。
  // items 側の NOT NULL は、後続の移行 0006（列の付け替え）が NULL 可の列に置き換える。
  return () => { sqlite.exec('ALTER TABLE lots DROP COLUMN expiry_type'); };
}

/** upTo は適用する移行の数。0004単独の効果を後続の補正と分けて検査する。 */
export function migrateThrough(db: Db, dir: string, upTo: number) {
  const journal = JSON.parse(fs.readFileSync(path.join(MIGRATIONS_DIR, 'meta/_journal.json'), 'utf8'));
  journal.entries = journal.entries.slice(0, upTo);
  fs.mkdirSync(path.join(dir, 'meta'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'meta/_journal.json'), JSON.stringify(journal));
  for (const { tag } of journal.entries) fs.copyFileSync(path.join(MIGRATIONS_DIR, tag + '.sql'), path.join(dir, tag + '.sql'));
  migrate(db, { migrationsFolder: dir });
}

/** 既定3＝0002まで。4なら0003適用済みのDB */
export async function prepareLegacyDb(dir: string, upTo = 3) {
  const file = path.join(dir, 'old.db');
  const sqlite = new Database(file);
  try {
    sqlite.pragma('foreign_keys = ON');
    const db = drizzle(sqlite, { schema });
    migrateThrough(db, dir, upTo);
    const restoreSchema = withLegacySeedShim(sqlite, () => seedDemo(db, '2026-12-27'));
    db.insert(schema.items).values({ code: 'I03', name: '中間品あん', item_type: 'intermediate',
      base_unit_id: 1, default_unit_id: 1, expiry_type: 'best_before', shelf_life_days: 10 }).run();
    const add = (no: string, code: string, ids: number[], origin = 'opening') => {
      const id = Number(sqlite.prepare(`INSERT INTO lots
        (lot_no,item_id,origin,opening_source_key,made_on,usable_from,allergen_ids,created_at,updated_at)
        SELECT ?,id,?,?,'2026-12-20','2026-12-20',?,'2026-12-20','2026-12-20' FROM items WHERE code=?`)
        .run(no, origin, origin === 'opening' ? no : null, JSON.stringify(ids), code).lastInsertRowid);
      db.insert(schema.inventory_balances).values({ lot_id: id, location_id: 1, qty: 12000 }).run();
      return id;
    };
    add('OLD-P', 'P001', []);
    const mid = add('OLD-I', 'I03', [4, 6]);
    add('OLD-SET', 'S001', []);
    add('OLD-M', 'M001', [4]);
    add('OLD-K', 'K001', []);
    // D-38：製造由来の対照群には、実際に登録済みの製造実績を紐付ける。
    const made = add('MADE', 'P001', [6], 'produced');
    const itemId = sqlite.prepare('SELECT item_id FROM lots WHERE id=?').pluck().get(made) as number;
    const order = db.insert(schema.production_orders).values({
      order_no: 'PO-MADE', item_id: itemId, planned_date: '2026-12-20', planned_qty: 12000, status: 'completed',
    }).returning().get();
    const result = db.insert(schema.production_results).values({
      production_order_id: order.id, status: 'confirmed', business_date: '2026-12-20', good_qty: 12000,
      started_at: '2026-12-20T08:00:00+09:00', finished_at: '2026-12-20T09:00:00+09:00',
    }).returning().get();
    sqlite.prepare('UPDATE lots SET production_result_id=? WHERE id=?').run(result.id, made);
    // 0002 の時点で未確認で作成し、2件だけを実際に S02 から確認した状態を再現。
    const app = createApp({ db, sqlite, path: file });
    const pending = (no: string) => {
      const id = add(no, 'P001', []);
      sqlite.prepare('UPDATE lots SET allergens_confirmed=0 WHERE id=?').run(id);
      return id;
    };
    pending('PENDING');
    const confirm = async (no: string, allergen_ids: number[]) => {
      const r = await app.request('/api/lots/' + pending(no) + '/allergens', {
        method: 'PUT', headers: { cookie: 'koume_uid=' + U.quality, 'content-type': 'application/json' },
        body: JSON.stringify({ allergen_ids, reason: no + 'の旧規格書を確認' }),
      });
      if (r.status !== 200) throw new Error(await r.text());
      return await r.json() as typeof schema.lots.$inferSelect;
    };
    const none = await confirm('VERIFIED-NONE', []);
    const contains = await confirm('VERIFIED-EGG', [6]);
    const flags = sqlite.prepare('SELECT lot_no FROM lots WHERE allergens_confirmed=0').pluck().all();
    restoreSchema();
    return { file, mid, none, contains, flags };
  } finally { sqlite.close(); }
}
