import { describe, it, expect, beforeEach } from 'vitest';
import iconv from 'iconv-lite';
import fs from 'node:fs';
import path from 'node:path';
import { schema } from '@koume/db';
import { eq } from 'drizzle-orm';
import { setup, U } from './helpers';

let t: ReturnType<typeof setup>;
beforeEach(() => { t = setup(); });

const demo = (name: string) => fs.readFileSync(path.resolve(import.meta.dirname, '../../../packages/db/demo-data', name));

async function upload(type: string, buf: Buffer, name = 'x.csv', encoding = 'auto', user = U.admin) {
  const form = new FormData();
  form.set('file', new File([new Uint8Array(buf)], name, { type: 'text/csv' }));
  form.set('import_type', type);
  form.set('encoding', encoding);
  return t.req('POST', '/api/imports', { user, form });
}
const validate = (id: number, mapping: Record<string, string>, mode = 'insert_only') => t.req('POST', `/api/imports/${id}/validate`, { user: U.admin, json: { mapping, mode } });
const commit = (id: number) => t.req('POST', `/api/imports/${id}/commit`, { user: U.admin });
const count = (table: any) => t.handle.db.select().from(table).all().length;

describe('M08 CSV取り込み：得意先（5.2 段階12）', () => {
  it('1回目：新規3件・エラー1件で確定できず反映0件。2回目（修正版）：エラー0件で3件すべて反映', async () => {
    const before = count(schema.customers);
    const up1 = await upload('customers', demo('customers_with_error.csv'), 'customers_with_error.csv');
    expect(up1.status).toBe(201);
    const id1 = up1.data.job.id;
    const v1 = await validate(id1, up1.data.suggested_mapping);
    expect(v1.data.summary).toEqual({ total: 3, insert: 2, update: 0, error: 1 });
    expect(v1.data.can_commit).toBe(false);
    const rows = (await t.req('GET', `/api/imports/${id1}/rows?status=error`, { user: U.admin })).data;
    expect(rows.total).toBe(1);
    expect(rows.rows[0].errors[0].message).toContain('CS');
    const errCsv = await t.req('GET', `/api/imports/${id1}/errors.csv`, { user: U.admin });
    expect(errCsv.data).toContain('default_order_unit');
    expect(errCsv.data).toContain('C102');
    const c1 = await commit(id1);
    expect(c1.status).toBe(409);
    expect(count(schema.customers)).toBe(before); // 反映0件

    const up2 = await upload('customers', demo('customers_fixed.csv'), 'customers_fixed.csv');
    const v2 = await validate(up2.data.job.id, up2.data.suggested_mapping);
    expect(v2.data.summary).toEqual({ total: 3, insert: 3, update: 0, error: 0 });
    const c2 = await commit(up2.data.job.id);
    expect(c2.status).toBe(200);
    expect(count(schema.customers)).toBe(before + 3);
    const c = t.handle.db.select().from(schema.customers).where(eq(schema.customers.code, 'C102')).get()!;
    expect(c).toMatchObject({ shelf_life_rule: 'min_ratio', shelf_life_min_ratio_num: 3, shelf_life_min_ratio_den: 4 });
    // 確定済みの取込は再確定できない。操作ログに残る
    expect((await commit(up2.data.job.id)).status).toBe(409);
    expect((await t.req('GET', '/api/audit-logs?entity=import_jobs', { user: U.admin })).data[0].action).toBe('import');
  });

  it('検証せずに確定はできない。管理者以外は取り込めない', async () => {
    const up = await upload('customers', demo('customers_fixed.csv'));
    expect((await commit(up.data.job.id)).status).toBe(409);
    expect((await upload('customers', demo('customers_fixed.csv'), 'x.csv', 'auto', U.office)).status).toBe(403);
  });

  it('Shift_JIS(CP932) のCSVを自動判定で読める。列マッピング（別名の見出し）も使え、保存・再利用できる', async () => {
    const csv = 'コード,名称\r\nV201,架空乳業\r\nV202,架空海産\r\n';
    const up = await upload('suppliers', iconv.encode(csv, 'cp932'), 'sjis.csv');
    expect(up.data.job.encoding).toBe('cp932');
    expect(up.data.headers).toEqual(['コード', '名称']);
    // 見出しが標準と違うので、必須項目が未対応のままだと検証できない
    const bad = await validate(up.data.job.id, up.data.suggested_mapping);
    expect(bad.status).toBe(422);
    const mapping = { 'コード': 'code', '名称': 'name' };
    const ok = await t.req('POST', `/api/imports/${up.data.job.id}/validate`, { user: U.admin, json: { mapping, mode: 'insert_only', save_mapping_name: '旧システムの仕入先' } });
    expect(ok.data.summary.insert).toBe(2);
    expect((await commit(up.data.job.id)).status).toBe(200);
    expect(t.handle.db.select().from(schema.suppliers).where(eq(schema.suppliers.code, 'V201')).get()!.name).toBe('架空乳業');
    const saved = (await t.req('GET', '/api/import-mappings?import_type=suppliers', { user: U.admin })).data;
    expect(saved[0]).toMatchObject({ name: '旧システムの仕入先', mapping });
  });

  it('UTF-8（BOM付き）も読める。文字コードの手動指定もできる', async () => {
    const csv = '﻿code,name\r\nV301,架空製菓\r\n';
    const up = await upload('suppliers', Buffer.from(csv, 'utf8'));
    expect(up.data.job.encoding).toBe('utf8');
    const forced = await upload('suppliers', iconv.encode('code,name\r\nV302,漢字\r\n', 'cp932'), 'x.csv', 'cp932');
    expect(forced.data.job.encoding).toBe('cp932');
  });

  it('テンプレートCSVと列定義を取得できる（得意先には既定受注単位の列と注記）', async () => {
    const tpl = await t.req('GET', '/api/imports/template/customers', { user: U.admin });
    expect(tpl.data).toContain('default_order_unit');
    const f = (await t.req('GET', '/api/imports/fields/customers', { user: U.admin })).data;
    expect(f.fields.find((x: any) => x.key === 'default_order_unit').note).toContain('エラー');
    for (const type of ['items', 'unit_conversions', 'boms', 'suppliers', 'item_allergens', 'opening_stock']) {
      expect((await t.req('GET', `/api/imports/template/${type}`, { user: U.admin })).status).toBe(200);
    }
  });
});

describe('M08 配合CSV：下書きの版として取り込む（D-26）', () => {
  const header = 'product_code,version_no,effective_from,base_output_qty,base_output_unit,change_reason,seq,component_code,qty,unit\n';
  const send = async (body: string, mode = 'upsert') => {
    const up = await upload('boms', Buffer.from(header + body, 'utf8'));
    const v = await validate(up.data.job.id, up.data.suggested_mapping, mode);
    return { up, v };
  };
  it('新しい版番号は下書きで入り、有効・廃止の版を書き換える行はエラー', async () => {
    const ok = await send('P001,3,2027-01-10,600,pc,改定,1,M001,30,kg\nP001,3,2027-01-10,600,pc,改定,2,M004,5.5,kg\n');
    expect(ok.v.data.summary).toEqual({ total: 2, insert: 2, update: 0, error: 0 });
    expect((await commit(ok.up.data.job.id)).status).toBe(200);
    const v3 = t.handle.db.select().from(schema.bom_versions).where(eq(schema.bom_versions.version_no, 3)).get()!;
    expect(v3).toMatchObject({ status: 'draft', effective_from: '2027-01-10', base_output_qty: 600_000 });
    const lines = t.handle.db.select().from(schema.bom_lines).where(eq(schema.bom_lines.bom_version_id, v3.id)).all();
    expect(lines.map((l) => l.qty).sort((a, b) => a - b)).toEqual([5_500_000, 30_000_000]);
    // 同じ下書きを「新規＋更新」で入れ直すと明細が置き換わる
    const again = await send('P001,3,2027-01-10,600,pc,改定,1,M001,31,kg\n');
    expect(again.v.data.summary.update).toBe(1);
    await commit(again.up.data.job.id);
    expect(t.handle.db.select().from(schema.bom_lines).where(eq(schema.bom_lines.bom_version_id, v3.id)).all().length).toBe(1);
    // 第2版（有効）の書き換えは「新規＋更新」でもエラー。何も変わらない
    const bad = await send('P001,2,2026-12-26,600,pc,不正,1,M001,99,kg\n');
    expect(bad.v.data.summary.error).toBe(1);
    expect((await commit(bad.up.data.job.id)).status).toBe(409);
    const v2 = t.handle.db.select().from(schema.bom_versions).where(eq(schema.bom_versions.version_no, 2)).all();
    expect(v2.every((v) => v.status === 'active')).toBe(true);
  });
});

describe('M08 期首在庫：新規のみ・二重取込の防止（D-26）', () => {
  const header = 'opening_source_key,item_code,location_code,made_on,expiry_date,qty,unit,supplier_code,supplier_lot_no\n';
  it('取り込むとロット・残高・受払ができ、同じ識別子の再取込は拒否。確定済みがあると再取込自体できない', async () => {
    const up = await upload('opening_stock', Buffer.from(header + 'OLD-0001,M001,WH-RAW,2026-12-01,2027-05-01,10,bag,V001,LOT-A\nOLD-0002,M006,WH-RAW,2026-12-02,,2,bag,,\n', 'utf8'));
    const v = await validate(up.data.job.id, up.data.suggested_mapping, 'upsert'); // upsert を指定されても新規のみに固定
    expect(v.data.job.mode).toBe('insert_only');
    expect(v.data.summary).toMatchObject({ insert: 2, error: 0 });
    expect((await commit(up.data.job.id)).status).toBe(200);
    const lot = t.handle.db.select().from(schema.lots).where(eq(schema.lots.opening_source_key, 'OLD-0001')).get()!;
    expect(lot).toMatchObject({ origin: 'opening', lot_no: 'O261201-001', expiry_confirmed: true, usable_from: '2026-12-01' });
    const bal = t.handle.db.select().from(schema.inventory_balances).where(eq(schema.inventory_balances.lot_id, lot.id)).get()!;
    expect(bal.qty).toBe(250_000_000); // 10袋 × 25kg = 250,000g
    const tx = t.handle.db.select().from(schema.inventory_transactions).where(eq(schema.inventory_transactions.lot_id, lot.id)).get()!;
    expect(tx).toMatchObject({ tx_type: 'opening', qty: 250_000_000 });
    // 期限の記載がないロットは暫定期限・期限未確認（使用不可：D-21）
    const noExp = t.handle.db.select().from(schema.lots).where(eq(schema.lots.opening_source_key, 'OLD-0002')).get()!;
    expect(noExp.expiry_confirmed).toBe(false);
    expect(noExp.expiry_date).toBe('2027-03-02'); // 2026-12-02 ＋ 暫定90日
    // 再取込：確定済みの期首取込があるので不可
    const up2 = await upload('opening_stock', Buffer.from(header + 'OLD-0003,M001,WH-RAW,2026-12-01,2027-05-01,1,bag,,\n', 'utf8'));
    const v2 = await validate(up2.data.job.id, up2.data.suggested_mapping);
    expect(v2.data.summary.error).toBe(1);
    expect((await commit(up2.data.job.id)).status).toBe(409);
    // デモ用リセット後は可能
    await t.req('POST', '/api/demo/reset', { user: U.admin, json: {} });
    const up3 = await upload('opening_stock', Buffer.from(header + 'OLD-0001,M001,WH-RAW,2026-12-01,2027-05-01,1,bag,,\n', 'utf8'));
    const v3 = await validate(up3.data.job.id, up3.data.suggested_mapping);
    expect(v3.data.summary.error).toBe(0);
  });
});

describe('M08 その他', () => {
  it('品目・単位換算・原材料アレルゲンの取込（新規＋更新）', async () => {
    const items = 'code,name,item_type,base_unit,expiry_type,shelf_life_days,default_unit\nP900,取込菓子,product,pc,best_before,30,box\nM001,小麦粉（改）,material,g,best_before,,bag\n';
    const up = await upload('items', Buffer.from(items, 'utf8'));
    const v = await validate(up.data.job.id, up.data.suggested_mapping, 'upsert');
    expect(v.data.summary).toMatchObject({ insert: 1, update: 1, error: 0 });
    await commit(up.data.job.id);
    expect(t.handle.db.select().from(schema.items).where(eq(schema.items.code, 'M001')).get()!.name).toBe('小麦粉（改）');
    const conv = 'item_code,from_unit,to_unit,factor\nP900,box,pc,6\n';
    const u2 = await upload('unit_conversions', Buffer.from(conv, 'utf8'));
    await validate(u2.data.job.id, u2.data.suggested_mapping);
    expect((await commit(u2.data.job.id)).status).toBe(200);
    const al = 'item_code,allergen_code,source\nM005,milk,material\nM001,wheat,material\n';
    const u3 = await upload('item_allergens', Buffer.from(al, 'utf8'));
    const v3 = await validate(u3.data.job.id, u3.data.suggested_mapping, 'upsert');
    expect(v3.data.summary).toMatchObject({ insert: 0, update: 2 });
  });
  it('エラーが1件でもあれば確定しても全件反映されない（途中で失敗しても0件）', async () => {
    const csv = 'code,name\nV401,正常\nV401,重複\n';
    const up = await upload('suppliers', Buffer.from(csv, 'utf8'));
    const v = await validate(up.data.job.id, up.data.suggested_mapping);
    expect(v.data.can_commit).toBe(false);
    expect((await commit(up.data.job.id)).status).toBe(409);
    expect(t.handle.db.select().from(schema.suppliers).where(eq(schema.suppliers.code, 'V401')).all().length).toBe(0);
  });
  it('確定の直前に検証をやり直す：検証後に同じコードが登録されたら確定を止める', async () => {
    const up = await upload('suppliers', Buffer.from('code,name\nV501,A\n', 'utf8'));
    await validate(up.data.job.id, up.data.suggested_mapping);
    await t.req('POST', '/api/suppliers', { user: U.office, json: { code: 'V501', name: '先に登録' } });
    expect((await commit(up.data.job.id)).status).toBe(409);
  });
});
