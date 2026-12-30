// A01 計画実績差異（3.9、D-28）。集計の単位は製造指示（その指示の登録済み実績の合計。下書き・中止は含めない）。
// 標準使用量は「実績×配合明細」ごとに一度だけ（bomLineNeed：ロス率込み。良品＋不良）、実使用量はその明細の払出し済み（consumed）の投入の合計。
import { and, eq, gte, inArray, lte, ne } from 'drizzle-orm';
import { schema, getSetting, type Db } from '@koume/db';
import { belowTargetYield, bomLineNeed, exceedsVariance, variancePercent, workMilliseconds, yieldPercentText } from '@koume/domain';
import { correctionHistory } from './records-service';
import { HttpError } from './lib';

export interface A01Filter { from?: string; to?: string; lineId?: number; itemId?: number }

type Row = Record<string, unknown>;

export function parseA01Filter(q: Record<string, string | undefined>, isValidDate: (s: string) => boolean): A01Filter {
  const date = (v: string | undefined, label: string) => {
    if (!v) return undefined;
    if (!isValidDate(v)) throw new HttpError(400, `${label}は実在する日付を YYYY-MM-DD の形式で指定してください`);
    return v;
  };
  const from = date(q.from, '期間の開始日');
  const to = date(q.to, '期間の終了日');
  if (from && to && from > to) throw new HttpError(400, '期間の開始日が終了日より後です');
  const num = (v: string | undefined, label: string) => {
    if (!v) return undefined;
    const n = Number(v);
    if (!Number.isInteger(n)) throw new HttpError(400, `${label}が正しくありません`);
    return n;
  };
  return { from, to, lineId: num(q.line_id, 'ライン'), itemId: num(q.item_id, '品目') };
}

interface OrderAgg {
  order: typeof schema.production_orders.$inferSelect;
  item: typeof schema.items.$inferSelect;
  unitName: string;
  results: (typeof schema.production_results.$inferSelect)[];
}

/** 対象の製造指示：登録済み（confirmed）の実績が1件以上あり、最初の実績日（実施日）が期間内のもの */
function loadOrders(db: Db, f: A01Filter): OrderAgg[] {
  const rows = db.select({ r: schema.production_results, o: schema.production_orders, item: schema.items, unit: schema.units }).from(schema.production_results)
    .innerJoin(schema.production_orders, eq(schema.production_orders.id, schema.production_results.production_order_id))
    .innerJoin(schema.items, eq(schema.items.id, schema.production_orders.item_id))
    .innerJoin(schema.units, eq(schema.units.id, schema.items.base_unit_id))
    .where(and(eq(schema.production_results.status, 'confirmed'), ne(schema.production_orders.status, 'cancelled'),
      f.lineId ? eq(schema.production_orders.production_line_id, f.lineId) : undefined, f.itemId ? eq(schema.production_orders.item_id, f.itemId) : undefined))
    .orderBy(schema.production_results.business_date, schema.production_results.id).all();
  const byOrder = new Map<number, OrderAgg>();
  for (const x of rows) {
    const a = byOrder.get(x.o.id) ?? { order: x.o, item: x.item, unitName: x.unit.name, results: [] };
    a.results.push(x.r);
    byOrder.set(x.o.id, a);
  }
  return [...byOrder.values()]
    .filter((a) => { const d = a.results[0]!.business_date; return (!f.from || d >= f.from) && (!f.to || d <= f.to); })
    .sort((a, b) => a.results[0]!.business_date.localeCompare(b.results[0]!.business_date) || a.order.order_no.localeCompare(b.order.order_no));
}

interface MaterialAgg { itemId: number; name: string; unitName: string; standard: number; actual: number; offBom: boolean }

/** 指示の実績×配合明細ごとの標準使用量と実使用量を、構成品（品目）ごとに集計する */
function materialsOf(db: Db, agg: OrderAgg, threshold: number): Row[] {
  const ver = agg.order.bom_version_id ? db.select().from(schema.bom_versions).where(eq(schema.bom_versions.id, agg.order.bom_version_id)).get() : undefined;
  const lines = ver ? db.select().from(schema.bom_lines).where(eq(schema.bom_lines.bom_version_id, ver.id)).orderBy(schema.bom_lines.seq).all() : [];
  const itemsById = new Map(db.select().from(schema.items).all().map((i) => [i.id, i] as const));
  const unitsById = new Map(db.select().from(schema.units).all().map((u) => [u.id, u.name] as const));
  const cons = agg.results.length
    ? db.select({ c: schema.production_consumptions, lot: schema.lots }).from(schema.production_consumptions)
      .innerJoin(schema.lots, eq(schema.lots.id, schema.production_consumptions.lot_id))
      .where(and(inArray(schema.production_consumptions.production_result_id, agg.results.map((r) => r.id)), eq(schema.production_consumptions.status, 'consumed'))).all()
    : [];
  const out = new Map<string, MaterialAgg>();
  const bump = (key: string, init: Omit<MaterialAgg, 'standard' | 'actual'>, std: number, act: number) => {
    const m = out.get(key) ?? { ...init, standard: 0, actual: 0 };
    m.standard += std; m.actual += act;
    out.set(key, m);
  };
  for (const l of lines) {
    const comp = itemsById.get(l.component_item_id)!;
    const init = { itemId: comp.id, name: comp.name, unitName: unitsById.get(comp.base_unit_id) ?? '', offBom: false };
    // 標準使用量：実績ごとに一度だけ（ロットを分けて投入しても重複しない）
    const std = agg.results.reduce((a, r) => a + bomLineNeed(r.good_qty + r.defect_qty, { componentItemId: l.component_item_id, qty: l.qty, lossRatePermille: l.loss_rate_permille }, ver!.base_output_qty, comp.item_type), 0);
    const act = cons.filter((x) => x.c.bom_line_id === l.id).reduce((a, x) => a + x.c.qty, 0);
    bump(`line:${comp.id}`, init, std, act);
  }
  // 配合外の投入（試作品では同じ品目の手直し品の再投入だけ：D-12）は標準0の別行にし、実使用量を隠さない
  for (const x of cons.filter((c) => c.c.bom_line_id === null)) {
    const it = itemsById.get(x.lot.item_id)!;
    bump(`off:${it.id}`, { itemId: it.id, name: `${it.name}（配合外・手直し品）`, unitName: unitsById.get(it.base_unit_id) ?? '', offBom: true }, 0, x.c.qty);
  }
  return [...out.values()].map((m) => ({
    item_id: m.itemId, item_name: m.name, unit_name: m.unitName, standard_qty: m.standard, actual_qty: m.actual, diff: m.actual - m.standard,
    diff_percent: variancePercent(m.actual - m.standard, m.standard), exceeds: exceedsVariance(m.actual - m.standard, m.standard, threshold), off_bom: m.offBom,
  }));
}

export function a01Variance(db: Db, f: A01Filter, today: string) {
  const threshold = getSetting<number>(db, 'variance_threshold_permille') ?? 50;
  const orders = loadOrders(db, f);
  const lineName = new Map(db.select().from(schema.production_lines).all().map((l) => [l.id, l.name] as const));

  const orderRows = orders.map((a) => {
    const good = a.results.reduce((s, r) => s + r.good_qty, 0);
    const defect = a.results.reduce((s, r) => s + r.defect_qty, 0);
    const plan = a.order.planned_qty;
    const diff = good - plan;
    const dates = [...new Set(a.results.map((r) => r.business_date))];
    const planMs = a.order.planned_minutes == null ? null : a.order.planned_minutes * 60_000;
    const actualMs = workMilliseconds(a.results.map((r) => ({ startedAt: r.started_at, finishedAt: r.finished_at })));
    const minutes = planMs == null ? null : Math.round(actualMs / 60_000);
    const mats = materialsOf(db, a, threshold);
    return {
      order_id: a.order.id, order_no: a.order.order_no, status: a.order.status, release_no: a.order.release_no,
      item_id: a.item.id, item_code: a.item.code, item_name: a.item.name, unit_name: a.unitName,
      line_id: a.order.production_line_id, line_name: a.order.production_line_id ? lineName.get(a.order.production_line_id) ?? '' : '',
      planned_date: a.order.planned_date, actual_dates: dates, actual_date: dates[0]!, date_differs: dates.length !== 1 || dates[0] !== a.order.planned_date,
      planned_qty: plan, original_planned_qty: a.order.original_planned_qty !== null && a.order.original_planned_qty !== plan ? a.order.original_planned_qty : null,
      good_qty: good, defect_qty: defect, diff, diff_percent: variancePercent(diff, plan), exceeds: exceedsVariance(diff, plan, threshold),
      yield_text: yieldPercentText(good, defect), target_yield_permille: a.item.target_yield_permille, below_target: belowTargetYield(good, defect, a.item.target_yield_permille),
      defect_reasons: [...new Set(a.results.map((r) => r.defect_reason.trim()).filter((x) => x))],
      planned_minutes: a.order.planned_minutes, actual_minutes: minutes,
      minutes_diff: minutes !== null && a.order.planned_minutes != null ? minutes - a.order.planned_minutes : null,
      minutes_percent: planMs !== null ? variancePercent(actualMs - planMs, planMs) : null,
      minutes_exceeds: planMs !== null ? exceedsVariance(actualMs - planMs, planMs, threshold) : false,
      materials: mats, material_exceeds: mats.some((m) => m.exceeds as boolean), result_count: a.results.length, revised: a.results.some((r) => r.revision_no > 0),
      in_progress: a.order.status !== 'completed',
    };
  });

  // 原材料ごと：期間・絞り込み内の指示を、構成品ごとに合計して標準 vs 実使用
  const matMap = new Map<string, { item_id: number; item_name: string; unit_name: string; standard_qty: number; actual_qty: number; orders: number }>();
  for (const o of orderRows) for (const m of o.materials) {
    const key = `${m.item_id}:${m.off_bom}`;
    const x = matMap.get(key) ?? { item_id: m.item_id as number, item_name: m.item_name as string, unit_name: m.unit_name as string, standard_qty: 0, actual_qty: 0, orders: 0 };
    x.standard_qty += m.standard_qty as number; x.actual_qty += m.actual_qty as number; x.orders += 1;
    matMap.set(key, x);
  }
  const materials = [...matMap.values()].sort((a, b) => a.item_name.localeCompare(b.item_name, 'ja')).map((m) => ({
    ...m, diff: m.actual_qty - m.standard_qty, diff_percent: variancePercent(m.actual_qty - m.standard_qty, m.standard_qty), exceeds: exceedsVariance(m.actual_qty - m.standard_qty, m.standard_qty, threshold),
  }));

  // 集計：品目別・ライン別・日別（基準単位が違う品目を足さないよう、単位ごとに分ける）
  type Group = { key: string; label: string; unit_name: string; orders: number; planned_qty: number; good_qty: number; defect_qty: number };
  const groupBy = (keyOf: (o: (typeof orderRows)[number]) => [string, string]) => {
    const m = new Map<string, Group>();
    for (const o of orderRows) {
      const [k, label] = keyOf(o);
      const key = `${k}|${o.unit_name}`;
      const g = m.get(key) ?? { key: k, label, unit_name: o.unit_name, orders: 0, planned_qty: 0, good_qty: 0, defect_qty: 0 };
      g.orders += 1; g.planned_qty += o.planned_qty; g.good_qty += o.good_qty; g.defect_qty += o.defect_qty;
      m.set(key, g);
    }
    return [...m.values()].map((g) => ({ ...g, diff: g.good_qty - g.planned_qty, diff_percent: variancePercent(g.good_qty - g.planned_qty, g.planned_qty), exceeds: exceedsVariance(g.good_qty - g.planned_qty, g.planned_qty, threshold), yield_text: yieldPercentText(g.good_qty, g.defect_qty) }));
  };
  const byDate = groupBy((o) => [o.actual_date, o.actual_date]).sort((a, b) => a.key.localeCompare(b.key) || a.unit_name.localeCompare(b.unit_name));
  const byItem = groupBy((o) => [String(o.item_id), o.item_name]).sort((a, b) => a.label.localeCompare(b.label, 'ja'));
  const byLine = groupBy((o) => [String(o.line_id ?? ''), o.line_name || '（ライン未設定）']).sort((a, b) => a.label.localeCompare(b.label, 'ja'));

  // 受注数 vs 出荷数（欠品）：期間は出荷日。ラインの絞り込みは受注に関係しないので使わない
  const ordLines = db.select({ l: schema.sales_order_lines, o: schema.sales_orders, item: schema.items, unit: schema.units }).from(schema.sales_order_lines)
    .innerJoin(schema.sales_orders, eq(schema.sales_orders.id, schema.sales_order_lines.sales_order_id))
    .innerJoin(schema.items, eq(schema.items.id, schema.sales_order_lines.item_id))
    .innerJoin(schema.units, eq(schema.units.id, schema.items.base_unit_id))
    .where(and(ne(schema.sales_orders.status, 'cancelled'), ne(schema.sales_orders.status, 'draft'), ne(schema.sales_order_lines.status, 'cancelled'),
      f.from ? gte(schema.sales_orders.ship_date, f.from) : undefined, f.to ? lte(schema.sales_orders.ship_date, f.to) : undefined, f.itemId ? eq(schema.sales_order_lines.item_id, f.itemId) : undefined)).all();
  const ship = new Map<number, { item_id: number; item_name: string; unit_name: string; ordered_qty: number; shipped_qty: number; overdue_unshipped_qty: number; open_qty: number }>();
  for (const x of ordLines) {
    const s = ship.get(x.item.id) ?? { item_id: x.item.id, item_name: x.item.name, unit_name: x.unit.name, ordered_qty: 0, shipped_qty: 0, overdue_unshipped_qty: 0, open_qty: 0 };
    const rest = Math.max(0, x.l.qty - x.l.shipped_qty);
    s.ordered_qty += x.l.qty; s.shipped_qty += x.l.shipped_qty;
    // 欠品＝出荷日を過ぎても出荷できていない数。出荷日が今日以降の未出荷は「これから出荷」
    if (x.o.ship_date < today) s.overdue_unshipped_qty += rest; else s.open_qty += rest;
    ship.set(x.item.id, s);
  }
  const shipments = [...ship.values()].sort((a, b) => a.item_name.localeCompare(b.item_name, 'ja'));

  const totals = { orders: orderRows.length, exceeding: orderRows.filter((o) => o.exceeds || o.material_exceeds || o.minutes_exceeds).length };
  return {
    threshold_permille: threshold, business_date: today, orders: orderRows, materials, by_date: byDate, by_item: byItem, by_line: byLine, shipments, totals,
    lines: db.select().from(schema.production_lines).orderBy(schema.production_lines.code).all().map((l) => ({ id: l.id, name: l.name })),
    items: db.select().from(schema.items).where(inArray(schema.items.item_type, ['product', 'intermediate'])).orderBy(schema.items.code).all().map((i) => ({ id: i.id, code: i.code, name: i.name })),
  };
}

/** 指示の実績詳細（A01の行クリック）：登録済みの実績ごとの時刻・良品・不良・訂正回数と、投入ロット */
export function a01OrderDetail(db: Db, orderId: number) {
  const o = db.select({ o: schema.production_orders, item: schema.items, unit: schema.units }).from(schema.production_orders)
    .innerJoin(schema.items, eq(schema.items.id, schema.production_orders.item_id)).innerJoin(schema.units, eq(schema.units.id, schema.items.base_unit_id))
    .where(eq(schema.production_orders.id, orderId)).get();
  if (!o) throw new HttpError(404, '製造指示が見つかりません');
  const users = new Map(db.select().from(schema.users).all().map((u) => [u.id, u.name] as const));
  const results = db.select().from(schema.production_results).where(and(eq(schema.production_results.production_order_id, orderId), eq(schema.production_results.status, 'confirmed'))).orderBy(schema.production_results.id).all();
  const history = correctionHistory(db, results.map(r => r.id));
  const units = new Map(db.select().from(schema.units).all().map(u => [u.id, u.name]));
  const lots = new Map(db.select().from(schema.lots).where(inArray(schema.lots.production_result_id, results.length ? results.map((r) => r.id) : [-1])).all().map((l) => [l.production_result_id!, l.lot_no] as const));
  const cons = results.length
    ? db.select({ c: schema.production_consumptions, lot: schema.lots, item: schema.items }).from(schema.production_consumptions)
      .innerJoin(schema.lots, eq(schema.lots.id, schema.production_consumptions.lot_id)).innerJoin(schema.items, eq(schema.items.id, schema.lots.item_id))
      .where(and(inArray(schema.production_consumptions.production_result_id, results.map((r) => r.id)), eq(schema.production_consumptions.status, 'consumed'))).orderBy(schema.production_consumptions.id).all()
    : [];
  return {
    order: { id: o.o.id, order_no: o.o.order_no, status: o.o.status, item_name: o.item.name, unit_name: o.unit.name, planned_date: o.o.planned_date, planned_qty: o.o.planned_qty, release_no: o.o.release_no },
    results: results.map((r) => ({
      result_id: r.id, lot_no: lots.get(r.id) ?? '', business_date: r.business_date, started_at: r.started_at, finished_at: r.finished_at, worker_name: r.worker_id ? users.get(r.worker_id) ?? '' : '',
      good_qty: r.good_qty, defect_qty: r.defect_qty, defect_reason: r.defect_reason, revision_no: r.revision_no, start_kind: r.start_kind,
      consumptions: cons.filter((c) => c.c.production_result_id === r.id).map((c) => {
        const first = history.original.get(c.c.id);
        return { id: c.c.id, item_name: c.item.name, lot_no: c.lot.lot_no, qty: c.c.qty, unit_name: units.get(c.item.base_unit_id),
          selected_lot_no: first && first.lot_id !== c.lot.id ? history.lots.get(first.lot_id)?.lot_no : null,
          fefo_rank: c.c.fefo_rank, override_reason: c.c.override_reason };
      }),
    })),
  };
}
