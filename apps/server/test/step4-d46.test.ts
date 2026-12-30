// D-46（R4-H9）：詰め合わせの良品箱数は、実投入した構成品（製品・資材）から作れる箱数までしか登録・訂正できない。
// S001「銘菓詰め合わせ12個入」1箱＝P001 6個＋P003 6個＋K002 化粧箱 1枚（版の構成）。
import { describe, it, expect, beforeEach } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { addDays } from '@koume/domain';
import { schema, verifyBalances } from '@koume/db';
import { setup, U } from './helpers';

let t: ReturnType<typeof setup>;
let api: (method: string, url: string, json?: unknown, user?: number) => Promise<{ status: number; data: any }>;
const D = '2026-12-27';
const d = (k: number) => addDays(D, k);
beforeEach(() => {
  t = setup(D);
  api = (method, url, json, user = U.admin) => t.req(method, '/api/' + url, { user, json });
});

const db = () => t.handle.db;
const item = (code: string) => db().select().from(schema.items).where(eq(schema.items.code, code)).get()!;
const unit = (code: string) => db().select().from(schema.units).where(eq(schema.units.code, code)).get()!;
const allergen = (code: string) => db().select().from(schema.allergens).where(eq(schema.allergens.code, code)).get()!;
const balanceOk = () => expect(verifyBalances(db())).toEqual([]);
const results = (orderId: number) => db().select().from(schema.production_results).where(eq(schema.production_results.production_order_id, orderId)).all();
const lotsOf = (code: string) => db().select().from(schema.lots).where(eq(schema.lots.item_id, item(code).id)).all();
const consRows = (rid: number) => db().select().from(schema.production_consumptions).where(eq(schema.production_consumptions.production_result_id, rid)).all();

let lotSeq = 0;
function addLot(code: string, units: number, madeOff: number, expiryOff: number | null, o: { allergens?: string[] } = {}) {
  const it = item(code);
  lotSeq++;
  const lot = db().insert(schema.lots).values({
    lot_no: `X${String(lotSeq).padStart(3, '0')}-D46`, item_id: it.id, origin: 'opening', opening_source_key: `D46-${lotSeq}`, made_on: d(madeOff), expiry_type: 'best_before',
    expiry_date: expiryOff === null ? null : d(expiryOff), usable_from: d(madeOff), expiry_confirmed: true, allergen_ids: (o.allergens ?? []).map((a) => allergen(a).id),
    allergens_confirmed: true, allergens_confirmed_by: U.admin, allergens_confirmed_at: `${D}T08:00:00+09:00`, status: 'available',
  }).returning().get();
  db().insert(schema.inventory_balances).values({ lot_id: lot.id, location_id: it.default_location_id!, qty: units * 1000 }).run();
  db().insert(schema.inventory_transactions).values({ occurred_at: `${D}T08:00:00+09:00`, tx_type: 'opening', lot_id: lot.id, location_id: it.default_location_id!, qty: units * 1000 }).run();
  return lot;
}

/** 計画担当が詰め合わせの指示を作り確定する（箱数）。構成品の在庫は多めに用意する */
async function mkSetOrder(boxes: string) {
  addLot('P001', 200, -8, 20, { allergens: ['wheat', 'egg'] });
  addLot('P003', 200, -8, 20, { allergens: ['wheat'] });
  const r = await api('POST', 'production-orders', { item_id: item('S001').id, planned_date: D, planned_qty_value: boxes, planned_qty_unit_id: unit('box').id }, U.planner);
  expect(r.status).toBe(201);
  expect((await api('POST', `production-orders/${r.data.id}/release`, {}, U.planner)).status).toBe(200);
  return r.data.id as number;
}

/** 開始 → 出来高見込み（箱）→ 提案どおり投入OK（見込み分の投入予約）。登録はしない */
async function startAndPropose(oid: number, expectedBoxes: string) {
  const s = await api('POST', `floor/orders/${oid}/start`, { kind: 'new' }, U.floor1);
  expect(s.status).toBe(201);
  const rid = s.data.result_id as number;
  expect((await api('PUT', `floor/results/${rid}`, { expected_value: expectedBoxes, expected_unit_id: unit('box').id }, U.floor1)).status).toBe(200);
  const c = await api('POST', `floor/results/${rid}/consume`, { proposed: true }, U.floor1);
  expect(c.status, JSON.stringify(c.data)).toBe(201);
  return rid;
}
const detail = async (rid: number) => (await api('GET', `floor/results/${rid}`, undefined, U.floor1)).data;
const register = (rid: number, boxes: number) => api('POST', `floor/results/${rid}/register`, { output: { good_input: { box: boxes } } }, U.floor1);
const lineOf = async (rid: number, code: string) => (await detail(rid)).lines.find((l: any) => l.component.code === code);
/** 構成品1品目の投入OKを取り消して、指定量を手入力で入れ直す（数量が不足する状況を作る） */
async function replaceConsumption(rid: number, code: string, value: string, unitCode: string) {
  const l = await lineOf(rid, code);
  for (const c of l.consumptions) expect((await api('DELETE', `floor/results/${rid}/consumptions/${c.id}`, undefined, U.floor1)).status).toBe(200);
  const lot = (await lineOf(rid, code)).candidates[0];
  const r = await api('POST', `floor/results/${rid}/consume`, { bom_line_id: l.bom_line_id, lot_id: lot.lot_id, input_value: value, input_unit_id: unit(unitCode).id }, U.floor1);
  expect(r.status, JSON.stringify(r.data)).toBe(201);
}
const sheets = (rid: number) => consRows(rid).filter((c) => c.status !== 'released');

describe('D-46 詰め合わせの良品箱数の上限（R4-H9）', () => {
  it('1箱分だけ投入して良品10箱は拒否される（何も記録されない）。正しく1箱なら登録できる', async () => {
    const oid = await mkSetOrder('10');
    const rid = await startAndPropose(oid, '1');
    // 画面用：作れる箱数 1箱
    expect((await detail(rid)).set_limit).toMatchObject({ limit: 1000, unit_name: '箱' });
    const before = { lots: lotsOf('S001').length, tx: db().select().from(schema.inventory_transactions).all().length, status: results(oid)[0]!.status };
    const bad = await register(rid, 10);
    expect(bad.status).toBe(409);
    expect(bad.data.details.code).toBe('set_good_over_limit');
    expect(bad.data.error).toContain('良品は 1箱までしか登録できません');
    expect(bad.data.details.limit).toBe(1000);
    // 登録されていない：製品ロットなし・受払なし・下書きのまま・投入は予約のまま
    expect(lotsOf('S001')).toHaveLength(before.lots);
    expect(db().select().from(schema.inventory_transactions).all()).toHaveLength(before.tx);
    expect(results(oid)[0]!.status).toBe(before.status);
    expect(consRows(rid).every((c) => c.status === 'reserved')).toBe(true);
    // 不良は上限に含めない：良品1＋不良9 でも、良品1箱で登録できる。上限を決めるのは良品だけ
    const ok = await api('POST', `floor/results/${rid}/register`, { output: { good_input: { box: 1 }, defect_input: { box: 9 }, defect_reason: '形崩れ' } }, U.floor1);
    expect(ok.status, JSON.stringify(ok.data)).toBe(201);
    expect(ok.data.good_qty).toBe(1000);
    expect(ok.data.defect_qty).toBe(9000);
    balanceOk();
  });

  it('正しく1箱分を投入した場合、良品1箱の登録が成功する（P001 6個・P003 6個・K002 1枚の払出し）', async () => {
    const oid = await mkSetOrder('1');
    const rid = await startAndPropose(oid, '1');
    const reg = await register(rid, 1);
    expect(reg.status, JSON.stringify(reg.data)).toBe(201);
    expect(reg.data.good_qty).toBe(1000);
    const used = (code: string) => consRows(rid).filter((c) => lotsOf(code).some((l) => l.id === c.lot_id)).reduce((a, c) => a + c.qty, 0);
    expect(used('P001')).toBe(6000);
    expect(used('P003')).toBe(6000);
    expect(used('K002')).toBe(1000);
    balanceOk();
  });

  it('訂正でも同じ上限：1箱を10箱へ増やす訂正は拒否。投入量を上げた分だけなら10箱まで訂正できる。投入を減らして上限を割る訂正も拒否', async () => {
    const oid = await mkSetOrder('1');
    const rid = await startAndPropose(oid, '1');
    expect((await register(rid, 1)).status).toBe(201);
    const bad = await api('POST', `floor/results/${rid}/correct`, { reason: '数え間違い', good_input: { box: 10 } }, U.manager);
    expect(bad.status).toBe(409);
    expect(bad.data.details.code).toBe('set_good_over_limit');
    expect(bad.data.details.limit).toBe(1000);
    expect(results(oid)[0]).toMatchObject({ good_qty: 1000, revision_no: 0 });
    expect(db().select().from(schema.inventory_transactions).all().filter((x) => x.tx_type === 'produce_correct' || x.tx_type === 'consume_correct')).toHaveLength(0);
    // 構成品の投入量も 10箱分に訂正した場合は、良品10箱に増やせる（投入の訂正を反映して判定）
    const cons = consRows(rid);
    const rowOf = (code: string) => cons.find((c) => lotsOf(code).some((l) => l.id === c.lot_id))!;
    const target: [string, string, string][] = [['P001', '60', 'pc'], ['P003', '60', 'pc'], ['K002', '10', 'sheet']];
    const bad2 = await api('POST', `floor/results/${rid}/correct`, { reason: '投入の訂正', good_input: { box: 10 }, consumptions: target.slice(0, 2).map(([c, v, u]) => ({ id: rowOf(c).id, input_value: v, input_unit_id: unit(u).id })) }, U.manager);
    expect(bad2.status, '化粧箱が1枚のままなので10箱は不可').toBe(409);
    expect(bad2.data.error).toContain('「化粧箱');
    const ok = await api('POST', `floor/results/${rid}/correct`, { reason: '投入の訂正', good_input: { box: 10 }, consumptions: target.map(([c, v, u]) => ({ id: rowOf(c).id, input_value: v, input_unit_id: unit(u).id })) }, U.manager);
    expect(ok.status, JSON.stringify(ok.data)).toBe(200);
    expect(results(oid)[0]).toMatchObject({ good_qty: 10000, revision_no: 1 });
    // 投入を減らして上限を割る訂正（良品は10箱のまま、P001 を 54個＝9箱分に）も拒否
    const low = await api('POST', `floor/results/${rid}/correct`, { reason: '減量', consumptions: [{ id: rowOf('P001').id, input_value: '54', input_unit_id: unit('pc').id }] }, U.manager);
    expect(low.status).toBe(409);
    expect(low.data.details.code).toBe('set_good_over_limit');
    expect(low.data.details.limit).toBe(9000);
    expect(results(oid)[0]).toMatchObject({ good_qty: 10000, revision_no: 1 });
    // 良品を9箱に下げながら同時にP001を9箱分へ減らすのは通る
    const both = await api('POST', `floor/results/${rid}/correct`, { reason: '減量', good_input: { box: 9 }, consumptions: [{ id: rowOf('P001').id, input_value: '54', input_unit_id: unit('pc').id }] }, U.manager);
    expect(both.status, JSON.stringify(both.data)).toBe(200);
    balanceOk();
  });

  it('構成品のうち1品目（P003）だけ不足：その品目で決まる5箱を超える登録は拒否、5箱は通る', async () => {
    const oid = await mkSetOrder('10');
    const rid = await startAndPropose(oid, '10');
    await replaceConsumption(rid, 'P003', '30', 'pc'); // 10箱の見込みに対し P003 は5箱分
    expect((await detail(rid)).set_limit).toMatchObject({ limit: 5000, limiting_item: item('P003').name });
    const bad = await register(rid, 6);
    expect(bad.status).toBe(409);
    expect(bad.data.details.code).toBe('set_good_over_limit');
    expect(bad.data.error).toContain(item('P003').name);
    expect(bad.data.details.limit).toBe(5000);
    expect(lotsOf('S001')).toHaveLength(0);
    // 端数：P003 を 35個（5箱と5個）にしても切り捨てで5箱
    await replaceConsumption(rid, 'P003', '35', 'pc');
    expect((await detail(rid)).set_limit.limit).toBe(5000);
    const ok = await register(rid, 5);
    expect(ok.status, JSON.stringify(ok.data)).toBe(201);
    balanceOk();
  });

  it('化粧箱（資材）の投入数が上限を決める場合も効く：化粧箱3枚なら3箱まで', async () => {
    const oid = await mkSetOrder('10');
    const rid = await startAndPropose(oid, '10');
    await replaceConsumption(rid, 'K002', '3', 'sheet');
    expect((await detail(rid)).set_limit).toMatchObject({ limit: 3000, limiting_item: item('K002').name });
    const bad = await register(rid, 4);
    expect(bad.status).toBe(409);
    expect(bad.data.error).toContain(item('K002').name);
    expect(bad.data.details.limit).toBe(3000);
    const ok = await register(rid, 3);
    expect(ok.status, JSON.stringify(ok.data)).toBe(201);
    // 訂正でも：4箱への増量は化粧箱が足りず拒否
    const corr = await api('POST', `floor/results/${rid}/correct`, { reason: '数え直し', good_input: { box: 4 } }, U.manager);
    expect(corr.status).toBe(409);
    expect(corr.data.details.code).toBe('set_good_over_limit');
    balanceOk();
  });

  it('手直しで既存のセットを再投入した場合は、その箱数を上限に足す（1箱分の構成品＋既存セット5箱＝6箱まで）', async () => {
    const oid = await mkSetOrder('1');
    const rid = await startAndPropose(oid, '1');
    const old = addLot('S001', 5, -3, 12, { allergens: ['wheat', 'egg'] });
    const rw = await api('POST', `floor/results/${rid}/consume`, { lot_id: old.id, input_value: '5', input_unit_id: unit('box').id }, U.floor1);
    expect(rw.status, JSON.stringify(rw.data)).toBe(201);
    expect((await detail(rid)).set_limit.limit).toBe(6000);
    const bad = await register(rid, 7);
    expect(bad.status).toBe(409);
    expect(bad.data.details.code).toBe('set_good_over_limit');
    const ok = await register(rid, 6);
    expect(ok.status, JSON.stringify(ok.data)).toBe(201);
    balanceOk();
  });

  it('詰め合わせでない製品（単品）の登録は従来どおり：投入量と良品数の照合はしない', async () => {
    const r = await api('POST', 'production-orders', { item_id: item('P001').id, planned_date: D, planned_qty_value: '48', planned_qty_unit_id: unit('pc').id }, U.planner);
    expect((await api('POST', `production-orders/${r.data.id}/release`, {}, U.planner)).status).toBe(200);
    const s = await api('POST', `floor/orders/${r.data.id}/start`, { kind: 'new' }, U.floor1);
    const rid = s.data.result_id as number;
    expect((await api('POST', `floor/results/${rid}/consume`, { proposed: true }, U.floor1)).status).toBe(201);
    expect((await detail(rid)).set_limit).toBeNull();
    const reg = await api('POST', `floor/results/${rid}/register`, { output: { good_input: { pc: 100 } } }, U.floor1); // 見込み48個を超える良品も従来どおり登録できる
    expect(reg.status, JSON.stringify(reg.data)).toBe(201);
  });
});

describe('D-46 再検証：訂正の例外と投入行の集計', () => {
  it('旧版で1箱分から10箱を登録済みの場合、不良だけの訂正でも上限を照合し、同時に良品を直せば通る', async () => {
    const oid = await mkSetOrder('1');
    const rid = await startAndPropose(oid, '1');
    expect((await register(rid, 1)).status).toBe(201);
    // 修正前の R4-H9 の状態をメモリDBに再現。製品の受払と残高も10箱で一致させる。
    const lot = lotsOf('S001')[0]!;
    const sql = t.handle.sqlite;
    sql.prepare('update production_results set good_input=?,good_qty=10000 where id=?').run('{"box":10}', rid);
    sql.prepare("update inventory_transactions set qty=10000 where lot_id=? and tx_type='produce'").run(lot.id);
    sql.prepare('update inventory_balances set qty=10000 where lot_id=?').run(lot.id);
    balanceOk();
    const path = `floor/results/${rid}/correct`;
    const defect = { reason: '不良の追記', defect_input: { box: 9 }, defect_reason: '形崩れ' };
    const before = results(oid);
    const bad = await api('POST', path, defect, U.manager);
    expect(bad.status, JSON.stringify(bad.data)).toBe(409);
    expect(bad.data.details).toMatchObject({ code: 'set_good_over_limit', limit: 1000, entered: 10000 });
    expect(results(oid)).toEqual(before);
    const ok = await api('POST', path, { ...defect, good_input: { box: 1 } }, U.manager);
    expect(ok.status).toBe(200);
    expect(ok.data).toMatchObject({ good_qty: 1000, defect_qty: 9000, revision_no: 1, stock_corrections: 1 });
    balanceOk();
  });

  it('取消分を除き、分割した投入を合算してから切り捨てる。上限0箱から1箱への回復', async () => {
    const rid = await startAndPropose(await mkSetOrder('2'), '2');
    await replaceConsumption(rid, 'P001', '5', 'pc');
    const l = await lineOf(rid, 'P001');
    const path = `floor/results/${rid}`;
    const bad = await api('POST', path + '/register', { output: { good_input: { box: 1 } }, override: true }, U.admin);
    expect(bad.status).toBe(409);
    expect(bad.data.details).toMatchObject({ code: 'set_good_over_limit', limit: 0, limiting_item: item('P001').name });
    const extra = await api('POST', path + '/consume', {
      bom_line_id: l.bom_line_id, lot_id: l.candidates[0].lot_id, input_value: '1', input_unit_id: unit('pc').id,
    }, U.floor1);
    expect(extra.status).toBe(201);
    expect((await detail(rid)).set_limit.limit).toBe(1000);
    expect((await register(rid, 2)).status).toBe(409);
    expect((await register(rid, 1)).status).toBe(201);
    expect((await api('POST', path + '/correct', { reason: '再計数', good_input: { box: 2 } }, U.manager)).status).toBe(409);
    balanceOk();
  });

  it('手直し投入の減量後の上限で訂正を判定する。良品と同時に減らす訂正は通る', async () => {
    const rid = await startAndPropose(await mkSetOrder('1'), '1');
    const path = `floor/results/${rid}`;
    const old = addLot('S001', 5, -3, 12, { allergens: ['wheat', 'egg'] });
    const box = unit('box').id;
    expect((await api('POST', path + '/consume', { lot_id: old.id, input_value: '5', input_unit_id: box }, U.floor1)).status).toBe(201);
    expect((await register(rid, 6)).status).toBe(201);
    const rw = consRows(rid).find(c => c.lot_id === old.id)!;
    const change = { reason: '手直し減', consumptions: [{ id: rw.id, input_value: '3', input_unit_id: box }] };
    const bad = await api('POST', path + '/correct', change, U.manager);
    expect(bad.status).toBe(409);
    expect(bad.data.details).toMatchObject({ code: 'set_good_over_limit', limit: 4000, entered: 6000 });
    const ok = await api('POST', path + '/correct', { ...change, good_input: { box: 4 } }, U.manager);
    expect(ok.status).toBe(200);
    expect(ok.data).toMatchObject({ good_qty: 4000, stock_corrections: 2, revision_no: 1 });
    expect((await detail(rid)).set_limit.limit).toBe(4000);
    balanceOk();
  });
});
