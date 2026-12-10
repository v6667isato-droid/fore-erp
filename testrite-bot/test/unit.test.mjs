// 單元測試：TOTP、.env 解析、遮蔽工具。執行：npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { freshOtp, generateOtp, normalizeSecret, secondsLeft } from "../lib/totp.mjs";
import { getTestriteConfig, loadEnvFile, parseEnv } from "../lib/env.mjs";
import { redactText, stripUrl } from "../lib/redact.mjs";

test("TOTP 符合 RFC 6238 測試向量", () => {
  // ASCII "12345678901234567890" 的 Base32；T=59 秒 → 94287082（取後 6 位）
  assert.equal(generateOtp("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", 59), "287082");
  assert.equal(generateOtp("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", 1111111109), "081804");
});

test("TOTP 接受 10 bytes 的短金鑰，也接受空格、小寫", () => {
  const otp = generateOtp("jbsw y3dp ehpk 3pxp", 1_700_000_000);
  assert.match(otp, /^\d{6}$/);
  assert.equal(otp, generateOtp("JBSWY3DPEHPK3PXP", 1_700_000_000));
  assert.equal(normalizeSecret(" ab-cd ef== "), "ABCDEF");
});

test("OTP 快過期時會等下一組", async () => {
  let waited = 0;
  const now = () => 29_000; // 這組只剩 1 秒
  await freshOtp("JBSWY3DPEHPK3PXP", { now, wait: async (ms) => (waited = ms) });
  assert.equal(waited, 1_500);
  assert.equal(secondsLeft(29_000), 1);

  waited = 0;
  await freshOtp("JBSWY3DPEHPK3PXP", { now: () => 10_000, wait: async (ms) => (waited = ms) });
  assert.equal(waited, 0);
});

test(".env 解析：註解、引號、等號在值裡", () => {
  const env = parseEnv('# 註解\nTLW_USER=TLW1\n\nTLW_TOTP_SECRET="ab cd"\nURL=https://x/?a=b\r\nBAD\n');
  assert.deepEqual(env, { TLW_USER: "TLW1", TLW_TOTP_SECRET: "ab cd", URL: "https://x/?a=b" });
});

test("設定：缺金鑰會報錯，金鑰會被整理", () => {
  assert.throws(() => getTestriteConfig({ TLW_USER: "TLW1", TLW_TOTP_SECRET: "" }), /TLW_TOTP_SECRET/);
  assert.throws(() => getTestriteConfig({ TLW_TOTP_SECRET: "ABC" }), /TLW_USER/);
  const cfg = getTestriteConfig({ TLW_USER: "TLW1", TLW_TOTP_SECRET: "ab cd" });
  assert.equal(cfg.secret, "ABCD");
  assert.equal(cfg.baseUrl, process.env.TESTRITE_BASE_URL || "https://tpp.testritegroup.com");
});

test("讀 .env：檔案不存在時說明怎麼建立", () => {
  assert.throws(() => loadEnvFile(path.join(os.tmpdir(), "no-such-testrite.env")), /env\.example/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-"));
  const file = path.join(dir, ".env");
  fs.writeFileSync(file, "TLW_USER=TLW1\n", { mode: 0o600 });
  assert.deepEqual(loadEnvFile(file), { TLW_USER: "TLW1" });
});

test("網址遮蔽：去掉 query 和 jsessionid，保留 hash 路由", () => {
  assert.equal(
    stripUrl("https://authgtw03.testritegroup.com/auth/realms/partner/protocol/openid-connect/auth?client_id=csis&state=abc"),
    "https://authgtw03.testritegroup.com/auth/realms/partner/protocol/openid-connect/auth",
  );
  assert.equal(
    stripUrl("https://tpp.testritegroup.com/tppweb/x.action;jsessionid=ABC123?token=1#/portal/tlwhome/PayReport.action?y=2"),
    "https://tpp.testritegroup.com/tppweb/x.action#/portal/tlwhome/PayReport.action",
  );
  assert.equal(stripUrl("#/portal/tlwhome/PayBankReport.action?x=1"), "#/portal/tlwhome/PayBankReport.action");
  assert.equal(stripUrl("about:blank"), "about:");
});

test("文字遮蔽：帳號、金額、token", () => {
  assert.equal(redactText("  歡迎  TLW148547  ", { user: "TLW148547" }), "歡迎 <帳號>");
  assert.equal(redactText("應付 51,481 實收 -13,223.5"), "應付 <金額> 實收 <金額>");
  assert.equal(redactText("token=abcdefghijklmnopqrstuvwxyz0123456789"), "token=<token>");
  // 年份、週次、PO 號這類沒有千分位的數字不遮
  assert.equal(redactText("2026 第 38 週 1105679726"), "2026 第 38 週 1105679726");
});

// ---- 第 2 步：日期工具、唯讀保護、訂單狀態解析 ----
import { addDays, addMonths, assertSafeButton, isoDate, splitRange, taipeiToday } from "../lib/legacy.mjs";
import { LOGIN_POST_RULES, decide, postFieldNames } from "../lib/guard.mjs";
import { PO_STATUS_POST_RULE, mapColumns, normalizeRow, parseAmount, parseDate, rowKey } from "../lib/po-status.mjs";
import { formatSummary } from "../po-status.mjs";

test("日期：台北時間的今天、加減月份取月底、切區間", () => {
  // UTC 12/31 18:00 已經是台北 1/1
  assert.deepEqual(taipeiToday(new Date("2026-12-31T18:00:00Z")), { y: 2027, m: 1, d: 1 });
  assert.deepEqual(addMonths({ y: 2026, m: 3, d: 31 }, -1), { y: 2026, m: 2, d: 28 });
  assert.deepEqual(addMonths({ y: 2026, m: 12, d: 10 }, -12), { y: 2025, m: 12, d: 10 });
  assert.deepEqual(addMonths({ y: 2026, m: 1, d: 15 }, -1), { y: 2025, m: 12, d: 15 });
  assert.equal(isoDate(addDays({ y: 2026, m: 3, d: 1 }, -1)), "2026-02-28");

  const chunks = splitRange({ y: 2025, m: 12, d: 10 }, { y: 2026, m: 12, d: 10 }, 3).map(([a, b]) => `${isoDate(a)}~${isoDate(b)}`);
  assert.deepEqual(chunks, [
    "2025-12-10~2026-03-09",
    "2026-03-10~2026-06-09",
    "2026-06-10~2026-09-09",
    "2026-09-10~2026-12-09",
    "2026-12-10~2026-12-10",
  ]);
});

test("按鈕：送出、列印、修改之類的按鈕一律不准按", () => {
  for (const text of ["列印", "確認刪除選項", "打包下載", "送出", "發票開立", "修改"]) {
    assert.throws(() => assertSafeButton(text), /唯讀規則/);
  }
  for (const text of ["查詢", "全選", "清除", "重新顯示"]) assert.doesNotThrow(() => assertSafeButton(text));
});

test("唯讀保護：只放行登入和這個工作的查詢", () => {
  const rules = [...LOGIN_POST_RULES, PO_STATUS_POST_RULE];
  const tpp = "https://tpp.testritegroup.com";
  assert.equal(decide("GET", `${tpp}/TLW/PayReport.action`, rules), "allow");
  assert.equal(decide("POST", "https://authgtw03.testritegroup.com/auth/realms/partner/login-actions/authenticate?x=1", rules), "allow");
  assert.equal(decide("POST", `${tpp}/TLW/KeyClockLogin.action`, rules), "allow");
  assert.equal(decide("POST", `${tpp}/TLW/InvPoStatusQuery.action`, rules), "allow");
  assert.equal(decide("POST", `${tpp}/TLW/InvPoStatusQuery!query.action`, rules), "allow");
  // 列印、其他頁面的 POST、偽裝成查詢的路徑都要擋
  assert.equal(decide("POST", `${tpp}/TLW/ReportPrint.action`, rules), "block");
  assert.equal(decide("POST", `${tpp}/TLW/InvPoStatusQueryPrint.action`, rules), "block");
  assert.equal(decide("POST", `${tpp}/TLW/InvPoStatusQuery.action/../InvoiceSubmit.action`, rules), "block");
  assert.equal(decide("POST", `${tpp}/TLW/InvPoStatusQuery!print.action`, rules), "block");
  assert.equal(decide("POST", `${tpp}/TLW/InvPoStatusQuery!exportExcel.action`, rules), "block");
  assert.equal(decide("PUT", `${tpp}/TLW/InvPoStatusQuery.action`, LOGIN_POST_RULES), "block");
  // 只記欄位名稱，不記值
  assert.deepEqual(postFieldNames("actionType=query&startDate=2025%2F12%2F10&statusCode_A=true&actionType=x"), ["actionType", "startDate", "statusCode_A"]);
  assert.deepEqual(postFieldNames(null), []);
  // 追蹤碼默默丟掉
  assert.equal(decide("POST", "https://www.google-analytics.com/g/collect", rules), "drop");
});

test("訂單狀態：表頭對應、日期與金額解析", () => {
  const headers = ["訂單編號", "店別", "下單日期", "驗收單號", "驗收日期", "訂單狀態", "狀態日期", "驗收金額(未稅)", "發票號碼", "發票日期", "含稅金額", "備註"];
  const { mapping, unmapped, missing } = mapColumns(headers);
  assert.deepEqual(mapping, [
    "po_number", "store", "order_date", "receipt_no", "receipt_date", "status", "status_date",
    "receipt_amount_untaxed", "invoice_no", "invoice_date", "amount_taxed", null,
  ]);
  assert.deepEqual(unmapped, ["備註"]);
  assert.deepEqual(missing, []);

  assert.equal(parseDate("2026/12/04"), "2026-12-04");
  assert.equal(parseDate("115/1/4"), "2026-01-04");
  assert.equal(parseDate("2026-12-04 10:31"), "2026-12-04");
  assert.equal(parseDate(""), null);
  assert.equal(parseAmount("13,884"), 13884);
  assert.equal(parseAmount("-661"), -661);
  assert.equal(parseAmount(" "), null);
  assert.equal(parseAmount("—"), null);

  const row = normalizeRow(headers, mapping, ["1105712675", "嘉義店", "2026/12/02", "RC1", "2026/12/05", "發票寄送中", "2026/12/07", "28,515", "HY28514853", "2026/12/07", "29,941", "急件"], { isCancelled: false });
  assert.equal(row.po_number, "1105712675");
  assert.equal(row.receipt_amount_untaxed, 28515);
  assert.equal(row.amount_taxed, 29941);
  assert.equal(row.invoice_date, "2026-12-07");
  assert.equal(row.is_cancelled, false);
  assert.deepEqual(row.extra, { 備註: "急件" });
  assert.equal(rowKey(row), "1105712675|RC1|HY28514853|false");
});

test("訂單狀態摘要：列出指定 PO 的狀態和發票號，不印金額", () => {
  const base = { store: "嘉義店", order_date: "2026-12-02", receipt_no: null, receipt_date: null, status_date: null, invoice_date: null, extra: {} };
  const result = {
    from: "2025-12-10",
    to: "2026-12-10",
    dateMethod: "WdatePicker yyyy/MM/dd",
    headers: ["訂單編號", "發票號碼", "含稅金額"],
    mapping: ["po_number", "invoice_no", "amount_taxed"],
    unmapped: [],
    missing: [],
    stats: { active: { raw: 1, pages: 1 }, cancelled: { raw: 1, pages: 1 } },
    notes: [],
    rows: [
      { ...base, po_number: "1105712675", status: "發票寄送中", invoice_no: "HY28514853", receipt_amount_untaxed: 28515, amount_taxed: 29941, is_cancelled: false },
      { ...base, po_number: "1105693708", status: "訂單取消", invoice_no: null, receipt_amount_untaxed: null, amount_taxed: null, is_cancelled: true },
    ],
  };
  const text = formatSummary(result, { poList: ["1105712675", "1105693708", "1999999999"] });
  assert.match(text, /未取消：1 筆（1 頁）｜已取消：1 筆（1 頁）/);
  assert.match(text, /1105712675 {2}未取消 {2}店別 嘉義店 .*狀態「發票寄送中」.*發票 HY28514853/);
  assert.match(text, /1105693708 {2}已取消/);
  assert.match(text, /1999999999 {2}❓ 查不到/);
  assert.doesNotMatch(text, /28515|28,515|29941|29,941/);
});
