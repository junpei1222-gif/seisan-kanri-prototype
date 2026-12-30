// 独立検証（impl1-review-report）の High 4件の回帰テスト：D-32〜D-35
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { schema } from '@koume/db';
import { setup, U } from './helpers';

let t: ReturnType<typeof setup>;
beforeEach(() => { t = setup(); });
afterEach(() => { t.handle.sqlite.close(); });

const call = (method: string, path: string, json?: unknown, user = U.admin) => t.req(method, '/api/' + path, { user, json });
const get = async (path: string) => (await call('GET', path)).data;
const WHEAT = 4, EGG = 6;

async function newItem(code: string, item_type: 'product' | 'intermediate', extra: Record<string, unknown> = {}) {
  const r = await call('POST', 'items', { code, name: code, item_type, base_unit_id: 1, default_unit_id: 1, expiry_type: 'best_before', shelf_life_days: 10, ...extra });
  expect(r.status).toBe(201);
  return r.data.id as number;
}
/** 版を直接作る（承認済みの版を日付つきで置く） */
function version(productId: number, no: number, from: string, to: string | null, components: number[], status: 'active' | 'retired' | 'draft' = 'active') {
  const db = t.handle.db;
  const v = db.insert(schema.bom_versions).values({ product_item_id: productId, version_no: no, status, effective_from: status === 'draft' ? null : from, effective_to: to, base_output_qty: 1000, change_reason: '', created_by: 1, updated_by: 1 }).returning().get();
  components.forEach((c, i) => db.insert(schema.bom_lines).values({ bom_version_id: v.id, seq: i + 1, component_item_id: c, qty: 1000, created_by: 1, updated_by: 1 } as never).run());
  return v;
}

describe('H-01 / D-32 含有の導出は評価日を明示し、子の版がなければ「未確定」', () => {
  // 中間品A：12-27までは小麦粉（小麦）、12-28からは鶏卵（卵）。親PはAだけを使う
  async function scenario() {
    const A = await newItem('IA', 'intermediate');
    const P = await newItem('PA', 'product');
    const a1 = version(A, 1, '2026-12-01', '2026-12-27', [5]);
    const a2 = version(A, 2, '2026-12-28', null, [8]);
    const p1 = version(P, 1, '2026-12-01', null, [A]);
    return { A, P, a1, a2, p1 };
  }

  it('既定は業務日付。製造予定日を評価日に指定すると、その日の子の版で導出し、評価日を結果に含める', async () => {
    const { P, p1 } = await scenario();
    const today = (await get(`items/${P}`)).derived_allergens;
    expect(today).toMatchObject({ evaluationDate: '2026-12-27', determined: true, contains: [WHEAT] });
    const future = (await get(`items/${P}?evaluation_date=2026-12-28`)).derived_allergens;
    expect(future).toMatchObject({ evaluationDate: '2026-12-28', determined: true, contains: [EGG] });
    // M03 でも同じ（版の明細は固定、子は評価日の有効版）
    expect((await get(`boms/${p1.id}`)).derived_allergens).toMatchObject({ evaluationDate: '2026-12-27', contains: [WHEAT] });
    expect((await get(`boms/${p1.id}?evaluation_date=2026-12-28`)).derived_allergens).toMatchObject({ evaluationDate: '2026-12-28', contains: [EGG] });
    // 一覧は業務日付
    expect((await get('items')).find((x: any) => x.code === 'PA').derived_allergens).toMatchObject({ evaluationDate: '2026-12-27', contains: [WHEAT] });
  });

  it('実在しない評価日は400', async () => {
    const { P } = await scenario();
    expect((await call('GET', `items/${P}?evaluation_date=2026-02-30`)).status).toBe(400);
    expect((await call('GET', `items/${P}?evaluation_date=abc`)).status).toBe(400);
  });

  it('評価日に子の有効版がない（廃止）場合は含有を空にせず未確定として返す（画面は「なし」と出さない）', async () => {
    const { A, P, a2 } = await scenario();
    t.handle.db.update(schema.bom_versions).set({ status: 'retired' }).where(eq(schema.bom_versions.id, a2.id)).run();
    const r = (await get(`items/${P}?evaluation_date=2026-12-28`)).derived_allergens;
    expect(r.determined).toBe(false);
    expect(r.unresolved).toEqual([{ itemId: A, reason: 'missing' }]);
    expect(r.contains).toEqual([]); // 空のままだが determined=false で「なし」ではないと伝わる
    // 業務日付（12-27）ではAの第1版が使えるので確定
    expect((await get(`items/${P}`)).derived_allergens).toMatchObject({ determined: true, contains: [WHEAT] });
    // 一覧・M03 も同じ
  });

  it('子の版が重複していると未確定（理由 overlap）。M03の画面と同じ導出', async () => {
    const { A, P, a1, p1 } = await scenario();
    t.handle.db.update(schema.bom_versions).set({ effective_to: null }).where(eq(schema.bom_versions.id, a1.id)).run(); // 第1版と第2版が12-28以降で重なる
    const r = (await get(`boms/${p1.id}?evaluation_date=2026-12-28`)).derived_allergens;
    expect(r).toMatchObject({ determined: false, unresolved: [{ itemId: A, reason: 'overlap' }] });
    expect((await get('items')).find((x: any) => x.code === 'PA').derived_allergens.determined).toBe(true); // 12-27 は第1版だけ
  });

  it('子の版が全くない新製品の中間品も未確定。原材料だけの構成は確定', async () => {
    const A = await newItem('IB', 'intermediate');
    const P = await newItem('PB', 'product');
    version(P, 1, '2026-12-01', null, [A]);
    expect((await get(`items/${P}`)).derived_allergens).toMatchObject({ determined: false, unresolved: [{ itemId: A, reason: 'missing' }] });
    const Q = await newItem('PC', 'product');
    version(Q, 1, '2026-12-01', null, [5]);
    expect((await get(`items/${Q}`)).derived_allergens).toMatchObject({ determined: true, unresolved: [], contains: [WHEAT] });
  });
});

describe('H-02 / D-33 期首在庫の移行ロットは含有未確定（要確認）で作る', () => {
  const header = 'opening_source_key,item_code,location_code,made_on,expiry_date,qty,unit\n';
  async function importCsv(body: string) {
    const form = new FormData();
    form.set('file', new File([header + body], 'o.csv', { type: 'text/csv' })); form.set('import_type', 'opening_stock');
    const up = await t.req('POST', '/api/imports', { user: U.admin, form });
    const v = await call('POST', `imports/${up.data.job.id}/validate`, { mapping: up.data.suggested_mapping, mode: 'insert_only' });
    expect(v.data.summary.error).toBe(0);
    expect((await call('POST', `imports/${up.data.job.id}/commit`)).status).toBe(200);
  }
  const lot = (key: string) => t.handle.db.select().from(schema.lots).where(eq(schema.lots.opening_source_key, key)).get()!;

  it('製品の期首ロットは含有を空・未確定で登録（現行品の含有を写さない）。原材料は確定', async () => {
    await importCsv('OLD-P,P001,WH-PRD,2026-12-20,2027-01-09,12,pc\nOLD-M,M001,WH-RAW,2026-12-01,2027-05-01,1,bag\n');
    expect(lot('OLD-P')).toMatchObject({ allergens_confirmed: false, allergen_ids: [] });
    expect(lot('OLD-M')).toMatchObject({ allergens_confirmed: true, allergen_ids: [WHEAT] });
  });

  it('使用可否判定（domain）は含有未確定を「要確認」として使えない扱いにする', async () => {
    const { lotUnusableReasons } = await import('@koume/domain');
    expect(lotUnusableReasons({ status: 'available', expiryConfirmed: true, allergensConfirmed: false })).toEqual(['allergens_unconfirmed']);
    expect(lotUnusableReasons({ status: 'available', expiryConfirmed: true, allergensConfirmed: true })).toEqual([]);
    expect(lotUnusableReasons({ status: 'hold', expiryConfirmed: false, allergensConfirmed: false })).toEqual(['hold', 'expiry_unconfirmed', 'allergens_unconfirmed']);
  });

  it('ダッシュボードの要確認一覧に出て、画面から含有を設定すると確定（操作ログに残る）。権限のない利用者は拒否', async () => {
    await importCsv('OLD-P,P001,WH-PRD,2026-12-20,2027-01-09,12,pc\n');
    const id = lot('OLD-P').id;
    expect((await get('dashboard')).allergen_pending_lots.map((x: any) => x.lot_id)).toEqual([id]);
    expect((await get('lots/allergen-pending')).map((x: any) => x.lot_id)).toEqual([id]);
    expect((await call('PUT', `lots/${id}/allergens`, { allergen_ids: [WHEAT, EGG, 7], reason: '旧ロットの表示' }, U.shipping)).status).toBe(403);
    expect((await call('PUT', `lots/${id}/allergens`, { allergen_ids: [WHEAT], reason: '' }, U.quality)).status).toBe(400); // 根拠は必須
    expect((await call('PUT', `lots/${id}/allergens`, { allergen_ids: [9999], reason: 'x' }, U.quality)).status).toBe(422);
    expect((await call('PUT', `lots/${id}/allergens`, { allergen_ids: [EGG, WHEAT, 7, WHEAT], reason: '旧ロットの表示' }, U.quality)).status).toBe(200);
    expect(lot('OLD-P')).toMatchObject({ allergens_confirmed: true, allergen_ids: [WHEAT, EGG, 7].sort((a, b) => a - b), allergens_confirmed_by: U.quality });
    expect((await get('dashboard')).allergen_pending_lots).toEqual([]);
    const log = t.handle.db.select().from(schema.audit_logs).all().filter((l) => l.entity === 'lots' && l.entity_id === id);
    expect(log).toHaveLength(1);
    expect(log[0]!.before).toMatchObject({ allergens_confirmed: false });
  });

  it('「含有なし」と確認した場合は空のまま確定できる', async () => {
    await importCsv('OLD-P,P001,WH-PRD,2026-12-20,2027-01-09,12,pc\n');
    expect((await call('PUT', `lots/${lot('OLD-P').id}/allergens`, { allergen_ids: [], reason: '規格書で確認' })).status).toBe(200);
    expect(lot('OLD-P')).toMatchObject({ allergens_confirmed: true, allergen_ids: [] });
  });
});

describe('H-03 / D-34 確定時は、プレビューの内容と一致しないデータを確定しない', () => {
  async function preview(type: string, csv: string, mode = 'insert_only') {
    const form = new FormData();
    form.set('file', new File([csv], 'p.csv', { type: 'text/csv' })); form.set('import_type', type);
    const up = await t.req('POST', '/api/imports', { user: U.admin, form });
    const id = up.data.job.id as number;
    const v = await call('POST', `imports/${id}/validate`, { mapping: up.data.suggested_mapping, mode });
    expect(v.data.summary.error).toBe(0);
    return { id, commit: () => call('POST', `imports/${id}/commit`) };
  }

  it('①プレビュー後に換算が変わると、確定を拒否して未検証に戻す（受払は検証値と食い違わない）', async () => {
    const p = await preview('opening_stock', 'opening_source_key,item_code,location_code,made_on,expiry_date,qty,unit\nA,M001,WH-RAW,2026-12-01,2027-05-01,1,bag\n');
    const conv = t.handle.db.select().from(schema.unit_conversions).where(eq(schema.unit_conversions.item_id, 5)).all();
    expect(conv.length).toBeGreaterThan(0); // M001 の袋＝25kg
    t.handle.db.update(schema.unit_conversions).set({ factor_milli: 30_000 }).where(eq(schema.unit_conversions.id, conv[0]!.id)).run();
    const r = await p.commit();
    expect(r.status).toBe(409);
    expect(r.data.error).toContain('プレビューの後にデータが変わった');
    expect(t.handle.db.select().from(schema.lots).where(eq(schema.lots.origin, 'opening')).all()).toHaveLength(0);
    expect((await get(`imports/${p.id}`)).job.status).toBe('uploaded');
    expect((await p.commit()).status).toBe(409); // 再検証するまで確定できない
  });

  it('②「新規＋更新」で新規と検証した行は、先に別操作で登録されたら確定を拒否し、先行登録を上書きしない', async () => {
    const p = await preview('suppliers', 'code,name\nVX,検証時の名前\n', 'upsert');
    expect((await call('POST', 'suppliers', { code: 'VX', name: '別操作の登録' })).status).toBe(201);
    const r = await p.commit();
    expect(r.status).toBe(409);
    expect(t.handle.db.select().from(schema.suppliers).where(eq(schema.suppliers.code, 'VX')).get()!.name).toBe('別操作の登録');
    // 再検証すると更新1件として確定できる
    const form = (await get(`imports/${p.id}`));
    expect(form.job.status).toBe('uploaded');
    const v = await call('POST', `imports/${p.id}/validate`, { mapping: { code: 'code', name: 'name' }, mode: 'upsert' });
    expect(v.data.summary).toMatchObject({ insert: 0, update: 1, error: 0 });
    expect((await p.commit()).status).toBe(200);
    expect(t.handle.db.select().from(schema.suppliers).where(eq(schema.suppliers.code, 'VX')).get()!.name).toBe('検証時の名前');
  });

  it('プレビュー後に何も変わっていなければ従来どおり確定できる', async () => {
    const p = await preview('suppliers', 'code,name\nVY,そのまま\n', 'upsert');
    expect((await p.commit()).status).toBe(200);
  });
});

describe('H-04 / D-35 CSVの選ばなかった列は更新しない', () => {
  async function run(type: string, csv: string, mapping: Record<string, string> | null, mode = 'upsert') {
    const form = new FormData();
    form.set('file', new File([csv], 'u.csv', { type: 'text/csv' })); form.set('import_type', type);
    const up = await t.req('POST', '/api/imports', { user: U.admin, form });
    const v = await call('POST', `imports/${up.data.job.id}/validate`, { mapping: mapping ?? up.data.suggested_mapping, mode });
    return { up, v, commit: () => call('POST', `imports/${up.data.job.id}/commit`) };
  }

  it('得意先：code,name だけの更新で、既存の納品期限ルール・住所・区分・有効が変わらない', async () => {
    const before = t.handle.db.select().from(schema.customers).where(eq(schema.customers.code, 'C001')).get()!;
    expect(before.shelf_life_rule).not.toBe('none'); // 最低残存率 2/3
    const r = await run('customers', 'code,name\nC001,改称\n', null);
    expect(r.v.data.summary).toMatchObject({ update: 1, error: 0 });
    expect((await r.commit()).status).toBe(200);
    const after = t.handle.db.select().from(schema.customers).where(eq(schema.customers.code, 'C001')).get()!;
    expect(after.name).toBe('改称');
    expect({ ...after, name: before.name, updated_at: before.updated_at, updated_by: before.updated_by }).toEqual(before);
  });

  it('品目：名称だけの更新で、リードタイム・ロットサイズ・期限・有効が変わらない。必須列（区分・単位・期限種別）を選ばなくてよい', async () => {
    const before = t.handle.db.select().from(schema.items).where(eq(schema.items.code, 'P001')).get()!;
    const r = await run('items', 'code,name\nP001,栗あんまんじゅう（改）\n', null);
    expect(r.v.data.summary).toMatchObject({ update: 1, error: 0 });
    expect((await r.commit()).status).toBe(200);
    const after = t.handle.db.select().from(schema.items).where(eq(schema.items.code, 'P001')).get()!;
    expect(after.name).toBe('栗あんまんじゅう（改）');
    expect({ ...after, name: before.name, updated_at: before.updated_at, updated_by: before.updated_by }).toEqual(before);
  });

  it('選んだ列だけは更新する（リードタイムだけ指定）。明示した空欄は空として扱う', async () => {
    const r = await run('items', 'code,lead_days\nP001,4\n', null);
    expect(r.v.data.summary).toMatchObject({ update: 1, error: 0 });
    await r.commit();
    const after = t.handle.db.select().from(schema.items).where(eq(schema.items.code, 'P001')).get()!;
    expect(after.lead_days).toBe(4);
    expect(after.name).toBe('栗あんまんじゅう');
    const r2 = await run('customers', 'code,name,address\nC001,同名,\n', null);
    await r2.commit();
    expect(t.handle.db.select().from(schema.customers).where(eq(schema.customers.code, 'C001')).get()!.address).toBe(''); // 選んだ列の空欄は空に更新
  });

  it('新規行では必須列を検証する（選んでいない必須列はエラー。更新行と同じファイルでも新規行だけ止まる）', async () => {
    const r = await run('items', 'code,name\nP001,更新される\nPNEW,新規\n', null);
    expect(r.v.data.summary).toMatchObject({ update: 1, insert: 0, error: 1 });
    const rows = (await get(`imports/${r.up.data.job.id}/rows`)).rows;
    expect(rows[0].status).toBe('ok');
    expect(rows[1]).toMatchObject({ action: 'insert', status: 'error' });
    expect(rows[1].errors.map((e: any) => e.column)).toEqual(expect.arrayContaining(['item_type', 'base_unit', 'expiry_type']));
    expect((await r.commit()).status).toBe(409);
  });

  it('更新の対象を決める列（コード）は「新規＋更新」でも必ず選ぶ。「新規のみ」は従来どおり必須列をすべて選ぶ', async () => {
    const r = await run('items', 'name\nx\n', { name: 'name' });
    expect(r.v.status).toBe(422);
    const r2 = await run('items', 'code,name\nPNEW,新規\n', null, 'insert_only');
    expect(r2.v.status).toBe(422); // 新規のみ：区分・単位・期限種別の列が必要
  });

  it('新規行は全列を設定して登録できる（従来どおり）', async () => {
    const csv = 'code,name,item_type,base_unit,expiry_type,shelf_life_days\nPNEW,新規品,product,pc,best_before,10\n';
    const r = await run('items', csv, null);
    expect(r.v.data.summary).toMatchObject({ insert: 1, error: 0 });
    expect((await r.commit()).status).toBe(200);
    expect(t.handle.db.select().from(schema.items).where(eq(schema.items.code, 'PNEW')).get()).toMatchObject({ name: '新規品', lead_days: 0, is_active: true });
  });

  it('項目どうしの規則は、選ばなかった列を現在の値で補って確かめる（原材料を詰め合わせにはできない）', async () => {
    expect((await call('POST', 'items', { code: 'MX', name: 'MX', item_type: 'material', base_unit_id: 1, default_unit_id: 1, expiry_type: 'none' })).status).toBe(201);
    const r = await run('items', 'code,is_set\nMX,1\n', null);
    expect(r.v.data.summary.error).toBe(1);
    expect((await get(`imports/${r.up.data.job.id}/rows`)).rows[0].errors[0].message).toContain('詰め合わせは区分が product');
    const r2 = await run('items', 'code,is_set\nP001,0\n', null);
    expect(r2.v.data.summary.error).toBe(0); // 区分・期限日数などを選ばなくても、現在の値のまま整合
  });
});
