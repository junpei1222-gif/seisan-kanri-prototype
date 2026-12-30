// 日付ユーティリティ（業務日付：D-23）。日付は YYYY-MM-DD の文字列で扱い、タイムゾーンに依存しない。
const RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isValidDate(s: string): boolean {
  const m = RE.exec(s);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

function toUtc(s: string): number {
  if (!isValidDate(s)) throw new Error(`不正な日付: ${s}`);
  const m = RE.exec(s)!;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

function fromUtc(ms: number): string {
  const d = new Date(ms);
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${p(d.getUTCFullYear(), 4)}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
}

export function addDays(s: string, days: number): string {
  return fromUtc(toUtc(s) + days * 86400000);
}

/** a - b（日数） */
export function diffDays(a: string, b: string): number {
  return Math.round((toUtc(a) - toUtc(b)) / 86400000);
}

export function maxDate(a: string, b: string): string {
  return a >= b ? a : b;
}

/** システム日付（日本時間）の YYYY-MM-DD。業務日付の既定値（D-23） */
export function todayJst(now: Date = new Date()): string {
  return fromUtc(now.getTime() + 9 * 3600 * 1000);
}

/** 業務日付を進める（日数は1以上）。日付送りが許可されていなければエラー（D-23：本番は無効） */
export function advanceBusinessDate(current: string, days: number, allowed: boolean): string {
  if (!allowed) throw new Error('この環境では業務日付を進められません');
  if (!Number.isInteger(days) || days < 1) throw new Error('進める日数は1以上の整数です');
  return addDays(current, days);
}
