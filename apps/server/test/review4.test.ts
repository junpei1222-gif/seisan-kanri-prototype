// D-38：旧DBの欠落データを、移行前の実行時判定と移行後の保存値の両方で検査する。
import { expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { openDb, schema, type DbHandle } from '@koume/db';
import { lotAllergensConfirmed, lotUnusableReasons } from '@koume/domain';
import { createApp } from '../src/app';
import { U } from './helpers';
import { prepareLegacyDb } from './review3-db';

for (const [origin, field, value] of [
  ['opening', 'allergens_confirmed_at', ''],
  ['received', 'material_receipt_id', null],
  ['produced', 'production_result_id', null],
] as const) {
  it('D-38 0004適用済みで ' + field + ' が欠けたロットを要確認に戻す', async ({ onTestFinished }) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'koume-review4-'));
    let h: DbHandle | undefined;
    onTestFinished(() => {
      if (h?.sqlite.open) h.sqlite.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const { file } = await prepareLegacyDb(dir, 5);
    const sqlite = new Database(file);
    sqlite.pragma('foreign_keys = ON');
    h = { sqlite, db: drizzle(sqlite, { schema }), path: file };
    // 旧スキーマ（0006前）のDBに現行のアプリを当てる試験。lots.expiry_type は仮に足し、移行の前に外す
    sqlite.exec("ALTER TABLE lots ADD COLUMN expiry_type text NOT NULL DEFAULT 'best_before'");
    const original = h.db.select().from(schema.lots).all().find(l => l.origin === origin)!;
    const id = original.id;
    // 日時の欠落例は設定者が残り、含有なしの別枠へ紛れ得る期首行。
    if (origin === 'opening') sqlite.prepare('UPDATE lots SET allergens_confirmed_by=? WHERE id=?').run(U.quality, id);
    sqlite.prepare('UPDATE lots SET allergens_confirmed=1, ' + field + '=? WHERE id=?').run(value, id);
    const row = () => h!.db.select().from(schema.lots).all().find(l => l.id === id)!;
    const before = row();
    expect(before.allergens_confirmed).toBe(true);
    const pending = async () => {
      const app = createApp(h!);
      const headers = { cookie: 'koume_uid=' + U.quality };
      type Rows = { lot_id: number }[];
      const get = async <T>(p: string) => {
        const r = await app.request('/api/' + p, { headers });
        expect(r.status).toBe(200);
        return await r.json() as T;
      };
      const dash = await get<{ allergen_pending_lots: Rows; allergen_confirmed_none_lots: Rows }>('dashboard');
      const ids = (rows: Rows) => rows.map(l => l.lot_id);
      expect(ids(dash.allergen_pending_lots)).toContain(id);
      expect(ids(dash.allergen_confirmed_none_lots)).not.toContain(id);
      expect(ids(await get<Rows>('lots/allergen-pending'))).toContain(id);
      expect(lotUnusableReasons({ status: before.status, expiryConfirmed: before.expiry_confirmed,
        allergensConfirmed: lotAllergensConfirmed(row()) })).toContain('allergens_unconfirmed');
    };
    await pending();
    sqlite.exec('ALTER TABLE lots DROP COLUMN expiry_type');
    sqlite.close();
    h = openDb(file);
    // 0006（D-39）が品目の種別をロットへ埋める。それ以外の列は変わらない
    const itemType = h.db.select().from(schema.items).all().find(i => i.id === before.item_id)!.expiry_type;
    expect(row()).toEqual({ ...before, allergens_confirmed: false, expiry_type: itemType });
    await pending();
    expect(h.sqlite.pragma('foreign_key_check')).toEqual([]);
    expect(h.sqlite.pragma('integrity_check', { simple: true })).toBe('ok');
  });
}
