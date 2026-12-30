// ステップ6：A02 製造記録・切替記録照会（設計書 3.9、D-11・D-23・D-30、4.4項6 (b)、4.4項8 (i)）。
// 期間は業務日付で絞る（日付を進めた後でも記録を「その業務の日」で探せる）。NGと再確認を並べ、失効・訂正・FEFO逸脱を表示する。
import { describe, it, expect, beforeEach } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { addDays } from '@koume/domain';
import { schema } from '@koume/db';
import { setup, U } from './helpers';

let t: ReturnType<typeof setup>;
let api: (method: string, url: string, json?: unknown, user?: number) => Promise<{ status: number; data: any }>;
const D = '2026-12-27';
const d = (k: number) => addDays(D, k);
beforeEach(() => { t = setup(D); api = (method, url, json, user = U.admin) => t.req(method, '/api/' + url, { user, json }); prevSeq = 0; });

const db = () => t.handle.db;
const item = (code: string) => db().select().from(schema.items).where(eq(schema.items.code, code)).get()!;
const unit = (code: string) => db().select().from(schema.units).where(eq(schema.units.code, code)).get()!;
const line = (code: string) => db().select().from(schema.production_lines).where(eq(schema.production_lines.code, code)).get()!;
const allergen = (code: string) => db().select().from(schema.allergens).where(eq(schema.allergens.code, code)).get()!;
const advance = async (days = 1) => { expect((await api('POST', 'demo/advance', { days }, U.admin)).status).toBe(200); };
const records = async (qs = '', user = U.manager) => { const r = await api('GET', `a02/records${qs ? '?' + qs : ''}`, undefined, user); expect(r.status, JSON.stringify(r.data)).toBe(200); return r.data; };

async function mkOrder(code: string, qty: string, o: { date?: string } = {}) {
  const r = await api('POST', 'production-orders', { item_id: item(code).id, planned_date: o.date ?? D, planned_qty_value: qty, planned_qty_unit_id: unit('pc').id }, U.planner);
  expect(r.status, JSON.stringify(r.data)).toBe(201);
  expect((await api('POST', `production-orders/${r.data.id}/release`, {}, U.planner)).status).toBe(200);
  return r.data.id as number;
}
let prevSeq = 0;
/** ラインの直前ロット（最後に登録された実績の製品ロット）を直接用意する */
function seedPrev(lineCode: string, itemCode: string, allergens: string[], finishedOff = -1) {
  prevSeq++;
  const it = item(itemCode);
  const po = db().insert(schema.production_orders).values({ order_no: `PX-${String(prevSeq).padStart(4, '0')}`, item_id: it.id, production_line_id: line(lineCode).id, planned_date: d(finishedOff), planned_qty: 100_000, status: 'completed', release_no: 1 }).returning().get();
  const pr = db().insert(schema.production_results).values({ production_order_id: po.id, status: 'confirmed', business_date: d(finishedOff), started_at: `${d(finishedOff)}T09:00:00+09:00`, finished_at: `${d(finishedOff)}T15:0${prevSeq}:00+09:00`, good_qty: 100_000 }).returning().get();
  return db().insert(schema.lots).values({
    lot_no: `P-PREV-${prevSeq}`, item_id: it.id, origin: 'produced', production_result_id: pr.id, made_on: d(finishedOff), expiry_type: 'best_before', expiry_date: d(30), usable_from: d(finishedOff),
    expiry_confirmed: true, allergen_ids: allergens.map((a) => allergen(a).id), allergens_confirmed: true, allergens_confirmed_by: U.admin, allergens_confirmed_at: `${D}T08:00:00+09:00`,
  }).returning().get();
}
const record = (orderId: number, result: 'ok' | 'ng', over: Record<string, unknown> = {}) => api('POST', 'floor/changeover-checks', {
  production_order_id: orderId, performed_by: U.floor1, confirmed_by: U.floor2, result, swab_test_result: result === 'ok' ? 'pass' : 'fail', note: result === 'ng' ? '拭き取り不合格' : '',
  checklist: { equipment_cleaned: true, tools_replaced: true, leftovers_removed: true, visual_check: true }, ...over,
}, U.floor1);
async function runOrder(oid: number, good: Record<string, number>) {
  const rid = (await api('POST', `floor/orders/${oid}/start`, { kind: 'new' }, U.floor1)).data.result_id as number;
  expect((await api('POST', `floor/results/${rid}/consume`, { proposed: true }, U.floor1)).status).toBe(201);
  await api('PUT', `floor/results/${rid}`, { good_input: good }, U.floor1);
  const reg = await api('POST', `floor/results/${rid}/register`, undefined, U.floor1);
  expect(reg.status, JSON.stringify(reg.data)).toBe(201);
  return { rid, lotId: reg.data.lot_id as number };
}

describe('A02：切替確認（4.4項6 (b)：NGの後の再確認。NGもOKも残して並べて表示）', () => {
  it('1回目NG → 再洗浄後の2回目OK → 開始・登録。NGは「後の記録あり」、OKは「開始に使用」で、同じ組み合わせが隣り合う。日付を進めても業務日付で探せる', async () => {
    seedPrev('L1', 'P002', ['milk', 'wheat']); // 直前は乳を含む → P001（乳なし）への切替は確認が必要（除去対象：乳）
    const oid = await mkOrder('P001', '48');
    expect((await record(oid, 'ng')).status).toBe(201);
    // NGだけの状態：開始不可。A02では「NG（開始不可）」
    let r = await records(`from=${D}&to=${D}&kind=changeover`);
    expect(r.changeovers.map((x: any) => [x.result, x.state_label])).toEqual([['ng', 'NG（開始不可）']]);
    expect((await api('POST', `floor/orders/${oid}/start`, { kind: 'new' }, U.floor1)).status).toBe(409);
    expect((await record(oid, 'ok')).status).toBe(201);
    await runOrder(oid, { pc: 48 });
    r = await records(`from=${D}&to=${D}&kind=changeover`);
    expect(r.changeovers.map((x: any) => [x.result, x.state_label])).toEqual([['ng', '後の記録あり'], ['ok', '開始に使用']]);
    expect(r.changeovers[0].combo_key).toBe(r.changeovers[1].combo_key);
    expect(r.changeovers[1]).toMatchObject({
      line_name: expect.any(String), prev_lot_no: 'P-PREV-1', next_item_name: '栗あんまんじゅう', release_no: 1, removed_allergen_names: ['乳'],
      performed_by_name: expect.any(String), confirmed_by_name: expect.any(String), swab_test_result: '合格', business_date: D, invalid: false,
    });
    expect(r.changeovers[1].checklist).toEqual([{ label: '設備・器具の洗浄', done: true }, { label: '器具・資材の交換', done: true }, { label: '残品・原材料の撤去', done: true }, { label: '目視確認', done: true }]);
    expect(r.changeovers[0]).toMatchObject({ swab_test_result: '不合格', note: '拭き取り不合格' });
    // 業務日付を進めた後でも、期間（業務日付）で探せる。別の期間には出ない
    await advance(2);
    expect((await records(`from=${D}&to=${D}&kind=changeover`)).changeovers).toHaveLength(2);
    expect((await records(`from=${d(1)}&to=${d(2)}&kind=changeover`)).changeovers).toHaveLength(0);
    // ライン・種類での絞り込み
    expect((await records(`kind=changeover&line_id=${line('L2').id}`)).changeovers).toHaveLength(0);
    const all = await records(`from=${D}&to=${D}`);
    expect(all.results).toHaveLength(1);
    expect(all.results[0]).toMatchObject({ business_date: D, order_no: expect.any(String), release_no: 1, item_name: '栗あんまんじゅう', good_qty: 48_000, revision_no: 0, worker_name: expect.any(String) });
    expect(all.results[0].started_at).toMatch(/T/);
    expect((await records(`kind=changeover&from=${D}&to=${D}`)).results).toEqual([]);
  });
});

describe('A02：失効の表示（D-11・D-30、4.4項8 (i)）', () => {
  it('確定解除 → 計画案の置き換えで指示が取消になると、旧記録は「失効（指示の取消）」として残る。新しい指示のIDは記録と違う', async () => {
    seedPrev('L1', 'P002', ['milk']);
    const g = await api('POST', 'production-orders', { item_id: item('P001').id, planned_date: D, planned_qty_value: '96', planned_qty_unit_id: unit('pc').id }, U.planner);
    const oid = g.data.id as number;
    await api('POST', `production-orders/${oid}/release`, {}, U.planner);
    expect((await record(oid, 'ok')).status).toBe(201);
    expect((await api('POST', `production-orders/${oid}/unrelease`, undefined, U.planner)).status).toBe(200);
    expect((await api('DELETE', `production-orders/${oid}`, undefined, U.planner)).status).toBe(200); // 確定したことのある案は削除ではなく取消（D-30）
    expect(db().select().from(schema.production_orders).where(eq(schema.production_orders.id, oid)).get()!.status).toBe('cancelled');
    const r = await records(`kind=changeover`);
    expect(r.changeovers).toHaveLength(1);
    expect(r.changeovers[0]).toMatchObject({ state: 'cancelled', state_label: '失効（指示の取消）', invalid: true, next_status: 'cancelled', result: 'ok' });
    // 新しい案を作って確定しても旧OKでは開始できず、記録は増えない（旧記録は上書きされない）
    const g2 = await api('POST', 'production-orders', { item_id: item('P001').id, planned_date: D, planned_qty_value: '96', planned_qty_unit_id: unit('pc').id }, U.planner);
    await api('POST', `production-orders/${g2.data.id}/release`, {}, U.planner);
    expect(g2.data.id).not.toBe(oid);
    expect((await api('POST', `floor/orders/${g2.data.id}/start`, { kind: 'new' }, U.floor1)).status).toBe(409);
    expect((await records(`kind=changeover`)).changeovers.map((x: any) => x.state_label)).toEqual(['失効（指示の取消）']);
  });

  it('確定解除して再確定すると、旧記録は「失効（指示の再確定）」。開始前に別の製造が入った記録は「失効（別の製造が入った）」', async () => {
    seedPrev('L1', 'P002', ['milk']);
    const oid = await mkOrder('P001', '48');
    expect((await record(oid, 'ok')).status).toBe(201);
    expect((await api('POST', `production-orders/${oid}/unrelease`, undefined, U.planner)).status).toBe(200);
    expect((await api('POST', `production-orders/${oid}/release`, {}, U.planner)).status).toBe(200);
    expect((await records('kind=changeover')).changeovers[0]).toMatchObject({ state_label: '失効（指示の再確定）', release_no: 1, invalid: true });
    // 再確定後の記録を取り、開始前に別の指示（黒糖まんじゅう以外の同ラインの別品目）がこのラインで製造される
    expect((await record(oid, 'ok')).status).toBe(201);
    seedPrev('L1', 'P002', ['milk', 'wheat'], 0); // 別の製造が入った（直前の実績が変わった）
    const c = (await records('kind=changeover')).changeovers;
    expect(c.map((x: any) => x.state_label)).toEqual(['失効（指示の再確定）', '失効（別の製造が入った）']);
  });
});

describe('A02：FEFO逸脱・実績の訂正', () => {
  it('順位1以外を理由つきで選んだ投入が「FEFO逸脱」に出る。逸脱のない製造は出ない', async () => {
    const oid = await mkOrder('P003', '48');
    const uc = t.seed.lotAliases.KURO_UNCONFIRMED!;
    const rid = (await api('POST', `floor/orders/${oid}/start`, { kind: 'new' }, U.floor1)).data.result_id as number;
    await api('POST', `lots/${uc}/expiry-confirm`, { expiry_date: d(179), basis: '外装表示' }, U.warehouse);
    expect((await api('POST', `floor/results/${rid}/consume`, { proposed: true }, U.floor1)).status).toBe(201);
    const det = (await api('GET', `floor/results/${rid}`, undefined, U.floor1)).data;
    const kuro = det.lines.find((l: any) => l.component.code === 'M003');
    const cons = db().select().from(schema.production_consumptions).where(and(eq(schema.production_consumptions.production_result_id, rid), eq(schema.production_consumptions.bom_line_id, kuro.bom_line_id))).all();
    for (const c of cons) expect((await api('DELETE', `floor/results/${rid}/consumptions/${c.id}`, undefined, U.floor1)).status).toBe(200);
    const ok = await api('POST', `floor/results/${rid}/consume`, { bom_line_id: kuro.bom_line_id, lot_id: uc, override_reason: '開封済みを先に使う' }, U.floor1);
    expect(ok.status, JSON.stringify(ok.data)).toBe(201);
    await api('PUT', `floor/results/${rid}`, { good_input: { pc: 48 } }, U.floor1);
    const reg = await api('POST', `floor/results/${rid}/register`, undefined, U.floor1);
    expect(reg.status, JSON.stringify(reg.data)).toBe(201);
    const r = await records(`kind=fefo&from=${D}&to=${D}`);
    expect(r.fefo).toHaveLength(1);
    expect(r.fefo[0]).toMatchObject({ lot_no: db().select().from(schema.lots).where(eq(schema.lots.id, uc)).get()!.lot_no, fefo_rank: 2, reason: '開封済みを先に使う', item_name: '黒糖', product_lot_no: expect.any(String), business_date: D });
    expect(r.results).toEqual([]); // 種類で絞り込める
  });

  it('実績の訂正：訂正回数・変更前後・訂正者・理由が並ぶ。複数回の訂正は回数順', async () => {
    const oid = await mkOrder('P001', '300');
    const { rid } = await runOrder(oid, { pc: 300 });
    expect((await api('POST', `floor/results/${rid}/correct`, { reason: '数え間違い', good_input: { pc: 290 } }, U.manager)).status).toBe(200);
    expect((await api('POST', `floor/results/${rid}/correct`, { reason: 'もう一度数えた', good_input: { pc: 292 }, defect_input: { pc: 8 }, defect_reason: '焼きムラ' }, U.manager)).status).toBe(200);
    const r = await records(`kind=correction&from=${D}&to=${D}`);
    expect(r.corrections.map((x: any) => [x.revision_no, x.before_good_qty, x.after_good_qty, x.reason, x.user_name])).toEqual([
      [1, 300_000, 290_000, '数え間違い', expect.any(String)], [2, 290_000, 292_000, 'もう一度数えた', expect.any(String)],
    ]);
    expect(r.corrections[1]).toMatchObject({ before_defect_qty: 0, after_defect_qty: 8_000, after_defect_reason: '焼きムラ', item_name: '栗あんまんじゅう' });
    expect((await records(`from=${D}&to=${D}`)).results[0].revision_no).toBe(2);
  });

  it('入力検査：不正な日付・逆順の期間・不明な種類は400。ログインなしは401', async () => {
    expect((await api('GET', 'a02/records?from=2026-13-01', undefined, U.manager)).status).toBe(400);
    expect((await api('GET', `a02/records?from=${d(1)}&to=${D}`, undefined, U.manager)).status).toBe(400);
    expect((await api('GET', 'a02/records?kind=zzz', undefined, U.manager)).status).toBe(400);
    expect((await t.req('GET', '/api/a02/records', {})).status).toBe(401);
  });
});

it('独立検証 4.4項8(i) 自動案の確定解除直後と再作成後で、同じ記録の失効理由が変わる', async () => {
  seedPrev('L1', 'P002', ['milk']);
  const customer = db().select().from(schema.customers).where(eq(schema.customers.code, 'C003')).get()!;
  expect((await api('POST', 'orders', { customer_id: customer.id, order_date: D, ship_date: d(2), confirm: true,
    lines: [{ item_id: item('P001').id, input_value: '96', input_unit_id: unit('pc').id }] }, U.office)).status).toBe(201);
  const generate = async () => (await api('POST', 'plan/generate', { to: d(4) }, U.planner)).data.created[0].id;
  const old = await generate();
  expect((await api('POST', `production-orders/${old}/release`, {}, U.planner)).status).toBe(200);
  const check = await record(old, 'ok');
  expect(check.status).toBe(201);
  expect((await api('POST', `production-orders/${old}/unrelease`, {}, U.planner)).status).toBe(200);
  const interim = (await records()).changeovers;
  const next = await generate();
  expect(next).not.toBe(old);
  expect((await api('POST', `production-orders/${next}/release`, {}, U.planner)).status).toBe(200);
  expect((await api('POST', `floor/orders/${next}/start`, { kind: 'new' }, U.floor1)).status).toBe(409);
  await advance(2);
  expect((await records(`from=${D}&to=${D}&line_id=${line('L1').id}`, U.quality)).changeovers)
    .toMatchObject([{ id: check.data.id, invalid: true, state_label: '失効（指示の取消）' }]);
  expect(interim).toMatchObject([{ id: check.data.id, invalid: true, state_label: '失効（指示の再確定）' }]);
});

it('独立検証 A02 投入量だけの訂正でも投入ロット・前後の数量と単位が分かる', async () => {
  const { rid } = await runOrder(await mkOrder('P001', '48'), { pc: 48 });
  const c = db().select({ id: schema.production_consumptions.id, lot: schema.lots.lot_no }).from(schema.production_consumptions)
    .innerJoin(schema.lots, eq(schema.lots.id, schema.production_consumptions.lot_id))
    .where(and(eq(schema.production_consumptions.production_result_id, rid), eq(schema.lots.item_id, item('M004').id))).get()!;
  const r = await api('POST', `floor/results/${rid}/correct`, { reason: '秤量を確認', consumptions: [{ id: c.id, input_value: '475', input_unit_id: unit('g').id }] }, U.manager);
  expect(r.status, JSON.stringify(r.data)).toBe(200);
  const row = (await records('kind=correction')).corrections[0];
  expect(row.consumption_details).toMatchObject([{ before: { lot_no: c.lot, qty: 480000, unit_name: 'g' }, after: { lot_no: c.lot, qty: 475000, unit_name: 'g' } }]);
});

it('独立検証 D-05 提案外の鶏卵E2をE1に訂正。逸脱の理由は選択時のE2、トレースは訂正後のE1', async () => {
  const { E1, E2 } = t.seed.lotAliases;
  const oid = await mkOrder('P001', '48');
  const rid = (await api('POST', `floor/orders/${oid}/start`, { kind: 'new' }, U.floor1)).data.result_id;
  const url = `floor/results/${rid}`;
  const egg = (await api('GET', url, undefined, U.floor1)).data.lines.find((l: any) => l.component.code === 'M004');
  expect((await api('POST', url + '/consume', { bom_line_id: egg.bom_line_id, lot_id: E2, override_reason: '開封済み' }, U.floor1)).status).toBe(201);
  expect((await api('POST', url + '/consume', { proposed: true }, U.floor1)).status).toBe(201);
  await api('PUT', url, { good_input: { pc: 48 } }, U.floor1);
  expect((await api('POST', url + '/register', {}, U.floor1)).status).toBe(201);
  const before = (await records('kind=fefo')).fefo[0];
  const corrected = await api('POST', url + '/correct', { reason: '記録違い', consumptions: [{ id: before.id, lot_id: E1 }] }, U.manager);
  expect(corrected.status, JSON.stringify(corrected.data)).toBe(200);
  const after = await records('kind=fefo');
  const e1No = db().select().from(schema.lots).where(eq(schema.lots.id, E1!)).get()!.lot_no;
  expect(after.fefo).toMatchObject([{ lot_no: before.lot_no, corrected_lot_no: e1No, reason: '開封済み', fefo_rank: 2 }]);
  const detail = (await api('GET', `a01/orders/${oid}`, undefined, U.manager)).data.results[0];
  expect(detail.consumptions.find((c: any) => c.item_name === '鶏卵')).toMatchObject({ lot_no: e1No, selected_lot_no: before.lot_no, unit_name: 'g' });
  expect((await api('GET', `trace/lots/${E2}`)).data.forward.tree.children).toHaveLength(0);
  expect((await api('GET', `trace/lots/${E1}`)).data.forward.tree.children).toHaveLength(1);
});
