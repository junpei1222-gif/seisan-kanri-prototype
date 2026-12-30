// D-39〜41。画面と同じAPIを経由し、品目を変える前後の保存値と照合する。
import { afterEach, beforeEach, expect, it } from 'vitest';
import { checkLotUsable } from '@koume/domain';
import { setup, U } from './helpers';

const day = '2026-12-27';
let t: ReturnType<typeof setup>;
beforeEach(() => { t = setup(day); });
afterEach(() => { t.handle.sqlite.close(); });
const sql = (s: string) => t.handle.sqlite.prepare(s);
const api = (method: string, path: string, json?: unknown, user = U.admin) =>
  t.req(method, '/api/' + path, { user, json });
async function get(path: string) {
  const res = await api('GET', path);
  expect(res.status).toBe(200);
  return res.data;
}
const line = (code: string, extra = {}) => ({
  item_id: sql('SELECT id FROM items WHERE code=?').pluck().get(code),
  input_unit_id: sql('SELECT base_unit_id FROM items WHERE code=?').pluck().get(code),
  input_value: '1', ...extra,
});
const receive = (lines: unknown[], user = U.admin) =>
  api('POST', 'receipts', { received_on: day, supplier_id: 1, lines }, user);
async function preview(type: string, csv: string) {
  const form = new FormData();
  form.set('file', new File([csv], 'test.csv'));
  form.set('import_type', type);
  const up = await t.req('POST', '/api/imports', { user: U.admin, form });
  expect(up.status).toBe(201);
  const path = 'imports/' + up.data.job.id;
  const v = await api('POST', path + '/validate', { mapping: up.data.suggested_mapping, mode: 'upsert' });
  expect(v.status).toBe(200);
  return { summary: v.data.summary, rows: (await get(path + '/rows')).rows, commit: () => api('POST', path + '/commit') };
}
async function itemsCsv(csv: string) {
  const p = await preview('items', csv);
  expect(p.summary.error).toBe(0);
  expect((await p.commit()).status).toBe(200);
}
const opening = (rows: string) => preview('opening_stock', 'opening_source_key,item_code,location_code,made_on,expiry_date,qty,unit\n' + rows);
const confirm = (id: number) => api('POST', 'lots/' + id + '/expiry-confirm', { expiry_date: '2027-01-01', basis: '包装' }, U.warehouse);

it.each(['M01', 'M08'])('D-39 %sで両方向に変更し、入荷済みと次の入荷を比較', async (route) => {
  const first = await receive([line('M001'), line('K001')]);
  expect(first.status).toBe(201);
  const [a, b] = first.data.lots;
  const items = await get('items');
  if (route === 'M01') {
    for (const [code, expiry_type] of [['M001', 'none'], ['K001', 'use_by']]) {
      const i = items.find((r: any) => r.code === code);
      expect((await api('PUT', 'items/' + i.id, { ...i, expiry_type })).status).toBe(200);
    }
  } else await itemsCsv('code,expiry_type\nM001,none\nK001,use_by\n');
  const check = async (l: typeof a, type: string, date: string | null, ok: boolean) => {
    const expected = { expiry_type: type, expiry_date: date, expiry_confirmed: ok };
    expect(sql('SELECT * FROM lots WHERE id=?').get(l.lot_id)).toMatchObject({ ...expected, expiry_confirmed: Number(ok) });
    const d = await get('lots/by-no/' + l.lot_no);
    expect(d.lot).toMatchObject(expected);
    expect(d.usable).toBe(ok);
    expect(d.unusable_reasons.map((r: any) => r.code)).toEqual(ok ? [] : ['expiry_unconfirmed']);
    expect((await get('stock')).rows.find((r: any) => r.lot_id === l.lot_id)).toMatchObject({ ...expected, usable: ok });
    expect(await get('lots/' + l.lot_id + '/label')).toMatchObject({ ...expected, qr_text: l.lot_no });
  };
  await check(a, 'best_before', '2027-06-25', false);
  await check(b, 'none', null, true);
  expect((await confirm(a.lot_id)).status).toBe(200);
  expect((await confirm(b.lot_id)).status).toBe(409);
  await check(a, 'best_before', '2027-01-01', true);
  await check(b, 'none', null, true);
  expect((await receive([line('K001')])).status).toBe(422);
  const second = await receive([line('M001'), line('K001', { expiry_date: day })]);
  expect(second.status).toBe(201);
  await check(second.data.lots[0], 'none', null, true);
  await check(second.data.lots[1], 'use_by', day, true);
});

it('D-39 空文字と空白だけの日付も4用途で期限未確認として扱う', () => {
  for (const expiryType of ['use_by', 'best_before'] as const)
    for (const expiryDate of [null, '', ' ', '　'])
      for (const purpose of ['consume', 'allocate', 'plan', 'ship'] as const) {
        const r = checkLotUsable({
          lot: { expiryType, expiryDate, expiryConfirmed: true, allergensConfirmed: true, status: 'available', madeOn: day, usableFrom: day },
          purpose, targetDate: day, customerRule: { rule: 'min_days', minDays: 1 },
        });
        expect(r.usable).toBe(false);
        expect(r.reasons.map(x => x.code)).toEqual(['expiry_unconfirmed']);
      }
});

it('D-39 確認済みでも賞味・消費の期限日が空なら未確認の検索・警告対象', async () => {
  const r = await receive(['M001', 'M004'].map(code => line(code, { expiry_date: day })));
  expect(r.status).toBe(201);
  for (const { lot_id } of r.data.lots) {
    sql('UPDATE lots SET expiry_date=? WHERE id=?').run(lot_id === r.data.lots[0].lot_id ? null : '　', lot_id);
    const d = await get('lots/' + lot_id);
    expect(d.lot.expiry_confirmed).toBe(true);
    expect(d.usable).toBe(false);
    expect(d.unusable_reasons.map((x: any) => x.code)).toEqual(['expiry_unconfirmed']);
    const row = (await get('stock?unconfirmed=1')).rows.find((x: any) => x.lot_id === lot_id);
    expect(row).toMatchObject({ expiry_state: 'unconfirmed', expiry_confirmed: false, expiry_date: null, usable: false });
    expect((await get('dashboard')).unconfirmed_lots.map((x: any) => x.lot_id)).toContain(lot_id);
    expect(await get('lots/' + lot_id + '/label')).toMatchObject({ expiry_date: null, expiry_confirmed: false });
  }
});

it('D-39 期限なしの資材に日付を指定した期首行は登録できない', async () => {
  const p = await opening('PK,K001,WH-RAW,2026-12-20,2026-12-21,1,sheet\n');
  expect(p.rows[0].errors).toContainEqual(expect.objectContaining({ column: 'expiry_date' }));
  expect((await p.commit()).status).toBe(409);
  expect(sql("SELECT id FROM lots WHERE opening_source_key='PK'").get()).toBeUndefined();
});

it('D-41 品目CSV更新から入荷・期首確定まで0と空欄を区別し、未選択列は保持する', async () => {
  await itemsCsv('code,provisional_shelf_life_days\nM001,0\nM004,  \n');
  await itemsCsv('code,name\nM001,粉\nM004,卵\n');
  const days = sql("SELECT provisional_shelf_life_days FROM items WHERE code IN ('M001','M004') ORDER BY code").pluck();
  expect(days.all()).toEqual([0, null]);
  expect((await receive([line('M001')])).data.lots[0]).toMatchObject({ expiry_date: day, expiry_confirmed: false });
  expect((await receive([line('M004')])).status).toBe(422);
  const a = 'A,M001,WH-RAW,2026-12-20,,1,g\n';
  const bad = await opening(a + 'B,M004,WH-COLD,2026-12-21,,1,g\n');
  expect(bad.summary.error).toBe(1);
  expect((await bad.commit()).status).toBe(409);
  const p = await opening(a + 'B,M004,WH-COLD,2026-12-21,2027-01-01,1,g\nC,K001,WH-RAW,2026-12-20,,1,sheet\n');
  expect((await p.commit()).status).toBe(200);
  await itemsCsv('code,expiry_type\nM001,none\nM004,best_before\nK001,use_by\n');
  const lots = sql('SELECT id,expiry_type,expiry_date,expiry_confirmed FROM lots WHERE opening_source_key IS NOT NULL ORDER BY opening_source_key').all() as any[];
  expect(lots.map(l => [l.expiry_type, l.expiry_date, l.expiry_confirmed])).toEqual([
    ['best_before', '2026-12-20', 0], ['use_by', '2027-01-01', 1], ['none', null, 1],
  ]);
  expect((await confirm(lots[0].id)).status).toBe(200);
  for (const l of lots) expect((await get('lots/' + l.id + '/label')).expiry_type).toBe(l.expiry_type);
});

it('D-39・41 期首の検証と確定の間に期限種別または暫定日数が変われば再検証が必要', async () => {
  const csv = 'A,M001,WH-RAW,2026-12-20,,1,g\n';
  for (const edit of ['expiry_type\nM001,use_by', 'provisional_shelf_life_days\nM001,0', 'provisional_shelf_life_days\nM001,']) {
    const p = await opening(csv);
    expect(p.summary.error).toBe(0);
    await itemsCsv('code,' + edit + '\n');
    expect((await p.commit()).status).toBe(409);
    expect(sql("SELECT id FROM lots WHERE opening_source_key='A'").get()).toBeUndefined();
  }
});

it('D-40 自動保留と解除は監査ログの失敗時に全取消。解除しても仮期限の間は使用不可', async () => {
  const ng = line('M004', { inspection: { appearance: 'ng', note: '外観不良' } });
  const snapshot = () => ['material_receipts', 'lots', 'inventory_transactions', 'inventory_balances', 'audit_logs']
    .map(table => sql('SELECT * FROM ' + table + ' ORDER BY id').all());
  const fail = async (action: string, run: () => ReturnType<typeof api>) => {
    const before = snapshot();
    t.handle.sqlite.exec("CREATE TEMP TRIGGER deny_log BEFORE INSERT ON audit_logs WHEN NEW.action='" + action + "' BEGIN SELECT RAISE(ABORT,'audit-stop'); END");
    const r = await run();
    t.handle.sqlite.exec('DROP TRIGGER deny_log');
    expect(r.status).toBe(409);
    expect(r.data.error).toContain('audit-stop');
    expect(snapshot()).toEqual(before);
  };
  await fail('hold', () => receive([line('K001'), ng], U.warehouse));
  const { lot_id: id } = (await receive([ng], U.warehouse)).data.lots[0];
  const lot = (await get('lots/' + id)).lot;
  expect(lot).toMatchObject({ status: 'hold', held_by: U.warehouse, hold_reason: '受入時の外観NG：外観不良' });
  expect(lot.held_at).toBe(sql("SELECT occurred_at FROM inventory_transactions WHERE lot_id=? AND tx_type='receive'").pluck().get(id));
  const release = (user: number, reason = '再検査合格') => api('POST', 'lots/' + id + '/release', { reason }, user);
  for (const user of [U.office, U.planner, U.floor1, U.manager, U.warehouse, U.shipping]) expect((await release(user)).status).toBe(403);
  expect((await release(U.quality, '　 ')).status).toBe(400);
  await fail('release', () => release(U.quality));
  expect((await release(U.quality)).status).toBe(200);
  expect(sql("SELECT action,user_id,reason FROM audit_logs WHERE entity='lots' AND entity_id=? ORDER BY id").all(id)).toEqual([
    { action: 'hold', user_id: U.warehouse, reason: '受入時の外観NG：外観不良' },
    { action: 'release', user_id: U.quality, reason: '再検査合格' },
  ]);
  const d = await get('lots/' + id);
  expect(d.usable).toBe(false);
  expect(d.unusable_reasons.map((r: any) => r.code)).toEqual(['expiry_unconfirmed']);
});
