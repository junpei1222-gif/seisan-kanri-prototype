// I04 ロットトレース（3.7）。参照は全員、一括保留は品質（lot.hold。管理者は全権）。
import { Hono } from 'hono';
import { z } from 'zod';
import { requirePerm, requireUser } from '../auth';
import { HttpError, readJson, type AppEnv } from '../lib';
import { findLotByNo, holdRelatedLots, searchLots, traceLot } from '../trace-service';

export const trace = new Hono<AppEnv>();
trace.use('/*', requireUser);

trace.get('/trace/search', (c) => {
  const q = c.req.query('q') ?? '';
  if (q.trim() === '') throw new HttpError(400, 'ロット番号を入力してください');
  const db = c.var.db;
  const exact = findLotByNo(db, q);
  return c.json({ exact_lot_id: exact?.id ?? null, lots: searchLots(db, q) });
});

trace.get('/trace/lots/:id', (c) => {
  const id = Number(c.req.param('id'));
  if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'ロットIDが正しくありません');
  return c.json(traceLot(c.var.db, id));
});

const holdInput = z.object({ reason: z.string().trim().min(1, '保留の理由を入力してください'), lot_ids: z.array(z.number().int().positive()).optional() });

trace.post('/trace/lots/:id/hold-related', requirePerm('lot.hold'), async (c) => {
  const id = Number(c.req.param('id'));
  if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'ロットIDが正しくありません');
  const body = await readJson(c, holdInput);
  return c.json(holdRelatedLots(c.var.db, c.get('user'), id, body.reason, body.lot_ids));
});
