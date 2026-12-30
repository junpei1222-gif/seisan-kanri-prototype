// ステップ4：製造の業務ロジック（開始の判定・製品ロット・訂正の可否・FEFO提案）の単体テスト。
import { describe, it, expect } from 'vitest';
import {
  productLotNo, nextProductSeq, isDraftStale, staleDraftMessage, judgeStart, judgeChangeover, computeProductLot, allergensBeyondPlan,
  checkCorrectionKeepsLot, checkCorrectionQty, proposeConsumption, isReworkInput, formatMilli, setBoxLimit,
  type StartJudgeInput, type ChangeoverCheckLite,
} from '../src';

const MILK = 1, EGG = 2, WHEAT = 3;
const T = '2026-12-27';

function base(over: Partial<StartJudgeInput> = {}): StartJudgeInput {
  return {
    kind: 'new', businessDate: T,
    order: { id: 10, status: 'released', plannedDate: T, releaseNo: 1, lineId: 1, itemId: 100, allergenIds: [WHEAT, EGG] },
    otherInProgressOnLine: [], hasDraft: false, lineMode: 'allergen_diff',
    prev: { resultId: 50, itemId: 200, allergenIds: [WHEAT, EGG, MILK] }, checks: [],
    ...over,
  };
}
const chk = (id: number, over: Partial<ChangeoverCheckLite> = {}): ChangeoverCheckLite => ({
  id, lineId: 1, prevResultId: 50, orderId: 10, releaseNo: 1, result: 'ok', prevAllergenIds: [WHEAT, EGG, MILK], nextAllergenIds: [WHEAT, EGG], removedAllergenIds: [MILK], ...over,
});

describe('製品ロット番号（D-02）', () => {
  it('製造日-ライン-連番（P261227-L1-01）。連番は同じ日・ラインの最大＋1で、欠番があっても重複しない', () => {
    expect(productLotNo('2026-12-27', 'L1', 1)).toBe('P261227-L1-01');
    expect(nextProductSeq('2026-12-27', 'L1', [])).toBe(1);
    expect(nextProductSeq('2026-12-27', 'L1', ['P261227-L1-01', 'P261227-L1-03', 'P261227-L2-09', 'P261226-L1-07', 'M261227-001'])).toBe(4);
  });
});

describe('日をまたいだ下書き（D-13、4.4項3 (f)）', () => {
  it('製造日と業務日付が違えば止める。表示は「製造日 D の下書きです。今日（D+1）は…」', () => {
    expect(isDraftStale('2026-12-27', '2026-12-27')).toBe(false);
    expect(isDraftStale('2026-12-27', '2026-12-28')).toBe(true);
    expect(staleDraftMessage('2026-12-27', '2026-12-28')).toBe('製造日 2026-12-27 の下書きです。今日（2026-12-28）は投入・登録できません。中止して開始し直してください');
  });
});

describe('切替判定（4.4項6）', () => {
  it('(a) 差分方式：Cが乳を含みBが含まない → 開始不可（記録なし）。OK記録後に開始できる', () => {
    const none = judgeStart(base());
    expect(none.ok).toBe(false);
    expect(none.changeover).toMatchObject({ required: true, state: 'missing', removedAllergenIds: [MILK] });
    expect(none.blockers.map((b) => b.code)).toEqual(['changeover']);
    expect(judgeStart(base({ checks: [chk(1)] })).ok).toBe(true);
  });
  it('(a) 差分方式：Cの含有がBに含まれる（除去対象なし）なら確認なしで開始できる。ライン初回も不要', () => {
    const sub = judgeStart(base({ prev: { resultId: 50, itemId: 200, allergenIds: [WHEAT] } }));
    expect(sub.ok).toBe(true);
    expect(sub.changeover.state).toBe('not_required');
    expect(judgeStart(base({ prev: null })).changeover.state).toBe('not_required');
  });
  it('(a) always：CとBが別品目なら含有がBに含まれていても確認が必要。CとBが同じ品目なら差分で判定。古いOK（Pが違う）では開始できない', () => {
    const c = { prev: { resultId: 51, itemId: 200, allergenIds: [WHEAT] }, lineMode: 'always' as const };
    expect(judgeStart(base({ ...c })).changeover).toMatchObject({ required: true, state: 'missing', removedAllergenIds: [] });
    // A→B の古いOK（prevResultId=50）は P=51 と一致しない
    expect(judgeStart(base({ ...c, checks: [chk(1)] })).ok).toBe(false);
    expect(judgeStart(base({ ...c, checks: [chk(2, { prevResultId: 51, prevAllergenIds: [WHEAT], removedAllergenIds: [] })] })).ok).toBe(true);
    expect(judgeStart(base({ prev: { resultId: 51, itemId: 100, allergenIds: [WHEAT] }, lineMode: 'always' })).changeover.required).toBe(false);
  });
  it('(b) NGの後は同じ組み合わせでOKを記録するまで開始不可。最新はidの最大', () => {
    expect(judgeStart(base({ checks: [chk(1, { result: 'ng' })] })).changeover.state).toBe('ng');
    expect(judgeStart(base({ checks: [chk(1, { result: 'ng' }), chk(2)] })).ok).toBe(true);
    // (g) 実施日時が同じでも id の大きい方で判定（配列の順に依らない）
    expect(judgeStart(base({ checks: [chk(3, { result: 'ng' }), chk(2)] })).changeover.state).toBe('ng');
    expect(judgeStart(base({ checks: [chk(2), chk(3, { result: 'ng' })] })).changeover.state).toBe('ng');
  });
  it('(e) 確定回が違う（再確定）、指示が違う、ラインが違う記録は使えない。記録後に含有が変わった場合（②③④の不一致）は mismatch', () => {
    expect(judgeStart(base({ order: { ...base().order, releaseNo: 2 }, checks: [chk(1)] })).changeover.state).toBe('missing');
    expect(judgeStart(base({ checks: [chk(1, { orderId: 11 })] })).changeover.state).toBe('missing');
    expect(judgeStart(base({ checks: [chk(1, { lineId: 2 })] })).changeover.state).toBe('missing');
    expect(judgeStart(base({ checks: [chk(1, { prevAllergenIds: [WHEAT, MILK] })] })).changeover.state).toBe('mismatch'); // ② A が違う
    expect(judgeStart(base({ checks: [chk(1, { nextAllergenIds: [WHEAT] })] })).changeover.state).toBe('mismatch'); // ③ B が違う
    expect(judgeStart(base({ checks: [chk(1, { removedAllergenIds: [] })] })).changeover.state).toBe('mismatch'); // ④ 除去対象が差分を含まない
    expect(judgeStart(base({ checks: [chk(1, { removedAllergenIds: [MILK, EGG] })] })).ok).toBe(true); // 除去対象が現在の差分を含む（超える分は可）
  });
  it('(c) 注意喚起は差分に使わない：Bの含有に乳がなければ除去対象に乳が残る（Bは含有だけを渡す）', () => {
    expect(judgeChangeover({ order: base().order, lineMode: 'allergen_diff', prev: base().prev, checks: [] }).removedAllergenIds).toEqual([MILK]);
  });
  it('(d) 同じラインで別の指示が製造中なら新規開始できない', () => {
    const j = judgeStart(base({ otherInProgressOnLine: [99], checks: [chk(1)] }));
    expect(j.ok).toBe(false);
    expect(j.blockers.map((b) => b.code)).toEqual(['line_busy']);
  });
  it('(f) 継続：製造中の指示で下書きがなければ開始できる。下書きが残っていれば不可。確定済みの指示は継続できない。製造予定日には関係しない', () => {
    const o = { ...base().order, status: 'in_progress' as const, plannedDate: '2026-12-20' };
    const prev = { resultId: 60, itemId: 100, allergenIds: [WHEAT, EGG] }; // 同じ指示の前のロット
    expect(judgeStart(base({ kind: 'continue', order: o, prev })).ok).toBe(true);
    expect(judgeStart(base({ kind: 'continue', order: o, prev, hasDraft: true })).blockers.map((b) => b.code)).toEqual(['draft_exists']);
    expect(judgeStart(base({ kind: 'continue', order: { ...o, status: 'released' }, prev })).blockers.map((b) => b.code)).toEqual(['bad_status']);
    // 継続でも切替の要否は同じ規則で判定し直す（前のロットが別の含有なら確認が要る）
    expect(judgeStart(base({ kind: 'continue', order: o })).ok).toBe(false);
  });
  it('(h) 予定日超過：製造予定日が過ぎた確定済みの指示は新規開始できない。未来日も不可。製造中の指示は新規開始ではない', () => {
    expect(judgeStart(base({ order: { ...base().order, plannedDate: '2026-12-26' }, checks: [chk(1)] })).blockers.map((b) => b.code)).toEqual(['overdue']);
    expect(judgeStart(base({ order: { ...base().order, plannedDate: '2026-12-28' }, checks: [chk(1)] })).blockers.map((b) => b.code)).toEqual(['not_today']);
    expect(judgeStart(base({ order: { ...base().order, status: 'in_progress' }, checks: [chk(1)] })).blockers.map((b) => b.code)).toEqual(['bad_status']);
    expect(judgeStart(base({ order: { ...base().order, status: 'planned' }, checks: [chk(1)] })).blockers.map((b) => b.code)).toEqual(['bad_status']);
  });
});

describe('製品ロットの期限・使用可能日・含有（D-03・D-12・D-22・D-29）', () => {
  it('製品：製造日＋期限日数、使用可能日＝製造日＋リードタイム、含有＝投入ロットの和集合＋手動の含有（昇順）', () => {
    const r = computeProductLot({
      madeOn: T, leadDays: 2, expiryType: 'best_before', isSet: false, shelfLifeDays: 20,
      consumed: [{ expiryDate: '2027-01-01', allergenIds: [WHEAT] }, { expiryDate: null, allergenIds: [EGG] }], manualAllergenIds: [MILK],
    });
    expect(r).toEqual({ ok: true, expiryDate: '2027-01-16', usableFrom: '2026-12-29', allergenIds: [MILK, EGG, WHEAT].sort((a, b) => a - b) });
  });
  it('詰め合わせ：構成ロットの最短期限。期限日数があれば 製造日＋日数 とも比べて早い方。どちらも空なら構成ロットの最短だけ', () => {
    const c = [{ expiryDate: '2027-01-08', allergenIds: [] }, { expiryDate: '2027-01-05', allergenIds: [] }, { expiryDate: null, allergenIds: [] }];
    const mk = (days: number | null) => computeProductLot({ madeOn: T, leadDays: 0, expiryType: 'best_before', isSet: true, shelfLifeDays: days, consumed: c, manualAllergenIds: [] });
    expect(mk(null)).toMatchObject({ ok: true, expiryDate: '2027-01-05' });
    expect(mk(3)).toMatchObject({ ok: true, expiryDate: '2026-12-30' });
    expect(mk(30)).toMatchObject({ ok: true, expiryDate: '2027-01-05' });
  });
  it('期限種別 none なら期限は null。期限を要するのに決まらない（日数なし・構成ロットの期限なし）ときは不可', () => {
    expect(computeProductLot({ madeOn: T, leadDays: 0, expiryType: 'none', isSet: false, shelfLifeDays: null, consumed: [], manualAllergenIds: [] })).toMatchObject({ ok: true, expiryDate: null });
    expect(computeProductLot({ madeOn: T, leadDays: 0, expiryType: 'best_before', isSet: false, shelfLifeDays: null, consumed: [], manualAllergenIds: [] })).toMatchObject({ ok: false, code: 'expiry_unresolved' });
    expect(computeProductLot({ madeOn: T, leadDays: 0, expiryType: 'best_before', isSet: true, shelfLifeDays: null, consumed: [{ expiryDate: null, allergenIds: [] }], manualAllergenIds: [] })).toMatchObject({ ok: false });
  });
  it('指示の含有を超える含有は検出する（防御的な検査）。指示の含有が未記録なら検査しない', () => {
    expect(allergensBeyondPlan([WHEAT, MILK], [WHEAT, EGG])).toEqual([MILK]);
    expect(allergensBeyondPlan([WHEAT], [WHEAT, EGG])).toEqual([]);
    expect(allergensBeyondPlan([MILK], null)).toEqual([]);
  });
});

describe('実績の訂正の可否（D-13）', () => {
  it('期限・含有が1つでも変わる差し替えは拒否。同じなら可', () => {
    const stored = { expiryDate: '2027-01-08', allergenIds: [EGG, WHEAT] };
    const mk = (exp: string, a: number[]) => computeProductLot({ madeOn: T, leadDays: 0, expiryType: 'best_before', isSet: true, shelfLifeDays: null, consumed: [{ expiryDate: exp, allergenIds: a }], manualAllergenIds: [] });
    expect(checkCorrectionKeepsLot(stored, mk('2027-01-08', [WHEAT, EGG])).ok).toBe(true);
    const bad = checkCorrectionKeepsLot(stored, mk('2026-12-28', [WHEAT, EGG]));
    expect(bad.ok).toBe(false);
    expect(!bad.ok && bad.message).toContain('期限・アレルゲンが変わる訂正はできません');
    expect(checkCorrectionKeepsLot(stored, mk('2027-01-08', [WHEAT])).ok).toBe(false);
  });
  it('出荷・投入・廃棄済みを下回る訂正は拒否。引当中・投入予約中を下回る場合は解除してから訂正するよう案内', () => {
    const f = (q: Partial<Parameters<typeof checkCorrectionQty>[0]>) => checkCorrectionQty({ newGood: 290_000, oldGood: 300_000, shipped: 0, consumed: 0, disposed: 0, allocated: 0, reserved: 0, ...q }, formatMilli);
    expect(f({}).ok).toBe(true);
    const r1 = f({ shipped: 200_000, consumed: 60_000, disposed: 40_000 });
    expect(r1).toMatchObject({ ok: false, code: 'below_committed' });
    expect(!r1.ok && r1.message).toContain('300');
    expect(f({ shipped: 200_000, consumed: 50_000, disposed: 40_000 }).ok).toBe(true); // ちょうど290個
    const r2 = f({ allocated: 250_000, reserved: 50_000 });
    expect(r2).toMatchObject({ ok: false, code: 'below_held' });
    expect(!r2.ok && r2.message).toContain('引当を解除');
  });
});

describe('投入のFEFO提案（D-05）', () => {
  it('上から必要量を割り当て、1ロットで足りなければ次のロットを自動で足す。在庫が足りなければ不足を返す', () => {
    const c = [{ lotId: 1, locationId: 1, freeQty: 3000 }, { lotId: 2, locationId: 1, freeQty: 5000 }, { lotId: 3, locationId: 1, freeQty: 0 }];
    expect(proposeConsumption(c, 4000)).toEqual({ picks: [{ lotId: 1, locationId: 1, qty: 3000 }, { lotId: 2, locationId: 1, qty: 1000 }], shortage: 0 });
    expect(proposeConsumption(c, 2000).picks).toEqual([{ lotId: 1, locationId: 1, qty: 2000 }]);
    expect(proposeConsumption(c, 9000)).toMatchObject({ shortage: 1000 });
    expect(proposeConsumption([], 100)).toEqual({ picks: [], shortage: 100 });
  });
  it('配合外の投入は同じ品目の手直し品の再投入だけ（D-12）', () => {
    expect(isReworkInput(5, 5)).toBe(true);
    expect(isReworkInput(6, 5)).toBe(false);
  });
});

describe('D-46 詰め合わせの良品箱数の上限（setBoxLimit）', () => {
  // 1箱＝構成品A 6個＋構成品B 6個＋化粧箱 1枚（数量は基準単位の1/1000、版の製造量は1箱＝1000）
  const lines = (a: number, b: number, k: number) => [
    { name: 'A', qty: 6000, used: a }, { name: 'B', qty: 6000, used: b }, { name: '化粧箱', qty: 1000, used: k },
  ];
  it('構成品ごとに実投入数÷1箱あたり必要数を切り捨て、その最小値が上限（決めた品目を返す）', () => {
    expect(setBoxLimit({ baseOutputQty: 1000, lines: lines(6000, 6000, 1000), wholeUnits: true })).toEqual({ limit: 1000, limitingName: 'A' });
    expect(setBoxLimit({ baseOutputQty: 1000, lines: lines(60000, 35000, 10000), wholeUnits: true })).toEqual({ limit: 5000, limitingName: 'B' });
    expect(setBoxLimit({ baseOutputQty: 1000, lines: lines(60000, 60000, 3000), wholeUnits: true })).toEqual({ limit: 3000, limitingName: '化粧箱' });
  });
  it('1箱に満たない投入は0箱。投入のない構成品があれば0箱', () => {
    expect(setBoxLimit({ baseOutputQty: 1000, lines: lines(5999, 6000, 1000), wholeUnits: true }).limit).toBe(0);
    expect(setBoxLimit({ baseOutputQty: 1000, lines: lines(60000, 0, 10000), wholeUnits: true }).limit).toBe(0);
  });
  it('手直しで投入した既存のセットは箱数をそのまま足す。構成数量0の行は数えない。構成がなければ手直し分だけ', () => {
    expect(setBoxLimit({ baseOutputQty: 1000, lines: lines(6000, 6000, 1000), reworkSetQty: 5000, wholeUnits: true }).limit).toBe(6000);
    expect(setBoxLimit({ baseOutputQty: 1000, lines: [{ name: 'A', qty: 0, used: 0 }, { name: 'B', qty: 6000, used: 12000 }], wholeUnits: true })).toEqual({ limit: 2000, limitingName: 'B' });
    expect(setBoxLimit({ baseOutputQty: 1000, lines: [], reworkSetQty: 2000, wholeUnits: true })).toEqual({ limit: 2000, limitingName: null });
  });
  it('版の製造量が複数箱ぶんでも比で決まる。整数に丸めない場合（wholeUnits=false）は端数の箱を残す', () => {
    // 版：12箱分＝A 72個（1箱6個）。A 36個で6箱
    expect(setBoxLimit({ baseOutputQty: 12000, lines: [{ name: 'A', qty: 72000, used: 36000 }], wholeUnits: true }).limit).toBe(6000);
    expect(setBoxLimit({ baseOutputQty: 1000, lines: [{ name: 'A', qty: 6000, used: 35000 }], wholeUnits: false }).limit).toBe(5833);
    expect(setBoxLimit({ baseOutputQty: 1000, lines: [{ name: 'A', qty: 6000, used: 35000 }], wholeUnits: true }).limit).toBe(5000);
  });
});
