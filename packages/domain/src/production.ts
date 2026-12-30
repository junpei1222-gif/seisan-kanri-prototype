// 製造（タブレット：ステップ4）の業務ロジック。DBに触らない純粋関数だけを置く（D-27：判定は決めた規則で行う）。
// 開始の判定（4.4項6：新規開始・継続、切替確認の照合）、日をまたいだ下書き（D-13、4.4項3 (f)）、製品ロットの採番・期限・使用可能日・含有（D-02・D-03・D-12・D-22・D-29）、
// 実績の訂正の可否（D-13：期限・含有が変わる訂正の拒否、出荷・投入・廃棄済み数量を下回る訂正の拒否）、投入のFEFO提案（D-05）。
import { addDays } from './dates';
import { changeoverRequired } from './changeover';
import { yymmdd } from './stock';

// ===================== 製品ロットの採番（D-02） =====================

const pad2 = (n: number) => String(n).padStart(2, '0');

/** 製品ロット番号：`P` ＋ 製造日（yymmdd）＋ `-` ＋ ライン ＋ `-` ＋ 連番2桁（例 `P261227-L1-01`） */
export const productLotNo = (madeOn: string, lineCode: string, seq: number) => `P${yymmdd(madeOn)}-${lineCode}-${pad2(seq)}`;

/** その製造日・ラインの次の連番。既存の同じ接頭辞の番号の最大の連番＋1（件数ではなく最大値なので、欠番があっても重複しない） */
export function nextProductSeq(madeOn: string, lineCode: string, existingLotNos: readonly string[]): number {
  const head = `P${yymmdd(madeOn)}-${lineCode}-`;
  let max = 0;
  for (const no of existingLotNos) {
    if (!no.startsWith(head)) continue;
    const rest = no.slice(head.length);
    if (/^\d+$/.test(rest)) max = Math.max(max, Number(rest));
  }
  return max + 1;
}

// ===================== 日をまたいだ下書き（D-13、4.4項3 (f)） =====================

/** 下書きの製造日が今の業務日付と違う（日をまたいだ下書き）か */
export const isDraftStale = (draftBusinessDate: string, businessDate: string) => draftBusinessDate !== businessDate;

/** 日をまたいだ下書きで、投入OK・ロット変更・今回分の登録を止めるときの表示 */
export function staleDraftMessage(draftBusinessDate: string, businessDate: string): string {
  return `製造日 ${draftBusinessDate} の下書きです。今日（${businessDate}）は投入・登録できません。中止して開始し直してください`;
}

// ===================== 開始の判定（4.4項6、D-11・D-13） =====================

export type StartKind = 'new' | 'continue';
export type OrderStatusLite = 'planned' | 'released' | 'in_progress' | 'completed' | 'cancelled';

export interface ChangeoverCheckLite {
  id: number;
  lineId: number;
  prevResultId: number | null;
  orderId: number;
  releaseNo: number;
  result: 'ok' | 'ng';
  prevAllergenIds: number[];
  nextAllergenIds: number[];
  removedAllergenIds: number[];
}

export type ChangeoverState =
  | 'not_required' // 切替確認は要らない
  | 'ok' // 照合条件を満たす最新の記録がOK
  | 'missing' // 一致する記録がない
  | 'ng' // 一致する最新の記録がNG
  | 'mismatch'; // 最新はOKだが、記録時の含有・除去対象が現在と合わない（記録後に含有が変わった）

export interface StartJudgeInput {
  kind: StartKind;
  businessDate: string;
  order: {
    id: number; status: OrderStatusLite; plannedDate: string; releaseNo: number; lineId: number | null; itemId: number;
    /** 確定時に記録した、固定版から導出した含有（B）。確定済み・製造中なら必ずある */
    allergenIds: number[] | null;
  };
  /** 同じラインで製造中（in_progress）の、この指示以外の指示 */
  otherInProgressOnLine: number[];
  /** この指示に下書きの実績があるか */
  hasDraft: boolean;
  lineMode: 'allergen_diff' | 'always';
  /** 直前ロット P：そのラインで最後に登録された実績の製品ロット。ライン初回は null */
  prev: { resultId: number; itemId: number; allergenIds: number[] } | null;
  /** そのラインの切替確認の記録（絞り込みは関数の中で行う） */
  checks: readonly ChangeoverCheckLite[];
}

export type StartBlockCode =
  | 'no_line' | 'bad_status' | 'overdue' | 'not_today' | 'line_busy' | 'draft_exists' | 'no_allergens' | 'changeover';

export interface StartBlocker { code: StartBlockCode; message: string }

export interface StartJudgement {
  ok: boolean;
  blockers: StartBlocker[];
  changeover: {
    required: boolean;
    state: ChangeoverState;
    /** 開始に使える記録（state が ok のときだけ） */
    validCheckId: number | null;
    /** 一致する記録のうち id が最大の1件（NGやstaleの表示用） */
    latestCheckId: number | null;
    prevAllergenIds: number[] | null;
    nextAllergenIds: number[];
    /** 現在の除去が必要なアレルゲン（A − B。注意喚起は含めない：D-12） */
    removedAllergenIds: number[];
  };
}

const sameSet = (a: readonly number[], b: readonly number[]) => { const x = new Set(a), y = new Set(b); return x.size === y.size && [...x].every((v) => y.has(v)); };
const superset = (sup: readonly number[], sub: readonly number[]) => sub.every((x) => sup.includes(x));

/**
 * 切替確認の状態（4.4項6 の3・4）。必要なら、(ライン, P の実績, 次の指示, 確定回) が一致する記録のうち id が最大の1件を取り、
 * ①OK ②記録の直前の含有＝A ③記録の次の含有＝B ④記録の除去対象 ⊇ (A−B) のすべてを満たすときだけ ok。
 */
export function judgeChangeover(i: Pick<StartJudgeInput, 'order' | 'lineMode' | 'prev' | 'checks'>): StartJudgement['changeover'] {
  const next = i.order.allergenIds ?? [];
  const req = changeoverRequired({
    prevAllergenIds: i.prev?.allergenIds ?? null, nextAllergenIds: next, lineMode: i.lineMode,
    prevItemId: i.prev?.itemId ?? null, nextItemId: i.order.itemId,
  });
  const base = { required: req.required, prevAllergenIds: i.prev?.allergenIds ?? null, nextAllergenIds: next, removedAllergenIds: req.removedAllergenIds };
  if (!req.required || !i.prev) return { ...base, state: 'not_required', validCheckId: null, latestCheckId: null };
  let latest: ChangeoverCheckLite | null = null;
  for (const c of i.checks) {
    if (c.lineId !== i.order.lineId || c.prevResultId !== i.prev.resultId || c.orderId !== i.order.id || c.releaseNo !== i.order.releaseNo) continue;
    if (latest === null || c.id > latest.id) latest = c; // 「最新」は通し番号 id の最大（実施日時では決めない：D-11）
  }
  if (!latest) return { ...base, state: 'missing', validCheckId: null, latestCheckId: null };
  if (latest.result === 'ng') return { ...base, state: 'ng', validCheckId: null, latestCheckId: latest.id };
  const consistent = sameSet(latest.prevAllergenIds, i.prev.allergenIds) && sameSet(latest.nextAllergenIds, next) && superset(latest.removedAllergenIds, req.removedAllergenIds);
  if (!consistent) return { ...base, state: 'mismatch', validCheckId: null, latestCheckId: latest.id };
  return { ...base, state: 'ok', validCheckId: latest.id, latestCheckId: latest.id };
}

const CHANGEOVER_MESSAGES: Record<Exclude<ChangeoverState, 'not_required' | 'ok'>, string> = {
  missing: 'アレルゲン切替確認が必要です（この組み合わせの記録がありません）。切替確認（T02）を記録してください',
  ng: '直近の切替確認がNGです。再洗浄・再確認して、OKを記録してください',
  mismatch: '切替確認の記録後に含有が変わりました。現在の除去対象で切替確認を記録し直してください',
};

/** 開始（新規開始・継続）の判定。同じDBトランザクション内で呼ぶこと（呼び出し側の責任） */
export function judgeStart(i: StartJudgeInput): StartJudgement {
  const blockers: StartBlocker[] = [];
  const o = i.order;
  if (o.lineId === null) blockers.push({ code: 'no_line', message: '製造ラインが決まっていない指示です' });
  if (o.allergenIds === null && (o.status === 'released' || o.status === 'in_progress'))
    blockers.push({ code: 'no_allergens', message: '指示の含有アレルゲンが記録されていません（計画担当が確定し直してください）' });
  if (i.kind === 'new') {
    if (o.status !== 'released') blockers.push({ code: 'bad_status', message: o.status === 'in_progress' ? 'すでに製造中の指示です（続けて作るときは「続けて次のロット」）' : '確定済みの指示だけ新規開始できます' });
    else if (o.plannedDate < i.businessDate) blockers.push({ code: 'overdue', message: `予定日超過です（製造予定日 ${o.plannedDate}）。計画担当が日付を変更して確定し直してください` });
    else if (o.plannedDate > i.businessDate) blockers.push({ code: 'not_today', message: `製造予定日は ${o.plannedDate} です。業務日付（${i.businessDate}）の指示だけ開始できます` });
    if (i.otherInProgressOnLine.length > 0) blockers.push({ code: 'line_busy', message: '製造中の指示を終了してください（同じラインで製造中にできる指示は1件までです）' });
  } else {
    if (o.status !== 'in_progress') blockers.push({ code: 'bad_status', message: '製造中の指示だけ継続できます' });
    if (i.hasDraft) blockers.push({ code: 'draft_exists', message: '未登録の下書きがあります。登録するか中止してください' });
  }
  const changeover = judgeChangeover(i);
  if (changeover.state !== 'not_required' && changeover.state !== 'ok') blockers.push({ code: 'changeover', message: CHANGEOVER_MESSAGES[changeover.state] });
  return { ok: blockers.length === 0, blockers, changeover };
}

// ===================== 製品ロットの期限・使用可能日・含有（4.4項2、D-03・D-12・D-22・D-29） =====================

export interface ConsumedLotLite { expiryDate: string | null; allergenIds: number[] }

export interface ProductLotInput {
  madeOn: string;
  /** 品目の製造リードタイム（日） */
  leadDays: number;
  /** 品目の期限種別（ロットに保存する：D-39） */
  expiryType: 'best_before' | 'use_by' | 'none';
  isSet: boolean;
  /** 期限日数＝配合版の値 ?? 品目の既定（D-04）。どちらも空なら null */
  shelfLifeDays: number | null;
  /** 投入した（払出し済みの）ロット */
  consumed: readonly ConsumedLotLite[];
  /** 製品への手動の含有追加（item_allergens の manual） */
  manualAllergenIds: readonly number[];
}

export type ProductLotResult =
  | { ok: true; expiryDate: string | null; usableFrom: string; allergenIds: number[] }
  | { ok: false; code: 'expiry_unresolved'; message: string };

/**
 * 製品ロットの期限・使用可能日・含有を求める。
 * 期限：製品・中間品＝製造日＋期限日数。詰め合わせ＝投入した構成ロットの最短期限（期限日数があれば 製造日＋日数 とも比べて早い方：D-22）。
 * 期限種別 none なら期限は null。期限を要する種別なのに決まらないとき（日数も構成ロットの期限もない）は不可。
 * 含有＝投入ロットの含有の和集合 ＋ 製品の手動含有（D-12）。使用可能日＝製造日＋リードタイム（D-29）。
 */
export function computeProductLot(i: ProductLotInput): ProductLotResult {
  const allergenIds = [...new Set([...i.consumed.flatMap((c) => c.allergenIds), ...i.manualAllergenIds])].sort((a, b) => a - b);
  const usableFrom = addDays(i.madeOn, i.leadDays);
  if (i.expiryType === 'none') return { ok: true, expiryDate: null, usableFrom, allergenIds };
  const dates: string[] = [];
  if (i.shelfLifeDays !== null) dates.push(addDays(i.madeOn, i.shelfLifeDays));
  if (i.isSet) for (const c of i.consumed) if (c.expiryDate) dates.push(c.expiryDate);
  if (dates.length === 0) {
    return { ok: false, code: 'expiry_unresolved', message: i.isSet
      ? '詰め合わせの期限を決められません（期限日数が未設定で、投入した構成ロットにも期限がありません）'
      : '期限日数が未設定のため製品ロットの期限を決められません（M01・M03で期限日数を設定してください）' };
  }
  return { ok: true, expiryDate: dates.reduce((a, b) => (a < b ? a : b)), usableFrom, allergenIds };
}

/** 登録する製品ロットの含有が、指示の含有（確定時に固定版から導出したもの）を超えていないか（防御的な検査：4.4項6末尾）。超えた分を返す */
export function allergensBeyondPlan(lotAllergenIds: readonly number[], planAllergenIds: readonly number[] | null): number[] {
  if (planAllergenIds === null) return [];
  return lotAllergenIds.filter((a) => !planAllergenIds.includes(a));
}

// ===================== 実績の訂正（D-13、3.6） =====================

export const CORRECTION_CHANGES_LOT_MESSAGE = '期限・アレルゲンが変わる訂正はできません。製品ロットを保留し、廃棄・作り直しで対応してください';

/** 差し替え後の投入から計算し直した期限・含有が、保存済みの値と1つでも違えば拒否する */
export function checkCorrectionKeepsLot(stored: { expiryDate: string | null; allergenIds: readonly number[] }, recomputed: ProductLotResult):
  { ok: true } | { ok: false; message: string } {
  if (!recomputed.ok) return { ok: false, message: recomputed.message };
  const sameAllergens = stored.allergenIds.length === recomputed.allergenIds.length && [...stored.allergenIds].sort((a, b) => a - b).every((x, k) => x === recomputed.allergenIds[k]);
  if (stored.expiryDate !== recomputed.expiryDate || !sameAllergens) return { ok: false, message: CORRECTION_CHANGES_LOT_MESSAGE };
  return { ok: true };
}

export interface CorrectionQtyInput {
  newGood: number;
  oldGood: number;
  /** そのロットの出荷済み（shipped）・他の実績への投入済み（consumed）・廃棄済みの数量 */
  shipped: number;
  consumed: number;
  disposed: number;
  /** 引当中（allocated）・投入予約中（reserved）の数量 */
  allocated: number;
  reserved: number;
}

export type CorrectionQtyResult = { ok: true } | { ok: false; code: 'below_committed' | 'below_held'; message: string };

/** 出荷・投入・廃棄済みの数量を下回る訂正は拒否。引当中・投入予約中を下回る場合は、解除してから訂正するよう案内する（3.6） */
export function checkCorrectionQty(i: CorrectionQtyInput, fmt: (milli: number) => string): CorrectionQtyResult {
  const committed = i.shipped + i.consumed + i.disposed;
  if (i.newGood < committed)
    return { ok: false, code: 'below_committed', message: `出荷・投入・廃棄済みの数量（${fmt(committed)}）を下回る良品数には訂正できません` };
  const held = i.allocated + i.reserved;
  if (i.newGood < committed + held)
    return { ok: false, code: 'below_held', message: `引当中・投入予約中の数量（${fmt(held)}）を下回ります。引当を解除してから訂正してください` };
  return { ok: true };
}

// ===================== 投入のFEFO提案（D-05、D-24、3.6 T03） =====================

export interface ProposalCandidate {
  lotId: number;
  locationId: number;
  /** 利用可能数（実在庫 − 引当 − 投入予約）。使用可否判定を通った候補だけを渡す */
  freeQty: number;
}

export interface ProposalPick { lotId: number; locationId: number; qty: number }

/**
 * FEFOで並べ済みの候補（fefoSort の結果）から、必要量を上から割り当てる。1ロットで足りなければ次のロットを自動で足す（逸脱扱いにしない）。
 * shortage＞0 なら在庫が足りない（候補をすべて使っても届かない）。
 */
export function proposeConsumption(sorted: readonly ProposalCandidate[], need: number): { picks: ProposalPick[]; shortage: number } {
  const picks: ProposalPick[] = [];
  let rest = need;
  for (const c of sorted) {
    if (rest <= 0) break;
    if (c.freeQty <= 0) continue;
    const q = Math.min(c.freeQty, rest);
    picks.push({ lotId: c.lotId, locationId: c.locationId, qty: q });
    rest -= q;
  }
  return { picks, shortage: Math.max(rest, 0) };
}

/** 手直し品の再投入（配合外の投入：D-12）は、同じ品目のロットだけ認める */
export const isReworkInput = (componentItemId: number, productItemId: number) => componentItemId === productItemId;

// ---- D-46：詰め合わせの良品箱数の上限（R4-H9） ----

export interface SetLimitLine {
  /** 構成品の名前（上限を決めた品目をメッセージに出す） */
  name: string;
  /** 版の構成数量：親の製造量 baseOutputQty あたりの構成品の量（基準単位の1/1000） */
  qty: number;
  /** この構成品の実投入数（投入予約中または払出し済み。基準単位の1/1000） */
  used: number;
}

export interface SetLimit {
  /** 良品として登録できる箱数の上限（基準単位の1/1000） */
  limit: number;
  /** 上限を決めた構成品（手直しのセットだけで上限が決まる、または構成がない場合は null） */
  limitingName: string | null;
}

/**
 * 詰め合わせの良品箱数の上限（D-46）。構成品ごとに「実投入数 ÷ 1箱あたり必要数」を切り捨てた値の最小値に、
 * 手直しで投入した既存のセットの箱数を足す。構成製品に加えて化粧箱などの資材も構成品に含める。
 * 1箱あたり必要数はロス率を含めない版の構成数量（D-45：製品の個数はロスを含まない。資材のロス分は予備で、箱数には数えない）。
 * 不良分は上限に含めない（良品として数えられるのは実際に投入した分から作れる分だけ）。
 * 親の単位が個数なら箱数は整数に切り捨てる（`wholeUnits`）。構成数量が0以下の行は数えない。
 */
export function setBoxLimit(input: { baseOutputQty: number; lines: readonly SetLimitLine[]; reworkSetQty?: number; wholeUnits: boolean }): SetLimit {
  const whole = (n: number) => (input.wholeUnits ? Math.floor(n / 1000) * 1000 : n);
  let limit: number | null = null;
  let limitingName: string | null = null;
  for (const l of input.lines) {
    if (l.qty <= 0) continue;
    const boxes = whole(Math.floor((l.used * input.baseOutputQty) / l.qty));
    if (limit === null || boxes < limit) { limit = boxes; limitingName = l.name; }
  }
  return { limit: (limit ?? 0) + (input.reworkSetQty ?? 0), limitingName };
}
