// ステップ6：I04 ロットトレース（設計書 3.7、4.4項7、D-21・D-25）。原材料ロット ⇔ 製品ロット ⇔ 詰め合わせ ⇔ 出荷先を実際の操作で作って確かめる。
import { describe, it, expect, beforeEach } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { addDays } from '@koume/domain';
import { schema, verifyBalances } from '@koume/db';
import { setup, U } from './helpers';

let t: ReturnType<typeof setup>;
let api: (method: string, url: string, json?: unknown, user?: number) => Promise<{ status: number; data: any }>;
const D = '2026-12-27';
const d = (k: number) => addDays(D, k);
beforeEach(() => { t = setup(D); api = (method, url, json, user = U.admin) => t.req(method, '/api/' + url, { user, json }); lotSeq = 0; });

const db = () => t.handle.db;
const item = (code: string) => db().select().from(schema.items).where(eq(schema.items.code, code)).get()!;
const unit = (code: string) => db().select().from(schema.units).where(eq(schema.units.code, code)).get()!;
const cust = (code: string) => db().select().from(schema.customers).where(eq(schema.customers.code, code)).get()!;
const lotNo = (no: string) => db().select().from(schema.lots).where(eq(schema.lots.lot_no, no)).get()!;
const lotById = (id: number) => db().select().from(schema.lots).where(eq(schema.lots.id, id)).get()!;
const balanceOk = () => expect(verifyBalances(db())).toEqual([]);
const advance = async (days = 1) => { expect((await api('POST', 'demo/advance', { days }, U.admin)).status).toBe(200); };

async function mkProd(code: string, qty: string, unitCode = 'pc') {
  const r = await api('POST', 'production-orders', { item_id: item(code).id, planned_date: (await api('GET', 'me', undefined, U.admin)).data.settings.business_date, planned_qty_value: qty, planned_qty_unit_id: unit(unitCode).id }, U.planner);
  expect(r.status, JSON.stringify(r.data)).toBe(201);
  expect((await api('POST', `production-orders/${r.data.id}/release`, {}, U.planner)).status).toBe(200);
  return r.data.id as number;
}
/** 開始 → 提案どおり投入 → 良品を入力 → 登録。製品ロットのIDと実績IDを返す */
async function produce(code: string, qty: string, good: Record<string, number>, unitCode = 'pc') {
  const oid = await mkProd(code, qty, unitCode);
  const s = await api('POST', `floor/orders/${oid}/start`, { kind: 'new' }, U.floor1);
  expect(s.status, JSON.stringify(s.data)).toBe(201);
  const rid = s.data.result_id as number;
  expect((await api('POST', `floor/results/${rid}/consume`, { proposed: true }, U.floor1)).status).toBe(201);
  expect((await api('PUT', `floor/results/${rid}`, { good_input: good }, U.floor1)).status).toBe(200);
  const reg = await api('POST', `floor/results/${rid}/register`, undefined, U.floor1);
  expect(reg.status, JSON.stringify(reg.data)).toBe(201);
  return { rid, oid, lotId: reg.data.lot_id as number };
}
let lotSeq = 0;
function addLot(code: string, units: number, madeOff: number, expiryOff: number | null, allergens: string[] = []) {
  const it = item(code);
  lotSeq++;
  const ids = allergens.map((a) => db().select().from(schema.allergens).where(eq(schema.allergens.code, a)).get()!.id);
  const lot = db().insert(schema.lots).values({
    lot_no: `X${String(lotSeq).padStart(3, '0')}-T6`, item_id: it.id, origin: 'opening', opening_source_key: `T6-${lotSeq}`, made_on: d(madeOff), expiry_type: 'best_before',
    expiry_date: expiryOff === null ? null : d(expiryOff), usable_from: d(madeOff), expiry_confirmed: true, allergen_ids: ids,
    allergens_confirmed: true, allergens_confirmed_by: U.admin, allergens_confirmed_at: `${D}T08:00:00+09:00`,
  }).returning().get();
  db().insert(schema.inventory_balances).values({ lot_id: lot.id, location_id: it.default_location_id!, qty: units * 1000 }).run();
  db().insert(schema.inventory_transactions).values({ occurred_at: `${D}T08:00:00+09:00`, tx_type: 'opening', lot_id: lot.id, location_id: it.default_location_id!, qty: units * 1000 }).run();
  return lot;
}
async function mkOrder(customer: string, code: string, n: number, unitCode: string, shipOff: number) {
  const r = await api('POST', 'orders', {
    customer_id: cust(customer).id, order_date: d(0), ship_date: d(shipOff), note: '', confirm: true,
    lines: [{ item_id: item(code).id, input_value: String(n), input_unit_id: unit(unitCode).id }],
  }, U.office);
  expect(r.status, JSON.stringify(r.data)).toBe(201);
  return r.data;
}
/** 引当済みの出荷を、照合 → 確定する */
async function shipAll() {
  const list = (await api('GET', 'h02/shipments?status=allocated', undefined, U.shipping)).data.shipments as any[];
  for (const sh of list) {
    const det = (await api('GET', `h02/shipments/${sh.id}`, undefined, U.shipping)).data;
    for (const l of det.lines) await api('POST', `h02/shipments/${sh.id}/scan`, { lot_no: l.lot_no }, U.shipping);
    const c = await api('POST', `h02/shipments/${sh.id}/confirm`, {}, U.shipping);
    expect(c.status, JSON.stringify(c.data)).toBe(200);
  }
}
const trace = async (lotId: number, user = U.quality) => { const r = await api('GET', `trace/lots/${lotId}`, undefined, user); expect(r.status, JSON.stringify(r.data)).toBe(200); return r.data; };

/**
 * 通しの状況：鶏卵ロット（E1）→ 栗あんまんじゅう（P001 を300個）→ 詰め合わせ S001（10箱）→ 出荷先：直営店（詰め合わせ3箱）・A社（栗あんまんじゅう48個）
 */
async function chain() {
  const egg = db().select().from(schema.lots).where(eq(schema.lots.item_id, item('M004').id)).all().sort((a, b) => a.id - b.id)[0]!;
  const p = await produce('P001', '300', { pc: 300 });
  await advance(2); // 栗あんまんじゅうの使用可能日は製造日 + 2日（D-29）
  addLot('P003', 100, -3, 12, ['wheat']);
  const s = await produce('S001', '10', { box: 10 }, 'box');
  await mkOrder('C003', 'S001', 3, 'box', 0);
  await mkOrder('C001', 'P001', 48, 'pc', 0);
  expect((await api('POST', 'h01/auto-allocate', {}, U.shipping)).status).toBe(200);
  await shipAll();
  return { egg, p, s };
}

describe('I04 順方向：原材料ロット → 製品 → 詰め合わせ → 出荷先', () => {
  it('鶏卵ロットから、栗あんまんじゅう・詰め合わせ・出荷先（直営店・A社）・未出荷の残在庫（うち引当中は別）までたどれる', async () => {
    const { egg, p, s } = await chain();
    const r = await trace(egg.id);
    const root = r.forward.tree;
    expect(root.lot).toMatchObject({ lot_id: egg.id, item_name: '鶏卵' });
    // 段：鶏卵 → 栗あんまんじゅう（実績・製造日・ライン・作業者・投入量つき）→ 詰め合わせ
    expect(root.children).toHaveLength(1);
    const via1 = root.children[0].via;
    expect(via1.result).toMatchObject({ result_id: p.rid, line_name: expect.any(String), worker_name: expect.any(String) });
    expect(via1.qty).toBeGreaterThan(0);
    const pNode = root.children[0].node;
    expect(pNode.lot).toMatchObject({ lot_id: p.lotId, item_name: '栗あんまんじゅう' });
    expect(pNode.children).toHaveLength(1);
    const sNode = pNode.children[0].node;
    expect(sNode.lot).toMatchObject({ lot_id: s.lotId, item_name: '銘菓詰め合わせ12個入' });
    // 出荷先：詰め合わせ3箱 → 直営店、栗あんまんじゅう48個 → A社
    expect(sNode.shipments.map((x: any) => [x.customerName, x.qty])).toEqual([['直営店', 3_000]]);
    expect(pNode.shipments.map((x: any) => [x.customerName, x.qty])).toEqual([['架空の土産卸A社', 48_000]]);
    // 影響範囲：出荷先別の数量は品目ごと（単位が違うので足さない）
    expect(r.forward.impact.by_customer.map((c: any) => [c.customerName, c.items.map((i: any) => [i.itemName, i.qty])])).toEqual([
      ['架空の土産卸A社', [['栗あんまんじゅう', 48_000]]], ['直営店', [['銘菓詰め合わせ12個入', 3_000]]],
    ]);
    // 未出荷の残在庫：栗あんまんじゅう 300 − 60（詰め合わせへ）− 48（A社）＝192個、詰め合わせ 10 − 3 ＝7箱、鶏卵の残り
    const rem = Object.fromEntries(r.forward.impact.remaining_lots.map((l: any) => [l.item_name, l.stock_qty]));
    expect(rem['栗あんまんじゅう']).toBe(192_000);
    expect(rem['銘菓詰め合わせ12個入']).toBe(7_000);
    expect(rem['鶏卵']).toBeGreaterThan(0);
    expect(r.forward.impact.related_lot_count).toBe(3);
    balanceOk();
  });

  it('出荷先の数量は出荷済みの明細だけを1回ずつ数える。引当中は残在庫の内数、取消後は出荷先から消えて残在庫に戻る', async () => {
    const { p } = await chain();
    // 追加の引当（出荷前）：栗あんまんじゅう 10個を直営店へ
    await mkOrder('C003', 'P001', 10, 'pc', 0);
    expect((await api('POST', 'h01/auto-allocate', {}, U.shipping)).status).toBe(200);
    let r = await trace(p.lotId);
    expect(r.forward.tree.shipments.map((x: any) => x.qty)).toEqual([48_000]); // 引当中の10個は出荷先に数えない
    let remP = r.forward.impact.remaining_lots.find((l: any) => l.lot_id === p.lotId);
    expect(remP).toMatchObject({ stock_qty: 192_000, allocated_qty: 10_000 }); // 引当中は別表示（内数）
    await shipAll();
    r = await trace(p.lotId);
    expect(r.forward.tree.shipments.map((x: any) => x.qty).sort()).toEqual([10_000, 48_000]);
    expect(r.forward.impact.by_customer.flatMap((c: any) => c.items).filter((i: any) => i.itemName === '栗あんまんじゅう').reduce((a: number, i: any) => a + i.qty, 0)).toBe(58_000);
    // A社の出荷を取消すと、その出荷先の数量は消え、残在庫に戻る
    const sh = db().select().from(schema.shipments).all().find((x) => x.sales_order_id === (db().select().from(schema.sales_orders).all().find((o) => o.customer_id === cust('C001').id)!.id))!;
    expect((await api('POST', `h02/shipments/${sh.id}/cancel`, { reason: '誤確定' }, U.admin)).status).toBe(200);
    r = await trace(p.lotId);
    expect(r.forward.tree.shipments.map((x: any) => x.qty)).toEqual([10_000]);
    expect(r.forward.impact.by_customer.some((c: any) => c.customerName === '架空の土産卸A社')).toBe(false);
    expect(r.forward.impact.remaining_lots.find((l: any) => l.lot_id === p.lotId).stock_qty).toBe(230_000); // 300 − 60（詰め合わせ）− 10（直営店）。A社の48個は取消で戻る
    balanceOk();
  });

  it('下書き・予約中・解放済みの投入はたどらない：Xを予約 → Xを保留（released）→ Yに替えて登録すると、Xからの順方向に製品ロットは出ず、逆方向にはYだけが出る', async () => {
    const X = addLot('M004', 20_000, -2, 5); // 鶏卵（g）。FEFO で先に提案されるよう期限を近くする
    const Y = addLot('M004', 20_000, -1, 6);
    const oid = await mkProd('P001', '300');
    const rid = (await api('POST', `floor/orders/${oid}/start`, { kind: 'new' }, U.floor1)).data.result_id;
    expect((await api('POST', `floor/results/${rid}/consume`, { proposed: true }, U.floor1)).status).toBe(201);
    // 下書きの段階：Xからの順方向に何も出ない
    const eggRow = db().select().from(schema.production_consumptions).where(and(eq(schema.production_consumptions.production_result_id, rid), eq(schema.production_consumptions.lot_id, X.id))).get();
    expect(eggRow, '提案でXに予約が付くこと').toBeTruthy();
    expect((await trace(X.id)).forward.tree.children).toHaveLength(0);
    // Xを保留 → 予約は解放。Yに替えて投入し直して登録
    expect((await api('POST', `lots/${X.id}/hold`, { reason: '異物の疑い' }, U.quality)).status).toBe(200);
    expect(db().select().from(schema.production_consumptions).where(eq(schema.production_consumptions.id, eggRow!.id)).get()!.status).toBe('released');
    expect((await api('POST', `floor/results/${rid}/consume`, { proposed: true }, U.floor1)).status).toBe(201);
    expect((await api('PUT', `floor/results/${rid}`, { good_input: { pc: 300 } }, U.floor1)).status).toBe(200);
    const reg = await api('POST', `floor/results/${rid}/register`, undefined, U.floor1);
    expect(reg.status, JSON.stringify(reg.data)).toBe(201);
    expect((await trace(X.id)).forward.tree.children).toHaveLength(0);
    const back = (await trace(reg.data.lot_id)).backward.tree;
    const eggs = back.children.filter((c: any) => c.node.lot.item_name === '鶏卵').map((c: any) => c.node.lot.lot_id);
    expect(eggs).toContain(Y.id);
    expect(eggs).not.toContain(X.id);
    balanceOk();
  });
});

describe('I04 逆方向：製品 → 原材料・構成品', () => {
  it('詰め合わせロットから、製造日・ライン・作業者・配合版、投入した構成製品ロット、さらにその原材料ロット（仕入先・仕入先ロット・期限）までたどれる', async () => {
    const { egg, p, s } = await chain();
    const r = await trace(s.lotId);
    const root = r.backward.tree;
    expect(root.lot).toMatchObject({ lot_id: s.lotId });
    expect(root.result).toMatchObject({ result_id: s.rid, business_date: expect.any(String), line_name: expect.any(String), bom_version_no: expect.any(Number), good_qty: 10_000 });
    const names = root.children.map((c: any) => c.node.lot.item_name).sort();
    expect(names).toEqual(expect.arrayContaining(['栗あんまんじゅう']));
    const pNode = root.children.find((c: any) => c.node.lot.lot_id === p.lotId).node;
    expect(pNode.result).toMatchObject({ result_id: p.rid });
    const eggNode = pNode.children.map((c: any) => c.node).find((n: any) => n.lot.lot_id === egg.id);
    expect(eggNode.lot).toMatchObject({ supplier_name: expect.any(String), supplier_lot_no: expect.stringContaining('SL-'), expiry_date: egg.expiry_date, origin: 'received' });
    expect(eggNode.children).toHaveLength(0);
  });

  it('切替確認が必要だった製造は、開始時に使った確認記録（直前の切替確認）が出る', async () => {
    // 直前ロットが乳を含み、次の製品に乳が入らないラインで、確認 → 開始 → 登録する
    const lineL1 = db().select().from(schema.production_lines).where(eq(schema.production_lines.code, 'L1')).get()!;
    const prevItem = item('P002');
    const po = db().insert(schema.production_orders).values({ order_no: 'PX-T6', item_id: prevItem.id, production_line_id: lineL1.id, planned_date: d(-1), planned_qty: 100_000, status: 'completed', release_no: 1 }).returning().get();
    const pr = db().insert(schema.production_results).values({ production_order_id: po.id, status: 'confirmed', business_date: d(-1), started_at: `${d(-1)}T09:00:00+09:00`, finished_at: `${d(-1)}T15:00:00+09:00`, good_qty: 100_000 }).returning().get();
    db().insert(schema.lots).values({ lot_no: 'P-PREV-T6', item_id: prevItem.id, origin: 'produced', production_result_id: pr.id, made_on: d(-1), expiry_type: 'best_before', expiry_date: d(30), usable_from: d(-1), expiry_confirmed: true,
      allergen_ids: [db().select().from(schema.allergens).where(eq(schema.allergens.code, 'milk')).get()!.id], allergens_confirmed: true, allergens_confirmed_by: U.admin, allergens_confirmed_at: `${D}T08:00:00+09:00` }).run();
    const oid = await mkProd('P001', '48');
    const chk = await api('POST', 'floor/changeover-checks', { production_order_id: oid, performed_by: U.floor1, confirmed_by: U.floor2, result: 'ok', swab_test_result: 'pass', note: '',
      checklist: { equipment_cleaned: true, tools_replaced: true, leftovers_removed: true, visual_check: true } }, U.floor1);
    expect(chk.status, JSON.stringify(chk.data)).toBe(201);
    const rid = (await api('POST', `floor/orders/${oid}/start`, { kind: 'new' }, U.floor1)).data.result_id;
    expect((await api('POST', `floor/results/${rid}/consume`, { proposed: true }, U.floor1)).status).toBe(201);
    await api('PUT', `floor/results/${rid}`, { good_input: { pc: 48 } }, U.floor1);
    const reg = await api('POST', `floor/results/${rid}/register`, undefined, U.floor1);
    expect(reg.status).toBe(201);
    const r = await trace(reg.data.lot_id);
    expect(r.backward.tree.result.changeover).toMatchObject({ id: chk.data.id, result: 'ok', removed_allergen_names: ['乳'] });
  });
});

describe('I04 検索・一括保留', () => {
  it('ロット番号（一部でも可）と仕入先ロット番号で探せる。完全一致は exact_lot_id で返る', async () => {
    const egg = db().select().from(schema.lots).where(eq(schema.lots.item_id, item('M004').id)).all()[0]!;
    const a = await api('GET', `trace/search?q=${encodeURIComponent(egg.lot_no)}`, undefined, U.quality);
    expect(a.data.exact_lot_id).toBe(egg.id);
    expect(a.data.lots.map((x: any) => x.lot_id)).toContain(egg.id);
    const b = await api('GET', `trace/search?q=${encodeURIComponent(egg.supplier_lot_no!)}`, undefined, U.quality);
    expect(b.data.exact_lot_id).toBeNull();
    expect(b.data.lots.map((x: any) => x.lot_id)).toContain(egg.id);
    expect((await api('GET', 'trace/search?q=%25', undefined, U.quality)).data.lots).toHaveLength(0); // ワイルドカードは文字として扱う
    expect((await api('GET', 'trace/search?q=', undefined, U.quality)).status).toBe(400);
    expect((await api('GET', 'trace/lots/999999', undefined, U.quality)).status).toBe(404);
    expect((await t.req('GET', '/api/trace/lots/1', {})).status).toBe(401);
  });

  it('関係ロットの一括保留：未出荷の残在庫があるロットだけを保留にし、引当・投入予約を自動解除して結果を返す。品質・管理者以外は403、理由なしは400', async () => {
    const { egg, p, s } = await chain();
    // 残りの栗あんまんじゅうに引当（直営店 5個）を付けておく
    await mkOrder('C003', 'P001', 5, 'pc', 0);
    expect((await api('POST', 'h01/auto-allocate', {}, U.shipping)).status).toBe(200);
    expect((await api('POST', `trace/lots/${egg.id}/hold-related`, { reason: '異物混入' }, U.shipping)).status).toBe(403);
    expect((await api('POST', `trace/lots/${egg.id}/hold-related`, { reason: '' }, U.quality)).status).toBe(400);
    const r = await api('POST', `trace/lots/${egg.id}/hold-related`, { reason: '異物混入の疑い' }, U.quality);
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data.held.map((x: any) => x.lot_id).sort()).toEqual([egg.id, p.lotId, s.lotId].sort());
    expect(r.data.released_allocations).toBe(1);
    expect(r.data.held.find((x: any) => x.lot_id === p.lotId).order_lines).toHaveLength(1);
    for (const id of [egg.id, p.lotId, s.lotId]) expect(lotById(id)).toMatchObject({ status: 'hold' });
    expect(lotById(p.lotId).hold_reason).toContain('異物混入の疑い');
    // 同じ起点でもう一度：保留にするものがない（空の結果）。保留済みは残在庫には出るが対象外
    const again = await api('POST', `trace/lots/${egg.id}/hold-related`, { reason: '再実行' }, U.quality);
    expect(again.data.held_count).toBe(0);
    const after = await trace(egg.id);
    expect(after.forward.impact.holdable_lot_ids).toEqual([]);
    expect(after.forward.impact.remaining_lots.every((l: any) => l.holdable === false)).toBe(true);
    // 関係のないロットは指定できない
    const other = addLot('P003', 10, -1, 12);
    expect((await api('POST', `trace/lots/${egg.id}/hold-related`, { reason: 'x', lot_ids: [other.id] }, U.quality)).status).toBe(422);
    balanceOk();
  });
});

it('独立検証 同一の小麦粉が2品目経由で同一の詰め合わせロットに合流。出荷は木でも1回、保留時は予約と期間外の引当も解除', async () => {
  const flour = db().select().from(schema.lots).where(eq(schema.lots.item_id, item('M001').id)).get()!;
  const p = await produce('P001', '96', { pc: 96 });
  const k = await produce('P003', '96', { pc: 96 });
  await advance(2);
  const s = await produce('S001', '10', { box: 10 }, 'box');
  await mkOrder('C003', 'S001', 3, 'box', 2);
  await api('POST', 'h01/auto-allocate', {}, U.shipping);
  await shipAll();
  await mkOrder('C003', 'P001', 5, 'pc', 0);
  await mkOrder('C003', 'P003', 5, 'pc', 6);
  await api('POST', 'h01/auto-allocate', {}, U.shipping);
  const draft = (await api('POST', `floor/orders/${p.oid}/start`, { kind: 'continue' }, U.floor1)).data.result_id;
  expect((await api('PUT', `floor/results/${draft}`, { expected_value: '10', expected_unit_id: unit('pc').id }, U.floor1)).status).toBe(200);
  expect((await api('POST', `floor/results/${draft}/consume`, { proposed: true }, U.floor1)).status).toBe(201);
  const { tree, impact } = (await trace(flour.id)).forward;
  expect(impact.shipments).toMatchObject([{ lotId: s.lotId, qty: 3000 }]);
  const branches = tree.children.map((e: any) => e.node.children[0].node);
  expect(branches.map((b: any) => b.lot.lot_id)).toEqual([s.lotId, s.lotId]);
  expect.soft(branches.flatMap((b: any) => b.shipments)).toHaveLength(1);
  const held = await api('POST', `trace/lots/${flour.id}/hold-related`, { reason: '追跡確認' }, U.quality);
  expect(held.data).toMatchObject({ held_count: 4, released_allocations: 2, released_reservations: 1 });
  expect(lotById(k.lotId).status).toBe('hold');
  balanceOk();
  const dash = (await api('GET', 'dashboard')).data;
  expect(dash.late_shipments).toMatchObject([{ needs_reallocation: true }]);
  expect(dash.later_reallocations).toMatchObject([{ ship_date: d(6) }]);
});

it('独立検証 手直しの連鎖が30段を超えても末端の在庫が保留対象から落ちない', async () => {
  const product = item('P001');
  let source = addLot('P001', 1, -2, 15).id;
  const first = source;
  const po = db().insert(schema.production_orders).values({ order_no: 'REWORK', item_id: product.id, planned_date: D, planned_qty: 31000, status: 'completed', release_no: 1 }).returning().get();
  const loc = product.default_location_id!;
  for (let i = 1; i <= 31; i++) {
    const r = db().insert(schema.production_results).values({ production_order_id: po.id, status: 'confirmed', business_date: D, started_at: D, finished_at: D, good_qty: 1000 }).returning().get();
    db().insert(schema.production_consumptions).values({ production_result_id: r.id, lot_id: source, location_id: loc, status: 'consumed', qty: 1000 }).run();
    db().update(schema.inventory_balances).set({ qty: 0 }).where(eq(schema.inventory_balances.lot_id, source)).run();
    source = db().insert(schema.lots).values({ lot_no: 'REWORK-' + i, item_id: product.id, origin: 'produced', production_result_id: r.id, made_on: D, expiry_date: d(20), usable_from: d(2) }).returning().get().id;
    db().insert(schema.inventory_balances).values({ lot_id: source, location_id: loc, qty: 1000 }).run();
  }
  const r = await trace(first);
  expect(r.forward.impact.holdable_lot_ids).toEqual([source]);
  let n = (await trace(source)).backward.tree;
  while (n.children.length) n = n.children[0].node;
  expect(n.lot.lot_id).toBe(first);
  expect((await api('POST', `trace/lots/${first}/hold-related`, { reason: '末端確認' }, U.quality)).data.held_count).toBe(1);
});
