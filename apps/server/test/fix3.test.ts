// 第3回検証（impl1-review3-report.md）の残りHighの回帰テスト（D-38）。
// 含有が「確認済み」と言えるのは確認の記録があるときだけ。フラグの値だけでは根拠にならない。
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { openDb, schema } from '@koume/db';
import { lotAllergensConfirmed, lotUnusableReasons } from '@koume/domain';
import { createApp } from '../src/app';
import { setup, U } from './helpers';
import { migrateThrough, prepareLegacyDb } from './review3-db';

const names = (rows: { lot_no: string }[]) => rows.map((x) => x.lot_no).sort();

describe('domain：lotAllergensConfirmed（D-38）', () => {
  const base = { allergens_confirmed: true, allergens_confirmed_by: null, allergens_confirmed_at: null, origin: 'opening' };
  it('フラグだけでは確認済みにならない。記録（設定者と日時）か、入荷・製造の記録があるときだけ', () => {
    expect(lotAllergensConfirmed(base)).toBe(false);
    expect(lotAllergensConfirmed({ ...base, allergens_confirmed_by: 8 })).toBe(false); // 日時が欠けた記録も不十分
    expect(lotAllergensConfirmed({ ...base, allergens_confirmed_by: 8, allergens_confirmed_at: '2026-12-27T09:00:00+09:00' })).toBe(true);
    expect(lotAllergensConfirmed({ ...base, origin: 'received', material_receipt_id: 1 })).toBe(true);
    expect(lotAllergensConfirmed({ ...base, origin: 'produced', production_result_id: 2 })).toBe(true);
    expect(lotAllergensConfirmed({ ...base, origin: 'received' })).toBe(false);
    expect(lotAllergensConfirmed({ ...base, origin: 'produced' })).toBe(false);
    expect(lotAllergensConfirmed({ ...base, allergens_confirmed: false, allergens_confirmed_by: 8, allergens_confirmed_at: 'x' })).toBe(false);
  });
});

describe('実行時：記録のない確認済みフラグは要確認（D-38）', () => {
  let t: ReturnType<typeof setup>;
  beforeEach(() => { t = setup(); });
  afterEach(() => { t.handle.sqlite.close(); });
  const api = (method: string, p: string, json?: unknown, user = U.admin) => t.req(method, '/api/' + p, { user, json });
  const one = (sql: string) => t.handle.sqlite.prepare(sql).get() as Record<string, any>;
  async function importCsv(type: string, csv: string) {
    const form = new FormData();
    form.set('file', new File([csv], 'fix3.csv'));
    form.set('import_type', type);
    const up = await t.req('POST', '/api/imports', { user: U.admin, form });
    expect(up.status).toBe(201);
    const p = 'imports/' + up.data.job.id;
    const v = await api('POST', p + '/validate', { mapping: up.data.suggested_mapping, mode: 'upsert' });
    expect(v.data.can_commit).toBe(true);
    expect((await api('POST', p + '/commit')).status).toBe(200);
  }

  it('期首取込のあとで中間品→原材料に区分変更しても、要確認のまま（確認の記録がない）', async () => {
    t.handle.sqlite.prepare("INSERT INTO items (code,name,item_type,base_unit_id,default_unit_id,expiry_type,shelf_life_days,created_at,updated_at) VALUES ('I03','中間品あん','intermediate',1,1,'best_before',10,'2026-12-20','2026-12-20')").run();
    const unit = one('SELECT u.code FROM units u WHERE u.id=1').code;
    await importCsv('opening_stock', `opening_source_key,item_code,location_code,made_on,qty,unit,expiry_date\nmid,I03,WH-PRD,2026-12-20,12,${unit},2027-01-09\n`);
    const lot = () => one("SELECT * FROM lots WHERE opening_source_key='mid'");
    expect(lot()).toMatchObject({ allergens_confirmed: 0, allergens_confirmed_by: null });
    await importCsv('items', 'code,item_type\nI03,material');
    expect(one("SELECT item_type FROM items WHERE code='I03'").item_type).toBe('material');
    const dash = (await api('GET', 'dashboard')).data;
    expect(dash.allergen_pending_lots.map((x: any) => x.lot_no)).toContain(lot().lot_no);
    expect((await api('GET', 'lots/allergen-pending')).data.map((x: any) => x.lot_no)).toContain(lot().lot_no);
    // 根拠付きの確認操作を通ると確認済みになり、記録が残る
    expect((await api('PUT', `lots/${lot().id}/allergens`, { allergen_ids: [], reason: '規格書で含有なしを確認' }, U.quality)).status).toBe(200);
    expect(lot()).toMatchObject({ allergens_confirmed: 1, allergens_confirmed_by: U.quality });
    expect((await api('GET', 'dashboard')).data.allergen_pending_lots.map((x: any) => x.lot_no)).not.toContain(lot().lot_no);
  });

  it('期首の原材料は取込操作（実施者・日時）が確認の記録になり、あとで区分が変わっても確認済みのまま', async () => {
    // M001は配合で使用済みなので、区分変更できる原材料も同時に取り込む。
    await importCsv('items', 'code,name,item_type,base_unit,expiry_type,shelf_life_days\nRV4,原料,material,g,best_before,20');
    await importCsv('opening_stock', 'opening_source_key,item_code,location_code,made_on,qty,unit,expiry_date\nraw,M001,WH-RAW,2026-12-20,1,bag,2027-05-01\nchange,RV4,WH-RAW,2026-12-20,3,g,2027-01-09\n');
    expect(one("SELECT * FROM lots WHERE opening_source_key='raw'")).toMatchObject({ allergens_confirmed: 1, allergens_confirmed_by: U.admin, allergen_ids: '[4]' });
    expect(one("SELECT allergens_confirmed_at AS at FROM lots WHERE opening_source_key='raw'").at).toEqual(expect.any(String));
    const lot = one("SELECT * FROM lots WHERE opening_source_key='raw'");
    expect((await api('GET', 'dashboard')).data.allergen_pending_lots.map((x: any) => x.lot_no)).not.toContain(lot.lot_no);
    const snapshot = () => one("SELECT * FROM lots WHERE opening_source_key='change'");
    const before = snapshot();
    expect(before).toMatchObject({ allergens_confirmed: 1, allergens_confirmed_by: U.admin, allergens_confirmed_at: expect.any(String) });
    await importCsv('items', 'code,item_type\nRV4,intermediate');
    expect(one("SELECT item_type FROM items WHERE code='RV4'").item_type).toBe('intermediate');
    expect(snapshot()).toEqual(before);
    const dash = (await api('GET', 'dashboard')).data;
    expect(dash.allergen_pending_lots).toEqual([]);
    expect(dash.allergen_confirmed_none_lots.map((x: any) => x.lot_id)).toEqual([before.id]);
  });

  it('フラグが1でも記録がなければ、要確認一覧・確認操作・使用可否判定のすべてで未確認として扱う', async () => {
    const lot = one("SELECT * FROM lots WHERE origin='opening' LIMIT 1");
    let id = lot?.id as number | undefined;
    if (!id) {
      const raw = t.handle.db.select().from(schema.lots).get()!;
      const { id: _i, lot_no: _l, ...rest } = raw;
      id = t.handle.db.insert(schema.lots).values({ ...rest, lot_no: 'NOREC-1', origin: 'opening', opening_source_key: 'norec', material_receipt_id: null, production_result_id: null,
        allergen_ids: [], allergens_confirmed: true, allergens_confirmed_by: null, allergens_confirmed_at: null }).returning().get().id;
      t.handle.db.insert(schema.inventory_balances).values({ lot_id: id, location_id: 1, qty: 5000 }).run();
    } else t.handle.sqlite.prepare('UPDATE lots SET allergens_confirmed=1, allergens_confirmed_by=NULL, allergens_confirmed_at=NULL WHERE id=?').run(id);
    const row = one('SELECT * FROM lots WHERE id=' + id);
    expect(row).toMatchObject({ allergens_confirmed: 1, allergens_confirmed_by: null });
    expect((await api('GET', 'dashboard')).data.allergen_pending_lots.map((x: any) => x.lot_no)).toContain(row.lot_no);
    expect((await api('GET', 'lots/allergen-pending')).data.map((x: any) => x.lot_no)).toContain(row.lot_no);
    const lotRow = t.handle.db.select().from(schema.lots).all().find((l) => l.id === id)!;
    expect(lotUnusableReasons({ status: lotRow.status, expiryConfirmed: true, allergensConfirmed: lotAllergensConfirmed(lotRow) })).toContain('allergens_unconfirmed');
    expect((await api('PUT', `lots/${id}/allergens`, { allergen_ids: [], reason: '再確認' }, U.quality)).status).toBe(200);
    expect(one('SELECT * FROM lots WHERE id=' + id)).toMatchObject({ allergens_confirmed: 1, allergens_confirmed_by: U.quality });
  });

  it('シードの入荷ロットは入荷の記録が根拠で、要確認に出ない', async () => {
    const received = t.handle.db.select().from(schema.lots).all().filter((l) => l.origin === 'received');
    expect(received.length).toBeGreaterThan(0);
    expect(received.every(lotAllergensConfirmed)).toBe(true);
    const pending = (await api('GET', 'dashboard')).data.allergen_pending_lots.map((x: any) => x.lot_no);
    for (const l of received) expect(pending).not.toContain(l.lot_no);
  });
});

// R3-H1 の対照試験。0002 の既定値で入った旧中間品を、区分変更の有無と、0003 適用済みかどうかで比べる。
describe('既存DBの移行（0004・D-38）', () => {
  const reclassify = async (sqlite: Database.Database, file: string) => {
    const headers = { cookie: 'koume_uid=' + U.admin };
    const app = createApp({ sqlite, db: drizzle(sqlite, { schema }), path: file });
    const form = new FormData();
    form.set('import_type', 'items');
    form.set('file', new File(['code,item_type\nI03,material'], 'change.csv'));
    const up = await app.request('/api/imports', { method: 'POST', headers, body: form });
    expect(up.status).toBe(201);
    const { job, suggested_mapping } = await up.json() as { job: { id: number }; suggested_mapping: Record<string, string> };
    const url = '/api/imports/' + job.id;
    const pv = await app.request(url + '/validate', { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'upsert', mapping: suggested_mapping }) });
    expect((await pv.json() as { can_commit: boolean }).can_commit).toBe(true);
    expect((await app.request(url + '/commit', { method: 'POST', headers })).status).toBe(200);
  };

  for (const [label, upTo] of [['0002まで適用のDB（0003と0004が続けて当たる）', 3], ['0003を適用済みのDB（0004だけが当たる）', 4]] as const) {
    for (const changed of [false, true]) {
      it(`${label}：旧中間品${changed ? '（移行前に原材料へ区分変更）' : ''}が要確認に出る`, async ({ onTestFinished }) => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'koume-fix3-'));
        onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
        const { file, mid, none } = await prepareLegacyDb(dir, upTo);
        const sqlite = new Database(file);
        try {
          sqlite.pragma('foreign_keys = ON');
          // 0002 の既定値 true で入った状態を再現（0003 適用済みのDBでも、0003 より前に入った行の状態は同じ）
          sqlite.prepare("UPDATE lots SET allergen_ids='[]', allergens_confirmed=1 WHERE id=?").run(mid);
          // 製造ロットは実際にはコードが true を明示して書く（0003 適用後のスキーマでは既定値が false なので、ここで揃える）
          sqlite.prepare("UPDATE lots SET allergens_confirmed=1 WHERE lot_no='MADE'").run();
          if (changed) await reclassify(sqlite, file);
          // 0005 の補正で 0004 の不具合を見逃さないよう、0004 直後の保存値も照合する。
          migrateThrough(drizzle(sqlite, { schema }), dir, 5);
          expect(sqlite.prepare('SELECT allergens_confirmed FROM lots WHERE id=?').pluck().get(mid)).toBe(0);
        } finally { sqlite.close(); }
        // prepareLegacyDb は journal を切り詰めた一時フォルダで作る。通常の起動経路（全移行）で開き直す
        const h = openDb(file);
        onTestFinished(() => { if (h.sqlite.open) h.sqlite.close(); });
        const res = await createApp(h).request('/api/dashboard', { headers: { cookie: 'koume_uid=' + U.admin } });
        const data = await res.json() as { allergen_pending_lots: { lot_no: string; lot_id: number }[]; allergen_confirmed_none_lots: { lot_no: string }[] };
        expect(data.allergen_pending_lots.some((l) => l.lot_id === mid)).toBe(true);
        expect(h.sqlite.prepare('SELECT allergens_confirmed AS c, allergens_confirmed_by AS b FROM lots WHERE id=?').get(mid)).toEqual({ c: 0, b: null });
        expect(h.db.select().from(schema.lots).all().find((l) => l.id === mid)?.allergen_ids).toEqual([]); // 値は復元も消去もしない
        // 根拠付きで確認済みの「含有なし」と、入荷・製造のロットは保持
        expect(names(data.allergen_confirmed_none_lots)).toContain('VERIFIED-NONE');
        expect(h.sqlite.prepare("SELECT allergens_confirmed AS c FROM lots WHERE lot_no='MADE'").get()).toEqual({ c: 1 });
        expect(h.db.select().from(schema.lots).all().find((l) => l.id === none.id)).toEqual(none);
        expect(h.sqlite.pragma('foreign_key_check')).toEqual([]);
        expect(h.sqlite.pragma('integrity_check', { simple: true })).toBe('ok');
      });
    }
  }
});
