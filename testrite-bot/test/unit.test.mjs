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
