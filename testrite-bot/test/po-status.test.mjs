// 整合測試：對模擬站跑訂單狀態查詢（需要 Chromium；設 SKIP_BROWSER_TESTS=1 可略過）
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { MAX_RANGE_DAYS, mockOrders, startMockSite } from "./mock-site.mjs";
import { installReadOnlyGuard } from "../lib/guard.mjs";
import { login } from "../lib/session.mjs";
import { PO_STATUS_POST_RULE } from "../lib/po-status.mjs";

const BOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const USER = "TLW000000";
const SECRET = "JBSWY3DPEHPK3PXPJBSWY3DP";
const skip = process.env.SKIP_BROWSER_TESTS === "1";
const PO_LIST = [
  "1053334924", "1105712675", "1300982209", "1105707574", "1053334965", "1105699242",
  "1053334890", "1300983010", "1053334909", "1105679726", "1105693708", "1300982344",
];

function runCli(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: BOT_DIR, env: { ...process.env, ...env } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

/** 開一個模擬站跑 po-status，回傳 { out, data, site } */
async function runPoStatus(siteOptions, poList = PO_LIST) {
  const site = await startMockSite({ user: USER, secret: SECRET, ...siteOptions });
  try {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "testrite-po-"));
    fs.writeFileSync(path.join(tmp, ".env"), `TLW_USER=${USER}\nTLW_TOTP_SECRET=${SECRET}\n`, { mode: 0o600 });
    const outDir = path.join(tmp, "output");
    const result = await runCli(["po-status.mjs", "--po", poList.join(",")], {
      TESTRITE_ENV_FILE: path.join(tmp, ".env"),
      TESTRITE_BASE_URL: site.url,
      TESTRITE_OUTPUT_DIR: outDir,
    });
    assert.equal(result.status, 0, `查詢失敗：\n${result.stderr}\n${result.stdout}`);
    const files = fs.readdirSync(outDir);
    assert.equal(files.length, 1);
    assert.match(files[0], /^po-status-\d{8}-\d{6}\.json$/);
    const file = path.join(outDir, files[0]);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    return { out: result.stdout, data: JSON.parse(fs.readFileSync(file, "utf8")), posts: [...site.posts] };
  } finally {
    await site.close();
  }
}

/** 每種模擬站都該得到同樣的完整資料 */
function assertCompleteData(out, data) {
  // 驗收用的 PO：狀態和發票號
  assert.match(out, /1053334924 {2}未取消 .*狀態「已驗收」.*發票 —/);
  assert.match(out, /1105712675 {2}未取消 .*狀態「發票寄送中,並等待財務審核」.*發票 HY28514853/);
  assert.match(out, /1300982209 {2}未取消 .*狀態「已入帳」.*發票 FW22959752/);
  for (const po of ["1105707574", "1053334965", "1105699242", "1053334890", "1300983010", "1053334909", "1105679726"]) {
    assert.match(out, new RegExp(`${po} {2}未取消 .*狀態「訂單未驗收」`), `${po} 應該是未驗收`);
  }
  assert.match(out, /1105693708 {2}已取消/);
  assert.match(out, /1300982344 {2}已取消/);

  // 12 個月內未取消 12 列（1053334597 兩張驗收單各一列），已取消 2 列；超過 12 個月的 1000000001 不算
  assert.match(out, /未取消：12 筆.*｜已取消：2 筆/);
  assert.match(out, /不重複 PO：13 張/);
  assert.equal(data.rows.length, 14);
  assert.ok(!data.rows.some((r) => r.po_number === "1000000001"));

  // 欄位對應：真實網站的 17 欄都認得，沒有缺
  assert.doesNotMatch(out, /找不到的欄位/);
  assert.match(out, /No\. → （流水號，略過） \/ 廠商編號 → 廠商編號 \/ 廠商名稱 → 廠商名稱 \/ 訂單編號 → PO/);
  assert.match(out, /發票金額\(未稅\) → 發票金額\(未稅\) \/ 發票稅額 → 發票稅額 \/ 發票總額\(含稅\) → 發票總額\(含稅\) \/ 批號年月 → 批號年月/);

  // 不能出現：金額、帳號、token
  assert.doesNotMatch(out, /20,514|28,515|29,941|11,550|99,999|20514|28515|29941|1426/);
  assert.doesNotMatch(out, new RegExp(USER));
  assert.doesNotMatch(out, /SECRETTOKENVALUE/);
  assert.match(out, /唯讀保護：沒有擋下任何請求 ✅/);

  // 完整資料：金額、稅額、批號、is_cancelled
  const shipped = data.rows.find((r) => r.po_number === "1105712675");
  assert.equal(shipped.receipt_amount_untaxed, 28515);
  assert.equal(shipped.invoice_amount_untaxed, 28515);
  assert.equal(shipped.invoice_tax, 1426);
  assert.equal(shipped.invoice_amount_taxed, 29941);
  assert.equal(shipped.vendor_no, "100383");
  assert.match(shipped.batch_month, /^20\d{2}-\d{2}$/);
  assert.match(out, /1105712675 .*批號 20\d{2}-\d{2}/);
  assert.equal(shipped.is_cancelled, false);
  assert.ok(!("row_no" in shipped));
  assert.equal(data.rows.filter((r) => r.po_number === "1053334597").length, 2);
  assert.deepEqual(
    data.rows.filter((r) => r.is_cancelled).map((r) => r.po_number).sort(),
    ["1105693708", "1300982344"],
  );
}

test("訂單狀態查詢：「下一頁」連結、查詢區間限制 3 個月、網址直達打不開要點選單", { skip, timeout: 300_000 }, async () => {
  const { out, data, posts } = await runPoStatus({ strictMenu: true, pager: "link", pageSize: 5 });
  assertCompleteData(out, data);

  // 模擬站限制 3 個月 → 要自動切段；已取消沿用切法，不會再被擋一次
  assert.ok(MAX_RANGE_DAYS < 365);
  assert.match(out, /查詢區間有限制，改成每 3 個月查一次/);
  assert.equal(out.match(/網站訊息：查詢區間不可超過3個月/g).length, 1);
  assert.match(out, /日期欄位設定方式：WdatePicker yyyy\/MM\/dd/);
  assert.match(out, /未取消：頁面顯示共 12 筆，和抓到的列數一致/);
  assert.match(out, /已取消：頁面顯示共 2 筆，和抓到的列數一致/);
  assert.match(out, /== 分頁/);
  assert.match(out, /a「下一頁」/);
  assert.doesNotMatch(out, /拆日期區間/);

  // 只有登入和查詢的 POST
  for (const post of posts) {
    assert.match(post, /^POST (\/auth\/realms\/partner\/login-actions\/authenticate|\/TLW\/KeyClockLogin\.action|\/TLW\/InvPoStatusQuery\.action)$/);
  }
  assert.match(out, /放行的查詢：POST http:\/\/127\.0\.0\.1:\d+\/TLW\/InvPoStatusQuery\.action（送出欄位：.*startDate.*cancelStatus.*）/);
});

test("訂單狀態查詢：找不到分頁按鈕（一頁 10 筆被截斷）時拆日期區間補查；查不到的 PO 單獨查", { skip, timeout: 300_000 }, async () => {
  const { out, data } = await runPoStatus({ pager: "none", pageSize: 10, maxRangeDays: null }, [
    ...PO_LIST,
    "1000000001",
    "1999999999",
  ]);
  assertCompleteData(out, data);
  assert.match(out, /⚠️ 找不到「下一頁」：一頁最多顯示 10 筆，已改成拆日期區間補查/);

  // 超過 12 個月的訂單：單獨用 PO 號查得到；不存在的 PO：單獨查也查不到
  assert.match(out, /1000000001 {2}❓ 不在這次 .* 的查詢結果裡\n {4}用 PO 號單獨查（近 36 個月）：未取消 .*狀態「已入帳」.*發票 ZZ00000000/);
  assert.match(out, /1999999999 {2}❓ 不在這次 .* 的查詢結果裡\n {4}用 PO 號單獨查（近 36 個月）也查不到/);
  assert.deepEqual(Object.keys(data.lookups).sort(), ["1000000001", "1999999999"]);
});

test("訂單狀態查詢：真實網站的圖片分頁（First/Previous/Next/Last），翻頁後知道一頁幾筆就不再多拆", { skip, timeout: 300_000 }, async () => {
  // 一頁 11 筆：未取消 12 筆要翻 2 頁；再加 8 張已取消，已取消共 10 筆（≥10 但不滿一頁，不該拆）
  const orders = mockOrders();
  const template = orders.find((o) => o.po === "1105693708");
  for (let i = 0; i < 8; i++) orders.push({ ...template, po: `120000000${i}` });
  const { out, data } = await runPoStatus({ pager: "images", pageSize: 11, maxRangeDays: null, orders });
  assert.match(out, /未取消：12 筆（2 頁）｜已取消：10 筆（1 頁）/);
  assert.match(out, /img「Next」/);
  assert.match(out, /文字 .*1 \/ 2 頁/);
  assert.match(out, /查詢次數：2/);
  assert.doesNotMatch(out, /拆日期區間/);
  assert.equal(data.rows.filter((r) => !r.is_cancelled).length, 12);
});

test("訂單狀態查詢：只有頁碼（1 2 3）的分頁", { skip, timeout: 300_000 }, async () => {
  const { out, data } = await runPoStatus({ pager: "numbers", pageSize: 5, maxRangeDays: null });
  assertCompleteData(out, data);
  assert.match(out, /未取消：12 筆（3 頁）/);
  assert.doesNotMatch(out, /拆日期區間/);
});

test("唯讀保護：頁面上的列印 POST 會被擋下並記錄", { skip, timeout: 120_000 }, async () => {
  const site = await startMockSite({ user: USER, secret: SECRET });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE || undefined });
  try {
    const context = await browser.newContext();
    const guard = await installReadOnlyGuard(context, [PO_STATUS_POST_RULE]);
    const page = await context.newPage();
    await login(page, { user: USER, secret: SECRET, baseUrl: site.url });
    const before = site.posts.length;
    // 直接在頁面裡執行列印按鈕會送的請求（程式本身不會按列印，這裡模擬意外）
    await page.goto(`${site.url}/TLW/PayBankReport.action`);
    await page.evaluate(() => fetch("/TLW/ReportPrint.action", { method: "POST" }).catch(() => null));
    assert.deepEqual(guard.violations.map((v) => v.replace(/^POST http:\/\/127\.0\.0\.1:\d+/, "POST ")), ["POST /TLW/ReportPrint.action"]);
    assert.equal(site.posts.length, before, "列印的 POST 不該送到伺服器");
  } finally {
    await browser.close();
    await site.close();
  }
});
