// ログイン・設定・業務日付・デモ管理・ダッシュボード・操作ログ照会
import { Hono } from 'hono';
import { and, desc, eq, sql } from 'drizzle-orm';
import { schema, getSetting, getBusinessDate, setSetting, writeAudit, resetDemo } from '@koume/db';
import { advanceBusinessDate, addDays, diffDays, todayJst, isValidDate, lotExpiryView, lotAllergensConfirmed } from '@koume/domain';
import { loginInput, demoResetInput, screensForRole, IMPLEMENTED_STEP } from '@koume/shared';
import { z } from 'zod';
import { authMiddleware, requireUser, requirePerm, loginCookie, logoutCookie } from '../auth';
import { HttpError, readJson, type AppEnv } from '../lib';
import { dashboardExtras } from '../dashboard-service';

export const session = new Hono<AppEnv>();

session.get('/users', (c) => {
  // ログイン画面用（ログイン前に使うので認証不要）
  const rows = c.var.db.select().from(schema.users).where(eq(schema.users.is_active, true)).orderBy(schema.users.id).all();
  return c.json(rows.map((u) => ({ id: u.id, code: u.code, name: u.name, role: u.role })));
});

session.post('/login', async (c) => {
  const { user_id } = await readJson(c, loginInput);
  const u = c.var.db.select().from(schema.users).where(eq(schema.users.id, user_id)).get();
  if (!u || !u.is_active) throw new HttpError(404, '利用者が見つかりません');
  loginCookie(c, u.id);
  return c.json({ id: u.id, code: u.code, name: u.name, role: u.role });
});

session.post('/logout', (c) => { logoutCookie(c); return c.json({ ok: true }); });

session.use('/*', authMiddleware);

function settingsOf(c: import('../lib').Ctx) {
  const db = c.var.db;
  return {
    business_date: getBusinessDate(db),
    demo_base_date: getSetting<string>(db, 'demo_base_date') ?? null,
    expiry_warning_days: getSetting<number>(db, 'expiry_warning_days') ?? 7,
    variance_threshold_permille: getSetting<number>(db, 'variance_threshold_permille') ?? 50,
    allow_date_advance: getSetting<boolean>(db, 'allow_date_advance') ?? false,
    implemented_step: IMPLEMENTED_STEP,
  };
}

session.get('/me', (c) => {
  const u = c.get('user');
  if (!u) return c.json({ user: null, settings: settingsOf(c) });
  return c.json({ user: u, screens: screensForRole(u.role).map((s) => s.id), settings: settingsOf(c) });
});

session.use('/*', requireUser);

session.get('/settings', (c) => c.json(settingsOf(c)));

// ---- デモ管理（管理者のみ：S01） ----

/** 日付を進めたときに影響を受ける件数（D-13、S01の確認表示） */
function advanceImpact(c: import('../lib').Ctx) {
  const db = c.var.db;
  const today = getBusinessDate(db);
  const drafts = db.select({ n: sql<number>`count(*)` }).from(schema.production_results).where(eq(schema.production_results.status, 'draft')).get()!.n;
  const dueToday = db.select({ n: sql<number>`count(*)` }).from(schema.production_orders)
    .where(and(eq(schema.production_orders.status, 'released'), eq(schema.production_orders.planned_date, today))).get()!.n;
  return { business_date: today, next_date: addDays(today, 1), draft_results: drafts, released_due_today: dueToday };
}

session.get('/demo/advance-preview', requirePerm('demo.manage'), (c) => c.json(advanceImpact(c)));

session.post('/demo/advance', requirePerm('demo.manage'), async (c) => {
  const db = c.var.db;
  const days = z.object({ days: z.number().int().min(1).max(31).default(1) }).parse(await c.req.json().catch(() => ({}))).days;
  const before = getBusinessDate(db);
  let after: string;
  try { after = advanceBusinessDate(before, days, getSetting<boolean>(db, 'allow_date_advance') ?? false); }
  catch (e) { throw new HttpError(409, (e as Error).message); }
  db.transaction((tx) => {
    setSetting(tx as never, 'business_date', after, c.get('user').id);
    writeAudit(tx as never, { user_id: c.get('user').id, action: 'date_advance', entity: 'app_settings', reason: `業務日付を${days}日進めました`, before: { business_date: before }, after: { business_date: after } });
  });
  return c.json({ business_date: after });
});

session.post('/demo/reset', requirePerm('demo.manage'), async (c) => {
  const body = await readJson(c, demoResetInput.extend({}));
  const base = body.base_date ?? todayJst();
  if (!isValidDate(base)) throw new HttpError(400, '基準日が正しくありません');
  const r = resetDemo(c.var.handle, base);
  return c.json({ business_date: r.baseDate });
});

// ---- ダッシュボード（S02：在庫のカード＋ステップ6で製造・出荷・不足・差異・切替・下書き・予定日超過・出荷遅れを追加） ----

session.get('/dashboard', (c) => {
  const db = c.var.db;
  const today = getBusinessDate(db);
  const warn = getSetting<number>(db, 'expiry_warning_days') ?? 7;
  const lotRows = db.select({
    lot: schema.lots, item_name: schema.items.name, item_code: schema.items.code, unit_name: schema.units.name, qty: sql<number>`coalesce(sum(${schema.inventory_balances.qty}), 0)`,
  }).from(schema.lots).innerJoin(schema.items, eq(schema.items.id, schema.lots.item_id))
    .innerJoin(schema.units, eq(schema.units.id, schema.items.base_unit_id))
    .leftJoin(schema.inventory_balances, eq(schema.inventory_balances.lot_id, schema.lots.id))
    .groupBy(schema.lots.id).all();
  const withStock = lotRows.filter((r) => r.qty > 0 && r.lot.status !== 'disposed')
    .map(r => ({ ...r, lot: { ...r.lot, ...lotExpiryView(r.lot) } }));
  const shape = (r: (typeof lotRows)[number]) => ({ lot_id: r.lot.id, lot_no: r.lot.lot_no, item_name: r.item_name, expiry_type: r.lot.expiry_type, expiry_date: r.lot.expiry_date, qty: r.qty, unit_name: r.unit_name, days_left: r.lot.expiry_date ? diffDays(r.lot.expiry_date, today) : null });
  return c.json({
    business_date: today,
    expiry_warning_days: warn,
    expired_lots: withStock.filter((r) => r.lot.expiry_date && r.lot.expiry_date < today).map(shape),
    expiring_lots: withStock.filter((r) => r.lot.expiry_date && r.lot.expiry_date >= today && diffDays(r.lot.expiry_date, today) <= warn).map(shape),
    unconfirmed_lots: withStock.filter((r) => !r.lot.expiry_confirmed).map(shape),
    allergen_pending_lots: withStock.filter((r) => !lotAllergensConfirmed(r.lot))
      .map((r) => ({ ...shape(r), origin: r.lot.origin })),
    // 根拠付きの確認操作で「含有なし」と確定したロット（未確認とは別。D-36）
    allergen_confirmed_none_lots: withStock.filter((r) => lotAllergensConfirmed(r.lot) && r.lot.allergens_confirmed_by !== null && r.lot.allergen_ids.length === 0)
      .map((r) => ({ ...shape(r), confirmed_at: r.lot.allergens_confirmed_at })),
    hold_lots: withStock.filter((r) => r.lot.status === 'hold').map(shape),
    ...dashboardExtras(db, today),
  });
});

// ---- 操作ログ照会（管理者） ----

session.get('/audit-logs', requirePerm('audit.view'), (c) => {
  const db = c.var.db;
  const limit = Math.min(Number(c.req.query('limit') ?? 100) || 100, 500);
  const entity = c.req.query('entity');
  const rows = db.select({ log: schema.audit_logs, user_name: schema.users.name }).from(schema.audit_logs)
    .leftJoin(schema.users, eq(schema.users.id, schema.audit_logs.user_id))
    .where(entity ? eq(schema.audit_logs.entity, entity) : undefined)
    .orderBy(desc(schema.audit_logs.id)).limit(limit).all();
  return c.json(rows.map((r) => ({ ...r.log, user_name: r.user_name })));
});

