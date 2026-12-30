// ステップ2：入荷と在庫（I01〜I03）。残高が履歴からの再計算と一致することを、操作のたびに確かめる（D-01）。
import { describe, it, expect, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { schema, reserveStock, verifyBalances, recomputeBalancesFromHistory } from '@koume/db';
import { setup, U } from './helpers';

let t: ReturnType<typeof setup>;
let api: (method: string, url: string, json?: unknown, user?: number) => Promise<{ status: number; data: any }>;
beforeEach(() => {
  t = setup('2026-12-27');
  api = (method, url, json, user = U.admin) => t.req(method, '/api/' + url, { user, json });
});

const db = () => t.handle.db;
const item = (code: string) => db().select().from(schema.items).where(eq(schema.items.code, code)).get()!;
const unit = (code: string) => db().select().from(schema.units).where(eq(schema.units.code, code)).get()!;
const loc = (code: string) => db().select().from(schema.locations).where(eq(schema.locations.code, code)).get()!;
const lotByNo = (no: string) => db().select().from(schema.lots).where(eq(schema.lots.lot_no, no)).get()!;
const bal = (lotId: number, locId: number) => db().select().from(schema.inventory_balances).all().find((b) => b.lot_id === lotId && b.location_id === locId)!;
const supplier = () => db().select().from(schema.suppliers).get()!;
/** 残高＝履歴からの再計算（食い違いゼロ） */
const expectBalancesMatchHistory = () => {
  expect(verifyBalances(db())).toEqual([]);
  const re = recomputeBalancesFromHistory(db());
  for (const b of db().select().from(schema.inventory_balances).all())
    expect(re.find((r) => r.lotId === b.lot_id && r.locationId === b.location_id) ?? { qty: 0, allocatedQty: 0, reservedQty: 0 })
      .toMatchObject({ qty: b.qty, allocatedQty: b.allocated_qty, reservedQty: b.reserved_qty });
};

const receipt = (lines: Record<string, unknown>[], extra: Record<string, unknown> = {}) =>
  ({ received_on: '2026-12-27', supplier_id: supplier().id, lines, ...extra });
const line = (code: string, value: string, unitCode: string, extra: Record<string, unknown> = {}) =>
  ({ item_id: item(code).id, input_value: value, input_unit_id: unit(unitCode).id, ...extra });

describe('I01 原材料入荷', () => {
  it('ロット・期限付きで受け入れ、採番・在庫計上・受払・入荷伝票・操作ログが同時にできる', async () => {
    const r = await api('POST', 'receipts', receipt([
      line('M001', '2', 'bag', { supplier_lot_no: 'KF-77', expiry_date: '2027-06-30', inspection: { appearance: 'ok', temperature_c: 18, note: '' } }),
      line('M001', '1', 'bag', { expiry_date: '2027-07-15' }),
    ]), U.warehouse);
    expect(r.status).toBe(201);
    const [a, b] = r.data.lots;
    expect(a.lot_no).toBe('M261227-001');
    expect(b.lot_no).toBe('M261227-002'); // 同じ品目を複数ロットで受け入れる（行追加）
    const lot = lotByNo('M261227-001');
    expect(lot).toMatchObject({ origin: 'received', item_id: item('M001').id, supplier_lot_no: 'KF-77', made_on: '2026-12-27', usable_from: '2026-12-27', expiry_date: '2027-06-30', expiry_confirmed: true, status: 'available' });
    expect(lot.material_receipt_id).toBe(a.receipt_id);
    expect(lot.allergen_ids).toEqual([db().select().from(schema.allergens).all().find((x) => x.code === 'wheat')!.id]); // 品目の含有を写す
    expect(lot).toMatchObject({ allergens_confirmed: true, allergens_confirmed_by: U.warehouse }); // 含有は確定（製造ロット同様、確認の記録つき）
    // 2袋 × 25kg/袋 ＝ 50,000g（基準単位の1/1000整数）
    expect(bal(lot.id, loc('WH-RAW').id).qty).toBe(50_000_000);
    const rc = db().select().from(schema.material_receipts).where(eq(schema.material_receipts.id, a.receipt_id)).get()!;
    expect(rc).toMatchObject({ receipt_no: 'R261227-001', qty: 50_000_000, input_qty: 2000, input_unit_id: unit('bag').id, location_id: loc('WH-RAW').id, received_by: U.warehouse });
    expect(rc.inspection).toMatchObject({ appearance: 'ok', temperature_c: 18 });
    const tx = db().select().from(schema.inventory_transactions).all().find((x) => x.lot_id === lot.id)!;
    expect(tx).toMatchObject({ tx_type: 'receive', qty: 50_000_000, ref_type: 'material_receipts', ref_id: rc.id, input_qty: 2000, input_unit_id: unit('bag').id, user_id: U.warehouse });
    expect(db().select().from(schema.audit_logs).all().some((x) => x.entity === 'material_receipts' && x.entity_id === rc.id && x.action === 'create')).toBe(true);
    expectBalancesMatchHistory();
  });

  it('採番は入荷日ごとに連番。別の日・追加の入荷でも重複せず、期首ロット（O）とも衝突しない', async () => {
    await api('POST', 'receipts', receipt([line('M002', '1', 'bag', { expiry_date: '2027-12-01' })]), U.warehouse);
    const second = await api('POST', 'receipts', receipt([line('M002', '1', 'bag', { expiry_date: '2027-12-01' })]), U.warehouse);
    expect(second.data.lots[0].lot_no).toBe('M261227-002');
    const past = await api('POST', 'receipts', receipt([line('M002', '1', 'bag', { expiry_date: '2027-12-01' })], { received_on: '2026-12-22' }), U.warehouse);
    expect(past.data.lots[0].lot_no).toBe('M261222-002'); // シードが12-22に鶏卵（M261222-001）を入荷済み。番号は品目ではなく入荷日ごとの連番
  });

  it('期限が未入力なら入荷日＋暫定日数の仮期限で「期限未確認」。確認するまで使用不可', async () => {
    const r = await api('POST', 'receipts', receipt([line('M004', '5', 'kg')]), U.warehouse);
    const lot = lotByNo(r.data.lots[0].lot_no);
    expect(lot).toMatchObject({ expiry_date: '2027-01-10', expiry_confirmed: false }); // 12-27＋暫定14日
    const list = (await api('GET', 'stock?unconfirmed=1')).data.rows.filter((x: any) => x.lot_no === lot.lot_no);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ usable: false });
    expect(list[0].unusable_reasons.map((x: any) => x.code)).toContain('expiry_unconfirmed');
  });

  it('期限種別「なし」の資材は期限なしで受け入れ（期限の入力は拒否）、受入確認の記録を持つ', async () => {
    const ok = await api('POST', 'receipts', receipt([line('K001', '100', 'sheet')]), U.warehouse);
    expect(ok.status).toBe(201);
    expect(lotByNo(ok.data.lots[0].lot_no)).toMatchObject({ expiry_date: null, expiry_confirmed: true });
    expect((await api('POST', 'receipts', receipt([line('K001', '1', 'sheet', { expiry_date: '2027-01-01' })]), U.warehouse)).status).toBe(422);
  });

  it('品目の既定保管場所が初期値。指定すれば変えられる。単位は換算して基準単位で保存', async () => {
    const r = await api('POST', 'receipts', receipt([
      line('M004', '10', 'kg', { expiry_date: '2027-01-05' }),
      line('M004', '1000', 'g', { expiry_date: '2027-01-05', location_id: loc('WH-RAW').id }),
    ]), U.warehouse);
    expect(r.status).toBe(201);
    expect(r.data.lots[0].location_id).toBe(loc('WH-COLD').id);
    expect(r.data.lots[1].location_id).toBe(loc('WH-RAW').id);
    expect(r.data.lots[0].qty).toBe(10_000_000);
  });

  it('不正な行が1つでもあれば全体を登録しない（途中までの在庫計上・採番が残らない）', async () => {
    const before = db().select().from(schema.lots).all().length;
    const r = await api('POST', 'receipts', receipt([
      line('M001', '1', 'bag', { expiry_date: '2027-06-30' }),
      line('M001', '1', 'bag', { expiry_date: '2026-12-01' }), // 入荷日より前
    ]), U.warehouse);
    expect(r.status).toBe(422);
    expect(r.data.error).toContain('2行目');
    expect(db().select().from(schema.lots).all().length).toBe(before);
    expect(db().select().from(schema.material_receipts).all().some((x) => x.receipt_no === 'R261227-001')).toBe(false);
    expectBalancesMatchHistory();
  });

  it('受け入れできないもの：製品、換算できない単位・概算の単位、未来の入荷日、0の数量、外観NGで内容なし', async () => {
    const w = (lines: Record<string, unknown>[], extra = {}) => api('POST', 'receipts', receipt(lines, extra), U.warehouse);
    expect((await w([line('P001', '1', 'pc', { expiry_date: '2027-01-01' })])).status).toBe(422);
    expect((await w([line('M001', '1', 'box', { expiry_date: '2027-06-30' })])).status).toBe(422); // 小麦粉に箱の換算はない
    expect((await w([line('M004', '2', 'pc', { expiry_date: '2027-01-05' })])).status).toBe(422); // 鶏卵 個→g は概算（D-08）
    expect((await w([line('M001', '1', 'bag', { expiry_date: '2027-06-30' })], { received_on: '2026-12-28' })).status).toBe(422);
    expect((await w([line('M001', '0', 'bag', { expiry_date: '2027-06-30' })])).status).toBe(400);
    expect((await w([line('M001', '1', 'bag', { expiry_date: '2027-06-30', inspection: { appearance: 'ng', note: '' } })])).status).toBe(422);
    const ng = await w([line('M001', '1', 'bag', { expiry_date: '2027-06-30', inspection: { appearance: 'ng', note: '袋破れ' } })]);
    expect(ng.status).toBe(201);
  });

  it('倉庫と管理者だけが受け入れできる。入荷履歴は誰でも見られる', async () => {
    const body = receipt([line('M001', '1', 'bag', { expiry_date: '2027-06-30' })]);
    expect((await api('POST', 'receipts', body, U.office)).status).toBe(403);
    expect((await api('POST', 'receipts', body, U.floor1)).status).toBe(403);
    expect((await api('POST', 'receipts', body, U.warehouse)).status).toBe(201);
    const h = await api('GET', 'receipts?limit=5', undefined, U.office);
    expect(h.status).toBe(200);
    expect(h.data[0]).toMatchObject({ receipt_no: 'R261227-001', lot_no: 'M261227-001', item_code: 'M001' });
  });

  it('ラベル：QRにロット番号を入れ、期限未確認は区別できる。ロット番号でも検索できる', async () => {
    const r = await api('POST', 'receipts', receipt([line('M004', '5', 'kg')]), U.warehouse);
    const lot = r.data.lots[0];
    const label = (await api('GET', `lots/${lot.lot_id}/label`)).data;
    expect(label).toMatchObject({ lot_no: lot.lot_no, qr_text: lot.lot_no, item_name: '鶏卵', expiry_confirmed: false, supplier_name: supplier().name });
    expect(label.qr_svg).toContain('<svg');
    expect(label.allergens).toEqual(['卵']);
    expect(label.qty_text).toBe('5 kg');
    const found = await api('GET', `lots/by-no/${lot.lot_no}`);
    expect(found.data.lot.id).toBe(lot.lot_id);
    expect((await api('GET', 'lots/by-no/NOPE')).status).toBe(404);
  });
});

describe('I02 在庫一覧・期限の確認・保留', () => {
  it('品目別にFEFO（期限の早い順）。品目ごとの合計行・利用可能数・使用不可の理由を返す', async () => {
    const r = (await api('GET', 'stock')).data;
    const egg = r.rows.filter((x: any) => x.item_code === 'M004');
    expect(egg.map((x: any) => x.expiry_date)).toEqual([...egg.map((x: any) => x.expiry_date)].sort());
    expect(egg).toHaveLength(2);
    const tot = r.totals.find((x: any) => x.item_code === 'M004');
    expect(tot).toMatchObject({ qty: 14_000_000, allocated_qty: 0, reserved_qty: 0, available_qty: 14_000_000, lot_count: 2 });
    const kuro = r.rows.find((x: any) => x.item_code === 'M003' && !x.expiry_confirmed);
    expect(kuro).toMatchObject({ usable: false });
    expect(kuro.unusable_reasons.map((x: any) => x.code)).toEqual(['expiry_unconfirmed']);
    expect(r.rows.find((x: any) => x.item_code === 'M001')).toMatchObject({ usable: true, unusable_reasons: [] });
  });

  it('絞り込み：品目・区分・場所・期限範囲・状態・期限未確認。0在庫は既定で出さない', async () => {
    expect((await api('GET', `stock?item_id=${item('M004').id}`)).data.rows).toHaveLength(2);
    expect((await api('GET', 'stock?item_type=packaging')).data.rows.every((x: any) => x.item_type === 'packaging')).toBe(true);
    expect((await api('GET', `stock?location_id=${loc('WH-COLD').id}`)).data.rows.every((x: any) => x.location_code === 'WH-COLD')).toBe(true);
    const range = (await api('GET', 'stock?expiry_from=2027-01-01&expiry_to=2027-01-20')).data.rows;
    expect(range.length).toBeGreaterThan(0);
    expect(range.every((x: any) => x.expiry_date >= '2027-01-01' && x.expiry_date <= '2027-01-20')).toBe(true);
    expect((await api('GET', 'stock?unconfirmed=1')).data.rows).toHaveLength(1);
    expect((await api('GET', 'stock?status=hold')).data.rows).toHaveLength(0);
    expect((await api('GET', 'stock?q=鶏卵')).data.rows).toHaveLength(2);
    // 全量を使い切ったロットは既定では出ない
    const lot = lotByNo('M261222-001'); // 鶏卵（E1）
    t.handle.sqlite.prepare('UPDATE inventory_balances SET qty=0 WHERE lot_id=?').run(lot.id);
    expect((await api('GET', `stock?q=${lot.lot_no}`)).data.rows).toHaveLength(0);
    expect((await api('GET', `stock?q=${lot.lot_no}&include_zero=1`)).data.rows).toHaveLength(1);
  });

  it('期限の確認：確認者・日時・根拠を記録し、期限を直したら変更前後を操作ログに残す。確認後は使用可', async () => {
    const un = db().select().from(schema.lots).all().find((l) => !l.expiry_confirmed)!; // 黒糖（期限未確認）
    expect(un.lot_no).toBe('M261226-002');
    expect(un.expiry_confirmed).toBe(false);
    expect((await api('POST', `lots/${un.id}/expiry-confirm`, { expiry_date: '2027-06-01', basis: '外装表示' }, U.floor1)).status).toBe(403);
    expect((await api('POST', `lots/${un.id}/expiry-confirm`, { expiry_date: '2027-06-01', basis: ' ' }, U.warehouse)).status).toBe(400);
    expect((await api('POST', `lots/${un.id}/expiry-confirm`, { expiry_date: '2026-12-25', basis: '外装表示' }, U.warehouse)).status).toBe(422); // 入荷日より前
    const ok = await api('POST', `lots/${un.id}/expiry-confirm`, { expiry_date: '2027-06-01', basis: '外装表示' }, U.quality);
    expect(ok.status).toBe(200);
    expect(lotByNo(un.lot_no)).toMatchObject({ expiry_confirmed: true, expiry_date: '2027-06-01', expiry_basis: '外装表示', expiry_confirmed_by: U.quality });
    expect(lotByNo(un.lot_no).expiry_confirmed_at).toBeTruthy();
    const log = db().select().from(schema.audit_logs).all().find((x) => x.action === 'expiry_confirm' && x.entity_id === un.id)!;
    expect(log.before).toMatchObject({ expiry_date: un.expiry_date, expiry_confirmed: false });
    expect(log.after).toMatchObject({ expiry_date: '2027-06-01', expiry_confirmed: true, expiry_changed: true });
    expect((await api('GET', `stock?q=${un.lot_no}`)).data.rows[0]).toMatchObject({ usable: true });
    expect((await api('POST', `lots/${un.id}/expiry-confirm`, { expiry_date: '2027-06-01', basis: '外装表示' }, U.warehouse)).status).toBe(409); // 二重確認
  });

  it('期限が変わらない確認は expiry_changed=false', async () => {
    const un = db().select().from(schema.lots).all().find((l) => !l.expiry_confirmed)!;
    await api('POST', `lots/${un.id}/expiry-confirm`, { expiry_date: un.expiry_date, basis: '仕入先の連絡' }, U.warehouse);
    const log = db().select().from(schema.audit_logs).all().find((x) => x.action === 'expiry_confirm' && x.entity_id === un.id)!;
    expect(log.after).toMatchObject({ expiry_changed: false });
  });

  describe('保留と引当・投入予約の自動解除（D-21）', () => {
    /** 出荷の引当（allocated）と下書きの投入予約（reserved）を1つずつ作る。ステップ5・4の画面ができるまではデータで用意する */
    function fixtures(lotId: number, locId: number, allocQty: number, reserveQty: number) {
      const d = db();
      const so = d.insert(schema.sales_orders).values({ order_no: 'SO-T1', customer_id: d.select().from(schema.customers).get()!.id, order_date: '2026-12-27', ship_date: '2026-12-28', status: 'confirmed' }).returning().get();
      const sol = d.insert(schema.sales_order_lines).values({ sales_order_id: so.id, line_no: 1, item_id: item('M001').id, qty: allocQty }).returning().get();
      const sh = d.insert(schema.shipments).values({ shipment_no: 'SH-T1', sales_order_id: so.id, ship_date: '2026-12-28' }).returning().get();
      const sl = d.insert(schema.shipment_lines).values({ shipment_id: sh.id, sales_order_line_id: sol.id, lot_id: lotId, location_id: locId, qty: allocQty }).returning().get();
      reserveStock(d, lotId, locId, 'allocated', allocQty);
      const po = d.insert(schema.production_orders).values({ order_no: 'PO-T1', item_id: item('P001').id, planned_date: '2026-12-27', planned_qty: 1000, status: 'in_progress' }).returning().get();
      const pr = d.insert(schema.production_results).values({ production_order_id: po.id, business_date: '2026-12-27', started_at: '2026-12-27T09:00:00+09:00' }).returning().get();
      const pc = d.insert(schema.production_consumptions).values({ production_result_id: pr.id, lot_id: lotId, location_id: locId, qty: reserveQty, status: 'reserved' }).returning().get();
      reserveStock(d, lotId, locId, 'reserved', reserveQty);
      return { sol, sl, pc, so };
    }
    const flour = () => db().select().from(schema.lots).all().find((l) => l.item_id === item('M001').id)!;

    it('保留すると、そのロットの引当明細と投入予約が解除され、受注明細が要再引当になり、残高が減る', async () => {
      const lot = flour();
      const loc1 = db().select().from(schema.inventory_balances).all().find((b) => b.lot_id === lot.id)!.location_id;
      const f = fixtures(lot.id, loc1, 100_000, 50_000);
      expect(bal(lot.id, loc1)).toMatchObject({ allocated_qty: 100_000, reserved_qty: 50_000 });
      expectBalancesMatchHistory();

      expect((await api('POST', `lots/${lot.id}/hold`, { reason: '異物混入の疑い' }, U.floor1)).status).toBe(403);
      expect((await api('POST', `lots/${lot.id}/hold`, { reason: '' }, U.quality)).status).toBe(400);
      const r = await api('POST', `lots/${lot.id}/hold`, { reason: '異物混入の疑い' }, U.quality);
      expect(r.status).toBe(200);
      expect(r.data).toMatchObject({ released_allocations: 1, released_reservations: 1, order_lines: [{ id: f.sol.id, order_no: 'SO-T1', line_no: 1 }] });

      expect(db().select().from(schema.shipment_lines).where(eq(schema.shipment_lines.id, f.sl.id)).get()).toMatchObject({ status: 'released', release_reason: 'hold' });
      expect(db().select().from(schema.production_consumptions).where(eq(schema.production_consumptions.id, f.pc.id)).get()!.status).toBe('released');
      expect(db().select().from(schema.sales_order_lines).where(eq(schema.sales_order_lines.id, f.sol.id)).get()!.needs_reallocation).toBe(true);
      expect(bal(lot.id, loc1)).toMatchObject({ allocated_qty: 0, reserved_qty: 0 });
      expect(lotByNo(lot.lot_no)).toMatchObject({ status: 'hold', hold_reason: '異物混入の疑い', held_by: U.quality });
      expectBalancesMatchHistory();
      expect((await api('POST', `lots/${lot.id}/hold`, { reason: 'もう一度' }, U.quality)).status).toBe(409);
      expect((await api('GET', `stock?q=${lot.lot_no}`)).data.rows[0]).toMatchObject({ status: 'hold', usable: false });
    });

    it('保留解除は理由必須で、引当・投入予約は自動では戻さない', async () => {
      const lot = flour();
      const loc1 = db().select().from(schema.inventory_balances).all().find((b) => b.lot_id === lot.id)!.location_id;
      const f = fixtures(lot.id, loc1, 100_000, 50_000);
      await api('POST', `lots/${lot.id}/hold`, { reason: '確認' }, U.admin);
      expect((await api('POST', `lots/${lot.id}/release`, { reason: '' }, U.quality)).status).toBe(400);
      expect((await api('POST', `lots/${lot.id}/release`, { reason: '検査合格' }, U.quality)).status).toBe(200);
      expect(lotByNo(lot.lot_no)).toMatchObject({ status: 'available', hold_reason: null, held_by: null });
      expect(db().select().from(schema.shipment_lines).where(eq(schema.shipment_lines.id, f.sl.id)).get()!.status).toBe('released');
      expect(bal(lot.id, loc1)).toMatchObject({ allocated_qty: 0, reserved_qty: 0 });
      expect(db().select().from(schema.sales_order_lines).where(eq(schema.sales_order_lines.id, f.sol.id)).get()!.needs_reallocation).toBe(true);
      expect((await api('POST', `lots/${lot.id}/release`, { reason: '二重' }, U.quality)).status).toBe(409);
      expectBalancesMatchHistory();
    });

    it('保留中のロットでも調整・廃棄・移動はできる（判定の対象外）', async () => {
      const lot = flour();
      const loc1 = db().select().from(schema.inventory_balances).all().find((b) => b.lot_id === lot.id)!.location_id;
      await api('POST', `lots/${lot.id}/hold`, { reason: '隔離' }, U.quality);
      const mv = await api('POST', 'stock/operations', { kind: 'move', lot_id: lot.id, location_id: loc1, input_value: '1', input_unit_id: unit('bag').id, to_location_id: loc('WH-QUA').id }, U.warehouse);
      expect(mv.status).toBe(201);
      expectBalancesMatchHistory();
    });
  });
});

describe('I03 在庫調整・廃棄・移動', () => {
  const flour = () => db().select().from(schema.lots).all().find((l) => l.item_id === item('M001').id)!;
  const op = (body: Record<string, unknown>, user = U.warehouse) => api('POST', 'stock/operations', body, user);
  const flourLoc = () => loc('WH-RAW').id;
  const base = () => ({ lot_id: flour().id, location_id: flourLoc(), input_unit_id: unit('bag').id });

  it('調整：増減とも受払に入力値・単位・理由を残し、残高と一致する。理由なしは拒否', async () => {
    const b0 = bal(flour().id, flourLoc()).qty; // 10袋＝250,000g
    expect((await op({ ...base(), kind: 'adjust', direction: 'decrease', input_value: '1' })).status).toBe(422); // 理由なし
    const dec = await op({ ...base(), kind: 'adjust', direction: 'decrease', input_value: '0.5', reason_category: '棚卸差異', reason_text: '実数が少なかった' });
    expect(dec.status).toBe(201);
    expect(bal(flour().id, flourLoc()).qty).toBe(b0 - 12_500_000);
    const tx = db().select().from(schema.inventory_transactions).where(eq(schema.inventory_transactions.id, dec.data.tx_ids[0])).get()!;
    expect(tx).toMatchObject({ tx_type: 'adjust', qty: -12_500_000, input_qty: 500, input_unit_id: unit('bag').id, reason: '棚卸差異：実数が少なかった', user_id: U.warehouse });
    const inc = await op({ ...base(), kind: 'adjust', direction: 'increase', input_value: '2', reason_category: '棚卸差異' });
    expect(inc.status).toBe(201);
    expect(bal(flour().id, flourLoc()).qty).toBe(b0 - 12_500_000 + 50_000_000);
    expectBalancesMatchHistory();
  });

  it('廃棄：理由必須。一部の廃棄ではロットは使えるまま、全量廃棄でロットが廃棄済みになる', async () => {
    expect((await op({ ...base(), kind: 'dispose', input_value: '1' })).status).toBe(422);
    expect((await op({ ...base(), kind: 'dispose', input_value: '1', reason_category: 'その他' })).status).toBe(422);
    const part = await op({ ...base(), kind: 'dispose', input_value: '1', reason_category: '品質不良' });
    expect(part.status).toBe(201);
    expect(part.data.lot_disposed).toBe(false);
    expect(lotByNo(flour().lot_no).status).toBe('available');
    const all = await op({ ...base(), kind: 'dispose', input_value: '9', reason_category: '期限切れ' });
    expect(all.data.lot_disposed).toBe(true);
    expect(lotByNo(flour().lot_no).status).toBe('disposed');
    expect(bal(flour().id, flourLoc()).qty).toBe(0);
    expect((await op({ ...base(), kind: 'adjust', direction: 'increase', input_value: '1', reason_category: '棚卸差異' })).status).toBe(409); // 廃棄済み
    expectBalancesMatchHistory();
  });

  it('移動：出庫と入庫の2本の受払（対の記録）。同じロットが複数の場所に分かれ、場所ごとの数量が見える', async () => {
    const r = await op({ ...base(), kind: 'move', input_value: '4', to_location_id: loc('WH-QUA').id, reason_category: '隔離' });
    expect(r.status).toBe(201);
    const [out, inn] = r.data.tx_ids.map((id: number) => db().select().from(schema.inventory_transactions).where(eq(schema.inventory_transactions.id, id)).get()!);
    expect(out).toMatchObject({ tx_type: 'move_out', location_id: flourLoc(), qty: -100_000_000, input_qty: 4000 });
    expect(inn).toMatchObject({ tx_type: 'move_in', location_id: loc('WH-QUA').id, qty: 100_000_000, ref_type: 'inventory_transactions', ref_id: out.id });
    expect(bal(flour().id, flourLoc()).qty).toBe(150_000_000);
    expect(bal(flour().id, loc('WH-QUA').id).qty).toBe(100_000_000);
    const d = (await api('GET', `lots/${flour().id}`)).data;
    expect(d.balances.map((x: any) => [x.location_code, x.qty])).toEqual([['WH-RAW', 150_000_000], ['WH-QUA', 100_000_000]]); // 既定場所が先
    expect(d.total_qty).toBe(250_000_000);
    // 2か所に分かれた在庫は一覧でも別の行
    expect((await api('GET', `stock?q=${flour().lot_no}`)).data.rows).toHaveLength(2);
    // 別の場所の数量を、場所を指定して操作できる
    expect((await op({ lot_id: flour().id, location_id: loc('WH-QUA').id, kind: 'dispose', input_value: '4', input_unit_id: unit('bag').id, reason_category: '品質不良' })).status).toBe(201);
    expect((await op({ ...base(), kind: 'move', input_value: '1', to_location_id: flourLoc() })).status).toBe(422); // 同じ場所
    expect((await op({ lot_id: flour().id, location_id: loc('WH-SHIP').id, kind: 'dispose', input_value: '1', input_unit_id: unit('bag').id, reason_category: '品質不良' })).status).toBe(422); // その場所にない
    expectBalancesMatchHistory();
  });

  it('引当・投入予約で確保中の数量は減らせない・移せない。解除すれば操作できる', async () => {
    const lot = flour();
    reserveStock(db(), lot.id, flourLoc(), 'allocated', 150_000_000);
    reserveStock(db(), lot.id, flourLoc(), 'reserved', 50_000_000); // 250,000,000 のうち利用可能は 50,000,000（2袋）
    const over = await op({ ...base(), kind: 'dispose', input_value: '3', reason_category: '期限切れ' });
    expect(over.status).toBe(409);
    expect(over.data.error).toContain('確保中');
    expect((await op({ ...base(), kind: 'move', input_value: '3', to_location_id: loc('WH-QUA').id })).status).toBe(409);
    expect((await op({ ...base(), kind: 'adjust', direction: 'decrease', input_value: '3', reason_category: '棚卸差異' })).status).toBe(409);
    expect((await op({ ...base(), kind: 'dispose', input_value: '2', reason_category: '期限切れ' })).status).toBe(201); // 利用可能数ちょうど
    // 失敗した操作は何も残さない
    expect(bal(lot.id, flourLoc())).toMatchObject({ qty: 200_000_000, allocated_qty: 150_000_000, reserved_qty: 50_000_000 });
  });

  it('入力の検査：単位換算（概算・端数の個数）と権限', async () => {
    expect((await op({ ...base(), kind: 'dispose', input_value: '1', reason_category: '期限切れ' }, U.office)).status).toBe(403);
    expect((await op({ ...base(), kind: 'dispose', input_value: '1', reason_category: '期限切れ' }, U.quality)).status).toBe(403);
    const egg = db().select().from(schema.lots).all().find((l) => l.item_id === item('M004').id)!;
    const eggLoc = db().select().from(schema.inventory_balances).all().find((b) => b.lot_id === egg.id)!.location_id;
    expect((await op({ lot_id: egg.id, location_id: eggLoc, kind: 'dispose', input_value: '2', input_unit_id: unit('pc').id, reason_category: '破損・汚損' })).status).toBe(422); // 個→g は概算
    expect((await op({ lot_id: egg.id, location_id: eggLoc, kind: 'dispose', input_value: '200', input_unit_id: unit('g').id, reason_category: '破損・汚損' })).status).toBe(201);
    expect((await op({ ...base(), lot_id: 9999, kind: 'dispose', input_value: '1', reason_category: '期限切れ' })).status).toBe(404);
  });

  it('いろいろな操作を重ねても、残高は履歴からの再計算と一致する', async () => {
    await api('POST', 'receipts', receipt([line('M001', '3', 'bag', { expiry_date: '2027-06-30' }), line('M004', '2', 'kg')]), U.warehouse);
    const lot = flour();
    await op({ ...base(), kind: 'move', input_value: '2', to_location_id: loc('WH-QUA').id });
    await op({ ...base(), kind: 'adjust', direction: 'decrease', input_value: '1', reason_category: '棚卸差異' });
    await op({ ...base(), kind: 'dispose', input_value: '1', reason_category: '品質不良' });
    await api('POST', `lots/${lot.id}/hold`, { reason: '確認' }, U.quality);
    await api('POST', `lots/${lot.id}/release`, { reason: '問題なし' }, U.quality);
    const un = db().select().from(schema.lots).all().find((l) => !l.expiry_confirmed)!;
    await api('POST', `lots/${un.id}/expiry-confirm`, { expiry_date: '2027-05-01', basis: '規格書' }, U.warehouse);
    expectBalancesMatchHistory();
    expect((await api('GET', 'stock/balance-check')).data).toEqual({ ok: true, diffs: [] });
  });
});

describe('残高の再計算（D-01）', () => {
  it('リセット直後のシードは履歴と一致している', async () => {
    expectBalancesMatchHistory();
    expect((await api('GET', 'stock/balance-check')).data.ok).toBe(true);
  });

  it('残高が履歴とずれたら検出でき、管理者の再計算で直る（直したことは操作ログに残る）', async () => {
    const lot = db().select().from(schema.lots).get()!;
    const b = db().select().from(schema.inventory_balances).all().find((x) => x.lot_id === lot.id)!;
    t.handle.sqlite.prepare('UPDATE inventory_balances SET qty = qty + 5000, reserved_qty = 3000 WHERE id = ?').run(b.id);
    db().insert(schema.inventory_balances).values({ lot_id: lot.id, location_id: loc('WH-SHIP').id, qty: 777 }).run(); // 履歴にない残高
    const chk = (await api('GET', 'stock/balance-check')).data;
    expect(chk.ok).toBe(false);
    expect(chk.diffs).toHaveLength(2);
    expect((await api('POST', 'stock/balance-rebuild', {}, U.warehouse)).status).toBe(403);
    const fixed = await api('POST', 'stock/balance-rebuild', {}, U.admin);
    expect(fixed.data.fixed).toBe(2);
    expect(bal(lot.id, b.location_id)).toMatchObject({ qty: b.qty, reserved_qty: 0 });
    expect(bal(lot.id, loc('WH-SHIP').id).qty).toBe(0);
    expectBalancesMatchHistory();
    expect(db().select().from(schema.audit_logs).all().some((x) => x.entity === 'inventory_balances' && x.action === 'update')).toBe(true);
  });

  it('引当・投入予約も明細から復元する（明細を持つ残高が壊れても直る）', async () => {
    const lot = db().select().from(schema.lots).all().find((l) => l.item_id === item('M001').id)!;
    const b = db().select().from(schema.inventory_balances).all().find((x) => x.lot_id === lot.id)!;
    const d = db();
    const so = d.insert(schema.sales_orders).values({ order_no: 'SO-R', customer_id: d.select().from(schema.customers).get()!.id, order_date: '2026-12-27', ship_date: '2026-12-28', status: 'confirmed' }).returning().get();
    const sol = d.insert(schema.sales_order_lines).values({ sales_order_id: so.id, line_no: 1, item_id: lot.item_id, qty: 10_000 }).returning().get();
    const sh = d.insert(schema.shipments).values({ shipment_no: 'SH-R', sales_order_id: so.id, ship_date: '2026-12-28' }).returning().get();
    d.insert(schema.shipment_lines).values({ shipment_id: sh.id, sales_order_line_id: sol.id, lot_id: lot.id, location_id: b.location_id, qty: 10_000 }).run();
    // 明細は作ったが残高に反映していない（食い違い）
    expect(verifyBalances(d)).toHaveLength(1);
    await api('POST', 'stock/balance-rebuild', {}, U.admin);
    expect(bal(lot.id, b.location_id).allocated_qty).toBe(10_000);
    expectBalancesMatchHistory();
  });
});

describe('含有未確定ロットは使用可否判定で使用不可（D-21・申し送り）', () => {
  it('期首の含有未確定ロットは一覧で使用不可（要確認）。含有を確認すると使用可になる', async () => {
    const d = db();
    const lot = d.insert(schema.lots).values({
      lot_no: 'O261227-001', item_id: item('P001').id, origin: 'opening', opening_source_key: 'T-1', made_on: '2026-12-20', expiry_date: '2027-01-08', usable_from: '2026-12-20',
      allergen_ids: [], allergens_confirmed: false,
    }).returning().get();
    d.insert(schema.inventory_balances).values({ lot_id: lot.id, location_id: loc('WH-PRD').id, qty: 48_000 }).run();
    d.insert(schema.inventory_transactions).values({ occurred_at: '2026-12-27T09:00:00+09:00', tx_type: 'opening', lot_id: lot.id, location_id: loc('WH-PRD').id, qty: 48_000 }).run();
    const row = () => api('GET', `stock?q=${lot.lot_no}`).then((r) => r.data.rows[0]);
    expect(await row()).toMatchObject({ usable: false, allergens_confirmed: false });
    expect((await row()).unusable_reasons.map((x: any) => x.code)).toEqual(['allergens_unconfirmed']);
    expect((await api('PUT', `lots/${lot.id}/allergens`, { allergen_ids: [], reason: '旧ロットの表示を確認' }, U.quality)).status).toBe(200);
    expect(await row()).toMatchObject({ usable: true, allergens_confirmed: true });
    expectBalancesMatchHistory();
  });

  it('入荷した原材料ロットは含有確定で、使用可の状態から始まる（期限確認済みの場合）', async () => {
    const r = await api('POST', 'receipts', receipt([line('M004', '1', 'kg', { expiry_date: '2027-01-05' })]), U.warehouse);
    expect((await api('GET', `stock?q=${r.data.lots[0].lot_no}`)).data.rows[0]).toMatchObject({ usable: true, allergens_confirmed: true });
  });
});

describe('日付送りと期限切れ', () => {
  it('業務日付を期限の翌日まで進めると、一覧は期限切れの色分け・使用不可になる（期限日当日までは可）', async () => {
    const egg = db().select().from(schema.lots).all().find((l) => l.item_id === item('M004').id && l.lot_no === 'M261222-001')!;
    expect(egg.expiry_date).toBe('2027-01-05');
    const rowOf = async () => (await api('GET', `stock?q=${egg.lot_no}`)).data.rows[0];
    await api('POST', 'demo/advance', { days: 9 }); // 2027-01-05：期限当日
    expect(await rowOf()).toMatchObject({ expiry_state: 'warning', usable: true, days_left: 0 });
    await api('POST', 'demo/advance', { days: 1 }); // 2027-01-06
    const r = await rowOf();
    expect(r).toMatchObject({ expiry_state: 'expired', usable: false });
    expect(r.unusable_reasons.map((x: any) => x.code)).toContain('expired');
  });
});
