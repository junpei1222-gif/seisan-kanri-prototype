// 再検証（impl1-review2-report.md）の R2-H1・R2-H2・R2-M1 の回帰テスト（D-36・D-37）。
import { afterEach, beforeEach, expect, it } from 'vitest';
import { schema } from '@koume/db';
import { setup, U } from './helpers';

let t: ReturnType<typeof setup>;
beforeEach(() => { t = setup(); });
afterEach(() => { t.handle.sqlite.close(); });
const api = (method: string, path: string, json?: unknown, user = U.admin) => t.req(method, '/api/' + path, { user, json });
const one = (sql: string) => t.handle.sqlite.prepare(sql).get() as Record<string, any>;
async function preview(type: string, csv: string, mode = 'upsert') {
  const form = new FormData();
  form.set('file', new File([csv], 'fix2.csv'));
  form.set('import_type', type);
  const up = await t.req('POST', '/api/imports', { user: U.admin, form });
  expect(up.status).toBe(201);
  const path = 'imports/' + up.data.job.id;
  const r = await api('POST', path + '/validate', { mapping: up.data.suggested_mapping, mode });
  expect(r.status).toBe(200);
  const errors = (row = 1) => JSON.parse(one(`SELECT errors FROM import_rows WHERE import_job_id=${up.data.job.id} AND row_no=${row}`).errors) as { column: string; message: string }[];
  return { result: r.data, errors, commit: () => api('POST', path + '/commit') };
}

// ---- R2-H1 / D-36 ----
it('D-36 含有確認の既定値は未確認。確認操作を通るまで要確認一覧に出て、根拠付きの「含有なし」とは区別される', async () => {
  // 既定値に頼って作ったロット（期首の製品）は未確認になる
  const base = t.handle.db.select().from(schema.lots).get()!;
  const { id: _i, lot_no: _l, allergens_confirmed: _c, allergens_confirmed_by: _b, allergens_confirmed_at: _a, ...rest } = base;
  const prod = one("SELECT id FROM items WHERE code='P001'").id;
  const lot = t.handle.db.insert(schema.lots).values({ ...rest, lot_no: 'DFLT-1', item_id: prod, origin: 'opening', opening_source_key: 'dflt', production_result_id: null,
    material_receipt_id: null, allergen_ids: [] }).returning().get();
  expect(lot).toMatchObject({ allergens_confirmed: false, allergens_confirmed_by: null, allergen_ids: [] });
  t.handle.db.insert(schema.inventory_balances).values({ lot_id: lot.id, location_id: 1, qty: 5000 }).run();

  const dash = async () => (await api('GET', 'dashboard')).data;
  expect((await dash()).allergen_pending_lots.map((x: any) => x.lot_no)).toContain('DFLT-1');
  expect((await dash()).allergen_confirmed_none_lots).toEqual([]);

  // 根拠なしでは確認できない（既定値のまま確認済みにならない）
  const path = `lots/${lot.id}/allergens`;
  expect((await api('PUT', path, { allergen_ids: [], reason: '' }, U.quality)).status).toBe(400);
  expect(one('SELECT allergens_confirmed AS c FROM lots WHERE id=' + lot.id).c).toBe(0);

  // 根拠付きで「含有なし」と確認 → 確認済み・含有なし（未確認一覧から外れ、別枠に出る）
  expect((await api('PUT', path, { allergen_ids: [], reason: '旧ロットの表示で含有なしを確認' }, U.quality)).status).toBe(200);
  expect(one('SELECT * FROM lots WHERE id=' + lot.id)).toMatchObject({ allergens_confirmed: 1, allergen_ids: '[]', allergens_confirmed_by: U.quality });
  const d = await dash();
  expect(d.allergen_pending_lots.map((x: any) => x.lot_no)).not.toContain('DFLT-1');
  expect(d.allergen_confirmed_none_lots.map((x: any) => x.lot_no)).toEqual(['DFLT-1']);
});

it('D-36 導出して確定するロット（シードの入荷ロット・CSVの期首原材料）は既定値に頼らず確認済み', async () => {
  expect(one("SELECT count(*) AS n FROM lots WHERE origin='received' AND allergens_confirmed=0").n).toBe(0);
  const header = 'opening_source_key,item_code,location_code,made_on,qty,unit,expiry_date\n';
  const p = await preview('opening_stock', header + 'raw,M001,WH-RAW,2026-12-20,1,bag,2027-05-01\nprod,P001,WH-PRD,2026-12-20,12,pc,2027-01-09\n', 'insert_only');
  expect((await p.commit()).status).toBe(200);
  expect(one("SELECT * FROM lots WHERE opening_source_key='raw'")).toMatchObject({ allergens_confirmed: 1, allergen_ids: '[4]' });
  expect(one("SELECT * FROM lots WHERE opening_source_key='prod'")).toMatchObject({ allergens_confirmed: 0, allergen_ids: '[]' });
});

// ---- R2-H2 / D-37 ----
it('D-37 更新で選んだ有効フラグの空欄は行エラー。無効化した得意先が再有効化されない', async () => {
  t.handle.sqlite.prepare("UPDATE customers SET is_active=0 WHERE code='C002'").run();
  expect(one("SELECT is_active FROM customers WHERE code='C002'").is_active).toBe(0);
  const p = await preview('customers', 'code,is_active\nC002,');
  expect(p.result.summary).toMatchObject({ error: 1 });
  expect(p.errors()).toEqual([expect.objectContaining({ column: 'is_active', message: expect.stringContaining('空欄にできません') })]);
  expect((await p.commit()).status).toBe(409);
  expect(one("SELECT is_active FROM customers WHERE code='C002'").is_active).toBe(0);
  // 明示的な値なら更新できる
  const ok = await preview('customers', 'code,is_active\nC002,1');
  expect(ok.result.summary.error).toBe(0);
  expect((await ok.commit()).status).toBe(200);
  expect(one("SELECT is_active FROM customers WHERE code='C002'").is_active).toBe(1);
});

it('D-37 区分・既定値のある列（納品期限ルール・区分・数量・リードタイム・真偽値）の空欄も更新では行エラー', async () => {
  const c = await preview('customers', 'code,shelf_life_rule\nC001,');
  expect(c.result.summary.error).toBe(1);
  expect((await c.commit()).status).toBe(409);
  expect(one("SELECT * FROM customers WHERE code='C001'")).toMatchObject({ shelf_life_rule: 'min_ratio', shelf_life_min_ratio_num: 2, shelf_life_min_ratio_den: 3 });
  for (const col of ['storage_temp', 'lead_days', 'safety_stock', 'is_set', 'is_active']) { // 暫定期限日数は D-41 で空欄＝未設定を許す（impl2-fix.test.ts で検査）
    const p = await preview('items', `code,${col}\nM001,`);
    expect(p.result.summary.error, col).toBe(1);
    expect(p.errors()[0]).toMatchObject({ column: col });
  }
  expect((await preview('suppliers', 'code,is_active\nV001,')).result.summary.error).toBe(1);
  expect((await preview('unit_conversions', 'item_code,from_unit,to_unit,is_approximate\nM001,bag,g,')).result.summary.error).toBe(1);
  expect((await preview('item_allergens', 'item_code,allergen_code,source\nM001,wheat,')).result.summary.error).toBe(1);
});

it('D-37 値なしが正当な任意項目（住所・電話・備考など）は更新でも空欄で「空にする」。新規行は既定値のある列だけ空欄可', async () => {
  const p = await preview('suppliers', 'code,phone,note\nV001,,');
  expect(p.result.summary.error).toBe(0);
  expect((await p.commit()).status).toBe(200);
  expect(one("SELECT phone, note FROM suppliers WHERE code='V001'")).toMatchObject({ phone: '', note: '' });
  // 新規行：設計で既定値が定められている列（有効＝1）の空欄は既定値、必須の名称の空欄はエラー
  const n = await preview('customers', 'code,name,is_active\nCNEW,新規得意先,\nCBAD,,\n');
  expect(n.result.summary).toMatchObject({ error: 1 });
  expect((await n.commit()).status).toBe(409);
  const n2 = await preview('customers', 'code,name,is_active\nCNEW,新規得意先,\n');
  expect((await n2.commit()).status).toBe(200);
  expect(one("SELECT is_active FROM customers WHERE code='CNEW'").is_active).toBe(1);
});

// ---- R2-M1 ----
it('R2-M1 既定単位の空欄は更新のプレビュー時点でエラー。確定時に制約違反で落ちない', async () => {
  const p = await preview('items', 'code,default_unit\nP001,');
  expect(p.result.summary).toMatchObject({ error: 1, update: 0 });
  expect(p.errors()).toEqual([expect.objectContaining({ column: 'default_unit' })]);
  const before = one("SELECT default_unit_id FROM items WHERE code='P001'");
  const r = await p.commit();
  expect(r.status).toBe(409);
  expect(String(r.data.error ?? r.data.message ?? JSON.stringify(r.data))).not.toMatch(/NOT NULL|constraint/i);
  expect(one("SELECT default_unit_id FROM items WHERE code='P001'")).toEqual(before);
  // 明示した単位なら更新できる。新規行の空欄は設計どおり基準単位になる
  const ok = await preview('items', 'code,default_unit\nP001,pc');
  expect(ok.result.summary.error).toBe(0);
  const fresh = await preview('items', 'code,name,item_type,base_unit,expiry_type,shelf_life_days,default_unit\nPN1,新品,product,pc,best_before,10,\n');
  expect(fresh.result.summary.error).toBe(0);
  expect((await fresh.commit()).status).toBe(200);
  const row = one("SELECT base_unit_id, default_unit_id FROM items WHERE code='PN1'");
  expect(row.default_unit_id).toBe(row.base_unit_id);
});
