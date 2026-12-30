// A02 製造記録・切替記録照会（3.9、D-11・D-23・D-30、4.4項6 (b)、4.4項8 (i)）。期間は業務日付（記録時の業務日付）で絞る。実時刻は併記する。
// 記録は削除・上書きしない。ここは読み取りと、切替確認記録の「いまの状態」（domain の record-state）の付与だけ。
import { and, eq, gte, inArray, lte, sql } from 'drizzle-orm';
import { schema, type Db } from '@koume/db';
import { CHANGEOVER_RECORD_STATE_LABEL, changeoverComboKey, changeoverRecordState, isValidDate } from '@koume/domain';
import { CHANGEOVER_CHECKLIST } from '@koume/shared';
import { HttpError } from './lib';
import { lastLotOfLine } from './production-service';

export const A02_KINDS = ['all', 'result', 'changeover', 'fefo', 'correction'] as const;
export type A02Kind = (typeof A02_KINDS)[number];

export interface A02Filter { from?: string; to?: string; lineId?: number; kind: A02Kind }

const SWAB_LABEL: Record<string, string> = { not_done: '未実施', pass: '合格', fail: '不合格' };

// 訂正は同じ投入行を書き換える。順位と理由は選択時の記録なので、最初の訂正前のロットも残す。
type InputSnapshot = { id: number; lot_id: number; location_id: number; qty: number; input_qty: number | null; input_unit_id: number | null };
type Snapshot = { good_qty?: number; defect_qty?: number; good_input?: Record<string, number>; defect_input?: Record<string, number>;
    revision_no?: number; defect_reason?: string; consumptions?: InputSnapshot[] };

export function correctionHistory(db: Db, resultIds: number[]) {
  const logs = resultIds.length ? db.select().from(schema.audit_logs)
    .where(and(eq(schema.audit_logs.entity, 'production_results'), eq(schema.audit_logs.action, 'correct'), inArray(schema.audit_logs.entity_id, resultIds)))
    .orderBy(schema.audit_logs.id).all() : [];
  const original = new Map<number, InputSnapshot>();
  const lotIds = new Set<number>();
  for (const log of logs) {
    for (const c of (log.before as Snapshot | null)?.consumptions ?? []) {
      if (!original.has(c.id)) original.set(c.id, c);
      lotIds.add(c.lot_id);
    }
    for (const c of (log.after as Snapshot | null)?.consumptions ?? []) lotIds.add(c.lot_id);
  }
  const lots = new Map((lotIds.size ? db.select({ id: schema.lots.id, lot_no: schema.lots.lot_no, expiry_date: schema.lots.expiry_date, unit: schema.items.base_unit_id })
    .from(schema.lots).innerJoin(schema.items, eq(schema.lots.item_id, schema.items.id)).where(inArray(schema.lots.id, [...lotIds])).all() : []).map(l => [l.id, l]));
  return { logs, original, lots };
}

export function a02Records(db: Db, f: A02Filter) {
  const users = new Map(db.select().from(schema.users).all().map((u) => [u.id, u.name] as const));
  const allergens = new Map(db.select().from(schema.allergens).all().map((a) => [a.id, a.name] as const));
  const names = (ids: readonly number[] | null | undefined) => (ids ?? []).map((i) => allergens.get(i) ?? String(i));
  const lines = db.select().from(schema.production_lines).orderBy(schema.production_lines.code).all();
  const lineName = new Map(lines.map((l) => [l.id, l.name] as const));
  const want = (k: Exclude<A02Kind, 'all'>) => f.kind === 'all' || f.kind === k;

  // ---- 製造実績（登録済み） ----
  const resultRows = db.select({ r: schema.production_results, o: schema.production_orders, item: schema.items, lot: schema.lots, unit: schema.units }).from(schema.production_results)
    .innerJoin(schema.production_orders, eq(schema.production_orders.id, schema.production_results.production_order_id))
    .innerJoin(schema.items, eq(schema.items.id, schema.production_orders.item_id))
    .innerJoin(schema.units, eq(schema.units.id, schema.items.base_unit_id))
    .leftJoin(schema.lots, eq(schema.lots.production_result_id, schema.production_results.id))
    .where(and(eq(schema.production_results.status, 'confirmed'),
      f.from ? gte(schema.production_results.business_date, f.from) : undefined, f.to ? lte(schema.production_results.business_date, f.to) : undefined,
      f.lineId ? eq(schema.production_orders.production_line_id, f.lineId) : undefined))
    .orderBy(schema.production_results.business_date, schema.production_results.started_at, schema.production_results.id).all();
  const resultIds = resultRows.map((x) => x.r.id);
  const resultById = new Map(resultRows.map((x) => [x.r.id, x] as const));

  const results = want('result') ? resultRows.map((x) => ({
    result_id: x.r.id, business_date: x.r.business_date, line_id: x.o.production_line_id, line_name: x.o.production_line_id ? lineName.get(x.o.production_line_id) ?? '' : '',
    order_id: x.o.id, order_no: x.o.order_no, release_no: x.o.release_no, item_name: x.item.name, unit_name: x.unit.name, lot_no: x.lot?.lot_no ?? '', lot_id: x.lot?.id ?? null,
    worker_name: x.r.worker_id ? users.get(x.r.worker_id) ?? '' : '', started_at: x.r.started_at, finished_at: x.r.finished_at,
    start_kind: x.r.start_kind, good_qty: x.r.good_qty, defect_qty: x.r.defect_qty, defect_reason: x.r.defect_reason, revision_no: x.r.revision_no,
  })) : [];

  // ---- 切替確認 ----
  let changeovers: Record<string, unknown>[] = [];
  if (want('changeover')) {
    const all = db.select().from(schema.changeover_checks).orderBy(schema.changeover_checks.id).all();
    const orders = new Map(db.select({ o: schema.production_orders, item: schema.items }).from(schema.production_orders).innerJoin(schema.items, eq(schema.items.id, schema.production_orders.item_id)).all().map((x) => [x.o.id, x] as const));
    const usedIds = new Set(db.select({ c: schema.production_results.changeover_check_id }).from(schema.production_results).all().map((x) => x.c).filter((x): x is number => x !== null));
    const lastResultByLine = new Map<number, number | null>();
    for (const l of lines) lastResultByLine.set(l.id, lastLotOfLine(db, l.id)?.result.id ?? null);
    const lastIdInCombo = new Map<string, number>();
    for (const c of all) lastIdInCombo.set(changeoverComboKey({ lineId: c.production_line_id, prevResultId: c.prev_production_result_id, orderId: c.next_production_order_id, releaseNo: c.next_release_no }), c.id);
    const prevLot = new Map(db.select({ rid: schema.lots.production_result_id, no: schema.lots.lot_no }).from(schema.lots).all().filter((x) => x.rid !== null).map((x) => [x.rid!, x.no] as const));
    const inRange = all.filter((c) => (!f.from || c.business_date >= f.from) && (!f.to || c.business_date <= f.to) && (!f.lineId || c.production_line_id === f.lineId));
    // NGと、その後の再確認を並べて表示する：同じ組み合わせを最初の記録の位置にまとめる
    const keyOf = (c: (typeof all)[number]) => changeoverComboKey({ lineId: c.production_line_id, prevResultId: c.prev_production_result_id, orderId: c.next_production_order_id, releaseNo: c.next_release_no });
    const firstPos = new Map<string, number>();
    inRange.forEach((c, i) => { if (!firstPos.has(keyOf(c))) firstPos.set(keyOf(c), i); });
    const sorted = [...inRange].sort((a, b) => a.business_date.localeCompare(b.business_date) || firstPos.get(keyOf(a))! - firstPos.get(keyOf(b))! || a.id - b.id);
    changeovers = sorted.map((c) => {
      const ord = orders.get(c.next_production_order_id)!;
      const key = keyOf(c);
      const state = changeoverRecordState(
        { id: c.id, lineId: c.production_line_id, prevResultId: c.prev_production_result_id, orderId: c.next_production_order_id, releaseNo: c.next_release_no, result: c.result },
        { order: { status: ord.o.status, releaseNo: ord.o.release_no }, usedByResult: usedIds.has(c.id), hasLaterInSameCombo: lastIdInCombo.get(key)! > c.id, lineLastResultId: lastResultByLine.get(c.production_line_id) ?? null },
      );
      return {
        id: c.id, combo_key: key, business_date: c.business_date, line_id: c.production_line_id, line_name: lineName.get(c.production_line_id) ?? '',
        prev_lot_no: c.prev_production_result_id ? prevLot.get(c.prev_production_result_id) ?? '' : '', prev_allergen_names: names(c.prev_allergen_ids),
        next_order_id: ord.o.id, next_order_no: ord.o.order_no, next_item_name: ord.item.name, next_status: ord.o.status, release_no: c.next_release_no, next_allergen_names: names(c.next_allergen_ids),
        removed_allergen_names: names(c.removed_allergen_ids), performed_by_name: users.get(c.performed_by) ?? String(c.performed_by), confirmed_by_name: users.get(c.confirmed_by) ?? String(c.confirmed_by),
        performed_at: c.performed_at, result: c.result, swab_test_result: c.swab_test_result ? SWAB_LABEL[c.swab_test_result] ?? c.swab_test_result : '',
        checklist: CHANGEOVER_CHECKLIST.map((k) => ({ label: k.label, done: (c.checklist as Record<string, boolean> | null)?.[k.key] === true })), note: c.note,
        state, state_label: CHANGEOVER_RECORD_STATE_LABEL[state], invalid: state === 'cancelled' || state === 'reconfirmed' || state === 'prev_changed',
      };
    });
  }

  const { logs, original, lots } = correctionHistory(db, want('correction') || want('fefo') ? resultIds : []);
  const locations = new Map((lots.size ? db.select().from(schema.locations).all() : []).map(l => [l.id, l.name]));
  const units = logs.length ? db.select().from(schema.units).all() : [];
  const unitName = new Map(units.map(u => [u.id, u.name]));
  const unitByCode = new Map(units.map(u => [u.code, u.name]));
  const counts = (x?: Record<string, number>) => Object.entries(x ?? {}).map(([k, v]) => v + (unitByCode.get(k) ?? k)).join('＋');
  const snapshot = (c: InputSnapshot) => {
    const lot = lots.get(c.lot_id);
    return { lot_no: lot?.lot_no ?? String(c.lot_id), location: locations.get(c.location_id) ?? String(c.location_id),
      qty: c.qty, unit_name: lot ? unitName.get(lot.unit) : '', input_qty: c.input_qty, input_unit: c.input_unit_id ? unitName.get(c.input_unit_id) : null };
  };

  // ---- FEFO逸脱（順位1以外を選んだ払出し済みの投入。理由つき） ----
  let fefo: Record<string, unknown>[] = [];
  if (want('fefo') && resultIds.length) {
    const rows = db.select({ c: schema.production_consumptions, lot: schema.lots, item: schema.items }).from(schema.production_consumptions)
      .innerJoin(schema.lots, eq(schema.lots.id, schema.production_consumptions.lot_id))
      .innerJoin(schema.items, eq(schema.items.id, schema.lots.item_id))
      .where(and(inArray(schema.production_consumptions.production_result_id, resultIds), eq(schema.production_consumptions.status, 'consumed'),
        sql`(${schema.production_consumptions.fefo_rank} > 1 OR ${schema.production_consumptions.override_reason} IS NOT NULL)`))
      .orderBy(schema.production_consumptions.id).all();
    fefo = rows.map((x) => {
      const r = resultById.get(x.c.production_result_id)!;
      const first = original.get(x.c.id);
      const atSelection = first && lots.get(first.lot_id);
      return {
        id: x.c.id, business_date: r.r.business_date, line_name: r.o.production_line_id ? lineName.get(r.o.production_line_id) ?? '' : '', order_no: r.o.order_no, release_no: r.o.release_no,
        product_lot_no: r.lot?.lot_no ?? '', item_name: x.item.name, lot_no: atSelection?.lot_no ?? x.lot.lot_no, expiry_date: atSelection ? atSelection.expiry_date : x.lot.expiry_date,
        corrected_lot_no: atSelection && atSelection.id !== x.lot.id ? x.lot.lot_no : null, fefo_rank: x.c.fefo_rank, qty: first?.qty ?? x.c.qty, reason: x.c.override_reason ?? '',
      };
    });
    fefo.sort((a, b) => String(a.business_date).localeCompare(String(b.business_date)) || (a.id as number) - (b.id as number));
  }

  // ---- 実績の訂正（操作ログ：訂正回数、変更前後、訂正者、理由） ----
  let corrections: Record<string, unknown>[] = [];
  if (want('correction') && resultIds.length) {
    corrections = logs.map((a) => {
      const r = resultById.get(a.entity_id!)!;
      const b = (a.before ?? {}) as Snapshot;
      const af = (a.after ?? {}) as Snapshot;
      const before = new Map((b.consumptions ?? []).map(c => [c.id, c]));
      const details = (af.consumptions ?? []).map(c => ({
        id: c.id, before: before.has(c.id) ? snapshot(before.get(c.id)!) : null, after: snapshot(c),
      }));
      return {
        id: a.id, business_date: r.r.business_date, line_name: r.o.production_line_id ? lineName.get(r.o.production_line_id) ?? '' : '', order_no: r.o.order_no, release_no: r.o.release_no,
        result_id: r.r.id, product_lot_no: r.lot?.lot_no ?? '', item_name: r.item.name, unit_name: r.unit.name, occurred_at: a.occurred_at, user_name: a.user_id ? users.get(a.user_id) ?? '' : '', reason: a.reason ?? '',
        revision_no: af.revision_no ?? null, before_good_qty: b.good_qty ?? null, after_good_qty: af.good_qty ?? null, before_defect_qty: b.defect_qty ?? null, after_defect_qty: af.defect_qty ?? null,
        before_defect_reason: b.defect_reason ?? '', after_defect_reason: af.defect_reason ?? '', consumption_changes: details.length, consumption_details: details,
        before_good_input: counts(b.good_input), after_good_input: counts(af.good_input),
        before_defect_input: counts(b.defect_input), after_defect_input: counts(af.defect_input),
      };
    });
    corrections.sort((a, b) => String(a.business_date).localeCompare(String(b.business_date)) || (a.id as number) - (b.id as number));
  }

  return { lines: lines.map((l) => ({ id: l.id, code: l.code, name: l.name })), results, changeovers, fefo, corrections };
}

export function parseA02Filter(q: Record<string, string | undefined>): A02Filter {
  const date = (v: string | undefined, label: string) => {
    if (!v) return undefined;
    if (!isValidDate(v)) throw new HttpError(400, `${label}は実在する日付を YYYY-MM-DD の形式で指定してください`);
    return v;
  };
  const from = date(q.from, '期間の開始日');
  const to = date(q.to, '期間の終了日');
  if (from && to && from > to) throw new HttpError(400, '期間の開始日が終了日より後です');
  const kind = (q.kind || 'all') as A02Kind;
  if (!A02_KINDS.includes(kind)) throw new HttpError(400, '種類が正しくありません');
  const lineId = q.line_id ? Number(q.line_id) : undefined;
  if (lineId !== undefined && !Number.isInteger(lineId)) throw new HttpError(400, 'ラインが正しくありません');
  return { from, to, lineId, kind };
}
