import { eq } from 'drizzle-orm';
import type { Context } from 'hono';
import { schema, type Db } from '@koume/db';
import { isValidDate, type ConversionRow, type ItemUnitCtx } from '@koume/domain';
import type { Role } from '@koume/shared';

export class HttpError extends Error {
  constructor(public status: 400 | 401 | 403 | 404 | 409 | 422, message: string, public details?: unknown) {
    super(message);
  }
}

export interface AuthUser { id: number; code: string; name: string; role: Role }
export type AppEnv = { Variables: { user: AuthUser; db: Db; sqlite: import('better-sqlite3').Database; handle: import('@koume/db').DbHandle } };
export type Ctx = Context<AppEnv>;

export function loadConversionRows(db: Db): ConversionRow[] {
  return db.select().from(schema.unit_conversions).all().map((c) => ({
    itemId: c.item_id, fromUnitId: c.from_unit_id, toUnitId: c.to_unit_id, factorMilli: c.factor_milli, isApproximate: c.is_approximate,
  }));
}

export function unitDimension(db: Db, unitId: number): string | undefined {
  return db.select().from(schema.units).where(eq(schema.units.id, unitId)).get()?.dimension;
}

export function itemUnitCtx(db: Db, itemId: number, conversions?: ConversionRow[]): ItemUnitCtx {
  const it = db.select().from(schema.items).where(eq(schema.items.id, itemId)).get();
  if (!it) throw new HttpError(404, '品目が見つかりません');
  return { itemId, baseUnitId: it.base_unit_id, baseIsCount: unitDimension(db, it.base_unit_id) === 'count', conversions: conversions ?? loadConversionRows(db) };
}

/** 含有導出の評価日（D-32）。?evaluation_date= があればその日（製造予定日など）、なければ業務日付。 */
export function evaluationDateOf(c: Ctx, businessDate: string): string {
  const q = c.req.query('evaluation_date');
  if (q === undefined || q === '') return businessDate;
  if (!isValidDate(q) || q < '0100-01-01') throw new HttpError(400, '評価日は実在する日付を YYYY-MM-DD 形式で指定してください');
  return q;
}

export function mustFind<T>(row: T | undefined | null, what: string): T {
  if (!row) throw new HttpError(404, `${what}が見つかりません`);
  return row;
}

export async function readJson<T>(c: Ctx, schemaObj: { parse(v: unknown): T }): Promise<T> {
  let body: unknown;
  try { body = await c.req.json(); } catch { throw new HttpError(400, 'JSONとして読めません'); }
  return schemaObj.parse(body);
}

