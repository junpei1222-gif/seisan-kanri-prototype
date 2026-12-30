// A02 切替確認記録の状態表示（D-11・D-30、4.4項6 (b)・4.4項8 (i)）
import { describe, it, expect } from 'vitest';
import { changeoverRecordState, changeoverComboKey, CHANGEOVER_RECORD_STATE_LABEL } from '../src';

const rec = { id: 5, lineId: 1, prevResultId: 10, orderId: 7, releaseNo: 1, result: 'ok' as const };
const ctx = { order: { status: 'released' as const, releaseNo: 1 }, usedByResult: false, hasLaterInSameCombo: false, lineLastResultId: 10 };

describe('changeoverRecordState', () => {
  it('最新のOKは有効、最新のNGは開始不可', () => {
    expect(changeoverRecordState(rec, ctx)).toBe('valid_ok');
    expect(changeoverRecordState({ ...rec, result: 'ng' }, ctx)).toBe('pending_ng');
  });
  it('NGの後に再確認がある同じ組み合わせでは、古い記録は「後の記録あり」（NGもOKも残して並べる）', () => {
    expect(changeoverRecordState({ ...rec, result: 'ng' }, { ...ctx, hasLaterInSameCombo: true })).toBe('superseded');
  });
  it('指示が取消（確定解除 → 計画案の置き換え：D-30）なら「失効（指示の取消）」。開始に使った記録より優先する', () => {
    const s = changeoverRecordState(rec, { ...ctx, order: { status: 'cancelled', releaseNo: 1 } });
    expect(s).toBe('cancelled');
    expect(CHANGEOVER_RECORD_STATE_LABEL[s]).toBe('失効（指示の取消）');
    expect(changeoverRecordState(rec, { ...ctx, order: { status: 'cancelled', releaseNo: 1 }, usedByResult: true })).toBe('cancelled');
  });
  it('確定回が進んでいれば「失効（指示の再確定）」', () => {
    const s = changeoverRecordState(rec, { ...ctx, order: { status: 'released', releaseNo: 2 } });
    expect(CHANGEOVER_RECORD_STATE_LABEL[s]).toBe('失効（指示の再確定）');
  });
  it('開始に使った記録は、その後に別の製造が入っても「開始に使用」', () => {
    expect(changeoverRecordState(rec, { ...ctx, usedByResult: true, lineLastResultId: 99 })).toBe('used');
  });
  it('開始前に別の製造が入り、直前ロットが変わった記録は「失効（別の製造が入った）」', () => {
    expect(changeoverRecordState(rec, { ...ctx, lineLastResultId: 11 })).toBe('prev_changed');
    expect(changeoverRecordState({ ...rec, prevResultId: null }, { ...ctx, lineLastResultId: 11 })).toBe('prev_changed');
    expect(changeoverRecordState({ ...rec, prevResultId: null }, { ...ctx, lineLastResultId: null })).toBe('valid_ok');
  });
  it('組み合わせのキーは、ライン・直前の実績・次の指示・確定回で決まる', () => {
    expect(changeoverComboKey(rec)).toBe(changeoverComboKey({ ...rec, id: 6 } as typeof rec));
    expect(changeoverComboKey(rec)).not.toBe(changeoverComboKey({ ...rec, releaseNo: 2 }));
    expect(changeoverComboKey({ ...rec, prevResultId: null })).not.toBe(changeoverComboKey(rec));
  });
});
