// ステップ2検証（impl2-review-report.md）の残り3件の回帰テスト：
// H-01（D-39 ロットに期限種別を保存）、M-01（D-40 外観NGは自動保留）、L-01（D-41 暫定日数 0＝当日・NULL＝未設定）。
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { eq } from 'drizzle-orm';
import { MIGRATIONS_DIR, schema, verifyBalances } from '@koume/db';
import * as dbSchema from '../../../packages/db/src/schema';
import { setup, U } from './helpers';

let t: ReturnType<typeof setup>;
beforeEach(() => { t = setup('2026-12-27'); });
afterEach(() => { t.handle.sqlite.close(); });

const api = (method: string, url: string, json?: unknown, user = U.admin) => t.req(method, '/api/' + url, { user, json });
const db = () => t.handle.db;
const item = (code: string) => db().select().from(schema.items).where(eq(schema.items.code, code)).get()!;
const unit = (code: string) => db().select().from(schema.units).where(eq(schema.units.code, code)).get()!;
const lotById = (id: number) => db().select().from(schema.lots).where(eq(schema.lots.id, id)).get()!;
const supplier = () => db().select().from(schema.suppliers).get()!;
const receipt = (lines: Record<string, unknown>[], extra: Record<string, unknown> = {}) =>
  ({ received_on: '2026-12-27', supplier_id: supplier().id, lines, ...extra });
const line = (code: string, value: string, unitCode: string, extra: Record<string, unknown> = {}) =>
  ({ item_id: item(code).id, input_value: value, input_unit_id: unit(unitCode).id, ...extra });
/** 品目の期限種別だけを PUT で変える（管理者。品目マスタの画面と同じ経路） */
const changeItemType = async (code: string, expiry_type: string) => {
  const cur = (await api('GET', 'items/' + item(code).id)).data;
  const r = await api('PUT', 'items/' + cur.id, { ...cur, expiry_type });
  expect(r.status).toBe(200);
};
const detail = async (lotId: number) => (await api('GET', 'lots/' + lotId)).data;
const label = async (lotId: number) => (await api('GET', `lots/${lotId}/label`)).data;
const reasonCodes = (d: any) => d.unusable_reasons.map((x: { code: string }) => x.code);

describe('H-01 / D-39：ロットは作成時の期限種別を持ち、品目の種別変更は既存ロットに効かない', () => {
  it('賞味期限 → なし：仮期限のロットは賞味期限のまま確認でき、確認後に使用可になる。ラベルも賞味期限', async () => {
    const r = await api('POST', 'receipts', receipt([line('M001', '1', 'g')]), U.warehouse); // 期限空欄＝仮期限（暫定180日）
    expect(r.status).toBe(201);
    const lotId = r.data.lots[0].lot_id;
    expect(lotById(lotId)).toMatchObject({ expiry_type: 'best_before', expiry_date: '2027-06-25', expiry_confirmed: false });

    await changeItemType('M001', 'none');

    const d = await detail(lotId);
    expect(d.lot.expiry_type).toBe('best_before'); // ロットは受け入れ時の種別のまま
    expect(d.usable).toBe(false);
    expect(reasonCodes(d)).toContain('expiry_unconfirmed');
    const lb = await label(lotId);
    expect(lb).toMatchObject({ expiry_type: 'best_before', expiry_date: '2027-06-25', expiry_confirmed: false });

    // 期限の確認が通る（品目が none でも、ロットの種別で判定する）
    const c = await api('POST', `lots/${lotId}/expiry-confirm`, { expiry_date: '2027-01-01', basis: '包装' }, U.warehouse);
    expect(c.status).toBe(200);
    const d2 = await detail(lotId);
    expect(d2.usable).toBe(true);
    expect(d2.lot).toMatchObject({ expiry_type: 'best_before', expiry_date: '2027-01-01', expiry_confirmed: true });
    expect(await label(lotId)).toMatchObject({ expiry_type: 'best_before', expiry_date: '2027-01-01', expiry_confirmed: true });
    // 在庫一覧もロットの種別を返す
    const row = (await api('GET', 'stock')).data.rows.find((x: any) => x.lot_id === lotId);
    expect(row).toMatchObject({ expiry_type: 'best_before', usable: true });
  });

  it('なし → 消費期限：期限なしで受け入れたロットは、種別変更後も「なし」で使用可・期限の確認は不要（409）。ラベルは期限なし', async () => {
    const r = await api('POST', 'receipts', receipt([line('K001', '1', 'sheet')]), U.warehouse);
    expect(r.status).toBe(201);
    const lotId = r.data.lots[0].lot_id;
    expect(lotById(lotId)).toMatchObject({ expiry_type: 'none', expiry_date: null, expiry_confirmed: true });

    await changeItemType('K001', 'use_by');

    const d = await detail(lotId);
    expect(d.lot.expiry_type).toBe('none');
    expect(d.usable).toBe(true);
    expect(d.unusable_reasons).toEqual([]);
    expect(await label(lotId)).toMatchObject({ expiry_type: 'none', expiry_date: null });
    const c = await api('POST', `lots/${lotId}/expiry-confirm`, { expiry_date: '2027-01-01', basis: '包装' }, U.warehouse);
    expect(c.status).toBe(409);
  });

  it('品目の種別変更は、変更後に入荷するロットにだけ効く（期限の入力が要る）', async () => {
    await changeItemType('K001', 'use_by');
    // 暫定日数が未設定（NULL）の品目は、期限なしで受け入れられない
    const bad = await api('POST', 'receipts', receipt([line('K001', '1', 'sheet')]), U.warehouse);
    expect(bad.status).toBe(422);
    expect(bad.data.error).toContain('期限を入力してください');
    const ok = await api('POST', 'receipts', receipt([line('K001', '1', 'sheet', { expiry_date: '2027-03-01' })]), U.warehouse);
    expect(ok.status, JSON.stringify(ok.data)).toBe(201);
    expect(lotById(ok.data.lots[0].lot_id)).toMatchObject({ expiry_type: 'use_by', expiry_date: '2027-03-01', expiry_confirmed: true });
    expect(await label(ok.data.lots[0].lot_id)).toMatchObject({ expiry_type: 'use_by' });
    expect((await detail(ok.data.lots[0].lot_id)).usable).toBe(true);
  });

  it('不変条件：期限を要する種別のロットは、期限日が空のあいだ（確認済みフラグが立っていても）使用可にしない', async () => {
    const r = await api('POST', 'receipts', receipt([line('M001', '1', 'g', { expiry_date: '2027-06-30' })]), U.warehouse);
    const lotId = r.data.lots[0].lot_id;
    expect((await detail(lotId)).usable).toBe(true);
    // 不整合なデータ（期限を要する種別で、確認済みなのに期限が空）を直接作る
    t.handle.sqlite.prepare('UPDATE lots SET expiry_date=NULL, expiry_confirmed=1 WHERE id=?').run(lotId);
    const d = await detail(lotId);
    expect(d.usable).toBe(false);
    expect(reasonCodes(d)).toContain('expiry_unconfirmed');
    // 期限なしの種別（none）なら期限日 NULL は正当
    t.handle.sqlite.prepare("UPDATE lots SET expiry_type='none' WHERE id=?").run(lotId);
    expect((await detail(lotId)).usable).toBe(true);
  });

  it('期首取込のロットも取込時の品目の期限種別を保存する', async () => {
    const csv = 'opening_source_key,item_code,location_code,made_on,expiry_date,qty,unit\nOP-1,M004,WH-COLD,2026-12-20,2027-01-10,1,kg\n';
    const form = new FormData();
    form.set('file', new File([csv], 'opening.csv'));
    form.set('import_type', 'opening_stock');
    const up = await t.req('POST', '/api/imports', { user: U.admin, form });
    expect(up.status).toBe(201);
    const p = `imports/${up.data.job.id}`;
    const v = await api('POST', p + '/validate', { mapping: up.data.suggested_mapping, mode: 'upsert' });
    expect(v.data.summary.error).toBe(0);
    expect((await api('POST', p + '/commit')).status).toBe(200);
    const lot = db().select().from(schema.lots).all().find((l) => l.opening_source_key === 'OP-1')!;
    expect(lot).toMatchObject({ expiry_type: 'use_by', expiry_date: '2027-01-10' }); // M004 鶏卵は消費期限
  });
});

describe('M-01 / D-40：入荷時の外観NGは自動で保留。解除は実施者と理由が記録される', () => {
  it('NG入荷は保留で受け入れ、使用不可。保留理由・保留者が残り、操作ログに保留が残る。外観OKは従来どおり使用可', async () => {
    const r = await api('POST', 'receipts', receipt([
      line('M004', '1000', 'g', { expiry_date: '2026-12-27', inspection: { appearance: 'ng', note: '外観不良' } }),
      line('M001', '1', 'g', { expiry_date: '2027-06-30', inspection: { appearance: 'ok', note: '' } }),
    ]), U.warehouse);
    expect(r.status).toBe(201);
    const [ng, ok] = r.data.lots;
    expect(ng.held).toBe(true);
    expect(ok.held).toBe(false);
    expect(lotById(ng.lot_id)).toMatchObject({ status: 'hold', hold_reason: '受入時の外観NG：外観不良', held_by: U.warehouse });
    expect(lotById(ng.lot_id).held_at).toBeTruthy();
    const d = await detail(ng.lot_id);
    expect(d.usable).toBe(false);
    expect(reasonCodes(d)).toContain('hold');
    expect((await detail(ok.lot_id)).usable).toBe(true);
    const logs = t.handle.sqlite.prepare("SELECT user_id, reason, after FROM audit_logs WHERE entity='lots' AND entity_id=? AND action='hold'").all(ng.lot_id) as any[];
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ user_id: U.warehouse, reason: '受入時の外観NG：外観不良' });
    expect(verifyBalances(db())).toEqual([]); // 在庫は載っている（保留中の在庫）
    expect((await api('GET', 'stock')).data.rows.find((x: any) => x.lot_id === ng.lot_id)).toMatchObject({ status: 'hold', usable: false, qty: 1000000 });
  });

  it('保留の解除は、権限者（品質管理）が理由を添えた場合だけ。実施者と理由が操作ログに残る', async () => {
    const r = await api('POST', 'receipts', receipt([
      line('M004', '1000', 'g', { expiry_date: '2026-12-27', inspection: { appearance: 'ng', note: '外観不良' } }),
    ]), U.warehouse);
    const lotId = r.data.lots[0].lot_id;
    expect((await api('POST', `lots/${lotId}/release`, { reason: '再検査で問題なし' }, U.warehouse)).status).toBe(403); // 倉庫に解除権限はない
    expect((await api('POST', `lots/${lotId}/release`, { reason: '' }, U.quality)).status).toBe(400); // 理由なしは不可
    expect((await api('POST', `lots/${lotId}/release`, {}, U.quality)).status).toBe(400);
    expect(lotById(lotId).status).toBe('hold');
    expect((await api('POST', `lots/${lotId}/release`, { reason: '再検査で問題なし' }, U.quality)).status).toBe(200);
    expect(lotById(lotId)).toMatchObject({ status: 'available', hold_reason: null });
    const log = t.handle.sqlite.prepare("SELECT user_id, reason, before FROM audit_logs WHERE entity='lots' AND entity_id=? AND action='release'").get(lotId) as any;
    expect(log).toMatchObject({ user_id: U.quality, reason: '再検査で問題なし' });
    expect(JSON.parse(log.before)).toMatchObject({ status: 'hold', hold_reason: '受入時の外観NG：外観不良' });
    expect((await detail(lotId)).usable).toBe(true);
  });

  it('NGなのに内容が空なら受け入れない（従来どおり。ロットも作られない）', async () => {
    const before = db().select().from(schema.lots).all().length;
    const r = await api('POST', 'receipts', receipt([line('M004', '1000', 'g', { expiry_date: '2026-12-27', inspection: { appearance: 'ng', note: '' } })]), U.warehouse);
    expect(r.status).toBe(422);
    expect(db().select().from(schema.lots).all().length).toBe(before);
  });
});

describe('L-01 / D-41：暫定期限日数 0＝入荷日当日、NULL＝未設定', () => {
  const setProv = async (code: string, prov: number | null) => {
    const cur = (await api('GET', 'items/' + item(code).id)).data;
    const r = await api('PUT', 'items/' + cur.id, { ...cur, provisional_shelf_life_days: prov });
    expect(r.status).toBe(200);
    expect(r.data.provisional_shelf_life_days).toBe(prov);
    expect(item(code).provisional_shelf_life_days).toBe(prov);
  };

  it('0 は入荷日当日の仮期限（期限未確認）で受け入れる。未設定（NULL）は期限の入力を求めて422。0 と NULL は別の値として保存される', async () => {
    await setProv('M001', 0);
    const r = await api('POST', 'receipts', receipt([line('M001', '1', 'g')], { received_on: '2026-12-26' }), U.warehouse);
    expect(r.status).toBe(201);
    const lotId = r.data.lots[0].lot_id;
    expect(lotById(lotId)).toMatchObject({ expiry_date: '2026-12-26', expiry_confirmed: false });
    expect((await detail(lotId)).usable).toBe(false); // 確認するまで使用不可

    await setProv('M001', null);
    const bad = await api('POST', 'receipts', receipt([line('M001', '1', 'g')]), U.warehouse);
    expect(bad.status).toBe(422);
    expect(bad.data.error).toContain('暫定期限日数');
    // 期限を入力すれば NULL の品目でも受け入れられる
    expect((await api('POST', 'receipts', receipt([line('M001', '1', 'g', { expiry_date: '2027-06-30' })]), U.warehouse)).status).toBe(201);
  });

  it('品目マスタの暫定日数は未設定（空欄）で保存できる。バリデーションは負数を拒否', async () => {
    const cur = (await api('GET', 'items/' + item('M002').id)).data;
    expect(cur.provisional_shelf_life_days).toBe(365);
    expect((await api('PUT', 'items/' + cur.id, { ...cur, provisional_shelf_life_days: -1 })).status).toBe(400);
    await setProv('M002', null);
  });

  it('品目CSV：暫定期限日数の空欄は「未設定」。0 は 0（当日）。更新でも空欄で未設定にできる', async () => {
    const run = async (csv: string) => {
      const form = new FormData();
      form.set('file', new File([csv], 'items.csv'));
      form.set('import_type', 'items');
      const up = await t.req('POST', '/api/imports', { user: U.admin, form });
      const p = `imports/${up.data.job.id}`;
      const v = await api('POST', p + '/validate', { mapping: up.data.suggested_mapping, mode: 'upsert' });
      expect(v.data.summary.error).toBe(0);
      expect((await api('POST', p + '/commit')).status).toBe(200);
    };
    const head = 'code,name,item_type,base_unit,default_unit,expiry_type,provisional_shelf_life_days\n';
    await run(head + 'X001,新規A,material,g,g,best_before,\nX002,新規B,material,g,g,best_before,0\n');
    expect(item('X001').provisional_shelf_life_days).toBeNull();
    expect(item('X002').provisional_shelf_life_days).toBe(0);
    await run('code,provisional_shelf_life_days\nM001,\nX001,7\n'); // 更新：M001 は空欄＝未設定にする、X001 は 7
    expect(item('M001').provisional_shelf_life_days).toBeNull();
    expect(item('X001').provisional_shelf_life_days).toBe(7);
  });

  it('期首取込：期限が空欄で暫定日数が未設定なら行エラー、0 なら製造日当日の仮期限（期限未確認）', async () => {
    await setProv('M001', 0);
    await setProv('M002', null);
    const csv = 'opening_source_key,item_code,location_code,made_on,expiry_date,qty,unit\n'
      + 'Z-0,M001,WH-RAW,2026-12-20,,1,kg\nZ-NULL,M002,WH-RAW,2026-12-20,,1,kg\n';
    const form = new FormData();
    form.set('file', new File([csv], 'opening.csv'));
    form.set('import_type', 'opening_stock');
    const up = await t.req('POST', '/api/imports', { user: U.admin, form });
    const p = `imports/${up.data.job.id}`;
    const v = await api('POST', p + '/validate', { mapping: up.data.suggested_mapping, mode: 'upsert' });
    expect(v.data.summary).toMatchObject({ error: 1 });
    const rows = (await api('GET', p + '/rows')).data.rows;
    expect(rows[0].status).toBe('ok');
    const norm = JSON.parse((t.handle.sqlite.prepare('SELECT normalized FROM import_rows WHERE import_job_id=? AND row_no=1').get(up.data.job.id) as { normalized: string }).normalized);
    expect(norm).toMatchObject({ expiry_date: '2026-12-20', expiry_confirmed: false, expiry_type: 'best_before' });
    expect(rows[1].status).toBe('error');
    expect(rows[1].errors[0]).toMatchObject({ column: 'expiry_date' });
  });
});

describe('マイグレーション 0006（D-39・D-41）', () => {
  it('0005 までのDBに適用：既存ロットに品目の現在の種別を埋め、暫定日数は 0→NULL・1以上は保持。外部キーは壊れない', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'koume-mig6-'));
    try {
      fs.mkdirSync(path.join(tmp, 'meta'));
      const journal = JSON.parse(fs.readFileSync(path.join(MIGRATIONS_DIR, 'meta/_journal.json'), 'utf8'));
      expect(journal.entries.at(-1).tag).toBe('0006_lot_expiry_type');
      const old = { ...journal, entries: journal.entries.slice(0, -1) };
      fs.writeFileSync(path.join(tmp, 'meta/_journal.json'), JSON.stringify(old));
      for (const e of old.entries) fs.copyFileSync(path.join(MIGRATIONS_DIR, e.tag + '.sql'), path.join(tmp, e.tag + '.sql'));

      const sqlite = new Database(':memory:');
      sqlite.pragma('foreign_keys = ON');
      const db = drizzle(sqlite, { schema: dbSchema });
      migrate(db, { migrationsFolder: tmp });
      expect(sqlite.prepare("SELECT name FROM pragma_table_info('lots') WHERE name='expiry_type'").all()).toEqual([]);
      sqlite.prepare("INSERT INTO units (code,name,dimension,created_at,updated_at) VALUES ('g','g','weight','x','x')").run();
      const unitId = (sqlite.prepare("SELECT id FROM units WHERE code='g'").get() as { id: number }).id;
      const addItem = (code: string, type: string, prov: number) => sqlite.prepare(
        `INSERT INTO items (code,name,item_type,base_unit_id,default_unit_id,expiry_type,provisional_shelf_life_days,created_at,updated_at) VALUES (?,?,'material',?,?,?,?,'x','x')`)
        .run(code, code, unitId, unitId, type, prov).lastInsertRowid as number;
      const a = addItem('A', 'best_before', 180), b = addItem('B', 'none', 0), c = addItem('C', 'use_by', 0), d = addItem('D', 'use_by', 1);
      const addLot = (no: string, itemId: number) => sqlite.prepare(
        `INSERT INTO lots (lot_no,item_id,origin,made_on,usable_from,allergen_ids,created_at,updated_at) VALUES (?,?,'received','2026-12-01','2026-12-01','[]','x','x')`).run(no, itemId);
      addLot('LA', a); addLot('LB', b); addLot('LC', c);

      migrate(db, { migrationsFolder: MIGRATIONS_DIR });
      const types = Object.fromEntries((sqlite.prepare('SELECT lot_no, expiry_type FROM lots').all() as any[]).map((r) => [r.lot_no, r.expiry_type]));
      expect(types).toEqual({ LA: 'best_before', LB: 'none', LC: 'use_by' });
      const prov = Object.fromEntries((sqlite.prepare('SELECT code, provisional_shelf_life_days AS p FROM items').all() as any[]).map((r) => [r.code, r.p]));
      expect(prov).toEqual({ A: 180, B: null, C: null, D: 1 });
      expect(sqlite.pragma('foreign_key_check')).toEqual([]);
      expect(sqlite.prepare("SELECT \"notnull\" AS n FROM pragma_table_info('items') WHERE name='provisional_shelf_life_days'").get()).toEqual({ n: 0 });
      sqlite.close();
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });
});
