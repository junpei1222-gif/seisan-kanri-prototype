// T01 現場トップ・T02 アレルゲン切替確認・T03 製造実績入力のAPI（3.6、D-11・D-13、4.4項6）。判定は domain、更新は production-service。
import { Hono } from 'hono';
import { getBusinessDate } from '@koume/db';
import { changeoverCheckInput, startProductionInput, resultDraftInput, consumeInput, registerInput, correctionInput } from '@koume/shared';
import { requirePerm, requireUser } from '../auth';
import { HttpError, readJson, type AppEnv } from '../lib';
import {
  changeoverInfo, completeOrder, consumeOk, correctResult, discardDraft, floorBoard, lookupLot, orderWork, recordChangeover, registerResult,
  releaseConsumption, resultDetail, saveDraft, startProduction,
} from '../production-service';

export const production = new Hono<AppEnv>();
production.use('/*', requireUser);

const id = (v: string | undefined, what: string) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, `${what}が正しくありません`);
  return n;
};

// ---- T01 ----
production.get('/floor/board', (c) => {
  const db = c.var.db;
  const q = c.req.query('line_id');
  return c.json(floorBoard(db, q ? id(q, 'ライン') : null, getBusinessDate(db)));
});

// ---- 指示（T03を開く前の状況・開始・終了） ----
production.get('/floor/orders/:id', (c) => c.json(orderWork(c.var.db, id(c.req.param('id'), '指示'), getBusinessDate(c.var.db))));
production.post('/floor/orders/:id/start', requirePerm('floor.work'), async (c) => {
  const body = await readJson(c, startProductionInput);
  const db = c.var.db;
  const draft = startProduction(db, c.get('user'), id(c.req.param('id'), '指示'), body.kind, getBusinessDate(db));
  return c.json({ result_id: draft.id }, 201);
});
production.post('/floor/orders/:id/complete', requirePerm('floor.work'), (c) => c.json(completeOrder(c.var.db, c.get('user'), id(c.req.param('id'), '指示'))));

// ---- T02 ----
production.get('/floor/orders/:id/changeover', (c) => c.json(changeoverInfo(c.var.db, id(c.req.param('id'), '指示'), getBusinessDate(c.var.db))));
production.post('/floor/changeover-checks', requirePerm('floor.work'), async (c) => {
  const body = await readJson(c, changeoverCheckInput);
  const db = c.var.db;
  return c.json(recordChangeover(db, c.get('user'), body, getBusinessDate(db)), 201);
});

// ---- T03 ----
production.get('/floor/results/:id', (c) => c.json(resultDetail(c.var.db, id(c.req.param('id'), '実績'), getBusinessDate(c.var.db))));
production.get('/floor/results/:id/lot-lookup', (c) => {
  const lotNo = c.req.query('lot_no') ?? '';
  if (lotNo.trim() === '') throw new HttpError(400, 'ロット番号を入力してください');
  return c.json(lookupLot(c.var.db, id(c.req.param('id'), '実績'), lotNo));
});
production.put('/floor/results/:id', requirePerm('floor.work'), async (c) => {
  const body = await readJson(c, resultDraftInput);
  const db = c.var.db;
  saveDraft(db, c.get('user'), id(c.req.param('id'), '実績'), body, getBusinessDate(db));
  return c.json(resultDetail(db, id(c.req.param('id'), '実績'), getBusinessDate(db)));
});
production.post('/floor/results/:id/consume', requirePerm('floor.work'), async (c) => {
  const body = await readJson(c, consumeInput);
  const db = c.var.db;
  return c.json(consumeOk(db, c.get('user'), id(c.req.param('id'), '実績'), body, getBusinessDate(db)), 201);
});
production.delete('/floor/results/:id/consumptions/:cid', requirePerm('floor.work'), (c) => {
  const db = c.var.db;
  return c.json(releaseConsumption(db, c.get('user'), id(c.req.param('id'), '実績'), id(c.req.param('cid'), '投入'), getBusinessDate(db)));
});
production.post('/floor/results/:id/register', requirePerm('floor.work'), async (c) => {
  const body = c.req.raw.body ? await readJson(c, registerInput) : {};
  const db = c.var.db;
  return c.json(registerResult(db, c.get('user'), id(c.req.param('id'), '実績'), getBusinessDate(db), body), 201);
});
production.post('/floor/results/:id/discard', requirePerm('floor.work'), (c) => c.json(discardDraft(c.var.db, c.get('user'), id(c.req.param('id'), '実績'))));
production.post('/floor/results/:id/correct', requirePerm('result.correct'), async (c) => {
  const body = await readJson(c, correctionInput);
  return c.json(correctResult(c.var.db, c.get('user'), id(c.req.param('id'), '実績'), body));
});
