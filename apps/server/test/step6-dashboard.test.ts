// ステップ6：S02 ダッシュボード（設計書 3.2）。各カードの数え方は、元の画面（T01・H01・P02・A01）と同じ判定を使う。
import { describe, it, expect, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { addDays } from '@koume/domain';
import { schema } from '@koume/db';
import { setup, U } from './helpers';

let t: ReturnType<typeof setup>;
let api: (method: string, url: string, json?: unknown, user?: number) => Promise<{ status: number; data: any }>;
const D = '2026-12-27';
const d = (k: number) => addDays(D, k);
beforeEach(() => { t = setup(D); api = (method, url, json, user = U.admin) => t.req(method, '/api/' + url, { user, json }); });

const db = () => t.handle.db;
const item = (code: string) => db().select().from(schema.items).where(eq(schema.items.code, code)).get()!;
const unit = (code: string) => db().select().from(schema.units).where(eq(schema.units.code, code)).get()!;
const cust = (code: string) => db().select().from(schema.customers).where(eq(schema.customers.code, code)).get()!;
const dash = async (user = U.office) => { const r = await api('GET', 'dashboard', undefined, user); expect(r.status).toBe(200); return r.data; };
const advance = async (n = 1) => { expect((await api('POST', 'demo/advance', { days: n }, U.admin)).status).toBe(200); };

async function mkOrder(code: string, qty: string, date = D) {
  const r = await api('POST', 'production-orders', { item_id: item(code).id, planned_date: date, planned_qty_value: qty, planned_qty_unit_id: unit('pc').id }, U.planner);
  expect(r.status, JSON.stringify(r.data)).toBe(201);
  expect((await api('POST', `production-orders/${r.data.id}/release`, {}, U.planner)).status).toBe(200);
  return r.data.id as number;
}
async function mkSales(customer: string, code: string, n: number, shipOff: number) {
  const r = await api('POST', 'orders', { customer_id: cust(customer).id, order_date: d(0), ship_date: d(shipOff), note: '', confirm: true, lines: [{ item_id: item(code).id, input_value: String(n), input_unit_id: unit('pc').id }] }, U.office);
  expect(r.status, JSON.stringify(r.data)).toBe(201);
  return r.data;
}

describe('S02：追加のカード', () => {
  it('リセット直後：在庫のカードは従来どおり。追加のカードはすべて空（「今後のステップ」の仮表示は消える）', async () => {
    const r = await dash();
    expect(r.pending).toBeUndefined();
    expect(r).toMatchObject({ upcoming_shipments: [], big_variance: [], pending_changeovers: [], stale_drafts: [], overdue_orders: [], late_shipments: [] });
    expect(r.today_orders.every((l: any) => l.orders.length === 0)).toBe(true);
    expect(r.today_orders.length).toBeGreaterThan(0);
    expect(r.expired_lots).toBeDefined();
  });

  it('本日の製造指示（ライン別・進捗）：確定済み指示と登録済みの良品数。製造中は進捗が進む', async () => {
    const oid = await mkOrder('P001', '96');
    let r = await dash();
    const l1 = r.today_orders.find((l: any) => l.orders.length > 0);
    expect(l1.orders).toEqual([expect.objectContaining({ order_id: oid, planned_qty: 96_000, registered_qty: 0, status: 'released', kind: 'today' })]);
    const rid = (await api('POST', `floor/orders/${oid}/start`, { kind: 'new' }, U.floor1)).data.result_id;
    await api('PUT', `floor/results/${rid}`, { expected_value: '48', expected_unit_id: unit('pc').id }, U.floor1);
    expect((await api('POST', `floor/results/${rid}/consume`, { proposed: true }, U.floor1)).status).toBe(201);
    await api('PUT', `floor/results/${rid}`, { good_input: { pc: 48 } }, U.floor1);
    expect((await api('POST', `floor/results/${rid}/register`, undefined, U.floor1)).status).toBe(201);
    r = await dash();
    expect(r.today_orders.find((l: any) => l.orders.length > 0).orders[0]).toMatchObject({ status: 'in_progress', registered_qty: 48_000, kind: 'in_progress' });
    // 計画実績差異：48個の登録だけでは計画96個に届かず −50% → 閾値超えとして出る（A01と同じ判定）
    expect(r.big_variance).toEqual([expect.objectContaining({ order_id: oid, diff: -48_000, diff_percent: -50, reasons: expect.arrayContaining(['数量差異']) })]);
  });

  it('本日・翌日の出荷予定と引当状況：要再引当（保留で引当が外れた明細）を先頭に出す。出荷日を過ぎた未出荷の受注は別カード', async () => {
    const lot = db().insert(schema.lots).values({ lot_no: 'Z-S02', item_id: item('P001').id, origin: 'opening', opening_source_key: 'S02', made_on: d(-3), expiry_type: 'best_before', expiry_date: d(12), usable_from: d(-3), expiry_confirmed: true,
      allergen_ids: [], allergens_confirmed: true, allergens_confirmed_by: U.admin, allergens_confirmed_at: `${D}T08:00:00+09:00` }).returning().get();
    db().insert(schema.inventory_balances).values({ lot_id: lot.id, location_id: item('P001').default_location_id!, qty: 200_000 }).run();
    db().insert(schema.inventory_transactions).values({ occurred_at: `${D}T08:00:00+09:00`, tx_type: 'opening', lot_id: lot.id, location_id: item('P001').default_location_id!, qty: 200_000 }).run();
    const a = await mkSales('C003', 'P001', 48, 0);
    await mkSales('C001', 'P001', 24, 1);
    await mkSales('C003', 'P001', 10, 5); // 対象外（5日後）
    expect((await api('POST', 'h01/auto-allocate', {}, U.shipping)).status).toBe(200);
    let r = await dash();
    expect(r.upcoming_shipments.map((x: any) => [x.order_no, x.state, x.allocated_qty])).toEqual([[a.order_no, 'full', 48_000], [expect.any(String), 'full', 24_000]]);
    expect(await api('POST', `lots/${lot.id}/hold`, { reason: '異物混入の疑い' }, U.quality)).toMatchObject({ status: 200 });
    r = await dash();
    expect(r.upcoming_shipments.map((x: any) => x.state)).toEqual(['realloc', 'realloc']);
    expect(r.upcoming_shipments.every((x: any) => x.needs_reallocation)).toBe(true);
    // 日付を2日進めると、出荷日を過ぎて未出荷の受注が別カードに出る
    await advance(2);
    r = await dash();
    expect(r.late_shipments.map((x: any) => [x.order_no, x.rest_qty])).toEqual(expect.arrayContaining([[a.order_no, 48_000]]));
  });

  it('原材料不足：P02と同じ計算。足りない原材料だけが出る', async () => {
    await mkOrder('P001', '1200'); // 栗甘露煮は 18kg 必要、シードは 5kg
    const r = await dash();
    const kuri = r.material_shortages.find((x: any) => x.name === '栗甘露煮');
    expect(kuri).toMatchObject({ unit_name: 'kg' });
    expect(kuri.shortage_qty).toBeGreaterThan(0);
    const p02 = (await api('GET', `requirements?from=${D}&to=${d(7)}`, undefined, U.planner)).data.rows.find((x: any) => x.name === '栗甘露煮');
    expect(kuri.shortage_qty).toBe(p02.shortageQty);
  });

  it('未完了の切替確認と、日をまたいだ下書き・予定日超過の指示', async () => {
    // 直前ロットが乳を含むライン → 次の指示に切替確認が必要
    const L1 = db().select().from(schema.production_lines).where(eq(schema.production_lines.code, 'L1')).get()!;
    const prev = item('P002');
    const po = db().insert(schema.production_orders).values({ order_no: 'PX-S02', item_id: prev.id, production_line_id: L1.id, planned_date: d(-1), planned_qty: 100_000, status: 'completed', release_no: 1 }).returning().get();
    const pr = db().insert(schema.production_results).values({ production_order_id: po.id, status: 'confirmed', business_date: d(-1), started_at: `${d(-1)}T09:00:00+09:00`, finished_at: `${d(-1)}T15:00:00+09:00`, good_qty: 100_000 }).returning().get();
    db().insert(schema.lots).values({ lot_no: 'P-PREV-S02', item_id: prev.id, origin: 'produced', production_result_id: pr.id, made_on: d(-1), expiry_type: 'best_before', expiry_date: d(30), usable_from: d(-1), expiry_confirmed: true,
      allergen_ids: [db().select().from(schema.allergens).where(eq(schema.allergens.code, 'milk')).get()!.id], allergens_confirmed: true, allergens_confirmed_by: U.admin, allergens_confirmed_at: `${D}T08:00:00+09:00` }).run();
    const oid = await mkOrder('P001', '48');
    let r = await dash();
    expect(r.pending_changeovers).toEqual([expect.objectContaining({ order_id: oid, state: 'missing', removed_names: ['乳'] })]);
    // OKを記録すると未完了ではなくなる。NGなら未完了のまま
    const rec = (result: 'ok' | 'ng') => api('POST', 'floor/changeover-checks', { production_order_id: oid, performed_by: U.floor1, confirmed_by: U.floor2, result, swab_test_result: result === 'ok' ? 'pass' : 'fail', note: '',
      checklist: { equipment_cleaned: true, tools_replaced: true, leftovers_removed: true, visual_check: true } }, U.floor1);
    await rec('ng');
    expect((await dash()).pending_changeovers[0]).toMatchObject({ state: 'ng' });
    await rec('ok');
    r = await dash();
    expect(r.pending_changeovers).toEqual([]);
    // 開始して下書きのまま日付を進める → 日をまたいだ下書き。未開始の確定済み指示は予定日超過
    const rid = (await api('POST', `floor/orders/${oid}/start`, { kind: 'new' }, U.floor1)).data.result_id;
    const other = await mkOrder('P003', '48');
    await advance(1);
    r = await dash();
    expect(r.stale_drafts).toEqual([expect.objectContaining({ result_id: rid, order_id: oid, business_date: D })]);
    expect(r.overdue_orders).toEqual([expect.objectContaining({ order_id: other, planned_date: D })]);
  });

  it('参照は全ロール。ログインなしは401', async () => {
    for (const u of Object.values(U)) expect((await api('GET', 'dashboard', undefined, u)).status).toBe(200);
    expect((await t.req('GET', '/api/dashboard', {})).status).toBe(401);
  });
});

it('独立検証 S02 今日を含む7日間の両端。8日目だけの不足・7日前の差異は表示しない', async () => {
  const oid = await mkOrder('P001', '96');
  const rid = (await api('POST', `floor/orders/${oid}/start`, { kind: 'new' }, U.floor1)).data.result_id;
  await api('POST', `floor/results/${rid}/consume`, { proposed: true }, U.floor1);
  await api('PUT', `floor/results/${rid}`, { good_input: { pc: 48 } }, U.floor1);
  expect((await api('POST', `floor/results/${rid}/register`, {}, U.floor1)).status).toBe(201);
  await api('POST', `floor/orders/${oid}/complete`, {}, U.floor1);
  await mkOrder('P001', '1200', d(7));
  const first = await dash();
  await advance(1);
  expect((await dash()).material_shortages.length).toBeGreaterThan(0);
  await advance(5);
  expect((await dash()).big_variance).toMatchObject([{ order_id: oid }]);
  await advance(1);
  expect.soft((await dash()).big_variance).toEqual([]);
  expect(first.material_shortages).toEqual([]);
});
