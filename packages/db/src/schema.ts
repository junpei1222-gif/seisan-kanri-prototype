// DBスキーマ（設計書 4.2〜4.3、29テーブル）。TSの項目名はDBの列名（snake_case）と同じにして、API・画面まで一貫させる。
// 日付は YYYY-MM-DD、日時は ISO 8601（日本時間）の文字列。数量は基準単位の1/1000整数（D-09）。
import { sql } from 'drizzle-orm';
import { type AnySQLiteColumn, sqliteTable, integer, text, uniqueIndex, index, check } from 'drizzle-orm/sqlite-core';

export const nowIso = (): string => {
  const d = new Date(Date.now() + 9 * 3600 * 1000);
  return d.toISOString().slice(0, 19) + '+09:00';
};

const pk = () => integer('id').primaryKey({ autoIncrement: true });
/** 全テーブル共通の項目（4.1）。created_by / updated_by は users.id（循環を避けるためFK制約は付けない） */
const stamps = () => ({
  created_at: text('created_at').notNull().$defaultFn(nowIso),
  updated_at: text('updated_at').notNull().$defaultFn(nowIso).$onUpdateFn(nowIso),
  created_by: integer('created_by'),
  updated_by: integer('updated_by'),
});
const bool = (name: string) => integer(name, { mode: 'boolean' });
const jsonCol = <T>(name: string) => text(name, { mode: 'json' }).$type<T>();

// ===== マスタ（12） =====

export const units = sqliteTable('units', {
  id: pk(),
  code: text('code').notNull().unique(),
  name: text('name').notNull(),
  dimension: text('dimension', { enum: ['weight', 'count', 'volume', 'package'] }).notNull(),
  ...stamps(),
});

export const locations = sqliteTable('locations', {
  id: pk(),
  code: text('code').notNull().unique(),
  name: text('name').notNull(),
  location_type: text('location_type', { enum: ['material', 'product', 'shipping', 'quarantine'] }).notNull(),
  storage_temp: text('storage_temp', { enum: ['ambient', 'chilled', 'frozen'] }).notNull().default('ambient'),
  is_active: bool('is_active').notNull().default(true),
  ...stamps(),
});

export const production_lines = sqliteTable('production_lines', {
  id: pk(),
  code: text('code').notNull().unique(),
  name: text('name').notNull(),
  changeover_mode: text('changeover_mode', { enum: ['allergen_diff', 'always'] }).notNull().default('allergen_diff'),
  output_location_id: integer('output_location_id').references(() => locations.id),
  is_active: bool('is_active').notNull().default(true),
  ...stamps(),
});

export const items = sqliteTable('items', {
  id: pk(),
  code: text('code').notNull().unique(),
  name: text('name').notNull(),
  item_type: text('item_type', { enum: ['product', 'intermediate', 'material', 'packaging'] }).notNull(),
  is_set: bool('is_set').notNull().default(false),
  base_unit_id: integer('base_unit_id').notNull().references(() => units.id),
  default_unit_id: integer('default_unit_id').notNull().references(() => units.id),
  expiry_type: text('expiry_type', { enum: ['best_before', 'use_by', 'none'] }).notNull(),
  shelf_life_days: integer('shelf_life_days'),
  // 暫定期限日数（D-41）：0＝入荷日当日、NULL＝未設定
  provisional_shelf_life_days: integer('provisional_shelf_life_days'),
  storage_temp: text('storage_temp', { enum: ['ambient', 'chilled', 'frozen'] }).notNull().default('ambient'),
  default_location_id: integer('default_location_id').references(() => locations.id),
  default_line_id: integer('default_line_id').references(() => production_lines.id),
  safety_stock_qty: integer('safety_stock_qty').notNull().default(0),
  lot_size_min_qty: integer('lot_size_min_qty').notNull().default(0),
  lot_size_step_qty: integer('lot_size_step_qty').notNull().default(0),
  lead_days: integer('lead_days').notNull().default(0),
  target_yield_permille: integer('target_yield_permille'),
  is_active: bool('is_active').notNull().default(true),
  ...stamps(),
}, (t) => [check('items_set_only_product', sql`${t.is_set} = 0 OR ${t.item_type} = 'product'`)]);

export const unit_conversions = sqliteTable('unit_conversions', {
  id: pk(),
  item_id: integer('item_id').references(() => items.id),
  from_unit_id: integer('from_unit_id').notNull().references(() => units.id),
  to_unit_id: integer('to_unit_id').notNull().references(() => units.id),
  factor_milli: integer('factor_milli').notNull(),
  is_approximate: bool('is_approximate').notNull().default(false),
  ...stamps(),
}, (t) => [
  uniqueIndex('uq_unit_conv_item').on(t.item_id, t.from_unit_id).where(sql`${t.item_id} IS NOT NULL`),
  uniqueIndex('uq_unit_conv_common').on(t.from_unit_id).where(sql`${t.item_id} IS NULL`),
  check('unit_conv_factor_positive', sql`${t.factor_milli} > 0`),
]);

export const allergens = sqliteTable('allergens', {
  id: pk(),
  code: text('code').notNull().unique(),
  name: text('name').notNull(),
  category: text('category', { enum: ['mandatory', 'recommended'] }).notNull(),
  sort_order: integer('sort_order').notNull().default(0),
  is_active: bool('is_active').notNull().default(true),
  ...stamps(),
});

export const item_allergens = sqliteTable('item_allergens', {
  id: pk(),
  item_id: integer('item_id').notNull().references(() => items.id),
  allergen_id: integer('allergen_id').notNull().references(() => allergens.id),
  source: text('source', { enum: ['material', 'manual', 'advisory'] }).notNull(),
  note: text('note').notNull().default(''),
  ...stamps(),
}, (t) => [uniqueIndex('uq_item_allergen').on(t.item_id, t.allergen_id)]);

export const bom_versions = sqliteTable('bom_versions', {
  id: pk(),
  product_item_id: integer('product_item_id').notNull().references(() => items.id),
  version_no: integer('version_no').notNull(),
  status: text('status', { enum: ['draft', 'active', 'retired'] }).notNull().default('draft'),
  effective_from: text('effective_from'),
  effective_to: text('effective_to'),
  base_output_qty: integer('base_output_qty').notNull(),
  shelf_life_days: integer('shelf_life_days'),
  change_reason: text('change_reason').notNull().default(''),
  approved_by: integer('approved_by').references(() => users.id),
  approved_at: text('approved_at'),
  retired_reason: text('retired_reason'),
  ...stamps(),
}, (t) => [uniqueIndex('uq_bom_version').on(t.product_item_id, t.version_no), index('ix_bom_product_status').on(t.product_item_id, t.status)]);

export const bom_lines = sqliteTable('bom_lines', {
  id: pk(),
  bom_version_id: integer('bom_version_id').notNull().references(() => bom_versions.id, { onDelete: 'cascade' }),
  seq: integer('seq').notNull(),
  component_item_id: integer('component_item_id').notNull().references(() => items.id),
  qty: integer('qty').notNull(),
  input_qty: integer('input_qty'),
  input_unit_id: integer('input_unit_id').references(() => units.id),
  loss_rate_permille: integer('loss_rate_permille').notNull().default(0),
  unit_price: integer('unit_price'),
  note: text('note').notNull().default(''),
  ...stamps(),
}, (t) => [index('ix_bom_lines_version').on(t.bom_version_id)]);

export const customers = sqliteTable('customers', {
  id: pk(),
  code: text('code').notNull().unique(),
  name: text('name').notNull(),
  customer_type: text('customer_type').notNull().default('卸'),
  address: text('address').notNull().default(''),
  phone: text('phone').notNull().default(''),
  shelf_life_rule: text('shelf_life_rule', { enum: ['none', 'min_days', 'min_ratio'] }).notNull().default('none'),
  shelf_life_min_days: integer('shelf_life_min_days'),
  shelf_life_min_ratio_num: integer('shelf_life_min_ratio_num'),
  shelf_life_min_ratio_den: integer('shelf_life_min_ratio_den'),
  default_order_unit_id: integer('default_order_unit_id').references(() => units.id),
  is_active: bool('is_active').notNull().default(true),
  ...stamps(),
});

export const suppliers = sqliteTable('suppliers', {
  id: pk(),
  code: text('code').notNull().unique(),
  name: text('name').notNull(),
  phone: text('phone').notNull().default(''),
  note: text('note').notNull().default(''),
  is_active: bool('is_active').notNull().default(true),
  ...stamps(),
});

export const users = sqliteTable('users', {
  id: pk(),
  code: text('code').notNull().unique(),
  name: text('name').notNull(),
  role: text('role', { enum: ['admin', 'office', 'planner', 'floor', 'production_manager', 'warehouse', 'quality', 'shipping'] }).notNull(),
  is_active: bool('is_active').notNull().default(true),
  ...stamps(),
});

// ===== 受注・出荷（4） =====

export const sales_orders = sqliteTable('sales_orders', {
  id: pk(),
  order_no: text('order_no').notNull().unique(),
  customer_id: integer('customer_id').notNull().references(() => customers.id),
  order_date: text('order_date').notNull(),
  ship_date: text('ship_date').notNull(),
  customer_order_no: text('customer_order_no').notNull().default(''),
  status: text('status', { enum: ['draft', 'confirmed', 'partially_shipped', 'shipped', 'cancelled'] }).notNull().default('draft'),
  note: text('note').notNull().default(''),
  ...stamps(),
}, (t) => [index('ix_so_customer').on(t.customer_id), index('ix_so_ship_date').on(t.ship_date)]);

export const sales_order_lines = sqliteTable('sales_order_lines', {
  id: pk(),
  sales_order_id: integer('sales_order_id').notNull().references(() => sales_orders.id),
  line_no: integer('line_no').notNull(),
  item_id: integer('item_id').notNull().references(() => items.id),
  qty: integer('qty').notNull(),
  input_qty: integer('input_qty'),
  input_unit_id: integer('input_unit_id').references(() => units.id),
  input_breakdown: jsonCol<Record<string, number>>('input_breakdown'),
  unit_price: integer('unit_price'),
  shipped_qty: integer('shipped_qty').notNull().default(0),
  status: text('status', { enum: ['open', 'partially_shipped', 'shipped', 'cancelled'] }).notNull().default('open'),
  needs_reallocation: bool('needs_reallocation').notNull().default(false),
  ...stamps(),
}, (t) => [uniqueIndex('uq_sol_line').on(t.sales_order_id, t.line_no)]);

export const shipments = sqliteTable('shipments', {
  id: pk(),
  shipment_no: text('shipment_no').notNull().unique(),
  sales_order_id: integer('sales_order_id').notNull().references(() => sales_orders.id),
  ship_date: text('ship_date').notNull(),
  status: text('status', { enum: ['allocated', 'shipped', 'cancelled'] }).notNull().default('allocated'),
  shipped_at: text('shipped_at'),
  shipped_by: integer('shipped_by').references(() => users.id),
  cancelled_at: text('cancelled_at'),
  cancelled_by: integer('cancelled_by').references(() => users.id),
  cancel_reason: text('cancel_reason'),
  ...stamps(),
});

// ===== 在庫（4。lots は生産より先に定義：FK順） =====

export const material_receipts = sqliteTable('material_receipts', {
  id: pk(),
  receipt_no: text('receipt_no').notNull().unique(),
  received_on: text('received_on').notNull(),
  supplier_id: integer('supplier_id').references(() => suppliers.id),
  item_id: integer('item_id').notNull().references(() => items.id),
  qty: integer('qty').notNull(),
  input_qty: integer('input_qty'),
  input_unit_id: integer('input_unit_id').references(() => units.id),
  location_id: integer('location_id').notNull().references(() => locations.id),
  inspection: jsonCol<Record<string, unknown>>('inspection'),
  unit_price: integer('unit_price'),
  received_by: integer('received_by').references(() => users.id),
  ...stamps(),
});

// ===== 生産（4） =====

export const production_orders = sqliteTable('production_orders', {
  id: pk(),
  order_no: text('order_no').notNull().unique(),
  item_id: integer('item_id').notNull().references(() => items.id),
  bom_version_id: integer('bom_version_id').references(() => bom_versions.id),
  production_line_id: integer('production_line_id').references(() => production_lines.id),
  planned_date: text('planned_date').notNull(),
  sequence: integer('sequence').notNull().default(0),
  planned_qty: integer('planned_qty').notNull(),
  original_planned_qty: integer('original_planned_qty'),
  planned_minutes: integer('planned_minutes'),
  allergen_ids: jsonCol<number[]>('allergen_ids'),
  release_no: integer('release_no').notNull().default(0),
  status: text('status', { enum: ['planned', 'released', 'in_progress', 'completed', 'cancelled'] }).notNull().default('planned'),
  is_locked: bool('is_locked').notNull().default(false),
  qty_change_reason: text('qty_change_reason').notNull().default(''),
  ...stamps(),
}, (t) => [
  // 同じラインで製造中にできる指示は1件まで（D-11）
  uniqueIndex('uq_po_line_in_progress').on(t.production_line_id).where(sql`${t.status} = 'in_progress'`),
  index('ix_po_item_date').on(t.item_id, t.planned_date),
  index('ix_po_bom').on(t.bom_version_id),
]);

export const production_results = sqliteTable('production_results', {
  id: pk(),
  // 連鎖削除は使わない（D-30）
  production_order_id: integer('production_order_id').notNull().references(() => production_orders.id, { onDelete: 'restrict' }),
  status: text('status', { enum: ['draft', 'confirmed', 'discarded'] }).notNull().default('draft'),
  start_kind: text('start_kind', { enum: ['new', 'continue'] }).notNull().default('new'),
  business_date: text('business_date').notNull(),
  started_at: text('started_at').notNull(),
  finished_at: text('finished_at'),
  good_qty: integer('good_qty').notNull().default(0),
  defect_qty: integer('defect_qty').notNull().default(0),
  good_input: jsonCol<Record<string, number>>('good_input'),
  defect_input: jsonCol<Record<string, number>>('defect_input'),
  defect_reason: text('defect_reason').notNull().default(''),
  worker_id: integer('worker_id').references(() => users.id),
  changeover_check_id: integer('changeover_check_id').references((): AnySQLiteColumn => changeover_checks.id),
  revision_no: integer('revision_no').notNull().default(0),
  note: text('note').notNull().default(''),
  ...stamps(),
}, (t) => [
  uniqueIndex('uq_pr_order_draft').on(t.production_order_id).where(sql`${t.status} = 'draft'`),
  index('ix_pr_order').on(t.production_order_id),
]);

export const lots = sqliteTable('lots', {
  id: pk(),
  lot_no: text('lot_no').notNull().unique(),
  item_id: integer('item_id').notNull().references(() => items.id),
  origin: text('origin', { enum: ['received', 'produced', 'opening'] }).notNull(),
  material_receipt_id: integer('material_receipt_id').references(() => material_receipts.id),
  production_result_id: integer('production_result_id').unique().references(() => production_results.id),
  opening_source_key: text('opening_source_key').unique(),
  supplier_id: integer('supplier_id').references(() => suppliers.id),
  supplier_lot_no: text('supplier_lot_no'),
  made_on: text('made_on').notNull(),
  // 作成時の品目の期限種別（D-39）。判定・期限確認・ラベルはこの値で行い、品目の種別を後で変えても動かない
  expiry_type: text('expiry_type', { enum: ['best_before', 'use_by', 'none'] }).notNull().default('best_before'),
  expiry_date: text('expiry_date'),
  usable_from: text('usable_from').notNull(),
  expiry_confirmed: bool('expiry_confirmed').notNull().default(true),
  expiry_confirmed_by: integer('expiry_confirmed_by').references(() => users.id),
  expiry_confirmed_at: text('expiry_confirmed_at'),
  expiry_basis: text('expiry_basis'),
  allergen_ids: jsonCol<number[]>('allergen_ids').notNull().$defaultFn(() => []),
  // 含有の確定状態（D-33・D-36）。既定は false（未確認）。true にするのは根拠付きの確認操作か、確定済みマスタ／投入ロットからの導出だけ。false＝含有が未確定（期首の移行ロットなど）：allergen_ids を「含有なし」と読んではならず、使用可否判定は「要確認」
  allergens_confirmed: bool('allergens_confirmed').notNull().default(false),
  allergens_confirmed_by: integer('allergens_confirmed_by').references(() => users.id),
  allergens_confirmed_at: text('allergens_confirmed_at'),
  status: text('status', { enum: ['available', 'hold', 'disposed'] }).notNull().default('available'),
  hold_reason: text('hold_reason'),
  held_by: integer('held_by').references(() => users.id),
  held_at: text('held_at'),
  ...stamps(),
}, (t) => [index('ix_lots_fefo').on(t.item_id, t.expiry_date, t.made_on, t.lot_no)]);

export const shipment_lines = sqliteTable('shipment_lines', {
  id: pk(),
  shipment_id: integer('shipment_id').notNull().references(() => shipments.id),
  sales_order_line_id: integer('sales_order_line_id').notNull().references(() => sales_order_lines.id),
  lot_id: integer('lot_id').notNull().references(() => lots.id),
  location_id: integer('location_id').notNull().references(() => locations.id),
  qty: integer('qty').notNull(),
  status: text('status', { enum: ['allocated', 'shipped', 'released', 'cancelled'] }).notNull().default('allocated'),
  release_reason: text('release_reason', { enum: ['manual', 'hold'] }),
  fefo_rank: integer('fefo_rank').notNull().default(1),
  override_reason: text('override_reason'),
  picked: bool('picked').notNull().default(false),
  ...stamps(),
}, (t) => [index('ix_sl_lot').on(t.lot_id, t.location_id, t.status)]);

export const production_consumptions = sqliteTable('production_consumptions', {
  id: pk(),
  production_result_id: integer('production_result_id').notNull().references(() => production_results.id),
  bom_line_id: integer('bom_line_id').references(() => bom_lines.id),
  lot_id: integer('lot_id').notNull().references(() => lots.id),
  location_id: integer('location_id').notNull().references(() => locations.id),
  qty: integer('qty').notNull(),
  input_qty: integer('input_qty'),
  input_unit_id: integer('input_unit_id').references(() => units.id),
  status: text('status', { enum: ['reserved', 'consumed', 'released'] }).notNull().default('reserved'),
  fefo_rank: integer('fefo_rank').notNull().default(1),
  override_reason: text('override_reason'),
  ...stamps(),
}, (t) => [index('ix_pc_lot').on(t.lot_id, t.location_id, t.status), index('ix_pc_result').on(t.production_result_id)]);

export const changeover_checks = sqliteTable('changeover_checks', {
  id: pk(),
  production_line_id: integer('production_line_id').notNull().references(() => production_lines.id),
  prev_production_result_id: integer('prev_production_result_id').references(() => production_results.id),
  next_production_order_id: integer('next_production_order_id').notNull().references(() => production_orders.id, { onDelete: 'restrict' }),
  next_release_no: integer('next_release_no').notNull(),
  prev_allergen_ids: jsonCol<number[]>('prev_allergen_ids').notNull(),
  next_allergen_ids: jsonCol<number[]>('next_allergen_ids').notNull(),
  removed_allergen_ids: jsonCol<number[]>('removed_allergen_ids').notNull(),
  business_date: text('business_date').notNull(),
  checklist: jsonCol<Record<string, unknown>>('checklist'),
  swab_test_result: text('swab_test_result', { enum: ['not_done', 'pass', 'fail'] }),
  performed_by: integer('performed_by').notNull().references(() => users.id),
  confirmed_by: integer('confirmed_by').notNull().references(() => users.id),
  performed_at: text('performed_at').notNull(),
  result: text('result', { enum: ['ok', 'ng'] }).notNull(),
  note: text('note').notNull().default(''),
  ...stamps(),
}, (t) => [
  index('ix_cc_lookup').on(t.production_line_id, t.prev_production_result_id, t.next_production_order_id, t.next_release_no, t.id),
  check('cc_two_people', sql`${t.performed_by} <> ${t.confirmed_by}`),
]);

export const inventory_balances = sqliteTable('inventory_balances', {
  id: pk(),
  lot_id: integer('lot_id').notNull().references(() => lots.id),
  location_id: integer('location_id').notNull().references(() => locations.id),
  qty: integer('qty').notNull().default(0),
  allocated_qty: integer('allocated_qty').notNull().default(0),
  reserved_qty: integer('reserved_qty').notNull().default(0),
  ...stamps(),
}, (t) => [
  uniqueIndex('uq_balance_lot_loc').on(t.lot_id, t.location_id),
  check('balance_not_over_allocated', sql`${t.allocated_qty} + ${t.reserved_qty} <= ${t.qty}`),
  check('balance_non_negative', sql`${t.qty} >= 0 AND ${t.allocated_qty} >= 0 AND ${t.reserved_qty} >= 0`),
]);

export const inventory_transactions = sqliteTable('inventory_transactions', {
  id: pk(),
  occurred_at: text('occurred_at').notNull(),
  tx_type: text('tx_type', {
    enum: ['receive', 'produce', 'consume', 'ship', 'ship_cancel', 'produce_correct', 'consume_correct', 'adjust', 'dispose', 'move_out', 'move_in', 'opening'],
  }).notNull(),
  lot_id: integer('lot_id').notNull().references(() => lots.id),
  location_id: integer('location_id').notNull().references(() => locations.id),
  qty: integer('qty').notNull(),
  ref_type: text('ref_type'),
  ref_id: integer('ref_id'),
  input_qty: integer('input_qty'),
  input_unit_id: integer('input_unit_id').references(() => units.id),
  reason: text('reason'),
  user_id: integer('user_id').references(() => users.id),
  ...stamps(),
}, (t) => [
  uniqueIndex('uq_tx_ship_cancel').on(t.ref_type, t.ref_id).where(sql`${t.tx_type} = 'ship_cancel'`),
  index('ix_tx_lot').on(t.lot_id, t.location_id),
]);

// ===== 移行（3）・共通（2） =====

export const import_mappings = sqliteTable('import_mappings', {
  id: pk(),
  import_type: text('import_type', { enum: ['items', 'unit_conversions', 'boms', 'customers', 'suppliers', 'item_allergens', 'opening_stock'] }).notNull(),
  name: text('name').notNull(),
  mapping: jsonCol<Record<string, string>>('mapping').notNull(),
  note: text('note').notNull().default(''),
  ...stamps(),
}, (t) => [uniqueIndex('uq_import_mapping').on(t.import_type, t.name)]);

export const import_jobs = sqliteTable('import_jobs', {
  id: pk(),
  import_type: text('import_type', { enum: ['items', 'unit_conversions', 'boms', 'customers', 'suppliers', 'item_allergens', 'opening_stock'] }).notNull(),
  file_name: text('file_name').notNull(),
  encoding: text('encoding').notNull(),
  mapping_id: integer('mapping_id').references(() => import_mappings.id),
  mapping: jsonCol<Record<string, string>>('mapping'),
  mode: text('mode', { enum: ['insert_only', 'upsert'] }).notNull().default('insert_only'),
  status: text('status', { enum: ['uploaded', 'validated', 'committed', 'failed'] }).notNull().default('uploaded'),
  total_rows: integer('total_rows').notNull().default(0),
  insert_count: integer('insert_count').notNull().default(0),
  update_count: integer('update_count').notNull().default(0),
  error_count: integer('error_count').notNull().default(0),
  executed_by: integer('executed_by').references(() => users.id),
  committed_at: text('committed_at'),
  // 列マッピング画面で使う元ファイルの見出し（試作品の便宜上ここに保持）
  headers: jsonCol<string[]>('headers'),
  ...stamps(),
});

export const import_rows = sqliteTable('import_rows', {
  id: pk(),
  import_job_id: integer('import_job_id').notNull().references(() => import_jobs.id, { onDelete: 'cascade' }),
  row_no: integer('row_no').notNull(),
  raw: jsonCol<Record<string, string>>('raw').notNull(),
  normalized: jsonCol<Record<string, unknown>>('normalized'),
  action: text('action', { enum: ['insert', 'update'] }),
  status: text('status', { enum: ['ok', 'error'] }),
  errors: jsonCol<{ column: string; message: string }[]>('errors'),
  ...stamps(),
}, (t) => [index('ix_import_rows_job').on(t.import_job_id, t.row_no)]);

export const audit_logs = sqliteTable('audit_logs', {
  id: pk(),
  occurred_at: text('occurred_at').notNull().$defaultFn(nowIso),
  user_id: integer('user_id'),
  action: text('action').notNull(),
  entity: text('entity').notNull(),
  entity_id: integer('entity_id'),
  reason: text('reason'),
  before: jsonCol<unknown>('before'),
  after: jsonCol<unknown>('after'),
  ...stamps(),
}, (t) => [index('ix_audit_entity').on(t.entity, t.entity_id), index('ix_audit_time').on(t.occurred_at)]);

export const app_settings = sqliteTable('app_settings', {
  id: pk(),
  key: text('key').notNull().unique(),
  value: jsonCol<unknown>('value').notNull(),
  ...stamps(),
});

/** 29テーブルの一覧（テストとリセットで使う）。FK依存の子 → 親の順 */
export const ALL_TABLES_DELETE_ORDER = [
  import_rows, import_jobs, import_mappings,
  inventory_transactions, inventory_balances, changeover_checks, production_consumptions, shipment_lines,
  lots, production_results, production_orders, material_receipts,
  shipments, sales_order_lines, sales_orders,
  bom_lines, bom_versions, item_allergens, unit_conversions,
  items, customers, suppliers, production_lines, locations, allergens, units, users,
  audit_logs, app_settings,
] as const;
