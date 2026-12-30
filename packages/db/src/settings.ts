import { eq } from 'drizzle-orm';
import type { Db } from './client';
import { app_settings } from './schema';

export type SettingKey = 'business_date' | 'demo_base_date' | 'expiry_warning_days' | 'variance_threshold_permille' | 'allow_date_advance';

export function getSetting<T>(db: Db, key: SettingKey): T | undefined {
  const r = db.select().from(app_settings).where(eq(app_settings.key, key)).get();
  return r?.value as T | undefined;
}

export function setSetting(db: Db, key: SettingKey, value: unknown, userId?: number | null): void {
  const ex = db.select().from(app_settings).where(eq(app_settings.key, key)).get();
  if (ex) db.update(app_settings).set({ value, updated_by: userId ?? null }).where(eq(app_settings.id, ex.id)).run();
  else db.insert(app_settings).values({ key, value, created_by: userId ?? null }).run();
}

export function getBusinessDate(db: Db): string {
  const v = getSetting<string>(db, 'business_date');
  if (!v) throw new Error('業務日付が未設定です（デモデータをリセットしてください）');
  return v;
}
