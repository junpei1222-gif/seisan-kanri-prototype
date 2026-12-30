import { describe, it, expect } from 'vitest';
import { validateImportRows, summarizeImport, canCommitImport, parseRatio, parseBoolCell, type ImportLookups } from '../src';

const lk = (over: Partial<ImportLookups> = {}): ImportLookups => ({
  unitsByCode: new Map([['g', { id: 1, dimension: 'weight' }], ['kg', { id: 2, dimension: 'weight' }], ['pc', { id: 3, dimension: 'count' }], ['box', { id: 4, dimension: 'package' }], ['case', { id: 5, dimension: 'package' }]]),
  itemsByCode: new Map([
    ['P001', { id: 10, code: 'P001', itemType: 'product', isSet: false, baseUnitId: 3, baseIsCount: true }],
    ['M001', { id: 11, code: 'M001', itemType: 'material', isSet: false, baseUnitId: 1, baseIsCount: false }],
  ]),
  allergensByCode: new Map([['wheat', 1]]),
  locationsByCode: new Map([['WH-RAW', 1]]),
  linesByCode: new Map(), suppliersByCode: new Map(),
  conversions: [{ itemId: null, fromUnitId: 2, toUnitId: 1, factorMilli: 1_000_000, isApproximate: false }],
  existing: { items: new Set(['P001', 'M001']), customers: new Set(['C001']), suppliers: new Set(), unit_conversions: new Set(), item_allergens: new Set(), boms: new Map(), opening_stock: new Set() },
  openingCommitted: false,
  ...over,
});

describe('得意先CSV（5.2 段階12）', () => {
  const rows = [
    { code: 'C101', name: 'D社', default_order_unit: 'box' },
    { code: 'C102', name: 'E社', shelf_life_rule: 'min_ratio', shelf_life_min_ratio: '3/4', default_order_unit: 'CS' },
    { code: 'C103', name: 'F社', default_order_unit: 'case' },
  ];
  it('存在しない単位「CS」は1行だけエラー。新規3件のうち確定はできない', () => {
    const r = validateImportRows('customers', 'insert_only', rows, lk());
    const s = summarizeImport(r);
    expect(s).toEqual({ total: 3, insert: 2, update: 0, error: 1 });
    expect(r[1]!.errors[0]).toMatchObject({ column: 'default_order_unit' });
    expect(canCommitImport(r)).toBe(false);
  });
  it('修正版（case）はエラー0件で確定できる。残存率は分数で読む', () => {
    const fixed = rows.map((x) => (x.default_order_unit === 'CS' ? { ...x, default_order_unit: 'case' } : x));
    const r = validateImportRows('customers', 'insert_only', fixed, lk());
    expect(canCommitImport(r)).toBe(true);
    expect(r[1]!.normalized).toMatchObject({ shelf_life_rule: 'min_ratio', shelf_life_min_ratio_num: 3, shelf_life_min_ratio_den: 4 });
  });
  it('既存コードは「新規のみ」ならエラー、「新規＋更新」なら更新', () => {
    const row = [{ code: 'C001', name: '改名' }];
    expect(validateImportRows('customers', 'insert_only', row, lk())[0]!.status).toBe('error');
    const up = validateImportRows('customers', 'upsert', row, lk());
    expect(up[0]).toMatchObject({ status: 'ok', action: 'update' });
  });
  it('同一ファイル内の重複コード・不正な分数はエラー', () => {
    const r = validateImportRows('customers', 'insert_only', [{ code: 'C9', name: 'a' }, { code: 'C9', name: 'b' }, { code: 'C8', name: 'c', shelf_life_rule: 'min_ratio', shelf_life_min_ratio: '5/3' }], lk());
    expect(r.map((x) => x.status)).toEqual(['ok', 'error', 'error']);
  });
});

describe('配合CSVの保護（D-26）', () => {
  const bomRow = (over: Record<string, string> = {}) => ({
    product_code: 'P001', version_no: '3', base_output_qty: '600', base_output_unit: 'pc', change_reason: '改定', seq: '1', component_code: 'M001', qty: '30', unit: 'kg', ...over,
  });
  it('新しい版番号は下書きとして新規', () => {
    const r = validateImportRows('boms', 'upsert', [bomRow(), bomRow({ seq: '2', component_code: 'P001', unit: 'pc' })], lk());
    expect(r[0]).toMatchObject({ status: 'ok', action: 'insert' });
    expect((r[0]!.normalized as any).qty).toBe(30_000_000); // 30kg = 30,000g
  });
  it('有効・廃止の版を書き換える行は「新規＋更新」でもエラー', () => {
    const existing = new Map<string, 'draft' | 'active' | 'retired'>([['P001|3', 'active']]);
    const r = validateImportRows('boms', 'upsert', [bomRow()], lk({ existing: { ...lk().existing, boms: existing } }));
    expect(r[0]!.status).toBe('error');
    expect(r[0]!.errors[0]!.message).toContain('有効');
    const r2 = validateImportRows('boms', 'upsert', [bomRow()], lk({ existing: { ...lk().existing, boms: new Map([['P001|3', 'retired']]) } }));
    expect(r2[0]!.errors[0]!.message).toContain('廃止');
  });
  it('既存の下書きは「新規＋更新」で更新、「新規のみ」ならエラー', () => {
    const existing = new Map<string, 'draft' | 'active' | 'retired'>([['P001|3', 'draft']]);
    expect(validateImportRows('boms', 'upsert', [bomRow()], lk({ existing: { ...lk().existing, boms: existing } }))[0]).toMatchObject({ status: 'ok', action: 'update' });
    expect(validateImportRows('boms', 'insert_only', [bomRow()], lk({ existing: { ...lk().existing, boms: existing } }))[0]!.status).toBe('error');
  });
  it('同じ版の行で版ヘッダが食い違う・同じ明細品目が重複する場合はエラー。存在しない品目・換算できない単位もエラー', () => {
    const r = validateImportRows('boms', 'insert_only', [bomRow(), bomRow({ seq: '2', base_output_qty: '700' })], lk());
    expect(r[1]!.status).toBe('error');
    const dup = validateImportRows('boms', 'insert_only', [bomRow(), bomRow({ seq: '2' })], lk());
    expect(dup[1]!.errors[0]!.message).toContain('同じ版・同じ明細品目');
    expect(validateImportRows('boms', 'insert_only', [bomRow({ component_code: 'XXXX' })], lk())[0]!.status).toBe('error');
    expect(validateImportRows('boms', 'insert_only', [bomRow({ unit: 'case' })], lk())[0]!.errors[0]!.message).toContain('換算できません');
  });
});

describe('期首在庫の保護（D-26）', () => {
  const row = (over: Record<string, string> = {}) => ({ opening_source_key: 'OLD-1', item_code: 'M001', location_code: 'WH-RAW', made_on: '2026-12-01', expiry_date: '2027-05-01', qty: '10', unit: 'kg', ...over });
  it('数量は基準単位の1/1000に換算（10kg = 10,000,000）', () => {
    const r = validateImportRows('opening_stock', 'insert_only', [row()], lk());
    expect(r[0]!.status).toBe('ok');
    expect((r[0]!.normalized as any).qty).toBe(10_000_000);
  });
  it('「新規＋更新」は選べない（全行エラー）', () => {
    expect(validateImportRows('opening_stock', 'upsert', [row()], lk())[0]!.status).toBe('error');
  });
  it('取込元のロット識別子が既存、またはファイル内で重複なら拒否', () => {
    const l = lk(); l.existing.opening_stock.add('OLD-1');
    expect(validateImportRows('opening_stock', 'insert_only', [row()], l)[0]!.errors[0]!.message).toContain('取り込み済み');
    const r = validateImportRows('opening_stock', 'insert_only', [row({ opening_source_key: 'A' }), row({ opening_source_key: 'A' })], lk());
    expect(r[1]!.status).toBe('error');
  });
  it('確定済みの期首取込がある状態では再取込できない', () => {
    const r = validateImportRows('opening_stock', 'insert_only', [row()], lk({ openingCommitted: true }));
    expect(r[0]!.status).toBe('error');
    expect(r[0]!.errors[0]!.message).toContain('再取込できません');
  });
  it('個数品目の端数・期限が製造日より前・存在しない保管場所はエラー', () => {
    expect(validateImportRows('opening_stock', 'insert_only', [row({ item_code: 'P001', unit: 'pc', qty: '1.5' })], lk())[0]!.status).toBe('error');
    expect(validateImportRows('opening_stock', 'insert_only', [row({ expiry_date: '2026-11-01' })], lk())[0]!.status).toBe('error');
    expect(validateImportRows('opening_stock', 'insert_only', [row({ location_code: 'NONE' })], lk())[0]!.status).toBe('error');
  });
});

describe('その他の取込', () => {
  it('品目：必須・区分・単位・個数品目の安全在庫の端数', () => {
    const ok = { code: 'P900', name: 'x', item_type: 'product', base_unit: 'pc', expiry_type: 'best_before', shelf_life_days: '10', safety_stock: '24' };
    const r = validateImportRows('items', 'insert_only', [ok, { ...ok, code: 'P901', item_type: 'food' }, { ...ok, code: 'P902', base_unit: 'zzz' }, { ...ok, code: 'P903', safety_stock: '1.5' }, { ...ok, code: 'P904', shelf_life_days: '' }], lk());
    expect(r.map((x) => x.status)).toEqual(['ok', 'error', 'error', 'error', 'error']);
    expect((r[0]!.normalized as any).safety_stock_qty).toBe(24_000);
  });
  it('単位換算：品目別の換算先は基準単位。共通は同じ種別どうし', () => {
    const base = { from_unit: 'box', to_unit: 'pc', factor: '6' };
    expect(validateImportRows('unit_conversions', 'insert_only', [{ ...base, item_code: 'P001' }], lk())[0]!.status).toBe('ok');
    expect(validateImportRows('unit_conversions', 'insert_only', [{ ...base, item_code: 'M001' }], lk())[0]!.status).toBe('error'); // M001 の基準は g
    expect(validateImportRows('unit_conversions', 'insert_only', [{ from_unit: 'pc', to_unit: 'g', factor: '1' }], lk())[0]!.status).toBe('error');
  });
  it('原材料アレルゲン：製品の material は不可、原材料の advisory は不可', () => {
    const r = validateImportRows('item_allergens', 'insert_only', [
      { item_code: 'M001', allergen_code: 'wheat' }, { item_code: 'P001', allergen_code: 'wheat', source: 'material' }, { item_code: 'M001', allergen_code: 'xx' },
    ], lk());
    expect(r.map((x) => x.status)).toEqual(['ok', 'error', 'error']);
  });
  it('値の読み取り', () => {
    expect(parseRatio('2/3')).toEqual([2, 3]);
    expect(parseRatio('4/3')).toBeNull();
    expect(parseRatio('abc')).toBeNull();
    expect(parseBoolCell('', true)).toBe(true);
    expect(parseBoolCell('0', true)).toBe(false);
    expect(parseBoolCell('maybe', true)).toBeNull();
  });
});

describe('D-35 選ばなかった列は更新しない', () => {
  it('更新行の検証値には、選んだ列に対応する項目だけが残る（選ばなかった列の既定値は含めない）', () => {
    const r = validateImportRows('customers', 'upsert', [{ code: 'C001', name: '改称' }], lk());
    expect(r[0]).toMatchObject({ action: 'update', status: 'ok' });
    expect(Object.keys(r[0]!.normalized).sort()).toEqual(['code', 'name']);
  });
  it('新規行は全項目を検証・設定する（必須列が無ければエラー）', () => {
    const r = validateImportRows('items', 'upsert', [{ code: 'P001', name: '更新' }, { code: 'PNEW', name: '新規' }], lk());
    expect(r[0]).toMatchObject({ action: 'update', status: 'ok' });
    expect(Object.keys(r[0]!.normalized).sort()).toEqual(['code', 'name']);
    expect(r[1]).toMatchObject({ action: 'insert', status: 'error' });
    expect(r[1]!.errors.map((e) => e.column)).toEqual(expect.arrayContaining(['item_type', 'base_unit', 'expiry_type']));
  });
  it('選んだ列の空欄は「空にする」意味のまま扱う（必須列の空欄は更新行でもエラー）', () => {
    const r = validateImportRows('customers', 'upsert', [{ code: 'C001', name: '' }], lk());
    expect(r[0]!.status).toBe('error');
    expect(r[0]!.errors[0]).toMatchObject({ column: 'name' });
  });
  it('D-37 更新で選んだ列の空欄：真偽値・区分・既定値のある列・既定単位は行エラー、値なしが正当な任意項目は空にする', () => {
    const bad: [Parameters<typeof validateImportRows>[0], Record<string, string>, string][] = [
      ['customers', { code: 'C001', is_active: '' }, 'is_active'],
      ['customers', { code: 'C001', shelf_life_rule: '' }, 'shelf_life_rule'],
      ['customers', { code: 'C001', customer_type: '' }, 'customer_type'],
      ['suppliers', { code: 'V001', is_active: '' }, 'is_active'],
      ['items', { code: 'P001', default_unit: '' }, 'default_unit'],
      ['items', { code: 'P001', storage_temp: '' }, 'storage_temp'],
      ['items', { code: 'P001', lead_days: '' }, 'lead_days'],
      ['items', { code: 'P001', is_active: '' }, 'is_active'],
    ];
    for (const [type, row, col] of bad) {
      const r = validateImportRows(type, 'upsert', [row], lk({ existing: { ...lk().existing, suppliers: new Set(['V001']) } }));
      expect(r[0], col).toMatchObject({ action: 'update', status: 'error' });
      expect(r[0]!.errors.map((e) => e.column), col).toContain(col);
    }
    const ok = validateImportRows('customers', 'upsert', [{ code: 'C001', address: '', phone: '' }], lk());
    expect(ok[0]).toMatchObject({ action: 'update', status: 'ok' });
    // 新規行は従来どおり：既定値のある列の空欄は既定値
    const fresh = validateImportRows('customers', 'upsert', [{ code: 'CNEW', name: '新規', is_active: '', shelf_life_rule: '' }], lk());
    expect(fresh[0]).toMatchObject({ action: 'insert', status: 'ok' });
    expect(fresh[0]!.normalized).toMatchObject({ is_active: true, shelf_life_rule: 'none' });
  });
});
