// ステップ6：A01 計画実績差異（設計書 3.9、D-28、5.2 段階7の例：計画624個に対し良品606個＝−18個・−3%）。
// 標準使用量の手計算：栗あんまんじゅう第2版の鶏卵は 600個あたり 6kg。製造数（良品＋不良）618個なら 6000g × 618 ÷ 600 = 6180g。
import { describe, it, expect, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { addDays } from '@koume/domain';
import { schema } from '@koume/db';
import { setup, U } from './helpers';

let t: ReturnType<typeof setup>;
let api: (method: string, url: string, json?: unknown, user?: number) => Promise<{ status: number; data: any }>;
const D = '2026-12-27';
const d = (k: number) => addDays(D, k);
beforeEach(async () => {
  t = setup(D); api = (method, url, json, user = U.admin) => t.req(method, '/api/' + url, { user, json });
  // 600個を超える製造でも原材料が足りるよう、栗甘露煮・鶏卵を追加で受け入れる（シードは栗甘露煮 5kg）
  const sup = db().select().from(schema.suppliers).all()[0]!;
  const r = await api('POST', 'receipts', { received_on: D, supplier_id: sup.id, lines: [
    { item_id: item('M007').id, input_value: '6', input_unit_id: unit('box').id, expiry_date: d(60) },
    { item_id: item('M004').id, input_value: '20', input_unit_id: unit('kg').id, expiry_date: d(9) },
  ] }, U.warehouse);
  expect(r.status, JSON.stringify(r.data)).toBe(201);
});

const db = () => t.handle.db;
const item = (code: string) => db().select().from(schema.items).where(eq(schema.items.code, code)).get()!;
const unit = (code: string) => db().select().from(schema.units).where(eq(schema.units.code, code)).get()!;
const a01 = async (qs = '') => { const r = await api('GET', `a01/variance${qs ? '?' + qs : ''}`, undefined, U.manager); expect(r.status, JSON.stringify(r.data)).toBe(200); return r.data; };

async function mkOrder(code: string, qty: string, extra: Record<string, unknown> = {}) {
  const r = await api('POST', 'production-orders', { item_id: item(code).id, planned_date: D, planned_qty_value: qty, planned_qty_unit_id: unit('pc').id, ...extra }, U.planner);
  expect(r.status, JSON.stringify(r.data)).toBe(201);
  expect((await api('POST', `production-orders/${r.data.id}/release`, {}, U.planner)).status).toBe(200);
  return r.data.id as number;
}
async function runLot(oid: number, expectedPc: string, good: Record<string, number>, defect?: { counts: Record<string, number>; reason: string }, kind: 'new' | 'continue' = 'new') {
  const rid = (await api('POST', `floor/orders/${oid}/start`, { kind }, U.floor1)).data.result_id as number;
  await api('PUT', `floor/results/${rid}`, { expected_value: expectedPc, expected_unit_id: unit('pc').id }, U.floor1);
  expect((await api('POST', `floor/results/${rid}/consume`, { proposed: true }, U.floor1)).status).toBe(201);
  await api('PUT', `floor/results/${rid}`, { good_input: good, ...(defect ? { defect_input: defect.counts, defect_reason: defect.reason } : {}) }, U.floor1);
  const reg = await api('POST', `floor/results/${rid}/register`, undefined, U.floor1);
  expect(reg.status, JSON.stringify(reg.data)).toBe(201);
  return rid;
}

describe('A01：計画 vs 実績（D-28）', () => {
  it('計画624個に対し良品606個（不良12個）：差−18個・−3%（端数のまま比較なので閾値±5%は超えない）、良品率98.1%、不良理由、計画日と実施日', async () => {
    const oid = await mkOrder('P001', '624');
    await runLot(oid, '618', { pc: 606 }, { counts: { pc: 12 }, reason: '焼きムラ' });
    const r = await a01(`from=${D}&to=${D}`);
    expect(r.threshold_permille).toBe(50);
    expect(r.orders).toHaveLength(1);
    expect(r.orders[0]).toMatchObject({
      order_id: oid, planned_qty: 624_000, original_planned_qty: null, good_qty: 606_000, defect_qty: 12_000, diff: -18_000, diff_percent: -3, exceeds: false,
      yield_text: '98.1%', defect_reasons: ['焼きムラ'], planned_date: D, actual_date: D, date_differs: false, unit_name: '個', in_progress: true, result_count: 1,
    });
    expect(r.orders[0].planned_minutes).toBeNull();
    expect(r.orders[0].actual_minutes).toBeNull(); // 計画時間が未設定なら時間は比較対象外
    expect(r.totals).toEqual({ orders: 1, exceeding: 0 });
  });

  it('標準使用量 vs 実使用量：標準は実績×配合明細ごとに一度だけ（製造数 良品＋不良 × 配合量 ÷ 基準出来高）。複数ロットに分けた投入も合計', async () => {
    const oid = await mkOrder('P001', '624');
    await runLot(oid, '618', { pc: 606 }, { counts: { pc: 12 }, reason: '焼きムラ' });
    const r = await a01();
    const egg = r.orders[0].materials.find((m: any) => m.item_name === '鶏卵');
    // 6kg/600個 × 618個 = 6.18kg（g×1000）。提案どおりの投入は予定使用量（出来高見込み618個）ちょうど
    expect(egg).toMatchObject({ standard_qty: 6_180_000, unit_name: 'g' });
    expect(egg.actual_qty).toBe(6_180_000);
    expect(egg).toMatchObject({ diff: 0, diff_percent: 0, exceeds: false });
    const kuri = r.orders[0].materials.find((m: any) => m.item_name === '栗甘露煮');
    expect(kuri.standard_qty).toBe(9_270); // 9kg/600個 × 618 = 9.27kg
    expect(r.materials.find((m: any) => m.item_name === '鶏卵')).toMatchObject({ standard_qty: 6_180_000, actual_qty: 6_180_000, orders: 1 });
  });

  it('実使用量が標準より多いと差・率を出し、閾値を超えれば強調。保留で解放した投入（released）は実使用量に入れない（D-28）', async () => {
    const oid = await mkOrder('P001', '600');
    const rid = (await api('POST', `floor/orders/${oid}/start`, { kind: 'new' }, U.floor1)).data.result_id as number;
    await api('PUT', `floor/results/${rid}`, { expected_value: '600', expected_unit_id: unit('pc').id }, U.floor1);
    expect((await api('POST', `floor/results/${rid}/consume`, { proposed: true }, U.floor1)).status).toBe(201);
    // 小麦粉の投入を 10% 多くする（予定の 30kg → 33kg）
    const flourLine = db().select().from(schema.bom_lines).all().find((l) => l.component_item_id === item('M001').id && l.bom_version_id === db().select().from(schema.production_orders).where(eq(schema.production_orders.id, oid)).get()!.bom_version_id)!;
    const c = db().select().from(schema.production_consumptions).all().find((x) => x.production_result_id === rid && x.bom_line_id === flourLine.id)!;
    db().update(schema.production_consumptions).set({ qty: Math.round(c.qty * 1.1) }).where(eq(schema.production_consumptions.id, c.id)).run();
    db().update(schema.inventory_balances).set({ reserved_qty: db().select().from(schema.inventory_balances).where(eq(schema.inventory_balances.lot_id, c.lot_id)).get()!.reserved_qty + Math.round(c.qty * 0.1) }).where(eq(schema.inventory_balances.lot_id, c.lot_id)).run();
    await api('PUT', `floor/results/${rid}`, { good_input: { pc: 600 } }, U.floor1);
    const reg = await api('POST', `floor/results/${rid}/register`, undefined, U.floor1);
    expect(reg.status, JSON.stringify(reg.data)).toBe(201);
    // 解放済みの投入が混ざっていても数えない
    db().insert(schema.production_consumptions).values({ production_result_id: rid, bom_line_id: flourLine.id, lot_id: c.lot_id, location_id: c.location_id, qty: 5_000_000, status: 'released' }).run();
    const r = await a01();
    const flour = r.orders[0].materials.find((m: any) => m.item_name === '小麦粉');
    expect(flour.standard_qty).toBe(30_000_000);
    expect(flour.actual_qty).toBe(33_000_000);
    expect(flour).toMatchObject({ diff: 3_000_000, diff_percent: 10, exceeds: true });
    expect(r.orders[0].material_exceeds).toBe(true);
    expect(r.orders[0].exceeds).toBe(false); // 数量の差異とは別
  });

  it('良品率の目標（品目に設定がある場合のみ）、確定後の数量変更は当初値を併記、計画時間と実作業時間', async () => {
    db().update(schema.items).set({ target_yield_permille: 990 }).where(eq(schema.items.id, item('P001').id)).run();
    const oid = await mkOrder('P001', '600');
    db().update(schema.production_orders).set({ planned_minutes: 60 }).where(eq(schema.production_orders.id, oid)).run();
    // 確定後に数量を変更（確定解除せずに変更できる範囲：理由つき）
    const ch = await api('PUT', `production-orders/${oid}`, { planned_qty_value: '624', planned_qty_unit_id: unit('pc').id, reason: '追加注文' }, U.planner);
    expect(ch.status, JSON.stringify(ch.data)).toBe(200);
    await runLot(oid, '618', { pc: 606 }, { counts: { pc: 12 }, reason: '焼きムラ' });
    // 実作業時間：開始〜登録（実時刻）。テストでは一瞬なので、開始時刻を90分前にずらして確かめる
    const row = db().select().from(schema.production_results).all()[0]!;
    const fin = Date.parse(row.finished_at!);
    db().update(schema.production_results).set({ started_at: new Date(fin - 90 * 60_000).toISOString() }).where(eq(schema.production_results.id, row.id)).run();
    const r = await a01();
    expect(r.orders[0]).toMatchObject({ planned_qty: 624_000, original_planned_qty: 600_000, below_target: true, target_yield_permille: 990, planned_minutes: 60, actual_minutes: 90, minutes_diff: 30, minutes_percent: 50, minutes_exceeds: true });
    // 目標が未設定なら比較対象外
    db().update(schema.items).set({ target_yield_permille: null }).where(eq(schema.items.id, item('P001').id)).run();
    expect((await a01()).orders[0].below_target).toBe(false);
  });

  it('300個＋300個→訂正290個：2ロット・良品590個で1指示として合計（標準使用量は実績ごとに1回、重複しない）', async () => {
    const oid = await mkOrder('P001', '600');
    const r1 = await runLot(oid, '300', { pc: 300 });
    const r2 = await runLot(oid, '300', { pc: 300 }, undefined, 'continue');
    expect((await api('POST', `floor/results/${r2}/correct`, { reason: '数え直し', good_input: { pc: 290 } }, U.manager)).status).toBe(200);
    expect(r1).not.toBe(r2);
    const r = await a01();
    expect(r.orders).toHaveLength(1);
    expect(r.orders[0]).toMatchObject({ result_count: 2, good_qty: 590_000, diff: -10_000, diff_percent: -2, revised: true });
    // 標準：(300×6000/600) + (290×6000/600) = 3000 + 2900 = 5900g。実使用は 300個分 3000g ＋ 300個分（訂正後は290個分に相当）
    const egg = r.orders[0].materials.find((m: any) => m.item_name === '鶏卵');
    expect(egg.standard_qty).toBe(5_900_000);
    expect(egg.actual_qty).toBeGreaterThan(0);
  });

  it('下書き・取消の指示は含めない。絞り込み（期間は実施日、ライン、品目）と集計（日別・品目別・ライン別）', async () => {
    const o1 = await mkOrder('P001', '48');
    await runLot(o1, '48', { pc: 48 });
    const o2 = await mkOrder('P003', '48');
    const draft = (await api('POST', `floor/orders/${o2}/start`, { kind: 'new' }, U.floor1)).data.result_id; // 下書きだけ
    expect(draft).toBeGreaterThan(0);
    const r = await a01();
    expect(r.orders.map((o: any) => o.item_name)).toEqual(['栗あんまんじゅう']); // 下書きだけの指示は出ない
    expect(r.by_item.map((g: any) => [g.label, g.good_qty, g.planned_qty])).toEqual([['栗あんまんじゅう', 48_000, 48_000]]);
    expect(r.by_date.map((g: any) => [g.key, g.unit_name, g.good_qty])).toEqual([[D, '個', 48_000]]);
    expect(r.by_line).toHaveLength(1);
    expect((await a01(`from=${d(1)}`)).orders).toHaveLength(0);
    expect((await a01(`to=${d(-1)}`)).orders).toHaveLength(0);
    expect((await a01(`item_id=${item('P003').id}`)).orders).toHaveLength(0);
    const lineL1 = db().select().from(schema.production_lines).where(eq(schema.production_lines.code, 'L1')).get()!;
    expect((await a01(`line_id=${lineL1.id}`)).orders).toHaveLength(1);
    expect((await a01(`line_id=${lineL1.id + 100}`)).orders).toHaveLength(0);
  });

  it('日別・品目別の集計は単位の違う品目を足さない（個・箱を別の行にする）', async () => {
    const o1 = await mkOrder('P001', '48');
    await runLot(o1, '48', { pc: 48 });
    // 詰め合わせ（箱）。構成ロットを直接用意する
    for (const [code, off] of [['P001', -8], ['P003', -1]] as const) {
      const it = item(code);
      const lot = db().insert(schema.lots).values({ lot_no: `Z-${code}`, item_id: it.id, origin: 'opening', opening_source_key: `T6V-${code}`, made_on: d(off), expiry_type: 'best_before', expiry_date: d(14), usable_from: d(off), expiry_confirmed: true,
        allergen_ids: [], allergens_confirmed: true, allergens_confirmed_by: U.admin, allergens_confirmed_at: `${D}T08:00:00+09:00` }).returning().get();
      db().insert(schema.inventory_balances).values({ lot_id: lot.id, location_id: it.default_location_id!, qty: 60_000 }).run();
      db().insert(schema.inventory_transactions).values({ occurred_at: `${D}T08:00:00+09:00`, tx_type: 'opening', lot_id: lot.id, location_id: it.default_location_id!, qty: 60_000 }).run();
    }
    const so = (await api('POST', 'production-orders', { item_id: item('S001').id, planned_date: D, planned_qty_value: '10', planned_qty_unit_id: unit('box').id }, U.planner)).data.id;
    await api('POST', `production-orders/${so}/release`, {}, U.planner);
    const rid = (await api('POST', `floor/orders/${so}/start`, { kind: 'new' }, U.floor1)).data.result_id;
    expect((await api('POST', `floor/results/${rid}/consume`, { proposed: true }, U.floor1)).status).toBe(201);
    await api('PUT', `floor/results/${rid}`, { good_input: { box: 10 } }, U.floor1);
    expect((await api('POST', `floor/results/${rid}/register`, undefined, U.floor1)).status).toBe(201);
    const r = await a01();
    expect(r.by_date.map((g: any) => [g.unit_name, g.good_qty])).toEqual(expect.arrayContaining([['個', 48_000], ['箱', 10_000]]));
    expect(r.by_date).toHaveLength(2);
  });
});

describe('A01：受注数 vs 出荷数（欠品）と実績詳細', () => {
  it('期間内に出荷日がある受注明細の受注数・出荷数・未出荷。出荷日を過ぎた未出荷は欠品', async () => {
    const mk = async (customer: string, n: number, shipOff: number) => {
      const c = db().select().from(schema.customers).where(eq(schema.customers.code, customer)).get()!;
      const r = await api('POST', 'orders', { customer_id: c.id, order_date: d(-3), ship_date: d(shipOff), note: '', confirm: true, lines: [{ item_id: item('P001').id, input_value: String(n), input_unit_id: unit('pc').id }] }, U.office);
      expect(r.status, JSON.stringify(r.data)).toBe(201);
    };
    await mk('C003', 100, -1); // 出荷日を過ぎて未出荷（欠品）
    await mk('C003', 50, 2); // これから出荷
    const r = await a01();
    expect(r.shipments).toEqual([{ item_id: item('P001').id, item_name: '栗あんまんじゅう', unit_name: '個', ordered_qty: 150_000, shipped_qty: 0, overdue_unshipped_qty: 100_000, open_qty: 50_000 }]);
    expect((await a01(`from=${D}&to=${d(3)}`)).shipments[0]).toMatchObject({ ordered_qty: 50_000, overdue_unshipped_qty: 0, open_qty: 50_000 });
  });

  it('指示の実績詳細：実績ごとの時刻・良品・不良・投入ロット。存在しない指示は404、不正な期間は400、ログインなしは401', async () => {
    const oid = await mkOrder('P001', '48');
    await runLot(oid, '48', { pc: 48 });
    const det = await api('GET', `a01/orders/${oid}`, undefined, U.manager);
    expect(det.status).toBe(200);
    expect(det.data.results).toHaveLength(1);
    expect(det.data.results[0]).toMatchObject({ good_qty: 48_000, revision_no: 0 });
    expect(det.data.results[0].consumptions.length).toBeGreaterThan(0);
    expect((await api('GET', 'a01/orders/99999', undefined, U.manager)).status).toBe(404);
    expect((await api('GET', 'a01/variance?from=2026-02-30', undefined, U.manager)).status).toBe(400);
    expect((await api('GET', `a01/variance?from=${d(2)}&to=${D}`, undefined, U.manager)).status).toBe(400);
    expect((await t.req('GET', '/api/a01/variance', {})).status).toBe(401);
  });
});

it('独立検証 A01 時間差異も丸める前に閾値比較。10分に対し9分29秒は−5.17%で閾値超え', async () => {
  const oid = await mkOrder('P001', '48', { planned_minutes: 10 });
  const rid = await runLot(oid, '48', { pc: 48 });
  db().update(schema.production_results).set({ started_at: D + 'T09:00:00+09:00', finished_at: D + 'T09:09:29+09:00' }).where(eq(schema.production_results.id, rid)).run();
  expect((await a01()).orders[0]).toMatchObject({ minutes_percent: -5, minutes_exceeds: true });
  db().update(schema.production_results).set({ finished_at: D + 'T09:09:30+09:00' }).where(eq(schema.production_results.id, rid)).run();
  expect((await a01()).orders[0]).toMatchObject({ minutes_percent: -5, minutes_exceeds: false });
});
