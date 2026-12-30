// `npm run db:reset [YYYY-MM-DD]`：DBを作り直してデモデータを投入する
import { openDb, DEFAULT_DB_PATH } from './client';
import { resetDemo } from './seed';
import { todayJst } from '@koume/domain';

const base = process.argv[2] ?? todayJst();
const dbPath = process.env.KOUME_DB ?? DEFAULT_DB_PATH;
const h = openDb(dbPath);
h.demoHistory = true; // 5.1 の過去履歴（製品ロット・製造実績・出荷など）も入れる
const r = resetDemo(h, base);
console.log(`DB: ${dbPath}\nデモ基準日（業務日付）: ${r.baseDate}\nロット別名:`, r.lotAliases);
