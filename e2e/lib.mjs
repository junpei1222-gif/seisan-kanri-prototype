// 通しテストの共通部品：サーバの起動、ブラウザ、ログイン、DB の読み取り（ロット別名の照合）
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import Database from 'better-sqlite3';

export const here = path.dirname(fileURLToPath(import.meta.url));
export const appDir = path.resolve(here, '..');
export const SHOTS = process.env.E2E_SHOTS ?? path.join(here, 'shots');
fs.mkdirSync(SHOTS, { recursive: true });

export const add = (s, k) => { const d = new Date(s + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + k); return d.toISOString().slice(0, 10); };
export const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej); });

/** 空のDBでサーバを起動する（起動時に 5.1 の履歴つきでデモデータを投入する）。業務日付 D は baseDate（省略時は今日） */
export async function startServer({ baseDate } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'koume-e2e-'));
  const dbPath = path.join(dir, 'e2e.db');
  const port = await freePort();
  if (!fs.existsSync(path.join(appDir, 'apps/web/dist/index.html'))) throw new Error('画面がビルドされていません。先に npm run build を実行してください');
  const child = spawn(process.execPath, ['--import', 'tsx', 'apps/server/src/main.ts'], {
    cwd: appDir, env: { ...process.env, KOUME_DB: dbPath, PORT: String(port), HOST: '127.0.0.1' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => { log += d; }); child.stderr.on('data', (d) => { log += d; });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) { try { const r = await fetch(base + '/api/me'); if (r.status < 500) break; } catch { /* 起動待ち */ } await new Promise((r) => setTimeout(r, 300)); if (i === 99) throw new Error('サーバが起動しません\n' + log); }
  const api = async (method, url, uid, body) => {
    const r = await fetch(base + '/api/' + url, { method, headers: { cookie: `koume_uid=${uid}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : (method === 'POST' ? '{}' : undefined) });
    const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; } return { status: r.status, data: j };
  };
  if (baseDate) { const r = await api('POST', 'demo/reset', 1, { base_date: baseDate }); assert.equal(r.status, 200, JSON.stringify(r)); }
  const D = (await api('GET', 'me', 1)).data.settings.business_date;
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  const stop = async () => { db.close(); child.kill('SIGTERM'); await new Promise((r) => setTimeout(r, 300)); fs.rmSync(dir, { recursive: true, force: true }); };
  return { base, api, D, db, dbPath, stop, log: () => log };
}

export async function openBrowser(base, { viewport = { width: 1360, height: 900 } } = {}) {
  const browser = await chromium.launch({ args: ['--no-sandbox'], ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) });
  const ctx = await browser.newContext({ viewport });
  const page = await ctx.newPage();
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('response', (r) => { if (r.status() >= 400 && !r.url().includes('favicon')) errors.push(`http ${r.status()} ${r.request().method()} ${r.url().replace(base, '')}`); });
  page.on('dialog', (d) => d.dismiss().catch(() => {}));
  const login = async (uid) => { await ctx.clearCookies(); await ctx.addCookies([{ name: 'koume_uid', value: String(uid), url: base }]); };
  const shot = (name) => page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true });
  const text = () => page.locator('main').innerText();
  return { browser, ctx, page, errors, login, shot, text };
}

/** 段階の結果を集める。失敗しても次の段階へ進み、最後にまとめて報告する */
export function makeReporter() {
  const rows = [];
  const stage = async (name, fn) => {
    const t0 = Date.now();
    try { await fn(); rows.push({ name, ok: true, ms: Date.now() - t0 }); console.log(`✔ ${name}`); }
    catch (e) { rows.push({ name, ok: false, ms: Date.now() - t0, error: String(e.message ?? e).split('\n').slice(0, 6).join(' / ') }); console.log(`✘ ${name}\n   ${String(e.message ?? e).split('\n').slice(0, 8).join('\n   ')}`); }
  };
  return { rows, stage };
}
export { assert };
