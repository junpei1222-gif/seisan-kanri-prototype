import { Hono } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';
import { ZodError } from 'zod';
import fs from 'node:fs';
import path from 'node:path';
import { StockError, type DbHandle } from '@koume/db';
import { HttpError, type AppEnv } from './lib';
import { session } from './routes/session';
import { masters } from './routes/masters';
import { items } from './routes/items';
import { boms } from './routes/boms';
import { imports } from './routes/imports';
import { lots } from './routes/lots';
import { stock } from './routes/stock';
import { orders } from './routes/orders';
import { plan } from './routes/plan';
import { production } from './routes/production';
import { shipping } from './routes/shipping';
import { trace } from './routes/trace';
import { records } from './routes/records';
import { variance } from './routes/variance';
import { authMiddleware } from './auth';

export interface AppOptions { staticDir?: string }

export function createApp(handle: DbHandle, opts: AppOptions = {}) {
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => { c.set('db', handle.db); c.set('sqlite', handle.sqlite); c.set('handle', handle); await next(); });

  const api = new Hono<AppEnv>();
  api.route('/', session);
  // 以降のAPIはログイン必須（各ルーターで requireUser。ここでは利用者を読み込む）
  api.use('*', authMiddleware);
  api.route('/', masters);
  api.route('/', items);
  api.route('/', boms);
  api.route('/', imports);
  api.route('/', lots);
  api.route('/', stock);
  api.route('/', orders);
  api.route('/', plan);
  api.route('/', production);
  api.route('/', shipping);
  api.route('/', trace);
  api.route('/', records);
  api.route('/', variance);
  api.get('/health', (c) => c.json({ ok: true }));
  // デモ用CSV（5.1：取込用CSV。シードと一緒に配置）
  api.get('/demo-files/:name', (c) => {
    const name = c.req.param('name');
    if (!/^[\w.-]+\.csv$/.test(name)) throw new HttpError(404, 'ファイルがありません');
    const p = path.resolve(import.meta.dirname, '../../../packages/db/demo-data', name);
    if (!fs.existsSync(p)) throw new HttpError(404, 'ファイルがありません');
    return new Response(fs.readFileSync(p), { headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="${name}"` } });
  });
  app.route('/api', api);

  app.onError((err, c) => {
    if (err instanceof HttpError) return c.json({ error: err.message, details: err.details }, err.status);
    if (err instanceof ZodError) return c.json({ error: err.issues.map((i) => `${i.path.join('.') || '入力'}: ${i.message}`).join(' / '), details: err.issues }, 400);
    if (err instanceof StockError) return c.json({ error: err.message }, 409);
    const code = (err as { code?: string }).code ?? '';
    if (code === 'SQLITE_CONSTRAINT_UNIQUE') return c.json({ error: '同じコード（または同じ組み合わせ）がすでに登録されています', details: err.message }, 409);
    if (code === 'SQLITE_CONSTRAINT_FOREIGNKEY') return c.json({ error: '参照先が存在しない、または他のデータから参照されているため処理できません', details: err.message }, 409);
    if (code.startsWith('SQLITE_CONSTRAINT')) return c.json({ error: `制約に違反しています：${err.message}` }, 409);
    console.error(err);
    return c.json({ error: '内部エラーが発生しました' }, 500);
  });

  if (opts.staticDir && fs.existsSync(opts.staticDir)) {
    const root = path.relative(process.cwd(), opts.staticDir) || '.';
    app.use('/*', serveStatic({ root }));
    app.get('*', (c) => c.html(fs.readFileSync(path.join(opts.staticDir!, 'index.html'), 'utf8'))); // SPA のフォールバック
  }
  return app;
}
