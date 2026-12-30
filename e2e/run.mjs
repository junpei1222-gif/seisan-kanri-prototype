// 5.2 通しテスト（段階0〜12）。使い方：npm run build && npm run e2e
import { startServer, openBrowser, makeReporter, add, assert, SHOTS } from './lib.mjs';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
const only = process.argv[2] ? Number(process.argv[2]) : 99;
const srv = await startServer({ baseDate: new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' }) });
const { D, db, base, api } = srv;
const B = await openBrowser(base);
const { page, login, shot, text } = B;
const R = makeReporter();
const lotNoWhere = (where, ...p) => db.prepare(`select l.lot_no from lots l join items i on i.id=l.item_id where ${where}`).get(...p)?.lot_no;
const E1 = lotNoWhere("i.code='M004' and l.made_on=?", add(D, -5)); const E2 = lotNoWhere("i.code='M004' and l.made_on=?", add(D, -1));
const C1 = lotNoWhere("i.code='M007' and l.made_on=?", add(D, -6));
const Lold = lotNoWhere("i.code='P001' and l.made_on=?", add(D, -8)); const Lmae = lotNoWhere("i.code='P001' and l.made_on=?", add(D, -3));
console.log('D =', D, { E1, E2, C1, Lold, Lmae });


const need = (txt, ...res) => { for (const re of res) assert.match(txt, re, `期待した表示が見つかりません：${re}\n---\n${txt.slice(0, 1500)}`); };
const ctxClear = async () => { await B.ctx.clearCookies(); };
const confirmOk = async () => { await page.getByRole('dialog').getByRole('button', { name: '実行する' }).click(); };
const fieldOf = (label) => page.locator('label.field', { hasText: label });

await R.stage('段階0 冒頭の追跡（I04）', async () => {
  await login(8);
  await page.goto(base + '/i04'); await page.waitForSelector('input[aria-label="ロット番号"]');
  await page.fill('input[aria-label="ロット番号"]', E1); await page.click('text=追跡する');
  await page.waitForSelector('.trace-node');
  const t = await text();
  need(t, /ミルクサブレ[\s\S]*出荷 → 架空の空港売店B社　300 枚/, /銘菓詰め合わせ12個入[\s\S]*出荷 → 直営店　20 箱/,
    /架空の空港売店B社\tミルクサブレ\t300 枚/, /直営店\t銘菓詰め合わせ12個入\t20 箱/,
    /栗あんまんじゅう\t?[\s\S]*残 120 個/, /鶏卵　\S+利用可　残 4000 g/);
  need(t, /未出荷の残在庫（関係ロット）[\s\S]*栗あんまんじゅう　\S+\t利用可\t120 個/);
  await shot('stage0-i04');
});
if (only < 1) process.exit(0);

await R.stage('段階1 受注の入力と確定（O02）', async () => {
  await login(2);
  await page.goto(base + '/o02'); await page.waitForSelector('text=受注入力');
  await fieldOf('得意先 *').locator('select').selectOption({ label: '架空の土産卸A社' });
  await page.locator('label.field', { hasText: '品目 1' }).locator('select').selectOption({ label: 'P001 栗あんまんじゅう' });
  await page.locator('label.field', { hasText: '数量 *' }).locator('input').fill('10');
  const unitSel = page.locator('label.field', { hasText: '数量 *' }).locator('select');
  assert.equal(await unitSel.locator('option:checked').innerText(), 'ケース');
  await page.waitForSelector('text=条件外');
  const t = await text();
  need(t, /＝ 720 個（基準単位）/, new RegExp(`判定日 ${add(D, 2)}`), /出せる未引当在庫 120 個/, /条件外 60/);
  await shot('stage1-o02-input');
  await page.getByRole('button', { name: '確定', exact: true }).click(); await confirmOk();
  await page.waitForSelector('text=受注 SO');
  await shot('stage1-o02-confirmed');
});
if (only < 2) process.exit(0);

await R.stage('段階2 計画案の作成（P01）', async () => {
  await login(3);
  await page.goto(base + '/p01'); await page.waitForSelector('text=ライン×日付のボード');
  const end = add(D, 2);
  await Promise.all([
    page.waitForResponse(r => new URL(r.url()).pathname === '/api/plan' && new URL(r.url()).searchParams.get('to') === end && r.ok()),
    page.locator('label', { hasText: '表示期間' }).locator('input[type=date]').last().fill(end),
  ]);
  await page.waitForSelector('text=ライン×日付のボード');
  const make = async () => { await page.getByRole('button', { name: '計画案を作成' }).click(); await confirmOk(); await page.waitForSelector('text=計画案を作成しました'); await page.waitForLoadState('networkidle'); await page.waitForSelector('.pcard'); };
  await make();
  let t = await text();
  need(t, /624/, /第2版/, /焼成ライン1/);
  const cards = await page.locator('.pcard').count();
  assert.equal(cards, 1);
  // 製造予定日 D（今日の列）・焼成ライン1・遅れ表示なし・先頭に「サブレ → 栗あんまんじゅう」の切替警告
  const card = page.locator('tr', { hasText: '焼成ライン1' }).locator('.pcard');
  const idx = await page.locator('tr', { hasText: '焼成ライン1' }).locator('td.plan-cell').evaluateAll((tds) => tds.findIndex((td) => td.querySelector('.pcard')));
  assert.equal(idx, 0, '製造予定日は D（今日の列）');
  const ct = await card.innerText();
  need(ct, /624 個/, /第2版/, /切替確認が必要（除去：乳）/, /直前：\S+（ミルクサブレ）/);
  assert.ok(!/出荷遅れ|予定日超過/.test(ct), '遅れ表示はありません');
  need(t, /不足|新しい案/);
  await shot('stage2-p01');
  await make();
  assert.equal(await page.locator('.pcard').count(), cards, '同じ操作を2回しても案は増えません');
  need(await card.innerText(), /624 個/, /第2版/);
});
if (only < 3) { await B.browser.close(); await srv.stop(); process.exit(0); }
await R.stage('段階3 版の差分・所要量・指示確定（P01・P02）', async () => {
  await login(3);
  await page.goto(base + '/p01'); await page.waitForSelector('.pcard');
  await page.locator('.pcard button.link', { hasText: '第2版' }).click();
  const dlg = page.getByRole('dialog'); await dlg.getByText('上白糖').waitFor();
  const dt = await dlg.innerText();
  need(dt, /前版との差分（閲覧専用）/, /上白糖\t変更\t3000 g\t2700 g/);
  await shot('stage3-diff');
  await dlg.getByRole('button', { name: '閉じる' }).click();
  await page.goto(base + '/p02'); await page.waitForSelector('table');
  await page.waitForTimeout(500);
  const t = await text();
  need(t, /PO-\d+\t栗あんまんじゅう\t\S+\t624\t第2版/, /栗甘露煮 M007\t原材料・資材\t9\.36 kg\t5 kg\t\t\t4\.36 kg/);
  await shot('stage3-p02-before');
  await page.goto(base + '/p01'); await page.waitForSelector('.pcard');
  await page.locator('.pcard').getByRole('button', { name: '指示確定' }).click();
  await page.waitForSelector('.pcard .badge:has-text("確定済み")');
  const ct = await page.locator('.pcard').innerText();
  need(ct, /確定済み/, /確定回 1/, /第2版/);
  await shot('stage3-p01-released');
});
if (only < 4) { await B.browser.close(); await srv.stop(); process.exit(0); }
let C2;
// 段階6で作る製造指示の番号（デモの履歴の件数に依存しないよう、作成直後にDBから読む）
let PO_NEW;
await R.stage('段階4 栗甘露煮の入荷（I01）', async () => {
  await login(7);
  await page.goto(base + '/i01'); await page.waitForSelector('text=入荷の登録');
  await fieldOf('仕入先 *').locator('select').selectOption({ label: '架空食品卸' });
  await page.locator('.line-card label.field', { hasText: '品目 *' }).locator('select').selectOption({ label: 'M007 栗甘露煮' });
  await page.locator('.line-card label.field', { hasText: '数量 *' }).locator('input').fill('1');
  await page.locator('.line-card label.field', { hasText: '単位 *' }).locator('select').selectOption({ label: '箱' });
  await page.locator('.line-card label.field', { hasText: /賞味期限|消費期限/ }).locator('input').fill(add(D, 90));
  await page.getByRole('button', { name: '登録してラベルを印刷' }).click();
  await page.waitForSelector('text=件を受け入れました');
  const t = await text();
  need(t, /1件を受け入れました：\s*M\d{6}-\d{3}/);
  C2 = lotNoWhere("i.code='M007' and l.made_on=? and l.id>10", D);
  assert.ok(C2, '新しい栗甘露煮ロット（C2）が採番されました');
  const lbl = page.getByRole('dialog');
  await lbl.locator('.label-lot', { hasText: C2 }).waitFor();
  await lbl.locator('.label-qr svg').waitFor();
  await shot('stage4-label');
  await page.evaluate(() => { window.__printed = 0; window.print = () => { window.__printed++; }; });
  await lbl.getByRole('button', { name: '印刷', exact: true }).click();
  assert.equal(await page.evaluate(() => window.__printed), 1);
  await page.goto(base + '/p02'); await page.waitForSelector('table'); await page.waitForTimeout(600);
  need(await text(), /栗甘露煮 M007\t原材料・資材\t9\.36 kg\t15 kg\t\t\t足りる/);
  await shot('stage4-p02');
});
if (only < 5) { await B.browser.close(); await srv.stop(); process.exit(0); }
await R.stage('段階5 切替確認（T01・T02）', async () => {
  await page.setViewportSize({ width: 1180, height: 820 }); // タブレット
  await login(4);
  await page.goto(base + '/t01'); await page.waitForSelector('.floor-lines');
  await page.locator('.floor-line', { hasText: '焼成ライン1' }).click();
  await page.waitForSelector('.floor-card');
  const card = page.locator('.floor-card', { hasText: '栗あんまんじゅう' });
  need(await card.innerText(), /切替確認が必要です（除去：乳）/);
  await shot('stage5-t01');
  await card.click();
  await page.waitForURL(/\/t02\?order=/); await page.waitForSelector('text=除去が必要なアレルゲン');
  let t = await text(); need(t, /除去が必要なアレルゲン\s*乳/, /直前の製造品[\s\S]*ミルクサブレ/);
  for (const k of ['設備・器具の洗浄', '器具・資材の交換', '残品・原材料の撤去', '目視確認']) await page.locator('button.tap-check', { hasText: k }).click();
  await page.getByRole('button', { name: '合格', exact: true }).click();
  await page.locator('.tiles').nth(0).locator('.tile', { hasText: '現場 高橋' }).click();
  // 同じ人は確認者に選べない（拒否）
  const same = page.locator('.tiles').nth(1).locator('.tile', { hasText: '現場 高橋' });
  assert.ok(await same.isDisabled(), '実施者と同じ人は確認者に選べません');
  await shot('stage5-t02-same-person');
  await page.locator('.tiles').nth(1).locator('.tile', { hasText: '現場 伊藤' }).click();
  await page.getByRole('button', { name: /OK（確認完了）/ }).click();
  await page.waitForURL(/\/t03\?order=/);
  await page.waitForSelector('text=切替確認 OK 済み');
  need(await text(), /切替確認 OK 済み（除去：乳）/);
  await shot('stage5-t03-start');
});
if (only < 6) { await B.browser.close(); await srv.stop(); process.exit(0); }
await R.stage('段階6 製造（T03）', async () => {
  await login(4);
  await page.goto(base + '/t01'); await page.waitForSelector('.floor-lines');
  await page.locator('.floor-line', { hasText: '焼成ライン1' }).click();
  await page.locator('.floor-card', { hasText: '栗あんまんじゅう' }).click();
  await page.waitForURL(/\/t03\?order=/);
  await page.getByRole('button', { name: '開始', exact: true }).click();
  await page.waitForSelector('text=原材料の投入');
  let t = await text();
  need(t, /出来高見込み\s*−?\s*624/);
  await page.getByRole('button', { name: 'すべて提案どおり' }).click();
  await page.waitForFunction(() => document.body.innerText.includes('✔'));
  await page.waitForTimeout(500);
  t = await text();
  // 鶏卵 E1 4.000kg ＋ E2 2.240kg（期限の早い順。E2の自動追加は逸脱扱いにしない）、栗甘露煮 C1 5.000kg（期限 D+60）＋ C2 4.360kg（期限 D+90）
  need(t, new RegExp(`鶏卵　予定使用量 6240 g[\\s\\S]*✔ ${E1}\\n期限 ${add(D, 9)}\\n冷蔵庫\\n4000 g[\\s\\S]*✔ ${E2}\\n期限 ${add(D, 16)}\\n冷蔵庫\\n2240 g`));
  need(t, new RegExp(`栗甘露煮　予定使用量 9\\.36 kg\\n✔ ${C1}\\n期限 ${add(D, 60)}\\n原料倉庫\\n5 kg\\n取消\\n✔ ${C2}\\n期限 ${add(D, 90)}\\n原料倉庫\\n4\\.36 kg`));
  assert.ok(!/提案外/.test(t), 'E2への自動追加は逸脱扱いにしません');
  await shot('stage6-t03-inputs');
  // 出来高：良品 8ケース＋5箱（＝606個）・不良 0
  await page.getByLabel('良品（ケース）').fill('8'); await page.getByLabel('良品（箱）').fill('5');
  await page.waitForSelector('text=＝ 606 個');
  await page.waitForTimeout(600);
  await shot('stage6-t03-output');
  await page.getByRole('button', { name: '今回分を登録' }).click();
  await page.waitForSelector('text=登録しました。製品ロット');
  t = await text();
  const lotNo = `P${D.slice(2, 4)}${D.slice(5, 7)}${D.slice(8, 10)}-L1-01`;
  need(t, new RegExp(`製品ロット ${lotNo}（良品 606 個、期限 ${add(D, 20)}、使用可能日 ${add(D, 2)}）。含有：小麦・卵`));
  await shot('stage6-t03-registered');
  const pd = db.prepare("select l.* from lots l where l.lot_no=?").get(lotNo);
  assert.ok(pd, '製品ロット P(D) がDBにあります');
  const lblDlg = page.getByRole('dialog'); if (await lblDlg.count()) { await shot('stage6-label'); await lblDlg.getByRole('button', { name: '閉じる' }).first().click(); }
  await page.getByRole('button', { name: '指示を終了' }).click(); await confirmOk();
  await page.waitForTimeout(800);
  const last = db.prepare("select order_no, status from production_orders order by id desc limit 1").get();
  PO_NEW = last.order_no;
  assert.equal(last.status, 'completed');
});
if (only < 7) { await B.browser.close(); await srv.stop(); process.exit(0); }
await page.setViewportSize({ width: 1360, height: 900 });
await R.stage('段階7 計画実績差異（A01）', async () => {
  await login(6);
  await page.goto(base + '/a01'); await page.waitForSelector('table.table tbody tr');
  await page.waitForTimeout(500);
  const row = page.locator('tr.clickable', { hasText: PO_NEW });
  const rt = await row.innerText();
  need(rt, /624/, /606 個/, /[-−]18（[-−]3%）/);
  assert.ok(!/閾値超え/.test(rt), '計画差−3%は閾値±5%内');
  await shot('stage7-a01');
  // 過去分のバター +8% が強調表示（既定の期間に含まれる指示）
  const hist = page.locator('tr.row-warn', { hasText: 'バター +8%' });
  assert.ok(await hist.count() >= 1, '過去分のバター +8% が強調表示されます');
  await shot('stage7-a01-history');
  // 期間をこの指示の実施日（D）・品目を栗あんまんじゅうに絞ると、鶏卵の標準 6.060kg vs 実使用 6.240kg（+3%）
  await page.locator('label.field', { hasText: '期間（実施日）の開始' }).locator('input').fill(D);
  await page.locator('label.field', { hasText: '品目' }).locator('select').selectOption({ label: '栗あんまんじゅう' });
  await page.waitForTimeout(800);
  const mt = await text();
  need(mt, /鶏卵\t6060 g\t6240 g\t\+180（\+3%）\t1/);
  await shot('stage7-a01-egg');
  await row.click(); const dlg = page.getByRole('dialog'); await dlg.waitFor();
  await page.waitForTimeout(500);
  need(await dlg.innerText(), /良品 606　不良 0/, /鶏卵\t\S+\t4000 g/, /鶏卵\t\S+\t2240 g/);
  await shot('stage7-a01-detail');
});
if (only < 8) { await B.browser.close(); await srv.stop(); process.exit(0); }
const PD = `P${D.slice(2, 4)}${D.slice(5, 7)}${D.slice(8, 10)}-L1-01`;
await R.stage('段階8 出荷：日付送り・自動引当・QR照合・出荷確定（H01・H02）', async () => {
  await login(1);
  await page.goto(base + '/login'); await page.waitForSelector('text=業務日付を1日進める');
  for (let i = 0; i < 2; i++) {
    await page.getByRole('button', { name: '業務日付を1日進める' }).click(); await confirmOk();
    await page.waitForSelector(`text=業務日付を ${add(D, i + 1)} に進めました`);
  }
  await shot('stage8-advance');
  await login(9);
  await page.goto(base + '/h01'); await page.waitForSelector('table.table tbody tr');
  await page.getByRole('button', { name: '自動引当' }).click(); await confirmOk();
  await page.waitForSelector('text=自動引当：');
  await page.waitForTimeout(600);
  let t = await text();
  need(t, /自動引当：1明細・合計 720/);
  need(t, new RegExp(`${Lmae}[\\s\\S]*120`), new RegExp(`${PD}[\\s\\S]*600`));
  assert.equal(await page.locator('.alloc-chip').count(), 2);
  for (const [lot, qty, days] of [[Lmae, 120, 17], [PD, 600, 20]]) {
    const chip = await page.locator('.alloc-chip', { hasText: lot }).innerText();
    assert.ok(chip.includes(qty + '個') && chip.includes(add(D, days)), chip);
  }
  await shot('stage8-h01-allocated');
  // L旧は残存率 10/20 が 2/3 未満でグレー表示のまま（候補の一覧）
  await page.getByRole('button', { name: 'ロット変更' }).first().click(); await page.getByRole('dialog').getByText('得意先の納品期限を満たしません').waitFor();
  const dt = await page.getByRole('dialog').innerText();
  need(dt, new RegExp(`—\\t${Lold}\\t製品倉庫[\\s\\S]*60\\t得意先の納品期限を満たしません`));
  assert.match(await page.getByRole('dialog').locator('tr', { hasText: Lold }).getAttribute('class'), /row-unusable/, 'L旧はグレー表示（選べない）');
  await shot('stage8-h01-candidates');
  await page.getByRole('dialog').getByRole('button', { name: 'やめる' }).click();
  // H02：QR照合（ロット番号を入力して照合）→ 出荷確定
  await page.goto(base + '/h02'); await page.waitForSelector('.card.inner');
  const card = page.locator('.card.inner', { hasText: '架空の土産卸A社' });
  for (const lot of [Lmae, PD]) { await card.getByLabel('ロット番号').fill(lot); await card.getByRole('button', { name: '照合' }).click(); await page.waitForTimeout(500); }
  need(await card.innerText(), /照合済み 2／2/);
  await shot('stage8-h02-scanned');
  await card.getByRole('button', { name: '出荷確定' }).click(); await confirmOk();
  await page.waitForTimeout(1000);
  const bal = (lot) => db.prepare("select coalesce(sum(b.qty),0) q from inventory_balances b join lots l on l.id=b.lot_id where l.lot_no=?").get(lot).q;
  assert.equal(bal(PD), 6000, '出荷後の残：P(D) 6個');
  assert.equal(bal(Lold), 60000, '出荷後の残：L旧 60個');
  assert.equal(bal(Lmae), 0);
  await shot('stage8-h02-shipped');
});
if (only < 9) { await B.browser.close(); await srv.stop(); process.exit(0); }
await R.stage('段階9 出荷後の追跡（I04）', async () => {
  await login(8);
  await page.goto(base + '/i04'); await page.waitForSelector('input[aria-label="ロット番号"]');
  await page.fill('input[aria-label="ロット番号"]', E1); await page.click('text=追跡する');
  await page.waitForSelector('.trace-node');
  const t = await text();
  need(t, /架空の土産卸A社\t栗あんまんじゅう\t720 個\t2/, /架空の空港売店B社\tミルクサブレ\t300 枚\t1/, /直営店\t銘菓詰め合わせ12個入\t20 箱\t1/);
  need(t, new RegExp(`未出荷の残在庫（関係ロット）[\\s\\S]*栗あんまんじゅう　${PD}\\t利用可\\t6 個`));
  need(t, /鶏卵　\S+利用可　[^\n]*残 0 g/);
  assert.ok(!t.includes(`栗あんまんじゅう　${Lmae}\t利用可\t120`), 'L前の残は0');
  await shot('stage9-i04');
});
if (only < 10) { await B.browser.close(); await srv.stop(); process.exit(0); }
await R.stage('段階10 影響範囲の一括保留（I04）', async () => {
  await login(8);
  await page.getByRole('button', { name: /関係ロットを一括保留/ }).click();
  await page.locator('.modal input.input').fill('仕入先から鶏卵ロットの不具合連絡（通しテスト）');
  await shot('stage10-hold-modal');
  await page.locator('.modal').getByRole('button', { name: '保留にする' }).click();
  await page.waitForSelector('text=件のロットを保留にしました');
  const t = await text();
  need(t, /1件のロットを保留にしました/, /(引当|引当・投入予約)[^\n]*0\s*件/);
  const hold = db.prepare("select l.lot_no, l.status from lots l where l.status='hold'").all();
  assert.deepEqual(hold.map((x) => x.lot_no), [PD], '保留になるのは P(D) の残6個だけ');
  await shot('stage10-held');
});
if (only < 11) { await B.browser.close(); await srv.stop(); process.exit(0); }
await R.stage('段階11 製造記録・切替記録の照会（A02）', async () => {
  await login(8);
  await page.goto(base + '/a02'); await page.waitForSelector('.report-day');
  await page.locator('label.field', { hasText: '期間（業務日付）の開始' }).locator('input').fill(add(D, -3));
  await page.locator('label.field', { hasText: '終了' }).locator('input').fill(D);
  await page.locator('label.field', { hasText: 'ライン' }).locator('select').selectOption({ label: '焼成ライン1' });
  await page.waitForTimeout(1000);
  const t = await text();
  // D の切替記録（サブレ → 栗あんまんじゅう、除去対象「乳」、実施者・確認者・実時刻、確定回 1）
  const dSec = t.slice(t.indexOf(`業務日付 ${D}`));
  need(dSec, /ミルクサブレ|小麦・卵・乳/, /PO-\d+（第1回）\n栗あんまんじゅう\n\t乳\t現場 高橋／現場 伊藤\t\d\d:\d\d\tOK/);
  // D−3 の NG → 再確認OK の組
  const d3 = t.slice(t.indexOf(`業務日付 ${add(D, -3)}`), t.indexOf(`業務日付 ${add(D, -1)}`) > 0 ? t.indexOf(`業務日付 ${add(D, -1)}`) : undefined);
  need(d3, /乳\t現場 高橋／現場 伊藤\t08:10\tNG[\s\S]*拭き取り：不合格[\s\S]*同じ組み合わせ[\s\S]*08:50\tOK[\s\S]*拭き取り：合格/);
  assert.equal((t.match(/\tNG\t/g) ?? []).length, 1, 'NG は D−3 の1件だけ');
  await shot('stage11-a02');
});
if (only < 12) { await B.browser.close(); await srv.stop(); process.exit(0); }
await R.stage('段階12 CSV取り込み（M08）', async () => {
  await login(1);
  await page.goto(base + '/m08'); await page.waitForSelector('text=① ファイルを選ぶ');
  await fieldOf('取込種別').locator('select').selectOption({ label: '得意先' });
  const demo = fileURLToPath(new URL('../packages/db/demo-data/', import.meta.url));
  await page.locator('input[type=file]').setInputFiles(demo + 'customers_with_error.csv');
  await page.getByRole('button', { name: 'アップロード', exact: true }).click();
  await page.waitForSelector('text=② 列の対応づけ');
  await page.getByRole('button', { name: '③ 検証する' }).click();
  await page.waitForSelector('text=④ プレビュー');
  await page.waitForTimeout(600);
  let t = await text();
  need(t, /全体\s*3\s*新規\s*2\s*更新\s*0\s*エラー\s*1/, /単位コード「CS」が単位マスタにありません/, /エラーが 1 件あります。このままでは確定できません（反映は0件です）/);
  assert.ok(await page.getByRole('button', { name: '⑤ 確定（一括反映）' }).isDisabled(), 'エラーがあると確定できません');
  const customers = () => db.prepare('select count(*) n from customers').get().n;
  const before = customers();
  assert.equal(before, 3, '1回目は反映0件');
  await shot('stage12-error');
  // 修正版をアップロードし直して検証 → 確定
  await page.locator('input[type=file]').setInputFiles(demo + 'customers_fixed.csv');
  await page.getByRole('button', { name: 'アップロード', exact: true }).click();
  await page.waitForSelector('text=customers_fixed.csv');
  await page.getByRole('button', { name: '③ 検証する' }).click();
  await page.waitForSelector('text=エラーはありません');
  need(await text(), /全体\s*3\s*新規\s*3\s*更新\s*0\s*エラー\s*0/);
  await page.getByRole('button', { name: '⑤ 確定（一括反映）' }).click();
  await page.waitForSelector('text=確定しました：新規 3 件');
  assert.equal(customers(), 6, '3件すべて反映');
  await shot('stage12-committed');
});
if (only < 13) { await B.browser.close(); await srv.stop(); process.exit(0); }

// ===== 追加確認：ステップ6の修正後の実ブラウザ表示（段階0〜12の後の状態で、読み取りだけ行う） =====
const download = async (click) => { const [d] = await Promise.all([page.waitForEvent('download'), click()]); const p = await d.path(); return fs.readFileSync(p, 'utf8'); };
await R.stage('追加 I04：ツリー／表・詳細・起点の付け替え・逆方向・CSV・印刷', async () => {
  await login(8);
  await page.goto(base + `/i04`); await page.waitForSelector('input[aria-label="ロット番号"]');
  await page.fill('input[aria-label="ロット番号"]', E1); await page.click('text=追跡する'); await page.waitForSelector('.trace-node');
  await page.click('button[role=tab]:has-text("表")'); await page.waitForSelector('table.small-table');
  const tbl = await text(); need(tbl, /鶏卵/, /4000 g/, /120 個/); // 表では投入量が製造先の単位で出る（M1の修正）
  await shot('extra-i04-table');
  await page.click('button[role=tab]:has-text("ツリー")');
  await page.locator('.trace-node').nth(2).click(); await page.waitForSelector('.trace-detail'); await shot('extra-i04-detail');
  await page.click('button:has-text("このロットを起点に追う")'); await page.waitForTimeout(600);
  await page.click('button[role=tab]:has-text("逆方向")'); await page.waitForSelector('.trace-result');
  need(await text(), /仕入先/); await shot('extra-i04-backward');
  await page.goto(base + `/i04`); await page.fill('input[aria-label="ロット番号"]', E1); await page.click('text=追跡する'); await page.waitForSelector('text=影響範囲一覧');
  const csv = await download(() => page.getByRole('button', { name: 'CSV出力' }).first().click());
  need(csv, /出荷先別合計/, /架空の土産卸A社/, /720/);
  await page.evaluate(() => { window.__printed = 0; window.print = () => { window.__printed++; }; });
  await page.getByRole('button', { name: '印刷', exact: true }).first().click();
  assert.equal(await page.evaluate(() => window.__printed), 1, '印刷が呼ばれます');
});
await R.stage('追加 A01：棒グラフ・単位切替・CSV', async () => {
  await login(6);
  await page.goto(base + '/a01'); await page.waitForSelector('table.table tbody tr'); await page.waitForTimeout(500);
  assert.ok(await page.locator('svg rect').count() > 0, '棒グラフ（SVG）が描かれます');
  await page.getByRole('button', { name: '個', exact: true }).click(); await page.waitForTimeout(300);
  await shot('extra-a01-chart');
  const csv = await download(() => page.getByRole('button', { name: 'CSV出力' }).click());
  need(csv, new RegExp(PO_NEW));
});
await R.stage('追加 A02：CSV・種類の絞り込み・印刷', async () => {
  await login(6);
  await page.goto(base + '/a02'); await page.waitForSelector('.report-day');
  const csv = await download(() => page.getByRole('button', { name: 'CSV出力' }).click());
  need(csv, new RegExp(PO_NEW));
  await page.locator('label.field', { hasText: '種類' }).locator('select').selectOption({ label: '切替確認' }); await page.waitForTimeout(500);
  assert.ok(!/製造実績\nライン/.test(await text()), '切替確認だけに絞れます');
  await page.evaluate(() => { window.__printed = 0; window.print = () => { window.__printed++; }; });
  await page.getByRole('button', { name: '日報を印刷（PDF）' }).click();
  assert.equal(await page.evaluate(() => window.__printed), 1);
});
await R.stage('追加 S02：ダッシュボード（各業務のカードと導線）', async () => {
  await login(1);
  await page.goto(base + '/'); await page.waitForSelector('text=本日の製造指示'); await page.waitForTimeout(500);
  const t = await text();
  need(t, /本日の製造指示/, /出荷日を過ぎた未出荷の受注/, /原材料不足/);
  assert.ok(!/ステップ6で作ります|今後のステップ/.test(t), '仮カードは出ません');
  await shot('extra-s02');
  await page.locator('main .card a[href="/t01"]').first().click();
  await page.waitForURL(base + '/t01');
  await page.waitForSelector('.floor-lines');
  await login(6); await page.goto(base + '/'); await page.waitForSelector('text=本日の製造指示'); await shot('extra-s02-manager');
});
await R.stage('追加 S01：利用者タイルでロール切替（2タップ）とタブレットモード', async () => {
  await ctxClear();
  await page.goto(base + '/login'); await page.waitForSelector('.tile');
  await shot('extra-s01-login');
  await page.locator('.tile', { hasText: '品質 中村' }).click();
  await page.locator('header .who', { hasText: '品質 中村' }).waitFor();
  await page.waitForURL(base + '/');
  await shot('extra-s01-quality');
  await page.getByRole('link', { name: '利用者の切り替え' }).click();
  await page.locator('.tile', { hasText: '管理者 佐藤' }).click();
  await page.locator('header .who', { hasText: '管理者 佐藤' }).waitFor();
  await page.waitForURL(base + '/');
  await page.getByRole('link', { name: '利用者の切り替え' }).click();
  await page.getByRole('checkbox', { name: /タブレットモード/ }).check();
  await page.locator('.tile', { hasText: '現場 高橋' }).click();
  await page.waitForURL(base + '/t01');
  await page.waitForSelector('.floor-lines');
});
await R.stage('追加 I02：在庫一覧と I04 への導線／保留ロットの表示', async () => {
  await login(8);
  await page.goto(base + '/i02'); await page.waitForSelector('table.table tbody tr'); await page.waitForTimeout(500);
  const t = await text(); need(t, new RegExp(PD), /保留/);
  await shot('extra-i02');
  const held = page.locator('tr.clickable', { hasText: PD });
  need(await held.innerText(), /保留/);
  await held.click();
  await page.getByRole('link', { name: 'トレース（I04）', exact: true }).click();
  await page.waitForURL(/\/i04\?lot=\d+/);
  await page.locator('.trace-node', { hasText: PD }).waitFor();
});
await R.stage('追加 マスタ・受注一覧・在庫調整・操作ログが開く（画面一覧の残り）', async () => {
  const pages = [[1, '/m01', 'M01'], [1, '/m02', 'M02'], [1, '/m03', 'M03'], [2, '/m04', 'M04'], [2, '/m05', 'M05'], [1, '/m06', 'M06'], [1, '/m07', 'M07'], [2, '/o01', 'O01'], [7, '/i03', 'I03'], [7, '/i01', 'I01'], [1, '/audit', 'LOG']];
  for (const [uid, path, id] of pages) {
    await login(uid); await page.goto(base + path); await page.waitForSelector('main h1, main h2, .page-head', { timeout: 15000 }); await page.waitForTimeout(500);
    const t = await text(); assert.ok(t.length > 30 && !/読み込めません|権限がありません/.test(t), `${id} が開きます`);
    if (id === 'M03') need(t, /全2版/);
    await shot(`screen-${id}`);
  }
});
await R.stage('追加 タブレット幅：T01・T03（1024×768）', async () => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await login(4); await page.goto(base + '/t01'); await page.waitForSelector('.floor-lines');
  await shot('extra-tablet-t01');
  const btn = await page.locator('.floor-line').first().boundingBox();
  assert.ok(btn.height >= 48, 'ボタンは48px以上');
  await page.goto(base + '/t03');
  await page.waitForSelector('.floor-lines');
  need(await text(), /製造実績入力/);
  assert.ok((await page.locator('.floor-line').first().boundingBox()).height >= 48);
  await shot('extra-tablet-t03');
  await page.setViewportSize({ width: 1360, height: 900 });
});

await B.browser.close(); await srv.stop();
const failed = R.rows.filter((r) => !r.ok);
const md = ['# 通しテスト結果', '', `実行日時：${new Date().toISOString()}　業務日付 D＝${D}`, '', '| 段階 | 結果 | 所要(秒) |', '|---|---|---|', ...R.rows.map((r) => `| ${r.name} | ${r.ok ? '合格' : '不合格：' + r.error} | ${(r.ms / 1000).toFixed(1)} |`), '', `ブラウザ側のエラー（コンソール・HTTP 4xx/5xx）：${B.errors.length}件`, ...B.errors.map((e) => `- ${e}`), ''].join('\n');
fs.writeFileSync(new URL('./result.md', import.meta.url), md);
console.log(failed.length || B.errors.length ? `FAIL（不合格 ${failed.length}件、ブラウザ側エラー ${B.errors.length}件）` : `ALL OK（${R.rows.length}項目、ブラウザ側エラー0件）`, B.errors);
process.exit(failed.length || B.errors.length ? 1 : 0);
