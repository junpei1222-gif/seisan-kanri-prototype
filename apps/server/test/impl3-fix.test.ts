// ステップ3の検証（R3）で残った2件の修正：R3-H1（D-44：P02で中間品の原材料所要を二重に数えない）と R3-M8（D-45：ロス率の適用範囲）。
// 実マスタ・実APIで、製品4個→中間品4kg→原料4kg の例と、指示なし・部分的・別日・別ライン・別版の場合を確かめる。画面とCSVは共通の列定義（requirementCells）。
import { describe, it, expect, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { addDays, requirementCells } from '@koume/domain';
import { schema } from '@koume/db';
import { setup, U } from './helpers';

let t: ReturnType<typeof setup>;
const D = '2026-12-27';
const d = (k: number) => addDays(D, k);
beforeEach(() => { t = setup(D); });
const db = () => t.handle.db;
const api = async (method: string, url: string, json?: unknown) => {
  const r = await t.req(method, '/api/' + url, { user: U.admin, json });
  expect(r.status, JSON.stringify(r.data)).toBeLessThan(300);
  return r.data;
};
const idOf = (table: 'units' | 'items' | 'production_lines' | 'customers', code: string): number => t.handle.sqlite.prepare(`select id from ${table} where code=?`).pluck().get(code) as number;

/** 製品 T-PROD（1個＝中間品1kg）→ 中間品 T-MID（1kg＝原料1kg）→ 原料 T-RAW（在庫 rawKg）。受注：D に製品4個 */
async function scenario(rawKg: number, o: { orderQty?: number } = {}) {
  const kg = idOf('units', 'kg'), pc = idOf('units', 'pc'), line = idOf('production_lines', 'L1');
  const loc = db().select().from(schema.items).where(eq(schema.items.code, 'M007')).get()!.default_location_id!;
  const add = (code: string, item_type: 'product' | 'intermediate' | 'material', unit: number) => db().insert(schema.items).values({
    code, name: code, item_type, base_unit_id: unit, default_unit_id: unit, expiry_type: 'best_before', shelf_life_days: 30, default_line_id: line, default_location_id: loc,
  }).returning().get().id;
  const raw = add('T-RAW', 'material', kg), mid = add('T-MID', 'intermediate', kg), product = add('T-PROD', 'product', pc);
  const version = (parent: number, child: number, perKg: number, from = D, no = 1) => {
    const v = db().insert(schema.bom_versions).values({ product_item_id: parent, version_no: no, status: 'active', effective_from: from, base_output_qty: 1000 }).returning().get();
    db().insert(schema.bom_lines).values({ bom_version_id: v.id, seq: 1, component_item_id: child, qty: perKg * 1000, input_qty: perKg * 1000, input_unit_id: kg }).run();
    return v;
  };
  version(mid, raw, 1); version(product, mid, 1);
  const lot = db().insert(schema.lots).values({
    lot_no: 'RAW-T1', item_id: raw, origin: 'opening', opening_source_key: 'T-RAW-1', made_on: d(-5), expiry_type: 'best_before', expiry_date: d(60), usable_from: d(-5), expiry_confirmed: true,
    allergen_ids: [], allergens_confirmed: true, allergens_confirmed_by: U.admin, allergens_confirmed_at: `${D}T08:00:00+09:00`,
  }).returning().get();
  db().insert(schema.inventory_balances).values({ lot_id: lot.id, location_id: loc, qty: rawKg * 1000 }).run();
  await api('POST', 'orders', { customer_id: idOf('customers', 'C003'), order_date: D, ship_date: D, confirm: true, lines: [{ item_id: product, input_unit_id: pc, input_value: String(o.orderQty ?? 4) }] });
  const plan = await api('POST', 'plan/generate', { to: D });
  const midOrder = () => db().select().from(schema.production_orders).where(eq(schema.production_orders.item_id, mid)).all();
  return { raw, mid, product, kg, plan, midOrder, version };
}
const reqs = (q = `from=${D}&to=${d(3)}`) => api('GET', `requirements?${q}`);
const rowOf = (r: any, code: string) => r.rows.find((x: any) => x.code === code);

describe('R3-H1 / D-44 P02の中間品を二重に数えない（実マスタ・実API）', () => {
  it('基本例：製品4個→中間品4kg→原料4kg。P01は製品4個・中間品4kgを作る。所要4kg・在庫5kg・不足0kg（二重の8kg・不足3kgにしない）', async () => {
    const s = await scenario(5);
    expect(s.plan.created).toHaveLength(2); // 製品の案と中間品の案
    expect(s.midOrder().map((o) => o.planned_qty)).toEqual([4000]);
    const r = await reqs();
    expect(rowOf(r, 'T-RAW')).toMatchObject({ requiredQty: 4000, usableStockQty: 5000, shortageQty: 0, unscheduledQty: 0 });
    expect(rowOf(r, 'T-RAW').details).toHaveLength(1);
    expect(rowOf(r, 'T-MID')).toMatchObject({ kind: 'intermediate', requiredQty: 4000, scheduledQty: 4000, unscheduledQty: 0 });
    // 不足のみ表示（shortageQty > 0）に出ない。発注検討用のCSVの列も同じ数量
    expect(r.rows.filter((x: any) => x.shortageQty > 0)).toEqual([]);
    expect(requirementCells(rowOf(r, 'T-RAW'))).toMatchObject({ requiredQty: 4000, stockQty: 5000, shortageQty: 0, unscheduledQty: 0 });
  });

  it('原料在庫3kgなら不足1kg（所要4kg）。不足のみ表示にも1kgで出る', async () => {
    await scenario(3);
    const r = await reqs();
    expect(rowOf(r, 'T-RAW')).toMatchObject({ requiredQty: 4000, shortageQty: 1000 });
    expect(r.rows.filter((x: any) => x.shortageQty > 0).map((x: any) => [x.code, x.shortageQty])).toEqual([['T-RAW', 1000]]);
  });

  it('中間品の指示がない場合：親の展開では原料まで展開せず、不足分を製造する前提の4kgを「指示なし」として表示（二重にしない）', async () => {
    const s = await scenario(5);
    db().delete(schema.production_orders).where(eq(schema.production_orders.item_id, s.mid)).run();
    const r = await reqs();
    expect(rowOf(r, 'T-RAW')).toMatchObject({ requiredQty: 4000, shortageQty: 0, unscheduledQty: 4000 });
    expect(rowOf(r, 'T-RAW').details).toEqual([expect.objectContaining({ requiredQty: 4000, unscheduled: true })]);
    expect(rowOf(r, 'T-MID')).toMatchObject({ requiredQty: 4000, scheduledQty: 0, unscheduledQty: 4000 });
  });

  it('指示が部分的な場合（指示1kg・需要4kg）：指示1kgと指示なし3kgの合計4kgを1回だけ数える', async () => {
    const s = await scenario(5);
    db().update(schema.production_orders).set({ planned_qty: 1000 }).where(eq(schema.production_orders.item_id, s.mid)).run();
    const r = await reqs();
    expect(rowOf(r, 'T-RAW')).toMatchObject({ requiredQty: 4000, unscheduledQty: 3000 });
    expect(rowOf(r, 'T-MID')).toMatchObject({ scheduledQty: 1000, unscheduledQty: 3000 });
  });

  it('別日の指示（製造日 D+1）：指示の日で1回だけ表示する（親の製造日 D の分と二重にしない）', async () => {
    const s = await scenario(5);
    db().update(schema.production_orders).set({ planned_date: d(1) }).where(eq(schema.production_orders.item_id, s.mid)).run();
    const r = await reqs();
    expect(rowOf(r, 'T-RAW')).toMatchObject({ requiredQty: 4000, unscheduledQty: 0 });
    expect(rowOf(r, 'T-RAW').details).toEqual([expect.objectContaining({ produceDate: d(1), requiredQty: 4000 })]);
    expect(r.notes.join('\n')).toContain('より後の製造日');
    // 期間を D だけに絞ると、D+1 の指示の原料は出ず、中間品の需要は指示で賄われたまま（「指示なし」の4kgを作り足さない）
    const narrow = await reqs(`from=${D}&to=${D}`);
    expect(rowOf(narrow, 'T-RAW')).toBeUndefined();
    expect(rowOf(narrow, 'T-MID')).toMatchObject({ requiredQty: 4000, scheduledQty: 4000, unscheduledQty: 0 });
  });

  it('別ラインの指示：ラインで絞ると、その指示の原料はそのラインにだけ出る。親のラインでは出ず「指示なし」にもならない', async () => {
    const s = await scenario(5);
    const l1 = idOf('production_lines', 'L1'), l2 = idOf('production_lines', 'L2');
    db().update(schema.production_orders).set({ production_line_id: l2 }).where(eq(schema.production_orders.item_id, s.mid)).run();
    const onParent = await reqs(`from=${D}&to=${d(3)}&line_id=${l1}`);
    expect(rowOf(onParent, 'T-RAW')).toBeUndefined();
    expect(rowOf(onParent, 'T-MID')).toMatchObject({ scheduledQty: 4000, unscheduledQty: 0 });
    const onOther = await reqs(`from=${D}&to=${d(3)}&line_id=${l2}`);
    expect(rowOf(onOther, 'T-RAW')).toMatchObject({ requiredQty: 4000, unscheduledQty: 0 });
    // 絞り込みなし：4kgを1回だけ
    expect(rowOf(await reqs(), 'T-RAW')).toMatchObject({ requiredQty: 4000 });
  });

  it('別版の指示：中間品の第2版（D+1から。1kgあたり原料2kg）で作る指示は、その版で1回だけ展開する', async () => {
    const s = await scenario(20);
    const v1 = db().select().from(schema.bom_versions).where(eq(schema.bom_versions.product_item_id, s.mid)).get()!;
    db().update(schema.bom_versions).set({ effective_to: D }).where(eq(schema.bom_versions.id, v1.id)).run(); // 第1版は D まで
    s.version(s.mid, s.raw, 2, d(1), 2); // 第2版は D+1 から（1kgあたり原料2kg）
    db().update(schema.production_orders).set({ planned_date: d(1) }).where(eq(schema.production_orders.item_id, s.mid)).run();
    const r = await reqs();
    expect(rowOf(r, 'T-RAW')).toMatchObject({ requiredQty: 8000, unscheduledQty: 0 }); // 4kg × 2
    expect(rowOf(r, 'T-RAW').details).toHaveLength(1);
  });
});

describe('R3-M8 / D-45 ロス率', () => {
  it('原材料のロス率は所要量（P02）にだけ1回かかる：中間品1kg＋ロス100‰の原料 → 所要は4kg×1.1＝4.4kg、P01の中間品の案は4kg', async () => {
    const s = await scenario(10);
    const v = db().select().from(schema.bom_versions).where(eq(schema.bom_versions.product_item_id, s.mid)).get()!;
    db().update(schema.bom_lines).set({ loss_rate_permille: 100 }).where(eq(schema.bom_lines.bom_version_id, v.id)).run();
    expect(s.midOrder().map((o) => o.planned_qty)).toEqual([4000]);
    expect(rowOf(await reqs(), 'T-RAW')).toMatchObject({ requiredQty: 4400 });
  });
});
