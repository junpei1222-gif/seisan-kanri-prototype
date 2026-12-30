// ステップ4：製造（T01・T02・T03）のAPIと、受入条件の通し確認（設計書 7章ステップ4、3.6、D-11・D-13・D-21・D-22、4.4項3・6・7・8）。
// 切替判定・製品ロット・訂正可否の規則そのものは packages/domain/test/production.test.ts。ここはDBとAPIの結合を実際の操作で確かめる。
import { describe, it, expect, beforeEach } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { addDays } from '@koume/domain';
import { schema, verifyBalances, getBusinessDate } from '@koume/db';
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
const line = (code: string) => db().select().from(schema.production_lines).where(eq(schema.production_lines.code, code)).get()!;
const allergen = (code: string) => db().select().from(schema.allergens).where(eq(schema.allergens.code, code)).get()!;
const lotNo = (no: string) => db().select().from(schema.lots).where(eq(schema.lots.lot_no, no)).get()!;
const lotById = (id: number) => db().select().from(schema.lots).where(eq(schema.lots.id, id)).get()!;
const order = (id: number) => db().select().from(schema.production_orders).where(eq(schema.production_orders.id, id)).get()!;
const results = (orderId: number) => db().select().from(schema.production_results).where(eq(schema.production_results.production_order_id, orderId)).all();
const checks = () => db().select().from(schema.changeover_checks).all();
const bizDate = () => getBusinessDate(db());
const balanceOk = () => expect(verifyBalances(db())).toEqual([]);

/** 計画担当が案を作り（手で追加＝固定）確定する。戻り値は指示ID */
async function mkOrder(code: string, qty: string, o: { date?: string; unitCode?: string; line?: string } = {}) {
  const r = await api('POST', 'production-orders', {
    item_id: item(code).id, planned_date: o.date ?? D, planned_qty_value: qty, planned_qty_unit_id: unit(o.unitCode ?? 'pc').id,
    ...(o.line ? { production_line_id: line(o.line).id } : {}),
  }, U.planner);
  expect(r.status).toBe(201);
  const rel = await api('POST', `production-orders/${r.data.id}/release`, {}, U.planner);
  expect(rel.status).toBe(200);
  return r.data.id as number;
}

async function receive(code: string, value: string, unitCode: string, expiry: string | null) {
  const sup = db().select().from(schema.suppliers).all()[0]!;
  const r = await api('POST', 'receipts', { received_on: bizDate(), supplier_id: sup.id, lines: [{ item_id: item(code).id, input_value: value, input_unit_id: unit(unitCode).id, expiry_date: expiry }] }, U.warehouse);
  expect(r.status).toBe(201);
  return r.data.lots[0] as { lot_id: number; lot_no: string };
}

const start = (orderId: number, kind: 'new' | 'continue' = 'new', user = U.floor1) => api('POST', `floor/orders/${orderId}/start`, { kind }, user);
const detail = async (rid: number) => (await api('GET', `floor/results/${rid}`, undefined, U.floor1)).data;

/** 1ロット分：開始 → 出来高見込み → 提案どおり → 良品を入力 → 登録 */
async function runLot(orderId: number, kind: 'new' | 'continue', expectedPc: string, good: Record<string, number>, defect?: { counts: Record<string, number>; reason: string }) {
  const s = await start(orderId, kind);
  expect(s.status).toBe(201);
  const rid = s.data.result_id as number;
  expect((await api('PUT', `floor/results/${rid}`, { expected_value: expectedPc, expected_unit_id: unit('pc').id }, U.floor1)).status).toBe(200);
  const c = await api('POST', `floor/results/${rid}/consume`, { proposed: true }, U.floor1);
  expect(c.status, JSON.stringify(c.data)).toBe(201);
  const p = await api('PUT', `floor/results/${rid}`, { good_input: good, ...(defect ? { defect_input: defect.counts, defect_reason: defect.reason } : {}) }, U.floor1);
  expect(p.status).toBe(200);
  const reg = await api('POST', `floor/results/${rid}/register`, undefined, U.floor1);
  expect(reg.status, JSON.stringify(reg.data)).toBe(201);
  return { rid, reg: reg.data };
}

/** 製品ロットを直接用意する（他ロット・他品目の在庫。含有は確認の記録つき） */
let lotSeq = 0;
function addLot(code: string, units: number, madeOff: number, expiryOff: number | null, o: { allergens?: string[]; status?: 'available' | 'hold' } = {}) {
  const it = item(code);
  lotSeq++;
  const lot = db().insert(schema.lots).values({
    lot_no: `X${String(lotSeq).padStart(3, '0')}-T`, item_id: it.id, origin: 'opening', opening_source_key: `T4-${lotSeq}`, made_on: d(madeOff), expiry_type: 'best_before',
    expiry_date: expiryOff === null ? null : d(expiryOff), usable_from: d(madeOff), expiry_confirmed: true, allergen_ids: (o.allergens ?? []).map((a) => allergen(a).id),
    allergens_confirmed: true, allergens_confirmed_by: U.admin, allergens_confirmed_at: `${D}T08:00:00+09:00`, status: o.status ?? 'available',
  }).returning().get();
  db().insert(schema.inventory_balances).values({ lot_id: lot.id, location_id: it.default_location_id!, qty: units * 1000 }).run();
  db().insert(schema.inventory_transactions).values({ occurred_at: `${D}T08:00:00+09:00`, tx_type: 'opening', lot_id: lot.id, location_id: it.default_location_id!, qty: units * 1000 }).run();
  return lot;
}

/** ラインの直前ロット（最後に登録された実績の製品ロット）を直接用意する */
let prevSeq = 0;
function seedPrev(lineCode: string, itemCode: string, allergens: string[], finishedOff = -1) {
  prevSeq++;
  const it = item(itemCode);
  const po = db().insert(schema.production_orders).values({
    order_no: `PX-${String(prevSeq).padStart(4, '0')}`, item_id: it.id, bom_version_id: null, production_line_id: line(lineCode).id, planned_date: d(finishedOff), planned_qty: 100_000, status: 'completed', release_no: 1,
  }).returning().get();
  const pr = db().insert(schema.production_results).values({
    production_order_id: po.id, status: 'confirmed', business_date: d(finishedOff), started_at: `${d(finishedOff)}T09:00:00+09:00`, finished_at: `${d(finishedOff)}T15:0${prevSeq}:00+09:00`, good_qty: 100_000,
  }).returning().get();
  lotSeq++;
  return db().insert(schema.lots).values({
    lot_no: `P-PREV-${prevSeq}`, item_id: it.id, origin: 'produced', production_result_id: pr.id, made_on: d(finishedOff), expiry_type: 'best_before', expiry_date: d(30), usable_from: d(finishedOff),
    expiry_confirmed: true, allergen_ids: allergens.map((a) => allergen(a).id), allergens_confirmed: true, allergens_confirmed_by: U.admin, allergens_confirmed_at: `${D}T08:00:00+09:00`,
  }).returning().get();
}

const info = async (orderId: number) => (await api('GET', `floor/orders/${orderId}/changeover`, undefined, U.floor1)).data;
const record = (orderId: number, result: 'ok' | 'ng', over: Record<string, unknown> = {}, user = U.floor1) => api('POST', 'floor/changeover-checks', {
  production_order_id: orderId, performed_by: U.floor1, confirmed_by: U.floor2, result, swab_test_result: 'pass', note: '',
  checklist: { equipment_cleaned: true, tools_replaced: true, leftovers_removed: true, visual_check: true }, ...over,
}, user);
const advance = async (days = 1) => { const r = await api('POST', 'demo/advance', { days }, U.admin); expect(r.status).toBe(200); };

// ============================================================================

describe('受入条件1：切替確認 → 開始 → FEFO提案ロットで投入 → 出来高入力（良品・不良とも単位ごと）→ 製品ロット生成・在庫計上', () => {
  it('標準の流れ：開始（切替確認なし）→ 提案どおり投入OK（投入予約）→ 良品・不良を単位ごとに入力 → 今回分を登録', async () => {
    await receive('M007', '2', 'box', d(60)); // 栗甘露煮を追加で受け入れ（600個分に9kg要る。シードは5kg）
    const oid = await mkOrder('P001', '600');
    // T01：ラインを選ぶと本日のカードが出る。現場だけが開始できる
    const board = (await api('GET', `floor/board?line_id=${line('L1').id}`, undefined, U.floor1)).data;
    expect(board.cards).toHaveLength(1);
    expect(board.cards[0]).toMatchObject({ order_id: oid, kind: 'today', action: 'start', can_start: true, planned_qty: 600_000, registered_qty: 0, version_no: 2, changeover: { required: false, state: 'not_required' } });
    expect(board.cards[0].allergen_names).toEqual(expect.arrayContaining(['小麦', '卵']));
    expect((await start(oid, 'new', U.office)).status).toBe(403);
    expect((await start(oid, 'new', U.planner)).status).toBe(403);

    const s = await start(oid, 'new', U.floor1);
    expect(s.status).toBe(201);
    const rid = s.data.result_id;
    expect(order(oid).status).toBe('in_progress');
    let dt = await detail(rid);
    expect(dt.result).toMatchObject({ status: 'draft', business_date: D, start_kind: 'new', expected_qty: 600_000 });
    expect(dt.lines).toHaveLength(6);
    // 栗甘露煮：予定使用量 9kg。FEFOの提案は C1（5kg）→ 追加受入の2ロット目（4kg）。次のロットへ進んでも逸脱扱いにしない
    const kuri = dt.lines.find((l: any) => l.component.code === 'M007');
    expect(kuri.planned_qty).toBe(9_000);
    expect(kuri.proposal.picks.map((p: any) => p.qty)).toEqual([5_000, 4_000]);
    expect(kuri.proposal.shortage).toBe(0);
    // 出来高見込みを300個に直すと、予定使用量は半分（鶏卵は E1 の 3kg）
    dt = (await api('PUT', `floor/results/${rid}`, { expected_value: '300', expected_unit_id: unit('pc').id }, U.floor1)).data;
    expect(dt.result.expected_qty).toBe(300_000);
    expect(dt.lines.find((l: any) => l.component.code === 'M007').planned_qty).toBe(4_500);
    const egg = dt.lines.find((l: any) => l.component.code === 'M004');
    expect(egg.planned_qty).toBe(3_000_000); // 鶏卵の基準単位は g（3kg）
    expect(egg.candidates[0]).toMatchObject({ fefo_rank: 1, free_qty: 4_000_000 }); // E1（期限 D+9）が第1候補

    // 投入OK：提案どおり（投入予約で確保。別ラインの提案から外れる：D-24）
    const c = await api('POST', `floor/results/${rid}/consume`, { proposed: true }, U.floor1);
    expect(c.status).toBe(201);
    expect(c.data.created).toHaveLength(6);
    const e1Bal = db().select().from(schema.inventory_balances).where(eq(schema.inventory_balances.lot_id, t.seed.lotAliases.E1!)).get()!;
    expect(e1Bal).toMatchObject({ qty: 4_000_000, reserved_qty: 3_000_000 });
    expect(db().select().from(schema.inventory_transactions).all().filter((x) => x.tx_type === 'consume')).toHaveLength(0); // 登録前は払出しなし
    balanceOk();
    // 二重のOKはしない（予定使用量まで確保済み）
    expect((await api('POST', `floor/results/${rid}/consume`, { proposed: true }, U.floor1)).status).toBe(409);

    // 良品がなければ登録できない／不良があるのに理由がなければ登録できない
    const noGood = await api('POST', `floor/results/${rid}/register`, undefined, U.floor1);
    expect(noGood.status).toBe(422);
    expect(noGood.data.error).toContain('良品数');
    await api('PUT', `floor/results/${rid}`, { good_input: { case: 4, box: 2 }, defect_input: { box: 1 } }, U.floor1);
    dt = await detail(rid);
    expect(dt.result).toMatchObject({ good_qty: 300_000, defect_qty: 6_000, good_input: { case: 4, box: 2 }, defect_input: { box: 1 } }); // 4ケース＋2箱＝288＋12＝300個、不良1箱＝6個
    expect((await api('POST', `floor/results/${rid}/register`, undefined, U.floor1)).data.error).toContain('不良理由');
    await api('PUT', `floor/results/${rid}`, { defect_reason: '形崩れ・割れ' }, U.floor1);

    const reg = await api('POST', `floor/results/${rid}/register`, undefined, U.floor1);
    expect(reg.status).toBe(201);
    expect(reg.data).toMatchObject({ lot_no: 'P261227-L1-01', good_qty: 300_000, defect_qty: 6_000, expiry_date: d(20), usable_from: d(2), registered_good_qty: 300_000 });
    // 製品ロット：期限＝製造日＋20日、使用可能日＝製造日＋2日、含有＝投入ロットの和集合（小麦・卵）。確定済み（記録＝製造実績）
    const lot = lotNo('P261227-L1-01');
    expect(lot).toMatchObject({ origin: 'produced', made_on: D, expiry_type: 'best_before', expiry_date: d(20), usable_from: d(2), expiry_confirmed: true, allergens_confirmed: true, status: 'available' });
    expect(lot.allergen_ids.slice().sort()).toEqual([allergen('wheat').id, allergen('egg').id].sort());
    expect(lot.production_result_id).toBe(rid);
    // 在庫：製品はラインの入庫先に300個、原材料は払出し済み。予約は0。残高は履歴の再計算と一致
    const prod = db().select().from(schema.inventory_balances).where(eq(schema.inventory_balances.lot_id, lot.id)).get()!;
    expect(prod).toMatchObject({ qty: 300_000, reserved_qty: 0, allocated_qty: 0 });
    expect(db().select().from(schema.locations).where(eq(schema.locations.id, prod.location_id)).get()!.code).toBe('WH-PRD');
    expect(db().select().from(schema.production_consumptions).where(eq(schema.production_consumptions.production_result_id, rid)).all().every((x) => x.status === 'consumed')).toBe(true);
    expect(db().select().from(schema.inventory_balances).where(eq(schema.inventory_balances.lot_id, t.seed.lotAliases.E1!)).get()).toMatchObject({ qty: 1_000_000, reserved_qty: 0 });
    const txs = db().select().from(schema.inventory_transactions).all();
    expect(txs.filter((x) => x.tx_type === 'produce')).toHaveLength(1);
    expect(txs.filter((x) => x.tx_type === 'consume').length).toBeGreaterThanOrEqual(6);
    balanceOk();
    // 実績：良品・不良とも単位ごとの入力が保存され、登録した実績・ロットに終了時刻が付く
    const r = db().select().from(schema.production_results).where(eq(schema.production_results.id, rid)).get()!;
    expect(r).toMatchObject({ status: 'confirmed', good_qty: 300_000, defect_qty: 6_000, good_input: { case: 4, box: 2 }, defect_input: { box: 1 }, defect_reason: '形崩れ・割れ', revision_no: 0, business_date: D, worker_id: U.floor1 });
    expect(r.finished_at).not.toBeNull();
    // 操作ログ・ラベル（QR付き。製造ロット用の項目）
    expect(db().select().from(schema.audit_logs).all().some((x) => x.entity === 'lots' && x.entity_id === lot.id && x.action === 'create')).toBe(true);
    const label = (await api('GET', `lots/${lot.id}/label`, undefined, U.floor1)).data;
    expect(label).toMatchObject({ lot_no: 'P261227-L1-01', origin: 'produced', made_on: D, expiry_date: d(20), qty_text: '300 個（4ケース＋2箱）', location_name: '製品倉庫', line_name: '焼成ライン1' });
    expect(label.qr_svg).toContain('<svg');
    expect(label.allergens).toEqual(expect.arrayContaining(['小麦', '卵']));
  });

  it('投入のFEFO：提案外のロットは理由が必須（順番だけ越えられる）。使えないロット（期限未確認・保留）は理由を入れても越えられず、QR読取でも理由を表示して拒否する', async () => {
    const oid = await mkOrder('P003', '48'); // 黒糖まんじゅう（L2）。黒糖：第1候補＝入荷済み（期限 D+150）、期限未確認の黒糖（D+179）は使えない
    const rid = (await start(oid)).data.result_id;
    const uc = t.seed.lotAliases.KURO_UNCONFIRMED!;
    const ucNo = lotById(uc).lot_no;
    const look = (await api('GET', `floor/results/${rid}/lot-lookup?lot_no=${ucNo}`, undefined, U.floor1)).data;
    expect(look).toMatchObject({ usable: false, matches: true });
    expect(look.reasons).toContain('期限未確認');
    const kuro = (await detail(rid)).lines.find((l: any) => l.component.code === 'M003');
    expect(kuro.candidates.map((x: any) => x.lot_no)).not.toContain(ucNo);
    expect(kuro.unusable.map((x: any) => x.lot_no)).toContain(ucNo);
    // 理由を入れても越えられない（D-05）
    const over = await api('POST', `floor/results/${rid}/consume`, { bom_line_id: kuro.bom_line_id, lot_id: uc, override_reason: '現物の期限が先' }, U.floor1);
    expect(over.status).toBe(409);
    expect(over.data.error).toContain('期限未確認');
    // 確認操作の後は候補に出る。ただし第2候補（期限が遅い）なので、理由なしは不可
    expect((await api('POST', `lots/${uc}/expiry-confirm`, { expiry_date: d(179), basis: '外装表示' }, U.warehouse)).status).toBe(200);
    const kuro2 = (await detail(rid)).lines.find((l: any) => l.component.code === 'M003');
    expect(kuro2.candidates.map((x: any) => [x.lot_no, x.fefo_rank])).toEqual([[expect.any(String), 1], [ucNo, 2]]);
    const noReason = await api('POST', `floor/results/${rid}/consume`, { bom_line_id: kuro2.bom_line_id, lot_id: uc }, U.floor1);
    expect(noReason.status).toBe(422);
    expect(noReason.data.details).toMatchObject({ code: 'override_reason_required', fefo_rank: 2 });
    const ok = await api('POST', `floor/results/${rid}/consume`, { bom_line_id: kuro2.bom_line_id, lot_id: uc, override_reason: '開封済みを先に使う' }, U.floor1);
    expect(ok.status).toBe(201);
    const row = db().select().from(schema.production_consumptions).where(eq(schema.production_consumptions.production_result_id, rid)).all()[0]!;
    expect(row).toMatchObject({ lot_id: uc, fefo_rank: 2, override_reason: '開封済みを先に使う', status: 'reserved' });
    expect(row.qty).toBe(Math.ceil(8_000_000 * 48_000 / 600_000)); // 黒糖 8kg/600個 → 48個で 0.64kg（g×1000）
    // 第1候補を選べば理由は不要。保留にすると候補から消え、QRでも拒否される
    expect((await api('DELETE', `floor/results/${rid}/consumptions/${row.id}`, undefined, U.floor1)).status).toBe(200);
    const first = kuro2.candidates[0];
    expect((await api('POST', `floor/results/${rid}/consume`, { bom_line_id: kuro2.bom_line_id, lot_id: first.lot_id }, U.floor1)).status).toBe(201);
    expect((await api('POST', `lots/${first.lot_id}/hold`, { reason: '異物の疑い' }, U.quality)).status).toBe(200);
    const heldLook = (await api('GET', `floor/results/${rid}/lot-lookup?lot_no=${first.lot_no}`, undefined, U.floor1)).data;
    expect(heldLook.usable).toBe(false);
    expect(heldLook.reasons).toContain('保留中');
    balanceOk();
  });

  it('配合外の投入は同じ品目の手直し品の再投入だけ（D-12）。他の品目は拒否', async () => {
    const oid = await mkOrder('P001', '48');
    const rid = (await start(oid)).data.result_id;
    const rework = addLot('P001', 10, -3, 17, { allergens: ['wheat', 'egg'] });
    const foreign = addLot('P002', 100, -3, 50, { allergens: ['wheat', 'egg', 'milk'] });
    const bad = await api('POST', `floor/results/${rid}/consume`, { lot_id: foreign.id, input_value: '10', input_unit_id: unit('sheet').id }, U.floor1);
    expect(bad.status).toBe(422);
    expect(bad.data.error).toContain('手直し品');
    const ok = await api('POST', `floor/results/${rid}/consume`, { lot_id: rework.id, input_value: '2', input_unit_id: unit('pc').id }, U.floor1);
    expect(ok.status).toBe(201);
    const row = db().select().from(schema.production_consumptions).where(eq(schema.production_consumptions.production_result_id, rid)).get()!;
    expect(row).toMatchObject({ bom_line_id: null, lot_id: rework.id, qty: 2_000, input_qty: 2_000, input_unit_id: unit('pc').id, status: 'reserved' });
    balanceOk();
  });
});

describe('受入条件2：4.4項6 の (a)〜(h)（A02での表示はステップ6）', () => {
  it('(a)(b)(c) 差分方式：Cが乳を含みBが含まない → 開始できない（注意喚起の乳は差分に使わない）。NGの後はOKまで開始不可で、NGとOKの両方が残る。2名は別人', async () => {
    seedPrev('L1', 'P002', ['wheat', 'egg', 'milk']); // C：サブレ（小麦・卵・乳）
    const oid = await mkOrder('P001', '48'); // B：栗あんまん（小麦・卵。注意喚起に乳があるが含有ではない）
    const i0 = await info(oid);
    expect(i0).toMatchObject({ required: true, state: 'missing', kind: 'new' });
    expect(i0.removed_allergen_names).toEqual(['乳']);
    expect(i0.advisory_names).toEqual(['乳']); // 注意喚起は表示だけ
    expect(i0.order.allergen_names).not.toContain('乳');
    expect(i0.prev).toMatchObject({ lot_no: 'P-PREV-1', allergen_names: expect.arrayContaining(['乳']) });
    const board = (await api('GET', `floor/board?line_id=${line('L1').id}`, undefined, U.floor1)).data;
    expect(board.cards[0]).toMatchObject({ can_start: false, changeover: { required: true, state: 'missing', removed_names: ['乳'] } });
    const s0 = await start(oid);
    expect(s0.status).toBe(409);
    expect(s0.data.details.code).toBe('changeover');
    expect(order(oid).status).toBe('released');
    // 記録の入力検査：同一人物・権限のない役割・未実施のチェック・拭き取り不合格のOK
    expect((await record(oid, 'ok', { confirmed_by: U.floor1 })).status).toBe(422);
    expect((await record(oid, 'ok', { performed_by: U.office })).status).toBe(422);
    expect((await record(oid, 'ok', { checklist: { equipment_cleaned: true, tools_replaced: true, leftovers_removed: false, visual_check: true } })).data.error).toContain('残品・原材料の撤去');
    expect((await record(oid, 'ok', { swab_test_result: 'fail' })).status).toBe(422);
    expect((await record(oid, 'ok', {}, U.office)).status).toBe(403);
    expect(checks()).toHaveLength(0);
    // (b) NG → まだ開始不可（記録はNGで残る）。記録時点の直前・次の含有・除去対象・確定回・業務日付がコピーされる
    const ng = await record(oid, 'ng', { swab_test_result: 'fail', note: '乳の拭き取りが不合格' });
    expect(ng.status).toBe(201);
    expect(ng.data).toMatchObject({
      result: 'ng', next_release_no: 1, business_date: D, performed_by: U.floor1, confirmed_by: U.floor2,
      removed_allergen_ids: [allergen('milk').id], prev_allergen_ids: expect.arrayContaining([allergen('milk').id]),
    });
    expect((await info(oid)).state).toBe('ng');
    expect((await start(oid)).status).toBe(409);
    // 同じ組み合わせでOKを記録すると開始できる。NGとOKの両方が残る
    expect((await record(oid, 'ok')).status).toBe(201);
    expect((await info(oid)).history.map((h: any) => h.result)).toEqual(['ok', 'ng']);
    const s1 = await start(oid);
    expect(s1.status).toBe(201);
    expect(checks().map((c) => c.result)).toEqual(['ng', 'ok']);
    expect(results(oid)[0]).toMatchObject({ changeover_check_id: checks()[1]!.id, status: 'draft' });
    // 案には記録できない（D-30）／存在しない指示
    const planned = (await api('POST', 'production-orders', { item_id: item('P003').id, planned_date: D, planned_qty_value: '48', planned_qty_unit_id: unit('pc').id }, U.planner)).data;
    expect((await record(planned.id, 'ok')).status).toBe(409);
  });

  it('(a) 差分方式：Cの含有がBに含まれる（除去対象なし）なら確認なしで開始できる。ライン初回も確認なし', async () => {
    seedPrev('L1', 'P003', ['wheat']); // C：黒糖まんじゅう（小麦のみ）。Bに含まれる
    const oid = await mkOrder('P001', '48');
    expect(await info(oid)).toMatchObject({ required: false, state: 'not_required' });
    const s = await start(oid);
    expect(s.status).toBe(201);
    expect(results(oid)[0]!.changeover_check_id).toBeNull();
    // ライン初回（直前ロットなし）：L2
    const o2 = await mkOrder('P003', '48');
    expect(await info(o2)).toMatchObject({ required: false, prev: null });
  });

  it('(a) 切替方式 always：CとBが別品目なら、Cの含有がBに含まれていても確認が必要。A→B の古いOKでは開始できず、C→B のOK後に開始できる。差分方式なら古いOKが使えなくなる場面も同じ', async () => {
    const A = seedPrev('L1', 'P002', ['wheat', 'egg', 'milk'], -2);
    const oid = await mkOrder('P001', '48');
    expect((await record(oid, 'ok')).status).toBe(201); // A→B のOK（乳を除去）
    // 別の指示Cを製造（実際の製造順：Aの後にCの製品ロットができた）
    const C = seedPrev('L1', 'P003', ['wheat'], -1);
    expect(A.id).not.toBe(C.id);
    // 差分方式：C→B で除去対象がなければ確認不要でそのまま開始できる（古いOKを使ったのではない）
    expect(await info(oid)).toMatchObject({ required: false, state: 'not_required' });
    // always：同じ並びでも別品目なので確認が必要。A→B の古いOKは P が違うので一致しない
    db().update(schema.production_lines).set({ changeover_mode: 'always' }).where(eq(schema.production_lines.id, line('L1').id)).run();
    const i1 = await info(oid);
    expect(i1).toMatchObject({ required: true, state: 'missing', removed_allergen_ids: [] });
    expect((await start(oid)).status).toBe(409);
    // C→B のOK（除去対象は空のまま記録し、洗浄・目視で確認する）
    const ok = await record(oid, 'ok');
    expect(ok.data).toMatchObject({ removed_allergen_ids: [], prev_production_result_id: C.production_result_id });
    expect((await start(oid)).status).toBe(201);
  });

  it('(d) 同じラインで別の2つ目の指示を新規開始できない。製造中の指示は先頭に固定表示し、他のカードは「製造中の指示を終了してください」', async () => {
    const o1 = await mkOrder('P001', '48');
    const o2 = await mkOrder('P002', '100', { unitCode: 'sheet', line: 'L1' });
    expect((await start(o1)).status).toBe(201);
    const s2 = await start(o2);
    expect(s2.status).toBe(409);
    expect(s2.data.error).toContain('製造中の指示を終了してください');
    const board = (await api('GET', `floor/board?line_id=${line('L1').id}`, undefined, U.floor1)).data;
    expect(board.cards.map((c: any) => [c.order_id, c.kind])).toEqual([[o1, 'in_progress'], [o2, 'today']]);
    expect(board.cards[1]).toMatchObject({ can_start: false });
    expect(board.cards[1].blocked_reason).toContain('製造中の指示を終了してください');
    expect(board.cards[0]).toMatchObject({ action: 'resume' });
    // 別のライン（L2）は影響されない
    const o3 = await mkOrder('P003', '48');
    expect((await start(o3)).status).toBe(201);
  });

  it('(e) 確定解除 → 新版（卵なし）で再確定すると確定回が増え、旧いOKでは開始できない。現在の除去対象「乳・卵」のOK後に開始できる。旧い記録は残る', async () => {
    seedPrev('L1', 'P002', ['wheat', 'egg', 'milk']);
    const oid = await mkOrder('P001', '48');
    expect((await record(oid, 'ok')).data.removed_allergen_ids).toEqual([allergen('milk').id]); // 旧版は卵を含む：除去対象＝乳
    // 確定解除 → 卵を含まない新版（第3版：鶏卵を抜く）を開始日 D で有効化したものとして再確定
    expect((await api('POST', `production-orders/${oid}/unrelease`, undefined, U.planner)).status).toBe(200);
    const v2 = db().select().from(schema.bom_versions).where(and(eq(schema.bom_versions.product_item_id, item('P001').id), eq(schema.bom_versions.version_no, 2))).get()!;
    db().update(schema.bom_versions).set({ effective_to: d(-1) }).where(eq(schema.bom_versions.id, v2.id)).run();
    db().update(schema.bom_versions).set({ effective_from: d(-30) }).where(eq(schema.bom_versions.id, v2.id)).run();
    const v3 = db().insert(schema.bom_versions).values({ product_item_id: item('P001').id, version_no: 3, status: 'active', effective_from: D, effective_to: null, base_output_qty: v2.base_output_qty, change_reason: '卵を抜く（試験用）', approved_by: U.manager, approved_at: `${D}T08:00:00+09:00` }).returning().get();
    for (const l of db().select().from(schema.bom_lines).where(eq(schema.bom_lines.bom_version_id, v2.id)).all()) {
      if (l.component_item_id === item('M004').id) continue;
      db().insert(schema.bom_lines).values({ bom_version_id: v3.id, seq: l.seq, component_item_id: l.component_item_id, qty: l.qty, input_qty: l.input_qty, input_unit_id: l.input_unit_id, loss_rate_permille: l.loss_rate_permille }).run();
    }
    const rel = await api('POST', `production-orders/${oid}/release`, { expected_bom_version_id: v3.id }, U.planner);
    expect(rel.status).toBe(200);
    expect(rel.data).toMatchObject({ release_no: 2, bom_version_id: v3.id });
    const i1 = await info(oid);
    expect(i1).toMatchObject({ required: true, state: 'missing' });
    expect(i1.removed_allergen_names.sort()).toEqual(['乳', '卵'].sort());
    expect((await start(oid)).status).toBe(409); // 旧いOK（確定回1）では開始できない
    const ok2 = await record(oid, 'ok');
    expect(ok2.data).toMatchObject({ next_release_no: 2 });
    expect(ok2.data.removed_allergen_ids.slice().sort()).toEqual([allergen('milk').id, allergen('egg').id].sort());
    expect((await start(oid)).status).toBe(201);
    expect(checks().map((c) => c.next_release_no)).toEqual([1, 2]); // 旧い記録は消さずに残る
  });

  it('(g) 実施日時が同じ2件（NG→OK）があっても、idの大きい方で判定する（OK→NGなら開始不可）', async () => {
    const prev = seedPrev('L1', 'P002', ['wheat', 'egg', 'milk']);
    const oid = await mkOrder('P001', '48');
    const base = { production_line_id: line('L1').id, prev_production_result_id: prev.production_result_id, next_production_order_id: oid, next_release_no: 1, prev_allergen_ids: prev.allergen_ids, next_allergen_ids: order(oid).allergen_ids!, removed_allergen_ids: [allergen('milk').id], business_date: D, checklist: {}, performed_by: U.floor1, confirmed_by: U.floor2, performed_at: `${D}T09:00:00+09:00` };
    db().insert(schema.changeover_checks).values({ ...base, result: 'ng' }).run();
    db().insert(schema.changeover_checks).values({ ...base, result: 'ok' }).run();
    expect((await info(oid)).state).toBe('ok');
    db().insert(schema.changeover_checks).values({ ...base, result: 'ng' }).run();
    expect((await info(oid)).state).toBe('ng');
    expect((await start(oid)).status).toBe(409);
  });

  it('(h) 製造予定日 D の確定済み指示は D+1 では新規開始できない（予定日超過）。確定解除 → 日付を D+1 に変更 → 再確定で確定回が増え、Dに記録したOKでは開始できない。記録し直すと開始できる', async () => {
    seedPrev('L1', 'P002', ['wheat', 'egg', 'milk']);
    const oid = await mkOrder('P001', '48');
    expect((await record(oid, 'ok')).status).toBe(201);
    await advance(1);
    const board = (await api('GET', `floor/board?line_id=${line('L1').id}`, undefined, U.floor1)).data;
    expect(board.cards[0]).toMatchObject({ order_id: oid, kind: 'overdue', action: 'none', can_start: false });
    expect(board.cards[0].blocked_reason).toContain('予定日超過');
    const s = await start(oid);
    expect(s.status).toBe(409);
    expect(s.data.error).toContain('予定日超過');
    // 計画担当：確定解除 → 日付を D+1 に変更 → 再確定（その日の有効版・確定回2）
    await api('POST', `production-orders/${oid}/unrelease`, undefined, U.planner);
    expect((await api('PUT', `production-orders/${oid}`, { planned_date: d(1) }, U.planner)).status).toBe(200);
    expect((await api('POST', `production-orders/${oid}/release`, {}, U.planner)).data.release_no).toBe(2);
    expect((await info(oid)).state).toBe('missing'); // Dに記録したOK（確定回1）は使えない
    expect((await start(oid)).status).toBe(409);
    await record(oid, 'ok');
    const s2 = await start(oid);
    expect(s2.status).toBe(201);
    expect(results(oid)[0]).toMatchObject({ business_date: d(1) });
  });
});

describe('受入条件3：4.4項3 (f) 日をまたいだ下書き（D-13）', () => {
  it('初回の下書き：業務日付を進めると投入OK・ロット変更・保存・登録は拒否され、中止だけできる。中止で投入予約が解放され、指示は確定済みに戻って予定日超過になる。計画担当が日付を直して再確定すると D+1 を製造日として開始し直せる', async () => {
    const oid = await mkOrder('P001', '96');
    const rid = (await start(oid)).data.result_id;
    expect((await api('POST', `floor/results/${rid}/consume`, { proposed: true }, U.floor1)).status).toBe(201);
    await api('PUT', `floor/results/${rid}`, { good_input: { pc: 96 } }, U.floor1);
    const reserved = () => db().select().from(schema.inventory_balances).all().reduce((s, b) => s + b.reserved_qty, 0);
    expect(reserved()).toBeGreaterThan(0);
    await advance(1);
    const dt = await detail(rid);
    expect(dt).toMatchObject({ stale: true, stale_message: `製造日 ${D} の下書きです。今日（${d(1)}）は投入・登録できません。中止して開始し直してください` });
    const cons = db().select().from(schema.production_consumptions).all()[0]!;
    for (const [m, url, body] of [
      ['POST', `floor/results/${rid}/consume`, { proposed: true }], ['POST', `floor/results/${rid}/register`, undefined], ['PUT', `floor/results/${rid}`, { note: 'x' }],
      ['DELETE', `floor/results/${rid}/consumptions/${cons.id}`, undefined],
    ] as const) {
      const r = await api(m, url, body, U.floor1);
      expect(r.status, `${m} ${url}`).toBe(409);
      expect(r.data.error).toContain(`製造日 ${D} の下書きです`);
    }
    expect(lotById(db().select().from(schema.lots).get()!.id)).toBeTruthy();
    expect(db().select().from(schema.lots).all().filter((l) => l.origin === 'produced')).toHaveLength(0); // 登録されていない
    // T01：再開しても中止だけ
    const board = (await api('GET', `floor/board?line_id=${line('L1').id}`, undefined, U.floor1)).data;
    expect(board.cards[0]).toMatchObject({ kind: 'in_progress', action: 'resume_stale', draft: { stale: true } });
    // 中止：投入予約を解放。実績は discarded で残り、登録済みの実績がないので指示は確定済みに戻る
    const dis = await api('POST', `floor/results/${rid}/discard`, undefined, U.floor1);
    expect(dis.status).toBe(200);
    expect(dis.data).toMatchObject({ order_status: 'released' });
    expect(reserved()).toBe(0);
    expect(results(oid)[0]!.status).toBe('discarded');
    expect(db().select().from(schema.production_consumptions).all().every((x) => x.status === 'released')).toBe(true);
    balanceOk();
    // 製造予定日 D を過ぎているので新規開始できない（予定日超過）。T01 は灰色のカード
    const b2 = (await api('GET', `floor/board?line_id=${line('L1').id}`, undefined, U.floor1)).data;
    expect(b2.cards[0]).toMatchObject({ kind: 'overdue', can_start: false });
    expect((await start(oid)).data.error).toContain('予定日超過');
    // 計画担当：確定解除 → 日付を D+1 に変更 → 再確定 → 開始し直し。製造日は D+1
    await api('POST', `production-orders/${oid}/unrelease`, undefined, U.planner);
    await api('PUT', `production-orders/${oid}`, { planned_date: d(1) }, U.planner);
    await api('POST', `production-orders/${oid}/release`, {}, U.planner);
    const s2 = await start(oid);
    expect(s2.status).toBe(201);
    expect((await detail(s2.data.result_id)).result).toMatchObject({ business_date: d(1), status: 'draft' });
    expect((await api('POST', `floor/results/${s2.data.result_id}/consume`, { proposed: true }, U.floor1)).status).toBe(201);
  });

  it('1ロット目を登録済みの製造中の指示：D+1 では T01 の「続けて次のロット」（継続）で製造日 D+1 として開始し直す。期限が D の原料は D+1 では候補に出ず、使用可能日 D+1 のロットは使える', async () => {
    const egg0 = await receive('M004', '1', 'kg', D); // 期限 D の鶏卵（FEFOの第1候補）
    const oid = await mkOrder('P001', '96');
    const r1 = await runLot(oid, 'new', '48', { pc: 48 });
    expect(r1.reg.lot_no).toBe('P261227-L1-01');
    const used = db().select().from(schema.production_consumptions).where(eq(schema.production_consumptions.production_result_id, r1.rid)).all();
    expect(used.some((c) => c.lot_id === egg0.lot_id)).toBe(true); // 期限 D のロットをその日のうちに使った
    // 2ロット目の下書きを D に開始し、日をまたぐ
    const s2 = await start(oid, 'continue');
    expect(s2.status).toBe(201);
    expect((await detail(s2.data.result_id)).result).toMatchObject({ start_kind: 'continue', business_date: D });
    await advance(1);
    expect((await api('POST', `floor/results/${s2.data.result_id}/register`, undefined, U.floor1)).status).toBe(409);
    await api('POST', `floor/results/${s2.data.result_id}/discard`, undefined, U.floor1);
    expect(order(oid).status).toBe('in_progress'); // 登録済みの実績があるので製造中のまま
    const board = (await api('GET', `floor/board?line_id=${line('L1').id}`, undefined, U.floor1)).data;
    expect(board.cards[0]).toMatchObject({ kind: 'in_progress', action: 'continue', can_start: true });
    const s3 = await start(oid, 'continue'); // 製造予定日 D を過ぎていても継続は開始できる
    expect(s3.status).toBe(201);
    const dt = await detail(s3.data.result_id);
    expect(dt.result).toMatchObject({ business_date: d(1), start_kind: 'continue', expected_qty: 48_000 });
    const egg = dt.lines.find((l: any) => l.component.code === 'M004');
    expect(egg.candidates.map((x: any) => x.lot_no)).not.toContain(egg0.lot_no);
    expect(egg.unusable.find((x: any) => x.lot_no === egg0.lot_no)).toMatchObject({ reasons: [expect.stringContaining('期限切れ')] });
    // 登録すると製造日 D+1 のロット（連番は日・ライン別）
    await api('POST', `floor/results/${s3.data.result_id}/consume`, { proposed: true }, U.floor1);
    await api('PUT', `floor/results/${s3.data.result_id}`, { good_input: { pc: 48 } }, U.floor1);
    const reg = await api('POST', `floor/results/${s3.data.result_id}/register`, undefined, U.floor1);
    expect(reg.status).toBe(201);
    expect(reg.data).toMatchObject({ lot_no: 'P261228-L1-01', expiry_date: d(21), usable_from: d(3) });
    expect(lotNo('P261228-L1-01').made_on).toBe(d(1));
  });
});

describe('受入条件4：4.4項8 (b)(m) 製造・継続・予定日超過を実際の操作で行った後の再計算', () => {
  const orderBody = (qty: string, ship: string) => ({
    customer_id: db().select().from(schema.customers).where(eq(schema.customers.code, 'C003')).get()!.id, order_date: D, ship_date: ship,
    lines: [{ item_id: item('P001').id, input_value: qty, input_unit_id: unit('pc').id }], confirm: true,
  });
  const plan = async (from: string, to: string) => (await api('GET', `plan?from=${from}&to=${to}`, undefined, U.planner)).data;
  const demandOf = (p: any, orderNo: string) => p.result.items.flatMap((i: any) => i.demands).find((x: any) => x.orderNo === orderNo);

  it('(b) 出荷日 T の受注48個：案を確定して T に製造・登録・終了し、業務日付を T+2 に進めて再計算すると、新しい案は0件で「元の出荷日 T → 充当日 T+2（そのロット）」', async () => {
    const so = await api('POST', 'orders', orderBody('48', D), U.office);
    expect(so.status).toBe(201);
    const g = await api('POST', 'plan/generate', { to: d(4) }, U.planner);
    expect(g.data.created).toHaveLength(1);
    const p0 = await plan(D, d(4));
    expect(p0.result.cases[0].delays).toEqual([{ from: D, to: d(2), orderNo: so.data.order_no }]); // 出荷遅れの見込み（T → T+2）
    const oid = g.data.created[0].id as number;
    await api('POST', `production-orders/${oid}/release`, {}, U.planner);
    // 確定した状態で再計算しても新しい案は出ない
    expect((await plan(D, d(4))).result.cases).toHaveLength(0);
    const r = await runLot(oid, 'new', '48', { pc: 48 });
    expect(r.reg.usable_from).toBe(d(2));
    expect((await api('POST', `floor/orders/${oid}/complete`, undefined, U.floor1)).status).toBe(200);
    // 登録直後（T・T+1）の再計算：ロットは T+2 から使える。新しい案は0件
    await advance(2);
    const p = await plan(d(2), d(6));
    expect(p.result.cases).toHaveLength(0);
    const dm = demandOf(p, so.data.order_no);
    expect(dm.judgeDate).toBe(d(2));
    expect(dm.assigned[0]).toMatchObject({ supplyKind: 'lot', supplyLabel: r.reg.lot_no, day: d(2), qty: 48_000 });
    expect(dm.delayed).toEqual({ from: D, to: d(2) });
    // 使用可能日前のロットは引当の候補にも出ない（在庫一覧の使用可否：業務日付 T+2 では使える）
    const st = (await api('GET', 'stock', undefined, U.admin)).data.rows.find((x: any) => x.lot_no === r.reg.lot_no);
    expect(st).toMatchObject({ usable: true, usable_from: d(2) });
  });

  it('(m)① 継続：D に48個を登録し、D+1 に次の下書きを中止して再計算すると、未完了48個の製造日は D+1（使用可能日 D+3）。需要表は「D+2 → D+3（指示の未完了分）」で、新しい案は0件', async () => {
    const so = await api('POST', 'orders', orderBody('96', d(2)), U.office);
    const oid = await mkOrder('P001', '96');
    const r1 = await runLot(oid, 'new', '48', { pc: 48 });
    expect(lotById(r1.reg.lot_id).usable_from).toBe(d(2));
    await advance(1);
    const s = await start(oid, 'continue');
    expect(s.status).toBe(201);
    await api('POST', `floor/results/${s.data.result_id}/discard`, undefined, U.floor1);
    const p = await plan(d(1), d(5));
    expect(p.result.cases).toHaveLength(0);
    expect(p.result.orderEstimates.find((e: any) => e.orderId === oid)).toMatchObject({ kind: 'fixed', produceDate: d(1), remainingQty: 48_000, counted: true });
    const dm = demandOf(p, so.data.order_no);
    expect(dm.assigned.map((a: any) => [a.supplyKind, a.day, a.qty])).toEqual([['lot', d(2), 48_000], ['order', d(3), 48_000]]);
    expect(dm.delayed).toEqual({ from: d(2), to: d(3) });
  });

  it('(m)② 初回：D に開始した下書きを登録せず D+1 で中止すると予定日超過。P01は製造日 D+1 として96個を D+3 に充て、D+2 には充てない。日付を直して再確定すると D+1 のカードとして開始できる', async () => {
    const so = await api('POST', 'orders', orderBody('96', d(2)), U.office);
    const oid = await mkOrder('P001', '96');
    const rid = (await start(oid)).data.result_id;
    await advance(1);
    await api('POST', `floor/results/${rid}/discard`, undefined, U.floor1);
    const p = await plan(d(1), d(5));
    expect(p.result.orderEstimates.find((e: any) => e.orderId === oid)).toMatchObject({ kind: 'reconfirm', overdue: true, produceDate: d(1) });
    const dm = demandOf(p, so.data.order_no);
    expect(dm.assigned.map((a: any) => [a.supplyKind, a.day, a.qty])).toEqual([['order', d(3), 96_000]]);
    expect(p.result.cases).toHaveLength(0);
    await api('POST', `production-orders/${oid}/unrelease`, undefined, U.planner);
    await api('PUT', `production-orders/${oid}`, { planned_date: d(1) }, U.planner);
    expect((await api('POST', `production-orders/${oid}/release`, {}, U.planner)).data.release_no).toBe(2);
    const board = (await api('GET', `floor/board?line_id=${line('L1').id}`, undefined, U.floor1)).data;
    expect(board.cards[0]).toMatchObject({ order_id: oid, kind: 'today', can_start: true });
  });
});

describe('受入条件5：4.4項8 (i) 新しい指示は旧OK（古い切替確認記録）では開始できない', () => {
  it('確定 → T02でOK → 未開始のまま確定解除 → 計画案を作成：旧指示は取消（記録は残る）、新しい案を確定しても旧OKでは開始できず、記録し直すと開始できる', async () => {
    seedPrev('L1', 'P002', ['wheat', 'egg', 'milk']);
    const cust = db().select().from(schema.customers).where(eq(schema.customers.code, 'C003')).get()!;
    await api('POST', 'orders', { customer_id: cust.id, order_date: D, ship_date: d(2), lines: [{ item_id: item('P001').id, input_value: '96', input_unit_id: unit('pc').id }], confirm: true }, U.office);
    await api('POST', 'plan/generate', { to: d(4) }, U.planner);
    const first = db().select().from(schema.production_orders).all().find((o) => o.item_id === item('P001').id && o.status === 'planned')!;
    await api('POST', `production-orders/${first.id}/release`, {}, U.planner);
    expect((await record(first.id, 'ok')).status).toBe(201);
    await api('POST', `production-orders/${first.id}/unrelease`, undefined, U.planner);
    const g = await api('POST', 'plan/generate', { to: d(4) }, U.planner);
    expect(g.data.replaced).toEqual({ deleted: 0, cancelled: 1 });
    expect(order(first.id).status).toBe('cancelled');
    const fresh = db().select().from(schema.production_orders).all().find((o) => o.item_id === item('P001').id && o.status === 'planned')!;
    expect(fresh.id).not.toBe(first.id);
    expect(fresh.planned_qty).toBe(96_000);
    await api('POST', `production-orders/${fresh.id}/release`, {}, U.planner);
    // 旧OKは参照先の指示が違う → 切替確認がまだ必要で、開始できない
    expect(await info(fresh.id)).toMatchObject({ required: true, state: 'missing', latest_check_id: null });
    const s = await start(fresh.id);
    expect(s.status).toBe(409);
    expect(s.data.details.code).toBe('changeover');
    expect(checks()).toHaveLength(1);
    expect(checks()[0]!.next_production_order_id).toBe(first.id); // 旧記録は残り、参照先も残る（失効の表示はA02：ステップ6）
    // 取消の指示には記録できない・開始できない
    expect((await record(first.id, 'ok')).status).toBe(409);
    expect((await start(first.id)).status).toBe(409);
    expect((await record(fresh.id, 'ok')).status).toBe(201);
    expect((await start(fresh.id)).status).toBe(201);
  });
});

describe('受入条件6：4.4項7 解放した投入の除外', () => {
  it('下書きで投入Xを予約 → Xを保留（投入は released）→ Yに替えて登録すると、実使用量・順方向のたどり先には Y だけが入り、X は consumed に出ない', async () => {
    const oid = await mkOrder('P001', '96');
    const rid = (await start(oid)).data.result_id;
    await api('POST', `floor/results/${rid}/consume`, { proposed: true }, U.floor1);
    const X = t.seed.lotAliases.E1!; // 鶏卵の第1候補（期限 D+9）
    const xRow = db().select().from(schema.production_consumptions).where(and(eq(schema.production_consumptions.production_result_id, rid), eq(schema.production_consumptions.lot_id, X))).get()!;
    expect(xRow.status).toBe('reserved');
    const h = await api('POST', `lots/${X}/hold`, { reason: '外観の不良' }, U.quality);
    expect(h.data.released_reservations).toBeGreaterThanOrEqual(1);
    expect(db().select().from(schema.production_consumptions).where(eq(schema.production_consumptions.id, xRow.id)).get()!.status).toBe('released');
    // 下書きは、鶏卵が未確保に戻っている。確保し直さないと登録できない
    const dt = await detail(rid);
    expect(dt.lines.find((l: any) => l.component.code === 'M004')).toMatchObject({ ok_qty: 0, notices: [expect.stringContaining('保留されました。別のロットを選んでください')] });
    await api('PUT', `floor/results/${rid}`, { good_input: { pc: 96 } }, U.floor1);
    const noEgg = await api('POST', `floor/results/${rid}/register`, undefined, U.floor1);
    expect(noEgg.status).toBe(422);
    expect(noEgg.data.error).toContain('鶏卵');
    const again = await api('POST', `floor/results/${rid}/consume`, { proposed: true }, U.floor1); // 提案：E2（Xは保留中で候補外）
    expect(again.status).toBe(201);
    const y = db().select().from(schema.production_consumptions).where(and(eq(schema.production_consumptions.production_result_id, rid), eq(schema.production_consumptions.status, 'reserved'), eq(schema.production_consumptions.lot_id, t.seed.lotAliases.E2!))).get();
    expect(y).toBeTruthy();
    expect((await api('POST', `floor/results/${rid}/register`, undefined, U.floor1)).status).toBe(201);
    const all = db().select().from(schema.production_consumptions).where(eq(schema.production_consumptions.production_result_id, rid)).all();
    expect(all.filter((c) => c.status === 'consumed').map((c) => c.lot_id)).not.toContain(X);
    expect(all.find((c) => c.id === xRow.id)!.status).toBe('released');
    expect(all.filter((c) => c.status === 'consumed').map((c) => c.lot_id)).toContain(t.seed.lotAliases.E2!);
    // Xの受払は払出しなし、保留中のままの残高に予約も残らない
    expect(db().select().from(schema.inventory_transactions).where(and(eq(schema.inventory_transactions.lot_id, X), eq(schema.inventory_transactions.tx_type, 'consume'))).all()).toHaveLength(0);
    expect(db().select().from(schema.inventory_balances).where(eq(schema.inventory_balances.lot_id, X)).get()).toMatchObject({ qty: 4_000_000, reserved_qty: 0 });
    balanceOk();
  });
});

describe('受入条件7：300個を登録 → 継続で2ロット目を開始して300個を登録 → 後半を290個に訂正 → 2ロット・良品590個・補正1件', () => {
  it('実績とロット番号は同じまま値を書き換え、差額だけを在庫補正（1件）として記録する。訂正は製造責任者だけ', async () => {
    await receive('M007', '2', 'box', d(60));
    const oid = await mkOrder('P001', '600');
    const r1 = await runLot(oid, 'new', '300', { pc: 300 });
    expect(r1.reg.lot_no).toBe('P261227-L1-01');
    // 継続：下書きが残っている間は継続を開始できない。出来高見込みの既定は 計画数量 − 登録済み良品数
    const s = await start(oid, 'continue');
    expect(s.status).toBe(201);
    expect((await start(oid, 'continue')).status).toBe(409);
    expect((await detail(s.data.result_id)).result).toMatchObject({ start_kind: 'continue', expected_qty: 300_000 });
    await api('POST', `floor/results/${s.data.result_id}/discard`, undefined, U.floor1);
    const r2 = await runLot(oid, 'continue', '300', { pc: 300 });
    expect(r2.reg.lot_no).toBe('P261227-L1-02');
    expect(r2.reg.registered_good_qty).toBe(600_000);
    // 訂正：現場は不可、製造責任者のみ。理由は必須
    const body = { reason: '数え直し', good_input: { pc: 290 } };
    expect((await api('POST', `floor/results/${r2.rid}/correct`, body, U.floor1)).status).toBe(403);
    expect((await api('POST', `floor/results/${r2.rid}/correct`, { good_input: { pc: 290 } }, U.manager)).status).toBe(400);
    expect((await api('POST', `floor/results/${r2.rid}/correct`, { reason: 'x', good_input: { pc: 300 } }, U.manager)).data.error).toContain('変更がありません');
    const c = await api('POST', `floor/results/${r2.rid}/correct`, body, U.manager);
    expect(c.status, JSON.stringify(c.data)).toBe(200);
    expect(c.data).toMatchObject({ lot_no: 'P261227-L1-02', good_qty: 290_000, revision_no: 1, stock_corrections: 1 });
    // 2ロットのまま、良品合計590個、在庫補正は −10個の1件だけ。実績・ロット番号は変わらない
    const rs = results(oid).filter((x) => x.status === 'confirmed');
    expect(rs).toHaveLength(2);
    expect(rs.reduce((a, b) => a + b.good_qty, 0)).toBe(590_000);
    expect(rs[1]).toMatchObject({ id: r2.rid, good_qty: 290_000, good_input: { pc: 290 }, revision_no: 1 });
    expect(rs[1]!.finished_at).toBe(rs[1]!.finished_at);
    const lots2 = db().select().from(schema.lots).all().filter((l) => l.origin === 'produced');
    expect(lots2.map((l) => l.lot_no)).toEqual(['P261227-L1-01', 'P261227-L1-02']);
    const corr = db().select().from(schema.inventory_transactions).all().filter((x) => x.tx_type === 'produce_correct');
    expect(corr).toHaveLength(1);
    expect(corr[0]).toMatchObject({ qty: -10_000, lot_id: lotNo('P261227-L1-02').id, ref_type: 'production_results', ref_id: r2.rid });
    expect(db().select().from(schema.inventory_balances).where(eq(schema.inventory_balances.lot_id, lotNo('P261227-L1-02').id)).get()!.qty).toBe(290_000);
    expect(db().select().from(schema.inventory_balances).where(eq(schema.inventory_balances.lot_id, lotNo('P261227-L1-01').id)).get()!.qty).toBe(300_000);
    expect(db().select().from(schema.inventory_transactions).all().filter((x) => x.tx_type === 'produce')).toHaveLength(2); // 受払は書き換えず差額で補正
    // 操作ログ：変更前後と理由
    const log = db().select().from(schema.audit_logs).all().find((x) => x.action === 'correct' && x.entity === 'production_results')!;
    expect(log.reason).toBe('数え直し');
    expect(log.before).toMatchObject({ good_qty: 300_000, revision_no: 0 });
    expect(log.after).toMatchObject({ good_qty: 290_000, revision_no: 1, stock_corrections: 1 });
    balanceOk();
    // 指示を終了する：下書きが残っていなければ完了（登録済み 590個）
    const done = await api('POST', `floor/orders/${oid}/complete`, undefined, U.floor1);
    expect(done.data).toMatchObject({ registered_good_qty: 590_000, results: 2 });
    expect(order(oid).status).toBe('completed');
    expect((await start(oid, 'continue')).status).toBe(409);
    // 画面の登録済み一覧：訂正回数が見える
    expect((await api('GET', `floor/orders/${oid}`, undefined, U.floor1)).data.results.map((x: any) => [x.lot_no, x.good_qty, x.revision_no])).toEqual([['P261227-L1-01', 300_000, 0], ['P261227-L1-02', 290_000, 1]]);
  });

  it('良品数の訂正は、出荷・投入・廃棄済みの数量を下回れない。引当中・投入予約中の数量を下回る場合は、引当を解除してから訂正するよう案内する', async () => {
    const oid = await mkOrder('P001', '300');
    const r1 = await runLot(oid, 'new', '300', { pc: 300 });
    const lot = lotById(r1.reg.lot_id);
    // 廃棄済み 250個 → 290個への訂正は可（前提）、240個への訂正は不可（廃棄済みを下回る）
    const dis = await api('POST', 'stock/operations', { kind: 'dispose', lot_id: lot.id, location_id: db().select().from(schema.inventory_balances).where(eq(schema.inventory_balances.lot_id, lot.id)).get()!.location_id, input_value: '250', input_unit_id: unit('pc').id, reason_category: '破損・汚損' }, U.warehouse);
    expect(dis.status).toBe(201);
    const low = await api('POST', `floor/results/${r1.rid}/correct`, { reason: 't', good_input: { pc: 240 } }, U.manager);
    expect(low.status).toBe(409);
    expect(low.data.error).toContain('出荷・投入・廃棄済みの数量（250）を下回る');
    // 詰め合わせの下書きが残り50個を投入予約している → 残りの50個を下回る訂正（良品 290→ 契約上 250+50=300 未満）は、引当を解除してからの案内
    await advance(2); // 登録したロットの使用可能日は D+2（リードタイム2日：D-29）。D+2 から詰め合わせに投入できる
    addLot('P003', 100, -3, 12, { allergens: ['wheat'] });
    const so = await mkOrder('S001', '10', { unitCode: 'box', date: d(2) });
    const rid = (await start(so)).data.result_id;
    const setLine = (await detail(rid)).lines.find((l: any) => l.component.code === 'P001');
    const hold = await api('POST', `floor/results/${rid}/consume`, { bom_line_id: setLine.bom_line_id, lot_id: lot.id, input_value: '50', input_unit_id: unit('pc').id }, U.floor1);
    expect(hold.status, JSON.stringify(hold.data)).toBe(201);
    const held = await api('POST', `floor/results/${r1.rid}/correct`, { reason: 't', good_input: { pc: 290 } }, U.manager);
    expect(held.status).toBe(409);
    expect(held.data.error).toContain('引当を解除してから訂正');
    // 予約を解放すれば、廃棄済み250個を上回る 290個への訂正は通る
    const cons = db().select().from(schema.production_consumptions).where(and(eq(schema.production_consumptions.production_result_id, rid), eq(schema.production_consumptions.lot_id, lot.id))).get()!;
    await api('DELETE', `floor/results/${rid}/consumptions/${cons.id}`, undefined, U.floor1);
    expect((await api('POST', `floor/results/${r1.rid}/correct`, { reason: 't', good_input: { pc: 290 } }, U.manager)).status).toBe(200);
    balanceOk();
  });
});

describe('受入条件8：期限が変わる投入ロットの差し替え訂正の拒否（D-13）', () => {
  it('D製造の詰め合わせで、期限 D+12 の構成ロットを期限 D+1 のロットへ差し替える訂正は拒否。期限・含有が同じロットへの差し替えは通り、在庫補正が記録される', async () => {
    const X = addLot('P001', 60, -8, 12, { allergens: ['wheat', 'egg'] }); // 期限 D+12
    addLot('P003', 60, -1, 14, { allergens: ['wheat'] });
    const oid = await mkOrder('S001', '10', { unitCode: 'box' });
    const { rid, reg } = await runLot2(oid);
    expect(reg).toMatchObject({ expiry_date: d(12) }); // 構成ロットの最短期限（D-22）
    const lot = lotById(reg.lot_id);
    expect(lot.allergen_ids.slice().sort()).toEqual([allergen('wheat').id, allergen('egg').id].sort());
    const cons = db().select().from(schema.production_consumptions).where(eq(schema.production_consumptions.production_result_id, rid)).all();
    const xRow = cons.find((c) => c.lot_id === X.id)!;
    expect(xRow).toMatchObject({ qty: 60_000, status: 'consumed' });
    const Y = addLot('P001', 60, -19, 1, { allergens: ['wheat', 'egg'] }); // 期限 D+1：使えるが期限が短い
    const bad = await api('POST', `floor/results/${rid}/correct`, { reason: '差し替え', consumptions: [{ id: xRow.id, lot_id: Y.id }] }, U.manager);
    expect(bad.status).toBe(409);
    expect(bad.data.error).toContain('期限・アレルゲンが変わる訂正はできません');
    expect(bad.data.error).toContain('製品ロットを保留し');
    // 含有が変わる差し替え（乳を含む同じ期限のロット）も拒否
    const M = addLot('P001', 60, -8, 12, { allergens: ['wheat', 'egg', 'milk'] });
    expect((await api('POST', `floor/results/${rid}/correct`, { reason: '差し替え', consumptions: [{ id: xRow.id, lot_id: M.id }] }, U.manager)).data.error).toContain('期限・アレルゲンが変わる訂正はできません');
    // 何も変わっていない：投入・在庫・実績は元のまま
    expect(db().select().from(schema.production_consumptions).where(eq(schema.production_consumptions.id, xRow.id)).get()!.lot_id).toBe(X.id);
    expect(db().select().from(schema.inventory_transactions).all().filter((x) => x.tx_type === 'consume_correct')).toHaveLength(0);
    expect(results(oid)[0]!.revision_no).toBe(0);
    // 期限・含有が同じロットへの差し替えは通る：払出し元の戻し（＋）と差し替え先の払出し（−）の2件
    const Z = addLot('P001', 60, -7, 12, { allergens: ['wheat', 'egg'] });
    const ok = await api('POST', `floor/results/${rid}/correct`, { reason: '現物の取り違え', consumptions: [{ id: xRow.id, lot_id: Z.id }] }, U.manager);
    expect(ok.status, JSON.stringify(ok.data)).toBe(200);
    expect(ok.data.stock_corrections).toBe(2);
    expect(db().select().from(schema.production_consumptions).where(eq(schema.production_consumptions.id, xRow.id)).get()!.lot_id).toBe(Z.id);
    expect(lotById(reg.lot_id)).toMatchObject({ expiry_date: d(12) }); // 製品ロットの期限・含有は変わらない
    expect(db().select().from(schema.inventory_balances).where(eq(schema.inventory_balances.lot_id, X.id)).get()!.qty).toBe(60_000);
    expect(db().select().from(schema.inventory_balances).where(eq(schema.inventory_balances.lot_id, Z.id)).get()!.qty).toBe(0);
    balanceOk();
  });

  async function runLot2(oid: number) {
    const s = await start(oid);
    expect(s.status).toBe(201);
    const rid = s.data.result_id as number;
    const c = await api('POST', `floor/results/${rid}/consume`, { proposed: true }, U.floor1);
    expect(c.status, JSON.stringify(c.data)).toBe(201);
    await api('PUT', `floor/results/${rid}`, { good_input: { box: 10 } }, U.floor1);
    const reg = await api('POST', `floor/results/${rid}/register`, undefined, U.floor1);
    expect(reg.status, JSON.stringify(reg.data)).toBe(201);
    return { rid, reg: reg.data };
  }
});

describe('権限・入力検査・ロット作成の申し送り', () => {
  it('開始・投入・登録・終了・切替確認は現場（と製造責任者・管理者）。訂正は製造責任者だけ。ログインなしは401', async () => {
    const oid = await mkOrder('P001', '48');
    expect((await t.req('GET', '/api/floor/board', {})).status).toBe(401);
    expect((await api('GET', 'floor/board', undefined, U.shipping)).status).toBe(200); // 閲覧は誰でも
    for (const u of [U.office, U.planner, U.warehouse, U.quality, U.shipping]) expect((await start(oid, 'new', u)).status, `user ${u}`).toBe(403);
    expect((await record(oid, 'ok', {}, U.warehouse)).status).toBe(403);
    const s = await start(oid, 'new', U.manager); // 製造責任者は T03 を操作できる
    expect(s.status).toBe(201);
    expect((await api('POST', `floor/orders/${oid}/complete`, undefined, U.planner)).status).toBe(403);
    expect((await api('POST', `floor/results/${s.data.result_id}/discard`, undefined, U.quality)).status).toBe(403);
  });

  it('出来高の入力は個数の品目で端数になる入力を拒否（D-09）。出来高見込みは0より大きい値', async () => {
    const oid = await mkOrder('P001', '48');
    const rid = (await start(oid)).data.result_id;
    expect((await api('PUT', `floor/results/${rid}`, { good_input: { box: 0.25 } }, U.floor1)).status).toBe(422); // 1.5個
    expect((await api('PUT', `floor/results/${rid}`, { good_input: { nope: 1 } }, U.floor1)).status).toBe(422);
    expect((await api('PUT', `floor/results/${rid}`, { good_input: { box: 0.5 }, defect_input: { pc: 1 } }, U.floor1)).status).toBe(200); // 0.5箱＝3個
    expect((await detail(rid)).result).toMatchObject({ good_qty: 3_000, defect_qty: 1_000 });
    expect((await api('PUT', `floor/results/${rid}`, { expected_value: '0', expected_unit_id: unit('pc').id }, U.floor1)).status).toBe(400);
  });
});
