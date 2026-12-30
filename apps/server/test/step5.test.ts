// ステップ5：出荷（H01 出荷引当・H02 出荷確定・出荷取消）と D-47（O02の引当解除済み明細）。設計書 7章ステップ5、3.8、D-05・D-06・D-21・D-24・D-25・D-31・D-47、
// 4.4項3 (a)〜(g)・4.4項8 (n)（H01側）・4.4項10。判定・並びの規則そのものは domain（allocation／lots／demand-order）。ここはDBとAPIを実際の操作で確かめる。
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
  lotSeq = 0;
});

const db = () => t.handle.db;
const item = (code: string) => db().select().from(schema.items).where(eq(schema.items.code, code)).get()!;
const unit = (code: string) => db().select().from(schema.units).where(eq(schema.units.code, code)).get()!;
const cust = (code: string) => db().select().from(schema.customers).where(eq(schema.customers.code, code)).get()!;
const loc = (code: string) => db().select().from(schema.locations).where(eq(schema.locations.code, code)).get()!;
const lotNo = (no: string) => db().select().from(schema.lots).where(eq(schema.lots.lot_no, no)).get()!;
const balance = (lotId: number, locationId: number) => db().select().from(schema.inventory_balances)
  .where(and(eq(schema.inventory_balances.lot_id, lotId), eq(schema.inventory_balances.location_id, locationId))).get()!;
const slines = (status?: 'allocated' | 'shipped' | 'released' | 'cancelled') => db().select().from(schema.shipment_lines).all().filter((x) => !status || x.status === status);
const txs = (type: string) => db().select().from(schema.inventory_transactions).all().filter((x) => x.tx_type === type);
const soLine = (id: number) => db().select().from(schema.sales_order_lines).where(eq(schema.sales_order_lines.id, id)).get()!;
const balanceOk = () => expect(verifyBalances(db())).toEqual([]);
const pc = (n: number) => n * 1000;

/** 製品ロットを直接用意する（製造はステップ4。ここは出荷の入力データ）。含有は確認の記録つき */
let lotSeq = 0;
function addLot(code: string, units: number, madeOff: number, expiryOff: number | null, o: { usableOff?: number; locationCode?: string; status?: 'available' | 'hold'; name?: string } = {}) {
  const it = item(code);
  lotSeq++;
  const lot = db().insert(schema.lots).values({
    lot_no: o.name ?? `L${String(lotSeq).padStart(2, '0')}-T5`, item_id: it.id, origin: 'opening', opening_source_key: `T5-${lotSeq}`, made_on: d(madeOff), expiry_type: 'best_before',
    expiry_date: expiryOff === null ? null : d(expiryOff), usable_from: d(o.usableOff ?? madeOff), expiry_confirmed: true, allergen_ids: [],
    allergens_confirmed: true, allergens_confirmed_by: U.admin, allergens_confirmed_at: `${D}T08:00:00+09:00`, status: o.status ?? 'available',
  }).returning().get();
  const locationId = o.locationCode ? loc(o.locationCode).id : it.default_location_id!;
  db().insert(schema.inventory_balances).values({ lot_id: lot.id, location_id: locationId, qty: pc(units) }).run();
  db().insert(schema.inventory_transactions).values({ occurred_at: `${D}T08:00:00+09:00`, tx_type: 'opening', lot_id: lot.id, location_id: locationId, qty: pc(units) }).run();
  return lot;
}

/** 受注を登録して確定（事務）。戻り値は受注（明細つき） */
async function mkOrder(customer: string, lines: [string, number][], o: { ship?: number; orderOff?: number; note?: string } = {}) {
  const r = await api('POST', 'orders', {
    customer_id: cust(customer).id, order_date: d(o.orderOff ?? 0), ship_date: d(o.ship ?? 0), note: o.note ?? '', confirm: true,
    lines: lines.map(([code, n]) => ({ item_id: item(code).id, input_value: String(n), input_unit_id: unit('pc').id })),
  }, U.office);
  expect(r.status, JSON.stringify(r.data)).toBe(201);
  return r.data as { id: number; order_no: string; lines: { id: number; item_id: number; line_no: number }[] };
}

const autoAllocate = (body: Record<string, unknown> = {}, user = U.shipping) => api('POST', 'h01/auto-allocate', body, user);
const h01 = async () => (await api('GET', 'h01/lines', undefined, U.shipping)).data.lines as any[];
const h01Line = async (lineId: number) => (await h01()).find((l) => l.sales_order_line_id === lineId)!;
const shipments = async (status = 'all') => (await api('GET', `h02/shipments?status=${status}`, undefined, U.shipping)).data.shipments as any[];
const advance = async (days: number) => expect((await api('POST', 'demo/advance', { days }, U.admin)).status).toBe(200);

describe('H01 自動引当：FEFO・場所の順・並び・欠品', () => {
  it('期限の早いロットから引き当てる：fefo_rank 1、前のロットを使い切って次へ進んでも順位1。残高の引当数・状態・操作ログが一致し、出荷（権限）だけが操作できる', async () => {
    const early = addLot('P001', 30, -5, 10);
    const late = addLot('P001', 100, -2, 15);
    const o = await mkOrder('C003', [['P001', 48]]);
    // 権限：事務は引当できない
    expect((await autoAllocate({}, U.office)).status).toBe(403);
    const r = await autoAllocate();
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data).toMatchObject({ allocated_lines: 1, allocated_qty: pc(48), shortages: [] });
    const al = slines('allocated');
    expect(al.map((x) => [x.lot_id, x.qty, x.fefo_rank])).toEqual([[early.id, pc(30), 1], [late.id, pc(18), 1]]);
    expect(balance(early.id, item('P001').default_location_id!).allocated_qty).toBe(pc(30));
    expect(balance(late.id, item('P001').default_location_id!).allocated_qty).toBe(pc(18));
    expect((await h01Line(o.lines[0]!.id))).toMatchObject({ allocated_qty: pc(48), unallocated_qty: 0, state: 'full', shortage_qty: 0 });
    expect(db().select().from(schema.audit_logs).all().some((x) => x.action === 'allocate' && x.entity === 'shipments')).toBe(true);
    balanceOk();
    // 2回目は引当済みなので何も増えない
    const again = await autoAllocate();
    expect(again.data).toMatchObject({ allocated_lines: 0, allocated_qty: 0 });
    expect(slines('allocated')).toHaveLength(2);
  });

  it('同じロットが複数の場所にあれば、出荷待ち → 既定場所 → その他の順（4.4項9）。場所の選び方は順位に影響しない', async () => {
    const lot = addLot('P001', 40, -3, 12);
    const ship = loc('WH-SHIP');
    db().insert(schema.inventory_balances).values({ lot_id: lot.id, location_id: ship.id, qty: pc(10) }).run();
    db().insert(schema.inventory_transactions).values({ occurred_at: `${D}T08:00:00+09:00`, tx_type: 'opening', lot_id: lot.id, location_id: ship.id, qty: pc(10) }).run();
    await mkOrder('C003', [['P001', 48]]);
    const r = await autoAllocate();
    expect(r.status).toBe(200);
    const al = slines('allocated').sort((a, b) => a.id - b.id);
    expect(al.map((x) => [x.location_id, x.qty, x.fefo_rank])).toEqual([[ship.id, pc(10), 1], [item('P001').default_location_id!, pc(38), 1]]);
    balanceOk();
  });

  it('在庫が足りない明細は欠品：引当できた分だけ引き当て、欠品数を返す。投入予約の分は引き当てない（実在庫 ≥ 引当＋投入予約）', async () => {
    const lot = addLot('P001', 60, -3, 12);
    // 投入予約（T03）で 20個を確保済みにする：引当できるのは 40個まで
    db().update(schema.inventory_balances).set({ reserved_qty: pc(20) }).where(eq(schema.inventory_balances.lot_id, lot.id)).run();
    const o = await mkOrder('C003', [['P001', 48]]);
    const before = await h01Line(o.lines[0]!.id);
    expect(before).toMatchObject({ shortage_qty: pc(8), proposed_qty: pc(40) });
    const r = await autoAllocate();
    expect(r.data.allocated_qty).toBe(pc(40));
    expect(r.data.shortages).toEqual([{ sales_order_line_id: o.lines[0]!.id, order_no: o.order_no, line_no: 1, shortage_qty: pc(8) }]);
    expect(await h01Line(o.lines[0]!.id)).toMatchObject({ allocated_qty: pc(40), unallocated_qty: pc(8), state: 'partial', shortage_qty: pc(8) });
    // 実在庫 ≥ 引当＋投入予約 が保たれている（投入予約は直接書いたので、履歴との再計算の照合は引当数だけ見る）
    expect(balance(lot.id, item('P001').default_location_id!)).toMatchObject({ qty: pc(60), allocated_qty: pc(40), reserved_qty: pc(20) });
  });
});

describe('H01 候補の表示と手動の引当（D-05・D-21）', () => {
  it('使用可否を通らないロットは除外理由つきで候補に出る（保留・期限切れ・使用可能日前・納品期限）。選ぶこともできない', async () => {
    const ok = addLot('P001', 100, -3, 12);
    addLot('P001', 100, -3, 12, { status: 'hold' });
    addLot('P001', 100, -20, -1); // 期限切れ（D−1）
    addLot('P001', 100, -1, 18, { usableOff: 5 }); // 使用可能日 D+5
    // C001：最低残存率 2/3。製造 D−30・期限 D+3（残3日／全33日）は不可
    const bad = addLot('P001', 100, -30, 3);
    const o = await mkOrder('C001', [['P001', 10]]);
    const c = await api('GET', `h01/lines/${o.lines[0]!.id}/candidates`, undefined, U.shipping);
    expect(c.status).toBe(200);
    const byLot = new Map<number, any>(c.data.candidates.map((x: any) => [x.lot_id, x]));
    expect(c.data.candidates.filter((x: any) => x.usable).map((x: any) => x.lot_id)).toEqual([ok.id]);
    const codes = (name: string) => byLot.get(lotNo(name).id).reasons.map((r: any) => r.code);
    expect(codes('L02-T5')).toEqual(['hold']);
    expect(codes('L03-T5')).toContain('expired');
    expect(codes('L04-T5')).toContain('not_yet_usable');
    expect(byLot.get(bad.id).reasons.map((r: any) => r.code)).toEqual(['delivery_shelf_life']);
    expect(byLot.get(bad.id).usable).toBe(false);
    // 使えるロットの前に並び、使えないものは後（グレー表示）
    expect(c.data.candidates[0].lot_id).toBe(ok.id);
    // 使用不可のロットは理由を入れても選べない（D-05）
    for (const name of ['L02-T5', 'L03-T5', 'L04-T5']) {
      const r = await api('POST', 'h01/allocate', { sales_order_line_id: o.lines[0]!.id, picks: [{ lot_id: lotNo(name).id, location_id: item('P001').default_location_id!, input_value: '5', override_reason: '急ぎのため' }] }, U.shipping);
      expect(r.status, name).toBe(422);
      expect(r.data.error).toContain('引当できません');
    }
    const r2 = await api('POST', 'h01/allocate', { sales_order_line_id: o.lines[0]!.id, picks: [{ lot_id: bad.id, location_id: item('P001').default_location_id!, input_value: '5', override_reason: '急ぎ' }] }, U.shipping);
    expect(r2.status).toBe(422);
    expect(slines()).toHaveLength(0);
  });

  it('明細ごとの引当：提案外のロット（順位2）は理由が必須。引当ロットの変更（replace）は元の引当を解除済みとして残し、新しい出荷明細を作る。数量超過は拒否', async () => {
    const first = addLot('P001', 100, -5, 10);
    const second = addLot('P001', 100, -2, 15);
    const o = await mkOrder('C003', [['P001', 20]]);
    const lid = o.lines[0]!.id;
    const loc1 = item('P001').default_location_id!;
    // 順位2は理由必須
    const noReason = await api('POST', 'h01/allocate', { sales_order_line_id: lid, picks: [{ lot_id: second.id, location_id: loc1, input_value: '20' }] }, U.shipping);
    expect(noReason.status).toBe(422);
    expect(noReason.data.error).toContain('理由');
    // 数量超過
    const over = await api('POST', 'h01/allocate', { sales_order_line_id: lid, picks: [{ lot_id: first.id, location_id: loc1, input_value: '21' }] }, U.shipping);
    expect(over.status).toBe(422);
    // 第1候補は理由不要
    const ok1 = await api('POST', 'h01/allocate', { sales_order_line_id: lid, picks: [{ lot_id: first.id, location_id: loc1, input_value: '20' }] }, U.shipping);
    expect(ok1.status, JSON.stringify(ok1.data)).toBe(201);
    const firstShipmentLineId = slines('allocated')[0]!.id;
    // ロット変更：理由つきで第2候補へ
    const ch = await api('POST', 'h01/allocate', { sales_order_line_id: lid, replace: true, picks: [{ lot_id: second.id, location_id: loc1, input_value: '20', override_reason: '開封済みを先に出す' }] }, U.shipping);
    expect(ch.status, JSON.stringify(ch.data)).toBe(201);
    const all = slines();
    expect(all.find((x) => x.id === firstShipmentLineId)).toMatchObject({ status: 'released', release_reason: 'manual', lot_id: first.id });
    const now = slines('allocated');
    expect(now).toHaveLength(1);
    expect(now[0]).toMatchObject({ lot_id: second.id, fefo_rank: 2, override_reason: '開封済みを先に出す' });
    expect(balance(first.id, loc1).allocated_qty).toBe(0);
    expect(balance(second.id, loc1).allocated_qty).toBe(pc(20));
    balanceOk();
  });

  it('引当解除：引当中の明細だけ解除でき、解除済みとして残る。残高の引当数が戻る', async () => {
    const lot = addLot('P001', 100, -3, 12);
    const o = await mkOrder('C003', [['P001', 10]]);
    await autoAllocate();
    const sl = slines('allocated')[0]!;
    const r = await api('POST', `h01/shipment-lines/${sl.id}/release`, { reason: '得意先の都合' }, U.shipping);
    expect(r.status).toBe(200);
    expect(slines().find((x) => x.id === sl.id)).toMatchObject({ status: 'released', release_reason: 'manual' });
    expect(balance(lot.id, item('P001').default_location_id!).allocated_qty).toBe(0);
    expect((await api('POST', `h01/shipment-lines/${sl.id}/release`, {}, U.shipping)).status).toBe(409);
    expect((await h01Line(o.lines[0]!.id)).state).toBe('none');
    balanceOk();
  });
});

describe('4.4項3 受入条件（引当・出荷確定）', () => {
  /** 栗あんまんじゅうの1ロットを10個引当て、出荷の伝票IDを返す */
  async function allocatedShipment(units = 48, o: { lotExpiry?: number } = {}) {
    const lot = addLot('P001', 100, -3, o.lotExpiry ?? 12);
    const order = await mkOrder('C003', [['P001', units]]);
    expect((await autoAllocate()).status).toBe(200);
    const sh = (await shipments('allocated'))[0]!;
    return { lot, order, sh };
  }

  it('(a) 引当 → 保留 → 同じロットのQRで確定を試すと拒否され、払出しはゼロ。引当は解除（hold）され、受注明細は要再引当', async () => {
    const { lot, order, sh } = await allocatedShipment();
    const hold = await api('POST', `lots/${lot.id}/hold`, { reason: '異物混入の疑い' }, U.quality);
    expect(hold.status, JSON.stringify(hold.data)).toBe(200);
    expect(slines().map((x) => [x.status, x.release_reason])).toEqual([['released', 'hold']]);
    expect(soLine(order.lines[0]!.id).needs_reallocation).toBe(true);
    // 保留中のロットのQR：出荷できません（理由）
    const scan = await api('POST', `h02/shipments/${sh.id}/scan`, { lot_no: lot.lot_no }, U.shipping);
    expect(scan.status).toBe(409);
    expect(scan.data.error).toContain('出荷できません');
    expect(scan.data.error).toContain('保留');
    expect(scan.data.error).toContain('異物混入の疑い');
    // 確定を試す：拒否・払出しゼロ
    const conf = await api('POST', `h02/shipments/${sh.id}/confirm`, {}, U.shipping);
    expect(conf.status).toBe(409);
    expect(txs('ship')).toHaveLength(0);
    expect(balance(lot.id, item('P001').default_location_id!).qty).toBe(pc(100));
    expect(soLine(order.lines[0]!.id)).toMatchObject({ shipped_qty: 0, status: 'open', needs_reallocation: true });
    expect((await h01Line(order.lines[0]!.id)).state).toBe('realloc');
    balanceOk();
  });

  it('(b) 引当後に業務日付を期限の翌日へ進めて確定すると拒否され、払出しゼロ（期限日当日までは確定できる）', async () => {
    const { lot, sh } = await allocatedShipment(48, { lotExpiry: 2 }); // 期限 D+2
    // 照合（ピッキング）は期限日当日の D+2 まではできる
    await advance(2);
    expect(getBusinessDate(db())).toBe(d(2));
    expect((await api('POST', `h02/shipments/${sh.id}/scan`, { lot_no: lot.lot_no }, U.shipping)).status).toBe(200);
    await advance(1); // D+3：期限の翌日
    const conf = await api('POST', `h02/shipments/${sh.id}/confirm`, {}, U.shipping);
    expect(conf.status).toBe(409);
    expect(conf.data.details.failures[0].reasons.join('')).toContain('期限');
    expect(txs('ship')).toHaveLength(0);
    expect(balance(lot.id, item('P001').default_location_id!).qty).toBe(pc(100));
    expect(slines('allocated')).toHaveLength(1);
    balanceOk();
  });

  it('(b) 期限日当日までは確定できる（期限日当日は可）', async () => {
    const { sh, lot } = await allocatedShipment(48, { lotExpiry: 2 });
    await advance(2);
    expect((await api('POST', `h02/shipments/${sh.id}/scan`, { lot_no: lot.lot_no }, U.shipping)).status).toBe(200);
    const conf = await api('POST', `h02/shipments/${sh.id}/confirm`, {}, U.shipping);
    expect(conf.status, JSON.stringify(conf.data)).toBe(200);
    expect(conf.data).toMatchObject({ status: 'shipped', ship_date: d(2) });
  });

  it('D-06 納品期限：引当後に業務日付が進んで得意先の最低残存率を割ると、確定は拒否される（得意先の納品期限を再判定）', async () => {
    // C001：最低残存率 2/3。製造 D−10・期限 D+20（全30日）は D で残20日＝2/3 ちょうどで合格
    const lot = addLot('P001', 100, -10, 20);
    const o = await mkOrder('C001', [['P001', 10]]);
    expect((await autoAllocate()).status).toBe(200);
    expect(slines('allocated')).toHaveLength(1);
    const sh = (await shipments('allocated'))[0]!;
    expect((await api('POST', `h02/shipments/${sh.id}/scan`, { lot_no: lot.lot_no }, U.shipping)).data.result).toBe('ok');
    await advance(1); // 残19日 → 19×3＝57 ＜ 30×2＝60
    expect((await api('POST', `h02/shipments/${sh.id}/scan`, { lot_no: lot.lot_no }, U.shipping)).status).toBe(409);
    expect((await api('POST', `h02/shipments/${sh.id}/confirm`, {}, U.shipping)).status).toBe(409);
    expect(txs('ship')).toHaveLength(0);
    void o;
  });

  it('(d) 提案外の理由を入力しても (a)(b) は越えられない：使用不可のロットは理由つきでも選べず、確定時の再判定も通らない', async () => {
    const { lot, sh } = await allocatedShipment();
    await api('POST', `lots/${lot.id}/hold`, { reason: '保留' }, U.quality);
    const o2 = await mkOrder('C003', [['P001', 10]]);
    const r = await api('POST', 'h01/allocate', { sales_order_line_id: o2.lines[0]!.id, picks: [{ lot_id: lot.id, location_id: item('P001').default_location_id!, input_value: '10', override_reason: '特例' }] }, U.shipping);
    expect(r.status).toBe(422);
    expect((await api('POST', `h02/shipments/${sh.id}/confirm`, {}, U.shipping)).status).toBe(409);
    expect(txs('ship')).toHaveLength(0);
  });

  it('(e) リードタイム2日の製品を D に登録（使用可能日 D+2）：出荷日 D・D+1 の受注には候補に出ず（出荷可能日前）、D+2 の受注には出る', async () => {
    const lot = addLot('P001', 100, 0, 20, { usableOff: 2 });
    const o0 = await mkOrder('C003', [['P001', 10]], { ship: 0 });
    const o1 = await mkOrder('C003', [['P001', 10]], { ship: 1 });
    const o2 = await mkOrder('C003', [['P001', 10]], { ship: 2 });
    const cand = async (id: number) => (await api('GET', `h01/lines/${id}/candidates`, undefined, U.shipping)).data;
    for (const o of [o0, o1]) {
      const c = await cand(o.lines[0]!.id);
      // 業務日付 D では、出荷日 D・D+1 の受注の判定日はそれぞれ D・D+1 → 使用可能日 D+2 より前
      expect(c.candidates.map((x: any) => [x.lot_id, x.usable, x.reasons.map((r: any) => r.code)])).toEqual([[lot.id, false, ['not_yet_usable']]]);
    }
    // D+2 の受注：判定日 D+2 → 使える（業務日付が D のままでも、出荷日 D+2 の受注の判定日は D+2）
    const c2 = await cand(o2.lines[0]!.id);
    expect(c2.judge_date).toBe(d(2));
    expect(c2.candidates.map((x: any) => [x.lot_id, x.usable])).toEqual([[lot.id, true]]);
    // 自動引当：D+2 の受注だけに引き当てる
    const r = await autoAllocate();
    expect(r.data.allocated_lines).toBe(1);
    expect(slines('allocated').map((x) => x.sales_order_line_id)).toEqual([o2.lines[0]!.id]);
    expect(r.data.shortages.map((x: any) => x.sales_order_line_id).sort()).toEqual([o0.lines[0]!.id, o1.lines[0]!.id].sort());
  });

  it('(g) 出荷日を過ぎた受注：出荷日 T の受注（48個）に、T に製造・使用可能日 T+2 のロットは、業務日付 T・T+1 では候補に出ず、T+2 では判定日 T+2 で引当・出荷確定できる。受注の出荷日は T のまま、判定日と並べて表示', async () => {
    const lot = addLot('P001', 48, 0, 20, { usableOff: 2 });
    const o = await mkOrder('C003', [['P001', 48]], { ship: 0 });
    const lid = o.lines[0]!.id;
    for (const k of [0, 1]) {
      if (k > 0) await advance(1);
      const l = await h01Line(lid);
      expect(l).toMatchObject({ ship_date: d(0), judge_date: d(k), shortage_qty: pc(48), proposed_qty: 0 });
      expect((await autoAllocate()).data.allocated_qty).toBe(0);
    }
    await advance(1); // 業務日付 T+2
    const l = await h01Line(lid);
    expect(l).toMatchObject({ ship_date: d(0), judge_date: d(2), overdue: true, proposed_qty: pc(48), shortage_qty: 0 });
    const c = await api('GET', `h01/lines/${lid}/candidates`, undefined, U.shipping);
    expect(c.data).toMatchObject({ judge_date: d(2), ship_date: d(0) });
    expect(c.data.candidates.map((x: any) => [x.lot_id, x.usable])).toEqual([[lot.id, true]]);
    expect((await autoAllocate()).data.allocated_qty).toBe(pc(48));
    const sh = (await shipments('allocated'))[0]!;
    expect((await api('POST', `h02/shipments/${sh.id}/scan`, { lot_no: lot.lot_no }, U.shipping)).status).toBe(200);
    const conf = await api('POST', `h02/shipments/${sh.id}/confirm`, {}, U.shipping);
    expect(conf.status, JSON.stringify(conf.data)).toBe(200);
    expect(conf.data).toMatchObject({ status: 'shipped', ship_date: d(2), shipped_qty: pc(48) });
    expect(db().select().from(schema.sales_orders).where(eq(schema.sales_orders.id, o.id)).get()).toMatchObject({ status: 'shipped', ship_date: d(0) });
    balanceOk();
  });
});

describe('4.4項8 (n) H01側：P01と同じ並びで受注別の引当・欠品が一致する（D-31）', () => {
  /** X社（C003・ルールなし、出荷日 T−1）48個、Y社（C001・最低残存率2/3、出荷日 T）48個。L1：製造 T−5・期限 T+15、L2：製造 T−14・期限 T+16 */
  async function setupN(xRule?: { days: number }) {
    const l1 = addLot('P001', 48, -5, 15, { name: 'LOT-L1' });
    const l2 = addLot('P001', 48, -14, 16, { name: 'LOT-L2' });
    if (xRule) db().update(schema.customers).set({ shelf_life_rule: 'min_days', shelf_life_min_days: xRule.days }).where(eq(schema.customers.code, 'C003')).run();
    const x = await mkOrder('C003', [['P001', 48]], { ship: -1, orderOff: -2 });
    const y = await mkOrder('C001', [['P001', 48]], { ship: 0 });
    return { l1, l2, x, y };
  }
  /** P01（計画）の日 T の受注別の割当：受注番号 → ロット番号の一覧と、割り当てられなかった数量 */
  async function p01ByOrder() {
    const r = await api('GET', `plan?from=${D}&to=${d(3)}`, undefined, U.planner);
    expect(r.status).toBe(200);
    const plan = r.data.result.items.find((i: any) => i.itemId === item('P001').id);
    const out = new Map<string, { lots: string[]; unassignedToday: number }>();
    for (const dm of plan.demands) {
      const today = dm.assigned.filter((a: any) => a.day === D && a.supplyKind === 'lot');
      out.set(dm.orderNo, { lots: today.map((a: any) => a.supplyLabel), unassignedToday: dm.qty - today.reduce((s: number, a: any) => s + a.qty, 0) });
    }
    return out;
  }
  const h01ByOrder = async (orderNo: string) => {
    const l = (await h01()).find((x) => x.order_no === orderNo)!;
    return { lots: l.allocations.map((a: any) => a.lot_no), shortage: l.shortage_qty as number };
  };

  it('Y社（ルールあり）→ X社の順：Y社に L1、X社に L2、欠品0。P01 の割当と一致する', async () => {
    const { x, y } = await setupN();
    const plan = await p01ByOrder();
    expect(plan.get(y.order_no)).toEqual({ lots: ['LOT-L1'], unassignedToday: 0 });
    expect(plan.get(x.order_no)).toEqual({ lots: ['LOT-L2'], unassignedToday: 0 });
    // 引当前の画面の提案（欠品0）
    expect((await h01()).map((l) => l.shortage_qty)).toEqual([0, 0]);
    // 画面の並び（処理の順）：Y社 → X社（判定日はどちらも T）
    expect((await h01()).map((l) => l.order_no)).toEqual([y.order_no, x.order_no]);
    const r = await autoAllocate();
    expect(r.data).toMatchObject({ allocated_qty: pc(96), shortages: [] });
    expect(await h01ByOrder(y.order_no)).toEqual({ lots: ['LOT-L1'], shortage: 0 });
    expect(await h01ByOrder(x.order_no)).toEqual({ lots: ['LOT-L2'], shortage: 0 });
    // X社の判定日は T（出荷日 T−1 を過ぎたため）。元の出荷日も残る
    expect((await h01()).find((l) => l.order_no === x.order_no)).toMatchObject({ ship_date: d(-1), judge_date: d(0), overdue: true });
    balanceOk();
  });

  it('対照（最適化しない）：X社にも最低残存日数1日を付けると、元の出荷日の早い X → Y。X社が L1、Y社は L2 を使えず欠品48個。P01 も同じ（Y社は日 T に0個）', async () => {
    const { x, y } = await setupN({ days: 1 });
    const plan = await p01ByOrder();
    expect(plan.get(x.order_no)).toEqual({ lots: ['LOT-L1'], unassignedToday: 0 });
    expect(plan.get(y.order_no)).toEqual({ lots: [], unassignedToday: pc(48) });
    const r = await autoAllocate();
    expect(r.data.shortages).toEqual([{ sales_order_line_id: y.lines[0]!.id, order_no: y.order_no, line_no: 1, shortage_qty: pc(48) }]);
    expect(await h01ByOrder(x.order_no)).toEqual({ lots: ['LOT-L1'], shortage: 0 });
    expect(await h01ByOrder(y.order_no)).toEqual({ lots: [], shortage: pc(48) });
    balanceOk();
  });
});

describe('H02 出荷確定（ピッキング）', () => {
  it('QR読取：引当どおりのロットは照合済み、違うロットは警告（確認だけ）、全明細の照合前は確定できない。確定で払出し・出荷数・状態が更新される', async () => {
    const a = addLot('P001', 100, -3, 12);
    const other = addLot('P001', 100, -1, 18);
    const o = await mkOrder('C003', [['P001', 48]]);
    await autoAllocate();
    const sh = (await shipments('allocated'))[0]!;
    // 照合前は確定できない
    const early = await api('POST', `h02/shipments/${sh.id}/confirm`, {}, U.shipping);
    expect(early.status).toBe(409);
    expect(early.data.error).toContain('ピッキング');
    // 引当と違うロット：警告
    const mis = await api('POST', `h02/shipments/${sh.id}/scan`, { lot_no: other.lot_no }, U.shipping);
    expect(mis.status).toBe(200);
    expect(mis.data).toMatchObject({ result: 'mismatch' });
    expect(mis.data.message).toContain('警告');
    expect(slines('allocated')[0]!.picked).toBe(false);
    // 存在しないロット
    expect((await api('POST', `h02/shipments/${sh.id}/scan`, { lot_no: 'NOPE' }, U.shipping)).status).toBe(404);
    // 引当どおり
    const ok = await api('POST', `h02/shipments/${sh.id}/scan`, { lot_no: a.lot_no }, U.shipping);
    expect(ok.data).toMatchObject({ result: 'ok' });
    expect(ok.data.shipment.picked_count).toBe(1);
    // 事務は確定できない
    expect((await api('POST', `h02/shipments/${sh.id}/confirm`, {}, U.office)).status).toBe(403);
    const conf = await api('POST', `h02/shipments/${sh.id}/confirm`, {}, U.shipping);
    expect(conf.status, JSON.stringify(conf.data)).toBe(200);
    expect(conf.data).toMatchObject({ status: 'shipped', ship_date: D, shipped_lines: 1, shipped_qty: pc(48) });
    const loc1 = item('P001').default_location_id!;
    expect(balance(a.id, loc1)).toMatchObject({ qty: pc(52), allocated_qty: 0 });
    expect(txs('ship')).toHaveLength(1);
    expect(txs('ship')[0]).toMatchObject({ lot_id: a.id, location_id: loc1, qty: -pc(48) });
    expect(slines().map((x) => x.status)).toEqual(['shipped']);
    expect(soLine(o.lines[0]!.id)).toMatchObject({ shipped_qty: pc(48), status: 'shipped' });
    expect(db().select().from(schema.sales_orders).where(eq(schema.sales_orders.id, o.id)).get()!.status).toBe('shipped');
    // 二重確定は拒否
    expect((await api('POST', `h02/shipments/${sh.id}/confirm`, {}, U.shipping)).status).toBe(409);
    balanceOk();
  });

  it('一部だけ引き当てて出荷すると、受注明細・受注は一部出荷。残りを引当てて出荷すると出荷済み', async () => {
    addLot('P001', 30, -3, 12);
    const o = await mkOrder('C003', [['P001', 48]]);
    await autoAllocate();
    const sh1 = (await shipments('allocated'))[0]!;
    const lot = lotNo('L01-T5');
    await api('POST', `h02/shipments/${sh1.id}/scan`, { lot_no: lot.lot_no }, U.shipping);
    expect((await api('POST', `h02/shipments/${sh1.id}/confirm`, {}, U.shipping)).status).toBe(200);
    expect(soLine(o.lines[0]!.id)).toMatchObject({ shipped_qty: pc(30), status: 'partially_shipped' });
    expect(db().select().from(schema.sales_orders).where(eq(schema.sales_orders.id, o.id)).get()!.status).toBe('partially_shipped');
    // 追加の入荷後に再引当：新しい出荷伝票が作られる
    addLot('P001', 40, -2, 14);
    expect((await autoAllocate()).data.allocated_qty).toBe(pc(18));
    const sh2 = (await shipments('allocated'))[0]!;
    expect(sh2.id).not.toBe(sh1.id);
    await api('POST', `h02/shipments/${sh2.id}/scan`, { lot_no: lotNo('L02-T5').lot_no }, U.shipping);
    expect((await api('POST', `h02/shipments/${sh2.id}/confirm`, {}, U.shipping)).status).toBe(200);
    expect(soLine(o.lines[0]!.id)).toMatchObject({ shipped_qty: pc(48), status: 'shipped' });
    balanceOk();
  });

  it('1明細でも不可なら全体を確定しない（払出しゼロ）：不可の明細と理由を表示。他の明細は出荷されない', async () => {
    const good = addLot('P001', 100, -3, 12);
    const exp = addLot('P003', 100, -3, 1); // P003 は D+1 が期限
    const o = await mkOrder('C003', [['P001', 10], ['P003', 10]]);
    await autoAllocate();
    expect(slines('allocated')).toHaveLength(2);
    const sh = (await shipments('allocated'))[0]!;
    expect(sh.lines).toHaveLength(2);
    // 全明細をピッキング済みにしてから、期限の翌日へ進める（D+2：P003 のロットが期限切れ）
    for (const l of [good, exp]) expect((await api('POST', `h02/shipments/${sh.id}/scan`, { lot_no: l.lot_no }, U.shipping)).status).toBe(200);
    await advance(2);
    const conf = await api('POST', `h02/shipments/${sh.id}/confirm`, {}, U.shipping);
    expect(conf.status).toBe(409);
    expect(conf.data.details.failures).toHaveLength(1);
    expect(conf.data.details.failures[0]).toMatchObject({ lot_no: exp.lot_no });
    expect(txs('ship')).toHaveLength(0);
    expect(slines('allocated')).toHaveLength(2);
    expect(balance(good.id, item('P001').default_location_id!)).toMatchObject({ qty: pc(100), allocated_qty: pc(10) });
    expect(o.lines).toHaveLength(2);
    balanceOk();
  });

  it('他の確保分を引いた残りで自分の引当分を賄えない状態は、DBの制約（実在庫 ≥ 引当＋投入予約）で作れない。確定の再判定はその前提の上で、同じ（ロット×場所）の自分の引当を合算して判定する', async () => {
    const lot = addLot('P001', 100, -3, 12);
    await mkOrder('C003', [['P001', 48]]);
    await autoAllocate();
    const loc1 = item('P001').default_location_id!;
    // 引当48個がある（ロット×場所）の実在庫を引当未満にする・投入予約を足して超えさせる更新は、制約違反で取り消される（D-24）
    expect(() => db().update(schema.inventory_balances).set({ qty: pc(40) }).where(eq(schema.inventory_balances.lot_id, lot.id)).run()).toThrow(/balance_not_over_allocated/);
    expect(() => db().update(schema.inventory_balances).set({ reserved_qty: pc(60) }).where(eq(schema.inventory_balances.lot_id, lot.id)).run()).toThrow(/balance_not_over_allocated/);
    expect(balance(lot.id, loc1)).toMatchObject({ qty: pc(100), allocated_qty: pc(48) });
    // 2つの引当が同じ（ロット×場所）にあるとき、確定は合算で判定して通る
    await mkOrder('C003', [['P001', 52]]);
    await autoAllocate();
    expect(balance(lot.id, loc1)).toMatchObject({ allocated_qty: pc(100) });
    for (const sh of await shipments('allocated')) {
      await api('POST', `h02/shipments/${sh.id}/scan`, { lot_no: lot.lot_no }, U.shipping);
      expect((await api('POST', `h02/shipments/${sh.id}/confirm`, {}, U.shipping)).status).toBe(200);
    }
    expect(balance(lot.id, loc1)).toMatchObject({ qty: 0, allocated_qty: 0 });
    balanceOk();
  });

  it('保留中・解除済みのロットのQRは「出荷できません（理由）」。この出荷の引当が解除されたロットはその旨を表示', async () => {
    const a = addLot('P001', 100, -3, 12);
    const b = addLot('P001', 100, -1, 18);
    await mkOrder('C003', [['P001', 20]]);
    await autoAllocate();
    const sh = (await shipments('allocated'))[0]!;
    const sl = slines('allocated')[0]!;
    // 手動で解除した後の同じロット
    await api('POST', `h01/shipment-lines/${sl.id}/release`, { reason: '変更' }, U.shipping);
    const s1 = await api('POST', `h02/shipments/${sh.id}/scan`, { lot_no: a.lot_no }, U.shipping);
    expect(s1.status).toBe(409);
    expect(s1.data.error).toContain('出荷できません');
    expect(s1.data.error).toContain('解除');
    void b;
  });
});

describe('出荷取消（D-25、4.4項10）', () => {
  async function shipped(units = 10) {
    const a = addLot('P001', 100, -5, 10);
    const b = addLot('P001', 100, -2, 15);
    const o = await mkOrder('C003', [['P001', units]]);
    const lid = o.lines[0]!.id;
    const loc1 = item('P001').default_location_id!;
    return { a, b, o, lid, loc1 };
  }

  it('10個を引当 → 解除 → 別ロットで10個を再引当 → 出荷確定 → 取消：戻し入庫は出荷した別ロットの10個だけ。解除した明細は released のまま・受払なし。再取消は拒否され在庫は二重に増えない', async () => {
    const { a, b, o, lid, loc1 } = await shipped();
    expect((await api('POST', 'h01/allocate', { sales_order_line_id: lid, picks: [{ lot_id: a.id, location_id: loc1, input_value: '10' }] }, U.shipping)).status).toBe(201);
    const first = slines('allocated')[0]!;
    expect((await api('POST', `h01/shipment-lines/${first.id}/release`, { reason: '別ロットへ' }, U.shipping)).status).toBe(200);
    expect((await api('POST', 'h01/allocate', { sales_order_line_id: lid, picks: [{ lot_id: b.id, location_id: loc1, input_value: '10', override_reason: '先に出す指示' }] }, U.shipping)).status).toBe(201);
    const sh = (await shipments('allocated'))[0]!;
    await api('POST', `h02/shipments/${sh.id}/scan`, { lot_no: b.lot_no }, U.shipping);
    expect((await api('POST', `h02/shipments/${sh.id}/confirm`, {}, U.shipping)).status).toBe(200);
    expect(balance(b.id, loc1).qty).toBe(pc(90));
    const qtyA = balance(a.id, loc1).qty;
    // 取消：管理者のみ・理由必須
    expect((await api('POST', `h02/shipments/${sh.id}/cancel`, { reason: '誤出荷' }, U.shipping)).status).toBe(403);
    expect((await api('POST', `h02/shipments/${sh.id}/cancel`, { reason: '' }, U.admin)).status).toBe(400);
    const c = await api('POST', `h02/shipments/${sh.id}/cancel`, { reason: '誤って確定した' }, U.admin);
    expect(c.status, JSON.stringify(c.data)).toBe(200);
    expect(c.data).toMatchObject({ status: 'cancelled', returned_lines: 1, returned_qty: pc(10) });
    // 戻し入庫：出荷した別ロット b の10個だけ（元のロット・場所）
    const back = txs('ship_cancel');
    expect(back).toHaveLength(1);
    expect(back[0]).toMatchObject({ lot_id: b.id, location_id: loc1, qty: pc(10) });
    expect(balance(b.id, loc1).qty).toBe(pc(100));
    expect(balance(a.id, loc1).qty).toBe(qtyA);
    // 解除した明細は released のまま・受払なし。出荷した明細は cancelled
    const byId = new Map(slines().map((x) => [x.id, x] as const));
    expect(byId.get(first.id)!.status).toBe('released');
    expect(back[0]!.ref_id).not.toBe(first.id);
    expect(slines().filter((x) => x.status === 'cancelled')).toHaveLength(1);
    expect(db().select().from(schema.shipments).where(eq(schema.shipments.id, sh.id)).get()).toMatchObject({ status: 'cancelled', cancel_reason: '誤って確定した', cancelled_by: U.admin });
    // 受注明細・受注の出荷数と状態が戻る
    expect(soLine(lid)).toMatchObject({ shipped_qty: 0, status: 'open' });
    expect(db().select().from(schema.sales_orders).where(eq(schema.sales_orders.id, o.id)).get()!.status).toBe('confirmed');
    // 再取消は拒否・在庫は二重に増えない
    const again = await api('POST', `h02/shipments/${sh.id}/cancel`, { reason: 'もう一度' }, U.admin);
    expect(again.status).toBe(409);
    expect(txs('ship_cancel')).toHaveLength(1);
    expect(balance(b.id, loc1).qty).toBe(pc(100));
    balanceOk();
    // 取消後は再び引当できる
    expect((await h01Line(lid)).unallocated_qty).toBe(pc(10));
  });

  it('引当中・存在しない出荷は取り消せない。一部出荷の受注を取り消すと、その出荷の分だけ戻る', async () => {
    const lot = addLot('P001', 30, -3, 12);
    const o = await mkOrder('C003', [['P001', 48]]);
    await autoAllocate();
    const sh = (await shipments('allocated'))[0]!;
    // 引当中の出荷は取消ではなく引当の解除
    expect((await api('POST', `h02/shipments/${sh.id}/cancel`, { reason: 'x' }, U.admin)).status).toBe(409);
    expect((await api('POST', 'h02/shipments/9999/cancel', { reason: 'x' }, U.admin)).status).toBe(404);
    await api('POST', `h02/shipments/${sh.id}/scan`, { lot_no: lot.lot_no }, U.shipping);
    await api('POST', `h02/shipments/${sh.id}/confirm`, {}, U.shipping);
    expect(soLine(o.lines[0]!.id).status).toBe('partially_shipped');
    expect((await api('POST', `h02/shipments/${sh.id}/cancel`, { reason: '誤出荷' }, U.admin)).status).toBe(200);
    expect(soLine(o.lines[0]!.id)).toMatchObject({ shipped_qty: 0, status: 'open' });
    expect(balance(lot.id, item('P001').default_location_id!).qty).toBe(pc(30));
    balanceOk();
  });
});

describe('D-47 引当解除済みの出荷明細（O02）', () => {
  const putOrder = (o: { id: number }, over: Record<string, unknown>, lines?: [string, number][]) => api('PUT', `orders/${o.id}`, {
    customer_id: cust('C003').id, order_date: D, ship_date: D, note: '', confirm: false,
    lines: (lines ?? [['P001', 48]]).map(([code, n]) => ({ item_id: item(code).id, input_value: String(n), input_unit_id: unit('pc').id })), ...over,
  }, U.office);

  it('引当解除後に備考だけ更新できる（以前は 409）。解除済みの出荷明細はIDも内容もそのまま残り、受注明細のIDも維持される', async () => {
    addLot('P001', 100, -3, 12);
    const o = await mkOrder('C003', [['P001', 48]]);
    await autoAllocate();
    const sl = slines('allocated')[0]!;
    await api('POST', `h01/shipment-lines/${sl.id}/release`, { reason: '得意先の都合' }, U.shipping);
    const r = await putOrder(o, { note: '配送先を変更' });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data.note).toBe('配送先を変更');
    expect(r.data.lines.map((l: any) => l.id)).toEqual([o.lines[0]!.id]);
    const kept = slines();
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({ id: sl.id, status: 'released', release_reason: 'manual', sales_order_line_id: o.lines[0]!.id });
  });

  it('解除後に数量を変えても明細は削除されない（IDを維持して更新）。別の明細で出荷する場合は、古い明細は解除済みのまま新しい出荷明細が追加される', async () => {
    const a = addLot('P001', 100, -5, 10);
    const b = addLot('P001', 100, -2, 15);
    const o = await mkOrder('C003', [['P001', 48]]);
    const loc1 = item('P001').default_location_id!;
    await api('POST', 'h01/allocate', { sales_order_line_id: o.lines[0]!.id, picks: [{ lot_id: a.id, location_id: loc1, input_value: '48' }] }, U.shipping);
    const old = slines('allocated')[0]!;
    await api('POST', `h01/shipment-lines/${old.id}/release`, { reason: '別ロットで出す' }, U.shipping);
    const r = await putOrder(o, { note: '数量変更' }, [['P001', 24]]);
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data.lines.map((l: any) => [l.id, l.qty])).toEqual([[o.lines[0]!.id, pc(24)]]);
    // 新しい出荷明細（別ロット）を追加：古い明細は解除済みのまま
    expect((await api('POST', 'h01/allocate', { sales_order_line_id: o.lines[0]!.id, picks: [{ lot_id: b.id, location_id: loc1, input_value: '24', override_reason: '別ロット' }] }, U.shipping)).status).toBe(201);
    const all = slines();
    expect(all).toHaveLength(2);
    expect(all.find((x) => x.id === old.id)).toMatchObject({ status: 'released', lot_id: a.id });
    expect(all.find((x) => x.id !== old.id)).toMatchObject({ status: 'allocated', lot_id: b.id, qty: pc(24) });
    balanceOk();
  });

  it('D-48 引当中の受注は備考だけ変更できる。得意先注文番号・明細・日付・得意先の変更は409で、拒否後も内容は変わらない', async () => {
    addLot('P001', 100, -3, 12);
    const o = await mkOrder('C003', [['P001', 48]]);
    await autoAllocate();
    const bad = await putOrder(o, {}, [['P001', 24]]);
    expect(bad.status).toBe(409);
    const badDate = await putOrder(o, { ship_date: d(3) });
    expect(badDate.status).toBe(409);
    const badCust = await putOrder(o, { customer_id: cust('C001').id });
    expect(badCust.status).toBe(409);
    // 得意先注文番号だけの変更も拒否（備考を同時に変えても拒否）
    const badNo = await putOrder(o, { customer_order_no: 'PO-123' });
    expect(badNo.status).toBe(409);
    const badBoth = await putOrder(o, { note: '備考も変える', customer_order_no: 'PO-123' });
    expect(badBoth.status).toBe(409);
    const after409 = (await api('GET', `orders/${o.id}`, undefined, U.office)).data;
    expect(after409).toMatchObject({ note: '', customer_order_no: '' });
    // 備考だけは通る（得意先注文番号は元のまま送る）
    const ok = await putOrder(o, { note: '備考だけ' });
    expect(ok.status, JSON.stringify(ok.data)).toBe(200);
    expect(ok.data).toMatchObject({ note: '備考だけ', customer_order_no: '', editable: false, note_editable: true });
    expect(slines('allocated')).toHaveLength(1);
    expect(soLine(o.lines[0]!.id).qty).toBe(pc(48));
    balanceOk();
  });

  it('D-48 引当中の受注に得意先注文番号が登録済みなら、同じ値を送った備考更新は通り、値を変えると409。引当解除後は注文番号も変更できる', async () => {
    addLot('P001', 100, -3, 12);
    const o = await mkOrder('C003', [['P001', 48]]);
    // 引当前に注文番号を登録
    expect((await putOrder(o, { customer_order_no: 'PO-001' })).status).toBe(200);
    await autoAllocate();
    expect((await putOrder(o, { customer_order_no: 'PO-001', note: '同じ番号で備考更新' })).status).toBe(200);
    expect((await putOrder(o, { customer_order_no: 'PO-002', note: '番号変更' })).status).toBe(409);
    expect((await putOrder(o, { customer_order_no: '' })).status).toBe(409);
    expect((await api('GET', `orders/${o.id}`, undefined, U.office)).data).toMatchObject({ customer_order_no: 'PO-001', note: '同じ番号で備考更新' });
    // 引当を解除すると注文番号も変えられる
    await api('POST', `h01/shipment-lines/${slines('allocated')[0]!.id}/release`, {}, U.shipping);
    const r = await putOrder(o, { customer_order_no: 'PO-002' });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data).toMatchObject({ customer_order_no: 'PO-002', editable: true });
  });

  describe('D-49 引当後にマスタを無効化しても、備考だけの変更は保存できる', () => {
    const deactivate = (kind: 'customer' | 'item') => {
      if (kind === 'customer') db().update(schema.customers).set({ is_active: false }).where(eq(schema.customers.id, cust('C003').id)).run();
      else db().update(schema.items).set({ is_active: false }).where(eq(schema.items.id, item('P001').id)).run();
    };
    const orderRow = (id: number) => db().select().from(schema.sales_orders).where(eq(schema.sales_orders.id, id)).get()!;

    for (const kind of ['customer', 'item'] as const) {
      const label = kind === 'customer' ? '得意先' : '品目';
      it(`引当後に${label}マスタを無効化しても備考だけの変更は成功し、備考以外が加わると従来どおり422で失敗する（保存内容は変わらない）`, async () => {
        addLot('P001', 100, -3, 12);
        const o = await mkOrder('C003', [['P001', 48]]);
        await autoAllocate();
        deactivate(kind);
        // 備考以外の変更は従来どおり検証される（無効化マスタが関係するので422）
        for (const [name, r] of [
          ['数量変更', await putOrder(o, {}, [['P001', 24]])],
          ['得意先注文番号の変更', await putOrder(o, { customer_order_no: 'PO-9' })],
          ['納品日の変更', await putOrder(o, { ship_date: d(3) })],
          ['備考と数量の同時変更', await putOrder(o, { note: '同時' }, [['P001', 24]])],
        ] as const) expect(r.status, name).toBe(422);
        expect(orderRow(o.id).note).toBe('');
        expect(soLine(o.lines[0]!.id).qty).toBe(pc(48));
        // 備考だけなら通る
        const ok = await putOrder(o, { note: '無効化後の備考' });
        expect(ok.status, JSON.stringify(ok.data)).toBe(200);
        expect(ok.data).toMatchObject({ note: '無効化後の備考', customer_order_no: '', note_editable: true, editable: false });
        expect(orderRow(o.id)).toMatchObject({ note: '無効化後の備考', customer_id: cust('C003').id });
        expect(slines('allocated')).toHaveLength(1);
        expect(soLine(o.lines[0]!.id).qty).toBe(pc(48));
        // もう一度備考を直せる
        expect((await putOrder(o, { note: '再修正' })).status).toBe(200);
        balanceOk();
      });
    }

    it('引当前の確定済み受注も、備考だけなら無効化後に保存できる。下書きの確定は備考だけの変更ではないので従来どおり422', async () => {
      const o = await mkOrder('C003', [['P001', 10]]);
      const draft = (await api('POST', 'orders', {
        customer_id: cust('C003').id, order_date: D, ship_date: D, note: '', confirm: false,
        lines: [{ item_id: item('P001').id, input_value: '10', input_unit_id: unit('pc').id }],
      }, U.office)).data as { id: number };
      deactivate('customer');
      expect((await putOrder(o, { note: '引当前の備考' }, [['P001', 10]])).status).toBe(200);
      expect(orderRow(o.id).note).toBe('引当前の備考');
      expect((await putOrder(o, {}, [['P001', 20]])).status).toBe(422);
      expect((await putOrder(draft, { note: '下書きの備考' }, [['P001', 10]])).status).toBe(200);
      expect((await putOrder(draft, { note: '確定する', confirm: true }, [['P001', 10]])).status).toBe(422);
      expect(orderRow(draft.id)).toMatchObject({ status: 'draft', note: '下書きの備考' });
    });

    it('無効化されたマスタでも、新しい受注の登録は従来どおり422（備考だけ許可は既存受注の更新に限る）', async () => {
      deactivate('item');
      const r = await api('POST', 'orders', {
        customer_id: cust('C003').id, order_date: D, ship_date: D, note: '', confirm: true,
        lines: [{ item_id: item('P001').id, input_value: '10', input_unit_id: unit('pc').id }],
      }, U.office);
      expect(r.status).toBe(422);
    });
  });

  it('品目を外した明細は、出荷明細の履歴があれば削除せず取消で残し（一覧には出さない）、履歴がなければ削除する', async () => {
    addLot('P001', 100, -3, 12);
    addLot('P003', 100, -3, 12);
    const o = await mkOrder('C003', [['P001', 10], ['P003', 10]]);
    await autoAllocate();
    for (const sl of slines('allocated')) await api('POST', `h01/shipment-lines/${sl.id}/release`, {}, U.shipping);
    // P003 の明細を外す（履歴あり → 取消で残す）
    const r = await putOrder(o, {}, [['P001', 10]]);
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data.lines.map((l: any) => l.item_code)).toEqual(['P001']);
    const rows = db().select().from(schema.sales_order_lines).where(eq(schema.sales_order_lines.sales_order_id, o.id)).all();
    expect(rows).toHaveLength(2);
    expect(rows.find((x) => x.item_id === item('P003').id)!.status).toBe('cancelled');
    expect(slines()).toHaveLength(2);
  });
});

describe('権限と一覧', () => {
  it('H01・H02は誰でも閲覧でき、引当・確定は出荷、取消は管理者だけ', async () => {
    addLot('P001', 100, -3, 12);
    await mkOrder('C003', [['P001', 10]]);
    expect((await api('GET', 'h01/lines', undefined, U.floor1)).status).toBe(200);
    expect((await api('POST', 'h01/auto-allocate', {}, U.floor1)).status).toBe(403);
    expect((await api('POST', 'h01/auto-allocate', {}, U.admin)).status).toBe(200);
    const sh = (await shipments('allocated'))[0]!;
    expect((await api('POST', `h02/shipments/${sh.id}/scan`, { lot_no: 'x' }, U.planner)).status).toBe(403);
    expect((await api('POST', `h02/shipments/${sh.id}/cancel`, { reason: 'x' }, U.shipping)).status).toBe(403);
  });

  it('対象は確定済み・一部出荷の受注の未出荷明細だけ（下書き・取消・出荷済みは出ない）', async () => {
    addLot('P001', 100, -3, 12);
    const draft = await api('POST', 'orders', { customer_id: cust('C003').id, order_date: D, ship_date: D, lines: [{ item_id: item('P001').id, input_value: '5', input_unit_id: unit('pc').id }], confirm: false }, U.office);
    expect(draft.status).toBe(201);
    const o = await mkOrder('C003', [['P001', 10]]);
    expect((await h01()).map((l) => l.order_no)).toEqual([o.order_no]);
  });
});
