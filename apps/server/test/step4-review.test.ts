// 2026-12-28 独立検証。指示・製造実績・切替・在庫移動を実APIで作る。
import { beforeEach, afterEach, it, expect } from 'vitest';
import { verifyBalances } from '@koume/db';
import { addDays } from '@koume/domain';
import { setup, U } from './helpers';

const D = '2026-12-28', d = (n: number) => addDays(D, n);
let t: ReturnType<typeof setup>;
beforeEach(() => { t = setup(D); });
afterEach(() => {
  expect(verifyBalances(t.handle.db)).toEqual([]);
  expect(t.handle.sqlite.pragma('foreign_key_check')).toEqual([]);
  t.handle.sqlite.close();
});
const sql = (q: string, ...args: number[]) => t.handle.sqlite.prepare(q).all(...args) as any[];
const req = (path: string, json?: unknown, method = 'POST') => t.req(method, '/api/' + path, { json, user: U.admin });
async function ok(path: string, json?: unknown, method = 'POST') {
  const r = await req(path,json,method);
  expect(r.status, path+' '+JSON.stringify(r.data.error)).toBeLessThan(300);
  return r.data;
}
const get = (path: string) => ok(path,undefined,'GET');
const po = (id: number) => 'production-orders/'+id;
const result = (id: number) => 'floor/results/'+id;
async function order(item = 1, qty = 48, unit = 3) {
  const {id} = await ok('production-orders',{item_id:item, planned_date:D, planned_qty_value:qty, planned_qty_unit_id:unit});
  await ok(po(id)+'/release',{});
  return id as number;
}
const start = async (id: number, kind='new') => (await ok('floor/orders/'+id+'/start',{kind})).result_id as number;
async function produce(id: number, good_input: Record<string,number>, kind='new', expected?: number) {
  const path = result(await start(id,kind));
  await ok(path,{good_input,...(expected ? {expected_value:expected,expected_unit_id:3}: {})},'PUT');
  await ok(path+'/consume',{proposed:true});
  return ok(path+'/register');
}
const advance = (days=1) => ok('demo/advance',{days});
const egg = (rid: number) => sql("select * from production_consumptions where production_result_id=? and lot_id=?",rid,t.seed.lotAliases.E1!)[0];
const hold = (id:number) => ok('lots/'+id+'/hold',{reason:'検証保留'});
async function register48() { return (await produce(await order(),{box:8})).result_id as number; }

it('D-13 期限日数を20→10に変更後、差し替えで再計算した期限が保存値と異なる場合も拒否する', async () => {
  const rid=await register48();
  const detail=await get('items/1');
  await ok('items/1',{...detail,shelf_life_days:10},'PUT');
  const r=await req(result(rid)+'/correct',{reason:'原料取り違え',consumptions:[{id:egg(rid).id,lot_id:t.seed.lotAliases.E2}]});
  expect(r.status).toBe(409);
  expect(r.data.details.code).toBe('correction_changes_lot');
  expect(sql("select expiry_date from lots where production_result_id=?",rid)[0].expiry_date).toBe(d(20));
  expect(sql("select * from inventory_transactions where tx_type='consume_correct'")).toHaveLength(0);
  await ok(result(rid)+'/correct',{reason:'個数のみ',good_input:{pc:47}});
});

it('D-13 同じ投入行を2回送っても補正を二重計上しない', async () => {
  const rid=await register48();
  const ch={id:egg(rid).id,input_value:'400',input_unit_id:1};
  const response=await req(result(rid)+'/correct',{reason:'鶏卵480→400g',consumptions:[ch,ch]});
  expect([400,422]).toContain(response.status);
  expect(sql("select * from inventory_transactions where tx_type='consume_correct'")).toHaveLength(0);
  expect(egg(rid).qty).toBe(480000);
});

it('D-21 保留後、同じ場所の投入を増やして追加払出しは不可。減量での戻しは可', async () => {
  const rid=await register48(), c=egg(rid);
  await hold(c.lot_id);
  const patch=(n:number)=>({reason:'量変更',consumptions:[{id:c.id,input_value:n,input_unit_id:1}]});
  expect((await req(result(rid)+'/correct',patch(500))).status).toBe(409);
  await ok(result(rid)+'/correct',patch(400));
  expect(egg(rid).qty).toBe(400000);
});

it('D-09 入数変更後にT03が同じ内訳を再送しても、投入量だけの訂正で良品数を変えない',async()=>{
  const rid=await register48();
  const conv=(await get('unit-conversions?item_id=1')).find((x:any)=>x.from_unit_id===5);
  await ok('unit-conversions/'+conv.id,{...conv,factor_milli:12000},'PUT');
  const r=await ok(result(rid)+'/correct',{reason:'投入量',good_input:{box:8},consumptions:[{id:egg(rid).id,input_value:'400',input_unit_id:1}]});
  expect(r.good_qty).toBe(48000);
  expect(sql("select qty from inventory_transactions where tx_type='produce_correct'")).toEqual([]);
});

it('3.6 入数を削除した後でも日をまたいだ下書きを開いて中止できる',async()=>{
  const path=result(await start(await order()));
  await ok(path,{good_input:{box:8}},'PUT');
  const conv=(await get('unit-conversions?item_id=1')).find((x:any)=>x.from_unit_id===5);
  await ok('unit-conversions/'+conv.id,undefined,'DELETE');
  await advance();
  expect((await get(path)).stale).toBe(true);
  await ok(path+'/discard');
});

it('D-05 手直し品の第2候補も順位と提案外理由が必要',async()=>{
  const id=await order(1,144);
  await produce(id,{pc:48},'new',48);
  const second=await produce(id,{pc:48},'continue',48);
  await advance(2);
  const path=result(await start(id,'continue'));
  expect((await get(path)).rework_candidates.map((x:any)=>x.fefo_rank)).toEqual([1,2]);
  const body={lot_id:second.lot_id,input_value:2,input_unit_id:3};
  expect((await req(path+'/consume',body)).status).toBe(422);
  await ok(path+'/consume',{...body,override_reason:'開封済み'});
});

it('4.4項7 保留で解放したXは双方向の実績結合から消え、Yだけが製品につながる',async()=>{
  const path=result(await start(await order()));
  await ok(path+'/consume',{proposed:true});
  const {E1,E2}=t.seed.lotAliases;
  await hold(E1!);
  await ok(path,{good_input:{pc:48}},'PUT');
  expect((await req(path+'/register')).status).toBe(422);
  await ok(path+'/consume',{proposed:true});
  const product=await ok(path+'/register');
  const join="select c.lot_id source,l.id product from production_consumptions c join production_results r on r.id=c.production_result_id join lots l on l.production_result_id=r.id where c.status='consumed' and r.status='confirmed'";
  expect(sql(join+' and c.lot_id=?',E1!)).toEqual([]);
  expect(sql(join+' and l.id=? and c.lot_id in (?,?)',product.lot_id,E1!,E2!)).toEqual([{source:E2,product:product.lot_id}]);
  expect(sql("select * from inventory_transactions where tx_type='consume' and lot_id=?",E1!)).toHaveLength(0);
});

async function demand(n:number, day:number, customer=3) {
  await ok('orders',{customer_id:customer,order_date:D,ship_date:d(day),lines:[{item_id:1,input_value:n,input_unit_id:3}],confirm:true});
}
const plan=async()=> (await get('plan')).result;
const assigned=(p:any)=>p.items.find((x:any)=>x.itemId===1).demands[0].assigned.map((a:any)=>[a.day,a.supplyKind,a.qty]);
it('4.4項8(b) 製造後のT・T+1・T+2で同じロットだけがT+2に充たる',async()=>{
  await demand(48,0);
  const id=(await ok('plan/generate',{to:d(5)})).created[0].id;
  await ok(po(id)+'/release',{});
  await produce(id,{pc:48});
  await ok('floor/orders/'+id+'/complete');
  for(let i=0;i<3;i++){
    if(i)await advance();
    const p=await plan();
    expect(p.cases).toHaveLength(0);
    expect(assigned(p)).toEqual([[d(2),'lot',48000]]);
  }
});

it.each([true,false])('4.4項8(m)①② 翌日中止前後の充当と再開。登録済み=%s',async(continued)=>{
  await demand(96,2);
  const id=await order(1,96);
  if(continued)await produce(id,{pc:48},'new',48);
  const kind=continued?'continue':'new';
  const path=result(await start(id,kind));
  await ok(path+'/consume',{proposed:true});
  await advance();
  for(const discard of [false,true]){
    if(discard)await ok(path+'/discard');
    const p=await plan();
    expect(assigned(p)).toEqual(continued?[[d(2),'lot',48000],[d(3),'order',48000]]:[[d(3),'order',96000]]);
    expect(p.cases).toHaveLength(0);
  }
  if(!continued){
    expect((await req('floor/orders/'+id+'/start',{kind})).status).toBe(409);
    await ok(po(id)+'/unrelease'); await ok(po(id),{planned_date:d(1)},'PUT');
    expect((await ok(po(id)+'/release',{})).release_no).toBe(2);
  }
  const r=await produce(id,{pc:continued?48:96},kind);
  expect(r.usable_from).toBe(d(3));
  expect(assigned(await plan())).toEqual(continued?[[d(2),'lot',48000],[d(3),'lot',48000]]:[[d(3),'lot',96000]]);
});

it.each([true,false])('4.4項8(m)④ 翌日から期限10日の新版。継続=%s',async(continued)=>{
  t.handle.sqlite.exec('update customers set shelf_life_min_days=12 where id=2');
  await demand(96,3,2);
  const id=await order(1,96);
  const v=(await ok('boms',{product_item_id:1,copy_from_version_id:2})).version;
  t.handle.sqlite.prepare('update bom_versions set shelf_life_days=10 where id=?').run(v.id);
  await ok('boms/'+v.id+'/activate',{effective_from:d(1)});
  if(continued)await produce(id,{pc:48},'new',48);
  await advance();
  const p=await plan();
  expect(p.cases).toHaveLength(0);
  if(continued){
    expect(assigned(p)).toEqual([[d(3),'lot',48000],[d(3),'order',48000]]);
    expect((await produce(id,{pc:48},'continue')).expiry_date).toBe(d(21));
  }else{
    expect(assigned(p)).toEqual([]);
    expect((await get('requirements')).orders[0].versionNo).toBe(3);
    await ok(po(id)+'/unrelease'); await ok(po(id),{planned_date:d(1)},'PUT'); await ok(po(id)+'/release',{});
    expect(assigned(await plan())).toEqual([]);
    expect((await produce(id,{pc:96})).expiry_date).toBe(d(11));
  }
});

it('4.4項3(f) D+1から使える構成製品をDには拒否、中止・再確定後に実投入する',async()=>{
  const a=await order(), b=await order(3), s=await order(4,1,5);
  t.handle.sqlite.exec('update items set lead_days=1 where id in (1,3)');
  const lot=await produce(a,{pc:48});
  await produce(b,{pc:48});
  const path=result(await start(s));
  expect((await req(path+'/consume',{lot_id:lot.lot_id})).status).toBe(409);
  await advance();
  expect((await req(path+'/consume',{lot_id:lot.lot_id})).status).toBe(409);
  await ok(path+'/discard');
  await ok(po(s)+'/unrelease'); await ok(po(s),{planned_date:d(1)},'PUT'); await ok(po(s)+'/release',{});
  const set=await produce(s,{box:1});
  expect(set.expiry_date).toBe(d(15));
  expect(sql('select made_on from lots where id=?',set.lot_id)[0].made_on).toBe(d(1));
});

it('4.4項8(m)③・N16 組立前日に期限切れになる構成品と、予約の計画上の復元・中止',async()=>{
  t.handle.sqlite.exec('update items set lead_days=0 where id in (1,3); update items set shelf_life_days=0 where id=1');
  const a=await order(), b=await order(3), s=await order(4,1,5);
  await produce(a,{pc:6}); await produce(b,{pc:6});
  await ok('floor/orders/'+a+'/complete'); await ok('floor/orders/'+b+'/complete');
  t.handle.sqlite.exec('update items set lead_days=2,shelf_life_days=20 where id=1');
  const path=result(await start(s));
  await ok(path+'/consume',{proposed:true});
  await advance();
  for(const discard of [false,true]){
    if(discard)await ok(path+'/discard');
    const p=await plan();
    expect(p.setLots[0]).toMatchObject({assemblyDate:d(1),formable:0});
    expect(p.setLots[0].shortages.map((s:any)=>[s.componentItemId,s.qty,s.availableFrom])).toEqual([[1,6000,d(3)]]);
    expect(sql("select id from production_consumptions where status='reserved'")).toHaveLength(discard?0:3);
  }
});

const checks = {equipment_cleaned:true,tools_replaced:true,leftovers_removed:true,visual_check:true};
const target = async(id:number)=>(await get('floor/orders/'+id+'/changeover')).target;
const record = (id:number, expected_target:string, status='ok')=>req('floor/changeover-checks',{
  production_order_id:id,performed_by:U.floor1,confirmed_by:U.floor2,checklist:checks,result:status,expected_target,
});
async function milk() {
  const id=await order(2,100,4);
  const lot=await produce(id,{sheet:100});
  await ok('floor/orders/'+id+'/complete');
  return lot;
}

it('4.4項6(a)(b)(c)(d)(g) 実製造A→Cで旧OKと表示内容が失効。同時刻のNG→OKは新IDを参照',async()=>{
  const a=await milk(), id=await order();
  const original=await target(id);
  expect((await record(id,original)).status).toBe(201);
  const c=await milk();
  const open='floor/orders/'+id+'/start';
  const blocked=async()=>expect((await req(open,{kind:'new'})).status).toBe(409);
  await blocked();
  expect((await record(id,original)).status).toBe(409);
  const view=await get('floor/orders/'+id+'/changeover');
  expect(view).toMatchObject({prev:{result_id:c.result_id},advisory_names:['乳'],removed_allergen_names:['乳']});
  expect((await record(id,view.target,'ng')).status).toBe(201);
  expect((await record(id,view.target)).status).toBe(409);
  await blocked();
  const fresh=await record(id,await target(id));
  expect(fresh.status).toBe(201);
  t.handle.sqlite.exec("update changeover_checks set performed_at='2026-12-28T09:00:00+09:00'");
  const rid=await start(id);
  expect(sql('select changeover_check_id from production_results where id=?',rid)[0].changeover_check_id).toBe(fresh.data.id);
  expect(sql('select * from changeover_checks order by id').map(r=>[r.prev_production_result_id,r.result])).toEqual([[a.result_id,'ok'],[c.result_id,'ng'],[c.result_id,'ok']]);
  const other=await order();
  expect((await req('floor/orders/'+other+'/start',{kind:'new'})).data.details.code).toBe('line_busy');
});

it('4.4項8(i) 実製造→計画自動作成→確定解除→再作成。旧指示・旧記録は残り、別番号には新しいOKが必要',async()=>{
  await milk();
  await demand(96,2);
  async function generate(){
    const g=await ok('plan/generate',{to:d(5)});
    expect(g.created).toHaveLength(1);
    const id=g.created[0].id;
    await ok(po(id)+'/release',{});
    return id;
  }
  const old=await generate();
  const previous=await record(old,await target(old));
  expect(previous.status).toBe(201);
  await ok(po(old)+'/unrelease');
  const next=await generate();
  const orders=sql('select * from production_orders where id in (?,?) order by id',old,next);
  expect(orders.map(x=>x.status)).toEqual(['cancelled','released']);
  expect(orders[1].order_no).not.toBe(orders[0].order_no);
  expect(orders[1].planned_qty).toBe(96000);
  expect(sql('select next_production_order_id from changeover_checks where id=?',previous.data.id)[0].next_production_order_id).toBe(old);
  expect((await req('floor/orders/'+next+'/start',{kind:'new'})).status).toBe(409);
  expect((await record(next,await target(next))).status).toBe(201);
  await start(next);
});

it('D-05 表示した提案から変わった場合は一括OK全体を戻す',async()=>{
  const path=result(await start(await order()));
  const info=await get(path);
  const expected_picks=info.lines.flatMap((l:any)=>l.proposal.picks.map((p:any)=>[l.bom_line_id,p.lot_id,p.location_id,p.qty]));
  await hold(t.seed.lotAliases.E1!);
  expect((await req(path+'/consume',{proposed:true,expected_picks})).status).toBe(409);
  expect(sql('select * from production_consumptions')).toEqual([]);
});

it('D-21 2ロットに分かれた鶏卵の片方が保留されたら、元の画面のまま登録できない',async()=>{
  const path=result(await start(await order()));
  const extra=await ok('receipts',{supplier_id:1,received_on:D,lines:[{item_id:8,input_unit_id:1,input_value:'100',expiry_date:d(1)}]});
  await ok(path,{good_input:{pc:48}},'PUT');
  await ok(path+'/consume',{proposed:true});
  const ids=sql("select id from production_consumptions where status='reserved'").map(c=>c.id);
  expect(ids).toHaveLength(7);
  await hold(extra.lots[0].lot_id);
  expect((await req(path+'/register',{expected_reservations:ids})).status).toBe(409);
  expect(sql("select * from inventory_transactions where tx_type='consume'")).toEqual([]);
});

it('4.4項7 手直し先を自分または自分を使ったロットへ差し替えて循環させない',async()=>{
  t.handle.sqlite.exec('update items set lead_days=0 where id=1');
  const id=await order(1,144);
  const first=await produce(id,{pc:48},'new',48);
  const withRework=async(lot_id:number)=>{
    const path=result(await start(id,'continue'));
    await ok(path,{good_input:{pc:48},expected_value:48,expected_unit_id:3},'PUT');
    await ok(path+'/consume',{proposed:true});
    const info=await ok(path+'/consume',{lot_id,input_value:1,input_unit_id:3,override_reason:'手直し'});
    return {c:info.created[0].id,lot:await ok(path+'/register'),path};
  };
  const second=await withRework(first.lot_id), third=await withRework(second.lot.lot_id);
  for(const lot_id of [second.lot.lot_id,third.lot.lot_id]){
    const res=await req(second.path+'/correct',{reason:'手直しの訂正',consumptions:[{id:second.c,lot_id}]});
    expect(res.status).toBe(409);
  }
});

it('D-09 個数基準の資材にロスを設定しても自動提案で端数のまま払出しはできない',async()=>{
  t.handle.sqlite.exec("update bom_lines set loss_rate_permille=100 where component_item_id=(select id from items where code='K001')");
  const path=result(await start(await order()));
  const line=(await get(path)).lines.find((l:any)=>l.component.code==='K001');
  expect(line.planned_qty).toBe(52800);
  expect((await req(path+'/consume',{proposed:true})).status).toBe(422);
  await ok(path+'/consume',{bom_line_id:line.bom_line_id,lot_id:line.candidates[0].lot_id,input_value:53,input_unit_id:4});
  await ok(path+'/consume',{proposed:true});
  await ok(path,{good_input:{pc:48}},'PUT');
  await ok(path+'/register');
});

it('4.4項6(e)(h) 実製造後のOK、卵抜き新版をM03で作成・有効化し、翌日に再確定',async()=>{
  await milk();
  const id=await order();
  const check=await record(id,await target(id));
  expect(check.data.removed_allergen_ids).toHaveLength(1);
  const version=await ok('boms',{product_item_id:1,copy_from_version_id:2});
  const vid=version.version.id;
  const lines=version.lines.filter((l:any)=>l.component_code!=='M004').map((l:any)=>({...l,input_value:l.input_qty/1000}));
  await ok('boms/'+vid,{lines,base_output_value:600,base_output_unit_id:3,change_reason:'卵抜き'},'PUT');
  await ok('boms/'+vid+'/activate',{effective_from:d(1)});
  await advance();
  const path='floor/orders/'+id;
  expect((await req(path+'/start',{kind:'new'})).status).toBe(409);
  await ok(po(id)+'/unrelease'); await ok(po(id),{planned_date:d(1)},'PUT');
  await ok(po(id)+'/release',{expected_bom_version_id:vid});
  const newView=await get(path+'/changeover');
  expect(newView.order.release_no).toBe(2);
  expect(newView.removed_allergen_names.sort()).toEqual(['乳','卵'].sort());
  expect((await req(path+'/start',{kind:'new'})).status).toBe(409);
  expect((await record(id,newView.target)).status).toBe(201);
  const product=await produce(id,{pc:48});
  expect(product.allergen_names).toEqual(['小麦']);
  expect(sql('select next_release_no from changeover_checks order by id').map(r=>r.next_release_no)).toEqual([1,2]);
});

it('4.4項6(a) A→Bの確認後、実際にCを製造。差分なしとalwaysの対照',async()=>{
  await milk();
  const id=await order();
  await record(id,await target(id));
  const c=await ok('production-orders',{item_id:3,planned_qty_value:48,planned_qty_unit_id:3,production_line_id:1,planned_date:D});
  await ok(po(c.id)+'/release',{});
  await record(c.id,await target(c.id));
  await produce(c.id,{pc:48}); await ok('floor/orders/'+c.id+'/complete');
  const path='floor/orders/'+id;
  expect((await get(path)).start).toMatchObject({ok:true,changeover:{required:false}});
  t.handle.sqlite.exec("update production_lines set changeover_mode='always' where id=1");
  expect((await req(path+'/start',{kind:'new'})).status).toBe(409);
  const latest=await record(id,await target(id));
  expect(latest.data.removed_allergen_ids).toEqual([]);
  await start(id);
});

it('D-13 直前の訂正を古い入力画面で上書きしない', async()=>{
  const rid=await register48();
  await ok(result(rid)+'/correct',{expected_revision:0,reason:'良品',good_input:{pc:47}});
  const r=await req(result(rid)+'/correct',{expected_revision:0,reason:'不良',good_input:{box:8},defect_input:{pc:1},defect_reason:'割れ'});
  expect(r.status).toBe(409);
  expect(sql("select qty from inventory_transactions where tx_type='produce_correct'")).toEqual([{qty:-1000}]);
});
