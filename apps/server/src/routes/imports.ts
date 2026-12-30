// M08 CSV取り込み：アップロード → 検証 → プレビュー → 一括確定（D-14、D-26）
import { itemChangeIssue } from '../item-protection';
import { Hono } from 'hono';
import { eq, and, desc, sql } from 'drizzle-orm';
import { parse as parseCsv } from 'csv-parse/sync';
import iconv from 'iconv-lite';
import { schema, writeAudit, type Db } from '@koume/db';
import {
  validateImportRows, summarizeImport, canCommitImport, IMPORT_FIELDS, IDENTITY_FIELDS, rowKey, resolveReceiptExpiry, formatMilli,
  type ImportLookups, type ImportType, type ImportMode, type RowResult, type ConversionRow,
} from '@koume/domain';
import { IMPORT_TYPES, importValidateInput, importCreateMeta, IMPORT_TYPE_LABELS } from '@koume/shared';
import { requirePerm, requireUser } from '../auth';
import { HttpError, readJson, mustFind, loadConversionRows, type AppEnv } from '../lib';

export const imports = new Hono<AppEnv>();
imports.use('/*', requireUser);

type ImportRowRec = typeof schema.import_rows.$inferSelect;

// ---- 文字コード ----
export function decodeCsv(buf: Buffer, encoding: 'auto' | 'utf8' | 'cp932'): { text: string; encoding: 'utf8' | 'cp932' } {
  const utf8 = () => new TextDecoder('utf-8', { fatal: true }).decode(buf);
  if (encoding === 'utf8') return { text: new TextDecoder('utf-8').decode(buf), encoding: 'utf8' };
  if (encoding === 'cp932') return { text: iconv.decode(buf, 'cp932'), encoding: 'cp932' };
  try { return { text: utf8(), encoding: 'utf8' }; } catch { return { text: iconv.decode(buf, 'cp932'), encoding: 'cp932' }; }
}

export function parseCsvText(text: string): { headers: string[]; rows: Record<string, string>[] } {
  let recs: string[][];
  try { recs = parseCsv(text, { bom: true, skip_empty_lines: true, relax_column_count: true, trim: true }); }
  catch (e) { throw new HttpError(422, `CSVとして読めません：${(e as Error).message}`); }
  if (recs.length === 0) throw new HttpError(422, 'ファイルが空です');
  const headers = recs[0]!.map((h) => h.trim());
  if (headers.some((h) => h === '')) throw new HttpError(422, '見出し行に空の列名があります');
  if (new Set(headers).size !== headers.length) throw new HttpError(422, '見出し行に同じ列名が複数あります');
  const rows = recs.slice(1).map((r) => Object.fromEntries(headers.map((h, i) => [h, (r[i] ?? '').trim()])));
  return { headers, rows };
}

const csvEscape = (v: unknown) => { const s = String(v ?? ''); return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const toCsv = (rows: unknown[][]) => '﻿' + rows.map((r) => r.map(csvEscape).join(',')).join('\r\n') + '\r\n';

// ---- テンプレート ----
const SAMPLES: Record<ImportType, Record<string, string>> = {
  items: { code: 'P900', name: 'サンプル菓子', item_type: 'product', is_set: '0', base_unit: 'pc', default_unit: 'box', expiry_type: 'best_before', shelf_life_days: '30', storage_temp: 'ambient', lead_days: '1', is_active: '1' },
  unit_conversions: { item_code: 'P900', from_unit: 'box', to_unit: 'pc', factor: '6', is_approximate: '0' },
  boms: { product_code: 'P900', version_no: '1', base_output_qty: '600', base_output_unit: 'pc', shelf_life_days: '', change_reason: '初版', seq: '1', component_code: 'M001', qty: '30', unit: 'kg', loss_rate_permille: '0' },
  customers: { code: 'C900', name: 'サンプル得意先', customer_type: '卸', shelf_life_rule: 'min_ratio', shelf_life_min_ratio: '2/3', default_order_unit: 'case', is_active: '1' },
  suppliers: { code: 'V900', name: 'サンプル仕入先', phone: '000-0000-0000', is_active: '1' },
  item_allergens: { item_code: 'M001', allergen_code: 'wheat', source: 'material' },
  opening_stock: { opening_source_key: 'OLD-0001', item_code: 'M001', location_code: 'WH-RAW', made_on: '2026-12-01', expiry_date: '2027-05-01', qty: '10', unit: 'bag' },
};

imports.get('/imports/fields/:type', (c) => {
  const t = c.req.param('type') as ImportType;
  if (!IMPORT_TYPES.includes(t)) throw new HttpError(404, '取込種別が不明です');
  return c.json({ type: t, label: IMPORT_TYPE_LABELS[t], fields: IMPORT_FIELDS[t], sample: SAMPLES[t] });
});

imports.get('/imports/template/:type', (c) => {
  const t = c.req.param('type') as ImportType;
  if (!IMPORT_TYPES.includes(t)) throw new HttpError(404, '取込種別が不明です');
  const keys = IMPORT_FIELDS[t].map((f) => f.key);
  const body = toCsv([keys, keys.map((k) => SAMPLES[t][k] ?? '')]);
  return new Response(body, { headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="template_${t}.csv"` } });
});

// ---- 参照辞書 ----
function buildLookups(db: Db, type: ImportType): ImportLookups {
  const units = db.select().from(schema.units).all();
  const itemsAll = db.select().from(schema.items).all();
  const dimOf = new Map(units.map((u) => [u.id, u.dimension]));
  const conversions = loadConversionRows(db);
  const keyOf = (id: number | null, m: Map<number, string>) => (id === null ? '' : m.get(id) ?? '');
  const itemCodeById = new Map(itemsAll.map((i) => [i.id, i.code]));
  const unitCodeById = new Map(units.map((u) => [u.id, u.code]));
  const allergenCodeById = new Map(db.select().from(schema.allergens).all().map((a) => [a.id, a.code]));
  const bomRows = db.select().from(schema.bom_versions).all();
  const customers = db.select().from(schema.customers).all();
  const itemAllergens = db.select().from(schema.item_allergens).all();
  const validationDefaults = new Map<string, Record<string, string>>();
  // 既存の関連項目をCSVの表現にそろえ、単票と同じ整合性を部分更新でも検査する。
  if (type === 'items') {
    for (const i of itemsAll) validationDefaults.set(i.code, {
      item_type: i.item_type, is_set: i.is_set ? '1' : '0', expiry_type: i.expiry_type,
      shelf_life_days: String(i.shelf_life_days ?? ''), safety_stock: formatMilli(i.safety_stock_qty),
      lot_size_min: formatMilli(i.lot_size_min_qty), lot_size_step: formatMilli(i.lot_size_step_qty),
    });
  } else if (type === 'customers') {
    for (const c of customers) validationDefaults.set(c.code, {
      shelf_life_rule: c.shelf_life_rule, shelf_life_min_days: String(c.shelf_life_min_days ?? ''),
      shelf_life_min_ratio: c.shelf_life_min_ratio_num == null || c.shelf_life_min_ratio_den == null
        ? '' : `${c.shelf_life_min_ratio_num}/${c.shelf_life_min_ratio_den}`,
    });
  } else if (type === 'boms') {
    for (const b of bomRows) if (b.status === 'draft') {
      validationDefaults.set(`${itemCodeById.get(b.product_item_id)}|${b.version_no}`, {
        effective_from: b.effective_from ?? '', effective_to: b.effective_to ?? '',
      });
    }
  } else if (type === 'item_allergens') {
    for (const a of itemAllergens) validationDefaults.set(`${itemCodeById.get(a.item_id)}|${allergenCodeById.get(a.allergen_id)}`, { source: a.source });
  }
  const existing: ImportLookups['existing'] = {
    items: new Set(itemsAll.map((i) => i.code)),
    customers: new Set(customers.map((x) => x.code)),
    suppliers: new Set(db.select().from(schema.suppliers).all().map((x) => x.code)),
    unit_conversions: new Set(db.select().from(schema.unit_conversions).all().map((x) => `${keyOf(x.item_id, itemCodeById)}|${unitCodeById.get(x.from_unit_id)}`)),
    item_allergens: new Set(itemAllergens.map((x) => `${itemCodeById.get(x.item_id)}|${allergenCodeById.get(x.allergen_id)}`)),
    boms: new Map(bomRows.map((b) => [`${itemCodeById.get(b.product_item_id)}|${b.version_no}`, b.status])),
    opening_stock: new Set(db.select({ k: schema.lots.opening_source_key }).from(schema.lots).all().map((x) => x.k).filter((k): k is string => !!k)),
  };
  const openingCommitted = type === 'opening_stock'
    ? db.select({ n: sql<number>`count(*)` }).from(schema.import_jobs).where(and(eq(schema.import_jobs.import_type, 'opening_stock'), eq(schema.import_jobs.status, 'committed'))).get()!.n > 0
    : false;
  return {
    unitsByCode: new Map(units.map((u) => [u.code, { id: u.id, dimension: u.dimension }])),
    itemsByCode: new Map(itemsAll.map((i) => [i.code, { id: i.id, code: i.code, itemType: i.item_type, isSet: i.is_set, baseUnitId: i.base_unit_id, baseIsCount: dimOf.get(i.base_unit_id) === 'count' }])),
    allergensByCode: new Map(db.select().from(schema.allergens).all().map((a) => [a.code, a.id])),
    locationsByCode: new Map(db.select().from(schema.locations).all().map((l) => [l.code, l.id])),
    linesByCode: new Map(db.select().from(schema.production_lines).all().map((l) => [l.code, l.id])),
    suppliersByCode: new Map(db.select().from(schema.suppliers).all().map((s) => [s.code, s.id])),
    conversions: conversions as ConversionRow[],
    existing, openingCommitted, validationDefaults,
  };
}

function applyMapping(raw: Record<string, string>, mapping: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [src, field] of Object.entries(mapping)) if (field && src in raw) out[field] = raw[src]!;
  return out;
}

/** 検証を実行し、結果にDBの状態に依存する追加検査（品目の基準単位変更）を足す */
function runValidation(db: Db, type: ImportType, mode: ImportMode, mapping: Record<string, string>, rows: ImportRowRec[]): RowResult[] {
  const lk = buildLookups(db, type);
  const res = validateImportRows(type, mode, rows.map((r) => applyMapping(r.raw, mapping)), lk);
  if (type === 'items') {
    res.forEach((r) => {
      if (r.status === 'error' || r.action !== 'update') return;
      const cur = db.select().from(schema.items).where(eq(schema.items.code, String(r.normalized.code))).get();
      if (!cur) return;
      // 選ばなかった列は更新しない（D-35）ので、検証値に無い項目は現在の値で判定する
      const nz = r.normalized;
      const issue = itemChangeIssue(db, cur, {
        base_unit_id: 'base_unit_id' in nz ? Number(nz.base_unit_id) : cur.base_unit_id,
        item_type: ('item_type' in nz ? nz.item_type : cur.item_type) as typeof cur.item_type,
        is_set: 'is_set' in nz ? Boolean(nz.is_set) : cur.is_set,
      });
      if (issue) { r.status = 'error'; r.errors.push(issue); }
    });
  } else if (type === 'opening_stock') {
    // 確定時にマスタから引き直すとプレビューとの差を見落とすため、期首ロットの保存値も比較に含める。
    const items = new Map(db.select().from(schema.items).all().map(i => [i.id, i]));
    const contains = new Map<number, number[]>();
    for (const a of db.select().from(schema.item_allergens).all()) {
      if (a.source === 'advisory') continue;
      const ids = contains.get(a.item_id) ?? [];
      ids.push(a.allergen_id);
      contains.set(a.item_id, ids);
    }
    for (const r of res) {
      if (r.status === 'error') continue;
      const n = r.normalized;
      const item = items.get(Number(n.item_id))!;
      const derived = item.item_type === 'product' || item.item_type === 'intermediate';
      n.allergens_confirmed = !derived;
      n.allergen_ids = derived ? [] : (contains.get(item.id) ?? []).sort((a, b) => a - b);
      n.expiry_type = item.expiry_type; // D-39：ロットに作成時の期限種別を保存する
      // 期首も入荷と同じ期限規則を使う。基準日はCSVの製造日・入荷日。
      const expiry = resolveReceiptExpiry({
        receivedOn: String(n.made_on), expiryType: item.expiry_type,
        enteredExpiry: n.expiry_date as string | null, provisionalDays: item.provisional_shelf_life_days,
      });
      if (!expiry.ok) {
        r.status = 'error';
        r.errors.push({ column: 'expiry_date', message: expiry.message });
        continue;
      }
      n.expiry_date = expiry.expiryDate;
      n.expiry_confirmed = expiry.expiryConfirmed;
    }
  }
  return res;
}

// ---- 一覧・作成 ----
imports.get('/imports', (c) => {
  const rows = c.var.db.select().from(schema.import_jobs).orderBy(desc(schema.import_jobs.id)).limit(50).all();
  return c.json(rows.map(({ headers: _h, ...r }) => r));
});

imports.get('/import-mappings', (c) => {
  const t = c.req.query('import_type');
  return c.json(c.var.db.select().from(schema.import_mappings).where(t ? eq(schema.import_mappings.import_type, t as ImportType) : undefined).all());
});

function suggestMapping(type: ImportType, headers: string[]): Record<string, string> {
  const fields = IMPORT_FIELDS[type];
  const out: Record<string, string> = {};
  const used = new Set<string>();
  for (const h of headers) {
    const f = fields.find((x) => !used.has(x.key) && (x.key.toLowerCase() === h.toLowerCase() || x.label === h || x.label.split('（')[0] === h));
    if (f) { out[h] = f.key; used.add(f.key); } else out[h] = '';
  }
  return out;
}

imports.post('/imports', requirePerm('import.run'), async (c) => {
  const form = await c.req.parseBody();
  const file = form['file'];
  if (!(file instanceof File)) throw new HttpError(400, 'CSVファイルを選択してください');
  const meta = importCreateMeta.parse({ import_type: form['import_type'], encoding: form['encoding'] || 'auto' });
  const buf = Buffer.from(await file.arrayBuffer());
  if (buf.length > 5 * 1024 * 1024) throw new HttpError(400, 'ファイルが大きすぎます（5MBまで）');
  const dec = decodeCsv(buf, meta.encoding);
  const { headers, rows } = parseCsvText(dec.text);
  if (rows.length === 0) throw new HttpError(422, 'データ行がありません');
  if (rows.length > 20000) throw new HttpError(422, '行数が多すぎます（20,000行まで）');
  const u = c.get('user');
  const db = c.var.db;
  const suggested = suggestMapping(meta.import_type, headers);
  const job = db.transaction((tx) => {
    const j = tx.insert(schema.import_jobs).values({
      import_type: meta.import_type, file_name: file.name, encoding: dec.encoding, status: 'uploaded', total_rows: rows.length, executed_by: u.id,
      headers, mapping: suggested, mode: meta.import_type === 'opening_stock' ? 'insert_only' : 'insert_only', created_by: u.id, updated_by: u.id,
    }).returning().get();
    rows.forEach((raw, i) => tx.insert(schema.import_rows).values({ import_job_id: j.id, row_no: i + 1, raw }).run());
    return j;
  });
  return c.json({ job: jobView(job), headers, suggested_mapping: suggested, sample_rows: rows.slice(0, 5), fields: IMPORT_FIELDS[meta.import_type] }, 201);
});

const jobView = (j: typeof schema.import_jobs.$inferSelect) => { const { headers: _h, ...rest } = j; return rest; };

imports.get('/imports/:id', (c) => {
  const j = mustFind(c.var.db.select().from(schema.import_jobs).where(eq(schema.import_jobs.id, Number(c.req.param('id')))).get(), '取込ジョブ');
  return c.json({ job: jobView(j), headers: j.headers, fields: IMPORT_FIELDS[j.import_type] });
});

imports.get('/imports/:id/rows', (c) => {
  const id = Number(c.req.param('id'));
  const status = c.req.query('status');
  const limit = Math.min(Number(c.req.query('limit') ?? 200) || 200, 1000);
  const offset = Number(c.req.query('offset') ?? 0) || 0;
  const where = status === 'ok' || status === 'error' ? and(eq(schema.import_rows.import_job_id, id), eq(schema.import_rows.status, status)) : eq(schema.import_rows.import_job_id, id);
  const total = c.var.db.select({ n: sql<number>`count(*)` }).from(schema.import_rows).where(where).get()!.n;
  const rows = c.var.db.select().from(schema.import_rows).where(where).orderBy(schema.import_rows.row_no).limit(limit).offset(offset).all();
  return c.json({ total, rows: rows.map((r) => ({ row_no: r.row_no, raw: r.raw, action: r.action, status: r.status, errors: r.errors })) });
});

imports.get('/imports/:id/errors.csv', (c) => {
  const id = Number(c.req.param('id'));
  const j = mustFind(c.var.db.select().from(schema.import_jobs).where(eq(schema.import_jobs.id, id)).get(), '取込ジョブ');
  const rows = c.var.db.select().from(schema.import_rows).where(and(eq(schema.import_rows.import_job_id, id), eq(schema.import_rows.status, 'error'))).orderBy(schema.import_rows.row_no).all();
  const headers = j.headers ?? [];
  const out = [['行番号', 'エラー内容', ...headers], ...rows.map((r) => [r.row_no, (r.errors ?? []).map((e) => `${e.column}: ${e.message}`).join(' / '), ...headers.map((h) => r.raw[h] ?? '')])];
  return new Response(toCsv(out), { headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="import_${id}_errors.csv"` } });
});

// ---- 検証 ----
imports.post('/imports/:id/validate', requirePerm('import.run'), async (c) => {
  const id = Number(c.req.param('id'));
  const body = await readJson(c, importValidateInput);
  const db = c.var.db;
  const u = c.get('user');
  const job = mustFind(db.select().from(schema.import_jobs).where(eq(schema.import_jobs.id, id)).get(), '取込ジョブ');
  if (job.status === 'committed') throw new HttpError(409, 'この取込はすでに確定済みです');
  const mode: ImportMode = job.import_type === 'opening_stock' ? 'insert_only' : body.mode; // 期首在庫は新規のみに固定（D-26）
  const headers = new Set(job.headers);
  const absent = Object.entries(body.mapping).find(([src, field]) => field && !headers.has(src));
  if (absent) throw new HttpError(422, `対応する列「${absent[0]}」がCSVにありません`);
  const mappedFields = new Set(Object.values(body.mapping).filter(Boolean));
  // 必須列は、新規行では必ず必要。「新規＋更新」では更新の対象を決める列だけを必須とし、ほかの必須列は新規行の検査に回す（D-35）
  const mustMap = (key: string) => mode === 'insert_only' || IDENTITY_FIELDS[job.import_type].includes(key);
  const missing = IMPORT_FIELDS[job.import_type].filter((f) => f.required && mustMap(f.key) && !mappedFields.has(f.key));
  if (missing.length) throw new HttpError(422, `必須項目に対応する列が選ばれていません：${missing.map((m) => m.label).join('、')}`);
  const dup = [...mappedFields].find((f) => Object.values(body.mapping).filter((x) => x === f).length > 1);
  if (dup) throw new HttpError(422, `同じ項目（${dup}）に複数の列が対応づけられています`);
  const rows = db.select().from(schema.import_rows).where(eq(schema.import_rows.import_job_id, id)).orderBy(schema.import_rows.row_no).all();
  const results = runValidation(db, job.import_type, mode, body.mapping, rows);
  const sum = summarizeImport(results);
  db.transaction((tx) => {
    results.forEach((r, i) => {
      tx.update(schema.import_rows).set({ normalized: r.normalized, action: r.action, status: r.status, errors: r.errors, updated_by: u.id }).where(eq(schema.import_rows.id, rows[i]!.id)).run();
    });
    let mappingId: number | null = job.mapping_id;
    if (body.save_mapping_name) {
      const ex = tx.select().from(schema.import_mappings).where(and(eq(schema.import_mappings.import_type, job.import_type), eq(schema.import_mappings.name, body.save_mapping_name))).get();
      if (ex) { tx.update(schema.import_mappings).set({ mapping: body.mapping, updated_by: u.id }).where(eq(schema.import_mappings.id, ex.id)).run(); mappingId = ex.id; }
      else mappingId = tx.insert(schema.import_mappings).values({ import_type: job.import_type, name: body.save_mapping_name, mapping: body.mapping, created_by: u.id, updated_by: u.id }).returning().get().id;
    }
    tx.update(schema.import_jobs).set({
      mapping: body.mapping, mapping_id: mappingId, mode, status: 'validated', insert_count: sum.insert, update_count: sum.update, error_count: sum.error, updated_by: u.id,
    }).where(eq(schema.import_jobs.id, id)).run();
  });
  const fresh = db.select().from(schema.import_jobs).where(eq(schema.import_jobs.id, id)).get()!;
  return c.json({ job: jobView(fresh), summary: sum, can_commit: canCommitImport(results) });
});

// ---- 確定（全件成功時のみ反映） ----
/** 検証結果の比較用の署名（キーの順序・undefined に依存しない） */
function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => `${JSON.stringify(k)}:${stableJson(x)}`).join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}
const previewSig = (r: ImportRowRec) => stableJson({ action: r.action, status: r.status, normalized: r.normalized, errors: r.errors });
const resultSig = (r: RowResult) => stableJson({ action: r.action, status: r.status, normalized: r.normalized, errors: r.errors });

imports.post('/imports/:id/commit', requirePerm('import.run'), async (c) => {
  const id = Number(c.req.param('id'));
  const db = c.var.db;
  const u = c.get('user');
  const result = db.transaction((tx) => {
    const job = mustFind(tx.select().from(schema.import_jobs).where(eq(schema.import_jobs.id, id)).get(), '取込ジョブ');
    if (job.status === 'committed') throw new HttpError(409, 'この取込はすでに確定済みです');
    if (job.status !== 'validated' || !job.mapping) throw new HttpError(409, '先に検証を行ってください');
    if (job.error_count !== 0) throw new HttpError(409, '検証結果にエラーがあります。再検証してください（反映は0件です）');
    const rows = tx.select().from(schema.import_rows).where(eq(schema.import_rows.import_job_id, id)).orderBy(schema.import_rows.row_no).all();
    if (rows.length !== job.total_rows || rows.some(r => r.status !== 'ok'))
      throw new HttpError(409, '検証済みの行がそろっていません。再検証してください（反映は0件です）');
    // 検証後に他の操作でデータが変わっている場合に備え、確定の直前に検証をやり直す
    const results = runValidation(tx as never, job.import_type, job.mode, job.mapping, rows);
    // プレビュー（検証）の内容と一致しないものは確定しない（D-34）。元データが変わっていたら、取込を「未検証」に戻して再プレビューを要求する
    const stale = results.map((r, i) => (previewSig(rows[i]!) === resultSig(r) ? null : r.rowNo)).filter((x): x is number => x !== null);
    if (stale.length) {
      tx.update(schema.import_jobs).set({ status: 'uploaded', updated_by: u.id }).where(eq(schema.import_jobs.id, id)).run();
      return { stale };
    }
    if (!canCommitImport(results)) {
      const s = summarizeImport(results);
      throw new HttpError(409, `エラーが ${s.error} 件あるため確定できません（反映は0件です）`, { summary: s });
    }
    applyImport(tx as never, job.import_type, results, u.id);
    const s = summarizeImport(results);
    tx.update(schema.import_jobs).set({ status: 'committed', committed_at: new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 19) + '+09:00', insert_count: s.insert, update_count: s.update, error_count: 0, updated_by: u.id }).where(eq(schema.import_jobs.id, id)).run();
    writeAudit(tx, { user_id: u.id, action: 'import', entity: 'import_jobs', entity_id: id, reason: `${IMPORT_TYPE_LABELS[job.import_type]}を取り込みました`, after: { file: job.file_name, mode: job.mode, ...s } });
    return { stale: null, summary: s };
  });
  if (result.stale) {
    throw new HttpError(409, `プレビューの後にデータが変わったため確定できません（反映は0件です）。もう一度「検証」してプレビューを確認してください（変わった行：${result.stale.slice(0, 10).join('、')}${result.stale.length > 10 ? ' ほか' : ''}）`, { stale_rows: result.stale });
  }
  return c.json({ ok: true, summary: result.summary });
});

// ---- 反映 ----
function applyImport(db: Db, type: ImportType, results: RowResult[], userId: number) {
  const stamp = { created_by: userId, updated_by: userId };
  const items = results.map((r) => ({ ...r, n: r.normalized as Record<string, any> }));
  switch (type) {
    case 'items':
      for (const r of items) {
        const { n } = r;
        if (r.action === 'insert') {
          const vals = {
            code: n.code, name: n.name, item_type: n.item_type, is_set: n.is_set, base_unit_id: n.base_unit_id, default_unit_id: n.default_unit_id ?? n.base_unit_id,
            expiry_type: n.expiry_type, shelf_life_days: n.shelf_life_days, provisional_shelf_life_days: n.provisional_shelf_life_days ?? null, storage_temp: n.storage_temp ?? 'ambient',
            default_location_id: n.default_location_id, default_line_id: n.default_line_id, safety_stock_qty: n.safety_stock_qty, lot_size_min_qty: n.lot_size_min_qty,
            lot_size_step_qty: n.lot_size_step_qty, lead_days: n.lead_days ?? 0, target_yield_permille: n.target_yield_permille, is_active: n.is_active,
          };
          db.insert(schema.items).values({ ...vals, ...stamp }).run();
        } else {
          // 更新は、取込で選んだ列（検証値に残っている項目）だけ書き換える（D-35）
          const { code: _c, ...changes } = n;
          db.update(schema.items).set({ ...changes, updated_by: userId } as never).where(eq(schema.items.code, n.code)).run();
        }
      }
      break;
    case 'customers': {
      for (const r of items) {
        const { n } = r;
        if (r.action === 'insert') db.insert(schema.customers).values({ ...n, ...stamp } as never).run();
        else db.update(schema.customers).set({ ...n, updated_by: userId } as never).where(eq(schema.customers.code, n.code)).run();
      }
      break;
    }
    case 'suppliers':
      for (const r of items) {
        const { n } = r;
        if (r.action === 'insert') db.insert(schema.suppliers).values({ ...n, ...stamp } as never).run();
        else db.update(schema.suppliers).set({ ...n, updated_by: userId } as never).where(eq(schema.suppliers.code, n.code)).run();
      }
      break;
    case 'unit_conversions':
      for (const r of items) {
        const { n } = r;
        const vals = { item_id: n.item_id, from_unit_id: n.from_unit_id, to_unit_id: n.to_unit_id, factor_milli: n.factor_milli, is_approximate: n.is_approximate };
        if (r.action === 'insert') db.insert(schema.unit_conversions).values({ ...vals, ...stamp }).run();
        else {
          // 更新は選んだ列だけ（D-35）。更新の対象を決める item_id・from_unit_id は書き換えない
          const changes: Record<string, unknown> = {};
          if ('to_unit_id' in n) changes.to_unit_id = n.to_unit_id;
          if ('factor_milli' in n) changes.factor_milli = n.factor_milli;
          if ('is_approximate' in n) changes.is_approximate = n.is_approximate;
          const cond = n.item_id === null
            ? and(eq(schema.unit_conversions.from_unit_id, n.from_unit_id), sql`${schema.unit_conversions.item_id} IS NULL`)
            : and(eq(schema.unit_conversions.from_unit_id, n.from_unit_id), eq(schema.unit_conversions.item_id, n.item_id));
          db.update(schema.unit_conversions).set({ ...changes, updated_by: userId } as never).where(cond).run();
        }
      }
      break;
    case 'item_allergens':
      for (const r of items) {
        const { n } = r;
        if (r.action === 'insert') db.insert(schema.item_allergens).values({ item_id: n.item_id, allergen_id: n.allergen_id, source: n.source, note: n.note, ...stamp }).run();
        else db.update(schema.item_allergens).set({ ...('source' in n ? { source: n.source } : {}), ...('note' in n ? { note: n.note } : {}), updated_by: userId }).where(and(eq(schema.item_allergens.item_id, n.item_id), eq(schema.item_allergens.allergen_id, n.allergen_id))).run();
      }
      break;
    case 'boms': applyBoms(db, items.map((r) => r.n), userId); break;
    case 'opening_stock': applyOpening(db, items.map((r) => r.n), userId); break;
  }
}

/** 配合は下書きの版として作る（有効化はM03で承認：D-26）。既存の下書きは明細を置き換える */
function applyBoms(db: Db, rows: Record<string, any>[], userId: number) {
  const groups = new Map<string, Record<string, any>[]>();
  for (const n of rows) { const k = rowKey('boms', n); groups.set(k, [...(groups.get(k) ?? []), n]); }
  for (const g of groups.values()) {
    const h = g[0]!;
    const hdrAll = { base_output_qty: h.base_output_qty, shelf_life_days: h.shelf_life_days, change_reason: h.change_reason, effective_from: h.effective_from, effective_to: h.effective_to };
    // 更新（既存の下書き）は、取込で選んだ版ヘッダの列だけ書き換える（D-35）。明細は取込の内容で置き換える
    const hdr = Object.fromEntries(Object.entries(hdrAll).filter(([k]) => k in h)) as typeof hdrAll;
    const ex = db.select().from(schema.bom_versions).where(and(eq(schema.bom_versions.product_item_id, h.product_id), eq(schema.bom_versions.version_no, h.version_no))).get();
    let vid: number;
    if (ex) {
      if (ex.status !== 'draft') throw new HttpError(409, '有効・廃止の版は取り込みで変更できません（D-26）');
      db.update(schema.bom_versions).set({ ...hdr, updated_by: userId }).where(eq(schema.bom_versions.id, ex.id)).run();
      db.delete(schema.bom_lines).where(eq(schema.bom_lines.bom_version_id, ex.id)).run();
      vid = ex.id;
    } else {
      // 下書きは製品ごとに1つまで（M03の運用に合わせる）。有効版の適用期間と重なる日付が入っていても、有効化の検査で止まる
      vid = db.insert(schema.bom_versions).values({ product_item_id: h.product_id, version_no: h.version_no, status: 'draft', ...hdr, created_by: userId, updated_by: userId }).returning().get().id;
    }
    const sorted = [...g].sort((a, b) => (a.seq ?? 1e9) - (b.seq ?? 1e9));
    sorted.forEach((n, i) => db.insert(schema.bom_lines).values({
      bom_version_id: vid, seq: i + 1, component_item_id: n.component_item_id, qty: n.qty, input_qty: n.input_qty, input_unit_id: n.input_unit_id,
      loss_rate_permille: n.loss_rate_permille ?? 0, note: n.note ?? '', created_by: userId, updated_by: userId,
    }).run());
  }
}

/** 期首在庫：ロット・残高・受払（opening）を作る。ロット番号は `O` ＋ 日付 ＋ 連番（受入の `M` と衝突しない） */
function applyOpening(db: Db, rows: Record<string, any>[], userId: number) {
  const now = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 19) + '+09:00';
  for (const n of rows) {
    const ymd = String(n.made_on).slice(2).replace(/-/g, '');
    const count = db.select({ n: sql<number>`count(*)` }).from(schema.lots).where(sql`${schema.lots.lot_no} LIKE ${'O' + ymd + '-%'}`).get()!.n;
    const lotNo = `O${ymd}-${String(count + 1).padStart(3, '0')}`;
    const lot = db.insert(schema.lots).values({
      lot_no: lotNo, item_id: n.item_id, origin: 'opening', opening_source_key: n.opening_source_key, supplier_id: n.supplier_id, supplier_lot_no: n.supplier_lot_no,
      made_on: n.made_on, expiry_type: n.expiry_type, expiry_date: n.expiry_date, usable_from: n.made_on, expiry_confirmed: n.expiry_confirmed,
      expiry_basis: n.expiry_confirmed ? '期首移行' : '暫定（期限の記載なし）', allergen_ids: n.allergen_ids, allergens_confirmed: n.allergens_confirmed,
      // 品目マスタから導出して確定したロットは、その取込操作（実施者・日時）が確認の記録（D-38）。未確認で作るものは記録なし
      allergens_confirmed_by: n.allergens_confirmed ? userId : null, allergens_confirmed_at: n.allergens_confirmed ? now : null,
      created_by: userId, updated_by: userId,
    }).returning().get();
    db.insert(schema.inventory_balances).values({ lot_id: lot.id, location_id: n.location_id, qty: n.qty, created_by: userId, updated_by: userId }).run();
    db.insert(schema.inventory_transactions).values({
      occurred_at: now, tx_type: 'opening', lot_id: lot.id, location_id: n.location_id, qty: n.qty, ref_type: 'import_jobs', ref_id: null, user_id: userId, reason: '期首在庫の取込', created_by: userId, updated_by: userId,
    }).run();
  }
}

