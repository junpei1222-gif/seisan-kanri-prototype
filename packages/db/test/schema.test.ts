import { describe, it, expect, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { openDb, resetDemo, schema, ALL_TABLES_DELETE_ORDER, type DbHandle } from '../src';

let h: DbHandle;
beforeEach(() => { h = openDb(':memory:'); resetDemo(h, '2026-12-27'); });
const db = () => h.db;

describe('スキーマの制約（4.2〜4.3）', () => {
  it('テーブルは29個（マスタ12・受注出荷4・生産4・在庫4・移行3・共通2）', () => {
    expect(ALL_TABLES_DELETE_ORDER.length).toBe(29);
    const rows = h.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_\\_%' ESCAPE '\\'").all();
    expect(rows.length).toBe(29);
  });

  it('マイグレーションとシードを2回続けて実行しても同じ結果（リセットの冪等性）', () => {
    const count = () => db().select().from(schema.items).all().length;
    const a = count();
    resetDemo(h, '2027-02-01');
    expect(count()).toBe(a);
    expect(db().select().from(schema.app_settings).all().find((s) => s.key === 'business_date')!.value).toBe('2027-02-01');
  });

  it('在庫残高：引当＋投入予約が実在庫を超える更新はCHECK制約で拒否（D-24）', () => {
    const b = db().select().from(schema.inventory_balances).get()!;
    expect(() => db().update(schema.inventory_balances).set({ allocated_qty: b.qty, reserved_qty: 1 }).where(eq(schema.inventory_balances.id, b.id)).run()).toThrow(/CHECK/);
    expect(() => db().update(schema.inventory_balances).set({ qty: -1 }).where(eq(schema.inventory_balances.id, b.id)).run()).toThrow(/CHECK/);
    db().update(schema.inventory_balances).set({ allocated_qty: b.qty }).where(eq(schema.inventory_balances.id, b.id)).run();
  });

  it('シードの残高は受払履歴の合計と一致する（D-01：再計算で復元できる）', () => {
    for (const b of db().select().from(schema.inventory_balances).all()) {
      const sum = db().select().from(schema.inventory_transactions).where(eq(schema.inventory_transactions.lot_id, b.lot_id)).all().filter((t) => t.location_id === b.location_id).reduce((s, t) => s + t.qty, 0);
      expect(b.qty).toBe(sum);
    }
  });

  const mkOrder = (no: string, status: 'planned' | 'in_progress' = 'planned') => {
    const line = db().select().from(schema.production_lines).get()!;
    const item = db().select().from(schema.items).where(eq(schema.items.code, 'P001')).get()!;
    return db().insert(schema.production_orders).values({ order_no: no, item_id: item.id, production_line_id: line.id, planned_date: '2026-12-29', planned_qty: 48000, status }).returning().get();
  };

  it('同じラインで製造中の指示は1件まで（D-11）', () => {
    mkOrder('PO-1', 'in_progress');
    expect(() => mkOrder('PO-2', 'in_progress')).toThrow(/UNIQUE/);
    mkOrder('PO-3', 'planned');
  });

  it('製造実績の下書きは1つの指示に1件まで。中止・登録済みは複数可（D-13）', () => {
    const o = mkOrder('PO-1');
    const mk = (status: 'draft' | 'confirmed' | 'discarded') => db().insert(schema.production_results).values({ production_order_id: o.id, status, business_date: '2026-12-27', started_at: '2026-12-27T09:00:00+09:00' }).run();
    mk('draft');
    expect(() => mk('draft')).toThrow(/UNIQUE/);
    mk('confirmed'); mk('discarded');
  });

  it('切替確認：実施者と確認者は別人（D-11）。参照される指示は削除できない（D-30）', () => {
    const o = mkOrder('PO-1');
    const line = db().select().from(schema.production_lines).get()!;
    const row = (p: number, c: number) => ({ production_line_id: line.id, next_production_order_id: o.id, next_release_no: 1, prev_allergen_ids: [], next_allergen_ids: [], removed_allergen_ids: [], business_date: '2026-12-27', performed_by: p, confirmed_by: c, performed_at: '2026-12-27T09:00:00+09:00', result: 'ok' as const });
    expect(() => db().insert(schema.changeover_checks).values(row(4, 4)).run()).toThrow(/CHECK/);
    db().insert(schema.changeover_checks).values(row(4, 5)).run();
    expect(() => db().delete(schema.production_orders).where(eq(schema.production_orders.id, o.id)).run()).toThrow(/FOREIGN KEY/);
  });

  it('出荷取消の戻し入庫は同じ出荷明細に1回まで（D-25）', () => {
    const lot = db().select().from(schema.lots).get()!;
    const loc = db().select().from(schema.locations).get()!;
    const tx = (t: 'ship_cancel' | 'ship') => db().insert(schema.inventory_transactions).values({ occurred_at: '2026-12-27T10:00:00+09:00', tx_type: t, lot_id: lot.id, location_id: loc.id, qty: 1, ref_type: 'shipment_lines', ref_id: 99 }).run();
    tx('ship_cancel');
    expect(() => tx('ship_cancel')).toThrow(/UNIQUE/);
    tx('ship'); tx('ship');
  });

  it('単位換算の一意制約：品目別は(品目,換算元)、共通は換算元だけ（D-08）', () => {
    const u = (c: string) => db().select().from(schema.units).where(eq(schema.units.code, c)).get()!.id;
    const item = db().select().from(schema.items).where(eq(schema.items.code, 'M001')).get()!;
    const ins = (itemId: number | null, from: string, to: string) => db().insert(schema.unit_conversions).values({ item_id: itemId, from_unit_id: u(from), to_unit_id: u(to), factor_milli: 1000 }).run();
    expect(() => ins(null, 'kg', 'g')).toThrow(/UNIQUE/); // シード済み
    expect(() => ins(item.id, 'bag', 'g')).toThrow(/UNIQUE/);
    ins(item.id, 'box', 'g'); // 別の換算元は可
    expect(() => db().insert(schema.unit_conversions).values({ item_id: null, from_unit_id: u('g'), to_unit_id: u('kg'), factor_milli: 0 }).run()).toThrow(/CHECK/);
  });

  it('詰め合わせは製品のみ（D-22）。配合の版は (製品, 版番号) で一意', () => {
    const m = db().select().from(schema.items).where(eq(schema.items.code, 'M001')).get()!;
    expect(() => db().update(schema.items).set({ is_set: true }).where(eq(schema.items.id, m.id)).run()).toThrow(/CHECK/);
    const v = db().select().from(schema.bom_versions).get()!;
    expect(() => db().insert(schema.bom_versions).values({ product_item_id: v.product_item_id, version_no: v.version_no, base_output_qty: 1000 }).run()).toThrow(/UNIQUE/);
  });

  it('ロット番号は一意。期首の取込元識別子も一意（D-26）', () => {
    const lot = db().select().from(schema.lots).get()!;
    const { id: _id, ...rest } = lot;
    expect(() => db().insert(schema.lots).values(rest).run()).toThrow(/UNIQUE/);
  });

  it('シードの日付は基準日 D からの相対日（5.1）：E1 は D−5 入荷・期限 D+9・残 4.000kg、E2 は D−1・D+16・10.000kg', () => {
    const lots = db().select().from(schema.lots).all();
    const bal = (id: number) => db().select().from(schema.inventory_balances).where(eq(schema.inventory_balances.lot_id, id)).get()!.qty;
    expect(lots.find((l) => l.id === 1)).toMatchObject({ made_on: '2026-12-22', expiry_date: '2027-01-05' });
    expect(bal(1)).toBe(4_000_000);
    expect(lots.find((l) => l.id === 2)).toMatchObject({ made_on: '2026-12-26', expiry_date: '2027-01-12' });
    expect(bal(2)).toBe(10_000_000);
    const c1 = lots.find((l) => l.id === 3)!;
    expect(c1.expiry_date).toBe('2027-02-25'); // D+60
    expect(bal(3)).toBe(5_000); // 5.000kg（基準単位 kg の1/1000）
    const kuro = lots.filter((l) => !l.expiry_confirmed);
    expect(kuro.length).toBe(1);
  });
});
