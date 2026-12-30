// 製造（T01〜T03）のDB側の処理（ステップ4）。判定・計算は domain の production.ts／lots.ts／stock.ts に任せ、
// ここはデータの読み込み、同一トランザクション内での書き込み（投入予約・払出し・製品ロット生成・訂正）、画面用の組み立てだけを行う。
import { and, eq, inArray, sql } from 'drizzle-orm';
import { schema, writeAudit, nowIso, postStockTx, reserveStock, lotTotalQty, type Db } from '@koume/db';
import {
  UnitError, toBaseQty, bomLineNeed, checkLotUsable, fefoSort, fefoRanks, lotAllergensConfirmed, formatMilli, availableQty,
  judgeStart, judgeChangeover, isDraftStale, staleDraftMessage, nextProductSeq, productLotNo, computeProductLot, allergensBeyondPlan,
  checkCorrectionKeepsLot, checkCorrectionQty, proposeConsumption, isReworkInput, setBoxLimit,
  type StartKind, type StartJudgement, type CheckLotLite, type ChangeoverCheckLite, type FefoCandidate, type LotReject,
} from '@koume/domain';
import type { z } from 'zod';
import { CHANGEOVER_CHECKLIST, type registerInput } from '@koume/shared';
import { HttpError, itemUnitCtx, loadConversionRows, type AuthUser } from './lib';
import { toBase } from './stock-service';

type OrderRow = typeof schema.production_orders.$inferSelect;
type ResultRow = typeof schema.production_results.$inferSelect;
type LotRow = typeof schema.lots.$inferSelect;
type ConsumptionRow = typeof schema.production_consumptions.$inferSelect;

const tx = (d: unknown) => d as Db;
const NO_STALE_ERR = (r: ResultRow, T: string) => new HttpError(409, staleDraftMessage(r.business_date, T), { code: 'stale_draft', business_date: r.business_date });

// ===================== 読み込みの共通部品 =====================

function orderOr404(db: Db, id: number): OrderRow {
  const o = db.select().from(schema.production_orders).where(eq(schema.production_orders.id, id)).get();
  if (!o) throw new HttpError(404, '製造指示が見つかりません');
  return o;
}
function resultOr404(db: Db, id: number): ResultRow {
  const r = db.select().from(schema.production_results).where(eq(schema.production_results.id, id)).get();
  if (!r) throw new HttpError(404, '製造実績が見つかりません');
  return r;
}
const itemOf = (db: Db, id: number) => db.select().from(schema.items).where(eq(schema.items.id, id)).get()!;

/** domain の使用可否判定に渡す形（含有は確認の記録まで見る：D-38） */
export function lotLite(l: LotRow): CheckLotLite {
  return { status: l.status, expiryConfirmed: l.expiry_confirmed, expiryType: l.expiry_type, allergensConfirmed: lotAllergensConfirmed(l), expiryDate: l.expiry_date, usableFrom: l.usable_from, madeOn: l.made_on };
}

function allergenNames(db: Db, ids: readonly number[] | null | undefined): string[] {
  if (!ids || ids.length === 0) return [];
  const names = new Map(db.select().from(schema.allergens).all().map((a) => [a.id, a.name] as const));
  return ids.map((i) => names.get(i) ?? String(i));
}

/** そのラインの直前ロット P（最後に登録された実績の製品ロット。同時刻なら実績IDが大きい方：4.3） */
export function lastLotOfLine(db: Db, lineId: number) {
  return db.select({ lot: schema.lots, result: schema.production_results, order: schema.production_orders }).from(schema.production_results)
    .innerJoin(schema.production_orders, eq(schema.production_orders.id, schema.production_results.production_order_id))
    .innerJoin(schema.lots, eq(schema.lots.production_result_id, schema.production_results.id))
    .where(and(eq(schema.production_orders.production_line_id, lineId), eq(schema.production_results.status, 'confirmed')))
    .orderBy(sql`${schema.production_results.finished_at} desc`, sql`${schema.production_results.id} desc`).limit(1).get() ?? null;
}

function loadChecks(db: Db, lineId: number): ChangeoverCheckLite[] {
  return db.select().from(schema.changeover_checks).where(eq(schema.changeover_checks.production_line_id, lineId)).all().map((c) => ({
    id: c.id, lineId: c.production_line_id, prevResultId: c.prev_production_result_id, orderId: c.next_production_order_id, releaseNo: c.next_release_no,
    result: c.result, prevAllergenIds: c.prev_allergen_ids, nextAllergenIds: c.next_allergen_ids, removedAllergenIds: c.removed_allergen_ids,
  }));
}

/** 開始・継続の判定をDBの状態から組み立てて domain の judgeStart に渡す（4.4項6） */
export function judgeStartFor(db: Db, o: OrderRow, kind: StartKind, T: string): StartJudgement {
  const line = o.production_line_id !== null ? db.select().from(schema.production_lines).where(eq(schema.production_lines.id, o.production_line_id)).get() : undefined;
  const last = line ? lastLotOfLine(db, line.id) : null;
  const others = line
    ? db.select({ id: schema.production_orders.id }).from(schema.production_orders)
      .where(and(eq(schema.production_orders.production_line_id, line.id), eq(schema.production_orders.status, 'in_progress'))).all().map((x) => x.id).filter((x) => x !== o.id)
    : [];
  const hasDraft = !!db.select({ id: schema.production_results.id }).from(schema.production_results)
    .where(and(eq(schema.production_results.production_order_id, o.id), eq(schema.production_results.status, 'draft'))).get();
  return judgeStart({
    kind, businessDate: T,
    order: { id: o.id, status: o.status, plannedDate: o.planned_date, releaseNo: o.release_no, lineId: o.production_line_id, itemId: o.item_id, allergenIds: o.allergen_ids },
    otherInProgressOnLine: others, hasDraft, lineMode: line?.changeover_mode ?? 'allergen_diff',
    prev: last ? { resultId: last.result.id, itemId: last.lot.item_id, allergenIds: last.lot.allergen_ids } : null,
    checks: line ? loadChecks(db, line.id) : [],
  });
}

function registeredGood(db: Db, orderId: number): number {
  return db.select({ q: sql<number>`coalesce(sum(${schema.production_results.good_qty}), 0)` }).from(schema.production_results)
    .where(and(eq(schema.production_results.production_order_id, orderId), eq(schema.production_results.status, 'confirmed'))).get()!.q;
}

/** 数量の入力（単位ごとの数）→ 基準単位の数量と、保存する入力の内訳（ゼロは落とす：D-09） */
export function countsToQty(db: Db, itemId: number, counts: Record<string, number>, what: string): { qty: number; input: Record<string, number> } {
  const ctx = itemUnitCtx(db, itemId, loadConversionRows(db));
  const units = new Map(db.select().from(schema.units).all().map((u) => [u.code, u] as const));
  let qty = 0;
  const input: Record<string, number> = {};
  for (const [code, n] of Object.entries(counts)) {
    if (n === 0) continue;
    const u = units.get(code);
    if (!u) throw new HttpError(422, `${what}：単位「${code}」が見つかりません`);
    try { qty += toBaseQty(n, u.id, ctx, { purpose: 'entry' }).qty; }
    catch (e) { if (e instanceof UnitError) throw new HttpError(422, `${what}：${e.message}`); throw e; }
    input[code] = n;
  }
  return { qty, input };
}

// ===================== 開始（新規・継続）、中止、終了 =====================

export function startProduction(handleDb: Db, user: AuthUser, orderId: number, kind: StartKind, T: string) {
  return handleDb.transaction((tx0) => {
    const db = tx(tx0);
    const o = orderOr404(db, orderId);
    const j = judgeStartFor(db, o, kind, T);
    if (!j.ok) throw new HttpError(409, j.blockers[0]!.message, { code: j.blockers[0]!.code, blockers: j.blockers, changeover: j.changeover });
    const item = itemOf(db, o.item_id);
    const line = db.select().from(schema.production_lines).where(eq(schema.production_lines.id, o.production_line_id!)).get()!;
    if (!line.is_active) throw new HttpError(409, '製造ラインが無効です');
    if (o.bom_version_id === null) throw new HttpError(409, '配合の版が固定されていない指示です（計画担当が確定し直してください）');
    if ((line.output_location_id ?? item.default_location_id) == null) throw new HttpError(422, '製品の入庫先がありません（ラインの入庫先か品目の既定場所を設定してください）');
    const now = nowIso();
    const expected = Math.max(o.planned_qty - registeredGood(db, o.id), 0);
    const draft = db.insert(schema.production_results).values({
      production_order_id: o.id, status: 'draft', start_kind: kind, business_date: T, started_at: now, good_qty: expected, // 下書きの間の good_qty は「出来高見込み」（登録で実際の良品数に置き換わる）
      worker_id: user.id, changeover_check_id: j.changeover.validCheckId, created_by: user.id, updated_by: user.id,
    }).returning().get();
    if (kind === 'new') db.update(schema.production_orders).set({ status: 'in_progress', updated_by: user.id }).where(eq(schema.production_orders.id, o.id)).run();
    writeAudit(db, {
      user_id: user.id, action: 'create', entity: 'production_results', entity_id: draft.id, reason: kind === 'new' ? '製造開始（新規開始）' : '製造開始（継続：次のロット）',
      after: { order_no: o.order_no, kind, business_date: T, changeover_required: j.changeover.required, changeover_check_id: j.changeover.validCheckId },
    });
    return draft;
  });
}

/** 下書きを中止する：投入予約を解放し、実績を discarded で残す。登録済みの実績がなければ指示を確定済みに戻す（D-13） */
export function discardDraft(handleDb: Db, user: AuthUser, resultId: number) {
  return handleDb.transaction((tx0) => {
    const db = tx(tx0);
    const r = resultOr404(db, resultId);
    if (r.status !== 'draft') throw new HttpError(409, '下書きだけ中止できます');
    const o = orderOr404(db, r.production_order_id);
    const resv = db.select().from(schema.production_consumptions)
      .where(and(eq(schema.production_consumptions.production_result_id, r.id), eq(schema.production_consumptions.status, 'reserved'))).all();
    for (const c of resv) {
      reserveStock(db, c.lot_id, c.location_id, 'reserved', -c.qty, user.id);
      db.update(schema.production_consumptions).set({ status: 'released', updated_by: user.id }).where(eq(schema.production_consumptions.id, c.id)).run();
    }
    db.update(schema.production_results).set({ status: 'discarded', updated_by: user.id }).where(eq(schema.production_results.id, r.id)).run();
    let orderBack = false;
    if (o.status === 'in_progress' && registeredGood(db, o.id) === 0 && !db.select({ id: schema.production_results.id }).from(schema.production_results)
      .where(and(eq(schema.production_results.production_order_id, o.id), eq(schema.production_results.status, 'confirmed'))).get()) {
      db.update(schema.production_orders).set({ status: 'released', updated_by: user.id }).where(eq(schema.production_orders.id, o.id)).run();
      orderBack = true;
    }
    writeAudit(db, {
      user_id: user.id, action: 'cancel', entity: 'production_results', entity_id: r.id, reason: '下書きの中止',
      before: { status: 'draft', business_date: r.business_date }, after: { status: 'discarded', released_reservations: resv.length, order_back_to_released: orderBack },
    });
    return { released_reservations: resv.length, order_status: orderBack ? 'released' : o.status };
  });
}

/** 指示の終了：指示を完了にする（D-13）。下書きが残っていれば不可。登録済みの実績が1件もなければ不可（中止か取消を使う） */
export function completeOrder(handleDb: Db, user: AuthUser, orderId: number) {
  return handleDb.transaction((tx0) => {
    const db = tx(tx0);
    const o = orderOr404(db, orderId);
    if (o.status !== 'in_progress') throw new HttpError(409, '製造中の指示だけ終了できます');
    if (db.select({ id: schema.production_results.id }).from(schema.production_results).where(and(eq(schema.production_results.production_order_id, o.id), eq(schema.production_results.status, 'draft'))).get())
      throw new HttpError(409, '未登録の下書きがあります。登録するか中止してから終了してください');
    const n = db.select({ n: sql<number>`count(*)` }).from(schema.production_results).where(and(eq(schema.production_results.production_order_id, o.id), eq(schema.production_results.status, 'confirmed'))).get()!.n;
    if (n === 0) throw new HttpError(409, '登録済みの実績がないため終了できません（下書きを中止すると確定済みに戻ります）');
    const good = registeredGood(db, o.id);
    db.update(schema.production_orders).set({ status: 'completed', updated_by: user.id }).where(eq(schema.production_orders.id, o.id)).run();
    writeAudit(db, { user_id: user.id, action: 'update', entity: 'production_orders', entity_id: o.id, reason: '指示の終了', before: { status: 'in_progress' }, after: { status: 'completed', registered_good_qty: good, results: n } });
    return { order_no: o.order_no, registered_good_qty: good, results: n };
  });
}

// ===================== 切替確認（T02） =====================

/** 切替確認の実施者・確認者にできる利用者（現場・製造責任者・管理者） */
const CHECKER_ROLES = ['floor', 'production_manager', 'admin'] as const;

// T02で実際に確認した組み合わせ。表示後の再確定・別ロットの登録・新しいNGを見逃さない。
function checkTarget(o: OrderRow, last: ReturnType<typeof lastLotOfLine>, mode: string, latest: number | null) {
  return JSON.stringify([o.id, o.production_line_id, o.release_no, last?.result.id, last?.lot.allergen_ids, o.allergen_ids, mode, latest]);
}

export function changeoverInfo(db: Db, orderId: number, T: string) {
  const o = orderOr404(db, orderId);
  const line = o.production_line_id !== null ? db.select().from(schema.production_lines).where(eq(schema.production_lines.id, o.production_line_id)).get() : undefined;
  const item = itemOf(db, o.item_id);
  const last = line ? lastLotOfLine(db, line.id) : null;
  const kind: StartKind = o.status === 'in_progress' ? 'continue' : 'new';
  const j = judgeChangeover({
    order: { id: o.id, status: o.status, plannedDate: o.planned_date, releaseNo: o.release_no, lineId: o.production_line_id, itemId: o.item_id, allergenIds: o.allergen_ids },
    lineMode: line?.changeover_mode ?? 'allergen_diff',
    prev: last ? { resultId: last.result.id, itemId: last.lot.item_id, allergenIds: last.lot.allergen_ids } : null,
    checks: line ? loadChecks(db, line.id) : [],
  });
  const advisory = db.select().from(schema.item_allergens).where(and(eq(schema.item_allergens.item_id, o.item_id), eq(schema.item_allergens.source, 'advisory'))).all().map((x) => x.allergen_id);
  const sameCombo = line ? db.select().from(schema.changeover_checks).where(and(
    eq(schema.changeover_checks.production_line_id, line.id), eq(schema.changeover_checks.next_production_order_id, o.id), eq(schema.changeover_checks.next_release_no, o.release_no),
  )).orderBy(schema.changeover_checks.id).all().filter((c) => (c.prev_production_result_id ?? null) === (last?.result.id ?? null)) : [];
  const users = db.select().from(schema.users).where(and(eq(schema.users.is_active, true), inArray(schema.users.role, [...CHECKER_ROLES]))).orderBy(schema.users.code).all();
  const userNames = new Map(users.map((u) => [u.id, u.name] as const));
  return {
    business_date: T, kind, target: checkTarget(o, last, line?.changeover_mode ?? "", j.latestCheckId),
    order: { id: o.id, order_no: o.order_no, status: o.status, release_no: o.release_no, planned_date: o.planned_date, item_id: item.id, item_code: item.code, item_name: item.name, allergen_ids: o.allergen_ids ?? [], allergen_names: allergenNames(db, o.allergen_ids) },
    line: line ? { id: line.id, code: line.code, name: line.name, changeover_mode: line.changeover_mode } : null,
    prev: last ? {
      result_id: last.result.id, lot_id: last.lot.id, lot_no: last.lot.lot_no, item_name: itemOf(db, last.lot.item_id).name, allergen_ids: last.lot.allergen_ids, allergen_names: allergenNames(db, last.lot.allergen_ids),
    } : null,
    required: j.required, state: j.state, latest_check_id: j.latestCheckId,
    removed_allergen_ids: j.removedAllergenIds, removed_allergen_names: allergenNames(db, j.removedAllergenIds),
    advisory_names: allergenNames(db, advisory),
    checklist: CHANGEOVER_CHECKLIST,
    // 同じ組み合わせの記録（NG・OKとも新しい順）。過去のNGは上部に表示する（3.6）
    history: sameCombo.reverse().map((c) => ({
      id: c.id, result: c.result, performed_at: c.performed_at, business_date: c.business_date, performed_by_name: userNames.get(c.performed_by) ?? String(c.performed_by),
      confirmed_by_name: userNames.get(c.confirmed_by) ?? String(c.confirmed_by), swab_test_result: c.swab_test_result, note: c.note,
      removed_allergen_names: allergenNames(db, c.removed_allergen_ids),
    })),
    users: users.map((u) => ({ id: u.id, name: u.name, role: u.role })),
  };
}

export function recordChangeover(handleDb: Db, user: AuthUser, body: {
  expected_target?: string; production_order_id: number; performed_by: number; confirmed_by: number; checklist: Record<string, boolean>;
  swab_test_result: 'not_done' | 'pass' | 'fail'; result: 'ok' | 'ng'; note: string;
}, T: string) {
  return handleDb.transaction((tx0) => {
    const db = tx(tx0);
    const o = orderOr404(db, body.production_order_id);
    // 記録できるのは確定済み・製造中の指示だけ（案には記録しない：D-30）
    if (o.status !== 'released' && o.status !== 'in_progress') throw new HttpError(409, '切替確認を記録できるのは確定済み・製造中の指示だけです');
    if (o.production_line_id === null) throw new HttpError(422, '製造ラインが決まっていない指示です');
    if (body.performed_by === body.confirmed_by) throw new HttpError(422, '実施者と確認者は別の人にしてください');
    for (const [id, label] of [[body.performed_by, '実施者'], [body.confirmed_by, '確認者']] as const) {
      const u = db.select().from(schema.users).where(eq(schema.users.id, id)).get();
      if (!u || !u.is_active) throw new HttpError(422, `${label}が見つからない、または無効です`);
      if (!(CHECKER_ROLES as readonly string[]).includes(u.role)) throw new HttpError(422, `${label}は現場・製造責任者から選んでください`);
    }
    const unchecked = CHANGEOVER_CHECKLIST.filter((c) => body.checklist[c.key] !== true).map((c) => c.label);
    if (body.result === 'ok') {
      if (unchecked.length) throw new HttpError(422, `OKで記録するには、すべてのチェック項目を実施してください（未実施：${unchecked.join('、')}）`);
      if (body.swab_test_result === 'fail') throw new HttpError(422, '拭き取り検査が不合格のときはOKにできません（NGとして記録し、再洗浄してください）');
    }
    const line = db.select().from(schema.production_lines).where(eq(schema.production_lines.id, o.production_line_id)).get()!;
    const last = lastLotOfLine(db, line.id);
    const j = judgeChangeover({
      order: { id: o.id, status: o.status, plannedDate: o.planned_date, releaseNo: o.release_no, lineId: o.production_line_id, itemId: o.item_id, allergenIds: o.allergen_ids },
      lineMode: line.changeover_mode, prev: last ? { resultId: last.result.id, itemId: last.lot.item_id, allergenIds: last.lot.allergen_ids } : null, checks: loadChecks(db, line.id),
    });
    const now = nowIso();
    if (body.expected_target !== undefined && body.expected_target !== checkTarget(o, last, line.changeover_mode, j.latestCheckId))
      throw new HttpError(409, '切替対象か最新の判定が変わりました。画面を開き直し、現在の対象を確認してください');
    // 記録時点の直前の含有・次の含有・除去対象・確定回・業務日付を記録にコピーする（D-11）。クライアントの値は使わない
    const row = db.insert(schema.changeover_checks).values({
      production_line_id: line.id, prev_production_result_id: last?.result.id ?? null, next_production_order_id: o.id, next_release_no: o.release_no,
      prev_allergen_ids: last?.lot.allergen_ids ?? [], next_allergen_ids: o.allergen_ids ?? [], removed_allergen_ids: j.removedAllergenIds,
      business_date: T, checklist: body.checklist, swab_test_result: body.swab_test_result, performed_by: body.performed_by, confirmed_by: body.confirmed_by,
      performed_at: now, result: body.result, note: body.note, created_by: user.id, updated_by: user.id,
    }).returning().get();
    writeAudit(db, {
      user_id: user.id, action: 'create', entity: 'changeover_checks', entity_id: row.id, reason: `アレルゲン切替確認（${body.result === 'ok' ? 'OK' : 'NG'}）`,
      after: { line: line.code, order_no: o.order_no, release_no: o.release_no, prev_result_id: last?.result.id ?? null, removed_allergen_ids: j.removedAllergenIds, result: body.result },
    });
    return row;
  });
}

// ===================== T03：投入の候補・提案 =====================

interface Cand extends FefoCandidate { lot: LotRow; locationName: string; bal: { qty: number; allocated: number; reserved: number }; free: number; freeQty: number }

/** 品目の「いま使える（ロット×場所）」を FEFO（4.4項4・9）の順に返す。対象日は実績の製造日（4.4項3） */
function usableCandidates(db: Db, itemId: number, targetDate: string): { sorted: Cand[]; rejected: { lot: LotRow; reasons: LotReject[] }[] } {
  const item = itemOf(db, itemId);
  const rows = db.select({ lot: schema.lots, b: schema.inventory_balances, loc: schema.locations }).from(schema.inventory_balances)
    .innerJoin(schema.lots, eq(schema.lots.id, schema.inventory_balances.lot_id))
    .innerJoin(schema.locations, eq(schema.locations.id, schema.inventory_balances.location_id))
    .where(and(eq(schema.lots.item_id, itemId), sql`${schema.inventory_balances.qty} > 0`)).all();
  const ok: Cand[] = [];
  const rejected = new Map<number, { lot: LotRow; reasons: LotReject[] }>();
  for (const r of rows) {
    const bal = { qty: r.b.qty, allocatedQty: r.b.allocated_qty, reservedQty: r.b.reserved_qty };
    const free = availableQty(bal);
    const check = checkLotUsable({ lot: lotLite(r.lot), balance: bal, purpose: 'consume', targetDate });
    if (!check.usable) { rejected.set(r.lot.id, { lot: r.lot, reasons: check.reasons }); continue; }
    if (free <= 0) continue; // 全量を投入予約・引当に取られているロットは候補にしない
    ok.push({
      lot: r.lot, lotId: r.lot.id, lotNo: r.lot.lot_no, expiryDate: r.lot.expiry_date, madeOn: r.lot.made_on, locationId: r.loc.id, locationCode: r.loc.code, locationName: r.loc.name,
      isDefaultLocation: item.default_location_id === r.loc.id, isShippingLocation: r.loc.location_type === 'shipping', bal: { qty: r.b.qty, allocated: r.b.allocated_qty, reserved: r.b.reserved_qty }, free, freeQty: free,
    });
  }
  return { sorted: fefoSort(ok, 'consume'), rejected: [...rejected.values()] };
}

const bomLinesOf = (db: Db, versionId: number) => db.select().from(schema.bom_lines).where(eq(schema.bom_lines.bom_version_id, versionId)).orderBy(schema.bom_lines.seq).all();

/**
 * D-46：詰め合わせの良品箱数の上限。構成品（製品・資材）ごとの実投入数から作れる箱数の最小値＋手直しで投入した既存セットの箱数。
 * 詰め合わせでない製品は null（単品の動作は変えない）。`rows` は投入（投入予約中または払出し済み）の ロット品目・配合明細・数量。
 */
function setLimitOf(db: Db, o: OrderRow, ver: { base_output_qty: number; id: number }, rows: { bom_line_id: number | null; item_id: number; qty: number }[]) {
  const item = itemOf(db, o.item_id);
  if (!item.is_set) return null;
  const unit = db.select().from(schema.units).where(eq(schema.units.id, item.base_unit_id)).get()!;
  const lines = bomLinesOf(db, ver.id);
  const r = setBoxLimit({
    baseOutputQty: ver.base_output_qty,
    lines: lines.map((l) => ({ name: itemOf(db, l.component_item_id).name, qty: l.qty, used: rows.filter((x) => x.bom_line_id === l.id).reduce((a, x) => a + x.qty, 0) })),
    // 手直しで投入した既存のセット（配合外で、同じ品目のロット：D-12・D-46）は、その箱数をそのまま数える
    reworkSetQty: rows.filter((x) => x.bom_line_id === null && isReworkInput(x.item_id, o.item_id)).reduce((a, x) => a + x.qty, 0),
    wholeUnits: true, // 詰め合わせは箱を数えて作る：「切り捨てた箱数」（D-46）。基準単位が「箱」（包装単位）でも整数の箱数で判定する
  });
  return { ...r, unitName: unit.name };
}

/** D-46：登録・訂正の良品数が、実投入から作れる箱数を超えていれば拒否する（画面だけの制御にしない） */
function assertWithinSetLimit(db: Db, o: OrderRow, ver: { base_output_qty: number; id: number }, rows: { bom_line_id: number | null; item_id: number; qty: number }[], goodQty: number) {
  const s = setLimitOf(db, o, ver, rows);
  if (!s || goodQty <= s.limit) return;
  const by = s.limitingName ? `。「${s.limitingName}」の投入数で上限が決まっています` : '';
  throw new HttpError(409,
    `良品は ${formatMilli(s.limit)}${s.unitName}までしか登録できません（実際に投入した構成品から作れる数。入力は ${formatMilli(goodQty)}${s.unitName}）${by}。構成品の投入を見直すか、良品数を減らしてください`,
    { code: 'set_good_over_limit', limit: s.limit, entered: goodQty, limiting_item: s.limitingName });
}

/** 投入OK・手動選択・QR読取で、そのロットを使えるか（理由つき）を返すための判定。対象日は下書きの製造日 */
export function lookupLot(db: Db, resultId: number, lotNo: string) {
  const r = resultOr404(db, resultId);
  const o = orderOr404(db, r.production_order_id);
  const lot = db.select().from(schema.lots).where(eq(schema.lots.lot_no, lotNo.trim())).get() ?? db.select().from(schema.lots).where(eq(schema.lots.lot_no, lotNo.trim().toUpperCase())).get();
  if (!lot) throw new HttpError(404, `ロット「${lotNo}」が見つかりません`);
  const item = itemOf(db, lot.item_id);
  const lines = o.bom_version_id ? bomLinesOf(db, o.bom_version_id) : [];
  const line = lines.find((l) => l.component_item_id === lot.item_id) ?? null;
  const rework = lot.item_id === o.item_id;
  const balances = db.select({ b: schema.inventory_balances, loc: schema.locations }).from(schema.inventory_balances)
    .innerJoin(schema.locations, eq(schema.locations.id, schema.inventory_balances.location_id)).where(eq(schema.inventory_balances.lot_id, lot.id)).all();
  const places = balances.map((x) => {
    const bal = { qty: x.b.qty, allocatedQty: x.b.allocated_qty, reservedQty: x.b.reserved_qty };
    const check = checkLotUsable({ lot: lotLite(lot), balance: bal, purpose: 'consume', targetDate: r.business_date, needQty: 1 });
    return { location_id: x.loc.id, location_name: x.loc.name, free_qty: availableQty(bal), usable: check.usable, reasons: check.reasons.map((z) => z.label) };
  });
  const stateReasons = checkLotUsable({ lot: lotLite(lot), purpose: 'consume', targetDate: r.business_date }).reasons.map((z) => z.label);
  const usable = places.some((p) => p.usable);
  return {
    lot_id: lot.id, lot_no: lot.lot_no, item_id: lot.item_id, item_name: item.name, expiry_date: lot.expiry_date,
    bom_line_id: line?.id ?? null, is_rework_item: rework, matches: !!line || rework,
    usable, reasons: usable ? [] : (stateReasons.length ? stateReasons : [...new Set(places.flatMap((p) => p.reasons))]), places,
  };
}

// ===================== T03：画面用の組み立て =====================

export function resultDetail(db: Db, resultId: number, T: string) {
  const r = resultOr404(db, resultId);
  const o = orderOr404(db, r.production_order_id);
  const item = itemOf(db, o.item_id);
  const unit = db.select().from(schema.units).where(eq(schema.units.id, item.base_unit_id)).get()!;
  const line = o.production_line_id !== null ? db.select().from(schema.production_lines).where(eq(schema.production_lines.id, o.production_line_id)).get() : undefined;
  const ver = o.bom_version_id !== null ? db.select().from(schema.bom_versions).where(eq(schema.bom_versions.id, o.bom_version_id)).get() : undefined;
  const items = new Map(db.select().from(schema.items).all().map((i) => [i.id, i] as const));
  const units = new Map(db.select().from(schema.units).all().map((u) => [u.id, u] as const));
  const locs = new Map(db.select().from(schema.locations).all().map((l) => [l.id, l] as const));
  const cons = db.select({ c: schema.production_consumptions, lot: schema.lots }).from(schema.production_consumptions)
    .innerJoin(schema.lots, eq(schema.lots.id, schema.production_consumptions.lot_id))
    .where(eq(schema.production_consumptions.production_result_id, r.id)).orderBy(schema.production_consumptions.id).all();
  const active = cons.filter((x) => x.c.status !== 'released');
  const draft = r.status === 'draft';
  const stale = draft && isDraftStale(r.business_date, T);
  // 下書き中に換算が削除された場合でも、詳細と中止操作は利用可能にする。
  let inputError: string | null = null;
  const draftQty = (counts: ResultRow['good_input'], label: string) => {
    if (!draft) return null;
    try { return countsToQty(db, o.item_id, counts ?? {}, label).qty; }
    catch (e) {
      if (!(e instanceof HttpError) || e.status !== 422) throw e;
      inputError = e.message;
      return null;
    }
  };
  const enteredGood = draftQty(r.good_input, '良品');
  const enteredDefect = draftQty(r.defect_input, '不良');
  const expected = draft ? r.good_qty : 0; // 下書きの good_qty ＝ 出来高見込み
  const fmtCons = (x: { c: ConsumptionRow; lot: LotRow }) => ({
    id: x.c.id, bom_line_id: x.c.bom_line_id, lot_id: x.lot.id, lot_no: x.lot.lot_no, expiry_date: x.lot.expiry_date, location_id: x.c.location_id, location_name: locs.get(x.c.location_id)?.name ?? '',
    qty: x.c.qty, input_qty: x.c.input_qty, input_unit_name: x.c.input_unit_id ? units.get(x.c.input_unit_id)?.name ?? null : null, status: x.c.status, fefo_rank: x.c.fefo_rank, override_reason: x.c.override_reason,
  });
  const lines = (ver ? bomLinesOf(db, ver.id) : []).map((l) => {
    const comp = items.get(l.component_item_id)!;
    const cu = units.get(comp.base_unit_id)!;
    const planned = ver ? bomLineNeed(expected, { componentItemId: l.component_item_id, qty: l.qty, lossRatePermille: l.loss_rate_permille }, ver.base_output_qty, comp.item_type) : 0;
    const mine = active.filter((x) => x.c.bom_line_id === l.id);
    const ok = mine.reduce((s, x) => s + x.c.qty, 0);
    const remaining = Math.max(planned - ok, 0);
    // 保留で解放された投入（D-21）：下書きに「投入ロットが保留されました。別のロットを選んでください」を出す
    const heldNotices = draft && remaining > 0
      ? [...new Set(cons.filter((x) => x.c.bom_line_id === l.id && x.c.status === 'released' && x.lot.status === 'hold').map((x) => x.lot.lot_no))].map((no) => `投入ロット ${no} が保留されました。別のロットを選んでください`)
      : [];
    let proposal: { picks: unknown[]; shortage: number } | null = null;
    let candidates: unknown[] = [];
    let unusable: { lot_no: string; reasons: string[] }[] = [];
    if (draft) {
      const { sorted, rejected } = usableCandidates(db, comp.id, r.business_date);
      const ranks = fefoRanks(sorted);
      const p = proposeConsumption(sorted, remaining);
      proposal = {
        shortage: p.shortage,
        picks: p.picks.map((k) => { const c = sorted.find((x) => x.lotId === k.lotId && x.locationId === k.locationId)!; return { lot_id: k.lotId, lot_no: c.lotNo, location_id: k.locationId, location_name: c.locationName, expiry_date: c.expiryDate, qty: k.qty }; }),
      };
      candidates = sorted.map((c) => ({ lot_id: c.lotId, lot_no: c.lotNo, location_id: c.locationId, location_name: c.locationName, expiry_date: c.expiryDate, made_on: c.madeOn, free_qty: c.free, fefo_rank: ranks.get(c.lotId) }));
      unusable = rejected.map((x) => ({ lot_no: x.lot.lot_no, reasons: x.reasons.map((z) => z.label) }));
    }
    return {
      bom_line_id: l.id, seq: l.seq, component: { id: comp.id, code: comp.code, name: comp.name, item_type: comp.item_type, unit_name: cu.name, base_unit_id: comp.base_unit_id },
      loss_rate_permille: l.loss_rate_permille, planned_qty: planned, ok_qty: ok, remaining_qty: remaining, notices: heldNotices, consumptions: mine.map(fmtCons), proposal, candidates, unusable,
    };
  });
  const rework = active.filter((x) => x.c.bom_line_id === null).map(fmtCons);
  let reworkCandidates: unknown[] = [];
  if (draft && !stale) {
    const { sorted } = usableCandidates(db, o.item_id, r.business_date);
    const ranks = fefoRanks(sorted);
    reworkCandidates = sorted.map((c) => ({ fefo_rank: ranks.get(c.lotId), lot_id: c.lotId, lot_no: c.lotNo, location_id: c.locationId, location_name: c.locationName, expiry_date: c.expiryDate, free_qty: c.free }));
  }
  const lot = r.status === 'confirmed' ? db.select().from(schema.lots).where(eq(schema.lots.production_result_id, r.id)).get() : undefined;
  return {
    business_date: T,
    result: {
      id: r.id, status: r.status, start_kind: r.start_kind, business_date: r.business_date, started_at: r.started_at, finished_at: r.finished_at, expected_qty: draft ? r.good_qty : null, good_qty: draft ? enteredGood : r.good_qty, defect_qty: draft ? enteredDefect : r.defect_qty,
      good_input: r.good_input, defect_input: r.defect_input, defect_reason: r.defect_reason, note: r.note, revision_no: r.revision_no, worker_id: r.worker_id, changeover_check_id: r.changeover_check_id,
    },
    stale, input_error: inputError, stale_message: stale ? staleDraftMessage(r.business_date, T) : null,
    order: {
      id: o.id, order_no: o.order_no, status: o.status, release_no: o.release_no, planned_date: o.planned_date, planned_qty: o.planned_qty, registered_good_qty: registeredGood(db, o.id),
      item: { id: item.id, code: item.code, name: item.name, is_set: item.is_set, unit_name: unit.name, base_unit_id: item.base_unit_id },
      version: ver ? { id: ver.id, version_no: ver.version_no, base_output_qty: ver.base_output_qty, shelf_life_days: ver.shelf_life_days } : null,
      line: line ? { id: line.id, code: line.code, name: line.name } : null, allergen_names: allergenNames(db, o.allergen_ids),
    },
    lines, rework_consumptions: rework, rework_candidates: reworkCandidates,
    // D-46：詰め合わせの良品として登録できる箱数（下書きの現在の投入から）。画面の案内と登録ボタンの制御に使う（APIでも検証する）
    set_limit: ver && item.is_set ? (() => {
      const s = setLimitOf(db, o, ver, active.map((x) => ({ bom_line_id: x.c.bom_line_id, item_id: x.lot.item_id, qty: x.c.qty })));
      return s ? { limit: s.limit, limiting_item: s.limitingName, unit_name: s.unitName } : null;
    })() : null,
    lot: lot ? { id: lot.id, lot_no: lot.lot_no, expiry_date: lot.expiry_date, usable_from: lot.usable_from, allergen_names: allergenNames(db, lot.allergen_ids) } : null,
  };
}

/** T03 を開く前の指示の状況（開始できるか、下書き・登録済みの実績） */
export function orderWork(db: Db, orderId: number, T: string) {
  const o = orderOr404(db, orderId);
  const item = itemOf(db, o.item_id);
  const unit = db.select().from(schema.units).where(eq(schema.units.id, item.base_unit_id)).get()!;
  const line = o.production_line_id !== null ? db.select().from(schema.production_lines).where(eq(schema.production_lines.id, o.production_line_id)).get() : undefined;
  const ver = o.bom_version_id !== null ? db.select().from(schema.bom_versions).where(eq(schema.bom_versions.id, o.bom_version_id)).get() : undefined;
  const results = db.select().from(schema.production_results).where(eq(schema.production_results.production_order_id, o.id)).orderBy(schema.production_results.id).all();
  const draft = results.find((x) => x.status === 'draft') ?? null;
  const lots = new Map(db.select().from(schema.lots).where(inArray(schema.lots.production_result_id, results.map((x) => x.id).concat(-1))).all().map((l) => [l.production_result_id!, l] as const));
  const kind: StartKind | null = o.status === 'released' ? 'new' : o.status === 'in_progress' ? 'continue' : null;
  const j = kind && !draft ? judgeStartFor(db, o, kind, T) : null;
  return {
    business_date: T,
    order: {
      id: o.id, order_no: o.order_no, status: o.status, release_no: o.release_no, planned_date: o.planned_date, planned_qty: o.planned_qty, registered_good_qty: registeredGood(db, o.id),
      item: { id: item.id, code: item.code, name: item.name, is_set: item.is_set, unit_name: unit.name, base_unit_id: item.base_unit_id },
      version_no: ver?.version_no ?? null, line: line ? { id: line.id, code: line.code, name: line.name } : null, allergen_names: allergenNames(db, o.allergen_ids),
    },
    draft: draft ? { id: draft.id, business_date: draft.business_date, stale: isDraftStale(draft.business_date, T) } : null,
    start: j ? { kind, ok: j.ok, blockers: j.blockers, changeover: { required: j.changeover.required, state: j.changeover.state, removed_names: allergenNames(db, j.changeover.removedAllergenIds) } } : null,
    results: results.filter((x) => x.status === 'confirmed').map((x) => ({
      id: x.id, business_date: x.business_date, finished_at: x.finished_at, good_qty: x.good_qty, defect_qty: x.defect_qty, revision_no: x.revision_no,
      lot_id: lots.get(x.id)?.id ?? null, lot_no: lots.get(x.id)?.lot_no ?? null, expiry_date: lots.get(x.id)?.expiry_date ?? null,
    })),
  };
}

// ===================== T01：現場トップ =====================

export function floorBoard(db: Db, lineId: number | null, T: string) {
  const lines = db.select().from(schema.production_lines).where(eq(schema.production_lines.is_active, true)).orderBy(schema.production_lines.code).all();
  const line = lines.find((l) => l.id === lineId) ?? lines[0] ?? null;
  if (!line) return { business_date: T, lines: [], line: null, cards: [] };
  const orders = db.select().from(schema.production_orders).where(and(eq(schema.production_orders.production_line_id, line.id), inArray(schema.production_orders.status, ['released', 'in_progress']))).all();
  const units = new Map(db.select().from(schema.units).all().map((u) => [u.id, u] as const));
  const versions = new Map(db.select().from(schema.bom_versions).all().map((v) => [v.id, v] as const));
  const cards = orders
    .filter((o) => o.status === 'in_progress' || o.planned_date <= T)
    .map((o) => {
      const item = itemOf(db, o.item_id);
      const draft = db.select().from(schema.production_results).where(and(eq(schema.production_results.production_order_id, o.id), eq(schema.production_results.status, 'draft'))).get() ?? null;
      const registered = registeredGood(db, o.id);
      const base = {
        order_id: o.id, order_no: o.order_no, item_id: item.id, item_code: item.code, item_name: item.name, is_set: item.is_set, unit_name: units.get(item.base_unit_id)?.name ?? '',
        planned_qty: o.planned_qty, registered_qty: registered, planned_date: o.planned_date, status: o.status, release_no: o.release_no, sequence: o.sequence,
        version_no: o.bom_version_id ? versions.get(o.bom_version_id)?.version_no ?? null : null, allergen_names: allergenNames(db, o.allergen_ids),
      };
      if (o.status === 'in_progress') {
        const j = draft ? null : judgeStartFor(db, o, 'continue', T);
        return {
          ...base, kind: 'in_progress' as const, draft: draft ? { id: draft.id, business_date: draft.business_date, stale: isDraftStale(draft.business_date, T) } : null,
          action: draft ? (isDraftStale(draft.business_date, T) ? 'resume_stale' : 'resume') : 'continue', can_start: draft ? true : !!j?.ok, blocked_reason: j && !j.ok ? j.blockers[0]!.message : null, blocked_code: j && !j.ok ? j.blockers[0]!.code : null,
          changeover: j ? { required: j.changeover.required, state: j.changeover.state, removed_names: allergenNames(db, j.changeover.removedAllergenIds) } : null,
        };
      }
      const j = judgeStartFor(db, o, 'new', T);
      const overdue = o.planned_date < T;
      return {
        ...base, kind: overdue ? ('overdue' as const) : ('today' as const), draft: null, action: overdue ? 'none' : 'start', can_start: j.ok, blocked_reason: j.ok ? null : j.blockers[0]!.message, blocked_code: j.ok ? null : j.blockers[0]!.code,
        changeover: { required: j.changeover.required, state: j.changeover.state, removed_names: allergenNames(db, j.changeover.removedAllergenIds) },
      };
    })
    // ラインで製造中の指示は先頭に固定表示。その後は順番 → 指示番号
    .sort((a, b) => Number(b.kind === 'in_progress') - Number(a.kind === 'in_progress') || Number(a.kind === 'overdue') - Number(b.kind === 'overdue') || a.sequence - b.sequence || (a.order_no < b.order_no ? -1 : 1));
  return { business_date: T, lines: lines.map((l) => ({ id: l.id, code: l.code, name: l.name })), line: { id: line.id, code: line.code, name: line.name, changeover_mode: line.changeover_mode }, cards };
}

// ===================== T03：下書きの保存 =====================

export function saveDraft(handleDb: Db, user: AuthUser, resultId: number, body: {
  expected_value?: string; expected_unit_id?: number; good_input?: Record<string, number>; defect_input?: Record<string, number>; defect_reason?: string; note?: string;
}, T: string) {
  return handleDb.transaction((tx0) => {
    const db = tx(tx0);
    const r = resultOr404(db, resultId);
    if (r.status !== 'draft') throw new HttpError(409, '下書きだけ保存できます');
    if (isDraftStale(r.business_date, T)) throw NO_STALE_ERR(r, T);
    const o = orderOr404(db, r.production_order_id);
    const patch: Partial<typeof schema.production_results.$inferInsert> = { updated_by: user.id };
    if (body.expected_value !== undefined) {
      if (body.expected_unit_id === undefined) throw new HttpError(422, '出来高見込みの単位を選んでください');
      const q = toBase(db, o.item_id, body.expected_value, body.expected_unit_id, '出来高見込み：').qty;
      if (q <= 0) throw new HttpError(422, '出来高見込みは0より大きい値にしてください');
      patch.good_qty = q; // 下書きの間の good_qty は出来高見込み（4.3に専用の列がないため。登録で実際の良品数に置き換える）
    }
    if (body.good_input !== undefined) patch.good_input = countsToQty(db, o.item_id, body.good_input, '良品').input;
    if (body.defect_input !== undefined) patch.defect_input = countsToQty(db, o.item_id, body.defect_input, '不良').input;
    if (body.defect_reason !== undefined) patch.defect_reason = body.defect_reason;
    if (body.note !== undefined) patch.note = body.note;
    db.update(schema.production_results).set(patch).where(eq(schema.production_results.id, r.id)).run();
    return resultOr404(db, r.id);
  });
}

// ===================== T03：投入OK（投入予約）・解放 =====================

function ensureDraftWritable(db: Db, r: ResultRow, T: string) {
  if (r.status !== 'draft') throw new HttpError(409, '下書きだけ操作できます');
  if (isDraftStale(r.business_date, T)) throw NO_STALE_ERR(r, T);
}

export function consumeOk(handleDb: Db, user: AuthUser, resultId: number, body: {
  expected_picks?: number[][]; bom_line_id?: number | null; proposed?: boolean; lot_id?: number; location_id?: number | null; input_value?: string; input_unit_id?: number; override_reason?: string;
}, T: string) {
  return handleDb.transaction((tx0) => {
    const db = tx(tx0);
    const r = resultOr404(db, resultId);
    ensureDraftWritable(db, r, T);
    const o = orderOr404(db, r.production_order_id);
    if (o.bom_version_id === null) throw new HttpError(409, '配合の版が固定されていない指示です');
    const ver = db.select().from(schema.bom_versions).where(eq(schema.bom_versions.id, o.bom_version_id)).get()!;
    const lines = bomLinesOf(db, ver.id);
    const created: { id: number; lot_no: string; qty: number }[] = [];

    const picks: number[][] = [];
    const reserve = (lotId: number, locationId: number, qty: number, bomLineId: number | null, rank: number, override: string | null, input: { qty: number; unit: number } | null) => {
      // 自動提案と空欄時の残量も、手入力と同じ整数個の制約に従う。
      if (qty % 1000 !== 0) {
        const lot = db.select().from(schema.lots).where(eq(schema.lots.id, lotId)).get()!;
        if (itemUnitCtx(db, lot.item_id).baseIsCount)
          throw new HttpError(422, `${itemOf(db, lot.item_id).name}の提案量に端数があります。「ロット変更」で整数の数量を入力してください`);
      }
      if (bomLineId != null) picks.push([bomLineId, lotId, locationId, qty]);
      reserveStock(db, lotId, locationId, 'reserved', qty, user.id); // 実在庫 ≥ 引当＋投入予約 を満たさなければ StockError（409）
      const row = db.insert(schema.production_consumptions).values({
        production_result_id: r.id, bom_line_id: bomLineId, lot_id: lotId, location_id: locationId, qty, input_qty: input?.qty ?? null, input_unit_id: input?.unit ?? null,
        status: 'reserved', fefo_rank: rank, override_reason: override, created_by: user.id, updated_by: user.id,
      }).returning().get();
      created.push({ id: row.id, lot_no: db.select().from(schema.lots).where(eq(schema.lots.id, lotId)).get()!.lot_no, qty });
    };
    const lineOf = (id: number | null | undefined) => {
      if (id == null) return null;
      const l = lines.find((x) => x.id === id);
      if (!l) throw new HttpError(422, 'この指示の配合明細ではありません');
      return l;
    };
    const planned = (l: (typeof lines)[number]) => {
      const comp = itemOf(db, l.component_item_id);
      return bomLineNeed(r.good_qty, { componentItemId: l.component_item_id, qty: l.qty, lossRatePermille: l.loss_rate_permille }, ver.base_output_qty, comp.item_type);
    };
    const okQty = (lineId: number) => db.select({ q: sql<number>`coalesce(sum(${schema.production_consumptions.qty}), 0)` }).from(schema.production_consumptions)
      .where(and(eq(schema.production_consumptions.production_result_id, r.id), eq(schema.production_consumptions.bom_line_id, lineId), inArray(schema.production_consumptions.status, ['reserved', 'consumed']))).get()!.q;

    if (body.proposed) {
      if (r.good_qty <= 0) throw new HttpError(422, '出来高見込みが0です。出来高見込みを入力してから投入OKにしてください');
      // 提案どおり：配合明細の残りをFEFO提案どおりに確保する（足りなければ次のロットを自動で足す。逸脱扱いにしない：D-05）
      const targets = body.bom_line_id != null ? [lineOf(body.bom_line_id)!] : lines;
      const shortages: string[] = [];
      for (const l of targets) {
        const remaining = Math.max(planned(l) - okQty(l.id), 0);
        if (remaining === 0) continue;
        const comp = itemOf(db, l.component_item_id);
        const { sorted } = usableCandidates(db, comp.id, r.business_date);
        const p = proposeConsumption(sorted, remaining);
        if (p.shortage > 0) { shortages.push(`${comp.name}（不足 ${formatMilli(p.shortage)}）`); continue; }
        for (const k of p.picks) reserve(k.lotId, k.locationId, k.qty, l.id, 1, null, null);
      }
      // 表示されたロット・場所・数量から変わったら予約を全てロールバックする。
      if (body.expected_picks && JSON.stringify(picks) !== JSON.stringify(body.expected_picks))
        throw new HttpError(409, '投入の提案が変わりました。最新のロットと数量を確認してください');
      if (shortages.length) throw new HttpError(409, `使えるロットの在庫が足りません：${shortages.join('、')}`);
      if (created.length === 0) throw new HttpError(409, 'すべての原材料が予定使用量まで確保済みです');
      writeAudit(db, { user_id: user.id, action: 'update', entity: 'production_results', entity_id: r.id, reason: '投入OK（提案どおり）', after: { reserved: created } });
      return { created };
    }

    // 手動選択（ロット変更・QR読取）
    if (body.lot_id === undefined) throw new HttpError(422, 'ロットを選んでください');
    const lot = db.select().from(schema.lots).where(eq(schema.lots.id, body.lot_id)).get();
    if (!lot) throw new HttpError(404, 'ロットが見つかりません');
    let line = lineOf(body.bom_line_id);
    if (line && line.component_item_id !== lot.item_id) throw new HttpError(422, 'そのロットはこの配合明細の品目ではありません');
    if (!line) {
      // 配合外の投入は、同じ品目の手直し品の再投入だけ（D-12）
      if (!isReworkInput(lot.item_id, o.item_id)) {
        const m = lines.find((x) => x.component_item_id === lot.item_id);
        if (!m) throw new HttpError(422, '配合にない品目です。配合外の投入は、同じ品目の手直し品の再投入だけ認められます（D-12）');
        line = m;
      }
    }
    const targetItemId = lot.item_id;
    const { sorted, rejected } = usableCandidates(db, targetItemId, r.business_date);
    const mine = sorted.filter((c) => c.lotId === lot.id && (body.location_id == null || c.locationId === body.location_id));
    if (mine.length === 0) {
      // 使えない理由を示して拒否する（保留・期限未確認・期限切れ・使用可能日前・在庫なし。提案外の理由では越えられない：D-05・D-21）
      const rej = rejected.find((x) => x.lot.id === lot.id);
      const reasons = rej ? rej.reasons.map((z) => z.label) : ['このロットの利用可能な在庫がありません（引当・投入予約済み、または在庫なし）'];
      throw new HttpError(409, `ロット ${lot.lot_no} は投入できません：${reasons.join('、')}`, { code: 'lot_unusable', reasons });
    }
    const pick = mine[0]!; // FEFOの並び（場所は既定場所 → その他）で先頭
    let qty: number;
    let input: { qty: number; unit: number } | null = null;
    if (body.input_value !== undefined) {
      if (body.input_unit_id === undefined) throw new HttpError(422, '数量の単位を選んでください');
      const b = toBase(db, targetItemId, body.input_value, body.input_unit_id, '');
      qty = b.qty; input = { qty: b.inputQty, unit: body.input_unit_id };
    } else {
      const remaining = line ? Math.max(planned(line) - okQty(line.id), 0) : 0;
      if (line && remaining === 0) throw new HttpError(409, '予定使用量まで確保済みです。追加する場合は数量を指定してください');
      qty = Math.min(remaining > 0 ? remaining : pick.free, pick.free);
    }
    if (qty <= 0) throw new HttpError(422, '投入数量は0より大きい値にしてください');
    if (qty > pick.free) throw new HttpError(409, `利用可能数が足りません（ロット ${lot.lot_no}、利用可能 ${formatMilli(pick.free)}）`);
    // FEFO順位（ロット単位。使える候補ロットの中での順位）。1以外は提案外 → 理由が必須（D-05）
    const rank = fefoRanks(sorted).get(lot.id)!;
    if (rank > 1 && (!body.override_reason || body.override_reason.trim() === ''))
      throw new HttpError(422, `提案外のロットです（FEFOの第${rank}候補）。理由を選んでください`, { code: 'override_reason_required', fefo_rank: rank });
    reserve(lot.id, pick.locationId, qty, line?.id ?? null, rank, rank > 1 ? body.override_reason!.trim() : null, input);
    writeAudit(db, {
      user_id: user.id, action: 'update', entity: 'production_results', entity_id: r.id, reason: rank > 1 ? `投入OK（提案外：${body.override_reason}）` : '投入OK',
      after: { reserved: created, fefo_rank: rank },
    });
    return { created };
  });
}

/** 投入OKを取り消す（ロット変更の前段）。投入予約を解放する */
export function releaseConsumption(handleDb: Db, user: AuthUser, resultId: number, consumptionId: number, T: string) {
  return handleDb.transaction((tx0) => {
    const db = tx(tx0);
    const r = resultOr404(db, resultId);
    ensureDraftWritable(db, r, T);
    const c = db.select().from(schema.production_consumptions).where(and(eq(schema.production_consumptions.id, consumptionId), eq(schema.production_consumptions.production_result_id, r.id))).get();
    if (!c) throw new HttpError(404, '投入が見つかりません');
    if (c.status !== 'reserved') throw new HttpError(409, '投入予約中のものだけ取り消せます');
    reserveStock(db, c.lot_id, c.location_id, 'reserved', -c.qty, user.id);
    db.update(schema.production_consumptions).set({ status: 'released', updated_by: user.id }).where(eq(schema.production_consumptions.id, c.id)).run();
    writeAudit(db, { user_id: user.id, action: 'update', entity: 'production_results', entity_id: r.id, reason: '投入OKの取消（ロット変更）', before: { consumption_id: c.id, lot_id: c.lot_id, qty: c.qty }, after: { status: 'released' } });
    return { ok: true };
  });
}

// ===================== T03：今回分を登録 =====================

export function registerResult(handleDb: Db, user: AuthUser, resultId: number, T: string, body: z.infer<typeof registerInput> = {}) {
  return handleDb.transaction((tx0) => {
    const db = tx(tx0);
    // T03の最終入力と登録をまとめ、保存から登録までの間の別端末による上書きを防ぐ。
    if (body.output) saveDraft(db, user, resultId, body.output, T);
    const r = resultOr404(db, resultId);
    if (r.status !== 'draft') throw new HttpError(409, '下書きだけ登録できます');
    // 同じトランザクション内で、下書きの製造日が業務日付と同じことを確かめる（違えば登録しない：D-13）
    if (isDraftStale(r.business_date, T)) throw NO_STALE_ERR(r, T);
    const o = orderOr404(db, r.production_order_id);
    if (o.status !== 'in_progress') throw new HttpError(409, '製造中の指示だけ登録できます');
    const item = itemOf(db, o.item_id);
    const ver = o.bom_version_id !== null ? db.select().from(schema.bom_versions).where(eq(schema.bom_versions.id, o.bom_version_id)).get() : undefined;
    if (!ver) throw new HttpError(409, '配合の版が固定されていない指示です');
    const line = db.select().from(schema.production_lines).where(eq(schema.production_lines.id, o.production_line_id!)).get()!;

    // 出来高：登録時の換算で基準単位にする（保存した入力の内訳から再計算）。良品は1個以上、不良があれば理由が要る
    const good = countsToQty(db, o.item_id, r.good_input ?? {}, '良品');
    const defect = countsToQty(db, o.item_id, r.defect_input ?? {}, '不良');
    if (good.qty <= 0) throw new HttpError(422, '良品数を入力してください');
    if (defect.qty > 0 && r.defect_reason.trim() === '') throw new HttpError(422, '不良があるときは不良理由を選んでください');

    const cons = db.select({ c: schema.production_consumptions, lot: schema.lots }).from(schema.production_consumptions)
      .innerJoin(schema.lots, eq(schema.lots.id, schema.production_consumptions.lot_id))
      .where(and(eq(schema.production_consumptions.production_result_id, r.id), eq(schema.production_consumptions.status, 'reserved'))).all();
    if (body.expected_reservations) {
      const expected = new Set(body.expected_reservations);
      if (expected.size !== cons.length || cons.some(({ c }) => !expected.has(c.id)))
        throw new HttpError(409, '投入予約が変わりました。保留・取消や追加の有無を確認し、投入を見直してください');
    }
    const lines = bomLinesOf(db, ver.id);
    const uncovered = lines.filter((l) => !cons.some((x) => x.c.bom_line_id === l.id)).map((l) => itemOf(db, l.component_item_id).name);
    if (uncovered.length) throw new HttpError(422, `投入OKが済んでいない原材料があります：${uncovered.join('、')}`);
    // D-46：詰め合わせは、実投入した構成品（資材を含む）から作れる箱数までしか良品にできない。不良は含めない
    assertWithinSetLimit(db, o, ver, cons.map(({ c, lot }) => ({ bom_line_id: c.bom_line_id, item_id: lot.item_id, qty: c.qty })), good.qty);

    // 投入ロットを製造日（＝業務日付）で再判定する。1件でも不可なら全体を確定しない（D-21）
    const problems: string[] = [];
    for (const { c, lot } of cons) {
      const b = db.select().from(schema.inventory_balances).where(and(eq(schema.inventory_balances.lot_id, c.lot_id), eq(schema.inventory_balances.location_id, c.location_id))).get();
      const res = checkLotUsable({
        lot: lotLite(lot), balance: b ? { qty: b.qty, allocatedQty: b.allocated_qty, reservedQty: b.reserved_qty } : null, purpose: 'consume', targetDate: r.business_date, needQty: c.qty, ownHeldQty: c.qty,
      });
      if (!res.usable) problems.push(`${lot.lot_no}：${res.reasons.map((x) => x.label).join('、')}`);
    }
    if (problems.length) throw new HttpError(409, `投入できないロットがあります（${problems.join(' / ')}）。ロットを変更してください`, { code: 'lot_unusable_at_register', problems });

    // 製品ロットの期限・使用可能日・含有（D-03・D-12・D-22・D-29）
    const manual = db.select().from(schema.item_allergens).where(and(eq(schema.item_allergens.item_id, item.id), eq(schema.item_allergens.source, 'manual'))).all().map((x) => x.allergen_id);
    const calc = computeProductLot({
      madeOn: r.business_date, leadDays: item.lead_days, expiryType: item.expiry_type, isSet: item.is_set, shelfLifeDays: ver.shelf_life_days ?? item.shelf_life_days,
      consumed: cons.map(({ lot }) => ({ expiryDate: lot.expiry_date, allergenIds: lot.allergen_ids })), manualAllergenIds: manual,
    });
    if (!calc.ok) throw new HttpError(409, calc.message);
    const beyond = allergensBeyondPlan(calc.allergenIds, o.allergen_ids);
    if (beyond.length) throw new HttpError(409, `投入ロットの含有アレルゲン（${allergenNames(db, beyond).join('・')}）が指示の想定を超えています。登録を止めました。製造責任者に知らせてください`, { code: 'allergen_beyond_plan', allergen_ids: beyond });

    const loc = line.output_location_id ?? item.default_location_id;
    if (loc == null) throw new HttpError(422, '製品の入庫先がありません');
    const existing = db.select({ n: schema.lots.lot_no }).from(schema.lots).all().map((x) => x.n);
    const lotNo = productLotNo(r.business_date, line.code, nextProductSeq(r.business_date, line.code, existing));
    const now = nowIso();

    // 投入予約を払出しに変える（予約を先に減らし、続けて consume の受払：不変条件を保つ）
    for (const { c } of cons) {
      reserveStock(db, c.lot_id, c.location_id, 'reserved', -c.qty, user.id);
      postStockTx(db, { tx_type: 'consume', lot_id: c.lot_id, location_id: c.location_id, qty: -c.qty, ref_type: 'production_consumptions', ref_id: c.id, input_qty: c.input_qty, input_unit_id: c.input_unit_id, user_id: user.id, occurred_at: now });
      db.update(schema.production_consumptions).set({ status: 'consumed', updated_by: user.id }).where(eq(schema.production_consumptions.id, c.id)).run();
    }
    const lot = db.insert(schema.lots).values({
      lot_no: lotNo, item_id: item.id, origin: 'produced', production_result_id: r.id, made_on: r.business_date,
      expiry_type: item.expiry_type, expiry_date: calc.expiryDate, usable_from: calc.usableFrom, expiry_confirmed: true,
      expiry_basis: item.is_set ? '構成ロットの最短期限（詰め合わせ：D-22）' : calc.expiryDate === null ? null : '製造日＋期限日数（D-03）',
      // 含有は実際に投入したロットから計算した確定値（D-12・D-36）。製造の記録（実績への参照）が確認の記録（D-38）
      allergen_ids: calc.allergenIds, allergens_confirmed: true, allergens_confirmed_by: user.id, allergens_confirmed_at: now,
      status: 'available', created_by: user.id, updated_by: user.id,
    }).returning().get();
    postStockTx(db, { tx_type: 'produce', lot_id: lot.id, location_id: loc, qty: good.qty, ref_type: 'production_results', ref_id: r.id, input_qty: null, input_unit_id: null, user_id: user.id, occurred_at: now });
    db.update(schema.production_results).set({
      status: 'confirmed', finished_at: now, good_qty: good.qty, defect_qty: defect.qty, good_input: good.input, defect_input: defect.input, worker_id: r.worker_id ?? user.id, updated_by: user.id,
    }).where(eq(schema.production_results.id, r.id)).run();
    writeAudit(db, {
      user_id: user.id, action: 'create', entity: 'lots', entity_id: lot.id, reason: `今回分を登録（${o.order_no}）`,
      after: { lot_no: lotNo, result_id: r.id, good_qty: good.qty, defect_qty: defect.qty, expiry_date: calc.expiryDate, usable_from: calc.usableFrom, allergen_ids: calc.allergenIds, consumed_lots: cons.map((x) => x.lot.lot_no) },
    });
    return { result_id: r.id, lot_id: lot.id, lot_no: lotNo, good_qty: good.qty, defect_qty: defect.qty, expiry_date: calc.expiryDate, usable_from: calc.usableFrom, allergen_names: allergenNames(db, calc.allergenIds), registered_good_qty: registeredGood(db, o.id) };
  });
}

// ===================== 実績の訂正（製造責任者：D-13、3.6） =====================

export function correctResult(handleDb: Db, user: AuthUser, resultId: number, body: {
  expected_revision?: number; reason: string; good_input?: Record<string, number>; defect_input?: Record<string, number>; defect_reason?: string;
  consumptions?: { id: number; lot_id?: number; location_id?: number; input_value?: string; input_unit_id?: number }[];
}) {
  return handleDb.transaction((tx0) => {
    const db = tx(tx0);
    const r = resultOr404(db, resultId);
    if (r.status !== 'confirmed') throw new HttpError(409, '登録済みの実績だけ訂正できます');
    if (body.expected_revision !== undefined && body.expected_revision !== r.revision_no)
      throw new HttpError(409, '別の訂正が登録されています。実績を開き直してください');
    const o = orderOr404(db, r.production_order_id);
    if (o.status === 'cancelled') throw new HttpError(409, '取消の指示の実績は訂正できません');
    const item = itemOf(db, o.item_id);
    const lot = db.select().from(schema.lots).where(eq(schema.lots.production_result_id, r.id)).get();
    if (!lot) throw new HttpError(409, '製品ロットが見つかりません');
    const ver = db.select().from(schema.bom_versions).where(eq(schema.bom_versions.id, o.bom_version_id!)).get()!;
    const now = nowIso();

    // ---- 新しい出来高 ----
    // 内訳が同じなら入数変更後も登録時の換算を維持する（D-09）。
    const corrected = (value: Record<string, number> | undefined, old: ResultRow['good_input'], qty: number, label: string) => {
      const input = old ?? {};
      if (value === undefined || [...new Set([...Object.keys(input), ...Object.keys(value)])]
        .every((k) => (input[k] ?? 0) === (value[k] ?? 0))) return { qty, input };
      return countsToQty(db, o.item_id, value, label);
    };
    const newGood = corrected(body.good_input, r.good_input, r.good_qty, '良品');
    const newDefect = corrected(body.defect_input, r.defect_input, r.defect_qty, '不良');
    const newReason = body.defect_reason ?? r.defect_reason;
    if (newGood.qty <= 0) throw new HttpError(422, '良品数は1個以上にしてください（出来高をなくす場合は製品ロットを廃棄してください）');
    if (newDefect.qty > 0 && newReason.trim() === '') throw new HttpError(422, '不良があるときは不良理由を選んでください');

    // ---- 投入の訂正（既存行の量・ロット・場所） ----
    const allCons = db.select().from(schema.production_consumptions).where(and(eq(schema.production_consumptions.production_result_id, r.id), eq(schema.production_consumptions.status, 'consumed'))).all();
    interface Change { before: ConsumptionRow; lotId: number; locationId: number; qty: number; inputQty: number | null; inputUnitId: number | null }
    const changes: Change[] = [];
    const seen = new Set<number>();
    for (const ch of body.consumptions ?? []) {
      if (seen.has(ch.id)) throw new HttpError(422, '同じ投入行を複数回訂正できません');
      seen.add(ch.id);
      const c = allCons.find((x) => x.id === ch.id);
      if (!c) throw new HttpError(422, `投入（ID ${ch.id}）はこの実績の払出し済みの投入ではありません`);
      const lotId = ch.lot_id ?? c.lot_id;
      const locationId = ch.location_id ?? (lotId === c.lot_id ? c.location_id : -1);
      const oldLot = db.select().from(schema.lots).where(eq(schema.lots.id, c.lot_id)).get()!;
      const nl = db.select().from(schema.lots).where(eq(schema.lots.id, lotId)).get();
      if (!nl) throw new HttpError(404, '差し替え先のロットが見つかりません');
      if (nl.item_id !== oldLot.item_id) throw new HttpError(422, '差し替えられるのは同じ品目のロットだけです');
      let qty = c.qty;
      let inputQty = c.input_qty, inputUnitId = c.input_unit_id;
      if (ch.input_value !== undefined) {
        if (ch.input_unit_id === undefined) throw new HttpError(422, '投入量の単位を選んでください');
        const b = toBase(db, nl.item_id, ch.input_value, ch.input_unit_id, '投入量：');
        qty = b.qty; inputQty = b.inputQty; inputUnitId = ch.input_unit_id;
      }
      if (qty <= 0) throw new HttpError(422, '投入量は0より大きい値にしてください');
      let loc = locationId;
      if (loc === -1) {
        // 差し替え先の場所：場所を指定しなければ、使える（ロット×場所）のうちFEFOの先頭
        const cands = usableCandidates(db, nl.item_id, r.business_date).sorted.filter((x) => x.lotId === nl.id);
        if (!cands.length) {
          const chk = checkLotUsable({ lot: lotLite(nl), purpose: 'consume', targetDate: r.business_date }).reasons.map((z) => z.label);
          throw new HttpError(409, `差し替え先のロット ${nl.lot_no} は使えません：${chk.length ? chk.join('、') : '利用可能な在庫がありません'}`);
        }
        loc = cands[0]!.locationId;
      }
      const same = nl.id === c.lot_id && loc === c.location_id;
      if (same && qty === c.qty && inputQty === c.input_qty && inputUnitId === c.input_unit_id) continue;
      // 差し替えも同一ロットの追加払出しも元の製造日で検査。減量による戻しは対象外。
      const needQty = same ? qty - c.qty : qty;
      if (needQty > 0) {
        const b = db.select().from(schema.inventory_balances).where(and(eq(schema.inventory_balances.lot_id, nl.id), eq(schema.inventory_balances.location_id, loc))).get();
        const res = checkLotUsable({ lot: lotLite(nl), balance: b ? { qty: b.qty, allocatedQty: b.allocated_qty, reservedQty: b.reserved_qty } : null, purpose: 'consume', targetDate: r.business_date, needQty });
        if (!res.usable) throw new HttpError(409, `ロット ${nl.lot_no} は使えません：${res.reasons.map((z) => z.label).join('、')}`);
      }
      changes.push({ before: c, lotId: nl.id, locationId: loc, qty, inputQty, inputUnitId });
    }

    // ---- 期限・含有が変わる訂正の拒否（投入を差し替える場合：D-13） ----
    const swapped = changes.some((x) => x.lotId !== x.before.lot_id);
    if (swapped) {
      // 4.4項7。訂正先から投入を逆にたどって自分に戻る場合、実在しない循環になる。
      // UNION で訪問済みロットを除き、同じ製造日の無関係なロットは除外しない。
      for (const ch of changes) {
        if (ch.before.lot_id === ch.lotId) continue;
        const cycle = db.get(sql`WITH RECURSIVE sources(id) AS (
          SELECT ${ch.lotId}
          UNION
          SELECT c.lot_id FROM sources s JOIN lots l ON l.id = s.id
            JOIN production_results r ON r.id = l.production_result_id AND r.status = 'confirmed'
            JOIN production_consumptions c ON c.production_result_id = r.id AND c.status = 'consumed'
        ) SELECT id FROM sources WHERE id = ${lot.id} LIMIT 1`);
        if (cycle) throw new HttpError(409, 'この製品ロット自身、またはこの製品を使って作ったロットは投入できません');
      }

      const manual = db.select().from(schema.item_allergens).where(and(eq(schema.item_allergens.item_id, item.id), eq(schema.item_allergens.source, 'manual'))).all().map((x) => x.allergen_id);
      const after = new Map(allCons.map((c) => [c.id, c.lot_id] as const));
      for (const ch of changes) after.set(ch.before.id, ch.lotId);
      const lotsById = new Map(db.select().from(schema.lots).where(inArray(schema.lots.id, [...new Set(after.values())])).all().map((l) => [l.id, l] as const));
      const recomputed = computeProductLot({
        madeOn: lot.made_on, leadDays: item.lead_days, expiryType: lot.expiry_type, isSet: item.is_set, shelfLifeDays: ver.shelf_life_days ?? item.shelf_life_days,
        consumed: [...after.values()].map((id) => ({ expiryDate: lotsById.get(id)!.expiry_date, allergenIds: lotsById.get(id)!.allergen_ids })), manualAllergenIds: manual,
      });
      const chk = checkCorrectionKeepsLot({ expiryDate: lot.expiry_date, allergenIds: lot.allergen_ids }, recomputed);
      if (!chk.ok) throw new HttpError(409, chk.message, { code: 'correction_changes_lot' });
    }

    // ---- 良品数の訂正：出荷・投入・廃棄済みを下回れない ----
    const goodDelta = newGood.qty - r.good_qty;
    if (goodDelta < 0) {
      const sum = (q: unknown) => Number(q ?? 0);
      const shipped = sum(db.select({ q: sql<number>`sum(${schema.shipment_lines.qty})` }).from(schema.shipment_lines).where(and(eq(schema.shipment_lines.lot_id, lot.id), eq(schema.shipment_lines.status, 'shipped'))).get()?.q);
      const consumed = sum(db.select({ q: sql<number>`sum(${schema.production_consumptions.qty})` }).from(schema.production_consumptions).where(and(eq(schema.production_consumptions.lot_id, lot.id), eq(schema.production_consumptions.status, 'consumed'))).get()?.q);
      const disposed = -sum(db.select({ q: sql<number>`sum(${schema.inventory_transactions.qty})` }).from(schema.inventory_transactions).where(and(eq(schema.inventory_transactions.lot_id, lot.id), eq(schema.inventory_transactions.tx_type, 'dispose'))).get()?.q);
      const held = db.select({ a: sql<number>`coalesce(sum(${schema.inventory_balances.allocated_qty}), 0)`, v: sql<number>`coalesce(sum(${schema.inventory_balances.reserved_qty}), 0)` }).from(schema.inventory_balances).where(eq(schema.inventory_balances.lot_id, lot.id)).get()!;
      const q = checkCorrectionQty({ newGood: newGood.qty, oldGood: r.good_qty, shipped, consumed, disposed, allocated: held.a, reserved: held.v }, formatMilli);
      if (!q.ok) throw new HttpError(409, q.message, { code: q.code });
    }

    // ---- D-46：詰め合わせは、訂正後の投入（差し替え・量の変更を反映）から作れる箱数を良品が超えてはいけない ----
    // 旧版の過大な実績をそのまま確定し直さないよう、不良だけの訂正でも照合する。
    if (item.is_set) {
      const lotItem = new Map(db.select({ id: schema.lots.id, item_id: schema.lots.item_id }).from(schema.lots).where(inArray(schema.lots.id, [...new Set([...allCons.map((c) => c.lot_id), ...changes.map((x) => x.lotId)])])).all().map((l) => [l.id, l.item_id] as const));
      const rows = allCons.map((c) => {
        const ch = changes.find((x) => x.before.id === c.id);
        return { bom_line_id: c.bom_line_id, item_id: lotItem.get(ch?.lotId ?? c.lot_id)!, qty: ch?.qty ?? c.qty };
      });
      assertWithinSetLimit(db, o, ver, rows, newGood.qty);
    }

    const noChange = goodDelta === 0 && newDefect.qty === r.defect_qty && newReason === r.defect_reason && changes.length === 0
      && JSON.stringify(newGood.input) === JSON.stringify(r.good_input ?? {}) && JSON.stringify(newDefect.input) === JSON.stringify(r.defect_input ?? {});
    if (noChange) throw new HttpError(422, '変更がありません');

    // ---- 在庫の補正（差額の受払を一度だけ：D-13） ----
    let corrections = 0;
    for (const ch of changes) {
      const c = ch.before;
      if (ch.lotId === c.lot_id && ch.locationId === c.location_id) {
        const delta = ch.qty - c.qty;
        if (delta !== 0) { postStockTx(db, { tx_type: 'consume_correct', lot_id: c.lot_id, location_id: c.location_id, qty: -delta, ref_type: 'production_consumptions', ref_id: c.id, user_id: user.id, occurred_at: now, reason: body.reason }); corrections++; }
      } else {
        postStockTx(db, { tx_type: 'consume_correct', lot_id: c.lot_id, location_id: c.location_id, qty: c.qty, ref_type: 'production_consumptions', ref_id: c.id, user_id: user.id, occurred_at: now, reason: body.reason });
        postStockTx(db, { tx_type: 'consume_correct', lot_id: ch.lotId, location_id: ch.locationId, qty: -ch.qty, ref_type: 'production_consumptions', ref_id: c.id, user_id: user.id, occurred_at: now, reason: body.reason });
        corrections += 2;
      }
      db.update(schema.production_consumptions).set({ lot_id: ch.lotId, location_id: ch.locationId, qty: ch.qty, input_qty: ch.inputQty, input_unit_id: ch.inputUnitId, updated_by: user.id }).where(eq(schema.production_consumptions.id, c.id)).run();
    }
    if (goodDelta !== 0) {
      // 製品ロットの増減は、入庫した場所（受払 produce の場所）で行う。足りなければ利用可能数のある場所
      const produceTx = db.select().from(schema.inventory_transactions).where(and(eq(schema.inventory_transactions.ref_type, 'production_results'), eq(schema.inventory_transactions.ref_id, r.id), eq(schema.inventory_transactions.tx_type, 'produce'))).get();
      const bals = db.select().from(schema.inventory_balances).where(eq(schema.inventory_balances.lot_id, lot.id)).all();
      let loc = produceTx?.location_id ?? bals[0]?.location_id;
      if (goodDelta < 0) {
        const fit = [...bals].sort((a, b) => Number(b.location_id === produceTx?.location_id) - Number(a.location_id === produceTx?.location_id))
          .find((b) => availableQty({ qty: b.qty, allocatedQty: b.allocated_qty, reservedQty: b.reserved_qty }) >= -goodDelta);
        if (!fit) throw new HttpError(409, '製品ロットの利用可能数が足りません（引当・移動の状況を確認してください）');
        loc = fit.location_id;
      }
      if (loc == null) throw new HttpError(409, '製品ロットの保管場所が見つかりません');
      postStockTx(db, { tx_type: 'produce_correct', lot_id: lot.id, location_id: loc, qty: goodDelta, ref_type: 'production_results', ref_id: r.id, user_id: user.id, occurred_at: now, reason: body.reason });
      corrections++;
    }
    db.update(schema.production_results).set({
      good_qty: newGood.qty, good_input: newGood.input, defect_qty: newDefect.qty, defect_input: newDefect.input, defect_reason: newReason, revision_no: r.revision_no + 1, updated_by: user.id,
    }).where(eq(schema.production_results.id, r.id)).run();
    writeAudit(db, {
      user_id: user.id, action: 'correct', entity: 'production_results', entity_id: r.id, reason: body.reason,
      before: { good_qty: r.good_qty, defect_qty: r.defect_qty, good_input: r.good_input, defect_input: r.defect_input, defect_reason: r.defect_reason, revision_no: r.revision_no, consumptions: changes.map((x) => ({ id: x.before.id, lot_id: x.before.lot_id, location_id: x.before.location_id, qty: x.before.qty, input_qty: x.before.input_qty, input_unit_id: x.before.input_unit_id })) },
      after: { good_qty: newGood.qty, defect_qty: newDefect.qty, good_input: newGood.input, defect_input: newDefect.input, defect_reason: newReason, revision_no: r.revision_no + 1, consumptions: changes.map((x) => ({ id: x.before.id, lot_id: x.lotId, location_id: x.locationId, qty: x.qty, input_qty: x.inputQty, input_unit_id: x.inputUnitId })), stock_corrections: corrections },
    });
    return { result_id: r.id, lot_no: lot.lot_no, good_qty: newGood.qty, defect_qty: newDefect.qty, revision_no: r.revision_no + 1, stock_corrections: corrections, lot_total_qty: lotTotalQty(db, lot.id) };
  });
}
