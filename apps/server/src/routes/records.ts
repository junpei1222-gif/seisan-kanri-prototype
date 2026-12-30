// A02 製造記録・切替記録照会（3.9）。参照は全員（画面のメニューは製造責任者・品質）。
import { Hono } from 'hono';
import { getBusinessDate } from '@koume/db';
import { requireUser } from '../auth';
import type { AppEnv } from '../lib';
import { a02Records, parseA02Filter } from '../records-service';

export const records = new Hono<AppEnv>();
records.use('/*', requireUser);

records.get('/a02/records', (c) => c.json({ business_date: getBusinessDate(c.var.db), ...a02Records(c.var.db, parseA02Filter(c.req.query())) }));
