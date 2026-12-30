// 架空データの投入とリセット（設計書 5.1、D-23）。日付はデモ基準日 D からの相対日で作る。
// ステップ0・1の範囲：マスタ一式・利用者・原材料の在庫（入荷ロット）・設定。
// 製品ロット、過去の受注・製造実績・出荷、切替記録などの履歴はステップ7（5.1 の作り込み）で投入する。
import { sql, eq } from 'drizzle-orm';
import { addDays, deriveProductAllergens, toBaseQty, type ItemUnitCtx, type ConversionRow, type ItemAllergenSource } from '@koume/domain';
import type { Db, DbHandle } from './client';
import * as s from './schema';
import { setSetting } from './settings';
import { writeAudit } from './audit';
import { planHistory, seedHistory, type HistoryEnv } from './seed-history';

export interface SeedResult {
  baseDate: string;
  /** テスト上の別名 → ロットID（通しテストが実際のロット番号と照合する：5.1） */
  lotAliases: Record<string, number>;
}

const ymd = (d: string) => d.slice(2, 4) + d.slice(5, 7) + d.slice(8, 10);

/** 消費者庁「加工食品の食物アレルギー表示ハンドブック」令和8年4月版 p.9（2026-12-27 照合） */
export const ALLERGEN_SEED: { code: string; name: string; category: 'mandatory' | 'recommended' }[] = [
  { code: 'shrimp', name: 'えび', category: 'mandatory' }, { code: 'crab', name: 'かに', category: 'mandatory' },
  { code: 'walnut', name: 'くるみ', category: 'mandatory' }, { code: 'wheat', name: '小麦', category: 'mandatory' },
  { code: 'buckwheat', name: 'そば', category: 'mandatory' }, { code: 'egg', name: '卵', category: 'mandatory' },
  { code: 'milk', name: '乳', category: 'mandatory' }, { code: 'peanut', name: '落花生', category: 'mandatory' },
  { code: 'cashew', name: 'カシューナッツ', category: 'mandatory' },
  ...[
    ['almond', 'アーモンド'], ['abalone', 'あわび'], ['squid', 'いか'], ['salmon_roe', 'いくら'], ['orange', 'オレンジ'],
    ['kiwi', 'キウイフルーツ'], ['beef', '牛肉'], ['sesame', 'ごま'], ['salmon', 'さけ'], ['mackerel', 'さば'], ['soy', '大豆'], ['chicken', '鶏肉'],
    ['banana', 'バナナ'], ['pistachio', 'ピスタチオ'], ['pork', '豚肉'], ['macadamia', 'マカダミアナッツ'], ['peach', 'もも'], ['yam', 'やまいも'], ['apple', 'りんご'], ['gelatin', 'ゼラチン'],
  ].map(([code, name]) => ({ code: code!, name: name!, category: 'recommended' as const })),
];

export interface SeedOptions {
  /** 5.1 の過去履歴（製品ロット・製造実績・切替記録・出荷）を入れる。既定は false（テストの初期状態を変えない）。デモの起動・リセットでは true */
  history?: boolean;
}

export function seedDemo(db: Db, baseDate: string, opts: SeedOptions = {}): SeedResult {
  const D = baseDate;
  const rel = (n: number) => addDays(D, n);

  // ---- 設定 ----
  setSetting(db, 'business_date', D);
  setSetting(db, 'demo_base_date', D);
  setSetting(db, 'expiry_warning_days', 7);
  setSetting(db, 'variance_threshold_permille', 50);
  setSetting(db, 'allow_date_advance', true);

  // ---- 単位 ----
  const unitDefs = [
    ['g', 'g', 'weight'], ['kg', 'kg', 'weight'], ['pc', '個', 'count'], ['sheet', '枚', 'count'],
    ['box', '箱', 'package'], ['case', 'ケース', 'package'], ['bag', '袋', 'package'],
  ] as const;
  const U: Record<string, number> = {};
  for (const [code, name, dimension] of unitDefs) U[code] = db.insert(s.units).values({ code, name, dimension }).returning({ id: s.units.id }).get().id;

  // ---- 保管場所・ライン ----
  const loc = (code: string, name: string, location_type: 'material' | 'product' | 'shipping' | 'quarantine', storage_temp: 'ambient' | 'chilled' | 'frozen' = 'ambient') =>
    db.insert(s.locations).values({ code, name, location_type, storage_temp }).returning({ id: s.locations.id }).get().id;
  const L = {
    raw: loc('WH-RAW', '原料倉庫', 'material'),
    cold: loc('WH-COLD', '冷蔵庫', 'material', 'chilled'),
    prod: loc('WH-PRD', '製品倉庫', 'product'),
    ship: loc('WH-SHIP', '出荷待ち', 'shipping'),
    quar: loc('WH-QUA', '隔離棚', 'quarantine'),
  };
  const line = (code: string, name: string) =>
    db.insert(s.production_lines).values({ code, name, changeover_mode: 'allergen_diff', output_location_id: L.prod }).returning({ id: s.production_lines.id }).get().id;
  const LN = { l1: line('L1', '焼成ライン1'), l2: line('L2', '蒸しライン2'), l3: line('L3', '包装ライン3') };

  // ---- アレルゲン ----
  const A: Record<string, number> = {};
  ALLERGEN_SEED.forEach((a, i) => {
    A[a.code] = db.insert(s.allergens).values({ ...a, sort_order: i + 1 }).returning({ id: s.allergens.id }).get().id;
  });

  // ---- 利用者（8ロール。現場は2名） ----
  const userDefs: [string, string, 'admin' | 'office' | 'planner' | 'floor' | 'production_manager' | 'warehouse' | 'quality' | 'shipping'][] = [
    ['U01', '管理者 佐藤', 'admin'], ['U02', '事務 鈴木', 'office'], ['U03', '計画 田中', 'planner'],
    ['U04', '現場 高橋', 'floor'], ['U05', '現場 伊藤', 'floor'], ['U06', '製造責任者 渡辺', 'production_manager'],
    ['U07', '倉庫 山本', 'warehouse'], ['U08', '品質 中村', 'quality'], ['U09', '出荷 小林', 'shipping'],
  ];
  const US: Record<string, number> = {};
  for (const [code, name, role] of userDefs) US[code] = db.insert(s.users).values({ code, name, role }).returning({ id: s.users.id }).get().id;

  // ---- 品目 ----
  type ItemDef = {
    code: string; name: string; type: 'product' | 'intermediate' | 'material' | 'packaging'; isSet?: boolean; base: string; def?: string;
    expiry: 'best_before' | 'use_by' | 'none'; shelf?: number | null; prov?: number; temp?: 'ambient' | 'chilled' | 'frozen';
    loc?: number; line?: number; safety?: number; lotMin?: number; lotStep?: number; lead?: number;
  };
  const I: Record<string, number> = {};
  const EXPIRY_OF: Record<string, ItemDef['expiry']> = {}; // 品目コード → 期限種別（ロットに作成時の種別を保存する：D-39）
  const addItem = (d: ItemDef) => {
    EXPIRY_OF[d.code] = d.expiry;
    I[d.code] = db.insert(s.items).values({
      code: d.code, name: d.name, item_type: d.type, is_set: d.isSet ?? false, base_unit_id: U[d.base]!, default_unit_id: U[d.def ?? d.base]!,
      expiry_type: d.expiry, shelf_life_days: d.shelf ?? null, ...(d.prov === undefined ? {} : { provisional_shelf_life_days: d.prov }), storage_temp: d.temp ?? 'ambient',
      default_location_id: d.loc ?? null, default_line_id: d.line ?? null, safety_stock_qty: (d.safety ?? 0) * 1000,
      lot_size_min_qty: (d.lotMin ?? 0) * 1000, lot_size_step_qty: (d.lotStep ?? 0) * 1000, lead_days: d.lead ?? 0,
    }).returning({ id: s.items.id }).get().id;
  };
  addItem({ code: 'P001', name: '栗あんまんじゅう', type: 'product', base: 'pc', def: 'case', expiry: 'best_before', shelf: 20, loc: L.prod, line: LN.l1, lotMin: 48, lotStep: 48, lead: 2 });
  addItem({ code: 'P002', name: 'ミルクサブレ', type: 'product', base: 'sheet', def: 'case', expiry: 'best_before', shelf: 60, loc: L.prod, line: LN.l1, lotMin: 100, lotStep: 100, lead: 2 });
  addItem({ code: 'P003', name: '黒糖まんじゅう', type: 'product', base: 'pc', def: 'case', expiry: 'best_before', shelf: 15, loc: L.prod, line: LN.l2, lotMin: 48, lotStep: 48, lead: 2 });
  addItem({ code: 'S001', name: '銘菓詰め合わせ12個入', type: 'product', isSet: true, base: 'box', expiry: 'best_before', shelf: null, loc: L.prod, line: LN.l3, lotMin: 1, lotStep: 1, lead: 0 });
  addItem({ code: 'M001', name: '小麦粉', type: 'material', base: 'g', def: 'bag', expiry: 'best_before', prov: 180, loc: L.raw });
  addItem({ code: 'M002', name: '上白糖', type: 'material', base: 'g', def: 'bag', expiry: 'best_before', prov: 365, loc: L.raw });
  addItem({ code: 'M003', name: '黒糖', type: 'material', base: 'g', def: 'box', expiry: 'best_before', prov: 180, loc: L.raw });
  addItem({ code: 'M004', name: '鶏卵', type: 'material', base: 'g', def: 'g', expiry: 'use_by', prov: 14, temp: 'chilled', loc: L.cold });
  addItem({ code: 'M005', name: 'バター', type: 'material', base: 'g', def: 'pc', expiry: 'best_before', prov: 90, temp: 'chilled', loc: L.cold });
  addItem({ code: 'M006', name: '白あん', type: 'material', base: 'g', def: 'bag', expiry: 'best_before', prov: 90, loc: L.raw });
  addItem({ code: 'M007', name: '栗甘露煮', type: 'material', base: 'kg', def: 'box', expiry: 'best_before', prov: 120, loc: L.raw });
  addItem({ code: 'K001', name: '個包装フィルム', type: 'packaging', base: 'sheet', def: 'sheet', expiry: 'none', loc: L.raw });
  addItem({ code: 'K002', name: '化粧箱', type: 'packaging', base: 'sheet', def: 'sheet', expiry: 'none', loc: L.raw });
  addItem({ code: 'M008', name: '小豆あん', type: 'material', base: 'g', def: 'bag', expiry: 'best_before', prov: 90, loc: L.raw });
  addItem({ code: 'M009', name: 'もち粉', type: 'material', base: 'g', def: 'bag', expiry: 'best_before', prov: 365, loc: L.raw });
  // 会社の代表銘菓（2026-12-29 本人指示）。規格は公式掲載の入数（武者がえし4個入・誉の陣太鼓6個入）。賞味日数・ライン・配合は架空の設定
  addItem({ code: 'P004', name: '武者がえし', type: 'product', base: 'pc', def: 'box', expiry: 'best_before', shelf: 14, loc: L.prod, line: LN.l2, lotMin: 48, lotStep: 48, lead: 2 });
  addItem({ code: 'P005', name: '誉の陣太鼓', type: 'product', base: 'pc', def: 'box', expiry: 'best_before', shelf: 20, loc: L.prod, line: LN.l2, lotMin: 72, lotStep: 72, lead: 2 });
  // 公式オンラインショップ（kobai.jp）掲載商品（2026-12-29 本人指示）。商品名・掲載の入数と価格だけが公式掲載に基づく。
  // 賞味日数・ライン・ロットサイズ・リードタイム・配合・アレルゲンは、公式の情報ではなく「想定」の架空の設定（入数が掲載にないものも想定）
  addItem({ code: 'M010', name: '抹茶', type: 'material', base: 'g', def: 'bag', expiry: 'best_before', prov: 180, loc: L.raw });
  addItem({ code: 'M011', name: '粉寒天', type: 'material', base: 'g', def: 'bag', expiry: 'best_before', prov: 365, loc: L.raw });
  addItem({ code: 'P006', name: '特製陣太鼓', type: 'product', base: 'pc', def: 'box', expiry: 'best_before', shelf: 25, loc: L.prod, line: LN.l2, lotMin: 36, lotStep: 36, lead: 1 });
  addItem({ code: 'P007', name: '特製陣太鼓 抹茶', type: 'product', base: 'pc', def: 'box', expiry: 'best_before', shelf: 25, loc: L.prod, line: LN.l2, lotMin: 36, lotStep: 36, lead: 1 });
  addItem({ code: 'P008', name: 'ハッピー陣太鼓くまモン', type: 'product', base: 'pc', def: 'box', expiry: 'best_before', shelf: 25, loc: L.prod, line: LN.l2, lotMin: 36, lotStep: 36, lead: 1 });
  addItem({ code: 'P009', name: '肥後五十四万石', type: 'product', base: 'pc', def: 'box', expiry: 'best_before', shelf: 30, loc: L.prod, line: LN.l1, lotMin: 240, lotStep: 24, lead: 1 });
  addItem({ code: 'P010', name: 'あかねさす', type: 'product', base: 'pc', def: 'box', expiry: 'best_before', shelf: 30, loc: L.prod, line: LN.l1, lotMin: 180, lotStep: 18, lead: 1 });
  addItem({ code: 'P011', name: '本丸', type: 'product', base: 'pc', def: 'box', expiry: 'best_before', shelf: 25, loc: L.prod, line: LN.l1, lotMin: 72, lotStep: 72, lead: 1 });
  addItem({ code: 'P012', name: 'ザビエルの誉れ', type: 'product', base: 'pc', def: 'box', expiry: 'best_before', shelf: 45, loc: L.prod, line: LN.l1, lotMin: 160, lotStep: 16, lead: 1 });
  addItem({ code: 'P013', name: '加勢以多', type: 'product', base: 'sheet', def: 'box', expiry: 'best_before', shelf: 60, loc: L.prod, line: LN.l1, lotMin: 160, lotStep: 16, lead: 1 });
  addItem({ code: 'P014', name: '香梅のどら焼', type: 'product', base: 'pc', def: 'pc', expiry: 'best_before', shelf: 7, loc: L.prod, line: LN.l1, lotMin: 120, lotStep: 12, lead: 1 });
  addItem({ code: 'P015', name: '三面焼まるきんつば -肥後鍔-', type: 'product', base: 'pc', def: 'box', expiry: 'best_before', shelf: 21, loc: L.prod, line: LN.l1, lotMin: 72, lotStep: 72, lead: 1 });
  addItem({ code: 'S002', name: '肥後の旅 8個入', type: 'product', isSet: true, base: 'box', expiry: 'best_before', shelf: null, loc: L.prod, line: LN.l3, lotMin: 1, lotStep: 1, lead: 0 });
  addItem({ code: 'S003', name: '銘菓詰合せ 5種11個入', type: 'product', isSet: true, base: 'box', expiry: 'best_before', shelf: null, loc: L.prod, line: LN.l3, lotMin: 1, lotStep: 1, lead: 0 });

  // ---- 単位換算 ----
  const conv = (item: string | null, from: string, to: string, factor: number, approx = false) =>
    db.insert(s.unit_conversions).values({ item_id: item ? I[item]! : null, from_unit_id: U[from]!, to_unit_id: U[to]!, factor_milli: Math.round(factor * 1000), is_approximate: approx }).run();
  conv(null, 'kg', 'g', 1000);
  conv('P001', 'box', 'pc', 6); conv('P001', 'case', 'pc', 72);
  conv('P002', 'box', 'sheet', 10); conv('P002', 'case', 'sheet', 100);
  conv('P003', 'box', 'pc', 8); conv('P003', 'case', 'pc', 96);
  conv('M001', 'bag', 'g', 25000); conv('M002', 'bag', 'g', 30000); conv('M003', 'box', 'g', 20000);
  conv('M004', 'pc', 'g', 60, true); // 鶏卵 1個≒60g（概算：D-08）
  conv('M005', 'pc', 'g', 450); conv('M006', 'bag', 'g', 10000);
  conv('M007', 'box', 'kg', 10);
  conv('P004', 'box', 'pc', 4); conv('P004', 'case', 'pc', 48); // 武者がえし 4個入
  conv('P005', 'box', 'pc', 6); conv('P005', 'case', 'pc', 72); // 誉の陣太鼓 6個入
  conv('M008', 'bag', 'g', 10000); conv('M009', 'bag', 'g', 20000);
  // 公式オンラインショップ掲載商品の入数（掲載されている入数。掲載がないもの〔くまモン・本丸・どら焼の箱など〕は想定）。ケースの入数はすべて想定
  conv('M010', 'bag', 'g', 1000); conv('M011', 'bag', 'g', 1000);
  conv('P006', 'box', 'pc', 3); conv('P006', 'case', 'pc', 36);
  conv('P007', 'box', 'pc', 3); conv('P007', 'case', 'pc', 36);
  conv('P008', 'box', 'pc', 6); conv('P008', 'case', 'pc', 36); // くまモンの入数は想定
  conv('P009', 'box', 'pc', 24); conv('P009', 'case', 'pc', 144); // 24個入
  conv('P010', 'box', 'pc', 18); conv('P010', 'case', 'pc', 108); // 18個入
  conv('P011', 'box', 'pc', 6); conv('P011', 'case', 'pc', 72); // 本丸の入数は想定
  conv('P012', 'box', 'pc', 16); conv('P012', 'case', 'pc', 96); // 16個入
  conv('P013', 'box', 'sheet', 16); conv('P013', 'case', 'sheet', 96); // 16枚入
  conv('P014', 'box', 'pc', 6); conv('P014', 'case', 'pc', 48); // どら焼は個売り（箱・ケースは想定）
  conv('P015', 'box', 'pc', 6); conv('P015', 'case', 'pc', 72); // 6個入

  const convRows = (): ConversionRow[] =>
    db.select().from(s.unit_conversions).all().map((c) => ({ itemId: c.item_id, fromUnitId: c.from_unit_id, toUnitId: c.to_unit_id, factorMilli: c.factor_milli, isApproximate: c.is_approximate }));
  const itemRows = db.select().from(s.items).all();
  const unitRows = db.select().from(s.units).all();
  const ctxOf = (code: string): ItemUnitCtx => {
    const it = itemRows.find((x) => x.code === code)!;
    return { itemId: it.id, baseUnitId: it.base_unit_id, baseIsCount: unitRows.find((u) => u.id === it.base_unit_id)!.dimension === 'count', conversions: convRows() };
  };
  const qtyOf = (item: string, value: string, unit: string) => toBaseQty(value, U[unit]!, ctxOf(item), { purpose: 'entry', integerOnly: false });

  // ---- 品目アレルゲン ----
  const ia = (item: string, allergen: string, source: 'material' | 'manual' | 'advisory') =>
    db.insert(s.item_allergens).values({ item_id: I[item]!, allergen_id: A[allergen]!, source }).run();
  ia('M001', 'wheat', 'material'); ia('M004', 'egg', 'material'); ia('M005', 'milk', 'material');
  ia('P001', 'milk', 'advisory'); // 焼成ライン1でサブレ（乳）と同一ライン使用：注意喚起（表示用。切替判定には使わない：D-12）

  // ---- 配合 ----
  const addBom = (product: string, no: number, from: string, to: string | null, baseOut: number, outUnit: string, lines: [string, string, string][], reason: string) => {
    const bv = db.insert(s.bom_versions).values({
      product_item_id: I[product]!, version_no: no, status: 'active', effective_from: from, effective_to: to,
      base_output_qty: qtyOf(product, String(baseOut), outUnit).qty, change_reason: reason,
      approved_by: US.U06!, approved_at: `${D}T08:00:00+09:00`,
    }).returning({ id: s.bom_versions.id }).get().id;
    lines.forEach(([item, value, unit], i) => {
      db.insert(s.bom_lines).values({
        bom_version_id: bv, seq: i + 1, component_item_id: I[item]!, qty: qtyOf(item, value, unit).qty,
        input_qty: Math.round(Number(value) * 1000), input_unit_id: U[unit]!,
      }).run();
    });
    return bv;
  };
  addBom('P001', 1, rel(-30), rel(-2), 600, 'pc', [['M001', '30', 'kg'], ['M002', '3', 'kg'], ['M006', '40', 'kg'], ['M007', '9', 'kg'], ['M004', '6', 'kg'], ['K001', '600', 'sheet']], '初版');
  addBom('P001', 2, rel(-1), null, 600, 'pc', [['M001', '30', 'kg'], ['M002', '2.7', 'kg'], ['M006', '40', 'kg'], ['M007', '9', 'kg'], ['M004', '6', 'kg'], ['K001', '600', 'sheet']], '上白糖を 3.000kg → 2.700kg に減量（賞味日数は同じ）');
  addBom('P002', 1, rel(-60), null, 1000, 'sheet', [['M001', '20', 'kg'], ['M002', '6', 'kg'], ['M004', '3', 'kg'], ['M005', '12', 'pc'], ['K001', '1000', 'sheet']], '初版');
  addBom('P003', 1, rel(-60), null, 600, 'pc', [['M001', '30', 'kg'], ['M003', '8', 'kg'], ['M006', '40', 'kg'], ['K001', '600', 'sheet']], '初版');
  addBom('S001', 1, rel(-30), null, 1, 'box', [['P001', '6', 'pc'], ['P003', '6', 'pc'], ['K002', '1', 'sheet']], '初版（栗あんまんじゅう6個＋黒糖まんじゅう6個＋化粧箱1枚）');
  // 武者がえし（4個入）：小麦・卵を含む焼き菓子（架空の配合）
  addBom('P004', 1, rel(-60), null, 480, 'pc', [['M001', '24', 'kg'], ['M002', '3', 'kg'], ['M006', '36', 'kg'], ['M004', '6', 'kg'], ['K001', '480', 'sheet'], ['K002', '120', 'sheet']], '初版（4個入の化粧箱＝4個あたり1枚）');
  // 誉の陣太鼓（6個入）：小豆あんともち粉の菓子（架空の配合。アレルゲンの含有なし）
  addBom('P005', 1, rel(-60), null, 600, 'pc', [['M008', '60', 'kg'], ['M009', '12', 'kg'], ['M002', '9', 'kg'], ['K001', '600', 'sheet'], ['K002', '100', 'sheet']], '初版（6個入の化粧箱＝6個あたり1枚）');
  // 公式オンラインショップ掲載商品の配合：すべて架空（想定）の配合。アレルゲンは配合の原材料から導かれる
  addBom('P006', 1, rel(-60), null, 300, 'pc', [['M008', '36', 'kg'], ['M009', '7', 'kg'], ['M002', '6', 'kg'], ['K001', '300', 'sheet'], ['K002', '100', 'sheet']], '初版（想定。3個入の化粧箱＝3個あたり1枚）');
  addBom('P007', 1, rel(-60), null, 300, 'pc', [['M008', '36', 'kg'], ['M009', '7', 'kg'], ['M002', '6', 'kg'], ['M010', '0.5', 'kg'], ['K001', '300', 'sheet'], ['K002', '100', 'sheet']], '初版（想定。抹茶入り）');
  addBom('P008', 1, rel(-60), null, 180, 'pc', [['M008', '18', 'kg'], ['M009', '3.6', 'kg'], ['M002', '3', 'kg'], ['K001', '180', 'sheet'], ['K002', '30', 'sheet']], '初版（想定。6個入の化粧箱＝6個あたり1枚）');
  addBom('P009', 1, rel(-60), null, 480, 'pc', [['M001', '24', 'kg'], ['M002', '4', 'kg'], ['M006', '30', 'kg'], ['M004', '5', 'kg'], ['K001', '480', 'sheet'], ['K002', '20', 'sheet']], '初版（想定。24個入の化粧箱＝24個あたり1枚）');
  addBom('P010', 1, rel(-60), null, 360, 'pc', [['M001', '18', 'kg'], ['M002', '3.6', 'kg'], ['M008', '28', 'kg'], ['M004', '4', 'kg'], ['K001', '360', 'sheet'], ['K002', '20', 'sheet']], '初版（想定。18個入の化粧箱＝18個あたり1枚）');
  addBom('P011', 1, rel(-60), null, 288, 'pc', [['M001', '14.4', 'kg'], ['M002', '3', 'kg'], ['M006', '20', 'kg'], ['M007', '3', 'kg'], ['M004', '3', 'kg'], ['K001', '288', 'sheet'], ['K002', '48', 'sheet']], '初版（想定。6個入の化粧箱＝6個あたり1枚）');
  addBom('P012', 1, rel(-60), null, 320, 'pc', [['M001', '12', 'kg'], ['M002', '5', 'kg'], ['M005', '10', 'pc'], ['M004', '4', 'kg'], ['K001', '320', 'sheet'], ['K002', '20', 'sheet']], '初版（想定。16個入の化粧箱＝16個あたり1枚）');
  addBom('P013', 1, rel(-60), null, 640, 'sheet', [['M001', '16', 'kg'], ['M002', '6', 'kg'], ['M005', '14', 'pc'], ['M004', '3', 'kg'], ['K001', '640', 'sheet'], ['K002', '40', 'sheet']], '初版（想定。16枚入の化粧箱＝16枚あたり1枚）');
  addBom('P014', 1, rel(-60), null, 600, 'pc', [['M001', '24', 'kg'], ['M002', '9', 'kg'], ['M004', '6', 'kg'], ['M008', '45', 'kg'], ['K001', '600', 'sheet']], '初版（想定。個売りのため化粧箱なし）');
  addBom('P015', 1, rel(-60), null, 360, 'pc', [['M008', '54', 'kg'], ['M002', '6', 'kg'], ['M011', '0.6', 'kg'], ['M001', '3', 'kg'], ['M004', '1', 'kg'], ['K001', '360', 'sheet'], ['K002', '60', 'sheet']], '初版（想定。衣に小麦粉と卵を使う設定。6個入の化粧箱＝6個あたり1枚）');
  addBom('S002', 1, rel(-30), null, 1, 'box', [['P005', '4', 'pc'], ['P004', '4', 'pc'], ['K002', '1', 'sheet']], '初版（誉の陣太鼓4個＋武者がえし4個＋化粧箱1枚）');
  addBom('S003', 1, rel(-30), null, 1, 'box', [['P005', '3', 'pc'], ['P004', '2', 'pc'], ['P009', '2', 'pc'], ['P011', '2', 'pc'], ['P010', '2', 'pc'], ['K002', '1', 'sheet']], '初版（想定の構成：誉の陣太鼓3・武者がえし2・肥後五十四万石2・本丸2・あかねさす2＝5種11個＋化粧箱1枚）');

  // ---- 得意先・仕入先 ----
  const cust = (code: string, name: string, type: string, rule: 'none' | 'min_days' | 'min_ratio', days: number | null, num: number | null, den: number | null, unit: string) =>
    db.insert(s.customers).values({
      code, name, customer_type: type, shelf_life_rule: rule, shelf_life_min_days: days, shelf_life_min_ratio_num: num, shelf_life_min_ratio_den: den,
      default_order_unit_id: U[unit]!, address: '（架空）', phone: '000-0000-0000',
    }).run();
  cust('C001', '架空の土産卸A社', '卸', 'min_ratio', null, 2, 3, 'case');
  cust('C002', '架空の空港売店B社', '小売', 'min_days', 10, null, null, 'box');
  cust('C003', '直営店', '直営店', 'none', null, null, null, 'box');
  const sup = (code: string, name: string) => db.insert(s.suppliers).values({ code, name, phone: '000-0000-0000' }).returning({ id: s.suppliers.id }).get().id;
  const SP = { flour: sup('V001', '架空製粉'), sugar: sup('V002', '架空糖業'), egg: sup('V003', '架空養鶏'), misc: sup('V004', '架空食品卸') };

  // ---- 原材料の在庫（入荷ロット：5.1）。製品ロットはステップ7で投入 ----
  const lotAliases: Record<string, number> = {};
  const seqByDay = new Map<string, number>();
  const bonus = (receivedOn: string) => { const n = (seqByDay.get(receivedOn) ?? 0) + 1; seqByDay.set(receivedOn, n); return n; };
  const allergensOf = (item: string): number[] => {
    const own = db.select().from(s.item_allergens).where(eq(s.item_allergens.item_id, I[item]!)).all();
    return own.filter((x) => x.source !== 'advisory').map((x) => x.allergen_id).sort((a, b) => a - b);
  };
  // 履歴（5.1）を入れるとき、現在庫のロットは「残す量＋履歴で使った量」を入荷する（残る量は5.1のとおり）
  const histEnv: HistoryEnv | null = opts.history ? {
    db, D, I, U, prodLocation: L.prod, users: US, line: { L1: { id: LN.l1, code: 'L1' }, L2: { id: LN.l2, code: 'L2' }, L3: { id: LN.l3, code: 'L3' } },
    customers: Object.fromEntries(db.select().from(s.customers).all().map((c) => [c.code, c.id])),
  } : null;
  const histPlan = histEnv ? planHistory(histEnv) : null;
  const receive = (alias: string | null, item: string, supplier: number, receivedOn: string, expiry: string | null, value: string, unit: string, location: number, confirmed = true, extraMilli = 0) => {
    const q = (Number(value) === 0 ? 0 : qtyOf(item, value, unit).qty) + extraMilli;
    const n = bonus(receivedOn);
    const lotNo = `M${ymd(receivedOn)}-${String(n).padStart(3, '0')}`;
    // 履歴の使用量を上乗せしたときは、入力の単位を基準単位にして数量と合わせる
    const inputQty = extraMilli > 0 ? q : Math.round(Number(value) * 1000);
    const inputUnit = extraMilli > 0 ? itemRows.find((x) => x.code === item)!.base_unit_id : U[unit]!;
    const rc = db.insert(s.material_receipts).values({
      receipt_no: `R${ymd(receivedOn)}-${String(n).padStart(3, '0')}`, received_on: receivedOn, supplier_id: supplier, item_id: I[item]!, qty: q,
      input_qty: inputQty, input_unit_id: inputUnit, location_id: location, received_by: US.U07!,
    }).returning({ id: s.material_receipts.id }).get().id;
    const lot = db.insert(s.lots).values({
      lot_no: lotNo, item_id: I[item]!, origin: 'received', material_receipt_id: rc, supplier_id: supplier, supplier_lot_no: `SL-${lotNo}`,
      made_on: receivedOn, expiry_type: EXPIRY_OF[item]!, expiry_date: expiry, usable_from: receivedOn, expiry_confirmed: confirmed,
      expiry_basis: confirmed ? '外装表示' : '暫定（入荷日＋暫定日数）', allergen_ids: allergensOf(item), allergens_confirmed: true, // 品目マスタの含有を写した確定値（D-12・D-36。既定値には頼らない）
    }).returning({ id: s.lots.id }).get().id;
    db.insert(s.inventory_balances).values({ lot_id: lot, location_id: location, qty: q }).run();
    db.insert(s.inventory_transactions).values({
      occurred_at: `${receivedOn}T08:30:00+09:00`, tx_type: 'receive', lot_id: lot, location_id: location, qty: q,
      ref_type: 'material_receipts', ref_id: rc, input_qty: inputQty, input_unit_id: inputUnit, user_id: US.U07!,
    }).run();
    if (alias) lotAliases[alias] = lot;
    return lot;
  };
  const extraOf = (key: string) => histPlan?.extra.get(key) ?? 0;
  receive('E1', 'M004', SP.egg, rel(-5), rel(9), '4', 'kg', L.cold, true, extraOf('E1'));
  receive('E2', 'M004', SP.egg, rel(-1), rel(16), '10', 'kg', L.cold, true, extraOf('E2'));
  receive('C1', 'M007', SP.misc, rel(-6), rel(60), '5', 'kg', L.raw, true, extraOf('C1'));
  receive('CUR:M001', 'M001', SP.flour, rel(-10), rel(170), '10', 'bag', L.raw, true, extraOf('CUR:M001'));
  receive('CUR:M002', 'M002', SP.sugar, rel(-10), rel(300), '5', 'bag', L.raw, true, extraOf('CUR:M002'));
  receive('CUR:M003', 'M003', SP.sugar, rel(-10), rel(150), '4', 'box', L.raw, true, extraOf('CUR:M003'));
  receive('KURO_UNCONFIRMED', 'M003', SP.sugar, rel(-1), rel(179), '2', 'box', L.raw, false); // 期限未確認（暫定期限）：S02の表示用
  receive('CUR:M005', 'M005', SP.misc, rel(-4), rel(60), '30', 'pc', L.cold, true, extraOf('CUR:M005'));
  receive('CUR:M006', 'M006', SP.misc, rel(-8), rel(80), '12', 'bag', L.raw, true, extraOf('CUR:M006'));
  receive('CUR:K001', 'K001', SP.misc, rel(-20), null, '5000', 'sheet', L.raw, true, extraOf('CUR:K001'));
  receive('CUR:K002', 'K002', SP.misc, rel(-20), null, '500', 'sheet', L.raw, true, extraOf('CUR:K002'));
  receive('CUR:M008', 'M008', SP.misc, rel(-8), rel(80), '12', 'bag', L.raw, true, extraOf('CUR:M008'));
  receive('CUR:M009', 'M009', SP.flour, rel(-10), rel(355), '8', 'bag', L.raw, true, extraOf('CUR:M009'));
  receive('CUR:M010', 'M010', SP.misc, rel(-10), rel(170), '3', 'bag', L.raw, true, extraOf('CUR:M010'));
  receive('CUR:M011', 'M011', SP.misc, rel(-10), rel(355), '2', 'bag', L.raw, true, extraOf('CUR:M011'));

  // ---- 過去の履歴（5.1：製品ロット・製造実績・切替記録・出荷。テストの初期状態を変えないため、opts.history のときだけ） ----
  if (histEnv && histPlan) {
    seedHistory(histEnv, histPlan, (alias, item, receivedOn, expiry, value, unit, extraMilli) => {
      const supplier = item === 'M004' ? SP.egg : item === 'M001' ? SP.flour : item === 'M002' || item === 'M003' ? SP.sugar : SP.misc;
      const location = item === 'M004' || item === 'M005' ? L.cold : L.raw;
      return receive(alias, item, supplier, receivedOn, expiry, value, unit, location, true, extraMilli ?? 0);
    }, lotAliases);
  }

  // ---- 操作ログ ----
  writeAudit(db, { user_id: US.U01!, action: 'demo_reset', entity: 'app_settings', reason: `デモデータを投入しました（基準日 ${D}）`, after: { business_date: D } });

  return { baseDate: D, lotAliases };
}

/** 全テーブルを空にして seedDemo を実行する（1トランザクション。失敗すれば元のまま） */
export function resetDemo(handle: DbHandle, baseDate: string, opts?: SeedOptions): SeedResult {
  const o = opts ?? { history: handle.demoHistory === true };
  const { db, sqlite } = handle;
  return db.transaction((tx) => {
    // 製造実績と切替確認は相互参照するため、全件リセット時だけ実績側の任意参照を先に外す。
    tx.update(s.production_results).set({ changeover_check_id: null }).where(sql`${s.production_results.changeover_check_id} IS NOT NULL`).run();
    for (const t of s.ALL_TABLES_DELETE_ORDER) tx.delete(t).run();
    sqlite.prepare("DELETE FROM sqlite_sequence").run();
    return seedDemo(tx as unknown as Db, baseDate, o);
  });
}

export { deriveProductAllergens };
export type { ItemAllergenSource };
