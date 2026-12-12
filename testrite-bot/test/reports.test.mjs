// 第 5 步：報表下載與解析（單元測試＋模擬站整合測試）
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { dateInText, readWorkbook, sniffFileType, toAmount } from "../lib/xls.mjs";
import { classifyLine, parsePayBank, verifyAgainstTestData } from "../lib/pay-bank.mjs";
import { parsePayReport } from "../lib/pay-report.mjs";
import { REPORT_DENY_BODY, REPORT_DENY_RULES, REPORT_POST_RULES, clickPrintButton, generateReport, payBankConditions } from "../lib/report.mjs";
import { openLegacyFrame } from "../lib/legacy.mjs";
import { withTestriteSession } from "../lib/session.mjs";
import { decide, decodeBody } from "../lib/guard.mjs";
import { defaultRanges, formatLinks, latestDownload } from "../reports.mjs";
import { linkPenalties, parseWeeklyRate, weekKey, weekOfDate, weekOfRef, weeksBefore } from "../lib/weekly-rate.mjs";
import { parseWeekOption } from "../lib/report.mjs";
import { BANK_FIXTURE, WEEKLY_FIXTURE, bankRows, payRows, weeklyRows, workbookBuffer } from "./mock-reports.mjs";
import { startMockSite } from "./mock-site.mjs";

test("檔案種類看檔頭判斷", () => {
  assert.equal(sniffFileType(workbookBuffer(bankRows(), "biff8")), "xls");
  assert.equal(sniffFileType(workbookBuffer(bankRows(), "xlsx")), "xlsx");
  assert.equal(sniffFileType(Buffer.from("%PDF-1.4")), "pdf");
  assert.equal(sniffFileType(Buffer.from("  <html><table>")), "html");
});

test("金額和日期的文字轉換", () => {
  assert.equal(toAmount({ t: "n", v: -5207 }), -5207);
  assert.equal(toAmount({ t: "s", v: "-5,207", w: "-5,207" }), -5207);
  assert.equal(toAmount({ t: "s", v: "(1,184)", w: "(1,184)" }), -1184);
  assert.equal(toAmount({ t: "s", v: "貨款", w: "貨款" }), null);
  assert.equal(dateInText("匯款日期：2026/08/03"), "2026-08-03");
  assert.equal(dateInText("115/10/01"), "2026-10-01");
});

test("明細行分類", () => {
  assert.equal(classifyLine({ po: "1053334574", description: "貨款" }), "goods");
  assert.equal(classifyLine({ po: null, description: "20251201平台交易費" }), "platform_fee");
  assert.equal(classifyLine({ po: null, description: "202601平台交易費(含設定費3,150)" }), "platform_fee");
  assert.equal(classifyLine({ po: null, description: "202511平台設定費" }), "setup_fee");
  assert.equal(classifyLine({ po: null, description: "202638W 未達交貨率扣款" }), "delivery_penalty");
  assert.equal(classifyLine({ po: null, description: "營業稅(扣款)" }), "delivery_penalty");
  assert.equal(classifyLine({ po: null, description: "匯費" }), "remit_fee");
});

for (const bookType of ["biff8", "xlsx"]) {
  test(`電匯對帳單解析（${bookType}）：三筆匯款都和規格測試資料一致`, () => {
    const parsed = parsePayBank(readWorkbook(workbookBuffer(bankRows(), bookType)));
    assert.deepEqual(parsed.notes, []);
    assert.deepEqual(parsed.remittances.map((m) => [m.remit_date, m.total]), [
      ["2026-08-03", 388_548],
      ["2026-10-01", 19_907],
      ["2026-12-01", 50_134],
    ]);
    const results = verifyAgainstTestData(parsed.remittances);
    for (const r of results) {
      assert.ok(r.found, r.remit_date);
      for (const c of r.checks) assert.ok(c.ok, `${r.remit_date} ${c.name}：應為 ${c.expected}，解析出 ${c.actual}`);
    }
    const aug = parsed.remittances[0];
    assert.equal(aug.lines.filter((l) => l.line_type === "platform_fee").length, 6);
    // 抬頭的日期、時間（數字格子）不能變成明細行
    assert.equal(aug.lines.length, 14);
    const line = aug.lines.find((l) => l.po === "1053334527");
    assert.deepEqual([line.receipt_date, line.invoice_date, line.invoice_no, line.store, line.ym], ["2026-04-30", "2026-05-02", "AB53334527", "1B23 HOLA嘉義店", "2026-05"]);
  });
}

test("電匯對帳單解析：資料不對時，比對會指出哪裡不同", () => {
  const wrong = structuredClone(BANK_FIXTURE);
  wrong[1].fees[1][1] = -1_000; // 10/1 的交易費改掉 → 總計也跟著變
  const parsed = parsePayBank(readWorkbook(workbookBuffer(bankRows(wrong), "xlsx")));
  const oct = verifyAgainstTestData(parsed.remittances).find((r) => r.remit_date === "2026-10-01");
  assert.deepEqual(oct.checks.filter((c) => !c.ok).map((c) => c.name), ["電匯單總計", "扣款各行"]);
});

for (const bookType of ["biff8", "xlsx"]) {
  test(`應付帳款對帳單（${bookType}）：依入帳年月分段，找出到貨率扣款和它的營業稅`, () => {
    const parsed = parsePayReport(readWorkbook(workbookBuffer(payRows(), bookType)));
    assert.deepEqual(parsed.notes, []);
    // 「挑選入帳年月：2026/06月至2027/02」不能蓋掉各段自己的入帳年月
    assert.deepEqual(
      parsed.blocks.map((b) => [b.ym, b.empty, b.expected_remit_date, b.total, b.lines.length]),
      [
        ["2026-06", true, null, null, 0],
        ["2026-07", false, "2026-11-30", 51_481, 2],
        ["2026-10", false, "2027-02-28", 45_998, 4],
        ["2026-11", true, null, null, 0],
      ],
    );
    assert.deepEqual(parsed.blocks[1].lines.map((l) => [l.po, l.receipt_date, l.line_type]), [
      ["1053334678", "2026-06-10", "goods"],
      ["1053334597", "2026-06-29", "goods"],
    ]);
    assert.equal(parsed.penalties.length, 1);
    const [p] = parsed.penalties;
    assert.deepEqual(
      [p.ref, p.refFull, p.amount, p.tax, p.doc_no, p.doc_date, p.ym, p.expected_remit_date, p.po, p.key],
      ["202638W", "202638W P02", -13_223, -661, "GS00000001", "2026-11-01", "2026-10", "2027-02-28", null, "GS00000001:202638W P02"],
    );
  });
}

test("特力週次：網頁選項、日期換週次、往前推、扣款單號", () => {
  assert.deepEqual(parseWeekOption("第38週 2026/09/20~2026/09/26"), { week: 38, from: "2026-09-20", to: "2026-09-26" });
  assert.deepEqual(weekOfDate({ y: 2026, m: 12, d: 12 }), { y: 2026, w: 49 });
  assert.deepEqual(weekOfDate({ y: 2026, m: 1, d: 4 }), { y: 2026, w: 1 });
  assert.deepEqual(weekOfDate({ y: 2026, m: 1, d: 2 }), { y: 2025, w: 52 });
  assert.deepEqual(weeksBefore({ y: 2026, w: 3 }, 9), { y: 2025, w: 46 });
  assert.deepEqual(weekOfRef("202638W"), { y: 2026, w: 38 });
  assert.equal(weekOfRef("GS00000001"), null);
  assert.equal(weekKey("2026 第38週"), "202638");
  assert.equal(weekKey("202638"), "202638");
});

for (const bookType of ["biff8", "xlsx"]) {
  test(`到貨率明細解析（${bookType}）：兩列表頭、週別看週小計、實際扣款金額`, () => {
    const parsed = parseWeeklyRate(readWorkbook(workbookBuffer(weeklyRows(), bookType)));
    assert.deepEqual(parsed.notes, []);
    assert.equal(parsed.rows.length, WEEKLY_FIXTURE.length);
    assert.equal(parsed.header.labels[10], "預計/扣款金額");
    assert.deepEqual(
      parsed.rows.map((x) => [x.week, x.po, x.store, x.due_date, x.receipt_date, x.order_amount, x.rate, x.expected_penalty, x.penalty, x.status, x.penalty_date]),
      [
        ["202638", "1105679726", "1B23 HOLA嘉義店", "2026-09-23", null, 66_115, 0, 13_223, 13_223, "已扣款(FI過帳)", "2026-11-01"],
        ["202640", "1000000040", "1B21 HOLA桃園南崁店", "2026-09-30", "2026-10-20", 28_515, 0, 5_703, 5_703, "已扣款(FI過帳)", "2026-11-15"],
        ["202640", "1000000041", "1B21 HOLA桃園南崁店", "2026-10-01", "2026-10-02", 10_000, 50, 1_000, 1_000, "未扣款", null],
      ],
    );
  });
}

test("到貨率明細：跨年的週別（週次變小就是下一年）、張數對不上寫備註", () => {
  const fixture = [
    [51, "1000000051", "2026/12/01", "1B23 HOLA嘉義店", "2026/12/23", "", 10_000, 0, 0, 2_000, "已扣款(FI過帳)", "2027/02/01"],
    [2, "1000000002", "2026/12/20", "1B23 HOLA嘉義店", "2027/01/12", "", 5_000, 0, 0, 1_000, "已扣款(FI過帳)", "2027/03/01"],
  ];
  const rows = weeklyRows(fixture, { from: "2026年第50週2026/12/13~2026/12/19", to: "2027年第3週2027/01/17~2027/01/23" });
  const parsed = parseWeeklyRate(readWorkbook(workbookBuffer(rows, "xlsx")));
  assert.deepEqual(parsed.rows.map((x) => [x.week, x.po]), [["202651", "1000000051"], ["202702", "1000000002"]]);
  // 第 51 週的張數改成 2
  const i = rows.findIndex((r) => r[0] === "扣款PO張數：");
  const tampered = rows.with(i, [rows[i][0], undefined, { t: "n", v: 2 }]);
  assert.deepEqual(parseWeeklyRate(readWorkbook(workbookBuffer(tampered, "xlsx"))).notes, ["第 51 週扣款 PO 張數寫 2，讀到 1 行"]);
});

test("到貨率扣款對到 PO：同週同金額；金額不同但那週只有一張；有兩張就不猜；同金額再比扣款日期", () => {
  const rows = parseWeeklyRate(readWorkbook(workbookBuffer(weeklyRows(), "xlsx"))).rows;
  const p = (key, ref, amount, tax = null, doc_date = null) => ({ key, ref, refFull: ref, amount, tax, doc_date, description: "未達交貨率扣款" });
  const links = linkPenalties(
    [p("a", "202638W", -13_223, -661), p("b", "202640W", -5_703), p("c", "202640W", -4_000), p("d", "202638W", -13_000), p("e", "202641W", -1)],
    rows,
  );
  assert.deepEqual([links.get("a").po, links.get("a").exact, links.get("a").row.penalty_date], ["1105679726", true, "2026-11-01"]);
  assert.deepEqual([links.get("b").po, links.get("b").exact], ["1000000040", true]);
  assert.deepEqual([links.get("c").po, links.get("c").candidates], [null, ["1000000040", "1000000041"]]);
  assert.deepEqual([links.get("d").po, links.get("d").exact], ["1105679726", false]);
  assert.deepEqual([links.get("e").po, links.get("e").candidates], [null, []]);
  // 同週同金額兩張：沒有折讓日期就不猜，有的話用實際扣款日期挑
  const two = [...rows, { ...rows[0], po: "1999999999", penalty_date: "2026-11-15" }];
  const noDate = linkPenalties([p("a", "202638W", -13_223)], two).get("a");
  assert.deepEqual([noDate.po, noDate.candidates], [null, ["1105679726", "1999999999"]]);
  assert.equal(linkPenalties([p("a", "202638W", -13_223, null, "2026-11-15")], two).get("a").po, "1999999999");
  assert.match(formatLinks([p("a", "202638W", -13_223, -661)], rows), /202638W -13,223：PO 1105679726$/m);
});

test("唯讀保護的報表例外：只放行三個報表頁和我的報表，刪除之類的照樣擋", () => {
  const base = "https://tpp.testritegroup.com";
  const allow = (p) => decide("POST", `${base}${p}`, REPORT_POST_RULES);
  assert.equal(allow("/TLW/PayBankReport.action"), "allow");
  assert.equal(allow("/TLW/PayBankReport!print.action"), "allow");
  assert.equal(allow("/TLW/PayReport!print.action"), "allow");
  assert.equal(allow("/TLW/ReportQueue.action"), "allow");
  assert.equal(allow("/TLW/ReportQueue!download.action"), "allow");
  assert.equal(allow("/TLW/ReportQueue!delete.action"), "block");
  assert.equal(allow("/TLW/PayReport!save.action"), "block");
  assert.equal(allow("/TLW/WeeklyRateReport.action"), "allow");
  assert.equal(allow("/TLW/WeeklyRateReport!save.action"), "block");
  assert.equal(allow("/TLW/SupplierFeeSummaryReport.action"), "block");
  assert.equal(allow("/TLW/InvoiceApply.action"), "block");
});

test("唯讀保護的報表例外：送出內容像刪除的照樣擋", () => {
  const denied = (body) => REPORT_DENY_BODY.test(decodeBody(body));
  assert.ok(denied("method=delete&delIds=3"));
  assert.ok(denied("delIds=3&delIds=4"));
  assert.ok(denied("action=ReportQueue%21delete"));
  assert.ok(denied("btn=%E5%88%AA%E9%99%A4")); // 刪除
  assert.ok(!denied("sortColumn=1&vendorStr=&vendorFlag=&startDate=2026%2F08%2F01&endDate=2026%2F12%2F05&rptFormat=xls"));
  assert.ok(!denied("sortColumn=1&dateType=1&startYear=2026&startMonth=06&endYear=2027&endMonth=02&rptFormat=xls"));
  assert.ok(!denied("deliveryDate=2026%2F01%2F01&model=A"));
});

test("列印按鈕：其他頁面一律不准按", async () => {
  await assert.rejects(clickPrintButton({}, "SupplierFeeSummaryReport.action"), /不允許/);
  await assert.rejects(clickPrintButton({}, "InvPoStatusQuery.action"), /不允許/);
});

test("預設期間：預計匯款日期上個月 1 日～本月 5 日；入帳年月 3 個月前～2 個月後", () => {
  const r = defaultRanges({ y: 2027, m: 1, d: 5 });
  assert.deepEqual(r.bankFrom, { y: 2026, m: 12, d: 1 });
  assert.deepEqual(r.bankTo, { y: 2027, m: 1, d: 5 });
  assert.deepEqual(r.ymFrom, { y: 2026, m: 10, d: 1 });
  assert.deepEqual(r.ymTo, { y: 2027, m: 3, d: 1 });
});

test("--local：不登入，重新解析 output/reports/ 裡最新下載的檔案", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "testrite-local-"));
  const dir = path.join(tmp, "reports");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "bank-20261211-000000.xls"), "舊的");
  fs.writeFileSync(path.join(dir, "bank-20261212-005546.xls"), workbookBuffer(bankRows(), "biff8"));
  fs.writeFileSync(path.join(dir, "bank-20261212-005546.dump.txt"), "傾印");
  fs.writeFileSync(path.join(dir, "pay-20261212-005546.xlsx"), workbookBuffer(payRows(), "xlsx"));
  assert.equal(path.basename(latestDownload(dir, "bank")), "bank-20261212-005546.xls");
  assert.equal(latestDownload(dir, "nothing"), null);
  // 沒有 .env 也能跑（不需要登入資料）
  const { status, stdout, stderr } = await runCli(["reports.mjs", "--verify", "--local"], {
    TESTRITE_OUTPUT_DIR: tmp,
    TESTRITE_ENV_FILE: path.join(tmp, "no-such.env"),
    TESTRITE_BASE_URL: "http://127.0.0.1:9", // 不該連線
  });
  assert.equal(status, 0, `${stderr}\n${stdout}`);
  assert.match(stdout, /沒有登入特力/);
  assert.match(stdout, /✅ 2026-08-03：/);
  assert.match(stdout, /202638W P02/);
  assert.doesNotMatch(stdout, /解析備註/);
  assert.doesNotMatch(stdout, /唯讀保護/);
});

// ---- 整合測試 ----

const BOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const USER = "TLW000000";
const SECRET = "JBSWY3DPEHPK3PXPJBSWY3DP";
const skip = process.env.SKIP_BROWSER_TESTS === "1";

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

async function runReports(siteOptions, args) {
  const site = await startMockSite({ user: USER, secret: SECRET, ...siteOptions });
  try {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "testrite-reports-"));
    fs.writeFileSync(path.join(tmp, ".env"), `TLW_USER=${USER}\nTLW_TOTP_SECRET=${SECRET}\n`, { mode: 0o600 });
    const result = await runCli(["reports.mjs", ...args], {
      TESTRITE_ENV_FILE: path.join(tmp, ".env"),
      TESTRITE_BASE_URL: site.url,
      TESTRITE_OUTPUT_DIR: path.join(tmp, "output"),
    });
    return { ...result, site, dir: path.join(tmp, "output", "reports") };
  } finally {
    await site.close();
  }
}

test("報表下載（模擬站）：列印→我的報表排隊→彈出視窗下載→解析→和測試資料比對", { skip, timeout: 300_000 }, async () => {
  const { status, stdout, stderr, site, dir } = await runReports({}, ["--verify"]);
  assert.equal(status, 0, `${stderr}\n${stdout}`);
  // 查詢條件真的有送出：Excel、日期、入帳年月
  assert.equal(site.printed.length, 2);
  const [bank, pay] = site.printed;
  assert.equal(bank.action, "PayBankReport.action");
  assert.equal(bank.form.rptFormat, "xls");
  assert.equal(bank.form.startDate, "2026/08/01");
  assert.equal(bank.form.endDate, "2026/12/05");
  assert.equal(bank.form.vendorStr, "");
  assert.equal(pay.action, "PayReport.action");
  assert.equal(pay.form.rptFormat, "xls");
  assert.equal(pay.form.dateType, "1");
  assert.deepEqual([pay.form.startYear, pay.form.startMonth, pay.form.endYear, pay.form.endMonth], ["2026", "06", "2027", "02"]);
  // 只有登入和兩次列印的 POST
  assert.deepEqual(
    site.posts.filter((p) => !/authenticate|KeyClockLogin/.test(p)),
    ["POST /TLW/PayBankReport.action", "POST /TLW/PayReport.action"],
  );

  assert.match(stdout, /✅ 2026-08-03：/);
  assert.match(stdout, /✅ 2026-10-01：/);
  assert.match(stdout, /✅ 2026-12-01：/);
  assert.match(stdout, /202638W P02「202638W P02 未達交貨率扣款」-13,223＋營業稅 -661＝-13,884｜折讓號碼 GS00000001（2026-11-01）｜入帳 2026-10｜預計匯款 2027-02-28/);
  assert.match(stdout, /入帳 2026-07｜預計匯款 2026-11-30｜總計 51,481｜貨款 2 行共 51,481/);
  assert.match(stdout, /跳出的訊息：confirm：確定要列印報表？；alert：報表已排入/);
  assert.match(stdout, /唯讀保護：沒有擋下任何請求 ✅/);
  assert.match(stdout, /我的報表：HOLA-銀行電匯對帳單（完成）/);
  assert.deepEqual(site.deleted, []);
  // 進度印在 stderr，每一步都看得到
  for (const step of [/登入完成/, /（1\/2）銀行電匯對帳單：按列印/, /等報表完成（已等 \d+ 秒）：HOLA-銀行電匯對帳單「處理中」/, /（2\/2）應付帳款對帳單：下載完成/]) {
    assert.match(stderr, step);
  }

  const files = fs.readdirSync(dir).sort();
  assert.equal(files.length, 4, files.join(", "));
  assert.ok(files.some((f) => /^bank-.*\.xls$/.test(f)));
  assert.ok(files.some((f) => /^pay-.*\.xlsx$/.test(f)));
  for (const f of files) assert.equal(fs.statSync(path.join(dir, f)).mode & 0o777, 0o600, f);
  const dump = fs.readFileSync(path.join(dir, files.find((f) => /^bank-.*dump/.test(f))), "utf8");
  assert.match(dump, /匯款日期：2026\/08\/03/);
});

test("報表下載（模擬站）：下載是一般連結也接得到", { skip, timeout: 180_000 }, async () => {
  const { status, stdout, stderr } = await runReports({ downloadMode: "link" }, ["--verify", "--only", "bank"]);
  assert.equal(status, 0, `${stderr}\n${stdout}`);
  assert.match(stdout, /✅ 2026-12-01：/);
  assert.doesNotMatch(stdout, /應付帳款對帳單：解析結果/);
});

test("報表下載（模擬站）：我的報表裡的名稱跟頁面標題不同，列印後唯一新增的那份照樣下載", { skip, timeout: 180_000 }, async () => {
  const { status, stdout, stderr } = await runReports({ queueNames: { bank: "PAYBANK_RPT", pay: "PAY_RPT" } }, ["--verify", "--only", "bank"]);
  assert.equal(status, 0, `${stderr}\n${stdout}`);
  assert.match(stdout, /名稱是「PAYBANK_RPT」/);
  assert.match(stdout, /✅ 2026-08-03：/);
});

test("報表下載（模擬站）：按了列印卻沒排進我的報表，提早結束並列出我的報表", { skip, timeout: 120_000 }, async () => {
  const site = await startMockSite({ user: USER, secret: SECRET, printCreatesJob: false });
  try {
    const config = { user: USER, secret: SECRET, baseUrl: site.url };
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "testrite-reports-"));
    const messages = [];
    await withTestriteSession(
      config,
      async ({ page }) => {
        const started = Date.now();
        await assert.rejects(
          generateReport(page, config, "PayBankReport.action", payBankConditions({ y: 2026, m: 8, d: 1 }, { y: 2026, m: 12, d: 5 }), {
            outDir,
            baseName: "bank",
            noRowTimeout: 1_000,
            pollMs: 200,
            progress: (m) => messages.push(m),
          }),
          (error) => {
            assert.match(error.message, /我的報表」都沒有出現新的報表/);
            assert.match(error.details, /我的報表表頭：刪除 \/ 報表名稱 \/ 列印日期時間 \/ 報表說明 \/ 報表格式 \/ 報表內容 \/ 報表狀態 \/ 完成時間/);
            assert.match(error.details, /第 1 列： \/ HOLA-應付帳款對帳單 \/ 2026\/12\/08 11:03:21/);
            return true;
          },
        );
        assert.ok(Date.now() - started < 60_000, "應該提早結束，不要等滿 6 分鐘");
      },
      { allowPosts: REPORT_POST_RULES },
    );
    assert.ok(messages.some((m) => /按列印/.test(m)), messages.join("\n"));
    assert.equal(site.printed.length, 1);
  } finally {
    await site.close();
  }
});

test("報表下載（模擬站）：就算有人按了我的報表的「刪除」，唯讀保護也會擋下", { skip, timeout: 120_000 }, async () => {
  const site = await startMockSite({ user: USER, secret: SECRET });
  try {
    const config = { user: USER, secret: SECRET, baseUrl: site.url };
    let violations = [];
    await withTestriteSession(
      config,
      async ({ page, guard }) => {
        const frame = await openLegacyFrame(page, config, "ReportQueue.action");
        await frame.locator("input[name=delIds]").first().check();
        await frame.evaluate(() => document.getElementById("queueForm").submit());
        await page.waitForTimeout(1_000);
        violations = guard.violations;
      },
      { allowPosts: REPORT_POST_RULES, denyRules: REPORT_DENY_RULES },
    );
    assert.equal(violations.length, 1, violations.join("\n"));
    assert.match(violations[0], /ReportQueue\.action（送出內容像刪除／取消：delIds, method）/);
    assert.deepEqual(site.deleted, []);
  } finally {
    await site.close();
  }
});

test("報表下載（模擬站）：到貨率明細表跨年選週別（年度改了要等週次選單換掉）", { skip, timeout: 180_000 }, async () => {
  const { status, stdout, stderr, site } = await runReports({}, ["--only", "weekly", "--weeks", "2025-50~2026-40"]);
  assert.equal(status, 0, `${stderr}\n${stdout}`);
  assert.equal(site.printed.length, 1);
  const { action, form } = site.printed[0];
  assert.equal(action, "WeeklyRateReport.action");
  assert.deepEqual([form.startYear, form.startWeek, form.endYear, form.endWeek, form.rptFormat], ["2025", "50", "2026", "40", "xls"]);
  assert.match(stdout, /週別 2025 第50週 2025\/12\/14~2025\/12\/20 ～ 2026 第40週 2026\/10\/04~2026\/10\/10/);
  assert.match(stdout, /週 202638｜1B23 HOLA嘉義店 PO 1105679726｜預計交貨 2026-09-23｜驗收 —｜訂單 66,115｜驗收 0｜交貨率 0%｜扣款 13,223｜已扣款\(FI過帳\) 2026-11-01/);
  assert.match(stdout, /唯讀保護：沒有擋下任何請求 ✅/);
});
