// A01 計画実績差異（3.9、D-28）。参照は全員（画面のメニューは製造責任者）。
import { Hono } from 'hono';
import { getBusinessDate } from '@koume/db';
import { isValidDate } from '@koume/domain';
import { requireUser } from '../auth';
import { HttpError, type AppEnv } from '../lib';
import { a01OrderDetail, a01Variance, parseA01Filter } from '../variance-service';

export const variance = new Hono<AppEnv>();
variance.use('/*', requireUser);

variance.get('/a01/variance', (c) => c.json(a01Variance(c.var.db, parseA01Filter(c.req.query(), isValidDate), getBusinessDate(c.var.db))));
variance.get('/a01/orders/:id', (c) => {
  const id = Number(c.req.param('id'));
  if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, '指示が正しくありません');
  return c.json(a01OrderDetail(c.var.db, id));
});
