import { expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import Database from 'better-sqlite3';
import { openDb, schema } from '@koume/db';
import { lotUnusableReasons } from '@koume/domain';
import { createApp } from '../src/app';
import { setup, U } from './helpers';
import { prepareLegacyDb } from './review3-db';

it('D-36 0002の実ファイルを移行し、S02の区別・旧含有ログ・再起動後の確定状態を検査', async ({ onTestFinished }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'koume-review3-'));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { file, mid, none, contains, flags } = await prepareLegacyDb(dir);
  expect(flags).toEqual(['PENDING']);
  let h = openDb(file);
  onTestFinished(() => { if (h.sqlite.open) h.sqlite.close(); });
  type Row = { lot_no: string };
  type Dashboard = { allergen_pending_lots: Row[]; allergen_confirmed_none_lots: Row[] };
  const get = async <T = Dashboard>(url: string) => {
    const r = await createApp(h).request('/api/' + url, { headers: { cookie: 'koume_uid=' + U.admin } });
    expect(r.status).toBe(200);
    return await r.json() as T;
  };
  const lots = h.db.select().from(schema.lots).all();
  expect(lots).toHaveLength(24);
  expect(h.db.select().from(schema.inventory_balances).all()).toHaveLength(24);
  expect(h.sqlite.pragma('foreign_key_check')).toEqual([]);
  expect(h.sqlite.pragma('integrity_check', { simple: true })).toBe('ok');
  for (const old of [none, contains]) expect(lots.find(x => x.id === old.id)).toEqual(old);
  // D-38：記録のない期首ロットは区分に関係なく未確認（旧原材料OLD-M・資材OLD-Kも含む）。入荷・製造・根拠付き確認は保持
  const expected = ['OLD-I', 'OLD-K', 'OLD-M', 'OLD-P', 'OLD-SET', 'PENDING'];
  const names = (rows: Row[]) => rows.map(x => x.lot_no).sort();
  const dash = await get('dashboard');
  expect(names(dash.allergen_pending_lots)).toEqual(expected);
  expect(names(dash.allergen_confirmed_none_lots)).toEqual(['VERIFIED-NONE']);
  expect(names(await get<Row[]>('lots/allergen-pending'))).toEqual(expected);
  for (const l of lots) {
    expect(l.allergens_confirmed).toBe(!expected.includes(l.lot_no));
    if (!l.allergens_confirmed) {
      expect(l).toMatchObject({ allergens_confirmed_by: null, allergens_confirmed_at: null });
      expect(lotUnusableReasons({ status: l.status, expiryConfirmed: l.expiry_confirmed, allergensConfirmed: l.allergens_confirmed }))
        .toContain('allergens_unconfirmed');
    }
  }
  expect(lots.find(x => x.id === mid)?.allergen_ids).toEqual([4, 6]);
  const put = (reason: string) => createApp(h).request('/api/lots/' + mid + '/allergens', {
    method: 'PUT', headers: { cookie: 'koume_uid=' + U.warehouse, 'content-type': 'application/json' },
    body: JSON.stringify({ reason, allergen_ids: [] }),
  });
  expect((await put('　 ')).status).toBe(400);
  expect((await put('旧表示を照合')).status).toBe(200);
  expect((await put('二重確定')).status).toBe(409);
  h.sqlite.close();
  h = openDb(file);
  const after = await get('dashboard');
  expect(names(after.allergen_pending_lots)).toEqual(expected.filter(n => n !== 'OLD-I'));
  expect(names(after.allergen_confirmed_none_lots)).toEqual(['OLD-I', 'VERIFIED-NONE']);
  const logs = await get<unknown[]>('audit-logs?entity=lots');
  expect(logs).toHaveLength(3);
  expect(logs[0]).toMatchObject({ entity_id: mid, user_id: U.warehouse, reason: '旧表示を照合',
    before: { allergens_confirmed: false, allergen_ids: [4, 6] }, after: { allergens_confirmed: true, allergen_ids: [] } });
  expect(h.db.select().from(schema.lots).all().find(l => l.id === mid)).toMatchObject({
    allergens_confirmed_by: U.warehouse, allergens_confirmed_at: expect.any(String), allergens_confirmed: true, allergen_ids: [],
  });
});

it('D-36 0002で未確認だった期首ロットは、移行前に品目区分が変わっても未確認のまま', async ({ onTestFinished }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'koume-review3-'));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { file, mid } = await prepareLegacyDb(dir);
  const old = new Database(file);
  try {
    // 配合で使われていない中間品。期首取込後の品目区分変更は M08 で可能。
    old.prepare("UPDATE lots SET allergens_confirmed=0, allergen_ids='[]' WHERE id=?").run(mid);
    old.prepare("UPDATE items SET item_type='material' WHERE code='I03'").run();
  } finally { old.close(); }
  const h = openDb(file);
  onTestFinished(() => { h.sqlite.close(); });
  const r = await createApp(h).request('/api/dashboard', { headers: { cookie: 'koume_uid=' + U.quality } });
  const dash = await r.json() as { allergen_pending_lots: { lot_id: number }[] };
  expect(dash.allergen_pending_lots.map(l => l.lot_id)).toContain(mid);
  expect(h.sqlite.prepare('SELECT allergens_confirmed FROM lots WHERE id=?').pluck().get(mid)).toBe(0);
});

function imports() {
  const t = setup();
  const api = (method: string, path: string, json?: unknown) => t.req(method, '/api/' + path, { user: U.admin, json });
  const one = (sql: string) => t.handle.sqlite.prepare(sql).get() as Record<string, unknown>;
  async function preview(type: string, csv: string, mapping?: Record<string, string>) {
    const form = new FormData();
    form.set('file', new File([csv], 'review3.csv'));
    form.set('import_type', type);
    const up = await t.req('POST', '/api/imports', { user: U.admin, form });
    expect(up.status).toBe(201);
    const url = 'imports/' + up.data.job.id;
    const r = await api('POST', url + '/validate', { mode: 'upsert', mapping: mapping ?? up.data.suggested_mapping });
    expect(r.status).toBe(200);
    const rows = (await api('GET', url + '/rows')).data.rows;
    return { ...r.data, rows, commit: () => api('POST', url + '/commit'), errors: () => api('GET', url + '/errors.csv') };
  }
  return { ...t, api, one, preview };
}

it('D-37 M04で無効化後、C002の空欄・別見出し・短い行を拒否、未選択なら保持', async ({ onTestFinished }) => {
  const { handle, api, preview } = imports();
  onTestFinished(() => { handle.sqlite.close(); });
  const customers = async () => (await api('GET', 'customers')).data;
  const c = (await customers()).find((x: any) => x.code === 'C002');
  expect((await api('PUT', 'customers/' + c.id, { ...c, is_active: false })).data.is_active).toBe(false);
  const before = await customers();
  for (const csv of ['code,is_active\nC002,', 'code,is_active\nC002', '得意先コード,有効\nC002,"　 "']) {
    const p = await preview('customers', csv);
    expect(p).toMatchObject({ can_commit: false, summary: { error: 1, update: 0 },
      rows: [{ action: 'update', status: 'error', errors: [{ column: 'is_active' }] }] });
    expect((await p.errors()).data).toContain('is_active');
    expect((await p.commit()).status).toBe(409);
    expect(await customers()).toEqual(before);
  }
  const mixed = await preview('customers', 'code,name,is_active\nC900,新規,\nC002,改称,\nC001,変更,0');
  expect(mixed.summary).toEqual({ total: 3, insert: 1, update: 1, error: 1 });
  expect(mixed.rows[1].status).toBe('error');
  expect((await mixed.commit()).status).toBe(409);
  expect(await customers()).toEqual(before);
  const ok = await preview('customers', 'code,name,is_active\nC002,改称,', { code: 'code', name: 'name', is_active: '' });
  expect((await ok.commit()).status).toBe(200);
  expect((await api('GET', 'customers/' + c.id)).data).toMatchObject({ name: '改称', is_active: false, shelf_life_min_days: 10 });
});

it('R2-M1 基準単位を選んでも選ばなくても空欄更新を拒否、明示値と新規既定値を区別', async ({ onTestFinished }) => {
  const { handle, preview, one } = imports();
  onTestFinished(() => { handle.sqlite.close(); });
  const units = (code: string) => one(`SELECT b.code AS base,d.code AS def FROM items i JOIN units b ON i.base_unit_id=b.id JOIN units d ON i.default_unit_id=d.id WHERE i.code='${code}'`);
  for (const csv of ['code,default_unit\nP001,', 'code,base_unit,default_unit\nP001,pc,']) {
    const p = await preview('items', csv);
    expect(p).toMatchObject({ can_commit: false, summary: { error: 1, update: 0 },
      rows: [{ action: 'update', status: 'error', errors: [{ column: 'default_unit' }] }] });
    expect(await p.commit()).toMatchObject({ status: 409, data: { error: expect.stringContaining('検証結果にエラー') } });
    expect(units('P001')).toEqual({ base: 'pc', def: 'case' });
  }
  const ok = await preview('items', 'code,name,item_type,base_unit,expiry_type,shelf_life_days,default_unit\nP001,更新,product,pc,best_before,20,box\nPN3,新規,product,pc,best_before,10,');
  expect((await ok.commit()).status).toBe(200);
  expect(units('P001').def).toBe('box');
  expect(units('PN3').def).toBe('pc');
});

it('D-37 許可された16列を既存値ありから消去し、条件付き必須の3列は単独消去を拒否', async ({ onTestFinished }) => {
  const { handle, preview, one } = imports();
  onTestFinished(() => { handle.sqlite.close(); });
  handle.sqlite.exec(`
    UPDATE items SET shelf_life_days=12, default_line_id=1, target_yield_permille=970 WHERE code='M001';
    UPDATE customers SET address='住所',phone='電話',shelf_life_min_days=7 WHERE code='C001';
    UPDATE suppliers SET note='連絡先' WHERE code='V001';
    UPDATE item_allergens SET note='旧備考';
  `);
  const save = async (type: string, csv: string) => {
    const p = await preview(type, csv);
    expect(p.can_commit, JSON.stringify(p.rows)).toBe(true);
    expect((await p.commit()).status).toBe(200);
  };
  for (const [type, csv] of [
    ['items', 'code,shelf_life_days\nP001,'],
    ['customers', 'code,shelf_life_min_ratio\nC001,'],
    ['customers', 'code,shelf_life_min_days\nC002,'],
  ]) {
    const p = await preview(type, csv);
    expect(p.summary.error).toBe(1);
    expect((await p.commit()).status).toBe(409);
  }
  await save('items', 'code,shelf_life_days,default_location,default_line,target_yield_permille\nM001,,,,');
  expect(one("SELECT * FROM items WHERE code='M001'")).toMatchObject({
    shelf_life_days: null, default_location_id: null, default_line_id: null, target_yield_permille: null, provisional_shelf_life_days: 180,
  });
  await save('customers', 'code,shelf_life_rule,address,phone,shelf_life_min_days,shelf_life_min_ratio,default_order_unit\nC001,none,,,,,');
  expect(one("SELECT * FROM customers WHERE code='C001'")).toMatchObject({ address: '', phone: '', shelf_life_rule: 'none',
    shelf_life_min_days: null, shelf_life_min_ratio_num: null, shelf_life_min_ratio_den: null, default_order_unit_id: null });
  await save('suppliers', 'code,phone,note\nV001,,');
  expect(one("SELECT * FROM suppliers WHERE code='V001'")).toMatchObject({ phone: '', note: '' });
  await save('item_allergens', 'item_code,allergen_code,note\nP001,milk,');
  expect(one("SELECT * FROM item_allergens WHERE source='advisory'")).toMatchObject({ source: 'advisory', note: '' });
  const header = 'product_code,version_no,component_code,qty,unit,effective_from,effective_to,shelf_life_days,change_reason';
  await save('boms', header + ',base_output_qty\nP001,3,M001,10,g,2027-01-01,2027-01-20,15,旧版,24');
  await save('boms', header + '\nP001,3,M001,10,g,,,,');
  expect(one("SELECT * FROM bom_versions WHERE status='draft'")).toMatchObject({
    effective_from: null, effective_to: null, shelf_life_days: null, change_reason: '', base_output_qty: 24000,
  });
});

it('D-37 既存下書きの基準出来高の単位を選択して空欄にすると、基準単位で上書きせず行エラー', async ({ onTestFinished }) => {
  const { handle, preview, one } = imports();
  onTestFinished(() => { handle.sqlite.close(); });
  const csv = 'product_code,version_no,base_output_qty,base_output_unit,component_code,qty,unit\n';
  const before = await preview('boms', csv + 'P001,3,2,case,M001,1,kg');
  expect((await before.commit()).status).toBe(200);
  const qty = () => one("SELECT base_output_qty FROM bom_versions WHERE status='draft'").base_output_qty;
  expect(qty()).toBe(144000);
  const p = await preview('boms', csv + 'P001,3,2,,M001,1,kg');
  const r = await p.commit();
  expect.soft(p).toMatchObject({ can_commit: false, summary: { error: 1, update: 0 } });
  expect.soft(p.rows[0].errors).toMatchObject([{ column: 'base_output_unit' }]);
  expect.soft(r.status).toBe(409);
  expect(qty()).toBe(144000);
  const explicit = await preview('boms', csv + 'P001,3,2,box,M001,1,kg');
  expect((await explicit.commit()).status).toBe(200);
  expect(qty()).toBe(12000);
  const fresh = await preview('boms', csv + 'P003,2,2,,M001,1,kg');
  expect((await fresh.commit()).status).toBe(200);
  expect(one("SELECT base_output_qty FROM bom_versions WHERE status='draft' AND version_no=2").base_output_qty).toBe(2000);
});

it('D-37 真偽値・区分・既定値付き数量・日数は列ごとにエラーになる', async ({ onTestFinished }) => {
  const { handle, preview } = imports();
  onTestFinished(() => { handle.sqlite.close(); });
  for (const [type, header, values, fields] of [
    ['items', 'code', 'P001', 'item_type,expiry_type,storage_temp,is_set,lead_days,safety_stock,lot_size_min,lot_size_step,is_active'],
    ['customers', 'code', 'C001', 'customer_type,shelf_life_rule,is_active'],
    ['suppliers', 'code', 'V001', 'is_active'],
    ['unit_conversions', 'item_code,from_unit', 'M004,pc', 'is_approximate'],
    ['item_allergens', 'item_code,allergen_code', 'M001,wheat', 'source'],
  ]) {
    const expected = fields.split(',').sort();
    const p = await preview(type, header + ',' + fields + '\n' + values + ','.repeat(expected.length));
    expect(p.rows[0].action).toBe('update');
    expect(p.rows[0].errors.map((e: { column: string }) => e.column).sort()).toEqual(expected);
    expect(p.can_commit).toBe(false);
    expect((await p.commit()).status).toBe(409);
  }
});
