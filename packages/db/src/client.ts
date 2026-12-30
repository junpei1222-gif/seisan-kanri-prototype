import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as schema from './schema';

export type Db = BetterSQLite3Database<typeof schema>;
export interface DbHandle {
  db: Db; sqlite: Database.Database; path: string;
  /** true のとき、デモのリセットで5.1の過去履歴（製品ロット・製造実績・出荷など）も入れる。起動時（main.ts）とCLIが指定。テストは既定の false */
  demoHistory?: boolean;
}

const here = path.dirname(fileURLToPath(import.meta.url));
export const MIGRATIONS_DIR = path.resolve(here, '../migrations');

/** DBを開いてマイグレーションを適用する。path に ':memory:' を渡すとテスト用の一時DB */
export function openDb(dbPath: string): DbHandle {
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  const sqlite = new Database(dbPath);
  sqlite.pragma('foreign_keys = ON');
  if (dbPath !== ':memory:') sqlite.pragma('journal_mode = WAL');
  const db = drizzle(sqlite, { schema });
  migrate(db, { migrationsFolder: MIGRATIONS_DIR });
  return { db, sqlite, path: dbPath };
}

export const DEFAULT_DB_PATH = path.resolve(here, '../../../data/koume.db');
