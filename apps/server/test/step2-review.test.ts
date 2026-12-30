// ステップ2独立検証。残高照合の期待値はアプリの再計算関数を通さず SQLite で求める。
import { expect, it, beforeEach, afterEach } from 'vitest';
import { checkLotUsable, type UsePurpose } from '@koume/domain';
import { schema, postStockTx, verifyBalances } from '@koume/db';
import { setup, U } from './helpers';

const day = '2028-02-29';
const purposes: UsePurpose[] = ['consume', 'allocate', 'ship', 'plan'];
for (const purpose of purposes) {
  it('D-21 ' + purpose + ' の境界と不可理由の重複', () => {
    for (const status of ['available', 'hold', 'disposed'] as const)
      for (const allergensConfirmed of [false, true])
        for (const expiryConfirmed of [false, true])
          for (const expiryDate of [null, '2028-02-28', day, '2028-03-01'])
            for (const usableFrom of ['2028-02-28', day, '2028-03-01'])
              for (const needQty of [6, 7]) {
                const r = checkLotUsable({
                  purpose, targetDate: day, needQty, ownHeldQty: 1,
                  balance: { qty: 10, allocatedQty: 2, reservedQty: 3 },
                  lot: { status, expiryConfirmed, allergensConfirmed, expiryType: 'none', expiryDate, usableFrom, madeOn: '2028-02-01' },
                });
                const expected = [
                  status !== 'available' && status, !expiryConfirmed && 'expiry_unconfirmed',
                  !allergensConfirmed && 'allergens_unconfirmed', expiryDate === '2028-02-28' && 'expired',
                  usableFrom === '2028-03-01' && 'not_yet_usable', needQty === 7 && 'insufficient_qty',
                ].filter(Boolean);
                expect(r.usable).toBe(expected.length === 0);
                expect(r.reasons.map(x => x.code)).toEqual(expected);
              }
  });
}

let t: ReturnType<typeof setup>;
beforeEach(() => { t = setup(day); });
afterEach(() => t.handle.sqlite.close());
const sql = (q: string) => t.handle.sqlite.prepare(q);
const id = (table: string, code: string) => sql('SELECT id FROM ' + table + ' WHERE code=?').pluck().get(code) as number;
const post = (path: string, json: unknown, user = U.warehouse) => t.req('POST', '/api/' + path, { user, json });
function receipt(input_value = '100') {
  const line = { item_id: id('items', 'M004'), input_unit_id: id('units', 'g'), input_value, supplier_lot_no: '外-99' };
  return { received_on: day, supplier_id: 1, lines: [line, { ...line, expiry_date: day }] };
}
function check() {
  const expected = sql(`WITH movements AS (
    SELECT lot_id,location_id,qty,0 a,0 r FROM inventory_transactions
    UNION ALL SELECT lot_id,location_id,0,qty,0 FROM shipment_lines WHERE status='allocated'
    UNION ALL SELECT lot_id,location_id,0,0,qty FROM production_consumptions WHERE status='reserved'
  ) SELECT lot_id,location_id,sum(qty) qty,sum(a) allocated_qty,sum(r) reserved_qty
    FROM movements GROUP BY 1,2 ORDER BY 1,2`).all();
  expect(sql('SELECT lot_id,location_id,qty,allocated_qty,reserved_qty FROM inventory_balances ORDER BY 1,2').all()).toEqual(expected);
  expect(verifyBalances(t.handle.db)).toEqual([]);
}
async function receive() {
  const r = await post('receipts', receipt());
  expect(r.status).toBe(201);
  check();
  return r.data.lots;
}
const move = (lot_id: number) => ({ kind: 'move', lot_id, input_unit_id: id('units','g'), input_value: '40',
  location_id: id('locations','WH-COLD'), to_location_id: id('locations','WH-RAW') });

it('D-02 うるう日の複数行、翌月の仮期限、確認と保留の独立性', async () => {
  const [a,b] = await receive();
  expect(a).toMatchObject({lot_no:'M280229-001',expiry_date:'2028-03-14',expiry_confirmed:false});
  expect(b).toMatchObject({lot_no:'M280229-002',expiry_date:day,expiry_confirmed:true});
  const path = 'lots/' + a.lot_id;
  const detail = async () => (await t.req('GET','/api/'+path,{user:U.warehouse})).data;
  expect((await detail()).lot.supplier_lot_no).toBe('外-99');
  expect((await post(path+'/hold',{reason:'確認中'},U.quality)).status).toBe(200);
  expect((await post(path+'/expiry-confirm',{expiry_date:day,basis:'外装'})).status).toBe(200);
  expect((await detail()).unusable_reasons.map((x: {code:string})=>x.code)).toEqual(['hold']);
  expect((await post(path+'/release',{reason:'合格'},U.quality)).status).toBe(200);
  expect((await detail()).usable).toBe(true);
  check();
});

// 同一受注明細の2場所と別ロット。数量は確保明細から独立に反映。
async function heldStock() {
  const [other,lot] = await receive();
  const op = move(lot.lot_id);
  expect((await post('stock/operations',op)).status).toBe(201);
  check();
  t.handle.db.transaction(tx => {
    tx.insert(schema.sales_orders).values({ id:900, order_no:'R2', customer_id:1, order_date:day, ship_date:day, status:'confirmed' }).run();
    tx.insert(schema.sales_order_lines).values([900,901].map((id,i) => ({
      id, sales_order_id:900, line_no:i+1, item_id:lot.item_id, qty:i ? 3000 : 6000,
    }))).run();
    tx.insert(schema.shipments).values({ id:900, shipment_no:'S2', sales_order_id:900, ship_date:day }).run();
    tx.insert(schema.production_orders).values({ id:900, order_no:'P2', item_id:id('items','P001'), planned_date:day, planned_qty:1000 }).run();
    tx.insert(schema.production_results).values({ id:900, production_order_id:900, business_date:day, started_at:day+'T00:00:00Z' }).run();
    for (const [l,p,line] of [[lot.lot_id,op.location_id,900],[lot.lot_id,op.to_location_id,900],[other.lot_id,op.location_id,901]]) {
      tx.insert(schema.shipment_lines).values({shipment_id:900,sales_order_line_id:line,lot_id:l,location_id:p,qty:3000}).run();
      tx.insert(schema.production_consumptions).values({production_result_id:900,lot_id:l,location_id:p,qty:2000,status:'reserved'}).run();
      sql('UPDATE inventory_balances SET allocated_qty=3000,reserved_qty=2000 WHERE lot_id=? AND location_id=?').run(l,p);
    }
  });
  check();
  return lot.lot_id;
}

it('D-24 確保分を残す移動上限、2場所の保留と要再引当、別ロットと解除後の状態', async () => {
  const l = await heldStock();
  for (const [input_value,code] of [['55.001',409],['55',201]] as const) {
    expect((await post('stock/operations',{...move(l),input_value})).status).toBe(code);
    check();
  }
  const r = await post('lots/'+l+'/hold',{reason:'検査'},U.quality);
  expect(r.data).toEqual({released_allocations:2,released_reservations:2,order_lines:[{id:900,order_no:'R2',line_no:1}]});
  check();
  expect((await post('lots/'+l+'/release',{reason:'合格'},U.quality)).status).toBe(200);
  expect(sql('SELECT needs_reallocation FROM sales_order_lines WHERE sales_order_id=900 ORDER BY id').pluck().all()).toEqual([1,0]);
  expect(sql("SELECT count(*) FROM shipment_lines WHERE lot_id=? AND status='released' AND release_reason='hold'").pluck().get(l)).toBe(2);
  expect(sql("SELECT count(*) FROM production_consumptions WHERE lot_id=? AND status='released'").pluck().get(l)).toBe(2);
  expect(sql("SELECT count(*) FROM shipment_lines WHERE shipment_id=900 AND status='allocated'").pluck().get()).toBe(1);
  expect(sql("SELECT count(*) FROM production_consumptions WHERE production_result_id=900 AND status='reserved'").pluck().get()).toBe(1);
  check();
});

const snapshot = () => ['material_receipts','lots','inventory_transactions','inventory_balances','sales_order_lines',
  'shipment_lines','production_consumptions','audit_logs'].map(table => sql('SELECT * FROM '+table+' ORDER BY id').all());

for (const action of ['create','expiry_confirm','adjust','dispose','move','hold','release','update']) {
  it('途中失敗を全取消 ' + action, async () => {
    const [a,b] = await receive();
    const l = action === 'hold' ? await heldStock() : b.lot_id;
    if (action === 'release') expect((await post('lots/'+l+'/hold',{reason:'検査'},U.quality)).status).toBe(200);
    if (action === 'update') sql('UPDATE inventory_balances SET qty=1 WHERE lot_id IN (?,?)').run(a.lot_id,b.lot_id);
    const before = snapshot();
    const trigger = action === 'move' ? "INSERT ON inventory_transactions WHEN NEW.tx_type='move_in'"
      : action === 'create' ? "INSERT ON material_receipts WHEN NEW.receipt_no='R280229-004'"
      : "INSERT ON audit_logs WHEN NEW.action='"+action+"'";
    t.handle.sqlite.exec("CREATE TEMP TRIGGER fail_step2 BEFORE "+trigger+" BEGIN SELECT RAISE(ABORT,'review-stop'); END");
    const r = action === 'create' ? await post('receipts',receipt())
      : action === 'expiry_confirm' ? await post('lots/'+a.lot_id+'/expiry-confirm',{expiry_date:day,basis:'外装'})
      : action === 'hold' || action === 'release' ? await post('lots/'+l+'/'+action,{reason:'確認'},U.quality)
      : action === 'update' ? await post('stock/balance-rebuild',{},U.admin)
      : await post('stock/operations',{...move(l),kind:action,input_value:'100',direction:'decrease',reason_category:action==='dispose'?'期限切れ':'棚卸差異'});
    expect(r.status).toBe(409);
    expect(r.data.error).toContain('review-stop');
    expect(snapshot()).toEqual(before);
    if (action !== 'update') check();
  });
}

it('D-09 加算後に安全な整数の範囲を超える残高は保存しない', async () => {
  const r = await post('receipts',receipt('9007199254740.991'));
  const l = r.data.lots[0].lot_id;
  const before = snapshot();
  expect((await post('stock/operations',{...move(l),kind:'adjust',direction:'increase',input_value:'0.002',reason_category:'棚卸差異'})).status).toBe(409);
  expect(snapshot()).toEqual(before);
  check();
});

it('D-03 計算後に日付の表現範囲を超える仮期限を保存しない', async () => {
  sql("UPDATE items SET provisional_shelf_life_days=3000000 WHERE code='M004'").run();
  const before = snapshot();
  expect((await post('receipts',receipt())).status).toBe(422);
  expect(snapshot()).toEqual(before);
  expect((await t.req('GET','/api/stock',{user:U.warehouse})).status).toBe(200);
});

it('D-01 postStockTx の単独呼び出しでも受払のFK違反時に残高が戻る', async () => {
  const [lot] = await receive();
  const before = snapshot();
  expect(() => postStockTx(t.handle.db,{lot_id:lot.lot_id,location_id:lot.location_id,qty:1,tx_type:'adjust',input_unit_id:-1})).toThrow(/FOREIGN KEY/);
  expect(snapshot()).toEqual(before);
  check();
});

it('D-33 期首CSVの製品は含有の確認まで全用途で不可。QR検索・ラベルと一覧も一致', async () => {
  const form = new FormData();
  form.set('import_type','opening_stock');
  form.set('file', new File(['opening_source_key,item_code,location_code,made_on,qty,unit,expiry_date\n'
    + 'old1,P001,WH-PRD,2028-02-20,10,pc,2028-03-01\n'], 'review.csv'));
  const user = U.admin;
  const up = await t.req('POST', '/api/imports', { user, form });
  expect(up.status).toBe(201);
  const url = 'imports/' + up.data.job.id;
  const validate = await post(url+'/validate',{mapping:up.data.suggested_mapping, mode:'upsert'},user);
  expect(validate.data.can_commit).toBe(true);
  expect((await post(url+'/commit',{},user)).status).toBe(200);
  const get = async (path: string) => (await t.req('GET','/api/'+path,{user})).data;
  const no = 'O280220-001';
  for (const confirmed of [false,true]) {
    const d = await get('lots/by-no/'+no);
    const l = d.lot;
    const row = (await get('stock?q='+no)).rows[0];
    expect(row).toMatchObject({ usable:confirmed, allergens_confirmed:confirmed, qty:10000 });
    expect(d.usable).toBe(confirmed);
    const label = await get('lots/'+l.id+'/label');
    expect(label.allergens).toEqual(confirmed ? [] : null);
    for (const purpose of purposes) {
      const r = checkLotUsable({ purpose, targetDate:day, needQty:1000,
        balance:{ qty:row.qty, allocatedQty:row.allocated_qty, reservedQty:row.reserved_qty },
        lot:{ status:l.status, madeOn:l.made_on, usableFrom:l.usable_from, expiryType:l.expiry_type, expiryDate:l.expiry_date,
          expiryConfirmed:l.expiry_confirmed, allergensConfirmed:d.allergens_confirmed } });
      expect(r.usable).toBe(confirmed);
      expect(r.reasons.map(x=>x.code)).toEqual(confirmed ? [] : ['allergens_unconfirmed']);
    }
    if (!confirmed) {
      const res = await t.req('PUT','/api/lots/'+l.id+'/allergens',{user:U.quality,json:{allergen_ids:[],reason:'旧ロットの規格書'}});
      expect(res.status).toBe(200);
    }
    check();
  }
});

it('I02 期首CSVでも日付範囲外の仮期限を在庫一覧に持ち込めない', async () => {
  sql("UPDATE items SET provisional_shelf_life_days=3000000 WHERE code='M004'").run();
  const form = new FormData();
  form.set('import_type','opening_stock');
  form.set('file', new File(['opening_source_key,item_code,location_code,made_on,qty,unit,expiry_date\n'
    + 'old2,M004,WH-COLD,2026-12-27,10,g,\n'], 'review.csv'));
  const up = await t.req('POST', '/api/imports', { user:U.admin, form });
  expect(up.status).toBe(201);
  const url = 'imports/' + up.data.job.id;
  const preview = await post(url+'/validate',{mapping:up.data.suggested_mapping, mode:'upsert'},U.admin);
  expect(preview.data.can_commit).toBe(false);
  expect(sql('SELECT errors FROM import_rows WHERE import_job_id=?').pluck().get(up.data.job.id)).toContain('仮期限が日付の範囲外');
  expect((await post(url+'/commit',{},U.admin)).status).toBe(409);
  expect(sql("SELECT count(*) FROM lots WHERE opening_source_key='old2'").pluck().get()).toBe(0);
  expect((await t.req('GET','/api/stock',{user:U.warehouse})).status).toBe(200);
  check();
});
