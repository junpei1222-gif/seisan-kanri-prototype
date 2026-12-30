import { afterEach, beforeEach, expect, it } from 'vitest';
import { schema } from '@koume/db';
import { setup, U } from './helpers';

let t: ReturnType<typeof setup>;
beforeEach(() => { t = setup(); });
afterEach(() => { t.handle.sqlite.close(); });
const post = (path: string, json: unknown = {}) => t.req('POST', '/api/' + path, { user: U.admin, json });
const get = async (path: string) => (await t.req('GET', '/api/' + path, { user: U.admin })).data;
const draft = async () => (await post('boms', { product_item_id: 1, copy_from_version_id: 2 })).data.version.id;
const day = '2026-12-27';
const activate = (id: number, effective_from = day) => post(`boms/${id}/activate`, { effective_from });
const order = (order_no: string, status: typeof schema.production_orders.$inferSelect.status, planned_date = day, bom_version_id = 2) =>
  t.handle.db.insert(schema.production_orders).values({ order_no, item_id: 1, production_line_id: 1, planned_date, planned_qty: 1000,
    status, bom_version_id, is_locked: true, release_no: 1 }).returning().get();

it('D-07 事前検査の後に追加された3状態の指示を承認時に列挙し、版・案を変えない', async () => {
  const id = await draft();
  order('plan', 'planned');
  expect((await post(`boms/${id}/activation-check`, { effective_from: day })).data.ok).toBe(true);
  order('A', 'released'); order('B', 'in_progress'); order('C', 'completed');
  const r = await activate(id);
  expect(r.status).toBe(409);
  expect(r.data.details.issues[0].orders.map((o: any) => o.orderNo).sort()).toEqual(['A','B','C']);
  expect((await get('boms/2')).version.effective_to).toBeNull();
  expect((await get('boms/' + id)).version.status).toBe('draft');
  expect(t.handle.db.select().from(schema.production_orders).all().every(o => o.bom_version_id === 2)).toBe(true);
});

it('D-07 短縮対象外の旧版を参照する固定指示も見落とさない（移行時の不整合を想定）', async () => {
  const id = await draft();
  order('old', 'released', day, 1);
  expect((await activate(id)).status).toBe(409);
});

it('D-07 開始日前の案と取消を残し、開始日と翌日の固定した案だけ版を選び直す', async () => {
  const id = await draft();
  order('before','planned'); order('same','planned','2026-12-28'); order('later','planned','2026-12-29');
  order('cancelled','cancelled','2026-12-29'); order('released','released');
  expect((await activate(id, '2026-12-28')).status).toBe(200);
  expect((await get('boms/2')).version.effective_to).toBe(day);
  const rows = t.handle.db.select().from(schema.production_orders).orderBy(schema.production_orders.id).all();
  expect(rows.map(o => o.bom_version_id)).toEqual([2,id,id,2,2]);
  expect(rows.every(o => o.release_no === 1 && o.is_locked)).toBe(true);
});

it('D-07 案の更新失敗で有効化・終了日・操作ログがすべてロールバックする', async () => {
  const id = await draft();
  order('error', 'planned');
  t.handle.sqlite.exec("CREATE TRIGGER stop_plan BEFORE UPDATE ON production_orders BEGIN SELECT RAISE(ABORT, 'test'); END");
  expect((await activate(id)).status).toBe(409);
  expect((await get('boms/2')).version.effective_to).toBeNull();
  expect((await get('boms/' + id)).version.status).toBe('draft');
  expect((await get('audit-logs?entity=bom_versions')).map((r:any) => r.action)).toEqual(['create']);
});

it('M03 実在しない開始日と終了日は4xxで拒否する', async () => {
  const id = await draft();
  const r = await activate(id,'2027-02-29');
  const e = await post('boms/2/end-date',{ effective_to:'2027-01-32', reason:'検査' });
  expect([r.status,e.status]).toEqual([400,400]);
});

it('D-23 本日の確定済みと製造実績の下書きだけを警告し、翌日の指示を含めない', async () => {
  order('a','released'); order('b','released','2026-12-28');
  const o = order('c','in_progress');
  t.handle.db.insert(schema.production_results).values({ production_order_id:o.id, business_date:day, started_at:day+'T12:00:00+09:00' }).run();
  expect(await get('demo/advance-preview')).toMatchObject({draft_results:1,released_due_today:1,next_date:'2026-12-28'});
});

it('M07 令和8年4月の改正後の初期データ', async () => {
  const rows = await get('allergens');
  const names = (category: string) => rows.filter((a:any) => a.category === category).map((a:any) => a.name);
  expect(names('mandatory')).toHaveLength(9);
  expect(names('mandatory')).toContain('カシューナッツ');
  expect(names('recommended')).toHaveLength(20);
  expect(names('recommended')).toEqual(expect.arrayContaining(['ピスタチオ','マカダミアナッツ']));
  expect(names('recommended')).not.toContain('まつたけ');
});

it('M01 栗あんまんじゅうの一覧と詳細は含有と注意喚起を同じように区別する', async () => {
  const list = await get('items');
  const detail = await get('items/1');
  expect(detail.derived_allergens).toMatchObject({contains:[4,6],advisory:[7]});
  expect(list.find((x:any) => x.code === 'P001').derived_allergens).toEqual(detail.derived_allergens);
});

async function preview(type: string, csv: string) {
  const form = new FormData();
  form.set('file',new File([csv],'review.csv')); form.set('import_type',type);
  const upload = await t.req('POST','/api/imports',{user:U.admin,form});
  expect(upload.status).toBe(201);
  const id = upload.data.job.id;
  const v = await post(`imports/${id}/validate`,{mapping:upload.data.suggested_mapping,mode:'upsert'});
  expect(v.status).toBe(200);
  return {id, ...v.data, commit:()=>post(`imports/${id}/commit`)};
}
it('D-26 検証した下書きが確定時には有効・廃止なら更新も同梱の新規行も拒否', async () => {
  const id = await draft();
  const p = await preview('boms','product_code,version_no,base_output_qty,component_code,qty,unit\nP002,2,1,M001,1,g\nP001,3,1,M001,2,g');
  expect(p.can_commit).toBe(true);
  expect((await activate(id)).status).toBe(200);
  expect((await p.commit()).status).toBe(409);
  expect((await post('boms/'+id+'/retire',{reason:'検査'})).status).toBe(200);
  expect((await p.commit()).status).toBe(409);
  expect((await get('boms/'+id)).lines).toHaveLength(6);
  expect((await get('bom-products')).find((i:any)=>i.code==='P002').versions).toHaveLength(1);
});
it('D-26 別キーで同時に検証した期首取込は先着の1ジョブしか確定できない', async () => {
  const stock = (key:string) => preview('opening_stock', 'opening_source_key,item_code,location_code,made_on,qty,unit\n'+key+',M001,WH-RAW,2026-12-01,1,bag');
  const a = await stock('A'), b = await stock('B');
  expect([a.can_commit,b.can_commit,a.job.mode]).toEqual([true,true,'insert_only']);
  expect((await b.commit()).status).toBe(200);
  expect((await a.commit()).status).toBe(409);
  expect(t.handle.sqlite.prepare("select opening_source_key from lots where origin='opening'").all()).toEqual([{opening_source_key:'B'}]);
});
it('D-26 期首キーが undefined で始まる場合も重複を検証する', async () => {
  const row = 'undefined-A,M001,WH-RAW,2026-12-01,1,bag\n';
  const p = await preview('opening_stock','opening_source_key,item_code,location_code,made_on,qty,unit\n'+row+row);
  expect(p.summary.error).toBe(1);
});
it('M08 配合の親品目の基準単位・配合明細の品目区分をCSVで変更できない', async () => {
  const p = await preview('items','code,name,item_type,base_unit,expiry_type,shelf_life_days,is_set\nS001,セット,product,g,best_before,,1\nM001,粉,product,g,best_before,10,0');
  expect(p.summary.error).toBe(2);
  expect((await p.commit()).status).toBe(409);
});
it('M08 アプリと同じコード桁数・目標良品率・ロス率の上限を適用する', async () => {
  const a = await preview('items','code,name,item_type,base_unit,expiry_type,target_yield_permille\nX,粉,material,g,none,1001');
  const b = await preview('boms','product_code,version_no,base_output_qty,component_code,qty,unit,loss_rate_permille\nP001,3,1,M001,1,g,1000');
  const c = await preview('suppliers','code,name\n'+'x'.repeat(41)+',A');
  expect([a.summary.error,b.summary.error,c.summary.error]).toEqual([1,1,1]);
});
it('D-22 承認後の品目変更でセットの入れ子や通常品への製品混入を作らない', async () => {
  const cur = await get('items/1');
  expect((await t.req('PUT', '/api/items/1', {user:U.office, json:{...cur,is_set:true}})).status).toBe(409);
  const p = await preview('items','code,name,item_type,base_unit,expiry_type,shelf_life_days,is_set\nS001,セット,product,box,best_before,10,0');
  expect(p.summary.error).toBe(1);
});

it('4.3 実績から存在しない切替確認への参照を拒否し、相互参照を含むデータもリセットできる', async () => {
  const prev = order('prev', 'completed'), next = order('next', 'in_progress');
  const started_at = day+'T12:00:00+09:00';
  const db = t.handle.db;
  const result = db.insert(schema.production_results).values({ production_order_id:prev.id, business_date:day, started_at, status:'confirmed' }).returning().get();
  const start = (changeover_check_id:number) => db.insert(schema.production_results).values({
    production_order_id:next.id, business_date:day, started_at, changeover_check_id,
  }).run();
  expect(() => start(999)).toThrow(/FOREIGN KEY/);
  const check = db.insert(schema.changeover_checks).values({
    production_line_id:1, prev_production_result_id:result.id, next_production_order_id:next.id, next_release_no:1,
    business_date:day, prev_allergen_ids:[], next_allergen_ids:[], removed_allergen_ids:[],
    performed_by:4, confirmed_by:5, performed_at:started_at, result:'ok',
  }).returning().get();
  start(check.id);
  expect((await post('demo/reset',{base_date:day})).status).toBe(200);
  expect(db.select().from(schema.production_results).all()).toHaveLength(0);
  expect(t.handle.sqlite.pragma('foreign_key_check')).toEqual([]);
});

it('D-08 版コピー後に明細の単位が概算になった場合は承認不可。凍結した旧版の数量は維持', async () => {
  const copy = await post('boms', { product_item_id: 2, copy_from_version_id: 3 });
  const butter = (await get('unit-conversions')).find((x:any) => x.item_id === 9);
  const r = await t.req('PUT','/api/unit-conversions/'+butter.id,{user:U.admin,json:{...butter,factor_milli:500000,is_approximate:true}});
  expect(r.status).toBe(200);
  const orig = await get('boms/3');
  expect(orig.lines.find((l:any)=>l.component_item_id===9)).toMatchObject({qty:5400000,input_qty:12000});
  expect((await activate(copy.data.version.id)).status).toBe(409);
});

it('M08 エラーのあったプレビューは、マスタの補完後も再検証するまで確定不可', async () => {
  const p = await preview('customers', 'code,name,default_order_unit\nZZ,移行先,CS');
  expect(p.can_commit).toBe(false);
  expect((await post('units',{code:'CS',name:'ケース2',dimension:'package'})).status).toBe(201);
  expect((await p.commit()).status).toBe(409);
  expect((await get('customers')).some((x:any)=>x.code==='ZZ')).toBe(false);
  const v = await post('imports/'+p.id+'/validate',{mapping:p.job.mapping,mode:'upsert'});
  expect(v.data.can_commit).toBe(true);
  expect((await p.commit()).status).toBe(200);
});
