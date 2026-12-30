// 入荷（I01）・在庫調整／廃棄／移動（I03）・期限の確認（I02）の処理。
// 判定と計算は domain、受払と残高の更新は @koume/db の postStockTx。ここはその呼び出しと入力の突き合わせだけ。
import { and, eq, like } from 'drizzle-orm';
import { z } from 'zod';
import { schema, writeAudit, nowIso, postStockTx, lotTotalQty, StockError, type Db } from '@koume/db';
import {
  UnitError, toBaseQty, parseDecimalToMilli, resolveReceiptExpiry, validateExpiryConfirmation, planStockOperation,
  nextReceiptSeq, receiptLotNo, receiptNoOf, yymmdd,
} from '@koume/domain';
import type { receiptInput, stockOpInput, lotExpiryConfirmInput } from '@koume/shared';
import { HttpError, itemUnitCtx, loadConversionRows, type AuthUser } from './lib';

/** 数量の入力（数値＋単位）を基準単位の1/1000へ。換算できない・概算・個数の端数はエラー（D-08・D-09） */
export function toBase(db: Db, itemId: number, value: string, unitId: number, where: string): { qty: number; inputQty: number } {
  const ctx = itemUnitCtx(db, itemId, loadConversionRows(db));
  try {
    const q = toBaseQty(value, unitId, ctx, { purpose: 'entry' });
    return { qty: q.qty, inputQty: parseDecimalToMilli(value) };
  } catch (e) {
    if (e instanceof UnitError) throw new HttpError(422, `${where}${e.message}`);
    throw e;
  }
}

export interface ReceivedLot {
  receipt_id: number; receipt_no: string; lot_id: number; lot_no: string; item_id: number; item_name: string;
  qty: number; expiry_date: string | null; expiry_confirmed: boolean; location_id: number;
  /** 受入時の外観NGで自動保留にしたか（D-40） */
  held: boolean;
}

/** I01：原材料・資材をロット・期限付きで受け入れる。1行＝1ロット。全行が通らなければ1件も登録しない */
export function receiveMaterials(handleDb: Db, user: AuthUser, body: z.infer<typeof receiptInput>, businessDate: string): ReceivedLot[] {
  return handleDb.transaction((tx0) => {
    const db = tx0 as unknown as Db;
    if (body.received_on > businessDate) throw new HttpError(422, `入荷日が業務日付（${businessDate}）より先です`);
    const supplier = db.select().from(schema.suppliers).where(eq(schema.suppliers.id, body.supplier_id)).get();
    if (!supplier || !supplier.is_active) throw new HttpError(422, '仕入先が見つからない、または無効です');
    const prefixM = `M${yymmdd(body.received_on)}-%`;
    const prefixR = `R${yymmdd(body.received_on)}-%`;
    const lotNos = db.select({ n: schema.lots.lot_no }).from(schema.lots).where(like(schema.lots.lot_no, prefixM)).all().map((x) => x.n);
    const receiptNos = db.select({ n: schema.material_receipts.receipt_no }).from(schema.material_receipts).where(like(schema.material_receipts.receipt_no, prefixR)).all().map((x) => x.n);
    const out: ReceivedLot[] = [];

    body.lines.forEach((line, idx) => {
      const where = `${idx + 1}行目：`;
      const item = db.select().from(schema.items).where(eq(schema.items.id, line.item_id)).get();
      if (!item) throw new HttpError(422, `${where}品目が見つかりません`);
      if (!item.is_active) throw new HttpError(422, `${where}無効な品目です`);
      if (item.item_type !== 'material' && item.item_type !== 'packaging') throw new HttpError(422, `${where}原材料・資材だけ受け入れできます（${item.name}は製品・中間品です）`);
      const { qty, inputQty } = toBase(db, item.id, line.input_value, line.input_unit_id, where);
      if (qty <= 0) throw new HttpError(422, `${where}数量は0より大きい値を入力してください`);

      const locationId = line.location_id ?? item.default_location_id;
      if (locationId == null) throw new HttpError(422, `${where}保管場所を選んでください（品目に既定の保管場所がありません）`);
      const loc = db.select().from(schema.locations).where(eq(schema.locations.id, locationId)).get();
      if (!loc || !loc.is_active) throw new HttpError(422, `${where}保管場所が見つからない、または無効です`);

      const exp = resolveReceiptExpiry({ receivedOn: body.received_on, expiryType: item.expiry_type, enteredExpiry: line.expiry_date, provisionalDays: item.provisional_shelf_life_days });
      if (!exp.ok) throw new HttpError(422, `${where}${exp.message}`);
      if (line.inspection.appearance === 'ng' && line.inspection.note === '') throw new HttpError(422, `${where}受入確認が「NG」のときは内容を入力してください（受け入れと同時に自動で保留になります）`);

      // 含有は品目の含有（注意喚起を除く）を写す。確定値（D-12・D-36）：入荷伝票への参照が確認の記録（D-38）
      const allergenIds = db.select().from(schema.item_allergens).where(eq(schema.item_allergens.item_id, item.id)).all()
        .filter((x) => x.source !== 'advisory').map((x) => x.allergen_id).sort((a, b) => a - b);

      const seq = nextReceiptSeq(body.received_on, lotNos, receiptNos);
      const lotNo = receiptLotNo(body.received_on, seq);
      const receiptNo = receiptNoOf(body.received_on, seq);
      lotNos.push(lotNo); receiptNos.push(receiptNo);
      const now = nowIso();

      const receipt = db.insert(schema.material_receipts).values({
        receipt_no: receiptNo, received_on: body.received_on, supplier_id: supplier.id, item_id: item.id, qty,
        input_qty: inputQty, input_unit_id: line.input_unit_id, location_id: locationId,
        inspection: { appearance: line.inspection.appearance, temperature_c: line.inspection.temperature_c ?? null, note: line.inspection.note },
        unit_price: line.unit_price ?? null, received_by: user.id, created_by: user.id, updated_by: user.id,
      }).returning().get();
      const ngHold = line.inspection.appearance === 'ng';
      const holdReason = `受入時の外観NG：${line.inspection.note}`;
      const lot = db.insert(schema.lots).values({
        lot_no: lotNo, item_id: item.id, origin: 'received', material_receipt_id: receipt.id, supplier_id: supplier.id,
        supplier_lot_no: line.supplier_lot_no === '' ? null : line.supplier_lot_no,
        made_on: body.received_on, expiry_type: item.expiry_type, expiry_date: exp.expiryDate, usable_from: body.received_on, expiry_confirmed: exp.expiryConfirmed,
        expiry_basis: exp.expiryDate === null ? null : exp.provisional ? '暫定（入荷日＋暫定日数）' : '仕入先表示',
        allergen_ids: allergenIds, allergens_confirmed: true, allergens_confirmed_by: user.id, allergens_confirmed_at: now,
        // D-40：受入時の外観がNGのロットは、受け入れと同時に自動で保留にする（解除は理由と実施者の記録つきの操作だけ）
        ...(ngHold ? { status: 'hold' as const, hold_reason: holdReason, held_by: user.id, held_at: now } : {}),
        created_by: user.id, updated_by: user.id,
      }).returning().get();
      postStockTx(db, {
        tx_type: 'receive', lot_id: lot.id, location_id: locationId, qty, ref_type: 'material_receipts', ref_id: receipt.id,
        input_qty: inputQty, input_unit_id: line.input_unit_id, user_id: user.id, occurred_at: now,
      });
      if (ngHold) {
        writeAudit(db, {
          user_id: user.id, action: 'hold', entity: 'lots', entity_id: lot.id, reason: holdReason,
          before: { status: 'available' }, after: { status: 'hold', auto: 'receipt_appearance_ng' },
        });
      }
      writeAudit(db, {
        user_id: user.id, action: 'create', entity: 'material_receipts', entity_id: receipt.id,
        reason: `原材料の受入（ロット ${lotNo}）`, after: { receipt_no: receiptNo, lot_no: lotNo, item_id: item.id, qty, expiry_date: exp.expiryDate, expiry_confirmed: exp.expiryConfirmed },
      });
      out.push({ receipt_id: receipt.id, receipt_no: receiptNo, lot_id: lot.id, lot_no: lotNo, item_id: item.id, item_name: item.name, qty, expiry_date: exp.expiryDate, expiry_confirmed: exp.expiryConfirmed, location_id: locationId, held: ngHold });
    });
    return out;
  });
}

/** I02：期限未確認のロットの期限を確認して確定する（確認者・日時・根拠を記録。期限を直したときは変更前後を操作ログへ） */
export function confirmLotExpiry(handleDb: Db, user: AuthUser, lotId: number, body: z.infer<typeof lotExpiryConfirmInput>) {
  return handleDb.transaction((tx0) => {
    const db = tx0 as unknown as Db;
    const lot = db.select().from(schema.lots).where(eq(schema.lots.id, lotId)).get();
    if (!lot) throw new HttpError(404, 'ロットが見つかりません');
    // D-39：品目の現在の種別ではなく、ロットに保存した作成時の種別で見る
    if (lot.expiry_type === 'none') throw new HttpError(409, 'このロットは期限の管理対象ではありません（入荷時の期限種別が「なし」）');
    const err = validateExpiryConfirmation({ madeOn: lot.made_on, currentConfirmed: lot.expiry_confirmed, expiryDate: body.expiry_date, basis: body.basis });
    if (err) throw new HttpError(lot.expiry_confirmed ? 409 : 422, err);
    const now = nowIso();
    db.update(schema.lots).set({
      expiry_date: body.expiry_date, expiry_confirmed: true, expiry_confirmed_by: user.id, expiry_confirmed_at: now, expiry_basis: body.basis, updated_by: user.id,
    }).where(eq(schema.lots.id, lotId)).run();
    const changed = lot.expiry_date !== body.expiry_date;
    writeAudit(db, {
      user_id: user.id, action: 'expiry_confirm', entity: 'lots', entity_id: lotId, reason: body.basis,
      before: { expiry_date: lot.expiry_date, expiry_confirmed: false }, after: { expiry_date: body.expiry_date, expiry_confirmed: true, expiry_changed: changed },
    });
    return db.select().from(schema.lots).where(eq(schema.lots.id, lotId)).get()!;
  });
}

/** I03：在庫の調整・廃棄・移動。受払を記録し（入力値・単位も残す：D-09）、残高を同じトランザクションで更新する */
export function applyStockOperation(handleDb: Db, user: AuthUser, body: z.infer<typeof stockOpInput>) {
  try {
    return handleDb.transaction((tx0) => {
      const db = tx0 as unknown as Db;
      const lot = db.select().from(schema.lots).where(eq(schema.lots.id, body.lot_id)).get();
      if (!lot) throw new HttpError(404, 'ロットが見つかりません');
      const bal = db.select().from(schema.inventory_balances)
        .where(and(eq(schema.inventory_balances.lot_id, lot.id), eq(schema.inventory_balances.location_id, body.location_id))).get();
      if (!bal) throw new HttpError(422, 'このロットはその保管場所にありません');
      if (body.kind === 'move') {
        const to = body.to_location_id == null ? null : db.select().from(schema.locations).where(eq(schema.locations.id, body.to_location_id)).get();
        if (!to || !to.is_active) throw new HttpError(422, '移動先の保管場所が見つからない、または無効です');
      }
      const { qty, inputQty } = toBase(db, lot.item_id, body.input_value, body.input_unit_id, '');
      const plan = planStockOperation({
        kind: body.kind, direction: body.direction, qty,
        fromBalance: { lotId: lot.id, locationId: bal.location_id, qty: bal.qty, allocatedQty: bal.allocated_qty, reservedQty: bal.reserved_qty },
        lotStatus: lot.status, toLocationId: body.to_location_id, reasonCategory: body.reason_category, reasonText: body.reason_text,
      });
      if (!plan.ok) throw new HttpError(plan.code === 'insufficient_available' || plan.code === 'disposed_lot' ? 409 : 422, plan.message);

      const now = nowIso();
      const ids: number[] = [];
      for (const leg of plan.legs) {
        ids.push(postStockTx(db, {
          tx_type: leg.txType, lot_id: lot.id, location_id: leg.locationId, qty: leg.qty, occurred_at: now,
          // 移動の入庫側は、出庫側の受払を参照する（対の記録）
          ref_type: leg.txType === 'move_in' ? 'inventory_transactions' : null, ref_id: leg.txType === 'move_in' ? ids[0]! : null,
          input_qty: inputQty, input_unit_id: body.input_unit_id, reason: plan.reason, user_id: user.id,
        }));
      }
      // 全量を廃棄してロットの実在庫が0になったら、ロットを廃棄済みにする（以後の使用可否判定は不可）
      let lotDisposed = false;
      if (body.kind === 'dispose' && lotTotalQty(db, lot.id) === 0) {
        db.update(schema.lots).set({ status: 'disposed', updated_by: user.id }).where(eq(schema.lots.id, lot.id)).run();
        lotDisposed = true;
      }
      writeAudit(db, {
        user_id: user.id, action: body.kind === 'move' ? 'move' : body.kind === 'dispose' ? 'dispose' : 'adjust', entity: 'inventory_transactions', entity_id: ids[0],
        reason: plan.reason,
        before: { lot_no: lot.lot_no, location_id: bal.location_id, qty: bal.qty },
        after: { legs: plan.legs, input_qty: inputQty, input_unit_id: body.input_unit_id, lot_disposed: lotDisposed },
      });
      return { lot_id: lot.id, lot_no: lot.lot_no, kind: body.kind, legs: plan.legs, tx_ids: ids, reason: plan.reason, lot_disposed: lotDisposed };
    });
  } catch (e) {
    if (e instanceof StockError) throw new HttpError(409, e.message);
    throw e;
  }
}
