import { describe, it, expect, beforeEach } from 'vitest';
import iconv from 'iconv-lite';
import { schema, getBusinessDate } from '@koume/db';
import { eq } from 'drizzle-orm';
import { setup, U } from './helpers';

let t: ReturnType<typeof setup>;
beforeEach(() => { t = setup(); });

const idOf = (table: any, code: string) => t.handle.db.select().from(table).where(eq((table as any).code, code)).get()!.id as number;

describe('土台：シード・ログイン・業務日付・操作ログ', () => {
  it('29テーブルが作られ、デモデータが入る', () => {
    const names = t.handle.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_\\_%' ESCAPE '\\'").all() as { name: string }[];
    expect(names.length).toBe(29);
    expect(t.handle.db.select().from(schema.items).all().length).toBe(31); // 製品5＋公式オンラインショップ掲載の製品10＋原材料11＋資材2＋詰め合わせ3（武者がえし・誉の陣太鼓を含む）
    expect(getBusinessDate(t.handle.db)).toBe('2026-12-27');
  });

  it('未ログインは 401、ログインすると利用者・ロール別メニューが返る', async () => {
    expect((await t.req('GET', '/api/items')).status).toBe(401);
    const users = await t.req('GET', '/api/users');
    expect(users.status).toBe(200);
    expect(new Set(users.data.map((u: any) => u.role)).size).toBe(8);
    const login = await t.req('POST', '/api/login', { json: { user_id: U.office } });
    expect(login.status).toBe(200);
    expect(login.headers.get('set-cookie')).toContain('koume_uid=2');
    const me = await t.req('GET', '/api/me', { user: U.office });
    expect(me.data.user.role).toBe('office');
    expect(me.data.screens).toContain('M01');
    expect(me.data.screens).not.toContain('M08');
    const admin = await t.req('GET', '/api/me', { user: U.admin });
    expect(admin.data.screens).toContain('M08');
  });

  it('権限のないロールの書き込みは 403（事務は配合の編集不可、現場は品目登録不可）', async () => {
    expect((await t.req('POST', '/api/boms', { user: U.office, json: { product_item_id: 1 } })).status).toBe(403);
    expect((await t.req('POST', '/api/customers', { user: U.floor1, json: { code: 'X', name: 'x' } })).status).toBe(403);
    expect((await t.req('POST', '/api/demo/reset', { user: U.office, json: {} })).status).toBe(403);
  });

  it('業務日付を進められるのは管理者だけ。進めた結果が保存され、操作ログに残る', async () => {
    expect((await t.req('POST', '/api/demo/advance', { user: U.planner, json: {} })).status).toBe(403);
    const prev = await t.req('GET', '/api/demo/advance-preview', { user: U.admin });
    expect(prev.data).toMatchObject({ business_date: '2026-12-27', next_date: '2026-12-28', draft_results: 0, released_due_today: 0 });
    const r = await t.req('POST', '/api/demo/advance', { user: U.admin, json: {} });
    expect(r.data.business_date).toBe('2026-12-28');
    expect((await t.req('GET', '/api/settings', { user: U.office })).data.business_date).toBe('2026-12-28');
    const logs = await t.req('GET', '/api/audit-logs?entity=app_settings', { user: U.admin });
    expect(logs.data[0]).toMatchObject({ action: 'date_advance', before: { business_date: '2026-12-27' }, after: { business_date: '2026-12-28' } });
  });

  it('日付送りを許可しない設定（本番）では進められない', async () => {
    t.handle.sqlite.prepare("UPDATE app_settings SET value='false' WHERE key='allow_date_advance'").run();
    expect((await t.req('POST', '/api/demo/advance', { user: U.admin, json: {} })).status).toBe(409);
  });

  it('リセットで基準日に戻り、データも初期状態になる（途中の登録は消える）', async () => {
    await t.req('POST', '/api/suppliers', { user: U.office, json: { code: 'V999', name: '追加' } });
    await t.req('POST', '/api/demo/advance', { user: U.admin, json: {} });
    const r = await t.req('POST', '/api/demo/reset', { user: U.admin, json: { base_date: '2027-01-10' } });
    expect(r.data.business_date).toBe('2027-01-10');
    expect(t.handle.db.select().from(schema.suppliers).all().length).toBe(4);
    expect(getBusinessDate(t.handle.db)).toBe('2027-01-10');
    // 期限は基準日からの相対日で作られる
    const e1 = t.handle.db.select().from(schema.lots).where(eq(schema.lots.id, 1)).get()!;
    expect(e1.expiry_date).toBe('2027-01-19'); // D+9
    // ログインはリセット後も有効（利用者IDは同じ）
    expect((await t.req('GET', '/api/me', { user: U.admin })).data.user.name).toContain('管理者');
  });

  it('ダッシュボードに期限接近・期限未確認ロットが出る（5.1）', async () => {
    const d = (await t.req('GET', '/api/dashboard', { user: U.office })).data;
    expect(d.unconfirmed_lots.map((l: any) => l.item_name)).toEqual(['黒糖']);
    expect(d.expiring_lots).toEqual([]); // E1は D+9 で7日より先
    await t.req('POST', '/api/demo/advance', { user: U.admin, json: { days: 3 } });
    const d2 = (await t.req('GET', '/api/dashboard', { user: U.office })).data;
    expect(d2.expiring_lots.map((l: any) => l.lot_no).length).toBe(1); // E1：残り6日
  });
});

describe('M01 品目マスタ', () => {
  it('登録・更新ができ、操作ログに前後が残る。コード重複は 409', async () => {
    const g = idOf(schema.units, 'g'); const pc = idOf(schema.units, 'pc');
    const body = { code: 'P901', name: 'テスト菓子', item_type: 'product', base_unit_id: pc, default_unit_id: pc, expiry_type: 'best_before', shelf_life_days: 10, allergens: [] };
    const r = await t.req('POST', '/api/items', { user: U.office, json: body });
    expect(r.status).toBe(201);
    expect((await t.req('POST', '/api/items', { user: U.office, json: body })).status).toBe(409);
    const up = await t.req('PUT', `/api/items/${r.data.id}`, { user: U.office, json: { ...body, name: '改名', shelf_life_days: 12 } });
    expect(up.data.name).toBe('改名');
    const logs = (await t.req('GET', '/api/audit-logs?entity=items', { user: U.admin })).data;
    expect(logs[0]).toMatchObject({ action: 'update', before: { name: 'テスト菓子' }, after: { name: '改名' } });
    // 製品に期限日数がなければ入力エラー、詰め合わせは任意（D-22）
    expect((await t.req('POST', '/api/items', { user: U.office, json: { ...body, code: 'P902', shelf_life_days: null } })).status).toBe(400);
    expect((await t.req('POST', '/api/items', { user: U.office, json: { ...body, code: 'P903', shelf_life_days: null, is_set: true } })).status).toBe(201);
    // 個数品目の安全在庫は整数
    expect((await t.req('POST', '/api/items', { user: U.office, json: { ...body, code: 'P904', safety_stock_qty: 1500 } })).status).toBe(400);
    void g;
  });

  it('製品の含有アレルゲンは配合から導出（小麦・卵）、注意喚起は別に出る（D-12）', async () => {
    const p = idOf(schema.items, 'P001');
    const d = (await t.req('GET', `/api/items/${p}`, { user: U.office })).data;
    const name = (id: number) => t.handle.db.select().from(schema.allergens).where(eq(schema.allergens.id, id)).get()!.name;
    expect(d.derived_allergens.contains.map(name)).toEqual(['小麦', '卵']);
    expect(d.derived_allergens.advisory.map(name)).toEqual(['乳']);
    const sablé = (await t.req('GET', `/api/items/${idOf(schema.items, 'P002')}`, { user: U.office })).data;
    expect(sablé.derived_allergens.contains.map(name)).toEqual(['小麦', '卵', '乳']);
    // 詰め合わせは構成製品の和集合
    const set = (await t.req('GET', `/api/items/${idOf(schema.items, 'S001')}`, { user: U.office })).data;
    expect(set.derived_allergens.contains.map(name)).toEqual(['小麦', '卵']);
  });

  it('製品に manual で含有を追加すると導出に加わる。原材料への advisory は拒否', async () => {
    const p = (await t.req('GET', `/api/items/${idOf(schema.items, 'P003')}`, { user: U.office })).data;
    const peanut = idOf(schema.allergens, 'peanut');
    const body = { ...p, allergens: [{ allergen_id: peanut, source: 'manual' }] };
    expect((await t.req('PUT', `/api/items/${p.id}`, { user: U.office, json: body })).status).toBe(200);
    const d = (await t.req('GET', `/api/items/${p.id}`, { user: U.office })).data;
    expect(d.derived_allergens.contains).toContain(peanut);
    const flour = (await t.req('GET', `/api/items/${idOf(schema.items, 'M001')}`, { user: U.office })).data;
    expect((await t.req('PUT', `/api/items/${flour.id}`, { user: U.office, json: { ...flour, allergens: [{ allergen_id: peanut, source: 'advisory' }] } })).status).toBe(400);
  });
});

describe('M02 単位換算', () => {
  const test = (body: any) => t.req('POST', '/api/unit-conversions/test', { user: U.admin, json: body });
  it('3ケース＝216個、100個＝16箱＋4個（端数は包装の段で表示）', async () => {
    const p = idOf(schema.items, 'P001');
    const r1 = await test({ item_id: p, value: 3, from_unit_id: idOf(schema.units, 'case'), to_unit_id: idOf(schema.units, 'pc') });
    expect(r1.data.result).toMatchObject({ value: '216', unit: '個' });
    const r2 = await test({ item_id: p, value: 100, from_unit_id: idOf(schema.units, 'pc'), to_unit_id: idOf(schema.units, 'box') });
    expect(r2.data.result.value).toBe('16.667');
    expect(r2.data.breakdown_text).toBe('1ケース＋4箱＋4個');
  });
  it('鶏卵 1個≒60g は概算：目安としては換算できるが、概算印が付く', async () => {
    const egg = idOf(schema.items, 'M004');
    const r = await test({ item_id: egg, value: 104, from_unit_id: idOf(schema.units, 'g'), to_unit_id: idOf(schema.units, 'pc') });
    expect(r.data.result.approximate).toBe(true);
    expect(r.data.result.value).toBe('1.733');
  });
  it('個数品目で端数になる換算は警告（換算テスト）', async () => {
    const r = await test({ item_id: idOf(schema.items, 'P001'), value: 0.3, from_unit_id: idOf(schema.units, 'box') });
    expect(r.data.warnings.length).toBe(1);
  });
  it('共通換算は同じ換算元1件まで（一意制約）。種別が違う共通換算・共通の概算は拒否', async () => {
    const kg = idOf(schema.units, 'kg'); const g = idOf(schema.units, 'g'); const pc = idOf(schema.units, 'pc');
    expect((await t.req('POST', '/api/unit-conversions', { user: U.admin, json: { item_id: null, from_unit_id: kg, to_unit_id: g, factor_milli: 1000000 } })).status).toBe(409);
    expect((await t.req('POST', '/api/unit-conversions', { user: U.admin, json: { item_id: null, from_unit_id: pc, to_unit_id: g, factor_milli: 1000 } })).status).toBe(400);
  });
  it('品目別の換算先は基準単位だけ。個数品目で端数になる係数は警告付きで登録できる', async () => {
    const p = idOf(schema.items, 'P001');
    const bag = idOf(schema.units, 'bag'); const pc = idOf(schema.units, 'pc'); const g = idOf(schema.units, 'g');
    expect((await t.req('POST', '/api/unit-conversions', { user: U.admin, json: { item_id: p, from_unit_id: bag, to_unit_id: g, factor_milli: 1000 } })).status).toBe(400);
    const r = await t.req('POST', '/api/unit-conversions', { user: U.admin, json: { item_id: p, from_unit_id: bag, to_unit_id: pc, factor_milli: 6500 } });
    expect(r.status).toBe(201);
    expect(r.data.warnings.length).toBe(1);
  });
});

describe('M03 配合の版管理', () => {
  const P001 = () => idOf(schema.items, 'P001');
  const versions = () => t.handle.db.select().from(schema.bom_versions).where(eq(schema.bom_versions.product_item_id, P001())).orderBy(schema.bom_versions.version_no).all();

  it('第2版には前版との差分（上白糖 3.000kg → 2.700kg）が出る', async () => {
    const v2 = versions()[1]!;
    const d = (await t.req('GET', `/api/boms/${v2.id}`, { user: U.manager })).data;
    expect(d.diff.against_version_no).toBe(1);
    const sugar = d.diff.lines.find((l: any) => l.component_code === 'M002');
    expect(sugar.kind).toBe('changed');
    expect(sugar.before.qty).toBe(3_000_000);
    expect(sugar.after.qty).toBe(2_700_000);
    expect(d.diff.lines.filter((l: any) => l.kind === 'unchanged').length).toBe(5);
    // 製造予定日による版の選択：D−1 から第2版
    const sel = (await t.req('GET', '/api/bom-products', { user: U.manager })).data.find((p: any) => p.id === P001());
    expect(sel.current_version_no).toBe(2);
  });

  it('新しい版の作成 → 編集 → 有効化：旧版の終了日が前日になり、有効化後は内容を変えられない', async () => {
    const created = await t.req('POST', '/api/boms', { user: U.manager, json: { product_item_id: P001(), copy_from_version_id: versions()[1]!.id } });
    expect(created.status).toBe(201);
    const v3 = created.data.version;
    expect(v3.version_no).toBe(3);
    expect((await t.req('POST', '/api/boms', { user: U.manager, json: { product_item_id: P001() } })).status).toBe(409); // 下書きは1つまで
    const kg = idOf(schema.units, 'kg'); const sheet = idOf(schema.units, 'sheet'); const pc = idOf(schema.units, 'pc');
    const lines = created.data.lines.map((l: any) => ({
      component_item_id: l.component_item_id, input_value: String((l.input_qty ?? 0) / 1000), input_unit_id: l.input_unit_id, loss_rate_permille: 0, note: '',
    }));
    lines.find((l: any) => l.component_item_id === idOf(schema.items, 'M002')).input_value = '2.5';
    const save = await t.req('PUT', `/api/boms/${v3.id}`, { user: U.manager, json: { base_output_value: '600', base_output_unit_id: pc, shelf_life_days: null, change_reason: '上白糖を 2.500kg に', lines } });
    expect(save.status).toBe(200);
    expect(save.data.lines.find((l: any) => l.component_code === 'M002').qty).toBe(2_500_000);
    // 開始日は業務日付以降
    const bad = await t.req('POST', `/api/boms/${v3.id}/activate`, { user: U.manager, json: { effective_from: '2026-12-26' } });
    expect(bad.status).toBe(409);
    expect(bad.data.details.issues.map((i: any) => i.code)).toContain('start_before_business_date');
    const ok = await t.req('POST', `/api/boms/${v3.id}/activate`, { user: U.manager, json: { effective_from: '2027-01-05' } });
    expect(ok.status).toBe(200);
    const vs = versions();
    expect(vs[1]!.effective_to).toBe('2027-01-04');
    expect(vs[2]).toMatchObject({ status: 'active', effective_from: '2027-01-05', effective_to: null, approved_by: U.manager });
    // 凍結
    expect((await t.req('PUT', `/api/boms/${v3.id}`, { user: U.manager, json: { base_output_value: '600', base_output_unit_id: pc, change_reason: 'x', lines } })).status).toBe(409);
    expect((await t.req('DELETE', `/api/boms/${v3.id}`, { user: U.manager })).status).toBe(409);
    void kg; void sheet;
  });

  it('旧版を固定した確定済み指示があると新版を有効化できない（確定解除後は可能）。案の版は選び直される', async () => {
    const db = t.handle.db;
    const v1 = versions()[0]!; const v2 = versions()[1]!;
    const line = db.select().from(schema.production_lines).get()!;
    const ins = (no: string, date: string, status: any, ver: number) => db.insert(schema.production_orders).values({ order_no: no, item_id: P001(), bom_version_id: ver, production_line_id: line.id, planned_date: date, planned_qty: 624000, status }).returning().get();
    const released = ins('PO-1', '2027-01-06', 'released', v2.id);
    const plan = ins('PO-2', '2027-01-07', 'planned', v2.id);
    const created = await t.req('POST', '/api/boms', { user: U.manager, json: { product_item_id: P001(), copy_from_version_id: v2.id } });
    const id = created.data.version.id;
    const r = await t.req('POST', `/api/boms/${id}/activate`, { user: U.manager, json: { effective_from: '2027-01-05' } });
    expect(r.status).toBe(409);
    const blk = r.data.details.issues.find((i: any) => i.code === 'orders_block');
    expect(blk.orders.map((o: any) => o.orderNo)).toEqual(['PO-1']);
    expect(versions()[2]!.status).toBe('draft'); // 何も変わっていない
    // 確定解除（planned に戻す）→ 有効化できる。案は新版へ選び直される
    db.update(schema.production_orders).set({ status: 'planned' }).where(eq(schema.production_orders.id, released.id)).run();
    const ok = await t.req('POST', `/api/boms/${id}/activate`, { user: U.manager, json: { effective_from: '2027-01-05' } });
    expect(ok.status).toBe(200);
    const po2 = db.select().from(schema.production_orders).where(eq(schema.production_orders.id, plan.id)).get()!;
    expect(po2.bom_version_id).toBe(id);
    void v1;
  });

  it('適用終了日の変更・廃止は理由が必須で、履歴が残る。確定済み指示の日付より前には設定できない', async () => {
    const db = t.handle.db;
    const v2 = versions()[1]!;
    const line = db.select().from(schema.production_lines).get()!;
    db.insert(schema.production_orders).values({ order_no: 'PO-9', item_id: P001(), bom_version_id: v2.id, production_line_id: line.id, planned_date: '2027-01-20', planned_qty: 48000, status: 'released' }).run();
    expect((await t.req('POST', `/api/boms/${v2.id}/end-date`, { user: U.manager, json: { effective_to: '2027-01-31', reason: '' } })).status).toBe(400);
    const early = await t.req('POST', `/api/boms/${v2.id}/end-date`, { user: U.manager, json: { effective_to: '2027-01-19', reason: '切替のため' } });
    expect(early.status).toBe(409);
    const ok = await t.req('POST', `/api/boms/${v2.id}/end-date`, { user: U.manager, json: { effective_to: '2027-01-20', reason: '切替のため' } });
    expect(ok.status).toBe(200);
    expect(ok.data.version.effective_to).toBe('2027-01-20');
    // 確定済みの指示がある間は廃止できない
    expect((await t.req('POST', `/api/boms/${v2.id}/retire`, { user: U.manager, json: { reason: '廃番' } })).status).toBe(409);
    db.update(schema.production_orders).set({ status: 'completed' }).run();
    const ret = await t.req('POST', `/api/boms/${v2.id}/retire`, { user: U.manager, json: { reason: '廃番' } });
    expect(ret.data.version.status).toBe('retired');
    const logs = (await t.req('GET', '/api/audit-logs?entity=bom_versions', { user: U.admin })).data;
    expect(logs.map((l: any) => l.action).slice(0, 2)).toEqual(['retire', 'end_date']);
    expect(logs[0].reason).toBe('廃番');
  });

  it('詰め合わせの構成登録：構成製品＋資材は有効化でき、詰め合わせを入れると拒否される（D-22）', async () => {
    const S = idOf(schema.items, 'S001');
    const pc = idOf(schema.units, 'pc'); const box = idOf(schema.units, 'box'); const sheet = idOf(schema.units, 'sheet');
    const sv = t.handle.db.select().from(schema.bom_versions).where(eq(schema.bom_versions.product_item_id, S)).get()!;
    const created = await t.req('POST', '/api/boms', { user: U.manager, json: { product_item_id: S, copy_from_version_id: sv.id } });
    const id = created.data.version.id;
    const mk = (items: [string, string, number][]) => items.map(([c, v, u]) => ({ component_item_id: idOf(schema.items, c), input_value: v, input_unit_id: u, loss_rate_permille: 0, note: '' }));
    // 別の詰め合わせを作って構成に入れてみる
    const g = await t.req('POST', '/api/items', { user: U.office, json: { code: 'S901', name: '別の詰め合わせ', item_type: 'product', is_set: true, base_unit_id: box, default_unit_id: box, expiry_type: 'best_before', allergens: [] } });
    expect(g.status).toBe(201);
    // 下書きの保存は通るが、有効化の検査で「詰め合わせの中に詰め合わせ」が止まる
    const save = await t.req('PUT', `/api/boms/${id}`, { user: U.manager, json: { base_output_value: '1', base_output_unit_id: box, change_reason: '', lines: mk([['P001', '6', pc], ['S901', '1', box]]) } });
    expect(save.status).toBe(200);
    const bad = await t.req('POST', `/api/boms/${id}/activate`, { user: U.manager, json: { effective_from: '2027-01-05' } });
    expect(bad.status).toBe(409);
    expect(bad.data.details.issues.map((i: any) => i.code)).toContain('set_in_set');
    // 構成製品＋資材なら有効化できる。詰め合わせのアレルゲンは構成の和集合
    const ok = await t.req('PUT', `/api/boms/${id}`, { user: U.manager, json: { base_output_value: '1', base_output_unit_id: box, change_reason: '黒糖を8個に', lines: mk([['P001', '4', pc], ['P003', '8', pc], ['K002', '1', sheet]]) } });
    expect(ok.status).toBe(200);
    expect(ok.data.lines.length).toBe(3);
    const act = await t.req('POST', `/api/boms/${id}/activate`, { user: U.manager, json: { effective_from: '2027-01-05' } });
    expect(act.status).toBe(200);
    expect(act.data.version.status).toBe('active');
  });
});
