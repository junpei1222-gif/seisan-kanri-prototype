import { serve } from '@hono/node-server';
import path from 'node:path';
import { openDb, DEFAULT_DB_PATH, resetDemo, getSetting } from '@koume/db';
import { todayJst } from '@koume/domain';
import { createApp } from './app';

const dbPath = process.env.KOUME_DB ?? DEFAULT_DB_PATH;
const handle = openDb(dbPath);
handle.demoHistory = true; // 起動時の初期投入と画面の「デモデータをリセット」で、5.1 の過去履歴（製品ロット・製造実績・出荷など）も入れる
// 初回起動（業務日付が未設定）なら架空データを投入する
if (!getSetting(handle.db, 'business_date')) {
  const r = resetDemo(handle, todayJst());
  console.log(`デモデータを投入しました（業務日付 ${r.baseDate}）`);
}
const staticDir = path.resolve(import.meta.dirname, '../../web/dist');
const app = createApp(handle, { staticDir });
const port = Number(process.env.PORT ?? 3000);
serve({ fetch: app.fetch, port, hostname: process.env.HOST ?? '0.0.0.0' }, (i) => console.log(`生産管理システム 試作品: http://localhost:${i.port}  （DB: ${dbPath}）`));
