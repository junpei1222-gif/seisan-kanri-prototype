import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import type { MiddlewareHandler } from 'hono';
import { eq } from 'drizzle-orm';
import { schema } from '@koume/db';
import { can, type Permission } from '@koume/shared';
import { HttpError, type AppEnv } from './lib';

export const COOKIE = 'koume_uid';

/** 利用者選択式の簡易ログイン（D-16）：Cookieの利用者IDを読む。本人確認ではない */
export const authMiddleware: MiddlewareHandler<AppEnv> = async (c, next) => {
  const raw = getCookie(c, COOKIE);
  const id = raw ? Number(raw) : NaN;
  if (Number.isInteger(id)) {
    const u = c.var.db.select().from(schema.users).where(eq(schema.users.id, id)).get();
    if (u && u.is_active) c.set('user', { id: u.id, code: u.code, name: u.name, role: u.role });
  }
  await next();
};

export const requireUser: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!c.get('user')) throw new HttpError(401, 'ログインしてください');
  await next();
};

export function requirePerm(perm: Permission): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const u = c.get('user');
    if (!u) throw new HttpError(401, 'ログインしてください');
    if (!can(u.role, perm)) throw new HttpError(403, 'この操作の権限がありません');
    await next();
  };
}

export function loginCookie(c: Parameters<typeof setCookie>[0], userId: number) {
  setCookie(c, COOKIE, String(userId), { path: '/', httpOnly: true, sameSite: 'Lax', maxAge: 60 * 60 * 24 * 7 });
}
export function logoutCookie(c: Parameters<typeof deleteCookie>[0]) { deleteCookie(c, COOKIE, { path: '/' }); }
