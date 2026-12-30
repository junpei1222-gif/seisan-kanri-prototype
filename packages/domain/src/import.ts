// CSV取り込みの行検証と更新時の保護規則（D-14、D-26）。DBに依存しない純粋関数（参照用の辞書は呼び出し側が渡す）。
import { toBaseQty, parseDecimalToMilli, UnitError, canConvert, type ConversionRow, type ItemUnitCtx } from './units';
import { isValidDate } from './dates';

export type ImportType = 'items' | 'unit_conversions' | 'boms' | 'customers' | 'suppliers' | 'item_allergens' | 'opening_stock';
export type ImportMode = 'insert_only' | 'upsert';

export interface FieldDef {
  key: string;
  label: string;
  required: boolean;
  note?: string;
}

const f = (key: string, label: string, required = false, note?: string): FieldDef => ({ key, label, required, note });

/** 標準CSV形式（テンプレートの列定義）。列名は key をそのまま使う */
export const IMPORT_FIELDS: Record<ImportType, FieldDef[]> = {
  items: [
    f('code', '品目コード', true), f('name', '品名', true),
    f('item_type', '区分（product/intermediate/material/packaging）', true),
    f('is_set', '詰め合わせ（1/0）'), f('base_unit', '基準単位コード', true), f('default_unit', '既定の入出力単位コード'),
    f('expiry_type', '期限種別（best_before/use_by/none）', true), f('shelf_life_days', '既定期限日数'),
    f('provisional_shelf_life_days', '暫定期限日数（原材料）'), f('storage_temp', '保管温度帯（ambient/chilled/frozen）'),
    f('default_location', '既定の保管場所コード'), f('default_line', '既定の製造ラインコード'),
    f('safety_stock', '安全在庫（基準単位）'), f('lot_size_min', 'ロットサイズ最小（基準単位）'), f('lot_size_step', 'ロットサイズ刻み（基準単位）'),
    f('lead_days', 'リードタイム（日）'), f('target_yield_permille', '目標良品率（千分率）'), f('is_active', '有効（1/0）'),
  ],
  unit_conversions: [
    f('item_code', '品目コード（空欄＝全品目共通）'), f('from_unit', '換算元の単位コード', true), f('to_unit', '換算先の単位コード', true),
    f('factor', '係数（1換算元＝何換算先）', true, '例：1箱＝6個なら 6'), f('is_approximate', '概算（1/0）'),
  ],
  boms: [
    f('product_code', '製品（中間品）コード', true), f('version_no', '版番号', true), f('effective_from', '適用開始日'), f('effective_to', '適用終了日'),
    f('base_output_qty', '基準出来高', true), f('base_output_unit', '基準出来高の単位コード'), f('shelf_life_days', '期限日数の上書き'), f('change_reason', '改定理由'),
    f('seq', '明細の順番'), f('component_code', '明細の品目コード', true), f('qty', '明細の数量', true), f('unit', '明細の単位コード', true),
    f('loss_rate_permille', 'ロス率（千分率）'), f('note', '工程メモ'),
  ],
  customers: [
    f('code', '得意先コード', true), f('name', '名称', true), f('customer_type', '区分'), f('address', '住所'), f('phone', '電話'),
    f('shelf_life_rule', '納品期限ルール（none/min_days/min_ratio）'), f('shelf_life_min_days', '最低残存日数'), f('shelf_life_min_ratio', '最低残存率（2/3 の形式）'),
    f('default_order_unit', '既定の受注単位コード', false, '存在しない単位はエラーになります'), f('is_active', '有効（1/0）'),
  ],
  suppliers: [f('code', '仕入先コード', true), f('name', '名称', true), f('phone', '電話'), f('note', '備考'), f('is_active', '有効（1/0）')],
  item_allergens: [
    f('item_code', '品目コード', true), f('allergen_code', 'アレルゲンコード', true), f('source', '種別（material/manual/advisory）'), f('note', '備考'),
  ],
  opening_stock: [
    f('opening_source_key', '取込元のロット識別子', true), f('item_code', '品目コード', true), f('location_code', '保管場所コード', true),
    f('made_on', '製造日・入荷日', true), f('expiry_date', '期限'), f('qty', '数量', true), f('unit', '単位コード', true),
    f('supplier_code', '仕入先コード'), f('supplier_lot_no', '仕入先ロット番号'),
  ],
};

/**
 * 更新の対象を特定する列（D-35）。upsert でも必ず列を選ぶ。
 * それ以外の必須列は、新規行でだけ必須（更新行では選ばなくてよい）。
 */
export const IDENTITY_FIELDS: Record<ImportType, string[]> = {
  items: ['code'],
  unit_conversions: ['from_unit'],
  boms: ['product_code', 'version_no', 'component_code', 'qty', 'unit'],
  customers: ['code'],
  suppliers: ['code'],
  item_allergens: ['item_code', 'allergen_code'],
  opening_stock: ['opening_source_key', 'item_code', 'location_code', 'made_on', 'qty', 'unit'], // 新規のみ（全必須列）
};

/**
 * 更新行で空欄にしてよい列（D-37）。ここにない列は、更新で選んだのに空欄なら行エラー（明示的な値を要求する）。
 * 空欄にしてよいのは「値なし」が正当な状態で、既定値への置き換えも制約違反も起きない任意項目だけ
 * （真偽値・区分・既定値のある数量・既定単位は含めない。空欄で既定値が入る事故を防ぐ）。
 */
export const BLANKABLE_ON_UPDATE: Record<ImportType, string[]> = {
  items: ['shelf_life_days', 'provisional_shelf_life_days', 'default_location', 'default_line', 'target_yield_permille'],
  unit_conversions: [],
  boms: ['effective_from', 'effective_to', 'shelf_life_days', 'change_reason'],
  customers: ['address', 'phone', 'shelf_life_min_days', 'shelf_life_min_ratio', 'default_order_unit'],
  suppliers: ['phone', 'note'],
  item_allergens: ['note'],
  opening_stock: [],
};

/**
 * 更新行で「選ばなかった列は更新しない」ための対応（D-35）：取込の列 → 検証後の値のキー。
 * ここに載っていない列は更新の対象を決める列（IDENTITY_FIELDS）か、更新に使わない列。
 */
export const PARTIAL_UPDATE_FIELDS: Record<ImportType, Record<string, string[]>> = {
  items: {
    name: ['name'], item_type: ['item_type'], is_set: ['is_set'], base_unit: ['base_unit_id'], default_unit: ['default_unit_id'],
    expiry_type: ['expiry_type'], shelf_life_days: ['shelf_life_days'], provisional_shelf_life_days: ['provisional_shelf_life_days'],
    storage_temp: ['storage_temp'], default_location: ['default_location_id'], default_line: ['default_line_id'],
    safety_stock: ['safety_stock_qty'], lot_size_min: ['lot_size_min_qty'], lot_size_step: ['lot_size_step_qty'],
    lead_days: ['lead_days'], target_yield_permille: ['target_yield_permille'], is_active: ['is_active'],
  },
  unit_conversions: { to_unit: ['to_unit', 'to_unit_id'], factor: ['factor_milli'], is_approximate: ['is_approximate'] },
  boms: {
    effective_from: ['effective_from'], effective_to: ['effective_to'], base_output_qty: ['base_output_qty'],
    // 基準出来高の単位は数量へ換算済み。独立した保存先はないが、選択時は D-37 の空欄検査が必要。
    base_output_unit: [],
    shelf_life_days: ['shelf_life_days'], change_reason: ['change_reason'],
  },
  customers: {
    name: ['name'], customer_type: ['customer_type'], address: ['address'], phone: ['phone'], shelf_life_rule: ['shelf_life_rule'],
    shelf_life_min_days: ['shelf_life_min_days'], shelf_life_min_ratio: ['shelf_life_min_ratio_num', 'shelf_life_min_ratio_den'],
    default_order_unit: ['default_order_unit_id'], is_active: ['is_active'],
  },
  suppliers: { name: ['name'], phone: ['phone'], note: ['note'], is_active: ['is_active'] },
  item_allergens: { source: ['source'], note: ['note'] },
  opening_stock: {},
};

/** 種別ごとの一意キー（同一ファイル内・既存データとの重複判定） */
export function rowKey(type: ImportType, n: Record<string, unknown>): string {
  switch (type) {
    case 'items': case 'customers': case 'suppliers': return String(n.code);
    case 'unit_conversions': return `${n.item_code ?? ''}|${n.from_unit}`;
    case 'boms': return `${n.product_code}|${n.version_no}`;
    case 'item_allergens': return `${n.item_code}|${n.allergen_code}`;
    case 'opening_stock': return String(n.opening_source_key);
  }
}

// ---- 値の読み取り ----

const TRUE = new Set(['1', 'true', 'TRUE', 'True', 'yes', 'y', '有効', '○']);
const FALSE = new Set(['0', 'false', 'FALSE', 'False', 'no', 'n', '無効', '×']);

export function parseBoolCell(v: string | undefined, dflt: boolean): boolean | null {
  const s = (v ?? '').trim();
  if (s === '') return dflt;
  if (TRUE.has(s)) return true;
  if (FALSE.has(s)) return false;
  return null;
}

export function parseIntCell(v: string | undefined): number | null | 'invalid' {
  const s = (v ?? '').trim();
  if (s === '') return null;
  return /^-?\d+$/.test(s) && Number.isSafeInteger(Number(s)) ? Number(s) : 'invalid';
}

/** "2/3" → [2, 3]。1以下の分数に限る */
export function parseRatio(v: string): [number, number] | null {
  const m = /^(\d+)\s*\/\s*(\d+)$/.exec(v.trim());
  if (!m) return null;
  const n = Number(m[1]);
  const d = Number(m[2]);
  if (!Number.isSafeInteger(n) || !Number.isSafeInteger(d) || d < 1 || n > d) return null;
  return [n, d];
}

// ---- 参照辞書 ----

export interface ItemRef {
  id: number;
  code: string;
  itemType: 'product' | 'intermediate' | 'material' | 'packaging';
  isSet: boolean;
  baseUnitId: number;
  baseIsCount: boolean;
}
export interface ImportLookups {
  /** D-35 更新行の項目間検査でだけ使う現在値。キーは rowKey と同じ。 */
  validationDefaults?: Map<string, Raw>;
  unitsByCode: Map<string, { id: number; dimension: string }>;
  itemsByCode: Map<string, ItemRef>;
  allergensByCode: Map<string, number>;
  locationsByCode: Map<string, number>;
  linesByCode: Map<string, number>;
  suppliersByCode: Map<string, number>;
  conversions: ConversionRow[];
  /** 種別ごとの既存キー（rowKey の形）。boms は 値＝既存の版の状態 */
  existing: {
    items: Set<string>; customers: Set<string>; suppliers: Set<string>; unit_conversions: Set<string>; item_allergens: Set<string>;
    boms: Map<string, 'draft' | 'active' | 'retired'>;
    opening_stock: Set<string>;
  };
  /** 確定済みの期首取込がすでにあるか（D-26） */
  openingCommitted: boolean;
}

export interface RowIssue { column: string; message: string }
export interface RowResult {
  rowNo: number;
  action: 'insert' | 'update';
  status: 'ok' | 'error';
  normalized: Record<string, unknown>;
  errors: RowIssue[];
}

export function itemUnitCtx(item: ItemRef, conversions: ConversionRow[]): ItemUnitCtx {
  return { itemId: item.id, baseUnitId: item.baseUnitId, baseIsCount: item.baseIsCount, conversions };
}

const ITEM_TYPES = ['product', 'intermediate', 'material', 'packaging'];
const EXPIRY_TYPES = ['best_before', 'use_by', 'none'];
const TEMPS = ['ambient', 'chilled', 'frozen'];
const SOURCES = ['material', 'manual', 'advisory'];
const RULES = ['none', 'min_days', 'min_ratio'];

type Raw = Record<string, string>;

/** 全行を検証する。ファイル内の重複・配合ヘッダの不一致・保護規則（D-26）もここで判定する */
export function validateImportRows(type: ImportType, mode: ImportMode, rows: Raw[], lk: ImportLookups): RowResult[] {
  const results: RowResult[] = [];
  const seen = new Map<string, number>();

  // 期首在庫は新規のみ（D-26）。mode が insert_only 以外なら全行エラー
  const openingWholeError =
    type === 'opening_stock'
      ? mode !== 'insert_only'
        ? '期首在庫は「新規のみ」で取り込みます（D-26）'
        : lk.openingCommitted
          ? '確定済みの期首取込があるため再取込できません。デモ用リセット後に取り込んでください（D-26）'
          : null
      : null;

  const bomHeaders = new Map<string, Raw>();

  rows.forEach((selected, idx) => {
    // 検査用には既存値を補う。明示した空文字は上書きし、反映項目は元の列選択から決める。
    const lookupKey = type === 'boms'
      ? rowKey(type, { ...selected, version_no: Number(selected.version_no) })
      : rowKey(type, selected);
    const current = mode === 'upsert' ? lk.validationDefaults?.get(lookupKey) : undefined;
    const raw = current ? { ...current, ...selected } : selected;
    const rowNo = idx + 1;
    const errors: RowIssue[] = [];
    const err = (column: string, message: string) => errors.push({ column, message });
    const req = (k: string, label?: string): string => {
      const v = (raw[k] ?? '').trim();
      if (v === '') err(k, `${label ?? k}は必須です`);
      return v;
    };
    let n: Record<string, unknown> = {};

    switch (type) {
      case 'items': n = normItem(raw, lk, err, req); break;
      case 'unit_conversions': n = normConversion(raw, lk, err, req); break;
      case 'boms': n = normBomRow(raw, lk, err, req); break;
      case 'customers': n = normCustomer(raw, lk, err, req); break;
      case 'suppliers': n = normSupplier(raw, err, req); break;
      case 'item_allergens': n = normItemAllergen(raw, lk, err, req); break;
      case 'opening_stock': n = normOpening(raw, lk, err, req); break;
    }

    const key = rowKey(type, n);
    let action: 'insert' | 'update' = 'insert';
    if (typeof n.code === 'string' && n.code.length > 40) err('code', 'コードは40文字以内で入力してください');
    if (typeof n.name === 'string' && n.name.length > 100) err('name', '名称は100文字以内で入力してください');

    if (openingWholeError) err('mode', openingWholeError);

    // 同一ファイル内の重複（配合は明細の行が複数あるので版単位ではなく明細単位で見る）
    if (key) {
      if (type === 'boms') {
        const lineKey = `${key}|${n.component_code}`;
        if (seen.has(lineKey)) err('component_code', `${seen.get(lineKey)} 行目と同じ版・同じ明細品目です`);
        else seen.set(lineKey, rowNo);
        // ヘッダ項目は版ごとに同じでなければならない
        const hdrKey = key;
        const hdr = { eff_from: n.effective_from, eff_to: n.effective_to, out: n.base_output_qty, sl: n.shelf_life_days, reason: n.change_reason };
        const prev = bomHeaders.get(hdrKey);
        if (prev && JSON.stringify(prev) !== JSON.stringify(hdr)) err('version_no', '同じ版の行で、版ヘッダの項目（適用期間・基準出来高・期限日数・改定理由）が一致しません');
        else if (!prev) bomHeaders.set(hdrKey, hdr as unknown as Raw);
      } else if (seen.has(key)) err('code', `${seen.get(key)} 行目と重複しています`);
      else seen.set(key, rowNo);
    }

    // 既存データとの関係と保護規則
    if (key) {
      switch (type) {
        case 'boms': {
          const st = lk.existing.boms.get(key);
          if (st !== undefined) {
            if (st === 'active' || st === 'retired') err('version_no', `この版は${st === 'active' ? '有効' : '廃止'}のため変更できません。新しい版番号で取り込んでください（D-26）`);
            else if (mode === 'insert_only') err('version_no', '同じ版（下書き）がすでにあります（新規のみのため取り込めません）');
            else action = 'update';
          }
          break;
        }
        case 'opening_stock':
          if (lk.existing.opening_stock.has(key)) err('opening_source_key', 'この取込元ロット識別子はすでに取り込み済みです（D-26）');
          break;
        default: {
          const ex = (lk.existing[type] as Set<string>).has(key);
          if (ex) {
            if (mode === 'insert_only') err('code', 'すでに登録されています（新規のみのため取り込めません）');
            else action = 'update';
          }
        }
      }
    }
    // 更新行：選ばなかった列は更新しない（D-35）。選ばなかった必須列の「必須です」は新規行だけの検査
    let finalErrors = errors;
    if (action === 'update') {
      finalErrors = errors.filter((e) => IDENTITY_FIELDS[type].includes(e.column)
        || e.column in raw || !e.message.endsWith('は必須です'));
      n = { ...n };
      // D-37：選んだ列が空欄なら、既定値で埋めず行エラーにして明示的な値を要求する（空にしてよい列を除く）
      finalErrors = [...finalErrors];
      for (const field of Object.keys(PARTIAL_UPDATE_FIELDS[type])) {
        if (!(field in selected) || (selected[field] ?? '').trim() !== '' || BLANKABLE_ON_UPDATE[type].includes(field)) continue;
        if (finalErrors.some((e) => e.column === field)) continue; // 必須列などですでに指摘済み
        const label = IMPORT_FIELDS[type].find((d) => d.key === field)?.label ?? field;
        finalErrors.push({ column: field, message: `${label}は更新では空欄にできません。明示的な値を入力してください（D-37）` });
      }
      if (type === 'customers' && 'customer_type' in selected) n.customer_type = selected.customer_type!.trim();
      for (const [field, keys] of Object.entries(PARTIAL_UPDATE_FIELDS[type])) {
        if (!(field in selected)) for (const k of keys) delete n[k];
      }
    }
    results.push({ rowNo, action, status: finalErrors.length ? 'error' : 'ok', normalized: n, errors: finalErrors });
  });
  return results;
}

type ErrFn = (column: string, message: string) => void;
type ReqFn = (k: string, label?: string) => string;

function pickEnum(raw: Raw, k: string, allowed: string[], dflt: string | null, err: ErrFn, label: string): string | null {
  const v = (raw[k] ?? '').trim();
  if (v === '') {
    if (dflt === null) err(k, `${label}は必須です`);
    return dflt;
  }
  if (!allowed.includes(v)) { err(k, `${label}は ${allowed.join('/')} のいずれかです（「${v}」）`); return null; }
  return v;
}

function intCell(raw: Raw, k: string, err: ErrFn, label: string, opts: { min?: number; max?: number; dflt?: number | null } = {}): number | null {
  const r = parseIntCell(raw[k]);
  if (r === 'invalid') { err(k, `${label}は整数で入力してください`); return null; }
  if (r === null) return opts.dflt ?? null;
  if (opts.min !== undefined && r < opts.min) { err(k, `${label}は ${opts.min} 以上です`); return null; }
  if (opts.max !== undefined && r > opts.max) { err(k, `${label}は ${opts.max} 以下です`); return null; }
  return r;
}

function boolCell(raw: Raw, k: string, dflt: boolean, err: ErrFn, label: string): boolean {
  const b = parseBoolCell(raw[k], dflt);
  if (b === null) { err(k, `${label}は 1/0 で入力してください`); return dflt; }
  return b;
}

function unitRef(code: string, k: string, lk: ImportLookups, err: ErrFn): { id: number; dimension: string } | null {
  if (!code) return null;
  const u = lk.unitsByCode.get(code);
  if (!u) { err(k, `単位コード「${code}」が単位マスタにありません`); return null; }
  return u;
}

function decimalToBase(value: string, unitCode: string, item: ItemRef, lk: ImportLookups, col: string, err: ErrFn, opts: { integerOnly?: boolean } = {}): number | null {
  const u = lk.unitsByCode.get(unitCode);
  if (!u) { err(col, `単位コード「${unitCode}」が単位マスタにありません`); return null; }
  try {
    return toBaseQty(value, u.id, itemUnitCtx(item, lk.conversions), { purpose: 'entry', integerOnly: opts.integerOnly }).qty;
  } catch (e) {
    if (e instanceof UnitError) { err(col, e.message); return null; }
    throw e;
  }
}

function normItem(raw: Raw, lk: ImportLookups, err: ErrFn, req: ReqFn): Record<string, unknown> {
  const code = req('code', '品目コード');
  const name = req('name', '品名');
  const item_type = pickEnum(raw, 'item_type', ITEM_TYPES, null, err, '区分');
  const base = unitRef(req('base_unit', '基準単位'), 'base_unit', lk, err);
  const defCode = (raw.default_unit ?? '').trim();
  const def = defCode ? unitRef(defCode, 'default_unit', lk, err) : base;
  const expiry_type = pickEnum(raw, 'expiry_type', EXPIRY_TYPES, null, err, '期限種別');
  const is_set = boolCell(raw, 'is_set', false, err, '詰め合わせ');
  if (is_set && item_type && item_type !== 'product') err('is_set', '詰め合わせは区分が product の品目のみです（D-22）');
  const shelf = intCell(raw, 'shelf_life_days', err, '既定期限日数', { min: 0 });
  if (expiry_type && expiry_type !== 'none' && !is_set && (item_type === 'product' || item_type === 'intermediate') && shelf === null && !(raw.shelf_life_days ?? '').trim())
    err('shelf_life_days', '製品・中間品は既定期限日数が必要です');
  const storage_temp = pickEnum(raw, 'storage_temp', TEMPS, 'ambient', err, '保管温度帯');
  const lookup = (k: string, map: Map<string, number>, label: string) => {
    const c = (raw[k] ?? '').trim();
    if (!c) return null;
    const id = map.get(c);
    if (id === undefined) { err(k, `${label}コード「${c}」がありません`); return null; }
    return id;
  };
  const baseIsCount = base ? base.dimension === 'count' : lk.itemsByCode.get(code)?.baseIsCount;
  const toQty = (k: string, label: string): number => {
    const v = (raw[k] ?? '').trim();
    if (!v) return 0;
    try {
      const m = parseDecimalToMilli(v);
      if (m < 0) { err(k, `${label}は0以上です`); return 0; }
      if (baseIsCount && m % 1000 !== 0) { err(k, `${label}は個数の品目では整数です`); return 0; }
      return m;
    } catch (e) { err(k, `${label}: ${(e as Error).message}`); return 0; }
  };
  return {
    code, name, item_type, is_set,
    base_unit_id: base?.id ?? null, default_unit_id: def?.id ?? null, expiry_type, shelf_life_days: shelf,
    provisional_shelf_life_days: intCell(raw, 'provisional_shelf_life_days', err, '暫定期限日数', { min: 0 }),
    storage_temp,
    default_location_id: lookup('default_location', lk.locationsByCode, '保管場所'),
    default_line_id: lookup('default_line', lk.linesByCode, '製造ライン'),
    safety_stock_qty: toQty('safety_stock', '安全在庫'), lot_size_min_qty: toQty('lot_size_min', 'ロットサイズ最小'), lot_size_step_qty: toQty('lot_size_step', 'ロットサイズ刻み'),
    lead_days: intCell(raw, 'lead_days', err, 'リードタイム', { min: 0, dflt: 0 }),
    target_yield_permille: intCell(raw, 'target_yield_permille', err, '目標良品率', { min: 0, max: 1000 }),
    is_active: boolCell(raw, 'is_active', true, err, '有効'),
  };
}

function normConversion(raw: Raw, lk: ImportLookups, err: ErrFn, req: ReqFn): Record<string, unknown> {
  const itemCode = (raw.item_code ?? '').trim();
  let itemId: number | null = null;
  let item: ItemRef | undefined;
  if (itemCode) {
    item = lk.itemsByCode.get(itemCode);
    if (!item) err('item_code', `品目コード「${itemCode}」がありません`);
    else itemId = item.id;
  }
  const from = unitRef(req('from_unit', '換算元の単位'), 'from_unit', lk, err);
  const to = unitRef(req('to_unit', '換算先の単位'), 'to_unit', lk, err);
  if (from && to && from.id === to.id) err('to_unit', '換算元と換算先が同じです');
  if (item && to && to.id !== item.baseUnitId) err('to_unit', '品目別の換算先は、その品目の基準単位にしてください（D-08）');
  if (item && from && from.id === item.baseUnitId) err('from_unit', '基準単位自身の換算は登録できません');
  if (!itemCode && from && to && from.dimension !== to.dimension) err('to_unit', '共通換算は同じ種別の単位どうしで登録してください（例：kg と g）');
  if (!itemCode && (raw.is_approximate ?? '').trim() && parseBoolCell(raw.is_approximate, false) === true) err('is_approximate', '共通換算に概算は使えません');
  let factor: number | null = null;
  const fv = req('factor', '係数');
  if (fv) {
    try { factor = parseDecimalToMilli(fv); if (factor <= 0) { err('factor', '係数は正の数です'); factor = null; } }
    catch (e) { err('factor', (e as Error).message); }
  }
  return {
    item_code: itemCode || null, item_id: itemId, from_unit: raw.from_unit?.trim(), to_unit: raw.to_unit?.trim(),
    from_unit_id: from?.id ?? null, to_unit_id: to?.id ?? null, factor_milli: factor, is_approximate: boolCell(raw, 'is_approximate', false, err, '概算'),
  };
}

function normBomRow(raw: Raw, lk: ImportLookups, err: ErrFn, req: ReqFn): Record<string, unknown> {
  const pcode = req('product_code', '製品コード');
  const prod = pcode ? lk.itemsByCode.get(pcode) : undefined;
  if (pcode && !prod) err('product_code', `品目コード「${pcode}」がありません`);
  else if (prod && prod.itemType !== 'product' && prod.itemType !== 'intermediate') err('product_code', '配合を持てるのは製品・中間品です');
  const vno = intCell(raw, 'version_no', err, '版番号', { min: 1 });
  if (vno === null && !(raw.version_no ?? '').trim()) err('version_no', '版番号は必須です');
  const ef = (raw.effective_from ?? '').trim();
  const et = (raw.effective_to ?? '').trim();
  if (ef && !isValidDate(ef)) err('effective_from', '日付は YYYY-MM-DD で入力してください');
  if (et && !isValidDate(et)) err('effective_to', '日付は YYYY-MM-DD で入力してください');
  if (ef && et && isValidDate(ef) && isValidDate(et) && et < ef) err('effective_to', '適用終了日が開始日より前です');
  // 基準出来高
  let baseOut: number | null = null;
  const bov = req('base_output_qty', '基準出来高');
  const bouCode = (raw.base_output_unit ?? '').trim();
  if (bov && prod) {
    const u = bouCode ? lk.unitsByCode.get(bouCode) : { id: prod.baseUnitId, dimension: '' };
    if (!u) err('base_output_unit', `単位コード「${bouCode}」が単位マスタにありません`);
    else {
      try { baseOut = toBaseQty(bov, u.id, itemUnitCtx(prod, lk.conversions), { purpose: 'entry' }).qty; if (baseOut <= 0) { err('base_output_qty', '基準出来高は正の数です'); baseOut = null; } }
      catch (e) { if (e instanceof UnitError) err('base_output_qty', e.message); else throw e; }
    }
  }
  const comp = req('component_code', '明細の品目コード');
  const ci = comp ? lk.itemsByCode.get(comp) : undefined;
  if (comp && !ci) err('component_code', `品目コード「${comp}」がありません`);
  const ucode = req('unit', '明細の単位');
  let qty: number | null = null;
  let inputQty: number | null = null;
  let inputUnitId: number | null = null;
  const qv = req('qty', '明細の数量');
  if (ci && qv && ucode) {
    const u = lk.unitsByCode.get(ucode);
    if (!u) err('unit', `単位コード「${ucode}」が単位マスタにありません`);
    else if (!canConvert(itemUnitCtx(ci, lk.conversions), u.id)) err('unit', `単位「${ucode}」は ${comp} の基準単位へ換算できません`);
    else {
      try {
        qty = toBaseQty(qv, u.id, itemUnitCtx(ci, lk.conversions), { purpose: 'entry', integerOnly: false }).qty;
        if (qty <= 0) { err('qty', '数量は正の数です'); qty = null; }
        inputQty = parseDecimalToMilli(qv);
        inputUnitId = u.id;
      } catch (e) { if (e instanceof UnitError) err('qty', e.message); else throw e; }
    }
  }
  return {
    product_code: pcode, product_id: prod?.id ?? null, version_no: vno, effective_from: ef || null, effective_to: et || null,
    base_output_qty: baseOut, shelf_life_days: intCell(raw, 'shelf_life_days', err, '期限日数', { min: 0 }),
    change_reason: (raw.change_reason ?? '').trim(), seq: intCell(raw, 'seq', err, '順番', { min: 1 }),
    component_code: comp, component_item_id: ci?.id ?? null, qty, input_qty: inputQty, input_unit_id: inputUnitId,
    loss_rate_permille: intCell(raw, 'loss_rate_permille', err, 'ロス率', { min: 0, max: 999, dflt: 0 }), note: (raw.note ?? '').trim(),
  };
}

function normCustomer(raw: Raw, lk: ImportLookups, err: ErrFn, req: ReqFn): Record<string, unknown> {
  const code = req('code', '得意先コード');
  const name = req('name', '名称');
  const rule = pickEnum(raw, 'shelf_life_rule', RULES, 'none', err, '納品期限ルール');
  const days = intCell(raw, 'shelf_life_min_days', err, '最低残存日数', { min: 0 });
  let num: number | null = null;
  let den: number | null = null;
  const rv = (raw.shelf_life_min_ratio ?? '').trim();
  if (rv) {
    const r = parseRatio(rv);
    if (!r) err('shelf_life_min_ratio', '最低残存率は 2/3 のように、1以下の分数で入力してください');
    else [num, den] = r;
  }
  if (rule === 'min_days' && days === null) err('shelf_life_min_days', '最低残存日数が必要です');
  if (rule === 'min_ratio' && num === null) err('shelf_life_min_ratio', '最低残存率が必要です');
  const ouCode = (raw.default_order_unit ?? '').trim();
  const ou = ouCode ? unitRef(ouCode, 'default_order_unit', lk, err) : null;
  return {
    code, name, customer_type: (raw.customer_type ?? '').trim() || '卸', address: (raw.address ?? '').trim(), phone: (raw.phone ?? '').trim(),
    shelf_life_rule: rule, shelf_life_min_days: days, shelf_life_min_ratio_num: num, shelf_life_min_ratio_den: den,
    default_order_unit_id: ou?.id ?? null, is_active: boolCell(raw, 'is_active', true, err, '有効'),
  };
}

function normSupplier(raw: Raw, err: ErrFn, req: ReqFn): Record<string, unknown> {
  return { code: req('code', '仕入先コード'), name: req('name', '名称'), phone: (raw.phone ?? '').trim(), note: (raw.note ?? '').trim(), is_active: boolCell(raw, 'is_active', true, err, '有効') };
}

function normItemAllergen(raw: Raw, lk: ImportLookups, err: ErrFn, req: ReqFn): Record<string, unknown> {
  const ic = req('item_code', '品目コード');
  const ac = req('allergen_code', 'アレルゲンコード');
  const item = ic ? lk.itemsByCode.get(ic) : undefined;
  if (ic && !item) err('item_code', `品目コード「${ic}」がありません`);
  const aid = ac ? lk.allergensByCode.get(ac) : undefined;
  if (ac && aid === undefined) err('allergen_code', `アレルゲンコード「${ac}」がありません`);
  const source = pickEnum(raw, 'source', SOURCES, 'material', err, '種別');
  if (item && source) {
    if ((item.itemType === 'material' || item.itemType === 'packaging') && source !== 'material') err('source', '原材料・資材は material だけ指定できます');
    if ((item.itemType === 'product' || item.itemType === 'intermediate') && source === 'material') err('source', '製品・中間品の含有は配合から導出されます。manual か advisory を指定してください（D-12）');
  }
  return { item_code: ic, allergen_code: ac, item_id: item?.id ?? null, allergen_id: aid ?? null, source, note: (raw.note ?? '').trim() };
}

function normOpening(raw: Raw, lk: ImportLookups, err: ErrFn, req: ReqFn): Record<string, unknown> {
  const key = req('opening_source_key', '取込元のロット識別子');
  const ic = req('item_code', '品目コード');
  const item = ic ? lk.itemsByCode.get(ic) : undefined;
  if (ic && !item) err('item_code', `品目コード「${ic}」がありません`);
  const lc = req('location_code', '保管場所コード');
  const loc = lc ? lk.locationsByCode.get(lc) : undefined;
  if (lc && loc === undefined) err('location_code', `保管場所コード「${lc}」がありません`);
  const made = req('made_on', '製造日・入荷日');
  if (made && !isValidDate(made)) err('made_on', '日付は YYYY-MM-DD で入力してください');
  const exp = (raw.expiry_date ?? '').trim();
  if (exp && !isValidDate(exp)) err('expiry_date', '日付は YYYY-MM-DD で入力してください');
  if (exp && made && isValidDate(exp) && isValidDate(made) && exp < made) err('expiry_date', '期限が製造日・入荷日より前です');
  const uc = req('unit', '単位');
  const qv = req('qty', '数量');
  let qty: number | null = null;
  if (item && qv && uc) {
    qty = decimalToBase(qv, uc, item, lk, 'qty', err);
    if (qty !== null && qty <= 0) { err('qty', '数量は正の数です'); qty = null; }
  }
  const sc = (raw.supplier_code ?? '').trim();
  let sid: number | null = null;
  if (sc) { const s = lk.suppliersByCode.get(sc); if (s === undefined) err('supplier_code', `仕入先コード「${sc}」がありません`); else sid = s; }
  return {
    opening_source_key: key, item_code: ic, item_id: item?.id ?? null, location_code: lc, location_id: loc ?? null,
    made_on: made, expiry_date: exp || null, qty, supplier_id: sid, supplier_lot_no: (raw.supplier_lot_no ?? '').trim() || null,
  };
}

/** 検証結果の集計 */
export function summarizeImport(results: RowResult[]) {
  return {
    total: results.length,
    insert: results.filter((r) => r.status === 'ok' && r.action === 'insert').length,
    update: results.filter((r) => r.status === 'ok' && r.action === 'update').length,
    error: results.filter((r) => r.status === 'error').length,
  };
}

/** 確定できるのは、エラー0件で1行以上ある場合だけ（全件成功時のみ反映：D-14） */
export function canCommitImport(results: RowResult[]): boolean {
  return results.length > 0 && results.every((r) => r.status === 'ok');
}
