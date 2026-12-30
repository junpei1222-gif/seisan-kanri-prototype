// ステップ5の独立検証。各ケースの終了時に履歴から残高を復元し、参照整合性も検査する。
import { afterEach, beforeEach, expect, it } from 'vitest';
import { schema, verifyBalances } from '@koume/db';
import { addDays } from '@koume/domain';
import { setup, U } from './helpers';

const D = '2026-12-27';
const d = (days: number) => addDays(D, days);
let t: ReturnType<typeof setup>;
beforeEach(() => { t = setup(D); });
afterEach(() => {
  expect(verifyBalances(t.handle.db)).toEqual([]);
  expect(t.handle.sqlite.pragma('foreign_key_check')).toEqual([]);
  t.handle.sqlite.close();
});
const sql = (q: string, ...params: (string | number)[]) => t.handle.sqlite.prepare(q).all(...params) as any[];
const item = (code = 'P001') => sql('select * from items where code=?', code)[0];
const customer = (code: string) => sql('select id from customers where code=?', code)[0].id;
const unit = (code: string) => sql('select id from units where code=?', code)[0].id;
const req = (url: string, json?: unknown, method = 'POST') => t.req(method, '/api/' + url, { json, user: U.admin });
async function ok(url: string, json?: unknown, method = 'POST') {
  const r = await req(url, json, method);
  expect(r.status, url + ' ' + r.data.error).toBeLessThan(300);
  return r.data;
}
const get = (url: string) => ok(url, undefined, 'GET');
const line = (qty: number, code = 'P001', u = 'pc') => ({ item_id: item(code).id, input_unit_id: unit(u), input_value: String(qty) });
const body = (qty = 48, c = 'C003', ship = 0) => ({
  customer_id: customer(c), order_date: d(-1), ship_date: d(ship), confirm: true, lines: [line(qty)],
});
const auto = () => ok('h01/auto-allocate', {});
const shipment = (id: number) => 'h02/shipments/' + id;
const releases = () => sql("select * from shipment_lines where status='released'");
const active = () => sql("select * from shipment_lines where status='allocated' order by id");
async function releaseAll() {
  for (const l of active()) await ok('h01/shipment-lines/' + l.id + '/release', { reason: '手配変更' });
}

function lot(no: string, qty: number, made: number, expiry: number, code = 'P001', usable = made) {
  const { db } = t.handle;
  const product = item(code);
  const row = db.insert(schema.lots).values({
    lot_no: no, item_id: product.id, origin: 'opening', opening_source_key: no, made_on: d(made), expiry_type: 'best_before',
    expiry_date: d(expiry), usable_from: d(usable), expiry_confirmed: true, allergen_ids: [],
    allergens_confirmed: true, allergens_confirmed_by: U.admin, allergens_confirmed_at: D,
  }).returning().get();
  const stock = { lot_id: row.id, location_id: product.default_location_id, qty: qty * 1000 };
  db.insert(schema.inventory_balances).values(stock).run();
  db.insert(schema.inventory_transactions).values({ ...stock, occurred_at: D, tx_type: 'opening' }).run();
  return row;
}

it('4.4項3(e)(g) 受注→案生成→実製造→T+2の引当・QR・出荷まで同じロットを追う', async () => {
  const o = await ok('orders', body());
  const [plan] = (await ok('plan/generate', { to: d(4) })).created;
  await ok('production-orders/' + plan.id + '/release', {});
  const rid = (await ok('floor/orders/' + plan.id + '/start', { kind: 'new' })).result_id;
  const path = 'floor/results/' + rid;
  await ok(path, { good_input: { pc: 48 } }, 'PUT');
  await ok(path + '/consume', { proposed: true });
  const made = await ok(path + '/register');
  await ok('floor/orders/' + plan.id + '/complete');
  expect(made.usable_from).toBe(d(2));
  const candidates = (id: number) => get('h01/lines/' + id + '/candidates');
  for (const off of [1, 2]) {
    const extra = await ok('orders', body(48, 'C003', off));
    const c = await candidates(extra.lines[0].id);
    expect(c.candidates).toMatchObject([{ lot_id: made.lot_id, usable: off === 2 }]);
    await ok('orders/' + extra.id + '/cancel', { reason: '候補確認済み' });
  }
  for (const day of [0, 1, 2]) {
    if (day) await ok('demo/advance', { days: 1 });
    const c = await candidates(o.lines[0].id);
    expect(c).toMatchObject({ ship_date: D, judge_date: d(day), candidates: [{ lot_id: made.lot_id, usable: day === 2 }] });
    if (day < 2) expect(c.candidates[0].reasons[0].label).toContain('出荷可能日前');
    expect((await auto()).allocated_qty).toBe(day === 2 ? 48000 : 0);
  }
  const sh = shipment(active()[0].shipment_id);
  await ok(sh + '/scan', { lot_no: made.lot_no });
  expect(await ok(sh + '/confirm', {})).toMatchObject({ ship_date: d(2), shipped_qty: 48000 });
  expect(await get('orders/' + o.id)).toMatchObject({ ship_date: D, status: 'shipped' });
  expect(sql("select lot_id,qty from inventory_transactions where tx_type='ship'")).toEqual([{ lot_id: made.lot_id, qty: -48000 }]);
});

it.each([false, true])('4.4項8(n) ロットごとの実数と不足数をP01・H01で突合。Xにも条件あり=%s', async (both) => {
  lot('L1', 48, -5, 15);
  lot('L2', 48, -14, 16);
  if (both) t.handle.sqlite.exec("update customers set shelf_life_rule='min_days', shelf_life_min_days=1 where code='C003'");
  const x = await ok('orders', body(48, 'C003', -1));
  const y = await ok('orders', body(48, 'C001'));
  const p = (await get('plan?from=' + D + '&to=' + d(3))).result.items.find((i: any) => i.itemId === item().id);
  await auto();
  const rows = (await get('h01/lines')).lines;
  expect(rows.map((r: any) => r.order_no)).toEqual(both ? [x.order_no, y.order_no] : [y.order_no, x.order_no]);
  for (const r of rows) {
    const demand = p.demands.find((q: any) => q.orderNo === r.order_no);
    const today = demand.assigned.filter((a: any) => a.day === D);
    const lots = r.allocations.map((a: any) => [a.lot_no, a.qty]);
    expect(lots).toEqual(today.map((a: any) => [a.supplyLabel, a.qty]));
    expect(r.shortage_qty).toBe(48000 - today.reduce((n: number, a: any) => n + a.qty, 0));
    const isY = r.order_no === y.order_no;
    expect(lots).toEqual(both && isY ? [] : [[isY || both ? 'L1' : 'L2', 48000]]);
    if (both && isY) expect(demand.assigned).toMatchObject([{ day: d(2), qty: 48000, supplyKind: 'case' }]);
  }
});

it('D-06 最低残存率2/3ちょうどで照合済みでも翌日の確定時に拒否', async () => {
  lot('RATIO', 48, -10, 20);
  await ok('orders', body(48, 'C001'));
  await auto();
  const sh = shipment(active()[0].shipment_id);
  await ok(sh + '/scan', { lot_no: 'RATIO' });
  expect(active()[0].picked).toBe(1);
  await ok('demo/advance', { days: 1 });
  const r = await req(sh + '/confirm', {});
  expect(r.status).toBe(409);
  expect(r.data.details.failures[0].reasons.join()).toMatch(/納品期限|残存率/);
  expect(sql("select * from inventory_transactions where tx_type='ship'")).toEqual([]);
});

it('判断2 引当中の単価・単位・内訳・得意先・日付変更を成功扱いにしない', async () => {
  lot('LOCK', 48, -2, 18);
  const b = body();
  const url = 'orders/' + (await ok('orders', b)).id;
  await auto();
  const before = active();
  for (const patch of [
    { lines: [{ ...line(48), unit_price: 100 }] }, { lines: [line(8, 'P001', 'box')] },
    { lines: [{ item_id: item().id, parts: [{ unit_id: unit('pc'), value: '48' }] }] },
    { customer_id: customer('C001') }, { order_date: D }, { ship_date: d(1) }, { customer_order_no: 'PO' },
  ]) expect.soft((await req(url, { ...b, ...patch }, 'PUT')).status, JSON.stringify(patch)).toBe(409);
  // D-48：引当中に変更できるのは備考だけ（得意先注文番号は不可）
  expect(await ok(url, { ...b, note: '備考' }, 'PUT')).toMatchObject({ note: '備考', customer_order_no: '' });
  expect(active()).toEqual(before);
});

it('D-47 解除後に品目を外し、入数変更後に再追加した1箱は現行換算を使う', async () => {
  lot('REUSE', 48, -2, 18);
  const b = { ...body(), lines: [line(1, 'P001', 'box'), line(1, 'P003')] };
  const o = await ok('orders', b);
  expect(o.lines[0].qty).toBe(6000);
  await auto();
  await releaseAll();
  const history = releases();
  expect(history).toHaveLength(1);
  const path = 'orders/' + o.id;
  await ok(path, { ...b, lines: [line(1, 'P003')] }, 'PUT');
  const conversion = (await get('unit-conversions?item_id=' + item().id)).find((c: any) => c.from_unit_id === unit('box'));
  await ok('unit-conversions/' + conversion.id, { ...conversion, factor_milli: 12000 }, 'PUT');
  const updated = await ok(path, b, 'PUT');
  expect(updated.lines.find((l: any) => l.item_id === item().id).qty).toBe(12000);
  await auto();
  expect(active()).toMatchObject([{ qty: 12000 }]);
  expect(active()[0].id).not.toBe(history[0].id);
  expect(releases()).toEqual(history);
});

it('4.4項3(a) 二つの引当を照合後、片方を別端末で保留。元の明細での確定を全体拒否', async () => {
  const a = lot('HOLD', 10, -2, 10);
  lot('SAFE', 14, -2, 12);
  await ok('orders', body(24));
  await auto();
  const sh = shipment(active()[0].shipment_id);
  const expected_line_ids = active().map(l => l.id);
  for (const lot_no of ['HOLD', 'SAFE']) await ok(sh + '/scan', { lot_no });
  await ok('lots/' + a.id + '/hold', { reason: '検品中' });
  expect((await req(sh + '/scan', { lot_no: 'HOLD' })).status).toBe(409);
  expect((await req(sh + '/confirm', { expected_line_ids })).status).toBe(409);
  expect(sql("select * from inventory_transactions where tx_type='ship'")).toEqual([]);
  expect(active()).toMatchObject([{ qty: 14000, picked: 1 }]);
  expect((await get('h01/lines')).lines).toMatchObject([{ state: 'realloc', shipped_qty: 0 }]);
});

it('4.4項9・10 同一ロットの3か所を別々に戻す。取消途中の失敗は全件ロールバック', async () => {
  const a = lot('SPLIT', 10, -2, 12);
  const origin = item().default_location_id;
  const loc = (code: string) => sql('select id from locations where code=?', code)[0].id;
  const ship = loc('WH-SHIP'), other = loc('WH-QUA');
  for (const to_location_id of [other, ship]) {
    await ok('stock/operations', { kind: 'move', lot_id: a.id, location_id: origin, input_value: '2', input_unit_id: unit('pc'), to_location_id });
  }
  const o = await ok('orders', body(10));
  await auto();
  const lines = active();
  expect(lines.map(l => [l.location_id, l.qty, l.fefo_rank])).toEqual([[ship, 2000, 1], [origin, 6000, 1], [other, 2000, 1]]);
  const sh = shipment(lines[0].shipment_id);
  for (const l of lines) await ok('h02/shipment-lines/' + l.id + '/pick', { picked: true });
  await ok(sh + '/confirm', { expected_line_ids: lines.map(l => l.id) });
  const snapshot = () => ['inventory_balances', 'inventory_transactions', 'shipment_lines', 'shipments', 'sales_order_lines', 'sales_orders', 'audit_logs']
    .map(table => sql('select * from ' + table));
  const before = snapshot();
  t.handle.sqlite.exec(`create temp trigger fail_second before insert on inventory_transactions
    when new.tx_type='ship_cancel' and exists(select 1 from inventory_transactions where tx_type='ship_cancel')
    begin select raise(abort,'2件目の戻しで検証用のエラー'); end`);
  const reason = '誤確定';
  const r = await req(sh + '/cancel', { reason });
  expect(r.status).toBe(409);
  expect(r.data.error).toContain('2件目');
  expect(snapshot()).toEqual(before);
  t.handle.sqlite.exec('drop trigger fail_second');
  await ok(sh + '/cancel', { reason });
  const back = sql("select ref_type,ref_id,lot_id,location_id,qty from inventory_transactions where tx_type='ship_cancel' order by ref_id");
  expect(back).toEqual(lines.map(({ id, lot_id, location_id, qty }) => ({ ref_type: 'shipment_lines', ref_id: id, lot_id, location_id, qty })));
  expect(sql("select * from shipment_lines where status='shipped'")).toEqual([]);
  expect(await get('orders/' + o.id)).toMatchObject({ status: 'confirmed', lines: [{ status: 'open', shipped_qty: 0 }] });
  const after = snapshot();
  expect((await req(sh + '/cancel', { reason })).status).toBe(409);
  expect(snapshot()).toEqual(after);
});

it('D-47 備考更新から別ロットの再引当・出荷・取消まで解除履歴を全列維持する', async () => {
  const a = lot('OLD', 10, -2, 10);
  const b = lot('NEW', 10, -2, 12);
  const input = body(10);
  const o = await ok('orders', input);
  await auto();
  await releaseAll();
  const history = releases();
  expect(history).toMatchObject([{ lot_id: a.id, status: 'released' }]);
  const ol = sql('select * from sales_order_lines');
  const update = await ok('orders/' + o.id, { ...input, note: '要連絡' }, 'PUT');
  expect(update.note).toBe('要連絡');
  expect(sql('select * from sales_order_lines')).toEqual(ol);
  await ok('h01/allocate', { sales_order_line_id: o.lines[0].id,
    picks: [{ lot_id: b.id, location_id: item().default_location_id, input_value: '10', override_reason: '指定あり' }] });
  const [fresh] = active();
  expect(fresh.id).not.toBe(history[0].id);
  const sh = shipment(fresh.shipment_id);
  await ok(sh + '/scan', { lot_no: b.lot_no });
  await ok(sh + '/confirm', { expected_line_ids: [fresh.id] });
  expect((await req(sh + '/cancel', { reason: '　 ' })).status).toBe(400);
  await ok(sh + '/cancel', { reason: '誤出荷' });
  expect(releases()).toEqual(history);
  expect(sql("select ref_id,lot_id,qty from inventory_transactions where tx_type in ('ship','ship_cancel') order by id"))
    .toEqual([-10000, 10000].map(qty => ({ ref_id: fresh.id, lot_id: b.id, qty })));
});
