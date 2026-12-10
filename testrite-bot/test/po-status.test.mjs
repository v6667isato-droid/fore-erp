// 整合測試：對模擬站跑訂單狀態查詢（需要 Chromium；設 SKIP_BROWSER_TESTS=1 可略過）
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { MAX_RANGE_DAYS, PAGE_SIZE, mockOrders, startMockSite } from "./mock-site.mjs";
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

let site;
let tmp;

before(async () => {
  if (skip) return;
  // strictMenu：網址直達打不開舊系統頁面，程式要自己改點選單連結
  site = await startMockSite({ user: USER, secret: SECRET, strictMenu: true });
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "testrite-po-"));
  fs.writeFileSync(path.join(tmp, ".env"), `TLW_USER=${USER}\nTLW_TOTP_SECRET=${SECRET}\n`, { mode: 0o600 });
});

after(async () => {
  if (site) await site.close();
});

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

test("訂單狀態查詢：12 個月、未取消＋已取消、翻頁、區間限制自動切段，摘要不含金額", { skip, timeout: 300_000 }, async () => {
  const outDir = path.join(tmp, "output");
  const result = await runCli(["po-status.mjs", "--po", PO_LIST.join(",")], {
    TESTRITE_ENV_FILE: path.join(tmp, ".env"),
    TESTRITE_BASE_URL: site.url,
    TESTRITE_OUTPUT_DIR: outDir,
  });
  const out = result.stdout;
  assert.equal(result.status, 0, `查詢失敗：\n${result.stderr}\n${out}`);

  // 模擬站限制 3 個月 → 要自動切段
  assert.ok(MAX_RANGE_DAYS < 365);
  assert.match(out, /查詢區間有限制，改成每 3 個月查一次/);
  assert.match(out, /日期欄位設定方式：WdatePicker yyyy\/MM\/dd/);

  // 驗收用的 PO：狀態和發票號
  assert.match(out, /1053334924 {2}未取消 .*狀態「已驗收」.*發票 —/);
  assert.match(out, /1105712675 {2}未取消 .*狀態「發票寄送中,並等待財務審核」.*發票 HY28514853/);
  assert.match(out, /1300982209 {2}未取消 .*狀態「已入帳」.*發票 FW22959752/);
  for (const po of ["1105707574", "1053334965", "1105699242", "1053334890", "1300983010", "1053334909", "1105679726"]) {
    assert.match(out, new RegExp(`${po} {2}未取消 .*狀態「訂單未驗收」`), `${po} 應該是未驗收`);
  }
  assert.match(out, /1105693708 {2}已取消/);
  assert.match(out, /1300982344 {2}已取消/);

  // 筆數：12 個月內未取消 12 列（1053334597 兩張驗收單各一列），已取消 2 列；超過 12 個月的不算
  const orders = mockOrders();
  assert.match(out, /未取消：12 筆.*｜已取消：2 筆/);
  assert.match(out, /不重複 PO：13 張/);
  assert.match(out, /未取消：頁面顯示共 12 筆，和抓到的列數一致/);
  assert.match(out, /已取消：頁面顯示共 2 筆，和抓到的列數一致/);
  // 已取消沿用未取消找到的切法，不會再被擋一次
  assert.equal(out.match(/網站訊息：查詢區間不可超過3個月/g).length, 1);
  assert.doesNotMatch(out, /1000000001/);
  assert.ok(orders.length > PAGE_SIZE);

  // 不能出現：金額、帳號、token
  assert.doesNotMatch(out, /20,514|28,515|29,941|11,550|99,999|20514|28515/);
  assert.doesNotMatch(out, new RegExp(USER));
  assert.doesNotMatch(out, /SECRETTOKENVALUE/);

  // 只有登入和查詢的 POST
  assert.ok(site.posts.length > 2);
  for (const post of site.posts) {
    assert.match(post, /^POST (\/auth\/realms\/partner\/login-actions\/authenticate|\/TLW\/KeyClockLogin\.action|\/TLW\/InvPoStatusQuery\.action)$/);
  }
  assert.match(out, /唯讀保護：沒有擋下任何請求 ✅/);
  assert.match(out, /放行的查詢：POST http:\/\/127\.0\.0\.1:\d+\/TLW\/InvPoStatusQuery\.action（送出欄位：.*startDate.*cancelStatus.*）/);

  // 完整資料：JSON、權限 600、有金額和 is_cancelled
  const files = fs.readdirSync(outDir);
  assert.equal(files.length, 1);
  assert.match(files[0], /^po-status-\d{8}-\d{6}\.json$/);
  const file = path.join(outDir, files[0]);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(data.rows.length, 14);
  const shipped = data.rows.find((r) => r.po_number === "1105712675");
  assert.equal(shipped.receipt_amount_untaxed, 28515);
  assert.equal(shipped.amount_taxed, 29941);
  assert.equal(shipped.is_cancelled, false);
  assert.equal(data.rows.filter((r) => r.po_number === "1053334597").length, 2);
  assert.deepEqual(
    data.rows.filter((r) => r.is_cancelled).map((r) => r.po_number).sort(),
    ["1105693708", "1300982344"],
  );
});

test("唯讀保護：頁面上的列印 POST 會被擋下並記錄", { skip, timeout: 120_000 }, async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE || undefined });
  try {
    const context = await browser.newContext();
    const guard = await installReadOnlyGuard(context, [PO_STATUS_POST_RULE]);
    const page = await context.newPage();
    const config = { user: USER, secret: SECRET, baseUrl: site.url };
    await login(page, config);
    const before = site.posts.length;
    // 直接在頁面裡執行列印按鈕會送的請求（程式本身不會按列印，這裡模擬意外）
    await page.goto(`${site.url}/TLW/PayBankReport.action`);
    await page.evaluate(() => fetch("/TLW/ReportPrint.action", { method: "POST" }).catch(() => null));
    assert.deepEqual(guard.violations.map((v) => v.replace(/^POST http:\/\/127\.0\.0\.1:\d+/, "POST ")), ["POST /TLW/ReportPrint.action"]);
    assert.equal(site.posts.length, before, "列印的 POST 不該送到伺服器");
  } finally {
    await browser.close();
  }
});
