// 単位換算（D-08、D-09）。数量は基準単位の1/1000を整数で保持する。浮動小数は使わない。
export type UnitDimension = 'weight' | 'count' | 'volume' | 'package';

export interface UnitInfo {
  id: number;
  code: string;
  name: string;
  dimension: UnitDimension;
}

/** unit_conversions の1行。1 from_unit ＝ factorMilli/1000 to_unit */
export interface ConversionRow {
  itemId: number | null;
  fromUnitId: number;
  toUnitId: number;
  factorMilli: number;
  isApproximate: boolean;
}

export interface ItemUnitCtx {
  itemId: number;
  baseUnitId: number;
  /** 基準単位が個数（製造・引当・出荷は整数個に限る：D-09） */
  baseIsCount: boolean;
  conversions: ConversionRow[];
}

export type UnitErrorCode =
  | 'invalid_value'
  | 'too_many_decimals'
  | 'no_conversion'
  | 'approximate_not_allowed'
  | 'not_integer_count';

export class UnitError extends Error {
  constructor(public code: UnitErrorCode, message: string) {
    super(message);
    this.name = 'UnitError';
  }
}

// ---- 十進数文字列 ⇔ 1/1000 整数 ----

/** "1.25" → 1250（千分の一単位）。小数は3桁まで（それ以下の桁の入力は誤差を生むため受け付けない） */
export function parseDecimalToMilli(input: string | number): number {
  const s = typeof input === 'number' ? numberToPlain(input) : input.trim();
  const m = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) throw new UnitError('invalid_value', `数値として読めません: ${String(input)}`);
  const frac = m[3] ?? '';
  if (frac.replace(/0+$/, '').length > 3) throw new UnitError('too_many_decimals', `小数は3桁までです: ${s}`);
  const milli = BigInt(m[2]!) * 1000n + BigInt((frac + '000').slice(0, 3));
  const v = Number(milli);
  if (!Number.isSafeInteger(v)) throw new UnitError('invalid_value', `数値が大きすぎます: ${s}`);
  return m[1] === '-' ? -v : v;
}

function numberToPlain(n: number): string {
  if (!Number.isFinite(n)) throw new UnitError('invalid_value', '数値ではありません');
  // toString が指数表記になる範囲は業務上ありえないので、固定小数で出して末尾を整える
  const s = String(n);
  if (/e/i.test(s)) return n.toFixed(6).replace(/\.?0+$/, '');
  return s;
}

/** 1250 → "1.25" */
export function formatMilli(milli: number): string {
  const neg = milli < 0;
  const a = Math.abs(milli);
  const i = Math.floor(a / 1000);
  const f = String(a % 1000).padStart(3, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${i}${f ? '.' + f : ''}`;
}

// ---- 有理数（BigInt） ----
interface Ratio { n: bigint; d: bigint }

const ratioOf = (factorMilli: number): Ratio => ({ n: BigInt(factorMilli), d: 1000n });
const mul = (a: Ratio, b: Ratio): Ratio => ({ n: a.n * b.n, d: a.d * b.d });
const inv = (a: Ratio): Ratio => ({ n: a.d, d: a.n });

/** 四捨五入（0から遠い方へ丸める） */
function roundDiv(n: bigint, d: bigint): bigint {
  const neg = (n < 0n) !== (d < 0n);
  const an = n < 0n ? -n : n;
  const ad = d < 0n ? -d : d;
  const q = (2n * an + ad) / (2n * ad);
  return neg ? -q : q;
}

function safeQty(qty: bigint): number {
  const n = Number(qty);
  if (!Number.isSafeInteger(n)) throw new UnitError('invalid_value', '換算結果が大きすぎます');
  return n;
}

interface Resolved { ratio: Ratio; approximate: boolean }

/**
 * from の単位から品目の基準単位への換算係数を求める。
 * 解決順（4.3 unit_conversions）：①品目別 → ②共通（直接） → ③共通を最大3段たどって基準単位へ。どれもなければ null。
 */
export function resolveToBase(ctx: ItemUnitCtx, fromUnitId: number): Resolved | null {
  if (fromUnitId === ctx.baseUnitId) return { ratio: { n: 1n, d: 1n }, approximate: false };
  const own = ctx.conversions.find((c) => c.itemId === ctx.itemId && c.fromUnitId === fromUnitId && c.toUnitId === ctx.baseUnitId);
  if (own) return { ratio: ratioOf(own.factorMilli), approximate: own.isApproximate };
  const common = ctx.conversions.filter((c) => c.itemId === null);
  const direct = common.find((c) => c.fromUnitId === fromUnitId && c.toUnitId === ctx.baseUnitId);
  if (direct) return { ratio: ratioOf(direct.factorMilli), approximate: direct.isApproximate };
  // 共通換算のグラフ（逆向きも辿る）を幅優先で探す
  type Node = { unit: number; ratio: Ratio; approx: boolean; depth: number };
  const seen = new Set<number>([fromUnitId]);
  let frontier: Node[] = [{ unit: fromUnitId, ratio: { n: 1n, d: 1n }, approx: false, depth: 0 }];
  while (frontier.length) {
    const next: Node[] = [];
    for (const nd of frontier) {
      if (nd.depth >= 3) continue;
      for (const c of common) {
        let to: number | null = null;
        let step: Ratio | null = null;
        if (c.fromUnitId === nd.unit) { to = c.toUnitId; step = ratioOf(c.factorMilli); }
        else if (c.toUnitId === nd.unit) { to = c.fromUnitId; step = inv(ratioOf(c.factorMilli)); }
        if (to === null || step === null || seen.has(to)) continue;
        seen.add(to);
        const r = mul(nd.ratio, step);
        const approx = nd.approx || c.isApproximate;
        if (to === ctx.baseUnitId) return { ratio: r, approximate: approx };
        // 品目別換算で基準単位へ行ける単位に着いた場合
        const own2 = ctx.conversions.find((x) => x.itemId === ctx.itemId && x.fromUnitId === to && x.toUnitId === ctx.baseUnitId);
        if (own2) return { ratio: mul(r, ratioOf(own2.factorMilli)), approximate: approx || own2.isApproximate };
        next.push({ unit: to, ratio: r, approx, depth: nd.depth + 1 });
      }
    }
    frontier = next;
  }
  return null;
}

export function canConvert(ctx: ItemUnitCtx, unitId: number): boolean {
  return resolveToBase(ctx, unitId) !== null;
}

export interface ToBaseOptions {
  /** 'entry'：在庫・投入・出荷などの数量入力（概算の換算は不可）／'estimate'：表示・目安の計算 */
  purpose?: 'entry' | 'estimate';
  /** 整数個に限る。既定は「基準単位が個数かつ entry」（D-09） */
  integerOnly?: boolean;
}

export interface BaseQty { qty: number; approximate: boolean }

/** 入力値（十進数）と単位から、基準単位の1/1000整数へ換算する */
export function toBaseQty(value: string | number, unitId: number, ctx: ItemUnitCtx, opts: ToBaseOptions = {}): BaseQty {
  const purpose = opts.purpose ?? 'entry';
  const vm = BigInt(parseDecimalToMilli(value));
  const r = resolveToBase(ctx, unitId);
  if (!r) throw new UnitError('no_conversion', 'この単位は基準単位へ換算できません');
  if (r.approximate && purpose === 'entry')
    throw new UnitError('approximate_not_allowed', '概算の換算は数量入力に使えません（目安の表示のみ：D-08）');
  const numerator = vm * r.ratio.n;
  const integerOnly = opts.integerOnly ?? (ctx.baseIsCount && purpose === 'entry');
  if (integerOnly && numerator % (1000n * r.ratio.d) !== 0n)
    throw new UnitError('not_integer_count', '個数の品目は整数個で入力してください（端数になる換算です）');
  return { qty: safeQty(roundDiv(numerator, r.ratio.d)), approximate: r.approximate };
}

/** 基準単位の1/1000整数を、指定単位の1/1000整数（その単位での値×1000）へ。割り算で求め1/1000未満は四捨五入 */
export function fromBaseQty(qty: number, unitId: number, ctx: ItemUnitCtx): { valueMilli: number; approximate: boolean } {
  const r = resolveToBase(ctx, unitId);
  if (!r) throw new UnitError('no_conversion', 'この単位は基準単位へ換算できません');
  const v = roundDiv(BigInt(qty) * r.ratio.d, r.ratio.n);
  return { valueMilli: safeQty(v), approximate: r.approximate };
}

/** 1単位が基準単位の何/1000か（包装の段の算出用）。概算は含めない */
export function unitQtyInBase(ctx: ItemUnitCtx, unitId: number): number | null {
  const r = resolveToBase(ctx, unitId);
  if (!r || r.approximate) return null;
  const q = roundDiv(1000n * r.ratio.n, r.ratio.d);
  return safeQty(q);
}

export interface BreakdownPart { unitId: number; count: number }

/**
 * 基準単位の数量を包装の段に分ける（例：100個 → 16箱＋4個）。
 * unitIds は大きい単位から。割り切れない端数は基準単位で最後に付く。
 */
export function breakdown(qty: number, unitIds: number[], ctx: ItemUnitCtx): { parts: BreakdownPart[]; remainder: number } {
  const sized = unitIds
    .map((id) => ({ id, q: unitQtyInBase(ctx, id) }))
    .filter((x): x is { id: number; q: number } => x.q !== null && x.q > 0 && x.id !== ctx.baseUnitId)
    .sort((a, b) => b.q - a.q);
  let rem = qty;
  const parts: BreakdownPart[] = [];
  for (const u of sized) {
    const n = Math.floor(rem / u.q);
    if (n > 0) { parts.push({ unitId: u.id, count: n }); rem -= n * u.q; }
  }
  return { parts, remainder: rem };
}

/** 個数系の品目で、指定単位の係数が整数個にならない（端数が出る）場合の警告判定（M02） */
export function countFactorWarning(ctx: ItemUnitCtx, unitId: number): boolean {
  if (!ctx.baseIsCount) return false;
  const r = resolveToBase(ctx, unitId);
  return !!r && !r.approximate && r.ratio.n % r.ratio.d !== 0n;
}

/** D-09 入数変更後も、受注時と同じ入力なら保存した基準数量を使う。 */
export function sameOrderQuantity(
  saved: { input_unit_id: number | null; input_qty: number | null; input_breakdown: Record<string, number> | null },
  parts: { unitId: number; code: string; value: string }[],
  mixed: boolean,
): boolean {
  if (!mixed) return saved.input_unit_id === parts[0]?.unitId && saved.input_qty === parseDecimalToMilli(parts[0].value);
  const breakdown = saved.input_breakdown;
  return !!breakdown && Object.keys(breakdown).length === parts.length && new Set(parts.map(p => p.code)).size === parts.length &&
    parts.every(p => breakdown[p.code] === Number(p.value));
}
