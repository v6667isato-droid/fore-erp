// 特力訂單 PDF 第 4 步：未開啟清單 → 點開 → 放進 ERP（模擬特力站和模擬 ERP，不會連到真的特力）
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { startMockSite } from "./mock-site.mjs";
import { startMockErp } from "./mock-erp.mjs";
import { createErpClient } from "../lib/erp.mjs";
import { parseMax, planSync, printedAtToIso, slashDateToIso } from "../lib/order-pdf-sync.mjs";
import { formatSyncReport, listWarnings, runOrderPdfSync } from "../order-pdf-sync.mjs";

const USER = "TLW000000";
const SECRET = "JBSWY3DPEHPK3PXPJBSWY3DP";
const KEY = "test-service-key";
const skip = process.env.SKIP_BROWSER_TESTS === "1";

test("日期、列印時間轉 ISO", () => {
  assert.equal(slashDateToIso("2026/12/10"), "2026-12-10");
  assert.equal(slashDateToIso("2026/1/5"), "2026-01-05");
  assert.equal(slashDateToIso(""), null);
  assert.equal(slashDateToIso("12/10"), null);
  assert.equal(printedAtToIso("2026/10/24 16:40:03"), "2026-10-24T16:40:03+08:00");
  assert.equal(printedAtToIso("2026/10/24 9:05"), "2026-10-24T09:05:00+08:00");
  assert.equal(printedAtToIso(""), null);
  assert.equal(printedAtToIso("（空白）"), null);
});

test("parseMax：預設 3，只收 1～20 的整數", () => {
  assert.equal(parseMax(undefined), 3);
  assert.equal(parseMax("1"), 1);
  assert.equal(parseMax("20"), 20);
  assert.throws(() => parseMax("0"), /1～20/);
  assert.throws(() => parseMax("21"), /1～20/);
  assert.throws(() => parseMax("2.5"), /1～20/);
  assert.throws(() => parseMax("abc"), /1～20/);
});

test("planSync：舊的先處理、分新單和改過的單、同一張 PO 只算一次", () => {
  const lists = [
    { action: "PoReport.action", rows: [{ po: "1105712675", orderDate: "2026/12/10" }, { po: "1105700001", orderDate: "" }] },
    { action: "DeliveryPoReport.action", rows: [{ po: "1053334909", orderDate: "2026/11/20" }, { po: "1105712675", orderDate: "2026/12/10" }] },
  ];
  const items = planSync(lists, new Map([["1105712675", ["ORD-1"]]]), new Map([["1053334909", { version_count: 1 }]]));
  assert.deepEqual(items.map((i) => i.po), ["1053334909", "1105712675", "1105700001"]);
  assert.deepEqual(items.map((i) => i.reason), ["revised", "new", "new"]);
  assert.deepEqual(items.map((i) => i.kind), ["廠送PO單", "訂貨單", "訂貨單"]);
  assert.deepEqual(items[1].erpOrders, ["ORD-1"]);
  assert.deepEqual(items[0].erpOrders, []);
});

test("listWarnings：張數和特力頁面的總數對不上、有好幾頁", () => {
  const rows = [{ po: "1105712675" }];
  assert.deepEqual(listWarnings({ rows, total: 1, pageInfo: { current: 1, pages: 1 } }), []);
  assert.deepEqual(listWarnings({ rows, total: null, pageInfo: null }), []);
  assert.deepEqual(listWarnings({ rows: [], total: 3, pageInfo: { current: 1, pages: 1 } }), ["表格讀到 0 張，但特力頁面寫總數 3（可能有分頁或頁面改版了）"]);
  assert.deepEqual(listWarnings({ rows, total: 1, pageInfo: { current: 1, pages: 2 } }), ["清單有 2 頁，這次只讀了第 1 頁"]);
  assert.deepEqual(listWarnings(null), []);
});

async function withSites({ erpTables = {}, storage = {} } = {}, fn) {
  const site = await startMockSite({ user: USER, secret: SECRET });
  const mockErp = await startMockErp({ key: KEY, tables: erpTables, storage });
  const erp = createErpClient({ url: mockErp.url, key: KEY, retryWaits: [0, 0], onRetry: () => {} });
  try {
    return await fn({ site, mockErp, erp, config: { user: USER, secret: SECRET, baseUrl: site.url } });
  } finally {
    await site.close();
    await mockErp.close();
  }
}

const ERP_ORDERS = [
  { id: "o1", order_number: "ORD-20261210-0001", external_po_number: "1105712675", deleted_at: null },
  { id: "o2", order_number: "ORD-20260831-0441", external_po_number: "1053334890", deleted_at: null },
];

test("演練：只查兩頁的未開啟清單，不點開、不寫 ERP", { skip, timeout: 180_000 }, async () => {
  await withSites({ erpTables: { orders: ERP_ORDERS } }, async ({ site, mockErp, erp, config }) => {
    const postsBefore = site.posts.length;
    const report = await runOrderPdfSync({ config, erp, log: () => {} });
    const out = formatSyncReport(report, { user: USER });

    assert.deepEqual(site.posts.slice(postsBefore), [
      "POST /auth/realms/partner/login-actions/authenticate",
      "POST /TLW/KeyClockLogin.action",
      "POST /TLW/PoReport.action",
      "POST /TLW/DeliveryPoReport.action",
    ]);
    assert.equal(site.poReportQueries.at(-1).isNewForm, "Y");
    assert.equal(site.deliveryQueries.at(-1).isNewForm, "Y");
    assert.deepEqual(site.openedReports, []);
    assert.deepEqual(report.violations, []);

    // 舊的先：1053334909（11/20 廠送PO，ERP 沒訂單）→ 1105712675（12/10 訂貨單）
    assert.deepEqual(report.items.map((i) => [i.po, i.kind, i.reason, i.viewed]), [
      ["1053334909", "廠送PO單", "new", "N"],
      ["1105712675", "訂貨單", "new", "N"],
    ]);
    assert.match(out, /演練：只查詢，不點開、不寫 ERP/);
    // 結果表格包在大的版面表格裡（真實網站就是這樣，裡面還有標題、script、總數）：要讀到裡面那個表格，欄位名稱不能混進表格外的文字
    assert.match(out, /== 訂貨單：未開啟訂單（含修改之訂單）==\n共 1 張（特力頁面：總數 1，1 \/ 1 頁）\n表格欄位：廠商編號、訂貨店別、訂單編號、下單日期、預計交貨日、列印時間、瀏覽狀態\n/);
    assert.doesNotMatch(out, /表格欄位：[^\n]*(訂貨單查詢|廠送PO單查詢|總數)|⚠️ 表格讀到/);
    assert.match(out, /1053334909（廠送PO單，新單）1B08 HOLA 高雄左營店，下單 2026\/11\/20/);
    assert.match(out, /ERP 訂單：⚠️ 還沒有通路訂貨單號是這張 PO 的訂單/);
    assert.match(out, /ERP 訂單：ORD-20261210-0001/);
    assert.match(out, /會做：點開抓 PDF（點開後特力會標成已開啟）/);
    assert.match(out, /演練完成：未開啟 2 張，真的抓會點開 2 張/);
    assert.match(out, /沒有擋下任何請求 ✅/);
    // 特力上還是未開啟；ERP 只有讀
    assert.equal(site.storePos.find((r) => r.po === "1105712675").viewed, "N");
    assert.equal(site.deliveryPos.find((r) => r.po === "1053334909").viewed, "N");
    assert.ok(mockErp.requests.every((r) => r.method === "GET"));
    assert.equal(mockErp.db.testrite_order_pdfs.length, 0);
  });
});

test("演練：兩頁都沒有未開啟的單（真實網站的空白結果：只有表頭和「總數： 0」）", { skip, timeout: 180_000 }, async () => {
  await withSites({ erpTables: { orders: ERP_ORDERS } }, async ({ site, mockErp, erp, config }) => {
    for (const r of [...site.storePos, ...site.deliveryPos]) r.viewed = "Y";
    const report = await runOrderPdfSync({ config, erp, log: () => {} });
    const out = formatSyncReport(report, { user: USER });
    assert.deepEqual(report.items, []);
    assert.deepEqual(site.openedReports, []);
    assert.match(out, /== 訂貨單：未開啟訂單（含修改之訂單）==\n共 0 張（特力頁面：總數 0，1 \/ 1 頁）\n/);
    assert.match(out, /== 廠送PO單：未開啟訂單（含修改之訂單）==\n共 0 張（特力頁面：總數 0，1 \/ 1 頁）\n/);
    assert.match(out, /演練完成：未開啟 0 張，真的抓會點開 0 張/);
    assert.ok(report.pages.every((p) => listWarnings(p.list).length === 0));
    assert.equal(mockErp.requests.length, 0, "清單是空的就不用查 ERP");
  });
});

test("--max 只點開最舊的那張：放進 ERP、記下特力的欄位、點開後不在未開啟清單", { skip, timeout: 180_000 }, async () => {
  await withSites({ erpTables: { orders: ERP_ORDERS } }, async ({ site, mockErp, erp, config }) => {
    const now = new Date("2026-12-24T08:00:00Z");
    const report = await runOrderPdfSync({ config, erp, fetch: true, max: 1, log: () => {}, wait: { idle: 3_000 }, now });
    const out = formatSyncReport(report, { user: USER });

    assert.deepEqual(report.violations, []);
    assert.deepEqual(site.openedReports.map((r) => [r.action, r.poNo]), [["DeliveryPoReport!openOnlineReport.action", "1053334909"]]);
    const [row] = mockErp.db.testrite_order_pdfs;
    assert.equal(mockErp.db.testrite_order_pdfs.length, 1);
    assert.equal(row.po_number, "1053334909");
    assert.equal(row.kind, "廠送PO單");
    assert.equal(row.version_count, 1);
    assert.equal(row.page_count, 2);
    assert.equal(row.testrite_order_date, "2026-11-20");
    assert.equal(row.testrite_printed_at, null);
    assert.equal(row.testrite_view_status, "N");
    assert.equal(row.fetched_at, now.toISOString());
    assert.ok(Object.keys(mockErp.storage).some((k) => k.startsWith("testrite-order-pdfs/1053334909/")));

    assert.match(out, /1053334909（廠送PO單，新單）[\s\S]*結果：✅ 已放進 ERP（第 1 版；2 頁/);
    assert.match(out, /點開後：已經不在未開啟清單（特力標成已開啟了）/);
    assert.match(out, /1105712675（訂貨單，新單）[\s\S]*結果：這次不點開（超過 --max 1，下次再抓）/);
    assert.match(out, /完成：點開 1 張，放進 ERP 1 張；未開啟清單還有 1 張這次沒處理/);
    // 沒點開的那張在特力還是未開啟
    assert.equal(site.storePos.find((r) => r.po === "1105712675").viewed, "N");
    assert.equal(site.deliveryPos.find((r) => r.po === "1053334909").viewed, "Y");
  });
});

test("兩頁都抓：改過的單換新版、新單放第 1 版；換頁時重新查清單", { skip, timeout: 180_000 }, async () => {
  const oldPdf = Buffer.from("%PDF-1.4\n% old version\n%%EOF\n");
  const oldSha = crypto.createHash("sha256").update(oldPdf).digest("hex");
  const oldPath = `1105712675/${oldSha.slice(0, 16)}.pdf`;
  const tables = {
    orders: ERP_ORDERS,
    testrite_order_pdfs: [
      { id: "p1", po_number: "1105712675", kind: "訂貨單", storage_path: oldPath, sha256: oldSha, file_size: oldPdf.length, page_count: 1, version_count: 1, fetched_at: "2026-12-20T01:00:00Z" },
    ],
  };
  await withSites({ erpTables: tables, storage: { [`testrite-order-pdfs/${oldPath}`]: oldPdf } }, async ({ site, mockErp, erp, config }) => {
    const report = await runOrderPdfSync({ config, erp, fetch: true, log: () => {}, wait: { idle: 3_000 } });
    const out = formatSyncReport(report, { user: USER });

    assert.deepEqual(report.violations, []);
    assert.deepEqual(site.openedReports.map((r) => r.poNo), ["1053334909", "1105712675"]);
    assert.match(out, /1105712675（訂貨單，改過的單）/);
    assert.match(out, /ERP 的 PDF：已有第 1 版/);
    assert.match(out, /PDF 和 ERP 的不同，已換成第 2 版/);
    const revised = mockErp.db.testrite_order_pdfs.find((r) => r.po_number === "1105712675");
    assert.equal(revised.version_count, 2);
    assert.notEqual(revised.sha256, oldSha);
    assert.equal(mockErp.storage[`testrite-order-pdfs/${oldPath}`], undefined, "舊檔刪掉了");
    assert.equal(mockErp.db.testrite_order_pdfs.length, 2);
    assert.equal(report.items.filter((i) => i.afterListed === false).length, 2);
    assert.match(out, /完成：點開 2 張，放進 ERP 2 張；未開啟清單還有 0 張這次沒處理/);
  });
});
