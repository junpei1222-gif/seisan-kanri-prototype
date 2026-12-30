// R2-H1 の残件。app/ で node --import tsx apps/server/test/review3-legacy.ts を実行。
// 0002 の既定値で入った旧中間品を、区分変更の有無だけ変えて比較する。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { openDb, schema } from '@koume/db';
import { createApp } from '../src/app';
import { U } from './helpers';
import { prepareLegacyDb } from './review3-db';

for (const reclassify of [false, true]) {
  test('旧中間品をS02で再確認できること ' + (reclassify ? '移行前に原材料に変更' : '区分変更なし'), async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'koume-legacy-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const { file, mid } = await prepareLegacyDb(dir);
    const sqlite = new Database(file);
    const headers = { cookie: 'koume_uid=' + U.admin };
    try {
      sqlite.pragma('foreign_keys = ON');
      sqlite.prepare("UPDATE lots SET allergen_ids='[]' WHERE id=?").run(mid);
      assert.equal(sqlite.prepare('SELECT allergens_confirmed FROM lots WHERE id=?').pluck().get(mid), 1);
      if (reclassify) {
        const app = createApp({ sqlite, db: drizzle(sqlite, { schema }), path: file });
        const form = new FormData();
        form.set('import_type', 'items');
        form.set('file', new File(['code,item_type\nI03,material'], 'change.csv'));
        const up = await app.request('/api/imports', { method: 'POST', headers, body: form });
        assert.equal(up.status, 201);
        const { job, suggested_mapping } = await up.json() as { job: { id: number }; suggested_mapping: Record<string, string> };
        const url = '/api/imports/' + job.id;
        const preview = await app.request(url + '/validate', { method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({ mode: 'upsert', mapping: suggested_mapping }) });
        assert.equal((await preview.json() as { can_commit: boolean }).can_commit, true);
        assert.equal((await app.request(url + '/commit', { method: 'POST', headers })).status, 200);
        assert.equal(sqlite.prepare("SELECT item_type FROM items WHERE code='I03'").pluck().get(), 'material');
      }
    } finally { sqlite.close(); }

    const h = openDb(file);
    try {
      const res = await createApp(h).request('/api/dashboard', { headers });
      assert.equal(res.status, 200);
      const data = await res.json() as { allergen_pending_lots: { lot_id: number }[] };
      const state = h.sqlite.prepare('SELECT allergens_confirmed,allergens_confirmed_by FROM lots WHERE id=?').get(mid);
      assert.deepEqual({ state, pending: data.allergen_pending_lots.some(l => l.lot_id === mid) },
        { state: { allergens_confirmed: 0, allergens_confirmed_by: null }, pending: true });
    } finally { h.sqlite.close(); }
  });
}
