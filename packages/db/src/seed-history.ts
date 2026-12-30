// デモ用の過去履歴（設計書 5.1「在庫・履歴」、ステップ7）。製品ロット・製造実績・切替記録・受注と出荷を、D からの相対日で作る。
// 業務ルールは持たない：判定は domain の関数（computeProductLot・bomLineNeed など）を使い、画面・APIが見る表（lots・production_results・
// production_consumptions・changeover_checks・shipments ほか）へ、実際の操作で作られる形と同じ値を直接書く。
// 数量は基準単位の1/1000（D-09）。履歴は在庫の受払（inventory_transactions）を必ず伴い、残高は受払と一緒に更新する（D-01）。
import { and, eq } from 'drizzle-orm';
import { addDays, bomLineNeed, computeProductLot, productLotNo, nextProductSeq, yymmdd } from '@koume/domain';
import type { Db } from './client';
import * as s from './schema';
import { postStockTx } from './stock';

export interface HistoryEnv {
  db: Db;
  D: string;
  I: Record<string, number>;
  U: Record<string, number>;
  /** 保管場所（製品倉庫 prod） */
  prodLocation: number;
  line: Record<'L1' | 'L2' | 'L3', { id: number; code: string }>;
  users: Record<string, number>;
  customers: Record<string, number>;
}

/** 受入ロットを作る関数（seed.ts の receive）。extraMilli は履歴で使う分の上乗せ（基準単位の1/1000） */
export type ReceiveFn = (alias: string | null, item: string, receivedOn: string, expiry: string | null, value: string, unit: string, extraMilli?: number) => number;

type RunKey = `R${number}`;

interface Run {
  key: RunKey;
  item: string;
  day: number;
  line: 'L1' | 'L2' | 'L3';
  /** 計画数量・良品・不良（製品の基準単位の個数。詰め合わせは箱数） */
  planned: number;
  good: number;
  defect: number;
  defectReason?: string;
  /** 計画時間・実作業時間（分） */
  minutes: [number, number];
  startHour: number;
  /** 原材料の使用ロット：false なら「以前の入荷ロット」（残0）、true なら現在庫のロット */
  current: boolean;
  egg?: 'OLD' | 'E1' | 'E2';
  chestnut?: 'OLD' | 'C1';
  /** 使い方の割合（‰）。既定は 1000＝標準どおり */
  mult?: Record<string, number>;
  /** 詰め合わせの構成品：構成品コード → その製品ロットを作った製造キー（既定は R9 向けの P001→R7・P003→R8） */
  from?: Record<string, RunKey>;
}

/**
 * 5.1 の履歴。数字の根拠：
 * - E1：D−5入荷。サブレ R6（D−4）300枚 → B社へ。栗あんまんじゅう R7＝L前（D−3）240個 → 120個を詰め合わせ R9（D−1）に使い、残120個
 * - L旧＝R4（D−8、第1版）240個のうち180個を出荷、残60個。期限 D+12
 * - サブレ R10（D−1、E2）300枚は残る。焼成ライン1で最後に登録された製品ロット
 * - R11・R12（会社の代表銘菓：武者がえし・誉の陣太鼓）は蒸しライン2。R11 の鶏卵は使い切った以前の入荷ロット（E1・E2 の追跡を変えない）。
 *   R12 は R11（小麦・卵）の直後に含有のない陣太鼓を作るため、切替確認（小麦・卵の除去）が1件できる
 * - バターを +8% 使った指示は R6（差異分析の表示用）。良品率のばらつきは R1〜R5 で作る
 */
const RUNS: Run[] = [
  { key: 'R1', item: 'P001', day: -13, line: 'L1', planned: 600, good: 588, defect: 12, defectReason: '焼き色・加熱不良', minutes: [120, 126], startHour: 8, current: false, egg: 'OLD', chestnut: 'OLD', mult: { M002: 1020 } },
  { key: 'R2', item: 'P002', day: -11, line: 'L1', planned: 500, good: 485, defect: 15, defectReason: '形崩れ・割れ', minutes: [90, 88], startHour: 8, current: false, egg: 'OLD', mult: { M001: 1010 } },
  { key: 'R3', item: 'P003', day: -10, line: 'L2', planned: 480, good: 450, defect: 30, defectReason: '形崩れ・割れ', minutes: [100, 118], startHour: 9, current: false, mult: { M003: 1030 } },
  { key: 'R4', item: 'P001', day: -8, line: 'L1', planned: 240, good: 240, defect: 0, minutes: [60, 58], startHour: 9, current: false, egg: 'OLD', chestnut: 'OLD' },
  { key: 'R5', item: 'P002', day: -6, line: 'L1', planned: 400, good: 392, defect: 8, defectReason: '包装不良', minutes: [75, 79], startHour: 8, current: false, egg: 'OLD', mult: { M002: 990 } },
  { key: 'R6', item: 'P002', day: -4, line: 'L1', planned: 300, good: 300, defect: 0, minutes: [60, 61], startHour: 8, current: true, egg: 'E1', mult: { M005: 1080 } },
  { key: 'R7', item: 'P001', day: -3, line: 'L1', planned: 240, good: 240, defect: 0, minutes: [60, 62], startHour: 9, current: true, egg: 'E1', chestnut: 'C1' },
  { key: 'R8', item: 'P003', day: -3, line: 'L2', planned: 240, good: 240, defect: 0, minutes: [50, 50], startHour: 9, current: true },
  // 公式オンラインショップ掲載商品の製造（2026-12-29。数量・時間は想定）。焼成ライン1：D−2。乳を含む2品を最後にして、切替確認が増えないようにしてある
  { key: 'R13', item: 'P009', day: -2, line: 'L1', planned: 480, good: 474, defect: 6, defectReason: '焼き色', minutes: [80, 82], startHour: 5, current: true, egg: 'OLD' },
  { key: 'R14', item: 'P010', day: -2, line: 'L1', planned: 360, good: 354, defect: 6, defectReason: '形崩れ', minutes: [70, 72], startHour: 7, current: true, egg: 'OLD' },
  { key: 'R15', item: 'P011', day: -2, line: 'L1', planned: 288, good: 288, defect: 0, minutes: [60, 60], startHour: 9, current: true, egg: 'OLD', chestnut: 'OLD' },
  { key: 'R16', item: 'P014', day: -2, line: 'L1', planned: 600, good: 588, defect: 12, defectReason: '焼き色・形崩れ', minutes: [90, 92], startHour: 11, current: true, egg: 'OLD' },
  { key: 'R17', item: 'P015', day: -2, line: 'L1', planned: 360, good: 360, defect: 0, minutes: [75, 75], startHour: 13, current: true, egg: 'OLD' },
  { key: 'R18', item: 'P012', day: -2, line: 'L1', planned: 320, good: 320, defect: 0, minutes: [70, 71], startHour: 15, current: true, egg: 'OLD' },
  { key: 'R19', item: 'P013', day: -2, line: 'L1', planned: 640, good: 640, defect: 0, minutes: [80, 80], startHour: 17, current: true, egg: 'OLD' },
  { key: 'R11', item: 'P004', day: -2, line: 'L2', planned: 480, good: 468, defect: 12, defectReason: '焼き色・形崩れ', minutes: [70, 72], startHour: 9, current: true, egg: 'OLD' },
  { key: 'R12', item: 'P005', day: -1, line: 'L2', planned: 300, good: 294, defect: 6, defectReason: '包装不良', minutes: [80, 84], startHour: 9, current: true },
  // 詰め合わせ（包装ライン3）：R12 の後・R9 の前（R9 の切替確認の有無を変えないよう、含有は小麦・卵のまま）
  { key: 'R23', item: 'S002', day: -1, line: 'L3', planned: 16, good: 16, defect: 0, minutes: [40, 40], startHour: 11, current: true, from: { P005: 'R12', P004: 'R11' } },
  { key: 'R24', item: 'S003', day: -1, line: 'L3', planned: 10, good: 10, defect: 0, minutes: [40, 41], startHour: 12, current: true, from: { P005: 'R12', P004: 'R11', P009: 'R13', P011: 'R15', P010: 'R14' } },
  { key: 'R9', item: 'S001', day: -1, line: 'L3', planned: 20, good: 20, defect: 0, minutes: [40, 42], startHour: 13, current: true },
  { key: 'R10', item: 'P002', day: -1, line: 'L1', planned: 300, good: 300, defect: 0, minutes: [60, 60], startHour: 9, current: true, egg: 'E2' },
  // 蒸しライン2：R12（含有なし）の後に、含有のない3品（切替確認は増えない）
  { key: 'R20', item: 'P006', day: -1, line: 'L2', planned: 300, good: 297, defect: 3, defectReason: '包装不良', minutes: [55, 56], startHour: 11, current: true },
  { key: 'R21', item: 'P007', day: -1, line: 'L2', planned: 300, good: 300, defect: 0, minutes: [55, 56], startHour: 12, current: true },
  { key: 'R22', item: 'P008', day: -1, line: 'L2', planned: 180, good: 174, defect: 6, defectReason: '形崩れ', minutes: [58, 58], startHour: 13, current: true },
];

/** 出荷（受注 → 出荷伝票 → 明細）：どの製造ロットを誰へ何個 */
/** qty は基準単位（個・枚・箱）。box を付けた行は「1箱あたりの個数」で箱の数量・参考単価（円／箱）で受注に残す（4個入・6個入など）。box なしは基準単位のまま（どら焼は円／個、詰め合わせは円／箱） */
const SHIPS: { day: number; customer: 'C001' | 'C002' | 'C003'; run: RunKey; qty: number; box?: number; price?: number }[] = [
  { day: -11, customer: 'C001', run: 'R1', qty: 288 },
  { day: -10, customer: 'C003', run: 'R1', qty: 300 },
  { day: -9, customer: 'C002', run: 'R2', qty: 485 },
  { day: -8, customer: 'C001', run: 'R3', qty: 360 },
  { day: -7, customer: 'C003', run: 'R3', qty: 90 },
  { day: -6, customer: 'C003', run: 'R4', qty: 180 },
  { day: -3, customer: 'C002', run: 'R5', qty: 392 },
  { day: -2, customer: 'C002', run: 'R6', qty: 300 },
  { day: -1, customer: 'C003', run: 'R9', qty: 20 },
  { day: -1, customer: 'C001', run: 'R11', qty: 192, box: 4, price: 951 },
  { day: -1, customer: 'C003', run: 'R11', qty: 96, box: 4, price: 951 },
  { day: -1, customer: 'C003', run: 'R12', qty: 120, box: 6, price: 1534 },
  { day: -1, customer: 'C002', run: 'R12', qty: 60, box: 6, price: 1534 },
  // 公式オンラインショップ掲載商品の出荷（想定の数量。参考単価は公式掲載価格。掲載価格が分からない商品は単価なし）
  { day: -1, customer: 'C001', run: 'R13', qty: 120, box: 24 },
  { day: -1, customer: 'C002', run: 'R14', qty: 72, box: 18 },
  { day: -1, customer: 'C003', run: 'R15', qty: 48, box: 6 },
  { day: -1, customer: 'C003', run: 'R16', qty: 240, price: 216 },
  { day: -1, customer: 'C002', run: 'R16', qty: 120, price: 216 },
  { day: -1, customer: 'C001', run: 'R17', qty: 120, box: 6, price: 692 },
  { day: -1, customer: 'C003', run: 'R18', qty: 96, box: 16 },
  { day: -1, customer: 'C002', run: 'R19', qty: 192, box: 16 },
  { day: -1, customer: 'C003', run: 'R20', qty: 90, box: 3, price: 908 },
  { day: -1, customer: 'C002', run: 'R21', qty: 60, box: 3, price: 1070 },
  { day: -1, customer: 'C003', run: 'R22', qty: 60, box: 6, price: 1502 },
  { day: -1, customer: 'C003', run: 'R23', qty: 8, price: 1653 },
  { day: -1, customer: 'C002', run: 'R24', qty: 5, price: 1966 },
];

const MATERIALS = ['M001', 'M002', 'M003', 'M004', 'M005', 'M006', 'M007', 'K001', 'K002'] as const;
/** 以前の入荷ロットの期限（入荷日 D−14 からの日数。暫定日数に合わせる） */
const OLD_SHELF: Record<string, number | null> = { M001: 180, M002: 365, M003: 180, M004: 14, M005: 90, M006: 90, M007: 120, K001: null, K002: null };
const OLD_UNIT: Record<string, string> = { M001: 'bag', M002: 'bag', M003: 'box', M004: 'kg', M005: 'pc', M006: 'bag', M007: 'box', K001: 'sheet', K002: 'sheet' };

interface PlannedLine { runKey: RunKey; bomLineId: number; component: string; componentType: string; lotKey: string; qty: number }
export interface HistoryPlan {
  lines: PlannedLine[];
  /** 受入ロットの別名（lotKey）ごとに、履歴で使う量（基準単位の1/1000）。現在庫のロットはこの分だけ入荷を増やす */
  extra: Map<string, number>;
}

const lotKeyOf = (run: Run, component: string): string => {
  const src = run.from?.[component];
  if (src) return `RUN:${src}`;
  if (component === 'P001' || component === 'P003') return component === 'P001' ? 'RUN:R7' : 'RUN:R8';
  if (component === 'M004') return run.egg === 'E1' ? 'E1' : run.egg === 'E2' ? 'E2' : 'OLD:M004';
  if (component === 'M007') return run.chestnut === 'C1' ? 'C1' : 'OLD:M007';
  return `${run.current ? 'CUR' : 'OLD'}:${component}`;
};

function versionFor(db: Db, itemId: number, date: string) {
  const vs = db.select().from(s.bom_versions).where(eq(s.bom_versions.product_item_id, itemId)).all();
  const v = vs.find((x) => x.status === 'active' && x.effective_from !== null && x.effective_from <= date && (x.effective_to === null || date <= x.effective_to));
  if (!v) throw new Error(`履歴の製造日 ${date} に有効な配合がありません（品目 ${itemId}）`);
  return v;
}

/** 受入より先に呼ぶ：履歴が使う原材料の量を数える（現在庫のロットは、残す量に加えてこの分を入荷する） */
export function planHistory(env: HistoryEnv): HistoryPlan {
  const { db, D } = env;
  const lines: PlannedLine[] = [];
  const extra = new Map<string, number>();
  for (const run of RUNS) {
    const ver = versionFor(db, env.I[run.item]!, addDays(D, run.day));
    const made = (run.good + run.defect) * 1000;
    const bl = db.select().from(s.bom_lines).where(eq(s.bom_lines.bom_version_id, ver.id)).all();
    for (const l of bl) {
      const comp = db.select().from(s.items).where(eq(s.items.id, l.component_item_id)).get()!;
      const std = bomLineNeed(made, { componentItemId: l.component_item_id, qty: l.qty, lossRatePermille: l.loss_rate_permille }, ver.base_output_qty, comp.item_type);
      const mult = run.mult?.[comp.code] ?? 1000;
      const qty = Math.round((std * mult) / 1000);
      const lotKey = lotKeyOf(run, comp.code);
      lines.push({ runKey: run.key, bomLineId: l.id, component: comp.code, componentType: comp.item_type, lotKey, qty });
      if (!lotKey.startsWith('RUN:')) extra.set(lotKey, (extra.get(lotKey) ?? 0) + qty);
    }
  }
  return { lines, extra };
}

/** 受入より後に呼ぶ：以前の入荷ロット（残0）を作り、製造・切替記録・出荷を時系列で投入する */
export function seedHistory(env: HistoryEnv, plan: HistoryPlan, receive: ReceiveFn, lotAliases: Record<string, number>): void {
  const { db, D } = env;
  const rel = (n: number) => addDays(D, n);
  const itemOf = (code: string) => db.select().from(s.items).where(eq(s.items.id, env.I[code]!)).get()!;

  // 以前の入荷ロット（履歴の製造でちょうど使い切る）。鶏卵だけ期限を D にする（入荷 D−14＋14日）
  for (const m of MATERIALS) {
    const need = plan.extra.get(`OLD:${m}`) ?? 0;
    if (need <= 0) continue;
    const shelf = OLD_SHELF[m];
    const id = receive(`OLD:${m}`, m, rel(-14), shelf === null ? null : rel(-14 + shelf), '0', OLD_UNIT[m]!, need);
    lotAliases[`OLD:${m}`] = id;
  }

  const soCount = new Map<string, number>();
  const shCount = new Map<string, number>();
  const lotOfRun = new Map<RunKey, number>();
  const resultOfRun = new Map<RunKey, number>();
  const orderOfRun = new Map<RunKey, number>();
  const T = (date: string, hour: number, minute = 0, addMin = 0) => {
    const total = hour * 60 + minute + addMin;
    return `${date}T${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}:00+09:00`;
  };

  const lastResultOnLine = new Map<string, number>();
  const lastAllergens = new Map<string, number[]>();
  const chkBase = { checklist: { equipment_cleaned: true, tools_replaced: true, leftovers_removed: true, visual_check: true } };

  for (const run of RUNS) {
    const date = rel(run.day);
    const item = itemOf(run.item);
    const ver = versionFor(db, item.id, date);
    const line = env.line[run.line];
    const lines = plan.lines.filter((p) => p.runKey === run.key);

    // 投入ロットの確定（受入ロット／先に作った製品ロット）
    const resolved = lines.map((p) => {
      const lotId = p.lotKey.startsWith('RUN:') ? lotOfRun.get(p.lotKey.slice(4) as RunKey)! : lotAliases[p.lotKey]!;
      const lot = db.select().from(s.lots).where(eq(s.lots.id, lotId)).get()!;
      const bal = db.select().from(s.inventory_balances).where(eq(s.inventory_balances.lot_id, lotId)).all();
      const location = bal.find((b) => b.qty > 0)?.location_id ?? bal[0]!.location_id;
      return { ...p, lot, lotId, location };
    });
    const manual = db.select().from(s.item_allergens).where(and(eq(s.item_allergens.item_id, item.id), eq(s.item_allergens.source, 'manual'))).all().map((x) => x.allergen_id);
    const calc = computeProductLot({
      madeOn: date, leadDays: item.lead_days, expiryType: item.expiry_type, isSet: item.is_set, shelfLifeDays: ver.shelf_life_days ?? item.shelf_life_days,
      consumed: resolved.map((r) => ({ expiryDate: r.lot.expiry_date, allergenIds: r.lot.allergen_ids })), manualAllergenIds: manual,
    });
    if (!calc.ok) throw new Error(calc.message);

    const order = db.insert(s.production_orders).values({
      order_no: `PO-${String(Number(run.key.slice(1))).padStart(5, '0')}`, item_id: item.id, bom_version_id: ver.id, production_line_id: line.id, planned_date: date,
      sequence: 0, planned_qty: run.planned * 1000, original_planned_qty: run.planned * 1000, planned_minutes: run.minutes[0], allergen_ids: calc.allergenIds,
      release_no: 1, status: 'completed', is_locked: false,
    }).returning({ id: s.production_orders.id }).get().id;
    orderOfRun.set(run.key, order);

    // 切替確認：焼成ライン1で、乳を含むサブレの後に乳を含まない栗あんまんじゅうを作る指示（R4・R7）
    let checkId: number | null = null;
    const prevResult = lastResultOnLine.get(run.line) ?? null;
    const prevAllergens = lastAllergens.get(run.line) ?? null;
    if (prevResult !== null && prevAllergens) {
      const removed = prevAllergens.filter((a) => !calc.allergenIds.includes(a));
      if (removed.length > 0) {
        const mk = (swab: 'pass' | 'fail', hour: number, minute: number, result: 'ok' | 'ng', note: string) => db.insert(s.changeover_checks).values({
          production_line_id: line.id, prev_production_result_id: prevResult, next_production_order_id: order, next_release_no: 1,
          prev_allergen_ids: prevAllergens, next_allergen_ids: calc.allergenIds, removed_allergen_ids: removed, business_date: date,
          ...chkBase, swab_test_result: swab, performed_by: env.users.U04!, confirmed_by: env.users.U05!, performed_at: T(date, hour, minute), result, note,
        }).returning({ id: s.changeover_checks.id }).get().id;
        // R7（D−3）：1回目は拭き取り不合格でNG → 再洗浄後の2回目でOK（A02の表示用）。R4 は1回でOK
        if (run.key === 'R7') mk('fail', 8, 10, 'ng', '拭き取り検査が不合格のため再洗浄');
        checkId = run.key === 'R7' ? mk('pass', 8, 50, 'ok', '再洗浄後に確認') : mk('pass', 8, 40, 'ok', '');
      }
    }

    const startedAt = T(date, run.startHour);
    const finishedAt = T(date, run.startHour, 0, run.minutes[1]);
    const unit = item.is_set ? 'box' : run.item === 'P002' || run.item === 'P013' ? 'sheet' : 'pc';
    const result = db.insert(s.production_results).values({
      production_order_id: order, status: 'confirmed', start_kind: 'new', business_date: date, started_at: startedAt, finished_at: finishedAt,
      good_qty: run.good * 1000, defect_qty: run.defect * 1000, good_input: { [unit]: run.good },
      defect_input: run.defect > 0 ? { [unit]: run.defect } : null, defect_reason: run.defectReason ?? '', worker_id: env.users.U04!, changeover_check_id: checkId,
      revision_no: 0, created_by: env.users.U04!, updated_by: env.users.U04!,
    }).returning({ id: s.production_results.id }).get().id;
    resultOfRun.set(run.key, result);

    for (const r of resolved) {
      const c = db.insert(s.production_consumptions).values({
        production_result_id: result, bom_line_id: r.bomLineId, lot_id: r.lotId, location_id: r.location, qty: r.qty, status: 'consumed', fefo_rank: 1,
        created_by: env.users.U04!, updated_by: env.users.U04!,
      }).returning({ id: s.production_consumptions.id }).get().id;
      postStockTx(db, { tx_type: 'consume', lot_id: r.lotId, location_id: r.location, qty: -r.qty, ref_type: 'production_consumptions', ref_id: c, user_id: env.users.U04!, occurred_at: finishedAt });
    }

    const existing = db.select({ n: s.lots.lot_no }).from(s.lots).all().map((x) => x.n);
    const lotNo = productLotNo(date, line.code, nextProductSeq(date, line.code, existing));
    const lot = db.insert(s.lots).values({
      lot_no: lotNo, item_id: item.id, origin: 'produced', production_result_id: result, made_on: date, expiry_type: item.expiry_type,
      expiry_date: calc.expiryDate, usable_from: calc.usableFrom, expiry_confirmed: true,
      expiry_basis: item.is_set ? '構成ロットの最短期限（詰め合わせ：D-22）' : '製造日＋期限日数（D-03）',
      allergen_ids: calc.allergenIds, allergens_confirmed: true, allergens_confirmed_by: env.users.U04!, allergens_confirmed_at: finishedAt, status: 'available',
      created_by: env.users.U04!, updated_by: env.users.U04!,
    }).returning({ id: s.lots.id }).get().id;
    lotOfRun.set(run.key, lot);
    lotAliases[`RUN:${run.key}`] = lot;
    postStockTx(db, { tx_type: 'produce', lot_id: lot, location_id: env.prodLocation, qty: run.good * 1000, ref_type: 'production_results', ref_id: result, user_id: env.users.U04!, occurred_at: finishedAt });
    lastResultOnLine.set(run.line, result);
    lastAllergens.set(run.line, calc.allergenIds);

    // 出荷：この製造より後の日付で、同じロットを出す
    for (const sh of SHIPS.filter((x) => x.run === run.key)) shipOne(sh);
  }

  function shipOne(sh: (typeof SHIPS)[number]) {
    const shipDate = rel(sh.day);
    const lotId = lotOfRun.get(sh.run)!;
    const lot = db.select().from(s.lots).where(eq(s.lots.id, lotId)).get()!;
    const item = db.select().from(s.items).where(eq(s.items.id, lot.item_id)).get()!;
    const orderDate = addDays(shipDate, -1);
    const next = (m: Map<string, number>, key: string) => { const n = (m.get(key) ?? 0) + 1; m.set(key, n); return String(n).padStart(3, '0'); };
    const so = db.insert(s.sales_orders).values({
      order_no: `SO${yymmdd(orderDate)}-${next(soCount, orderDate)}`, customer_id: env.customers[sh.customer]!, order_date: orderDate, ship_date: shipDate,
      status: 'shipped', note: '', created_by: env.users.U02!, updated_by: env.users.U02!,
    }).returning({ id: s.sales_orders.id }).get().id;
    const qty = sh.qty * 1000;
    const sol = db.insert(s.sales_order_lines).values({
      sales_order_id: so, line_no: 1, item_id: item.id, qty, input_qty: sh.box ? (sh.qty / sh.box) * 1000 : qty, input_unit_id: sh.box ? env.U.box! : item.base_unit_id,
      unit_price: sh.price ?? null, shipped_qty: qty, status: 'shipped',
      created_by: env.users.U02!, updated_by: env.users.U02!,
    }).returning({ id: s.sales_order_lines.id }).get().id;
    const shippedAt = T(shipDate, 15);
    const sp = db.insert(s.shipments).values({
      shipment_no: `SH${yymmdd(shipDate)}-${next(shCount, shipDate)}`, sales_order_id: so, ship_date: shipDate, status: 'shipped', shipped_at: shippedAt, shipped_by: env.users.U09!,
      created_by: env.users.U09!, updated_by: env.users.U09!,
    }).returning({ id: s.shipments.id, no: s.shipments.shipment_no }).get();
    const sl = db.insert(s.shipment_lines).values({
      shipment_id: sp.id, sales_order_line_id: sol, lot_id: lotId, location_id: env.prodLocation, qty, status: 'shipped', fefo_rank: 1, picked: true,
      created_by: env.users.U09!, updated_by: env.users.U09!,
    }).returning({ id: s.shipment_lines.id }).get().id;
    postStockTx(db, { tx_type: 'ship', lot_id: lotId, location_id: env.prodLocation, qty: -qty, user_id: env.users.U09!, occurred_at: shippedAt, ref_type: 'shipment_lines', ref_id: sl, reason: `出荷 ${sp.no}` });
  }
}
