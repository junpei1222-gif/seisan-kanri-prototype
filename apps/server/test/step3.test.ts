// ステップ3：受注と生産計画（O01・O02・P01・P02）のAPIと、指示確定・確定解除・案の置き換え（D-07・D-30）。
// 計画の計算そのもの（4.4項8 の計算例 (a)〜(p)）は packages/domain/test/plan.test.ts。ここはDBと画面APIとの結合を確かめる。
import { describe, it, expect, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { addDays } from '@koume/domain';
import { schema } from '@koume/db';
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
const cust = (code: string) => db().select().from(schema.customers).where(eq(schema.customers.code, code)).get()!;
const allergen = (code: string) => db().select().from(schema.allergens).where(eq(schema.allergens.code, code)).get()!;
const line = (code: string) => db().select().from(schema.production_lines).where(eq(schema.production_lines.code, code)).get()!;
const orderRows = () => db().select().from(schema.production_orders).all();
const planned = () => orderRows().filter((o) => o.status === 'planned');

/** 製品ロットを直接用意する（製造はステップ4。ここでは計画・受注の入力データ） */
function addLot(code: string, units: number, madeOff: number, expiryOff: number | null, o: { usableOff?: number; allergens?: string[]; resultId?: number | null } = {}) {
  const it = item(code);
  const n = db().select().from(schema.lots).all().length + 1;
  const lot = db().insert(schema.lots).values({
    lot_no: `P${String(n).padStart(3, '0')}-T`, item_id: it.id, origin: o.resultId ? 'produced' : 'opening', production_result_id: o.resultId ?? null,
    opening_source_key: o.resultId ? null : `T-${n}`, made_on: d(madeOff), expiry_type: 'best_before',
    expiry_date: expiryOff === null ? null : d(expiryOff), usable_from: d(o.usableOff ?? madeOff), expiry_confirmed: true,
    allergen_ids: (o.allergens ?? []).map((a) => allergen(a).id), allergens_confirmed: true, allergens_confirmed_by: U.admin, allergens_confirmed_at: `${D}T08:00:00+09:00`,
  }).returning().get();
  db().insert(schema.inventory_balances).values({ lot_id: lot.id, location_id: it.default_location_id!, qty: units * 1000 }).run();
  return lot;
}

/** 5.1：L旧（D−8 製造、期限 D+12、残60個）と L前（D−3 製造、期限 D+17、残120個）。サブレ（D−1 製造、乳を含む）が焼成ライン1で最後に登録された製品ロット */
function seedStage1Stock() {
  addLot('P001', 60, -8, 12, { allergens: ['wheat', 'egg'] });
  addLot('P001', 120, -3, 17, { allergens: ['wheat', 'egg'] });
  const sub = item('P002');
  const po = db().insert(schema.production_orders).values({
    order_no: 'PO-90001', item_id: sub.id, bom_version_id: null, production_line_id: line('L1').id, planned_date: d(-1), planned_qty: 300_000, status: 'completed', release_no: 1,
  }).returning().get();
  const pr = db().insert(schema.production_results).values({
    production_order_id: po.id, status: 'confirmed', business_date: d(-1), started_at: `${d(-1)}T09:00:00+09:00`, finished_at: `${d(-1)}T15:00:00+09:00`, good_qty: 300_000,
  }).returning().get();
  addLot('P002', 300, -1, 59, { usableOff: 1, allergens: ['wheat', 'egg', 'milk'], resultId: pr.id });
}

const orderBody = (customer: string, lines: Record<string, unknown>[], extra: Record<string, unknown> = {}) =>
  ({ customer_id: cust(customer).id, order_date: D, ship_date: d(2), lines, confirm: true, ...extra });
const oline = (code: string, value: string, unitCode: string) => ({ item_id: item(code).id, input_value: value, input_unit_id: unit(unitCode).id });

describe('O02 受注入力', () => {
  it('A社 栗あんまんじゅう 10ケース（出荷日 D+2）を確定：720個に換算、受注番号・入力値・操作ログが残り、事務だけが登録できる', async () => {
    const r = await api('POST', 'orders', orderBody('C001', [oline('P001', '10', 'case')]), U.office);
    expect(r.status).toBe(201);
    expect(r.data).toMatchObject({ order_no: 'SO261227-001', status: 'confirmed', ship_date: d(2), customer_name: '架空の土産卸A社' });
    expect(r.data.lines[0]).toMatchObject({ qty: 720_000, input_qty: 10_000, input_unit_id: unit('case').id, status: 'open', allocation_state: 'none' });
    expect(db().select().from(schema.audit_logs).all().some((x) => x.entity === 'sales_orders' && x.action === 'confirm')).toBe(true);
    // 2件目の番号
    const r2 = await api('POST', 'orders', orderBody('C003', [oline('P003', '5', 'box')]), U.office);
    expect(r2.data.order_no).toBe('SO261227-002');
    // 計画担当は受注を登録できない（権限）
    expect((await api('POST', 'orders', orderBody('C003', [oline('P003', '5', 'box')]), U.planner)).status).toBe(403);
  });

  it('混合単位（8ケース＋5箱＝606個）。個数品目の端数と概算でない換算の誤りは拒否する', async () => {
    const mixed = await api('POST', 'orders', orderBody('C003', [{ item_id: item('P001').id, parts: [{ unit_id: unit('case').id, value: '8' }, { unit_id: unit('box').id, value: '5' }] }]), U.office);
    expect(mixed.status).toBe(201);
    expect(mixed.data.lines[0].qty).toBe(606_000);
    expect(mixed.data.lines[0].input_breakdown).toEqual({ case: 8, box: 5 });
    const frac = await api('POST', 'orders', orderBody('C003', [oline('P001', '0.01', 'case')]), U.office);
    expect(frac.status).toBe(422);
    expect(frac.data.error).toContain('整数個');
    // 原材料は受注できない／同じ品目の重複行は不可／数量0は不可
    expect((await api('POST', 'orders', orderBody('C003', [oline('M001', '1', 'kg')]), U.office)).status).toBe(422);
    expect((await api('POST', 'orders', orderBody('C003', [oline('P001', '1', 'box'), oline('P001', '2', 'box')]), U.office)).status).toBe(422);
    expect((await api('POST', 'orders', orderBody('C003', [oline('P001', '1', 'box')], { ship_date: d(-3) }), U.office)).status).toBe(422); // 出荷日は受注日以降
  });

  it('この得意先に判定日時点で出せる未引当在庫（A社：L前120個のみ、L旧60個は条件外）と計画数量を数量欄の横に出す（5.2 段階1）', async () => {
    seedStage1Stock();
    const a = (await api('GET', `orders/availability?customer_id=${cust('C001').id}&item_id=${item('P001').id}&ship_date=${d(2)}`, undefined, U.office)).data;
    expect(a).toMatchObject({ judge_date: d(2), usable_qty: 120_000, total_free_qty: 180_000, excluded_qty: 60_000, planned_qty: 0 });
    expect(a.excluded_reasons[0].reason).toContain('納品期限');
    // 直営店（ルールなし）は両方出せる。出荷日を過ぎた受注は業務日付で判定
    const e = (await api('GET', `orders/availability?customer_id=${cust('C003').id}&item_id=${item('P001').id}&ship_date=${d(-5)}`, undefined, U.office)).data;
    expect(e).toMatchObject({ judge_date: D, usable_qty: 180_000 });
  });

  it('下書き保存 → 変更 → 確定 → 取消（理由必須）。出荷日を過ぎた未出荷の受注は一覧に印が付き、判定日は業務日付', async () => {
    const dr = await api('POST', 'orders', orderBody('C003', [oline('P001', '2', 'box')], { confirm: false }), U.office);
    expect(dr.data.status).toBe('draft');
    const id = dr.data.id;
    expect((await api('POST', `orders/${id}/confirm`, undefined, U.planner)).status).toBe(403);
    const upd = await api('PUT', `orders/${id}`, orderBody('C003', [oline('P001', '3', 'box'), oline('P003', '1', 'box')], { confirm: false }), U.office);
    expect(upd.status).toBe(200);
    expect(upd.data.lines.map((l: any) => l.qty)).toEqual([18_000, 8_000]);
    expect((await api('POST', `orders/${id}/confirm`, undefined, U.office)).data.status).toBe('confirmed');
    expect((await api('POST', `orders/${id}/cancel`, { reason: '' }, U.office)).status).toBe(400);
    const c = await api('POST', `orders/${id}/cancel`, { reason: '得意先の都合' }, U.office);
    expect(c.data).toMatchObject({ status: 'cancelled' });
    expect(c.data.lines.every((l: any) => l.status === 'cancelled')).toBe(true);
    expect((await api('POST', `orders/${id}/cancel`, { reason: 'x' }, U.office)).status).toBe(409);
    // 出荷日を過ぎた受注
    const late = await api('POST', 'orders', { ...orderBody('C003', [oline('P001', '1', 'box')], { ship_date: d(-1), order_date: d(-3) }) }, U.office);
    const list = (await api('GET', 'orders', undefined, U.office)).data;
    const row = list.find((x: any) => x.id === late.data.id);
    expect(row).toMatchObject({ overdue: true, judge_date: D, ship_date: d(-1) });
    expect(list.find((x: any) => x.id === id)).toMatchObject({ status: 'cancelled', overdue: false });
    expect((await api('GET', `orders?status=cancelled`, undefined, U.office)).data.map((x: any) => x.id)).toEqual([id]);
  });

  it('引当済みの明細がある受注は変更・取消できない（引当を解除してから）', async () => {
    const r = await api('POST', 'orders', orderBody('C003', [oline('P001', '2', 'box')]), U.office);
    const ol = r.data.lines[0];
    seedStage1Stock();
    const lot = db().select().from(schema.lots).all().find((l) => l.item_id === item('P001').id)!;
    const sh = db().insert(schema.shipments).values({ shipment_no: 'SH-1', sales_order_id: r.data.id, ship_date: d(2), status: 'allocated' }).returning().get();
    db().insert(schema.shipment_lines).values({ shipment_id: sh.id, sales_order_line_id: ol.id, lot_id: lot.id, location_id: item('P001').default_location_id!, qty: 12_000, status: 'allocated' }).run();
    expect((await api('PUT', `orders/${r.data.id}`, orderBody('C003', [oline('P001', '3', 'box')]), U.office)).status).toBe(409);
    expect((await api('POST', `orders/${r.data.id}/cancel`, { reason: 'x' }, U.office)).status).toBe(409);
    const det = (await api('GET', `orders/${r.data.id}`, undefined, U.office)).data;
    expect(det.lines[0]).toMatchObject({ allocated_qty: 12_000, allocation_state: 'full' });
    expect(det.editable).toBe(false);
  });
});

/** 5.2 段階1〜2：A社の受注（10ケース、D+2）を確定して、計画案を作る */
async function stage2() {
  seedStage1Stock();
  await api('POST', 'orders', orderBody('C001', [oline('P001', '10', 'case')]), U.office);
  const g = await api('POST', 'plan/generate', { to: d(2) }, U.planner);
  return g;
}

describe('P01 計画案の作成（5.2 段階2）', () => {
  it('不足600個 → 48個刻みで624個、製造予定日 D（遅れ表示なし）、焼成ライン1、第2版。2回続けても案は1件・624個のまま', async () => {
    const g = await stage2();
    expect(g.status).toBe(201);
    expect(g.data.created).toHaveLength(1);
    expect(planned()).toHaveLength(1);
    const o = planned()[0]!;
    expect(o).toMatchObject({ item_id: item('P001').id, planned_date: D, planned_qty: 624_000, production_line_id: line('L1').id, status: 'planned', is_locked: false, release_no: 0, order_no: 'PO-90002' });
    const v2 = db().select().from(schema.bom_versions).where(eq(schema.bom_versions.id, o.bom_version_id!)).get()!;
    expect(v2.version_no).toBe(2);
    const again = await api('POST', 'plan/generate', { to: d(2) }, U.planner);
    expect(again.data.replaced).toEqual({ deleted: 1, cancelled: 0 });
    expect(planned()).toHaveLength(1);
    expect(planned()[0]!.planned_qty).toBe(624_000);
    expect(orderRows()).toHaveLength(2); // サブレの実績用の指示1件＋案1件
  });

  it('ボード：先頭カードに「サブレ → 栗あんまんじゅう」の切替警告（除去対象＝乳）、含有は小麦・卵。計算結果に不足と条件外の在庫（L旧）が出る', async () => {
    await stage2();
    const p = (await api('GET', `plan?from=${D}&to=${d(2)}`, undefined, U.planner)).data;
    const card = p.cards.find((c: any) => c.status === 'planned');
    expect(card).toMatchObject({ item_code: 'P001', version_no: 2, planned_qty: 624_000, is_locked: false });
    expect(card.changeover).toMatchObject({ required: true, removed_names: ['乳'], first_of_line: true });
    expect(card.changeover.prev_label).toContain('ミルクサブレ');
    expect(card.allergens.names.sort()).toEqual(['卵', '小麦'].sort());
    expect(p.daily_changeovers[D]).toBe(1);
    // 同じ入力の計算結果：計画案の数量は保存した案と同じ。受注の需要に L旧 が条件外として出る
    const dem = p.result.items.find((i: any) => i.itemId === item('P001').id).demands[0];
    expect(dem).toMatchObject({ qty: 720_000, satisfiedQty: 720_000 });
    expect(dem.rejected[0]).toMatchObject({ why: 'delivery', qty: 60_000 });
    expect(p.result.cases[0]).toMatchObject({ plannedDate: D, qty: 624_000 });
  });

  it('計画担当だけが作成・確定できる。対象期間が業務日付より前なら拒否', async () => {
    await api('POST', 'orders', orderBody('C001', [oline('P001', '10', 'case')]), U.office);
    expect((await api('POST', 'plan/generate', { to: d(2) }, U.office)).status).toBe(403);
    expect((await api('POST', 'plan/generate', { to: d(-1) }, U.planner)).status).toBe(422);
  });

  it('詰め合わせの受注10箱（出荷日 D+2）：構成品（栗あんまん・黒糖まんじゅう各60個）の案と、組み立て日 D+2 のセットの案10箱ができる', async () => {
    await api('POST', 'orders', orderBody('C003', [oline('S001', '10', 'box')]), U.office);
    await api('POST', 'plan/generate', { to: d(2) }, U.planner);
    const by = (code: string) => planned().filter((o) => o.item_id === item(code).id);
    expect(by('P001').map((o) => [o.planned_date, o.planned_qty])).toEqual([[D, 96_000]]);
    expect(by('P003').map((o) => [o.planned_date, o.planned_qty])).toEqual([[D, 96_000]]);
    expect(by('S001').map((o) => [o.planned_date, o.planned_qty])).toEqual([[d(2), 10_000]]);
    expect(by('S001')[0]!.production_line_id).toBe(line('L3').id);
    const p = (await api('GET', `plan?from=${D}&to=${d(2)}`, undefined, U.planner)).data;
    const setCard = p.cards.find((c: any) => c.item_code === 'S001');
    expect(setCard.set_info).toMatchObject({ formable: 10_000, qty: 10_000 });
  });
});

describe('指示確定・確定解除（D-07、D-11、D-30）', () => {
  it('確定：製造予定日の有効版（第2版）を固定し、含有（小麦・卵）を記録し、確定回が1になる。所要量は 栗甘露煮 9.360kg／在庫 5.000kg／不足 4.360kg（5.2 段階3）', async () => {
    await stage2();
    const o = planned()[0]!;
    // 前版との差分（閲覧専用）：上白糖 3.000kg → 2.700kg
    const diff = (await api('GET', `plan/version-diff/${o.bom_version_id}`, undefined, U.planner)).data;
    expect(diff.previous.version_no).toBe(1);
    expect(diff.diff.lines.find((l: any) => l.kind === 'changed')).toMatchObject({ componentItemId: item('M002').id, before: { qty: 3_000_000 }, after: { qty: 2_700_000 } });
    const req = (await api('GET', `requirements?from=${D}&to=${d(2)}`, undefined, U.planner)).data;
    const kuri = req.rows.find((r: any) => r.code === 'M007');
    expect(kuri).toMatchObject({ requiredQty: 9_360, availableQty: 5_000, shortageQty: 4_360, unit_name: 'kg' });
    expect(req.orders[0]).toMatchObject({ versionNo: 2, status: 'planned' });
    const rel = await api('POST', `production-orders/${o.id}/release`, { expected_bom_version_id: o.bom_version_id }, U.planner);
    expect(rel.status).toBe(200);
    expect(rel.data).toMatchObject({ status: 'released', release_no: 1, bom_version_id: o.bom_version_id, original_planned_qty: 624_000 });
    expect(rel.data.allergen_ids.sort()).toEqual([allergen('wheat').id, allergen('egg').id].sort());
    expect(db().select().from(schema.audit_logs).all().some((x) => x.entity === 'production_orders' && x.entity_id === o.id && x.action === 'confirm')).toBe(true);
    // 確定後は日付・ラインを変えられない。数量は理由つきでだけ変えられる
    expect((await api('PUT', `production-orders/${o.id}`, { planned_date: d(1) }, U.planner)).status).toBe(409);
    expect((await api('PUT', `production-orders/${o.id}`, { planned_qty_value: '700', planned_qty_unit_id: unit('pc').id }, U.planner)).status).toBe(422);
    const q = await api('PUT', `production-orders/${o.id}`, { planned_qty_value: '672', planned_qty_unit_id: unit('pc').id, reason: '追加の依頼' }, U.planner);
    expect(q.data).toMatchObject({ planned_qty: 672_000, original_planned_qty: 624_000, qty_change_reason: '追加の依頼' });
  });

  it('確定できない場合：製造予定日が業務日付より前／画面の版と違う（版が変わりました）／ラインなし／案以外', async () => {
    await stage2();
    const o = planned()[0]!;
    // 画面に出していた版と製造予定日の有効版が違えば、確定せず再計算を求める
    const old = db().select().from(schema.bom_versions).all().find((v) => v.version_no === 1 && v.product_item_id === item('P001').id)!;
    const bad = await api('POST', `production-orders/${o.id}/release`, { expected_bom_version_id: old.id }, U.planner);
    expect(bad.status).toBe(409);
    expect(bad.data.error).toContain('配合の版が変わりました');
    expect(bad.data.details).toMatchObject({ code: 'bom_version_changed', shown_version_id: old.id, current_version_id: o.bom_version_id });
    expect(planned()[0]!.release_no).toBe(0);
    // 製造予定日が業務日付より前の案は確定できない
    db().update(schema.production_orders).set({ planned_date: d(-1) }).where(eq(schema.production_orders.id, o.id)).run();
    const past = await api('POST', `production-orders/${o.id}/release`, {}, U.planner);
    expect(past.status).toBe(422);
    expect(past.data.error).toContain('製造予定日を今日以降に直してから確定してください');
    const board = (await api('GET', `plan?from=${D}&to=${d(2)}`, undefined, U.planner)).data;
    expect(board.cards.find((c: any) => c.id === o.id).before_business_date).toBe(true);
    // 日付を今日以降に直す（その日の有効版を選び直し、固定の印が付く）
    const fixed = await api('PUT', `production-orders/${o.id}`, { planned_date: d(1) }, U.planner);
    expect(fixed.data).toMatchObject({ planned_date: d(1), is_locked: true });
    db().update(schema.production_orders).set({ production_line_id: null }).where(eq(schema.production_orders.id, o.id)).run();
    expect((await api('POST', `production-orders/${o.id}/release`, {}, U.planner)).status).toBe(422); // ラインなし
    db().update(schema.production_orders).set({ production_line_id: line('L1').id }).where(eq(schema.production_orders.id, o.id)).run();
    expect((await api('POST', `production-orders/${o.id}/release`, {}, U.planner)).status).toBe(200);
    expect((await api('POST', `production-orders/${o.id}/release`, {}, U.planner)).status).toBe(409); // 案ではない
  });

  it('(i)① 固定していない案：確定 → 切替確認のOK記録 → 確定解除 → 計画案を作成。外部キーのエラーにならず、旧指示は取消（削除されない）、新しい案は別の番号で1件だけ（数量は二重にならない）', async () => {
    await stage2();
    const o = planned()[0]!;
    await api('POST', `production-orders/${o.id}/release`, {}, U.planner);
    // 切替確認の記録（ステップ4の画面はないため、記録をデータとして入れる）が指示を参照している
    db().insert(schema.changeover_checks).values({
      production_line_id: line('L1').id, prev_production_result_id: null, next_production_order_id: o.id, next_release_no: 1, prev_allergen_ids: [allergen('milk').id],
      next_allergen_ids: [], removed_allergen_ids: [allergen('milk').id], business_date: D, checklist: {}, performed_by: U.floor1, confirmed_by: U.floor2, performed_at: `${D}T09:00:00+09:00`, result: 'ok',
    }).run();
    const un = await api('POST', `production-orders/${o.id}/unrelease`, undefined, U.planner);
    expect(un.data).toMatchObject({ status: 'planned', release_no: 1, is_locked: false });
    const g = await api('POST', 'plan/generate', { to: d(2) }, U.planner);
    expect(g.status).toBe(201);
    expect(g.data.replaced).toEqual({ deleted: 0, cancelled: 1 });
    const all = orderRows().filter((x) => x.item_id === item('P001').id);
    expect(all.find((x) => x.id === o.id)).toMatchObject({ status: 'cancelled', release_no: 1 });
    const fresh = all.filter((x) => x.status === 'planned');
    expect(fresh).toHaveLength(1);
    expect(fresh[0]!.id).not.toBe(o.id);
    expect(fresh[0]).toMatchObject({ planned_qty: 624_000, release_no: 0 });
    expect(fresh[0]!.order_no).not.toBe(o.order_no);
    // 取消の指示は供給に数えない：続けて作成しても増えない／新しい案を確定しても旧OKは参照先が違う
    await api('POST', 'plan/generate', { to: d(2) }, U.planner);
    expect(orderRows().filter((x) => x.item_id === item('P001').id && x.status === 'planned')).toHaveLength(1);
    expect(db().select().from(schema.changeover_checks).all()[0]!.next_production_order_id).toBe(o.id); // 記録は残り、参照先も残る
    // 取消の指示はボードに出さない（「取消を表示」で出せる）
    const b1 = (await api('GET', `plan?from=${D}&to=${d(2)}`, undefined, U.planner)).data;
    expect(b1.cards.some((c: any) => c.id === o.id)).toBe(false);
    const b2 = (await api('GET', `plan?from=${D}&to=${d(2)}&show_cancelled=1`, undefined, U.planner)).data;
    expect(b2.cards.find((c: any) => c.id === o.id).status).toBe('cancelled');
  });

  it('(i)② 対照：数量を手で144個にした固定の案を確定 → 確定解除 → 計画案を作成。取消にならず、同じID・確定回1・状態「案」のまま残り、新しい案は作られない。手動削除すると取消になる', async () => {
    await api('POST', 'orders', orderBody('C003', [oline('P001', '96', 'pc')]), U.office);
    const created = await api('POST', 'plan/generate', { to: d(2) }, U.planner);
    const o = planned()[0]!;
    expect(o.planned_qty).toBe(96_000);
    expect(created.data.created).toHaveLength(1);
    const edit = await api('PUT', `production-orders/${o.id}`, { planned_qty_value: '144', planned_qty_unit_id: unit('pc').id }, U.planner);
    expect(edit.data).toMatchObject({ planned_qty: 144_000, is_locked: true });
    await api('POST', `production-orders/${o.id}/release`, {}, U.planner);
    const un = await api('POST', `production-orders/${o.id}/unrelease`, undefined, U.planner);
    expect(un.data).toMatchObject({ status: 'planned', release_no: 1, is_locked: true }); // 固定は確定解除では外れない
    const g = await api('POST', 'plan/generate', { to: d(2) }, U.planner);
    expect(g.data.created).toHaveLength(0);
    expect(g.data.replaced).toEqual({ deleted: 0, cancelled: 0 });
    const rows = orderRows();
    expect(rows.filter((x) => x.item_id === item('P001').id)).toHaveLength(1);
    expect(rows.find((x) => x.id === o.id)).toMatchObject({ status: 'planned', release_no: 1, planned_qty: 144_000, is_locked: true });
    const del = await api('DELETE', `production-orders/${o.id}`, undefined, U.planner);
    expect(del.data.result).toBe('cancelled'); // 確定回 ≥ 1 は取消
    expect(orderRows().find((x) => x.id === o.id)!.status).toBe('cancelled');
  });

  it('(i)③ 対照：数量を手で48個に減らした固定の案は同じID・確定回1のまま残り、不足48個に別IDの新しい案48個（製造予定日 D）が作られる（合計96個）。確定したことのない案を削除すると行ごと消える', async () => {
    await api('POST', 'orders', orderBody('C003', [oline('P001', '96', 'pc')]), U.office);
    await api('POST', 'plan/generate', { to: d(2) }, U.planner);
    const o = planned()[0]!;
    await api('PUT', `production-orders/${o.id}`, { planned_qty_value: '48', planned_qty_unit_id: unit('pc').id }, U.planner);
    await api('POST', `production-orders/${o.id}/release`, {}, U.planner);
    await api('POST', `production-orders/${o.id}/unrelease`, undefined, U.planner);
    const g = await api('POST', 'plan/generate', { to: d(2) }, U.planner);
    expect(g.data.created).toHaveLength(1);
    const rows = orderRows().filter((x) => x.item_id === item('P001').id);
    expect(rows).toHaveLength(2);
    expect(rows.find((x) => x.id === o.id)).toMatchObject({ planned_qty: 48_000, release_no: 1, status: 'planned', is_locked: true });
    const added = rows.find((x) => x.id !== o.id)!;
    expect(added).toMatchObject({ planned_qty: 48_000, planned_date: D, release_no: 0, is_locked: false });
    expect(rows.reduce((a, x) => a + x.planned_qty, 0)).toBe(96_000);
    expect((await api('DELETE', `production-orders/${added.id}`, undefined, U.planner)).data.result).toBe('deleted');
    expect(orderRows().some((x) => x.id === added.id)).toBe(false);
  });

  it('製造中の指示は確定解除・変更できない。実績（下書き）がある確定済みの指示も確定解除できない', async () => {
    await stage2();
    const o = planned()[0]!;
    await api('POST', `production-orders/${o.id}/release`, {}, U.planner);
    db().insert(schema.production_results).values({ production_order_id: o.id, status: 'draft', business_date: D, started_at: `${D}T09:00:00+09:00` }).run();
    expect((await api('POST', `production-orders/${o.id}/unrelease`, undefined, U.planner)).status).toBe(409);
    db().update(schema.production_orders).set({ status: 'in_progress' }).where(eq(schema.production_orders.id, o.id)).run();
    const r = await api('POST', `production-orders/${o.id}/unrelease`, undefined, U.planner);
    expect(r.status).toBe(409);
    expect(r.data.error).toContain('製造中');
    expect((await api('PUT', `production-orders/${o.id}`, { planned_date: d(1) }, U.planner)).status).toBe(409);
    expect((await api('DELETE', `production-orders/${o.id}`, undefined, U.planner)).status).toBe(409);
  });

  it('新版の有効化（D-07）：旧版を固定した確定済みの指示（製造予定日が新版の開始日以降）があると有効化できず一覧を示す。確定解除すれば有効化でき、案は新版へ選び直される', async () => {
    await api('POST', 'orders', orderBody('C003', [oline('P001', '96', 'pc')], { ship_date: d(8) }), U.office);
    const m = await api('POST', 'production-orders', { item_id: item('P001').id, planned_date: d(5), planned_qty_value: '96', planned_qty_unit_id: unit('pc').id }, U.planner);
    expect(m.status).toBe(201);
    expect(m.data).toMatchObject({ is_locked: true, status: 'planned' });
    const id = m.data.id;
    expect((await api('POST', `production-orders/${id}/release`, {}, U.planner)).status).toBe(200);
    const p001 = item('P001').id;
    const v2 = db().select().from(schema.bom_versions).all().find((v) => v.product_item_id === p001 && v.version_no === 2)!;
    const created = await api('POST', 'boms', { product_item_id: p001, copy_from_version_id: v2.id }, U.manager);
    const v3 = created.data.version;
    const blocked = await api('POST', `boms/${v3.id}/activate`, { effective_from: d(3) }, U.manager);
    expect(blocked.status).toBe(409);
    const issue = blocked.data.details.issues.find((i: any) => i.code === 'orders_block');
    expect(issue.orders.map((o: any) => o.id)).toEqual([id]);
    await api('POST', `production-orders/${id}/unrelease`, undefined, U.planner);
    const ok = await api('POST', `boms/${v3.id}/activate`, { effective_from: d(3) }, U.manager);
    expect(ok.status).toBe(200);
    expect(orderRows().find((x) => x.id === id)!.bom_version_id).toBe(v3.id); // 案の版は新版へ選び直される
    // 再確定すると新版（第3版）が固定される。確定回は2
    const re = await api('POST', `production-orders/${id}/release`, {}, U.planner);
    expect(re.data).toMatchObject({ release_no: 2, bom_version_id: v3.id });
  });
});

describe('P02 原材料所要量', () => {
  it('期限未確認の黒糖ロットは使えない量として別に表示し、確認すれば使える量を出す。使用可否判定を通る在庫から期限の早い順に充当', async () => {
    await api('POST', 'production-orders', { item_id: item('P003').id, planned_date: d(1), planned_qty_value: '4800', planned_qty_unit_id: unit('pc').id }, U.planner);
    const req = (await api('GET', `requirements?from=${D}&to=${d(3)}`, undefined, U.planner)).data;
    // 黒糖：8kg／600個 × 4,800個 ＝ 64kg。在庫 4箱（80kg、確認済み）、期限未確認 2箱（40kg）
    const kuro = req.rows.find((r: any) => r.code === 'M003');
    expect(kuro).toMatchObject({ requiredQty: 64_000_000, availableQty: 64_000_000, shortageQty: 0, unconfirmedQty: 40_000_000 });
    // 小麦粉 240kg に対し在庫 250kg → 不足なし。白あん 320kg に対し在庫 120kg → 不足 200kg
    expect(req.rows.find((r: any) => r.code === 'M006')).toMatchObject({ requiredQty: 320_000_000, availableQty: 120_000_000, shortageQty: 200_000_000, shortageIfConfirmedQty: 200_000_000 });
    expect(req.rows.find((r: any) => r.code === 'M001')).toMatchObject({ requiredQty: 240_000_000, shortageQty: 0 });
    // ライン絞り込み：蒸しライン2の指示だけ／焼成ライン1では空
    expect((await api('GET', `requirements?from=${D}&to=${d(3)}&line_id=${line('L1').id}`, undefined, U.planner)).data.rows).toEqual([]);
    expect((await api('GET', `requirements?from=${D}&to=${d(3)}&line_id=${line('L2').id}`, undefined, U.planner)).data.rows.length).toBeGreaterThan(0);
  });

  it('詰め合わせの指示は構成製品の必要数を製品の需要として示す（原材料には展開しない）。個包装・化粧箱の資材は所要量に出る', async () => {
    await api('POST', 'production-orders', { item_id: item('S001').id, planned_date: d(1), planned_qty_value: '10', planned_qty_unit_id: unit('box').id }, U.planner);
    const req = (await api('GET', `requirements?from=${D}&to=${d(3)}`, undefined, U.planner)).data;
    const passed = req.rows.filter((r: any) => r.kind === 'passed_to_plan').map((r: any) => [r.code, r.requiredQty]);
    expect(passed.sort()).toEqual([['P001', 60_000], ['P003', 60_000]]);
    expect(req.rows.find((r: any) => r.code === 'K002')).toMatchObject({ kind: 'material', requiredQty: 10_000 });
    expect(req.rows.some((r: any) => r.code === 'M001')).toBe(false);
  });

  it('予定日超過の確定済み指示は業務日付を対象日とし、再確定で版が変わる見込みを出す', async () => {
    await api('POST', 'production-orders', { item_id: item('P001').id, planned_date: D, planned_qty_value: '600', planned_qty_unit_id: unit('pc').id }, U.planner);
    const o = planned()[0]!;
    await api('POST', `production-orders/${o.id}/release`, {}, U.planner);
    // 業務日付を D+1 へ進めると、製造予定日 D の未開始の指示は予定日超過（確定解除 → 日付変更 → 再確定が必要）
    await api('POST', 'demo/advance', {}, U.admin);
    const b = (await api('GET', `plan?from=${d(1)}&to=${d(3)}`, undefined, U.planner)).data;
    const card = b.cards.find((c: any) => c.id === o.id);
    expect(card.estimate).toMatchObject({ kind: 'reconfirm', overdue: true, produceDate: d(1), counted: true });
    const req = (await api('GET', `requirements?from=${d(1)}&to=${d(3)}`, undefined, U.planner)).data;
    expect(req.orders[0]).toMatchObject({ overdue: true, produceDate: d(1) });
  });
});

describe('D-42 外観NG自動保留の解除：品質管理に加えて管理者も可能（理由必須・操作ログ記録は従来どおり）', () => {
  it('管理者が理由つきで解除でき、実施者・理由・変更前が操作ログに残る。倉庫は不可・理由なしは不可', async () => {
    const sup = db().select().from(schema.suppliers).get()!;
    const r = await api('POST', 'receipts', {
      received_on: D, supplier_id: sup.id,
      lines: [{ item_id: item('M004').id, input_value: '1000', input_unit_id: unit('g').id, expiry_date: d(10), inspection: { appearance: 'ng', note: '外観不良' } }],
    }, U.warehouse);
    const lotId = r.data.lots[0].lot_id;
    expect((await api('POST', `lots/${lotId}/release`, { reason: '再検査で問題なし' }, U.warehouse)).status).toBe(403);
    expect((await api('POST', `lots/${lotId}/release`, { reason: '' }, U.admin)).status).toBe(400);
    const ok = await api('POST', `lots/${lotId}/release`, { reason: '再検査で問題なし' }, U.admin);
    expect(ok.status).toBe(200);
    const log = t.handle.sqlite.prepare("SELECT user_id, reason, before FROM audit_logs WHERE entity='lots' AND entity_id=? AND action='release'").get(lotId) as any;
    expect(log).toMatchObject({ user_id: U.admin, reason: '再検査で問題なし' });
    expect(JSON.parse(log.before)).toMatchObject({ status: 'hold' });
  });
});

describe('N16 中止前の投入予約は計画だけが使える在庫へ戻す（再確定が必要な指示：手順0の④）', () => {
  it('日をまたいだ下書き（投入予約あり）だけがある製造中の指示は、予約がない状態で数える：予約したロットが未引当在庫に戻り、セットの構成品の仮配分に使われる', async () => {
    // セット（S001）の確定済み指示を製造予定日 D−1 にして、下書きで栗あんまんじゅう6個を投入予約済み（業務日付 D → 日をまたいだ下書き）
    const lotA = addLot('P001', 6, -3, 17, { allergens: ['wheat', 'egg'] });
    const s001 = item('S001');
    const bomS = db().select().from(schema.bom_versions).all().find((v) => v.product_item_id === s001.id)!;
    const po = db().insert(schema.production_orders).values({
      order_no: 'PO-80001', item_id: s001.id, bom_version_id: bomS.id, production_line_id: line('L3').id, planned_date: d(-1), planned_qty: 1_000, status: 'in_progress', release_no: 1,
    }).returning().get();
    const pr = db().insert(schema.production_results).values({ production_order_id: po.id, status: 'draft', business_date: d(-1), started_at: `${d(-1)}T09:00:00+09:00` }).returning().get();
    db().insert(schema.production_consumptions).values({ production_result_id: pr.id, lot_id: lotA.id, location_id: item('P001').default_location_id!, qty: 6_000, status: 'reserved' }).run();
    db().update(schema.inventory_balances).set({ reserved_qty: 6_000 }).where(eq(schema.inventory_balances.lot_id, lotA.id)).run();
    const p = (await api('GET', `plan?from=${D}&to=${d(3)}`, undefined, U.planner)).data;
    const sl = p.result.setLots.find((x: any) => x.orderId === po.id);
    expect(p.result.orderEstimates.find((e: any) => e.orderId === po.id)).toMatchObject({ kind: 'reconfirm', produceDate: D });
    // 予約はない状態で数える：栗あんまんの在庫6個（予約分）が仮配分に使われ、予約済みの数は0
    expect(sl.components.find((c: any) => c.itemId === item('P001').id)).toMatchObject({ reserved: 0, distributed: 6_000 });
  });
});

describe('画面の表示用の案内（カード）', () => {
  it('予定日超過は estimate.overdue、確定済み・固定の案は固定版で、案の数量表示に登録済みの数量が出る', async () => {
    await api('POST', 'production-orders', { item_id: item('P001').id, planned_date: D, planned_qty_value: '600', planned_qty_unit_id: unit('pc').id }, U.planner);
    const o = planned()[0]!;
    const b = (await api('GET', `plan?from=${D}&to=${d(3)}`, undefined, U.planner)).data;
    const c = b.cards.find((x: any) => x.id === o.id);
    expect(c).toMatchObject({ is_locked: true, version_no: 2, registered_qty: 0, release_no: 0 });
    expect(c.estimate).toMatchObject({ kind: 'estimate', counted: true, overdue: false });
  });
});


describe('独立検証：実マスタを通した計画と受注', () => {
  it('(e) 箱の単位区分がpackageでも100個÷6で成立16箱、未充足4箱', async () => {
    addLot('P001', 120, -2, 18);
    addLot('P003', 100, -2, 13);
    await api('POST', 'orders', orderBody('C003', [oline('S001', '20', 'box')], { ship_date: D }));
    const o = await api('POST', 'production-orders', { item_id: item('S001').id, planned_date: D, planned_qty_value: '20', planned_qty_unit_id: unit('box').id });
    expect(o.status).toBe(201);
    expect((await api('POST', `production-orders/${o.data.id}/release`, {})).status).toBe(200);
    const p = (await api('GET', 'plan')).data;
    expect(p.cards[0].set_info.formable).toBe(16000);
    expect(p.result.items.find((i: any) => i.itemId === o.data.item_id).demands[0].unfilled.qty).toBe(4000);
    expect(p.result.cases.map((c: any) => [c.itemId, c.qty])).toEqual([[item('P003').id, 48000]]);
  });

  it('D-07・N15 予定日超過→確定解除後も版なし・供給0。P02にも理由が残る', async () => {
    const o = (await api('POST', 'production-orders', { item_id: item('P001').id, planned_date: D, planned_qty_value: '96', planned_qty_unit_id: unit('pc').id })).data;
    await api('POST', `production-orders/${o.id}/release`, {});
    db().update(schema.bom_versions).set({ effective_to: D }).where(eq(schema.bom_versions.id, o.bom_version_id)).run();
    await api('POST', 'demo/advance', {});
    for (const text of ['再確定できる版がありません', '版を選べない固定案']) {
      const p = (await api('GET', 'plan')).data;
      expect(p.cards[0]).toMatchObject({ version_no: null, bom_version_id: null, allergens: { determined: false }, estimate: { counted: false } });
      expect(p.cards[0].estimate.excludedText).toContain(text);
      const mat = (await api('GET', 'requirements')).data;
      expect(mat.notes.join()).toContain(text);
      expect(mat.rows).toHaveLength(0);
      if (p.cards[0].status === 'released') expect((await api('POST', `production-orders/${o.id}/unrelease`)).status).toBe(200);
    }
  });

  it('D-09 入数変更後の備考更新は単一・混合とも登録時の基準数量を保つ', async () => {
    const single = orderBody('C001', [oline('P001', '10', 'case')]);
    const mixed = orderBody('C001', [{ item_id: item('P001').id, parts: [{ unit_id: unit('case').id, value: '8' }, { unit_id: unit('box').id, value: '5' }] }]);
    const a = (await api('POST','orders',single)).data;
    const b = (await api('POST','orders',mixed)).data;
    t.handle.sqlite.prepare('UPDATE unit_conversions SET factor_milli=60000 WHERE item_id=? AND from_unit_id=?').run(item('P001').id, unit('case').id);
    const save = async (id: number, body: object) => (await api('PUT', `orders/${id}`, { ...body, note: '備考' })).data.lines[0].qty;
    expect(await save(a.id, single)).toBe(720000);
    expect(await save(b.id, mixed)).toBe(606000);
    expect(await save(a.id, orderBody('C001',[oline('P001','11','case')]))).toBe(660000);
  });

  it('P01 確定後は計画時間の変更も拒否する', async () => {
    const o = (await api('POST', 'production-orders', { item_id: item('P001').id, planned_date: D, planned_qty_value: '96', planned_qty_unit_id: unit('pc').id, planned_minutes: 45 })).data;
    await api('POST', `production-orders/${o.id}/release`, {});
    expect((await api('PUT', `production-orders/${o.id}`, { planned_minutes: 60 })).status).toBe(409);
    expect((await api('GET', 'plan')).data.cards[0].planned_minutes).toBe(45);
  });
});

it('独立検証 (m)④ 確定後に新しい実配合を有効化し、日送り前後・再確定後のP01/P02を照合', async () => {
  const product = item('P001');
  await api('POST', 'orders', orderBody('C002', [oline('P001', '96', 'pc')], { ship_date: d(3) }));
  db().update(schema.customers).set({ shelf_life_min_days: 12 }).where(eq(schema.customers.code, 'C002')).run();
  const o = (await api('POST', 'production-orders', { item_id: product.id, planned_date: D, planned_qty_value: '96', planned_qty_unit_id: unit('pc').id })).data;
  const path = `production-orders/${o.id}`;
  expect((await api('POST', path + '/release', {})).status).toBe(200);
  const v = (await api('POST', 'boms', { product_item_id: product.id, copy_from_version_id: o.bom_version_id }, U.manager)).data.version;
  db().update(schema.bom_versions).set({ shelf_life_days: 10 }).where(eq(schema.bom_versions.id, v.id)).run();
  const sugar = item('M002').id;
  t.handle.sqlite.prepare('UPDATE bom_lines SET qty=3000000, input_qty=3000 WHERE bom_version_id=? AND component_item_id=?').run(v.id, sugar);
  expect((await api('POST', `boms/${v.id}/activate`, { effective_from: d(1) }, U.manager)).status).toBe(200);
  const check = async (before: boolean, changed: boolean) => {
    const p = (await api('GET', 'plan')).data;
    const req = (await api('GET', 'requirements')).data;
    const demand = p.result.items.find((i: any) => i.itemId === product.id).demands[0];
    const change = changed ? { fromNo: 2, toNo: 3 } : null;
    expect(p.cards[0].estimate).toMatchObject({ versionNo: before ? 2 : 3, versionChange: change });
    expect(req.orders[0]).toMatchObject({ versionNo: before ? 2 : 3, versionChange: change });
    expect(req.rows.find((i: any) => i.itemId === sugar).requiredQty).toBe(before ? 432000 : 480000);
    expect(demand.satisfiedQty).toBe(before ? 96000 : 0);
    if (!before) expect(demand.unsatisfiable.text).toContain('残存8日＜12日');
    expect(p.result.cases).toHaveLength(0);
  };
  await check(true, false);
  await api('POST', 'demo/advance', {});
  await check(false, true);
  await api('POST', path + '/unrelease', {});
  await api('PUT', path, { planned_date: d(1) });
  expect((await api('POST', path + '/release', { expected_bom_version_id: v.id })).data.release_no).toBe(2);
  await check(false, false);
});

it('独立検証 N16 日越し下書きの6個は計画だけで1回復元。O02と実予約は不変', async () => {
  const a = item('P001');
  const lot = addLot(a.code, 6, -3, 17);
  const set = item('S001');
  const po = (await api('POST', 'production-orders', { item_id: set.id, planned_date: d(-1), planned_qty_value: '1', planned_qty_unit_id: unit('box').id })).data;
  db().update(schema.production_orders).set({ status:'in_progress', release_no: 1 }).where(eq(schema.production_orders.id, po.id)).run();
  const pr = db().insert(schema.production_results).values({ production_order_id: po.id, status: 'draft', business_date:d(-1), started_at:d(-1)+'T08:00:00Z' }).returning().get();
  db().insert(schema.production_consumptions).values({ production_result_id:pr.id, lot_id:lot.id, location_id:a.default_location_id!, qty:6000, status:'reserved' }).run();
  db().update(schema.inventory_balances).set({ reserved_qty:6000 }).where(eq(schema.inventory_balances.lot_id,lot.id)).run();
  // 再確定できないためセット自身は供給にも構成品の消費にも入らない。
  db().update(schema.bom_versions).set({ effective_to:d(-1) }).where(eq(schema.bom_versions.id,po.bom_version_id)).run();
  await api('POST','orders',orderBody('C003',[oline(a.code,'6','pc')],{ship_date:D}));
  for (let i=0; i<2; i++) {
    const p = (await api('GET','plan')).data;
    expect(p.cards[0].estimate.excluded).toBe('no_version_reconfirm');
    expect(p.result.items.find((x:any)=>x.itemId===a.id).days[0]).toMatchObject({fromStockQty:6000,endingQty:0});
    expect(p.result.setLots).toHaveLength(0);
    expect((await api('GET',`orders/availability?item_id=${a.id}&customer_id=${cust('C003').id}`)).data.usable_qty).toBe(0);
  }
  expect(db().select().from(schema.inventory_balances).where(eq(schema.inventory_balances.lot_id,lot.id)).get()?.reserved_qty).toBe(6000);
  expect(db().select().from(schema.production_consumptions).where(eq(schema.production_consumptions.production_result_id,pr.id)).get()?.status).toBe('reserved');
});
