// 入力検証（画面・API・CSV取り込みで共有：6.2）
import { z } from 'zod';
import {
  ITEM_TYPES, EXPIRY_TYPES, STORAGE_TEMPS, UNIT_DIMENSIONS, ALLERGEN_CATEGORIES, ITEM_ALLERGEN_SOURCES,
  SHELF_LIFE_RULES, CHANGEOVER_MODES, LOCATION_TYPES, IMPORT_TYPES, IMPORT_MODES,
} from './enums';
import { ROLES } from './roles';

const code = z.string().trim().min(1, 'コードは必須です').max(40);
const name = z.string().trim().min(1, '名称は必須です').max(100);
export const dateStr = z.string().date('実在する日付を YYYY-MM-DD 形式で入力してください').refine(s => s >= '0100-01-01', '年は0100以上で入力してください');
const optInt = z.number().int().nullable().optional();
const qty = z.number().int().min(0, '0以上の整数（基準単位の1/1000）');

export const itemInput = z.object({
  code, name,
  item_type: z.enum(ITEM_TYPES),
  is_set: z.boolean().default(false),
  base_unit_id: z.number().int(),
  default_unit_id: z.number().int(),
  expiry_type: z.enum(EXPIRY_TYPES),
  shelf_life_days: z.number().int().min(0).nullable().optional(),
  provisional_shelf_life_days: z.number().int().min(0).nullable().default(null), // 0＝入荷日当日、null＝未設定（D-41）
  storage_temp: z.enum(STORAGE_TEMPS).default('ambient'),
  default_location_id: optInt,
  default_line_id: optInt,
  safety_stock_qty: qty.default(0),
  lot_size_min_qty: qty.default(0),
  lot_size_step_qty: qty.default(0),
  lead_days: z.number().int().min(0).default(0),
  target_yield_permille: z.number().int().min(0).max(1000).nullable().optional(),
  is_active: z.boolean().default(true),
  /** 品目のアレルゲン（material＝原材料として含有／manual＝製品への手動の含有追加／advisory＝注意喚起） */
  allergens: z.array(z.object({ allergen_id: z.number().int(), source: z.enum(ITEM_ALLERGEN_SOURCES), note: z.string().optional() })).default([]),
}).superRefine((v, ctx) => {
  if (v.is_set && v.item_type !== 'product') ctx.addIssue({ code: 'custom', path: ['is_set'], message: '詰め合わせは製品のみ指定できます（D-22）' });
  if (v.expiry_type !== 'none' && !v.is_set && ['product', 'intermediate'].includes(v.item_type) && v.shelf_life_days == null)
    ctx.addIssue({ code: 'custom', path: ['shelf_life_days'], message: '製品・中間品は既定期限日数が必要です（詰め合わせは任意）' });
});
export type ItemInput = z.infer<typeof itemInput>;

export const unitInput = z.object({ code, name, dimension: z.enum(UNIT_DIMENSIONS) });

export const unitConversionInput = z.object({
  item_id: z.number().int().nullable().optional(),
  from_unit_id: z.number().int(),
  to_unit_id: z.number().int(),
  factor_milli: z.number().int().positive('係数は正の数です'),
  is_approximate: z.boolean().default(false),
});

export const allergenInput = z.object({
  code, name,
  category: z.enum(ALLERGEN_CATEGORIES),
  sort_order: z.number().int().default(0),
  is_active: z.boolean().default(true),
});

export const customerInput = z.object({
  code, name,
  customer_type: z.string().trim().default('卸'),
  address: z.string().default(''),
  phone: z.string().default(''),
  shelf_life_rule: z.enum(SHELF_LIFE_RULES).default('none'),
  shelf_life_min_days: z.number().int().min(0).nullable().optional(),
  shelf_life_min_ratio_num: z.number().int().min(0).nullable().optional(),
  shelf_life_min_ratio_den: z.number().int().min(1).nullable().optional(),
  default_order_unit_id: z.number().int().nullable().optional(),
  is_active: z.boolean().default(true),
}).superRefine((v, ctx) => {
  if (v.shelf_life_rule === 'min_days' && v.shelf_life_min_days == null)
    ctx.addIssue({ code: 'custom', path: ['shelf_life_min_days'], message: '最低残存日数を入力してください' });
  if (v.shelf_life_rule === 'min_ratio') {
    const { shelf_life_min_ratio_num: n, shelf_life_min_ratio_den: d } = v;
    if (n == null || d == null) ctx.addIssue({ code: 'custom', path: ['shelf_life_min_ratio_num'], message: '残存率を「2/3」のように分数で入力してください' });
    else if (n > d) ctx.addIssue({ code: 'custom', path: ['shelf_life_min_ratio_num'], message: '残存率は 1 以下の分数にしてください' });
  }
});

export const supplierInput = z.object({ code, name, phone: z.string().default(''), note: z.string().default(''), is_active: z.boolean().default(true) });

export const lineInput = z.object({
  code, name,
  changeover_mode: z.enum(CHANGEOVER_MODES).default('allergen_diff'),
  output_location_id: z.number().int().nullable().optional(),
  is_active: z.boolean().default(true),
});

export const locationInput = z.object({
  code, name,
  location_type: z.enum(LOCATION_TYPES),
  storage_temp: z.enum(STORAGE_TEMPS).default('ambient'),
  is_active: z.boolean().default(true),
});

const decimalValue = z.union([z.string(), z.number()]).transform((v) => String(v).trim()).refine((v) => /^\d+(\.\d{1,3})?$/.test(v), '小数3桁までの正の数で入力してください');
export const bomLineInput = z.object({
  component_item_id: z.number().int(),
  /** 入力した数値（基準出来高あたり）と単位。サーバが基準単位の1/1000整数に換算して保存する */
  input_value: decimalValue,
  input_unit_id: z.number().int(),
  loss_rate_permille: z.number().int().min(0).max(999).default(0),
  unit_price: z.number().int().nullable().optional(),
  note: z.string().default(''),
});
export const bomVersionInput = z.object({
  base_output_value: decimalValue,
  base_output_unit_id: z.number().int(),
  shelf_life_days: z.number().int().min(0).nullable().optional(),
  change_reason: z.string().default(''),
  lines: z.array(bomLineInput),
});
export const bomCreateInput = z.object({
  product_item_id: z.number().int(),
  copy_from_version_id: z.number().int().nullable().optional(),
});
export const bomActivateInput = z.object({ effective_from: dateStr });
export const bomEndDateInput = z.object({ effective_to: dateStr.nullable(), reason: z.string().trim().min(1, '理由は必須です') });
export const bomRetireInput = z.object({ reason: z.string().trim().min(1, '理由は必須です') });

export const importCreateMeta = z.object({
  import_type: z.enum(IMPORT_TYPES),
  encoding: z.enum(['auto', 'utf8', 'cp932']).default('auto'),
});
export const importValidateInput = z.object({
  mapping: z.record(z.string(), z.string()),
  mode: z.enum(IMPORT_MODES),
  save_mapping_name: z.string().trim().optional(),
});

export const loginInput = z.object({ user_id: z.number().int() });
export const demoResetInput = z.object({ base_date: dateStr.optional() });
export const userInput = z.object({ code, name, role: z.enum(ROLES), is_active: z.boolean().default(true) });

/** 含有が未確定のロットに含有を設定する（D-33）。ids が空＝「含有なし」と確認した、という意味 */
export const lotAllergenInput = z.object({
  allergen_ids: z.array(z.number().int().positive()).max(100),
  reason: z.string().trim().min(1, '確認の根拠（旧ロットの表示・規格書など）を入力してください'),
});

// ===== ステップ2：入荷と在庫（I01〜I03） =====
const positiveDecimal = decimalValue.refine((v) => Number(v) > 0, '0より大きい数量を入力してください');

export const receiptLineInput = z.object({
  item_id: z.number().int(),
  /** 入力した数量と単位。サーバが基準単位の1/1000整数に換算し、入力値も受払に残す（D-09） */
  input_value: positiveDecimal,
  input_unit_id: z.number().int(),
  supplier_lot_no: z.string().trim().max(60).default(''),
  /** 仕入先表示の期限。省略（未入力）なら入荷日＋暫定日数の仮期限で「期限未確認」にする */
  expiry_date: dateStr.nullable().optional(),
  location_id: z.number().int().nullable().optional(),
  /** 簡易な受入確認（外観・温度など） */
  inspection: z.object({
    appearance: z.enum(['ok', 'ng']).default('ok'),
    temperature_c: z.number().min(-60).max(100).nullable().optional(),
    note: z.string().trim().max(200).default(''),
  }).default({ appearance: 'ok', note: '' }),
  unit_price: z.number().int().min(0).nullable().optional(),
});
export const receiptInput = z.object({
  received_on: dateStr,
  supplier_id: z.number().int(),
  lines: z.array(receiptLineInput).min(1, '入荷する品目を1行以上入力してください').max(50),
});

export const stockOpInput = z.object({
  kind: z.enum(['adjust', 'dispose', 'move']),
  lot_id: z.number().int(),
  /** 操作する保管場所（同じロットが複数の場所にあるときは場所ごとに選ぶ：D-24） */
  location_id: z.number().int(),
  input_value: positiveDecimal,
  input_unit_id: z.number().int(),
  direction: z.enum(['increase', 'decrease']).optional(),
  to_location_id: z.number().int().nullable().optional(),
  reason_category: z.string().trim().max(40).optional(),
  reason_text: z.string().trim().max(200).optional(),
});

export const lotHoldInput = z.object({ reason: z.string().trim().min(1, '理由は必須です') });
export const lotExpiryConfirmInput = z.object({
  expiry_date: dateStr,
  basis: z.string().trim().min(1, '期限の根拠（外装表示・仕入先の連絡・規格書など）を入力してください').max(100),
});

// ===== ステップ3：受注と生産計画（O01・O02・P01・P02） =====

/** 数量の入力：単一の「数値＋単位」か、混合単位（ケース＋箱＋個など）の加算（3.1 共通の振る舞い） */
export const orderLineInput = z.object({
  item_id: z.number().int(),
  input_value: positiveDecimal.optional(),
  input_unit_id: z.number().int().optional(),
  /** 混合単位：単位ごとの数（2件以上で指定。input_value は使わない） */
  parts: z.array(z.object({ unit_id: z.number().int(), value: positiveDecimal })).max(8).optional(),
  unit_price: z.number().int().min(0).nullable().optional(),
}).superRefine((v, ctx) => {
  const single = v.input_value !== undefined && v.input_unit_id !== undefined;
  const mixed = (v.parts?.length ?? 0) > 0;
  if (single === mixed) ctx.addIssue({ code: 'custom', path: ['input_value'], message: '数量は「数値＋単位」か、単位ごとの加算のどちらか一方で入力してください' });
});
export const salesOrderInput = z.object({
  customer_id: z.number().int(),
  order_date: dateStr,
  ship_date: dateStr,
  customer_order_no: z.string().trim().max(60).default(''),
  note: z.string().trim().max(200).default(''),
  lines: z.array(orderLineInput).min(1, '明細を1行以上入力してください').max(100),
  /** true なら登録と同時に確定する（false＝下書き保存） */
  confirm: z.boolean().default(false),
});
export const orderCancelInput = z.object({ reason: z.string().trim().min(1, '取消の理由は必須です') });

export const planGenerateInput = z.object({ from: dateStr.optional(), to: dateStr });
export const productionOrderCreateInput = z.object({
  item_id: z.number().int(),
  planned_date: dateStr,
  planned_qty_value: positiveDecimal,
  planned_qty_unit_id: z.number().int(),
  production_line_id: z.number().int().nullable().optional(),
  planned_minutes: z.number().int().min(0).nullable().optional(),
});
export const productionOrderUpdateInput = z.object({
  planned_date: dateStr.optional(),
  production_line_id: z.number().int().nullable().optional(),
  sequence: z.number().int().min(0).optional(),
  planned_qty_value: positiveDecimal.optional(),
  planned_qty_unit_id: z.number().int().optional(),
  planned_minutes: z.number().int().min(0).nullable().optional(),
  /** 確定済みの指示の数量変更の理由（必須） */
  reason: z.string().trim().max(200).optional(),
});
/** 指示確定：画面に出していた版（P02の所要量の計算に使った版）。製造予定日の有効版と違えば確定しない（D-07） */
export const productionOrderReleaseInput = z.object({ expected_bom_version_id: z.number().int().nullable().optional() });

// ===== ステップ4：製造（T01〜T03） =====

/** 単位ごとの数：{ 単位コード: 数 }（例 { case: 8, box: 5 }）。混合単位の加算か、単一の「数値＋単位」（1件だけ）。D-09 */
export const unitCountsInput = z.record(z.string(), z.number().min(0).max(1_000_000_000)).refine((v) => Object.keys(v).length <= 8, '単位は8種類までです');

export const changeoverCheckInput = z.object({
  expected_target: z.string().optional(),
  production_order_id: z.number().int(),
  performed_by: z.number().int(),
  confirmed_by: z.number().int(),
  /** チェック項目のキー → 実施したか（CHANGEOVER_CHECKLIST） */
  checklist: z.record(z.string(), z.boolean()),
  swab_test_result: z.enum(['not_done', 'pass', 'fail']).default('not_done'),
  result: z.enum(['ok', 'ng']),
  note: z.string().trim().max(300).default(''),
});

export const startProductionInput = z.object({ kind: z.enum(['new', 'continue']) });

/** T03 下書きの保存（出来高見込み・良品・不良・不良理由・備考）。送ったものだけ更新する */
export const resultDraftInput = z.object({
  expected_value: positiveDecimal.optional(),
  expected_unit_id: z.number().int().optional(),
  good_input: unitCountsInput.optional(),
  defect_input: unitCountsInput.optional(),
  defect_reason: z.string().trim().max(60).optional(),
  note: z.string().trim().max(300).optional(),
});

/** 投入OK：lot_id を選ぶ手動選択（QR読取はロット番号→lot_id に直してから）。proposed=true は、その配合明細の残りをFEFO提案どおりに確保する */
export const consumeInput = z.object({
  bom_line_id: z.number().int().nullable().optional(),
  proposed: z.boolean().optional(),
  expected_picks: z.array(z.array(z.number().int()).length(4)).optional(),
  lot_id: z.number().int().optional(),
  location_id: z.number().int().nullable().optional(),
  input_value: positiveDecimal.optional(),
  input_unit_id: z.number().int().optional(),
  override_reason: z.string().trim().max(100).optional(),
});

export const registerInput = z.object({
  expected_reservations: z.array(z.number().int()).optional(),
  output: resultDraftInput.pick({ good_input: true, defect_input: true, defect_reason: true }).optional(),
});

export const correctionInput = z.object({
  expected_revision: z.number().int().nonnegative().optional(),
  reason: z.string().trim().min(1, '訂正の理由は必須です').max(200),
  good_input: unitCountsInput.optional(),
  defect_input: unitCountsInput.optional(),
  defect_reason: z.string().trim().max(60).optional(),
  /** 投入の訂正：既存の投入行の量・ロット・場所を直す（行の追加はしない） */
  consumptions: z.array(z.object({
    id: z.number().int(),
    lot_id: z.number().int().optional(),
    location_id: z.number().int().optional(),
    input_value: positiveDecimal.optional(),
    input_unit_id: z.number().int().optional(),
  })).max(100).optional(),
});

// ===== ステップ5：出荷（H01・H02） =====

/** H01 自動引当：対象期間（出荷日）・得意先・明細で絞れる。何も指定しなければ全件 */
export const shipAutoAllocateInput = z.object({
  from: dateStr.optional(),
  to: dateStr.optional(),
  customer_id: z.number().int().optional(),
  sales_order_line_ids: z.array(z.number().int()).max(500).optional(),
});

/** H01 明細ごとの引当（手動）。replace=true なら、その明細の現在の引当を解除して選び直す（引当ロットの変更） */
export const shipAllocateInput = z.object({
  sales_order_line_id: z.number().int(),
  replace: z.boolean().default(false),
  picks: z.array(z.object({
    lot_id: z.number().int(),
    location_id: z.number().int(),
    /** 数量は品目の基準単位（input_unit_id を省略したとき）か、換算できる単位で入力する */
    input_value: positiveDecimal,
    input_unit_id: z.number().int().optional(),
    /** 順位1以外のロットを選ぶときの理由（D-05） */
    override_reason: z.string().trim().max(100).optional(),
  })).min(1, '引当するロットを選んでください').max(20),
});

export const shipReleaseInput = z.object({ reason: z.string().trim().max(100).default('') });
export const shipScanInput = z.object({ lot_no: z.string().trim().min(1, 'ロット番号を入力してください') });
export const shipPickInput = z.object({ picked: z.boolean() });
export const shipConfirmInput = z.object({ expected_line_ids: z.array(z.number().int()).optional() });
export const shipCancelInput = z.object({ reason: z.string().trim().min(1, '取消の理由は必須です').max(200) });
