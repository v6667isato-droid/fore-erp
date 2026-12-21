// 整合測試：對模擬站跑真正的登入和偵察（需要 Chromium；設 SKIP_BROWSER_TESTS=1 可略過）
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { startMockSite } from "./mock-site.mjs";
import { LoginError, login } from "../lib/session.mjs";

const BOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const USER = "TLW000000";
const SECRET = "JBSWY3DPEHPK3PXPJBSWY3DP";
const skip = process.env.SKIP_BROWSER_TESTS === "1";

let site;
let tmp;

before(async () => {
  if (skip) return;
  site = await startMockSite({ user: USER, secret: SECRET });
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "testrite-recon-"));
  fs.writeFileSync(path.join(tmp, ".env"), `TLW_USER=${USER}\nTLW_TOTP_SECRET=${SECRET.toLowerCase()}\n`, { mode: 0o600 });
});

after(async () => {
  if (site) await site.close();
});

/** 非同步執行 CLI（模擬站跑在同一個行程，不能用 spawnSync 卡住事件迴圈） */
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

test("偵察：登入、列出財務管理選單和各頁欄位，不洩漏資料也不按按鈕", { skip, timeout: 240_000 }, async () => {
  const result = await runCli(["recon.mjs"], {
    TESTRITE_ENV_FILE: path.join(tmp, ".env"),
    TESTRITE_BASE_URL: site.url,
    TESTRITE_OUTPUT_DIR: path.join(tmp, "output"),
  });
  const out = result.stdout;
  assert.equal(result.status, 0, `偵察失敗：\n${result.stderr}\n${out}`);

  assert.match(out, /✅ 登入成功/);
  // 財務管理底下的子選單都要列出來
  for (const name of ["銀行電匯對帳單", "應付帳款對帳單", "訂單狀態查詢", "平台交易費彙總表", "我的報表"]) {
    assert.match(out, new RegExp(`- ${name}  →  #/portal/tlwhome/`), `選單缺 ${name}`);
  }
  // 各頁的欄位、按鈕、表頭
  assert.match(out, /input\[text\] id=startDate name=startDate 標籤「2\. 下單日期：」 唯讀/);
  assert.match(out, /select id=cancelStatus name=cancelStatus 標籤「5\. 訂單取消狀態：」 選項\(2\)：未取消 \/ 已取消/);
  // 勾選框的標籤是緊接在後面的文字，不能錯位
  assert.match(out, /input\[checkbox\] id=statusCode_A name=statusCode_A 標籤「訂單未驗收」 已勾/);
  assert.match(out, /input\[checkbox\] id=statusCode_1 name=statusCode_1 標籤「其他狀態」 未勾/);
  assert.match(out, /按鈕：查詢 \/ 列印 \/ 清除/);
  assert.match(out, /表頭：刪除 \/ 報表名稱 \/ 列印日期時間 \/ 報表說明 \/ 報表格式 \/ 報表內容 \/ 報表狀態 \/ 完成時間/);
  assert.match(out, /隱藏欄位名稱：actionType, pageNo, struts\.token/);
  assert.match(out, /== 頁面：每週到貨率暨延誤交貨扣款明細表（WeeklyRateReport\.action）==/);
  assert.match(out, /select id=startWeek name=startWeek 標籤「週別：」 選項\(52\)：第1週 2026\/01\/04~2026\/01\/10/);

  // 不能出現：帳號、金額、資料列、token 值、網址參數
  assert.doesNotMatch(out, new RegExp(USER));
  assert.doesNotMatch(out, /12,345|13,884|14,578/);
  assert.doesNotMatch(out, /1105679726|嘉義店/);
  assert.doesNotMatch(out, /SECRETTOKENVALUE/);
  assert.doesNotMatch(out, /menuId=|client_id=|session_code=/);

  // 非 GET 請求只有登入（Keycloak＋入口網站背景登入舊系統）；沒有按到查詢或列印
  assert.deepEqual(site.posts, ["POST /auth/realms/partner/login-actions/authenticate", "POST /TLW/KeyClockLogin.action"]);
  assert.match(out, /== 唯讀保護 ==\n沒有擋下任何請求 ✅/);
  assert.match(out, /- POST http:\/\/127\.0\.0\.1:\d+\/auth\/realms\/partner\/login-actions\/authenticate\n/);

  // 結果有存檔
  const files = fs.readdirSync(path.join(tmp, "output"));
  assert.equal(files.length, 1);
  assert.match(files[0], /^recon-\d{8}-\d{6}\.txt$/);
});

test("偵察 --pages：跳過選單，只看指定的頁面", { skip, timeout: 120_000 }, async () => {
  const result = await runCli(["recon.mjs", "--pages", "InvPoStatusQuery.action,PoEdi.action"], {
    TESTRITE_ENV_FILE: path.join(tmp, ".env"),
    TESTRITE_BASE_URL: site.url,
    TESTRITE_OUTPUT_DIR: path.join(tmp, "output-pages"),
  });
  const out = result.stdout;
  assert.equal(result.status, 0, `偵察失敗：\n${result.stderr}\n${out}`);
  assert.doesNotMatch(out, /「財務管理」選單/);
  assert.match(out, /== 頁面：訂單狀態查詢（InvPoStatusQuery\.action）==/);
  assert.match(out, /== 頁面：訂貨單資料下載（PoEdi\.action）==/);
  assert.doesNotMatch(out, /PayBankReport\.action/);
});

test("偵察 --detail：附件頁面列出送出網址、檔案欄位、按鈕背後的程式，不按按鈕也不洩漏資料列", { skip, timeout: 180_000 }, async () => {
  const postsBefore = site.posts.length; // 同一個模擬站，前面的測試也登入過
  const result = await runCli(["recon.mjs", "--pages", "DeliveryPoReportAttachImport.action,PoAttachmentQuery.action,廠送PO單查詢,不存在的頁面", "--detail"], {
    TESTRITE_ENV_FILE: path.join(tmp, ".env"),
    TESTRITE_BASE_URL: site.url,
    TESTRITE_OUTPUT_DIR: path.join(tmp, "output-detail"),
  });
  const out = result.stdout;
  assert.equal(result.status, 0, `偵察失敗：\n${result.stderr}\n${out}`);
  assert.match(out, /== 頁面：廠送PO單送貨\(簽收\)附件匯入（DeliveryPoReportAttachImport\.action）==/);
  assert.match(out, /== 頁面：訂單附件查詢（PoAttachmentQuery\.action）==/);

  // 匯入頁：表單怎麼送、送去哪裡
  assert.match(out, /- #importForm：POST（multipart\/form-data） → DeliveryPoReportAttachImport!upload\.action；含 1 個檔案欄位；共 5 個欄位；onsubmit：return checkForm\(\)/);
  assert.match(out, /- name=upload；id=upload；accept=\.pdf,\.jpg,\.jpeg；一次一個檔；在表單 #importForm；onchange：checkFile\(this\)/);
  // 頁面自己寫的 go()：直接呼叫的要追（真實網站的「確 定」就是 go()），history.go() 那種方法呼叫才略過
  assert.match(out, /- 按鈕「上傳」：點擊：go\(\)/);
  // 一般連結（格式下載）也要列
  assert.match(out, /- 連結「格式下載」：→ \/TLW\/download\/attachTemplate\.xls/);
  // 資料列裡的刪除連結和選檔案：合併成一行，PO 號遮掉
  assert.match(out, /- 連結「刪除」（資料列裡，共 2 個）：點擊：delAttach\('<編號>','88001'\)/);
  assert.match(out, /- input\[file\] reUpload_N（資料列裡，共 2 個）/);
  assert.match(out, /- name=reUpload_N；accept=（不限）；一次一個檔；資料列裡，共 2 個/);
  // 按鈕背後的函式：頁面內的和外部 script 檔裡的都要找到，連呼叫的下一層
  assert.match(out, /▸ go\(\)（在 頁面內第 1 段）\n(?:.*\n)*?.*\| +document\.getElementById\('importForm'\)\.submit\(\);/);
  assert.match(out, /▸ checkForm\(\)（在 \/TLW\/js\/attachUpload\.js）/);
  assert.match(out, /▸ checkFile\(\)（在 \/TLW\/js\/attachUpload\.js）/);
  assert.match(out, /▸ delAttach\(\)/);
  // 沒有按鈕呼叫、但會送資料的頁面內函式也要列（真實網站每列的「上傳附件」要查詢後才出現）；不送資料的不列
  assert.match(out, /頁面內其他會送資料的函式.*\n +▸ uploadRow\(\)（在 頁面內第 1 段）\n(?:.*\n)*?.*\| +f\.action = 'DeliveryPoReport!uploadAttach\.action\?row=' \+ idx;/);
  assert.doesNotMatch(out, /▸ formatDate\(\)/);
  for (const url of ["DeliveryPoReportAttachImport!upload.action", "DeliveryPoReportAttachImport!delete.action", "PoAttachmentQuery!preview.action"]) {
    assert.ok(out.includes(`  - ${url}\n`), `.action 網址缺 ${url}`);
  }
  assert.match(out, /說明文字：\n +- ※ 檔案格式限 PDF、JPG，單檔大小上限 5MB\n +- 格式下載\n +有表頭的表格：資料列 0、2 列.*\n +載入這頁時/);
  assert.match(out, /載入這頁時的網路請求.*\n +- GET http:\/\/127\.0\.0\.1:\d+\/TLW\/DeliveryPoReportAttachImport\.action（document）/);

  // 用選單名稱指定的頁面：從選單找出網址；找不到的照實說
  assert.match(out, /== 選單裡和附件、簽收、廠送有關的連結（只列出來，沒有點）==\n(?:- .*\n)*- 廠送PO單查詢  →  #\/portal\/tlwhome\/DeliveryPoQuery\.action\n/);
  assert.match(out, /== 頁面：廠送PO單查詢（DeliveryPoQuery\.action）==/);
  assert.match(out, /- #qf：POST → DeliveryPoQuery\.action/);
  assert.match(out, /== 頁面：不存在的頁面 ==\n⚠️ 選單裡找不到「不存在的頁面」/);

  // 查詢頁
  assert.match(out, /- #queryForm：POST → PoAttachmentQuery\.action；共 7 個欄位/);
  assert.match(out, /- input\[text\]「text欄位 startDate」：點擊：WdatePicker/);
  assert.match(out, /- 按鈕「查詢」：點擊：doQuery\(\)/);
  assert.match(out, /▸ doQuery\(\)/);

  // 不能出現：帳號、資料列（PO 號、店名、檔名）、token 值、網址參數
  assert.doesNotMatch(out, new RegExp(USER));
  assert.doesNotMatch(out, /1105712675|1053334924|嘉義店|台中大墩店/);
  assert.doesNotMatch(out, /SECRETTOKENVALUE/);
  // 網址參數的值要去掉；函式原始碼裡的參數名稱（例如刪除帶 attachId）留著，第 4 步要知道請求長怎樣
  assert.doesNotMatch(out, /menuId=/);
  assert.match(out, /\| +if \(confirm\('確定刪除？'\)\) \{ location\.href = 'DeliveryPoReportAttachImport!delete\.action\?poNo=' \+ poNo \+ '&attachId=' \+ id; \}/);

  // 一個按鈕都沒按：非 GET 請求只有登入
  assert.deepEqual(site.posts.slice(postsBefore), ["POST /auth/realms/partner/login-actions/authenticate", "POST /TLW/KeyClockLogin.action"]);
  assert.match(out, /== 唯讀保護 ==\n沒有擋下任何請求 ✅/);
});

test("偵察 --query-po：廠送PO單只按一次「查詢」，列出結果頁的上傳程式，不按其他按鈕", { skip, timeout: 180_000 }, async () => {
  const postsBefore = site.posts.length;
  const queriesBefore = site.deliveryQueries.length;
  const result = await runCli(["recon.mjs", "--pages", "DeliveryPoReport.action", "--detail", "--query-po", "1053334890"], {
    TESTRITE_ENV_FILE: path.join(tmp, ".env"),
    TESTRITE_BASE_URL: site.url,
    TESTRITE_OUTPUT_DIR: path.join(tmp, "output-query"),
  });
  const out = result.stdout;
  assert.equal(result.status, 0, `偵察失敗：\n${result.stderr}\n${out}`);

  // 只送出一次查詢：按的是「查詢」不是「列印」，用進階查詢、只查那一張 PO
  assert.deepEqual(site.posts.slice(postsBefore), [
    "POST /auth/realms/partner/login-actions/authenticate",
    "POST /TLW/KeyClockLogin.action",
    "POST /TLW/DeliveryPoReport.action",
  ]);
  const queries = site.deliveryQueries.slice(queriesBefore);
  assert.equal(queries.length, 1);
  assert.equal(queries[0]["method:showList"], "查詢");
  assert.equal(queries[0]["method:print"], undefined);
  assert.equal(queries[0].isNewForm, "N");
  assert.equal(queries[0].startPoNo, "1053334890");
  assert.equal(queries[0].endPoNo, "1053334890");

  // 送出前的查詢條件：PO 號遮掉，其他照列
  assert.match(out, /送出前的查詢條件：fid = deliveryPo、actionType = （空白）、isNewForm = N、startPoNo = <編號>、endPoNo = <編號>、dateType = 1、startDate = 2026\/11\/17、endDate = 2026\/12\/17/);
  // 查詢前：下單日期的預設區間要列出來（才知道查詢有沒有被日期限制）
  assert.match(out, /欄位裡的預設日期：startDate = 2026\/11\/17、endDate = 2026\/12\/17/);

  // 結果頁：每列的上傳附件、更新日期、瀏覽（包在資料格裡的小表格）都只列出來，PO 號遮掉
  assert.match(out, /== 「廠送PO單」查一次：訂單進階查詢，指定的 PO（只按「查詢」，結果頁的按鈕都不按）==/);
  assert.match(out, /- #frmUpload1：GET（multipart\/form-data） → （沒寫 action，送回同一頁）；含 1 個檔案欄位/);
  assert.match(out, /- 按鈕「上傳附件」（資料列裡，共 1 個）：點擊：doPoProcess\('<編號>', 1\)/);
  assert.match(out, /- 按鈕「更新日期」（資料列裡，共 1 個）：點擊：doPoUpdateDate\('<編號>', 1\)/);
  assert.match(out, /- 按鈕「瀏覽\.\.\.」（資料列裡，共 1 個）/);
  assert.match(out, /- input\[text\] attachDescN（資料列裡，共 1 個）/);
  assert.match(out, /- name=inputfile；id=inputfile1；accept=（不限）；一次一個檔；在表單 #frmUpload1；透明（可能疊在畫面上的按鈕上面）；onchange：addRequestQueue\(1\);/);
  assert.match(out, /有表頭的表格：資料列 1 列（只數列數，不讀內容）/);
  assert.match(out, /上傳大小限制欄位：maxSize = 1024（單位看上傳程式的註解，KB 或 bytes）/);
  assert.match(out, /表頭：廠商編號 \/ 訂貨店別 \/ 訂單編號 \/ 下單日期 \/ 預計交貨日 \/ 列印時間 \/ 瀏覽狀態 \/ 上傳送貨\(簽收\)附件及說明 \/ 驗收狀態 \/ 狀態更新時間 \/ \*預計送貨日/);
  // --query-po 是簽收單偵察的舊寫法：不讀那一列的瀏覽狀態
  assert.doesNotMatch(out, /這張 PO 在結果頁的那一列/);

  // 上傳函式要整段列出來（送去哪裡在最後面），而且要找出是誰呼叫它（計時器）
  // 很長的那一行（網址參數）也要完整列出，不能截斷
  assert.match(
    out,
    /▸ makeUploadRequest\(\)（在 頁面內第 1 段）\n(?:.*\n)*?.*\| +YAHOO\.util\.Connect\.asyncRequest\('POST', sUrl \+ "\?attachmentType=specstatusfile&seq=" \+ runningSEQ .*"&checkImgType=" \+ checkImgType, uploadCallback\);\n/,
  );
  // 網址變數、上傳完成的回呼、計時器呼叫的進度查詢都要列出來
  assert.match(out, /這些函式用到的變數和回呼（網址、上傳完成後做什麼）：/);
  assert.match(out, /▸ 變數 sUrl（在 頁面內第 1 段）\n +\| var sUrl = "fileUpload\.action";/);
  assert.match(out, /▸ 變數 uploadCallback（在 頁面內第 1 段）\n +\| var uploadCallback = \{\n +\| +upload: uploadDone,/);
  assert.match(out, /▸ uploadDone\(\)（在 頁面內第 1 段）\n +\| function uploadDone\(o\) \{/);
  assert.match(out, /▸ toUpdateRequest\(\)（在 頁面內第 1 段）\n +\| function toUpdateRequest\(\) \{\n.*fileUpload!progress\.action/);
  assert.doesNotMatch(out, /▸ makeUploadRequest\(\)（在 頁面內第 1 段）\n(?:.*\| .*\n)*?.*…（還有 \d+ 行）\n(?:.*\| .*\n)*?.*fileUpload/);
  assert.match(out, /▸ makeUploadRequest\(\) 被呼叫的地方：\n +- 函式 checkWorkList\(\)（在 頁面內第 1 段）/);
  assert.match(out, /▸ checkWorkList\(\) 被呼叫的地方：\n +- 頁面內第 1 段：setInterval\("checkWorkList\(\)", 500\);/);
  assert.match(out, /▸ doPoProcess\(\)（在 頁面內第 1 段）\n(?:.*\n)*?.*\| +.*url: "DeliveryPoReport!doPoProcess\.action"/);
  assert.match(out, /放行的查詢：POST http:\/\/127\.0\.0\.1:\d+\/TLW\/DeliveryPoReport\.action（送出的欄位名稱：.*isNewForm.*startPoNo.*method:showList/);

  // 不能出現：PO 號、店名、帳號
  assert.doesNotMatch(out, /1053334890|台北內湖店/);
  assert.doesNotMatch(out, new RegExp(USER));
  assert.match(out, /== 唯讀保護 ==\n沒有擋下任何請求 ✅/);
});

test("偵察 --query-po：查不到那張 PO 時，報告要看得出結果是空的", { skip, timeout: 180_000 }, async () => {
  const postsBefore = site.posts.length;
  const result = await runCli(["recon.mjs", "--pages", "DeliveryPoReport.action", "--detail", "--query-po", "1053330000"], {
    TESTRITE_ENV_FILE: path.join(tmp, ".env"),
    TESTRITE_BASE_URL: site.url,
    TESTRITE_OUTPUT_DIR: path.join(tmp, "output-query-empty"),
  });
  const out = result.stdout;
  assert.equal(result.status, 0, `偵察失敗：\n${result.stderr}\n${out}`);
  assert.deepEqual(site.posts.slice(postsBefore).slice(-1), ["POST /TLW/DeliveryPoReport.action"]);
  const after = out.slice(out.indexOf("查一次"));
  assert.match(after, /頁面提示：查無資料/);
  assert.match(after, /有表頭的表格：資料列 0 列/);
  assert.doesNotMatch(after, /按鈕「上傳附件」/);
  assert.doesNotMatch(out, /1053330000/);
});

test("偵察 --query-po --query-date：較早下單的 PO 指定下單日期才查得到", { skip, timeout: 180_000 }, async () => {
  const queriesBefore = site.deliveryQueries.length;
  const result = await runCli(
    ["recon.mjs", "--pages", "DeliveryPoReport.action", "--detail", "--query-po", "1053334924", "--query-date", "2026/10/08"],
    { TESTRITE_ENV_FILE: path.join(tmp, ".env"), TESTRITE_BASE_URL: site.url, TESTRITE_OUTPUT_DIR: path.join(tmp, "output-query-date") },
  );
  const out = result.stdout;
  assert.equal(result.status, 0, `偵察失敗：\n${result.stderr}\n${out}`);
  const queries = site.deliveryQueries.slice(queriesBefore);
  assert.equal(queries.length, 1);
  assert.equal(queries[0].dateType, "1");
  assert.equal(queries[0].startDate, "2026/10/08");
  assert.equal(queries[0].endDate, "2026/10/08");
  assert.match(out, /送出前的查詢條件：.*dateType = 1、startDate = 2026\/10\/08、endDate = 2026\/10\/08/);
  const after = out.slice(out.indexOf("查一次"));
  assert.match(after, /有表頭的表格：資料列 1 列/);
  assert.match(after, /- 按鈕「下載」（資料列裡，共 1 個）：點擊：doDownload\(1\)/);
  assert.doesNotMatch(out, /1053334924|台中大墩店/);
  assert.match(out, /== 唯讀保護 ==\n沒有擋下任何請求 ✅/);
});

test("偵察 --query：訂貨單和廠送PO單各查一張 PO，列出那一列的瀏覽狀態和 PDF 連結，連結不點", { skip, timeout: 240_000 }, async () => {
  const postsBefore = site.posts.length;
  const poQueriesBefore = site.poReportQueries.length;
  const deliveryBefore = site.deliveryQueries.length;
  const result = await runCli(
    [
      "recon.mjs",
      "--pages",
      "PoReport.action,DeliveryPoReport.action",
      "--detail",
      "--query",
      "PoReport.action:1105707574:2026/10/24",
      "--query",
      "DeliveryPoReport.action:1053334890:2026/12/01",
    ],
    { TESTRITE_ENV_FILE: path.join(tmp, ".env"), TESTRITE_BASE_URL: site.url, TESTRITE_OUTPUT_DIR: path.join(tmp, "output-order-pdf") },
  );
  const out = result.stdout;
  assert.equal(result.status, 0, `偵察失敗：\n${result.stderr}\n${out}`);

  // 只按兩次「查詢」，PDF（openOnlineReport）一次都沒開
  assert.deepEqual(site.posts.slice(postsBefore), [
    "POST /auth/realms/partner/login-actions/authenticate",
    "POST /TLW/KeyClockLogin.action",
    "POST /TLW/PoReport.action",
    "POST /TLW/DeliveryPoReport.action",
  ]);
  assert.deepEqual(site.openedReports, []);
  assert.equal(site.storePos.find((r) => r.po === "1105712675").viewed, "N");

  // 訂貨單：進階查詢、那一張 PO、下單日期前後 15 天
  const [poQuery] = site.poReportQueries.slice(poQueriesBefore);
  assert.equal(poQuery["method:showList"], "查詢");
  assert.equal(poQuery["method:print"], undefined);
  assert.equal(poQuery.isNewForm, "N");
  assert.equal(poQuery.startPoNo, "1105707574");
  assert.equal(poQuery.endPoNo, "1105707574");
  assert.equal(poQuery.dateType, "orderDate");
  assert.equal(poQuery.startDate, "2026/10/09");
  assert.equal(poQuery.endDate, "2026/11/08");
  const [deliveryQuery] = site.deliveryQueries.slice(deliveryBefore);
  assert.equal(deliveryQuery.startDate, "2026/11/16");
  assert.equal(deliveryQuery.endDate, "2026/12/16");

  // 兩頁各一段：那一列的下單日期、列印時間、瀏覽狀態，連結背後的程式（PO 號遮掉）
  const poPart = out.slice(out.indexOf("== 「訂貨單」查一次"), out.indexOf("== 頁面：廠送PO單"));
  assert.match(poPart, /這張 PO 在結果頁的那一列（只讀下面幾欄，連結沒有點）：\n +下單日期：2026\/10\/24、列印時間：2026\/10\/24 16:40:03、瀏覽狀態：Y\n +「訂單編號」連結：點擊：openOnlineReport\('<編號>'\)/);
  assert.match(poPart, /- #rptForm：POST → PoReport!openOnlineReport\.action；target=onLineReport；共 1 個欄位/);
  assert.match(poPart, /▸ openOnlineReport\(\)（在 頁面內第 \d+ 段）\n(?:.*\n)*?.*\| +document\.rptForm\.submit\(\);/);
  assert.match(poPart, /表頭：廠商編號 \/ 訂貨店別 \/ 訂單編號 \/ 下單日期 \/ 預計交貨日 \/ 列印時間 \/ 瀏覽狀態/);
  const deliveryPart = out.slice(out.indexOf("== 「廠送PO單」查一次"));
  assert.match(deliveryPart, /下單日期：2026\/12\/01、列印時間：2026\/12\/01 15:02:11、瀏覽狀態：Y、驗收狀態：待出貨/);
  assert.match(deliveryPart, /- #rptForm：POST → DeliveryPoReport!openOnlineReport\.action；target=onLineReport/);
  assert.doesNotMatch(out, /瀏覽狀態不是 Y/);

  // 放行的只有兩頁的查詢；不能出現 PO 號、店名、帳號
  assert.match(out, /放行的查詢：POST http:\/\/127\.0\.0\.1:\d+\/TLW\/PoReport\.action（送出的欄位名稱：.*startPoNo.*method:showList/);
  assert.doesNotMatch(out, /1105707574|1105712675|1053334890|嘉義店|台北內湖店/);
  assert.doesNotMatch(out, new RegExp(USER));
  assert.match(out, /== 唯讀保護 ==\n沒有擋下任何請求 ✅/);
});

test("偵察 --query：查到還沒開過的單要提醒，查不到要說", { skip, timeout: 180_000 }, async () => {
  const result = await runCli(
    ["recon.mjs", "--pages", "PoReport.action", "--detail", "--query", "PoReport.action:1105712675:2026/12/10"],
    { TESTRITE_ENV_FILE: path.join(tmp, ".env"), TESTRITE_BASE_URL: site.url, TESTRITE_OUTPUT_DIR: path.join(tmp, "output-order-pdf-new") },
  );
  assert.equal(result.status, 0, `偵察失敗：\n${result.stderr}\n${result.stdout}`);
  assert.match(result.stdout, /列印時間：（空白）、瀏覽狀態：N/);
  assert.match(result.stdout, /⚠️ 這張單的瀏覽狀態不是 Y（可能還沒開過），第 2 步不要拿它測試/);
  // 偵察本身不會把它變成已開啟
  assert.equal(site.storePos.find((r) => r.po === "1105712675").viewed, "N");

  const missing = await runCli(
    ["recon.mjs", "--pages", "PoReport.action", "--detail", "--query", "PoReport.action:1105707574:2026/06/01"],
    { TESTRITE_ENV_FILE: path.join(tmp, ".env"), TESTRITE_BASE_URL: site.url, TESTRITE_OUTPUT_DIR: path.join(tmp, "output-order-pdf-missing") },
  );
  assert.equal(missing.status, 0, `偵察失敗：\n${missing.stderr}\n${missing.stdout}`);
  assert.match(missing.stdout, /⚠️ 結果頁找不到這張 PO（下單日期可能不在查詢區間，或特力查不到）/);
  assert.deepEqual(site.openedReports, []);
});

test("偵察 --query：參數檢查（頁面、PO、日期、要搭配 --pages、每頁一次），錯了不登入", { skip, timeout: 60_000 }, async () => {
  const env = { TESTRITE_ENV_FILE: path.join(tmp, ".env"), TESTRITE_BASE_URL: site.url, TESTRITE_OUTPUT_DIR: path.join(tmp, "output-bad-query") };
  const postsBefore = site.posts.length;
  const cases = [
    [["--pages", "PoEdi.action", "--query", "PoEdi.action:1105707574"], /--query 只能查 DeliveryPoReport\.action、PoReport\.action/],
    [["--pages", "PoReport.action", "--query", "PoReport.action:123"], /--query 的 PO 號要是 10 碼數字/],
    [["--pages", "PoReport.action", "--query", "PoReport.action:1105707574:2026/13/01"], /--query 的下單日期要是 YYYY\/MM\/DD 格式/],
    [["--pages", "PoReport.action", "--query", "1105707574"], /--query 要寫成「頁面:PO」或「頁面:PO:下單日期」/],
    [["--pages", "DeliveryPoReport.action", "--query", "PoReport.action:1105707574"], /--query 查 PoReport\.action 時，--pages 也要有 PoReport\.action/],
    [
      ["--pages", "DeliveryPoReport.action", "--query-po", "1053334890", "--query", "DeliveryPoReport.action:1053334890"],
      /DeliveryPoReport\.action 只能查一次/,
    ],
  ];
  for (const [args, message] of cases) {
    const r = await runCli(["recon.mjs", ...args], env);
    assert.equal(r.status, 1, args.join(" "));
    assert.match(r.stderr, message);
  }
  assert.equal(site.posts.length, postsBefore);
});

test("偵察 --query-po：只能搭配廠送PO單，PO 號要 10 碼", { skip, timeout: 60_000 }, async () => {
  const env = { TESTRITE_ENV_FILE: path.join(tmp, ".env"), TESTRITE_BASE_URL: site.url, TESTRITE_OUTPUT_DIR: path.join(tmp, "output-bad") };
  const postsBefore = site.posts.length;
  const wrongPage = await runCli(["recon.mjs", "--pages", "PoAttachmentQuery.action", "--query-po", "1053334890"], env);
  assert.equal(wrongPage.status, 1);
  assert.match(wrongPage.stderr, /--query-po 只能搭配 --pages DeliveryPoReport\.action/);
  const badPo = await runCli(["recon.mjs", "--pages", "DeliveryPoReport.action", "--query-po", "123"], env);
  assert.equal(badPo.status, 1);
  assert.match(badPo.stderr, /--query-po 要是 10 碼 PO 號/);
  const dateOnly = await runCli(["recon.mjs", "--pages", "DeliveryPoReport.action", "--query-date", "2026/10/08"], env);
  assert.equal(dateOnly.status, 1);
  assert.match(dateOnly.stderr, /--query-date 要搭配 --query-po/);
  const badDate = await runCli(["recon.mjs", "--pages", "DeliveryPoReport.action", "--query-po", "1053334924", "--query-date", "2026/13/40"], env);
  assert.equal(badDate.status, 1);
  assert.match(badDate.stderr, /--query-date 要是 YYYY\/MM\/DD 格式的日期/);
  // 參數錯誤時連登入都不做
  assert.equal(site.posts.length, postsBefore);
});

test("登入：金鑰錯誤時丟 LoginError，訊息不含 OTP", { skip, timeout: 60_000 }, async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE || undefined });
  try {
    const page = await browser.newPage();
    const wrong = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
    await assert.rejects(
      login(page, { user: USER, secret: wrong, baseUrl: site.url }, { maxAttempts: 1, readyTimeout: 3_000 }),
      (error) => {
        assert.ok(error instanceof LoginError);
        assert.match(error.message, /Invalid username or password/);
        assert.doesNotMatch(error.message, /\d{6}/);
        return true;
      },
    );
  } finally {
    await browser.close();
  }
});
