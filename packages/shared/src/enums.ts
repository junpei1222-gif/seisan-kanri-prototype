// 区分値と日本語表示（設計書 4.3）
export const ITEM_TYPES = ['product', 'intermediate', 'material', 'packaging'] as const;
export type ItemType = (typeof ITEM_TYPES)[number];
export const ITEM_TYPE_LABELS: Record<ItemType, string> = { product: '製品', intermediate: '中間品', material: '原材料', packaging: '資材' };

export const EXPIRY_TYPES = ['best_before', 'use_by', 'none'] as const;
export type ExpiryType = (typeof EXPIRY_TYPES)[number];
export const EXPIRY_TYPE_LABELS: Record<ExpiryType, string> = { best_before: '賞味', use_by: '消費', none: 'なし' };

export const STORAGE_TEMPS = ['ambient', 'chilled', 'frozen'] as const;
export type StorageTemp = (typeof STORAGE_TEMPS)[number];
export const STORAGE_TEMP_LABELS: Record<StorageTemp, string> = { ambient: '常温', chilled: '冷蔵', frozen: '冷凍' };

export const UNIT_DIMENSIONS = ['weight', 'count', 'volume', 'package'] as const;
export type UnitDimension = (typeof UNIT_DIMENSIONS)[number];
export const UNIT_DIMENSION_LABELS: Record<UnitDimension, string> = { weight: '重量', count: '個数', volume: '容量', package: '包装' };

export const ALLERGEN_CATEGORIES = ['mandatory', 'recommended'] as const;
export const ALLERGEN_CATEGORY_LABELS = { mandatory: '表示義務', recommended: '推奨' } as const;

export const ITEM_ALLERGEN_SOURCES = ['material', 'manual', 'advisory'] as const;
export type ItemAllergenSource = (typeof ITEM_ALLERGEN_SOURCES)[number];
export const ITEM_ALLERGEN_SOURCE_LABELS: Record<ItemAllergenSource, string> = { material: '原材料として含有', manual: '手動の含有追加', advisory: '注意喚起' };

export const SHELF_LIFE_RULES = ['none', 'min_days', 'min_ratio'] as const;
export type ShelfLifeRule = (typeof SHELF_LIFE_RULES)[number];
export const SHELF_LIFE_RULE_LABELS: Record<ShelfLifeRule, string> = { none: 'なし', min_days: '最低残存日数', min_ratio: '最低残存率' };

export const CHANGEOVER_MODES = ['allergen_diff', 'always'] as const;
export const CHANGEOVER_MODE_LABELS = { allergen_diff: 'アレルゲン差分時のみ', always: '常に確認' } as const;

export const LOCATION_TYPES = ['material', 'product', 'shipping', 'quarantine'] as const;
export const LOCATION_TYPE_LABELS = { material: '原料', product: '製品', shipping: '出荷待ち', quarantine: '隔離' } as const;

export const BOM_STATUSES = ['draft', 'active', 'retired'] as const;
export type BomStatus = (typeof BOM_STATUSES)[number];
export const BOM_STATUS_LABELS: Record<BomStatus, string> = { draft: '下書き', active: '有効', retired: '廃止' };

export const IMPORT_TYPES = ['items', 'unit_conversions', 'boms', 'customers', 'suppliers', 'item_allergens', 'opening_stock'] as const;
export type ImportType = (typeof IMPORT_TYPES)[number];
export const IMPORT_TYPE_LABELS: Record<ImportType, string> = {
  items: '品目',
  unit_conversions: '単位換算',
  boms: '配合（版ヘッダ＋明細）',
  customers: '得意先',
  suppliers: '仕入先',
  item_allergens: '原材料アレルゲン',
  opening_stock: '期首在庫',
};
export const IMPORT_MODES = ['insert_only', 'upsert'] as const;
export type ImportMode = (typeof IMPORT_MODES)[number];
export const IMPORT_MODE_LABELS: Record<ImportMode, string> = { insert_only: '新規のみ', upsert: '新規＋更新' };

export const PRODUCTION_ORDER_STATUSES = ['planned', 'released', 'in_progress', 'completed', 'cancelled'] as const;

// ===== ステップ4：製造（T01〜T03） =====

/** T02 アレルゲン切替確認のチェックリスト（3.6）。OKで保存するには、すべてにチェックが要る */
export const CHANGEOVER_CHECKLIST = [
  { key: 'equipment_cleaned', label: '設備・器具の洗浄' },
  { key: 'tools_replaced', label: '器具・資材の交換' },
  { key: 'leftovers_removed', label: '残品・原材料の撤去' },
  { key: 'visual_check', label: '目視確認' },
] as const;
export const SWAB_TEST_LABELS = { not_done: '未実施', pass: '合格', fail: '不合格' } as const;

/** T03 の不良理由（選択式。1回の登録に1つ：3.6） */
export const DEFECT_REASONS = ['焼き色・加熱不良', '形崩れ・割れ', '重量不足・過多', '包装不良', '異物・汚れ', 'その他'] as const;

/** T03 提案外のロットを選ぶときの理由（選択式：D-05） */
export const OVERRIDE_REASONS = ['開封済みを先に使う', '現物の期限が先', '提案ロットが見つからない', '品質上の理由', 'その他'] as const;
