import { openDb, resetDemo } from '@koume/db';
import { createApp } from '../src/app';

export function setup(baseDate = '2026-12-27') {
  const handle = openDb(':memory:');
  const seed = resetDemo(handle, baseDate);
  const app = createApp(handle);
  const cookies = new Map<string, string>();
  async function req(method: string, url: string, opts: { user?: number; json?: unknown; form?: FormData } = {}) {
    const headers: Record<string, string> = {};
    if (opts.user) headers.cookie = `koume_uid=${opts.user}`;
    let body: string | FormData | undefined;
    if (opts.json !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(opts.json); }
    if (opts.form) body = opts.form;
    const res = await app.request(url, { method, headers, body });
    const text = await res.text();
    let data: any = text;
    try { data = JSON.parse(text); } catch { /* CSV など */ }
    return { status: res.status, data, headers: res.headers };
  }
  return { handle, seed, app, req, cookies };
}

// 利用者ID（シードの順：U01 管理者 … U09 出荷）
export const U = { admin: 1, office: 2, planner: 3, floor1: 4, floor2: 5, manager: 6, warehouse: 7, quality: 8, shipping: 9 };
