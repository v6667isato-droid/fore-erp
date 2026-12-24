// 簽收單上傳到特力（第 4 步）：判斷規則、唯讀保護的額外檢查、總開關，以及對模擬站的演練和上傳。
// 瀏覽器測試需要 Chromium（設 SKIP_BROWSER_TESTS=1 可略過）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { startMockSite } from "./mock-site.mjs";
import { startMockErp } from "./mock-erp.mjs";
import { createErpClient } from "../lib/erp.mjs";
import { installReadOnlyGuard } from "../lib/guard.mjs";
import { login } from "../lib/session.mjs";
import { DELIVERY_PO_QUERY_DENY, DELIVERY_PO_QUERY_POST, DO_PO_PROCESS_POST, FILE_UPLOAD_POST } from "../lib/delivery-po.mjs";
import { getUploadSwitch } from "../lib/env.mjs";
import { MAX_ATTEMPTS, decideAction, isPending, loadReceiptCandidates, recordOutcome } from "../lib/receipts.mjs";
import { sniffImageType } from "../lib/receipt-image.mjs";
import { parseUploadResponse } from "../lib/upload-receipt.mjs";
import { formatReport, formatTelegram, parseOptions, runUploadReceipts, searchWindows, uploadChecks } from "../upload-receipts.mjs";

const BOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const USER = "TLW000000";
const SECRET = "JBSWY3DPEHPK3PXPJBSWY3DP";
const KEY = "test-service-key";
const TODAY = { y: 2026, m: 12, d: 20 };
const skip = process.env.SKIP_BROWSER_TESTS === "1";

// ---- 測試資料 ----

/** 小 jpg（只要檔頭對就好，不用真的解碼） */
const smallJpg = (bytes = 200 * 1024) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(bytes - 4)]);

/** 雜訊 png（壓不太小，用來測縮圖） */
function noisePng(w, h) {
  const row = w * 3 + 1;
  const raw = Buffer.alloc(row * h);
  for (let y = 0; y < h; y += 1) crypto.randomFillSync(raw, y * row + 1, w * 3);
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(Buffer.concat([Buffer.from(type), data])));
    return Buffer.concat([len, Buffer.from(type), data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** ERP：Hola 通路、幾張有 PO 的訂單，每張一份簽收單 */
function erpData(receipts) {
  const tables = {
    channels: [{ id: "ch-hola", name: "Hola" }, { id: "ch-other", name: "謝木木" }],
    customers: [{ id: "cu-hola", channel_id: "ch-hola" }, { id: "cu-other", channel_id: "ch-other" }],
    orders: [],
    order_delivery_receipts: [],
  };
  const storage = {};
  receipts.forEach((r, i) => {
    const orderId = `o${i + 1}`;
    tables.orders.push({
      id: orderId,
      order_number: `ORD-2026120${i + 1}-000${i + 1}`,
      external_po_number: r.po,
      customer_id: r.customer || "cu-hola",
      deleted_at: r.orderDeleted ? "2026-12-01T00:00:00Z" : null,
    });
    const storagePath = `${orderId}/r${i + 1}.${r.ext || "jpg"}`;
    tables.order_delivery_receipts.push({
      id: `r${i + 1}`,
      order_id: orderId,
      storage_path: storagePath,
      file_name: `客戶簽收${i + 1}.jpg`,
      mime_type: r.mime || "image/jpeg",
      file_size: r.file.length,
      created_at: `2026-12-1${i}T03:00:00Z`,
      deleted_at: null,
      testrite_upload_status: r.status ?? null,
      testrite_uploaded_at: null,
      testrite_attempts: r.attempts ?? 0,
      testrite_last_error: null,
    });
    storage[`delivery-receipts/${storagePath}`] = r.file;
  });
  return { tables, storage };
}

/** 開模擬特力站＋模擬 ERP，跑一次（同一個程序裡，不開子程序） */
async function runAgainstMocks(receipts, options, siteOptions = {}) {
  const site = await startMockSite({ user: USER, secret: SECRET, ...siteOptions });
  const { tables, storage } = erpData(receipts);
  const erpMock = await startMockErp({ tables, storage, key: KEY });
  try {
    const erp = createErpClient({ url: erpMock.url, key: KEY, retryWaits: [0, 0], onRetry: () => {} });
    const opts = { ...parseOptions(options), user: USER };
    const report = await runUploadReceipts({
      config: { user: USER, secret: SECRET, baseUrl: site.url },
      erp,
      options: opts,
      today: TODAY,
      log: () => {},
    });
    return { report, out: formatReport(report), site, db: erpMock.db };
  } finally {
    await site.close();
    await erpMock.close();
  }
}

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

// ---- 純函式 ----

test("parseOptions：PO、--max、--months、--order-date、--replace 的檢查", () => {
  assert.deepEqual(parseOptions({}), { po: "", max: 5, months: 12, orderDate: "", replace: false, upload: false });
  assert.throws(() => parseOptions({ po: "12345" }), /10 碼/);
  assert.throws(() => parseOptions({ max: "0" }), /--max/);
  assert.throws(() => parseOptions({ months: "30" }), /--months/);
  assert.throws(() => parseOptions({ "order-date": "2026/10/08" }), /要搭配 --po/);
  assert.throws(() => parseOptions({ po: "1053334890", "order-date": "2026/13/01" }), /YYYY\/MM\/DD/);
  assert.throws(() => parseOptions({ replace: true }), /--replace 只能搭配 --po/);
  assert.equal(parseOptions({ po: "1053334890", replace: true, upload: true }).replace, true);
});

test("searchWindows：從今天往回每 2 個月一段，最早那段截到 months 個月前；指定下單日期只查那一天", () => {
  assert.deepEqual(searchWindows(TODAY, 12), [
    { startDate: "2026/10/20", endDate: "2026/12/20" },
    { startDate: "2026/08/19", endDate: "2026/10/19" },
    { startDate: "2026/06/18", endDate: "2026/08/18" },
    { startDate: "2026/04/17", endDate: "2026/06/17" },
    { startDate: "2026/02/16", endDate: "2026/04/16" },
    { startDate: "2025/12/20", endDate: "2026/02/15" },
  ]);
  assert.deepEqual(searchWindows(TODAY, 1), [{ startDate: "2026/11/20", endDate: "2026/12/20" }]);
  assert.deepEqual(searchWindows(TODAY, 12, "2026/10/08"), [{ startDate: "2026/10/08", endDate: "2026/10/08" }]);
});

test("decideAction：待出貨沒檔要傳、已有檔不重傳（--replace 才傳）、已驗收不用傳、退件和沒按鈕要人工", () => {
  const row = { index: 1, po: "1053334890", status: "待出貨", hasFile: false, canUpload: true };
  assert.equal(decideAction(row).action, "upload");
  assert.equal(decideAction({ ...row, status: "" }).action, "upload");
  assert.equal(decideAction({ ...row, status: "待驗收", hasFile: true }).action, "done");
  assert.match(decideAction({ ...row, status: "待驗收", hasFile: true }).reason, /已經有簽收單.*沒有重傳/);
  assert.equal(decideAction({ ...row, status: "待驗收", hasFile: true }, { replace: true }).action, "upload");
  assert.equal(decideAction({ ...row, status: "已驗收", hasFile: true, canUpload: false }, { replace: true }).action, "done");
  assert.equal(decideAction({ ...row, status: "退件" }).action, "manual");
  assert.equal(decideAction({ ...row, status: "已取消" }).action, "manual");
  assert.equal(decideAction({ ...row, canUpload: false }).action, "manual");
});

test("isPending：沒處理、待上傳、失敗不到上限的才要傳", () => {
  assert.equal(isPending({ testrite_upload_status: null }), true);
  assert.equal(isPending({ testrite_upload_status: "待上傳" }), true);
  assert.equal(isPending({ testrite_upload_status: "已上傳" }), false);
  assert.equal(isPending({ testrite_upload_status: "失敗", testrite_attempts: MAX_ATTEMPTS - 1 }), true);
  assert.equal(isPending({ testrite_upload_status: "失敗", testrite_attempts: MAX_ATTEMPTS }), false);
});

test("uploadChecks：沒在上傳時一律擋；上傳只准送到現在這列、「上傳附件」只准送這張 PO", () => {
  let target = null;
  const [file, process] = uploadChecks(() => target);
  const upload = (q) => ({ method: "POST", url: new URL(`https://x/TLW/fileUpload.action?${q}`), body: null });
  assert.match(file.check(upload("attachmentType=specstatusfile&seq=1")), /沒有要上傳/);
  assert.match(process.check({ body: "poNo=1053334890&attachDesc=&attachId=a" }), /沒有要上傳/);
  target = { po: "1053334890", index: 2 };
  assert.equal(file.check(upload("attachmentType=specstatusfile&seq=2&savePrefixName=&maxSize=1024")), null);
  assert.match(file.check(upload("attachmentType=specstatusfile&seq=1")), /第 1 列.*第 2 列/);
  assert.match(file.check(upload("attachmentType=other&seq=2")), /不是簽收單/);
  assert.equal(file.check({ url: new URL("https://x/TLW/fileUpload.action"), body: "GetUploadedPercentage=Yes&seq=2" }), null);
  assert.equal(process.check({ body: "poNo=1053334890&attachDesc=&attachId=a" }), null);
  assert.match(process.check({ body: "poNo=1053334909&attachDesc=&attachId=a" }), /不是現在處理的這張/);
  target = null;
  assert.match(file.check({ url: new URL("https://x/TLW/fileUpload.action"), body: "GetUploadedPercentage=Yes&seq=2" }), /沒有在上傳/);
});

test("總開關：預設關；=1 才開；.env 寫 0 是緊急停止，執行時打開也沒用", () => {
  assert.equal(getUploadSwitch({}, {}).enabled, false);
  assert.match(getUploadSwitch({}, {}).reason, /總開關沒開/);
  assert.equal(getUploadSwitch({ TESTRITE_UPLOAD_ENABLED: "1" }, {}).enabled, true);
  assert.equal(getUploadSwitch({}, { TESTRITE_UPLOAD_ENABLED: "1" }).enabled, true);
  assert.equal(getUploadSwitch({ TESTRITE_UPLOAD_ENABLED: "yes" }, {}).enabled, false);
  const stop = getUploadSwitch({ TESTRITE_UPLOAD_ENABLED: "0" }, { TESTRITE_UPLOAD_ENABLED: "1" });
  assert.equal(stop.enabled, false);
  assert.match(stop.reason, /緊急停止/);
});

test("sniffImageType 和 parseUploadResponse", () => {
  assert.equal(sniffImageType(smallJpg(10)), "image/jpeg");
  assert.equal(sniffImageType(noisePng(2, 2)), "image/png");
  assert.equal(sniffImageType(Buffer.from("%PDF-1.4 x")), "application/pdf");
  assert.equal(sniffImageType(Buffer.from("\0\0\0\x18ftypheic....", "latin1")), "image/heic");
  assert.equal(sniffImageType(Buffer.from("hello")), null);
  assert.deepEqual(parseUploadResponse("<ROOT><MSG>ERRORS</MSG><ERROR>檔案格式錯誤</ERROR></ROOT>").error, "檔案格式錯誤");
  assert.equal(parseUploadResponse("<ROOT><ORIGINNAME>a.jpg</ORIGINNAME><RENAMETO>1.jpg</RENAMETO></ROOT>").renameTo, "1.jpg");
});

test("loadReceiptCandidates：只取 Hola、沒刪除、有 PO、每張訂單最新一份，失敗到上限就不再傳", async () => {
  const { tables, storage } = erpData([
    { po: "1053334890", file: smallJpg(10) },
    { po: "1053334909", file: smallJpg(10), status: "已上傳" },
    { po: "1053334924", file: smallJpg(10), status: "失敗", attempts: MAX_ATTEMPTS },
    { po: "1053334965", file: smallJpg(10), customer: "cu-other" },
    { po: "1105712675", file: smallJpg(10), orderDeleted: true },
    { po: "", file: smallJpg(10) },
  ]);
  // 1053334890 再多一份比較新的簽收單：只取新的
  tables.order_delivery_receipts.push({ ...tables.order_delivery_receipts[0], id: "r-new", created_at: "2026-12-19T00:00:00Z" });
  // 刪除的簽收單不算
  tables.order_delivery_receipts.push({ ...tables.order_delivery_receipts[0], id: "r-del", created_at: "2026-12-20T00:00:00Z", deleted_at: "2026-12-20T01:00:00Z" });
  const mock = await startMockErp({ tables, storage, key: KEY });
  try {
    const erp = createErpClient({ url: mock.url, key: KEY, retryWaits: [0, 0], onRetry: () => {} });
    const all = await loadReceiptCandidates(erp);
    assert.deepEqual(all.map((c) => [c.po, c.receipt.id]), [["1053334890", "r-new"]]);
    // 指定 PO：不管狀態都回傳
    const one = await loadReceiptCandidates(erp, { po: "1053334909" });
    assert.deepEqual(one.map((c) => c.receipt.testrite_upload_status), ["已上傳"]);
    assert.deepEqual(await loadReceiptCandidates(erp, { po: "1053334965" }), []);
    // 下載檔案
    assert.equal((await erp.download("delivery-receipts", all[0].receipt.storage_path)).length, 10);
    await assert.rejects(erp.download("delivery-receipts", "nope/x.jpg"), /HTTP 404/);
    // 記錄結果
    const receipt = all[0].receipt;
    await recordOutcome(erp, receipt, { kind: "failed", error: "測試失敗" }, { now: new Date("2026-12-20T02:00:00Z") });
    let row = mock.db.order_delivery_receipts.find((r) => r.id === "r-new");
    assert.deepEqual([row.testrite_upload_status, row.testrite_attempts, row.testrite_last_error], ["失敗", 1, "測試失敗"]);
    await recordOutcome(erp, { ...receipt, testrite_attempts: 1 }, { kind: "uploaded" }, { now: new Date("2026-12-20T02:00:00Z") });
    row = mock.db.order_delivery_receipts.find((r) => r.id === "r-new");
    assert.deepEqual([row.testrite_upload_status, row.testrite_attempts, row.testrite_last_error, row.testrite_uploaded_at], ["已上傳", 2, null, "2026-12-20T02:00:00.000Z"]);
  } finally {
    await mock.close();
  }
});

test("formatTelegram：每張一行", () => {
  const report = {
    items: [
      { po: "1053334890", order: { order_number: "ORD-1" }, result: { kind: "uploaded", icon: "✅", text: "已上傳，特力驗收狀態「待驗收」" } },
      { po: "1053330000", order: { order_number: "ORD-2" }, result: { kind: "failed", icon: "❌", error: "查不到" } },
    ],
    violations: [],
    stopped: "",
  };
  const text = formatTelegram(report, { now: new Date("2026-12-20T02:00:00Z") });
  assert.match(text, /^📎 特力簽收單上傳（12\/20 10:00）/);
  assert.match(text, /1053334890（ORD-1）✅ 已上傳，特力驗收狀態「待驗收」/);
  assert.match(text, /1053330000（ORD-2）❌ 失敗：查不到/);
});

// ---- 命令列：總開關 ----

test("命令列：加 --upload 但總開關沒開（或緊急停止）就不登入、直接結束", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "testrite-upload-"));
  const envFile = path.join(tmp, ".env");
  const base = `TLW_USER=${USER}\nTLW_TOTP_SECRET=${SECRET}\nSUPABASE_URL=http://127.0.0.1:9\nSUPABASE_SERVICE_ROLE_KEY=${KEY}\nTESTRITE_BASE_URL=http://127.0.0.1:9\n`;
  fs.writeFileSync(envFile, base, { mode: 0o600 });
  const env = { TESTRITE_ENV_FILE: envFile, TESTRITE_UPLOAD_ENABLED: "" };
  const off = await runCli(["upload-receipts.mjs", "--upload", "--po", "1053334890"], env);
  assert.equal(off.status, 1);
  assert.match(off.stderr, /總開關沒開.*不加 --upload 可以跑演練/);
  fs.writeFileSync(envFile, `${base}TESTRITE_UPLOAD_ENABLED=0\n`, { mode: 0o600 });
  const stop = await runCli(["upload-receipts.mjs", "--upload", "--po", "1053334890"], { ...env, TESTRITE_UPLOAD_ENABLED: "1" });
  assert.equal(stop.status, 1);
  assert.match(stop.stderr, /緊急停止/);
  const bad = await runCli(["upload-receipts.mjs", "--replace"], env);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /--replace 只能搭配 --po/);
});

// ---- 對模擬站 ----

const SCENARIO = [
  { po: "1053334890", file: smallJpg() }, // 待出貨、沒檔 → 要傳
  { po: "1053334909", file: smallJpg() }, // 待驗收、已有檔 → 不重傳
  { po: "1053334924", file: smallJpg() }, // 已驗收 → 不用傳
  { po: "1053330000", file: smallJpg() }, // 廠送PO單查不到
];

test("演練：查特力、判斷要不要傳，不選檔、不按上傳、不寫 ERP", { skip, timeout: 180_000 }, async () => {
  const { report, out, site, db } = await runAgainstMocks(SCENARIO, { max: "10" });
  assert.match(out, /特力簽收單上傳（演練：不寫入特力、不寫 ERP、不推 Telegram）/);
  assert.match(out, /ERP 要上傳的簽收單：4 張/);
  assert.match(out, /特力查詢的下單日期：2025\/12\/20 ～ 2026\/12\/20（每 2 個月查一次，最多 6 次，找到就停）/);
  assert.match(out, /▸ 1053334890（ORD-20261201-0001）\n.*\n {2}圖片：jpg 200K，不用壓縮\n {2}特力查詢：下單日期 2026\/10\/20 ～ 2026\/12\/20 找到（第 1／6 段）\n {2}特力：第 1 列，驗收狀態「待出貨」，特力上還沒有簽收單\n {2}判斷：特力驗收狀態「待出貨」，還沒有簽收單\n {2}演練：第 1 列的上傳欄位和「上傳附件」按鈕都找到了；沒有選檔、沒有按「上傳附件」\n {2}結果：🧪 演練：真的上傳時會傳這張/);
  assert.match(out, /▸ 1053334909[\s\S]*?結果：☑️ 特力上已經有簽收單（驗收狀態「待驗收」），沒有重傳/);
  // 下單日期 2026/10/08：第 2 段才找到（一次查 12 個月的話特力會回空的）
  assert.match(out, /▸ 1053334924[\s\S]*?特力查詢：下單日期 2026\/08\/19 ～ 2026\/10\/19 找到（第 2／6 段）[\s\S]*?結果：☑️ 特力已驗收，不用上傳/);
  assert.match(out, /▸ 1053330000[\s\S]*?結果：❌ 失敗：特力「廠送PO單」查不到這張 PO（下單日期 2025\/12\/20 ～ 2026\/12\/20，每 2 個月查一次，共 6 次）.*頁面提示：查無資料/);
  // 每段都在 2 個月內
  for (const q of site.deliveryQueries) assert.ok(q.startDate >= "2025/12/20" && q.endDate <= "2026/12/20");
  // 正式上傳前核對用：上傳限制和 setUploadFileId 原始碼
  assert.match(out, /上傳大小限制欄位 maxSize：1024（單位 KB/);
  assert.match(out, /setUploadFileId\(\)（上傳完成後設定這列的檔案編號.*\n {2}\| function setUploadFileId\(seq, fileId\) \{\n {2}\| +document\.getElementById\("attachId" \+ seq\)\.value = fileId;/);
  assert.match(out, /沒有擋下任何請求 ✅/);
  assert.equal(report.violations.length, 0);
  // 特力只收到查詢；ERP 沒被改
  assert.deepEqual(site.uploads, []);
  assert.deepEqual(site.processed, []);
  assert.ok(site.posts.every((p) => /authenticate|KeyClockLogin|\/TLW\/DeliveryPoReport\.action$/.test(p)), site.posts.join("\n"));
  assert.ok(db.order_delivery_receipts.every((r) => r.testrite_upload_status === null && r.testrite_attempts === 0));
  // 沒印出 ERP 的原始檔名（可能有客戶名字）
  assert.doesNotMatch(out, /客戶簽收/);
});

test("正式上傳：傳檔、按上傳附件、重新查詢確認，結果寫回 ERP；大張 png 先壓到 1000K 內", { skip, timeout: 240_000 }, async () => {
  const receipts = [{ ...SCENARIO[0], file: noisePng(1400, 1400), mime: "image/png", ext: "png" }, ...SCENARIO.slice(1)];
  assert.ok(receipts[0].file.length > 1024 * 1024, "測試用的 png 要超過 1M");
  const { report, out, site, db } = await runAgainstMocks(receipts, { max: "10", upload: true });
  assert.match(out, /特力簽收單上傳（正式上傳）/);
  assert.match(out, /▸ 1053334890[\s\S]*?圖片：png \d+K 1400×1400 → jpg \d+K \d+×\d+（品質 0\.\d+）/);
  assert.match(
    out,
    /上傳：特力收到檔案 1053334890\.jpg，存成 17963\d{8}\.jpg\n {2}上傳附件：特力回應成功（doPoProcessStatus=Y），狀態更新時間 2026\/12\/20 10:11:00\n {2}確認：重新查詢，驗收狀態「待驗收」，有簽收單，狀態更新時間 2026\/12\/20 10:11:00 ✅\n {2}結果：✅ 已上傳，特力驗收狀態「待驗收」\n {2}ERP：已記錄「已上傳」/,
  );
  assert.match(out, /▸ 1053334909[\s\S]*?結果：☑️ 特力上已經有簽收單[\s\S]*?ERP：已記錄「已上傳」/);
  assert.match(out, /▸ 1053330000[\s\S]*?結果：❌ 失敗：[\s\S]*?ERP：已記錄「失敗」/);
  assert.match(out, /沒有擋下任何請求 ✅/);
  assert.match(out, /放行的請求：POST .*\/TLW\/fileUpload\.action/);
  assert.match(out, /放行的請求：POST .*\/TLW\/DeliveryPoReport!doPoProcess\.action（送出欄位：poNo, attachDesc, attachId）/);
  assert.equal(report.violations.length, 0);

  // 特力：只收到一個檔（第 1 列、簽收單類型、jpg、1000K 以內）和一次「上傳附件」
  assert.equal(site.uploads.length, 1);
  const [upload] = site.uploads;
  assert.deepEqual([upload.seq, upload.attachmentType, upload.savePrefixName, upload.name, upload.head], ["1", "specstatusfile", "", "1053334890.jpg", "ffd8ff"]);
  assert.ok(upload.size <= 1000 * 1024, `檔案 ${upload.size} bytes 太大`);
  assert.deepEqual(site.processed.map((p) => [p.poNo, p.attachId]), [["1053334890", upload.target]]);
  assert.equal(site.deliveryPos.find((r) => r.po === "1053334890").status, "待驗收");
  // 沒按過更新日期、刪除、列印
  assert.ok(!site.posts.some((p) => /doPoUpdateDate|doDelete|print|filedownload|openOnlineReport/i.test(p)), site.posts.join("\n"));

  // ERP
  const byPo = (po) => db.order_delivery_receipts.find((r) => db.orders.find((o) => o.id === r.order_id).external_po_number === po);
  const uploaded = byPo("1053334890");
  assert.equal(uploaded.testrite_upload_status, "已上傳");
  assert.equal(uploaded.testrite_attempts, 1);
  assert.equal(uploaded.testrite_last_error, null);
  assert.ok(uploaded.testrite_uploaded_at);
  const existing = byPo("1053334909");
  assert.deepEqual([existing.testrite_upload_status, existing.testrite_attempts, existing.testrite_uploaded_at], ["已上傳", 0, null]);
  assert.match(existing.testrite_last_error, /特力上已經有簽收單/);
  const accepted = byPo("1053334924");
  assert.equal(accepted.testrite_upload_status, "已上傳");
  const missing = byPo("1053330000");
  assert.deepEqual([missing.testrite_upload_status, missing.testrite_attempts], ["失敗", 1]);
  assert.match(missing.testrite_last_error, /查不到這張 PO/);
});

test("正式上傳 --replace：特力上已有簽收單也重傳，用原本的檔案編號取代", { skip, timeout: 180_000 }, async () => {
  const { report, out, site, db } = await runAgainstMocks([SCENARIO[1]], { po: "1053334909", upload: true, replace: true });
  assert.match(out, /特力：第 1 列，驗收狀態「待驗收」，特力上已經有簽收單，狀態更新時間 2026\/12\/18 11:20:05/);
  assert.match(out, /判斷：特力上已經有簽收單（驗收狀態「待驗收」），依 --replace 重傳取代/);
  // 重傳同一張照片：用狀態更新時間分辨是不是剛傳的
  assert.match(out, /上傳：特力收到檔案 1053334909\.jpg，存成 88001\n/);
  assert.match(out, /確認：重新查詢，驗收狀態「待驗收」，有簽收單，狀態更新時間 2026\/12\/18 11:20:05 → 2026\/12\/20 10:11:00（變了，是剛剛傳的） ✅/);
  assert.match(out, /結果：✅ 已上傳/);
  assert.equal(report.violations.length, 0);
  assert.deepEqual(site.uploads.map((u) => [u.seq, u.savePrefixName]), [["1", "88001"]]);
  assert.deepEqual(site.processed.map((p) => p.poNo), ["1053334909"]);
  assert.equal(db.order_delivery_receipts[0].testrite_upload_status, "已上傳");
});

test("正式上傳：「上傳附件」被特力拒絕（驗收狀態已變動）就記失敗，後面的先不處理", { skip, timeout: 180_000 }, async () => {
  const receipts = [SCENARIO[0], { po: "1053334909", file: smallJpg() }];
  const { report, out, site, db } = await runAgainstMocks(receipts, { max: "10", upload: true }, { processFails: true });
  assert.match(out, /▸ 1053334890[\s\S]*?結果：❌ 失敗：按「上傳附件」後跳出訊息：「驗收狀態已變動，請重新確認!」/);
  assert.match(out, /▸ 1053334909[\s\S]*?結果：⏸️ 沒有處理：上一張上傳失敗，這次先停下來，確認原因再繼續/);
  assert.equal(report.violations.length, 0);
  assert.equal(site.processed.length, 1);
  const [first, second] = db.order_delivery_receipts;
  assert.deepEqual([first.testrite_upload_status, first.testrite_attempts], ["失敗", 1]);
  assert.match(first.testrite_last_error, /驗收狀態已變動/);
  assert.deepEqual([second.testrite_upload_status, second.testrite_attempts], [null, 0]);
});

test("唯讀保護（上傳模式）：送錯 PO、送錯列、沒在上傳時送檔、更新日期，都在送到特力之前擋下", { skip, timeout: 120_000 }, async () => {
  const site = await startMockSite({ user: USER, secret: SECRET });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE || undefined });
  try {
    const context = await browser.newContext();
    let target = null;
    // 和 upload-receipts.mjs 正式上傳時一樣的設定
    const guard = await installReadOnlyGuard(context, [DELIVERY_PO_QUERY_POST, FILE_UPLOAD_POST, DO_PO_PROCESS_POST], {
      denyRules: [{ path: DELIVERY_PO_QUERY_POST, body: DELIVERY_PO_QUERY_DENY }],
      checks: uploadChecks(() => target),
    });
    const page = await context.newPage();
    await login(page, { user: USER, secret: SECRET, baseUrl: site.url });
    await page.goto(`${site.url}/TLW/DeliveryPoReport.action`);
    const post = (url, body) =>
      page.evaluate(
        ([u, b]) => fetch(u, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: b }).then(() => "sent", () => "blocked"),
        [url, body],
      );
    const before = site.posts.length;
    assert.equal(await post("/TLW/fileUpload.action?attachmentType=specstatusfile&seq=1", ""), "blocked");
    assert.equal(await post("/TLW/DeliveryPoReport!doPoProcess.action", "poNo=1053334890&attachId=x"), "blocked");
    target = { po: "1053334890", index: 1 };
    assert.equal(await post("/TLW/fileUpload.action?attachmentType=specstatusfile&seq=2", ""), "blocked");
    assert.equal(await post("/TLW/DeliveryPoReport!doPoProcess.action", "poNo=1053334909&attachId=x"), "blocked");
    assert.equal(await post("/TLW/DeliveryPoReport!doPoUpdateDate.action", "poNo=1053334890&expShipDate=2026/12/31"), "blocked");
    assert.equal(await post("/TLW/DeliveryPoReport.action", "method:print=列印"), "blocked");
    assert.equal(site.posts.length, before, "被擋下的請求不該送到伺服器");
    const reasons = guard.violations.map((v) => v.replace(/^POST http:\/\/127\.0\.0\.1:\d+/, "POST "));
    assert.equal(reasons.length, 6);
    assert.match(reasons[0], /fileUpload\.action（現在沒有要上傳，卻要送檔案）/);
    assert.match(reasons[1], /doPoProcess\.action（現在沒有要上傳，卻按了「上傳附件」）/);
    assert.match(reasons[2], /fileUpload\.action（要上傳到第 2 列，現在處理的是第 1 列）/);
    assert.match(reasons[3], /doPoProcess\.action（「上傳附件」送出的 PO 不是現在處理的這張）/);
    assert.equal(reasons[4], "POST /TLW/DeliveryPoReport!doPoUpdateDate.action");
    assert.match(reasons[5], /DeliveryPoReport\.action（送出內容像刪除／取消/);
  } finally {
    await browser.close();
    await site.close();
  }
});
