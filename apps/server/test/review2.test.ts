// D-32〜35 の再検証。CSV は画面と同じマッピング・検証・確定の経路を通す。
import { afterEach, beforeEach, expect, it } from 'vitest';
import { schema } from '@koume/db';
import { lotUnusableReasons } from '@koume/domain';
import { setup, U } from './helpers';

let t: ReturnType<typeof setup>;
beforeEach(() => { t = setup(); });
afterEach(() => { t.handle.sqlite.close(); });
const api = (method: string, path: string, json?: unknown, user = U.admin) => t.req(method, '/api/' + path, { user, json });
const get = async (path: string) => {
  const r = await api('GET', path);
  expect(r.status).toBe(200);
  return r.data;
};
const one = (sql: string) => t.handle.sqlite.prepare(sql).get() as Record<string, any>;
async function preview(type: string, csv: string, ignore: string[] = []) {
  const form = new FormData();
  form.set('file', new File([csv], 'review2.csv'));
  form.set('import_type', type);
  const up = await t.req('POST', '/api/imports', { user: U.admin, form });
  expect(up.status).toBe(201);
  const path = 'imports/' + up.data.job.id;
  const mapping = up.data.suggested_mapping;
  for (const k of ignore) mapping[k] = '';
  const validate = async () => {
    const r = await api('POST', path + '/validate', { mapping, mode: 'upsert' });
    expect(r.status).toBe(200);
    return r.data;
  };
  const result = await validate();
  const normalized = (row = 1) => JSON.parse(one(`SELECT normalized FROM import_rows WHERE import_job_id=${up.data.job.id} AND row_no=${row}`).normalized);
  return { path, result, normalized, validate, commit: () => api('POST', path + '/commit') };
}
const header = 'opening_source_key,item_code,location_code,made_on,qty,unit,expiry_date\n';
const prod = 'prod,P001,WH-PRD,2026-12-20,12,pc,2027-01-09\n';
const raw = 'raw,M001,WH-RAW,2026-12-20,1,bag,2027-05-01\n';
const item = async (code: string, item_type = 'intermediate') => {
  const r = await api('POST', 'items', { code, name: code, item_type, base_unit_id: 1, default_unit_id: 1, expiry_type: 'best_before', shelf_life_days: 10 });
  expect(r.status).toBe(201);
  return r.data.id;
};

it('D-32 承認した親を日付送りの前後で表示し、子の廃止後も評価日を選べる', async () => {
  const D = '2026-12-27', tomorrow = '2026-12-28';
  const child = await item('IA'), parent = await item('PA', 'product');
  async function activate(pid: number, cid: number, date: string) {
    const v = await api('POST', 'boms', { product_item_id: pid });
    const url = 'boms/' + v.data.version.id;
    expect((await api('PUT', url, { base_output_value: '1', base_output_unit_id: 1,
      lines: [{ component_item_id: cid, input_value: '1', input_unit_id: 1 }] })).status).toBe(200);
    expect((await api('POST', url + '/activate', { effective_from: date })).status).toBe(200);
    return url;
  }
  await activate(child, 5, D);
  const egg = await activate(child, 8, tomorrow);
  const p = await activate(parent, child, tomorrow);
  expect((await get(p)).derived_allergens).toMatchObject({ determined: true, contains: [4], evaluationDate: D });
  expect((await get(p + '?evaluation_date=' + tomorrow)).derived_allergens.contains).toEqual([6]);
  expect((await api('POST', 'demo/advance', {})).status).toBe(200);
  expect((await get(p)).derived_allergens).toMatchObject({ determined: true, contains: [6], evaluationDate: tomorrow });
  expect((await api('POST', egg + '/retire', { reason: '廃止' })).status).toBe(200);
  for (const path of [p, 'items/' + parent]) {
    expect((await get(path)).derived_allergens).toMatchObject({ determined: false, unresolved: [{ itemId: child, reason: 'missing' }] });
    expect((await api('GET', path + '?evaluation_date=2026-02-29')).status).toBe(400);
  }
  expect((await get(p + '?evaluation_date=' + D)).derived_allergens.contains).toEqual([4]);
});

it('D-32 セットの一方が重複でも他方の小麦は参考値。M01一覧・詳細、M03で理由が一致', async () => {
  t.handle.sqlite.exec('UPDATE bom_versions SET effective_to=NULL WHERE product_item_id=1 AND version_no=1');
  const set = (await get('items')).find((x: any) => x.code === 'S001');
  for (const row of [set, await get('items/' + set.id), await get('boms/5')]) {
    expect(row.derived_allergens).toMatchObject({ determined: false, contains: [4], unresolved: [{ itemId: 1, reason: 'overlap' }] });
  }
});

it('D-33 5区分の期首在庫。製品・中間品・セットだけ要確認、倉庫の確定根拠を記録', async () => {
  await item('IA');
  const p = await preview('opening_stock', header + prod + raw +
    'int,IA,WH-PRD,2026-12-20,1,g,2027-01-09\nset,S001,WH-PRD,2026-12-20,1,box,2027-01-09\npkg,K001,WH-RAW,2026-12-20,1,sheet,\n');
  expect((await p.commit()).status).toBe(200);
  const rows = t.handle.db.select().from(schema.lots).all().filter(l => l.origin === 'opening');
  const pending = (await get('dashboard')).allergen_pending_lots.map((x: any) => x.lot_id);
  expect(pending).toHaveLength(3);
  for (const l of rows) {
    const unknown = ['int', 'prod', 'set'].includes(l.opening_source_key!);
    expect(l.allergens_confirmed).toBe(!unknown);
    expect(l.allergen_ids).toEqual(l.opening_source_key === 'raw' ? [4] : []);
    expect(pending.includes(l.id)).toBe(unknown);
    expect(lotUnusableReasons({ status: l.status, expiryConfirmed: l.expiry_confirmed, allergensConfirmed: l.allergens_confirmed }))
      .toEqual(unknown ? ['allergens_unconfirmed'] : []);
  }
  const id = rows.find(r => r.opening_source_key === 'int')!.id;
  const path = 'lots/' + id + '/allergens';
  expect((await api('PUT', path, { allergen_ids: [], reason: '  ' }, U.warehouse)).status).toBe(400);
  const r = await api('PUT', path, { allergen_ids: [6], reason: '旧品の規格書' }, U.warehouse);
  expect(r.data).toMatchObject({ allergens_confirmed: true, allergens_confirmed_by: U.warehouse, allergens_confirmed_at: expect.any(String) });
  expect((await get('audit-logs?entity=lots'))[0]).toMatchObject({ entity_id: id, reason: '旧品の規格書',
    before: { allergens_confirmed: false, allergen_ids: [] }, after: { allergens_confirmed: true, allergen_ids: [6] } });
  expect((await get('dashboard')).allergen_pending_lots).toHaveLength(2);
});

it('D-32/33 他担当者の古い画面からの再確定で含有を消せない', async () => {
  expect((await (await preview('opening_stock', header + prod)).commit()).status).toBe(200);
  const id = (await get('lots/allergen-pending'))[0].lot_id;
  const path = 'lots/' + id + '/allergens';
  expect((await api('PUT', path, { allergen_ids: [4], reason: '規格書' }, U.quality)).status).toBe(200);
  expect((await api('PUT', path, { allergen_ids: [], reason: '再送' }, U.warehouse)).status).toBe(409);
  expect(one('SELECT * FROM lots WHERE id=' + id)).toMatchObject({ allergen_ids: '[4]', allergens_confirmed_by: U.quality });
  expect(await get('audit-logs?entity=lots')).toHaveLength(1);
});

it('D-33 受入済み原材料は期首の確認APIで変更できない', async () => {
  const id = t.seed.lotAliases.E1;
  expect((await api('PUT', 'lots/' + id + '/allergens', { allergen_ids: [], reason: '別ロット' }, U.quality)).status).toBe(409);
  expect(one('SELECT allergen_ids FROM lots WHERE id=' + id).allergen_ids).toBe('[6]');
});

it('D-34 M02で25kg→30kg。第2行だけ変化でも全行停止、再プレビュー後に履歴と残高と受払が一致', async () => {
  const p = await preview('opening_stock', header + prod + raw);
  expect(p.normalized(2).qty).toBe(25_000_000);
  const c = (await get('unit-conversions')).find((x: any) => x.item_id === 5 && x.from_unit_id === 7);
  expect(c.factor_milli).toBe(25_000_000);
  expect((await api('PUT', 'unit-conversions/' + c.id, { ...c, factor_milli: 30_000_000 })).status).toBe(200);
  expect(await p.commit()).toMatchObject({ status: 409, data: { details: { stale_rows: [2] } } });
  expect((await get(p.path)).job.status).toBe('uploaded');
  expect((await p.commit()).status).toBe(409);
  for (const table of ['lots', 'inventory_balances', 'inventory_transactions']) expect(one('SELECT count(*) n FROM ' + table).n).toBe(15);
  expect((await p.validate()).can_commit).toBe(true);
  expect(p.normalized(2).qty).toBe(30_000_000);
  expect((await p.commit()).status).toBe(200);
  expect(one("SELECT b.qty bal,t.qty tx FROM lots l JOIN inventory_balances b ON l.id=b.lot_id JOIN inventory_transactions t ON l.id=t.lot_id WHERE opening_source_key='raw'"))
    .toEqual({ bal: 30_000_000, tx: 30_000_000 });
});

it('D-34 先行登録で複数行が新規から更新に変わる。無関係な行を含め反映0', async () => {
  const p = await preview('suppliers', 'code,name\nVX,CSV\nVY,CSV\nVZ,CSV');
  for (const code of ['VX', 'VZ']) expect((await api('POST', 'suppliers', { code, name: '先行' })).status).toBe(201);
  expect(await p.commit()).toMatchObject({ status: 409, data: { details: { stale_rows: [1, 3] } } });
  expect(one("SELECT count(*) n FROM suppliers WHERE name='CSV'").n).toBe(0);
  expect((await p.validate()).summary).toMatchObject({ insert: 1, update: 2 });
  expect((await p.commit()).status).toBe(200);
});

it.each(['含有', '暫定期限'])('D-34 期首のプレビュー後に原材料の%sが変われば再検証', async (change) => {
  const p = await preview('opening_stock', header + raw.replace('2027-05-01', ''));
  const m = await get('items/5');
  const changes = change === '含有' ? { allergens: [] } : { provisional_shelf_life_days: 12 };
  expect((await api('PUT', 'items/5', { ...m, ...changes })).status).toBe(200);
  expect(await p.commit()).toMatchObject({ status: 409, data: { details: { stale_rows: [1] } } });
});

it('D-35 取込対象から明示的に外した最低残存率・ルールは検証値にも含めない', async () => {
  const p = await preview('customers', 'code,name,shelf_life_rule,shelf_life_min_ratio\nC001,改称,none,0/1', ['shelf_life_rule', 'shelf_life_min_ratio']);
  expect(p.normalized()).toEqual({ code: 'C001', name: '改称' });
  expect((await p.commit()).status).toBe(200);
  expect(one("SELECT * FROM customers WHERE code='C001'")).toMatchObject({ name: '改称', shelf_life_rule: 'min_ratio', shelf_life_min_ratio_num: 2, shelf_life_min_ratio_den: 3 });
});

it.each([['C001', 'shelf_life_min_ratio'], ['C002', 'shelf_life_min_days']])('D-35 %s のルールを維持したまま必要値だけを消せない', async (code, key) => {
  const p = await preview('customers', 'code,' + key + '\n' + code + ',');
  expect(p.result.summary.error).toBe(1);
  expect((await p.commit()).status).toBe(409);
});

it('D-35 最低残存率が登録済みなら同じルールだけの指定も有効', async () => {
  const p = await preview('customers', 'code,shelf_life_rule\nC001,min_ratio');
  expect(p.result.can_commit).toBe(true);
  expect(p.normalized()).toEqual({ code: 'C001', shelf_life_rule: 'min_ratio' });
});

it('D-35 基準単位を省いた個数品の安全在庫・最小・刻みはすべて整数', async () => {
  const p = await preview('items', 'code,safety_stock,lot_size_min,lot_size_step\nP001,1.1,2.2,3.3');
  expect((await get(p.path + '/rows')).rows[0].errors.map((e: any) => e.column)).toEqual(['safety_stock', 'lot_size_min', 'lot_size_step']);
  expect((await p.commit()).status).toBe(409);
});

it('D-35 製品の期限日数とセット区分を省略した検査は現行値を参照', async () => {
  const p = await preview('items', 'code,item_type,expiry_type\nP001,product,best_before\nS001,product,best_before');
  expect(p.result.summary).toMatchObject({ update: 2, error: 0 });
  expect((await p.commit()).status).toBe(200);
  expect(one("SELECT is_set FROM items WHERE code='S001'").is_set).toBe(1);
});

it('D-35 注意喚起の注記だけを更新でき、種別はそのまま', async () => {
  const p = await preview('item_allergens', 'item_code,allergen_code,note\nP001,milk,確認済み');
  expect((await p.commit()).status).toBe(200);
  expect(one('SELECT * FROM item_allergens WHERE item_id=1 AND allergen_id=7')).toMatchObject({ source: 'advisory', note: '確認済み' });
});

it('D-35 換算係数だけの更新で換算先と概算区分を維持', async () => {
  const p = await preview('unit_conversions', 'item_code,from_unit,factor\nM001,bag,30000');
  expect((await p.commit()).status).toBe(200);
  expect(one('SELECT * FROM unit_conversions WHERE item_id=5 AND from_unit_id=7')).toMatchObject({ to_unit_id: 1, factor_milli: 30_000_000, is_approximate: 0 });
});

it('D-35 配合は明細を置換し、未指定の開始日と指定終了日の整合性を検査', async () => {
  const csv = 'product_code,version_no,component_code,qty,unit,';
  const row = 'P001,3,M001,1,g,';
  const draft = await preview('boms', csv + 'base_output_qty,effective_from,change_reason\n' + row + '10,2027-02-01,試作');
  expect((await draft.commit()).status).toBe(200);
  const change = await preview('boms', 'product_code,version_no,component_code,qty,unit\nP001,3,M004,2,g');
  expect((await change.commit()).status).toBe(200);
  expect(one('SELECT * FROM bom_versions v JOIN bom_lines l ON v.id=l.bom_version_id WHERE v.version_no=3'))
    .toMatchObject({ component_item_id: 8, qty: 2000, change_reason: '試作', base_output_qty: 10000, effective_from: '2027-02-01' });
  const p = await preview('boms', csv + 'effective_to\n' + row + '2027-01-31');
  expect(p.result.summary.error).toBe(1);
  expect((await p.commit()).status).toBe(409);
});

it('D-35/37 得意先区分の空欄は更新では行エラー。最低残存日数などは変わらない', async () => {
  const p = await preview('customers', 'code,customer_type\nC002,');
  expect(p.result.summary.error).toBe(1);
  expect((await p.commit()).status).toBe(409);
  expect(one("SELECT * FROM customers WHERE code='C002'")).toMatchObject({ customer_type: expect.not.stringMatching(/^$/), shelf_life_rule: 'min_days', shelf_life_min_days: 10 });
});

it('D-35 仕入先は指定した電話だけ空にし、名称・無効状態・備考を維持', async () => {
  expect((await api('POST', 'suppliers', { code: 'VX', name: '仕入先', phone: '123', is_active: false, note: '既存' })).status).toBe(201);
  const p = await preview('suppliers', 'code,phone\nVX,');
  expect((await p.commit()).status).toBe(200);
  expect(one("SELECT * FROM suppliers WHERE code='VX'")).toMatchObject({ name: '仕入先', phone: '', is_active: 0, note: '既存' });
});

it('D-35 配合明細の必須列は実際のCSV見出しに対応させる', async () => {
  const draft = await api('POST', 'boms', { product_item_id: 1, copy_from_version_id: 2 });
  const form = new FormData();
  form.set('import_type', 'boms');
  form.set('file', new File(['product_code,version_no,component_code,unit\nP001,' + draft.data.version.version_no + ',M001,g'], 'b.csv'));
  const { data } = await t.req('POST', '/api/imports', { user: U.admin, form });
  const result = await api('POST', 'imports/' + data.job.id + '/validate', { mode: 'upsert', mapping: { ...data.suggested_mapping, absent: 'qty' } });
  expect(result.status).toBe(422);
});
