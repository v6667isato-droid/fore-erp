// 每月對帳：判斷邏輯的單元測試＋對模擬站、模擬 ERP、模擬 Telegram 的整合測試
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readWorkbook } from "../lib/xls.mjs";
import { parsePayBank } from "../lib/pay-bank.mjs";
import {
  addYm,
  buildStatement,
  deductionSummary,
  feeCutoffs,
  feePeriod,
  formatMonthlyTelegram,
  monthlyReceipts,
  statementNotes,
  statementRef,
} from "../lib/monthly.mjs";
import { formatMonthlyReport, runMonthly } from "../monthly.mjs";
import { BANK_FIXTURE, bankRows, workbookBuffer } from "./mock-reports.mjs";
import { startMockErp } from "./mock-erp.mjs";
import { startMockSite } from "./mock-site.mjs";

const remittances = parsePayBank(readWorkbook(workbookBuffer(bankRows(), "biff8"))).remittances;
const byDate = (d) => remittances.find((r) => r.remit_date === d);

const order = (id, po, total, extra = {}) => ({
  id,
  order_number: `ORD-${id}`,
  external_po_number: po,
  payment_status: "未付款",
  channel_total: total,
  deleted_at: null,
  ...extra,
});

/** 訂單狀態查詢的一列（驗收的那幾欄） */
const poRow = (po, receiptNo, date, untaxed, extra = {}) => ({
  po_number: po,
  receipt_no: receiptNo,
  receipt_date: date,
  receipt_amount_untaxed: untaxed,
  is_cancelled: false,
  ...extra,
});

// 規格的交易費：2026/09 −898（兩張 28,515）、2026/10 −449（一張 28,515）
const RECEIPTS = monthlyReceipts([
  poRow("1300000001", "RC1", "2026-09-03", 28_515),
  poRow("1300000002", "RC2", "2026-09-20", 28_515),
  poRow("1300000002", "RC2", "2026-09-20", 28_515), // 同一張驗收單出現兩次只算一次
  poRow("1300000003", "RC3", "2026-10-08", 28_515),
  poRow("1300000004", "RC4", "2026-10-09", 99_999, { is_cancelled: true }), // 已取消的不算
]);

test("每月驗收淨進貨：同一張驗收單只算一次、已取消的不算", () => {
  assert.deepEqual([...RECEIPTS.keys()], ["2026-09", "2026-10"]);
  assert.equal(RECEIPTS.get("2026-09").untaxed, 57_030);
  assert.equal(RECEIPTS.get("2026-10").receipts.length, 1);
  assert.equal(addYm("2025-06", 6), "2025-12");
  assert.equal(addYm("2026-11", 3), "2027-02");
});

test("12/01 匯款：應付、實收、明細、驗算全過，Telegram 和規格的格式一樣", () => {
  const orders = [order("678", "1053334678", 21_540), order("597", "1053334597", 29_941)];
  const b = buildStatement(byDate("2026-12-01"), { orders, receipts: RECEIPTS, coverageFrom: "2025-12" });
  assert.equal(b.external_ref, "testrite:2026-12-01:50134");
  assert.deepEqual([b.statement_month, b.total_amount, b.paid_amount, b.status], ["2026-05-01", 51_481, 50_124, "已收款"]);
  assert.deepEqual(
    b.lines.map((l) => [l.line_type, l.external_ref, l.amount, l.order_id]),
    [
      ["goods", "1053334678", 21_540, "678"],
      ["goods", "1053334597", 29_941, "597"],
      ["platform_fee", "平台交易費:2026-09", -898, null],
      ["platform_fee", "平台交易費:2026-10", -449, null],
      ["remit_fee", null, -10, null],
    ],
  );
  assert.ok(b.checks.every((c) => c.ok === true), JSON.stringify(b.checks, null, 1));
  assert.match(b.checks.find((c) => c.name === "交易費 2026/09").detail, /驗收淨進貨 57,030（2 張）× 1\.5% × 1\.05 ＝ 898/);
  assert.deepEqual(b.paidOrders.map((p) => p.order_id), ["678", "597"]);
  assert.equal(
    formatMonthlyTelegram([b], { range: { from: "2026-11-01", to: "2026-12-05" }, remittanceCount: 1 }),
    "📊 特力月結（12/01 匯款）\n應付 51,481 ｜實收 50,124\n扣款：交易費 −1,347、匯費 −10\n2 張訂單已標記收款 ✅",
  );
  assert.match(statementNotes(b), /^特力電匯單自動對帳：2026-12-01 匯款，電匯單總計 50,134，匯費 10。\n驗算：通過 5 項。$/);
});

test("貨款和 ERP 不同、ERP 找不到、交易費不對 → 異常；已結清的不重標，分批驗收的先不標", () => {
  const orders = [order("597", "1053334597", 30_000), order("678", "1053334678", 21_540, { payment_status: "已結清" })];
  const wrongFees = monthlyReceipts([poRow("1300000001", "RC1", "2026-09-03", 28_515), poRow("1300000003", "RC3", "2026-10-08", 28_515)]);
  const b = buildStatement(byDate("2026-12-01"), { orders, receipts: wrongFees, coverageFrom: "2025-12" });
  assert.equal(b.status, "異常");
  assert.deepEqual(b.problems, [
    "交易費 2026/09 扣 898，照 08/26～09/25 的驗收算應該是 449（淨進貨 28,515）",
    "PO 1053334597 貨款 29,941，ERP 30,000（差 −59）",
  ]);
  // 差 59 元還是算收齊（≥ 98%），標記已結清；本來就已結清的不重標
  assert.deepEqual([b.paidOrders.map((p) => p.po), b.alreadyPaid.map((p) => p.po)], [["1053334597"], ["1053334678"]]);
  assert.match(
    formatMonthlyTelegram([b], { range: {}, remittanceCount: 1 }),
    /1 張訂單已標記收款 ✅\n⚠️ 驗算沒過，對帳單標為「異常」：\n- 交易費 2026\/09 扣 898，照 08\/26～09\/25 的驗收算應該是 449（淨進貨 28,515）\n- PO 1053334597 貨款 29,941，ERP 30,000（差 −59）$/,
  );

  // ERP 沒有這張、分批驗收（只收到一部分）
  const c = buildStatement(byDate("2026-12-01"), { orders: [order("597", "1053334597", 69_480)], receipts: RECEIPTS, coverageFrom: "2025-12" });
  assert.match(c.problems.join("\n"), /PO 1053334678 貨款 21,540，ERP 找不到訂單（到 ERP 通路管理 → Hola → 對帳 手動配對）/);
  assert.deepEqual([c.paidOrders.length, c.partial.map((p) => p.po)], [0, ["1053334597"]]);
  assert.match(c.notes.join("\n"), /PO 1053334597（ORD-597）只收到 29,941／69,480，可能是分批驗收，先不標記已結清/);
  // 之前的匯款已經收過一部分：加起來收齊就標記
  const d = buildStatement(byDate("2026-12-01"), {
    orders: [order("597", "1053334597", 69_480), order("678", "1053334678", 21_540)],
    receipts: RECEIPTS,
    coverageFrom: "2025-12",
    priorGoods: new Map([["1053334597", 39_539]]),
  });
  assert.equal(d.status, "已收款");
  assert.match(d.checks.find((x) => x.name === "貨款 PO 1053334597").detail, /29,941（加上之前收的 39,539），ERP ORD-597 69,480$/);
  assert.deepEqual(d.paidOrders.map((p) => p.po), ["1053334678", "1053334597"]);
});

test("交易費照驗收日期每月 25 日結帳分期，12 月結到月底；對不上時列出前後的驗收並試別的結帳日", () => {
  assert.deepEqual(feePeriod("2026-10"), { from: "2026-09-25", to: "2026-10-25", label: "09/26～10/25" });
  assert.deepEqual(feePeriod("2026-01"), { from: "2025-12-31", to: "2026-01-25", label: "01/01～01/25" });
  assert.deepEqual(feePeriod("2025-12"), { from: "2025-11-25", to: "2025-12-31", label: "11/26～12/31" });
  assert.deepEqual(feePeriod("2026-10", 31), { from: "2026-09-31", to: "2026-10-31", label: "10/01～月底" });

  // 10 月驗收 94,630，交易費只扣 449：10/28、10/29 驗收的算到 11 月
  const orders = [order("678", "1053334678", 21_540), order("597", "1053334597", 29_941)];
  const real = monthlyReceipts([
    poRow("1300000001", "RC1", "2026-09-03", 57_030),
    poRow("1300000003", "RC3", "2026-10-06", 28_515),
    poRow("1300000005", "RC5", "2026-10-28", 45_601),
    poRow("1300000006", "RC6", "2026-10-29", 20_514),
  ]);
  const ok = buildStatement(byDate("2026-12-01"), { orders, receipts: real, coverageFrom: "2025-12" });
  assert.equal(ok.status, "已收款", JSON.stringify(ok.problems));
  assert.match(ok.checks.find((c) => c.name === "交易費 2026/10").detail, /^扣 449；09\/26～10\/25 驗收淨進貨 28,515（1 張）× 1\.5% × 1\.05 ＝ 449$/);
  assert.equal(ok.checks.find((c) => c.name === "交易費 2026/10").receipts, undefined);

  // 10/20 多一張驗收 → 應該扣 1,490 卻只扣 449
  const receipts = monthlyReceipts([...real.values()].flatMap((m) => m.receipts).map((r) => poRow(r.po, r.receipt_no, r.date, r.untaxed)).concat(poRow("1300000007", "RC7", "2026-10-20", 66_115)));
  assert.deepEqual(feeCutoffs(receipts, "2026-10", 449), [6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
  assert.deepEqual(feeCutoffs(receipts, "2026-10", 5_000), []);
  const b = buildStatement(byDate("2026-12-01"), { orders, receipts, coverageFrom: "2025-12" });
  assert.deepEqual(b.problems, ["交易費 2026/10 扣 449，照 09/26～10/25 的驗收算應該是 1,490（淨進貨 94,630）"]);
  const text = formatMonthlyReport(
    { range: { from: "2026-11-01", to: "2026-12-05" }, remittances: 1, created: [{ ...b, saved: "dry_run" }], skipped: [], orders, po: null, telegram: { status: "none" }, notes: [] },
    { dryRun: true },
  );
  assert.match(
    text,
    new RegExp(
      [
        "❌ 交易費 2026/10：扣 449；09/26～10/25 驗收淨進貨 94,630（2 張）× 1\\.5% × 1\\.05 ＝ 1,490",
        " {6}· 驗收 2026/09/03｜PO 1300000001｜未稅 57,030",
        " {6}✓ 驗收 2026/10/06｜PO 1300000003｜未稅 28,515",
        " {6}✓ 驗收 2026/10/20｜PO 1300000007｜未稅 66,115",
        " {6}· 驗收 2026/10/28｜PO 1300000005｜未稅 45,601",
        " {6}· 驗收 2026/10/29｜PO 1300000006｜未稅 20,514",
        " {6}改成每月 N 日結帳（上個月 N 日之後～這個月 N 日，12 月到月底），N ＝ 6、7、.*、19 就對得上\\n",
      ].join("\\n"),
    ),
  );
  // 交易費驗算通過的月份不列驗收
  assert.doesNotMatch(text, /交易費 2026\/09：.*\n {6}/);
});

test("8/3 匯款：設定費從交易費拆出來；查不到那麼久的驗收就不驗算交易費", () => {
  const b = buildStatement(byDate("2026-08-03"), { orders: [], receipts: new Map(), coverageFrom: "2026-02" });
  const fees = b.lines.filter((l) => l.line_type !== "goods").map((l) => [l.line_type, l.external_ref, l.amount]);
  assert.deepEqual(fees, [
    ["platform_fee", "平台交易費:2026-01", -323],
    ["setup_fee", "平台交易費:2026-01", -3_150],
    ["platform_fee", "平台交易費:2026-06", -323],
    ["platform_fee", "平台交易費:2026-05", -323],
    ["platform_fee", "平台交易費:2025-12", -5_207],
    ["setup_fee", "平台交易費:2025-11", -263],
    ["platform_fee", "平台交易費:2026-03", -449],
    ["remit_fee", null, -10],
  ]);
  assert.equal(b.paid_amount, 388_538);
  assert.equal(deductionSummary(b.deductions), "交易費 −6,625、設定費 −3,413、匯費 −10");
  assert.equal(b.checks.find((c) => c.name === "應付 − 扣款 − 匯費 ＝ 實收").ok, true);
  assert.match(b.checks.find((c) => c.name === "交易費 2026/01").detail, /沒有驗算（訂單狀態只查到 2026\/02 以後的驗收）/);
  // 2026/03 以後在範圍內，但沒有驗收資料 → 應該是 0，扣了 449 → 不對
  assert.equal(b.checks.find((c) => c.name === "交易費 2026/03").ok, false);
  // 8 張貨款 ERP 都沒有
  assert.equal(b.problems.filter((p) => /ERP 找不到訂單/.test(p)).length, 8);

  // 照實際的驗收日期：貨款都在 ERP 上線前驗收（不核對、不算異常），交易費照 25 日結帳、12 月到月底全部對得上
  const r = byDate("2026-08-03");
  const early = { ...r, lines: r.lines.map((l) => (l.line_type === "goods" ? { ...l, receipt_date: "2025-12-27" } : l)) };
  const actual = monthlyReceipts([
    ["2025-12-25", 66_115], ["2025-12-27", 66_115], ["2025-12-27", 66_115], ["2025-12-27", 20_514], ["2025-12-27", 45_601], ["2025-12-29", 66_115],
    ["2026-01-16", 20_514], ["2026-02-27", 28_515], ["2026-05-18", 20_514], ["2026-06-10", 20_514], ["2026-06-29", 28_515],
  ].map(([d, untaxed], i) => poRow(`14000000${String(i).padStart(2, "0")}`, `RC${i}`, d, untaxed)));
  const c = buildStatement(early, { orders: [], receipts: actual, coverageFrom: "2025-06" });
  assert.equal(c.status, "已收款", JSON.stringify(c.problems));
  assert.deepEqual(
    c.checks.filter((x) => x.name.startsWith("交易費")).map((x) => [x.name, x.ok]),
    [["交易費 2026/01", true], ["交易費 2026/06", true], ["交易費 2026/05", true], ["交易費 2025/12", true], ["交易費 2026/03", true]],
  );
  assert.match(c.checks.find((x) => x.name === "交易費 2025/12").detail, /11\/26～12\/31 驗收淨進貨 330,575（6 張）/);
  assert.match(c.checks.find((x) => x.name === "交易費 2026/03").detail, /02\/26～03\/25 驗收淨進貨 28,515（1 張）/);
  assert.match(c.checks.find((x) => x.name === "貨款 PO 1053334520").detail, /2025\/12\/27 驗收，在 ERP 上線前，ERP 沒有這張訂單，不核對/);
  assert.match(c.notes.join("\n"), /8 張 PO 在 ERP 上線（2026\/03\/16）前驗收，ERP 沒有訂單，貨款不核對：1053334520、/);
  assert.equal(c.paidOrders.length, 0);
});

test("到貨率扣款、營業稅、扣款退回、看不懂的行", () => {
  const remittance = {
    remit_date: "2027-02-28",
    total: 21_540 - 13_223 - 661 + 13_223 + 661 + 5,
    lines: [
      { line_type: "goods", po: "1053334678", amount: 21_540, ym: "2026-10" },
      { line_type: "delivery_penalty", invoice_no: "GS00000001", description: "202638W P02 未達交貨率扣款", amount: -13_223 },
      { line_type: "delivery_penalty", invoice_no: "GS00000001", description: "營業稅(扣款)", amount: -661 },
      { line_type: "delivery_penalty", invoice_no: "GS00000009", description: "202638W P02 未達交貨率扣款", amount: 13_223 },
      { line_type: "delivery_penalty", invoice_no: "GS00000009", description: "營業稅(扣款)", amount: 661 },
      { line_type: "other", invoice_no: null, description: "其他調整", amount: 5 },
    ],
  };
  const penaltyPos = new Map([["GS00000001:202638W P02", "1105679726"]]);
  const orders = [order("678", "1053334678", 21_540), order("P", "1105679726", 69_421)];
  const b = buildStatement(remittance, { orders, receipts: new Map(), coverageFrom: "2025-12", penaltyPos });
  assert.deepEqual(
    b.lines.filter((l) => l.line_type !== "goods").map((l) => [l.line_type, l.external_ref, l.amount, l.order_id]),
    [
      ["delivery_penalty", "GS00000001:202638W P02", -13_223, "P"],
      ["delivery_penalty", "GS00000001:202638W P02", -661, "P"],
      ["penalty_refund", "GS00000009:202638W P02", 13_223, null],
      ["penalty_refund", "GS00000009:202638W P02", 661, null],
      ["adjustment", null, 5, null],
      ["remit_fee", null, -10, null],
    ],
  );
  assert.match(b.lines[1].description, /^202638W P02 未達交貨率扣款｜PO 1105679726$/);
  assert.equal(b.status, "已收款");
  assert.match(b.notes.join("\n"), /看不懂的明細：其他調整 5，先記成「其他」/);
  assert.equal(deductionSummary(b.deductions), "到貨率扣款 −13,884、扣款退回 +13,884、其他 +5、匯費 −10");
});

/** runMonthly 用的假 ERP：只記錄寫入 */
function fakeErp(tables) {
  const writes = [];
  const match = (row, query) =>
    Object.entries(query).every(([k, v]) => {
      if (["select", "order", "limit", "offset"].includes(k)) return true;
      if (v.startsWith("eq.")) return String(row[k]) === v.slice(3);
      if (v.startsWith("like.")) return String(row[k] ?? "").startsWith(v.slice(5).replace("*", ""));
      if (v.startsWith("in.(")) return v.includes(`"${row[k]}"`);
      throw new Error(`不支援 ${v}`);
    });
  const selectAll = async (table, query) => (tables[table] || []).filter((r) => match(r, query));
  return {
    writes,
    selectAll,
    selectIn: async (table, column, values, query = {}) => (tables[table] || []).filter((r) => values.includes(r[column]) && match(r, query)),
    insert: async (table, rows) => {
      writes.push(["insert", table, rows]);
      const out = rows.map((r, i) => ({ id: `${table}-${(tables[table] || []).length + i}`, ...r }));
      (tables[table] ||= []).push(...out);
      return out;
    },
    update: async (table, query, patch) => {
      writes.push(["update", table, patch]);
      const rows = (tables[table] || []).filter((r) => match(r, query));
      for (const r of rows) Object.assign(r, patch);
      return rows;
    },
    remove: async () => [],
  };
}

const HOLA = "ch-hola";
function erpTables() {
  return {
    channels: [{ id: HOLA, name: "Hola" }, { id: "ch-other", name: "謝木木工作室" }],
    customers: [{ id: "cu-hola", channel_id: HOLA }, { id: "cu-other", channel_id: "ch-other" }],
    orders: [
      { id: "o-678", order_number: "ORD-678", customer_id: "cu-hola", status: "已出貨", payment_status: "未付款", deleted_at: null, external_po_number: "1053334678" },
      { id: "o-597", order_number: "ORD-597", customer_id: "cu-hola", status: "已出貨", payment_status: "未付款", deleted_at: null, external_po_number: "1053334597" },
      { id: "o-other", order_number: "ORD-OTHER", customer_id: "cu-other", status: "已出貨", payment_status: "未付款", deleted_at: null, external_po_number: "1053334678" },
    ],
    order_items: [
      { id: "i1", order_id: "o-678", custom_name: "邊櫃", quantity: 1, channel_unit_price: 21_540, line_order: 0 },
      { id: "i2", order_id: "o-597", custom_name: "層架", quantity: 1, channel_unit_price: 29_941, line_order: 0 },
      { id: "i3", order_id: "o-other", custom_name: "椅子", quantity: 1, channel_unit_price: 10_000, line_order: 0 },
    ],
    product_variants: [],
    product_series: [],
    testrite_alerts: [],
    // 謝木木的對帳單：不能被讀成特力的，也不能被動到
    channel_statements: [{ id: "st-other", channel_id: "ch-other", statement_month: "2026-10-01", status: "已收款", total_amount: 350_925, external_ref: null }],
    channel_statement_lines: [{ id: "ln-other", statement_id: "st-other", line_type: "order", order_id: "o-other", amount: 10_000, external_ref: null }],
  };
}

test("runMonthly：只有新的匯款才查訂單狀態、建立對帳單；同一次跑兩筆匯款會累計貨款", async () => {
  const tables = erpTables();
  const erp = fakeErp(tables);
  const messages = [];
  let poCalls = 0;
  const testrite = {
    bank: async () => ({ remittances: [byDate("2026-12-01"), byDate("2026-10-01")], notes: [], file: "bank.xls" }),
    poStatus: async (months) => {
      poCalls++;
      assert.equal(months, 18);
      return { from: "2025-06-12", to: "2026-12-12", rows: [poRow("1300000001", "RC1", "2026-09-03", 28_515)] };
    },
  };
  const telegram = { send: async (text) => messages.push(text) };
  const range = { from: "2026-08-01", to: "2026-12-05" };

  const first = await runMonthly({ testrite, erp, telegram, range });
  assert.equal(poCalls, 1);
  assert.deepEqual(first.created.map((b) => [b.remit_date, b.saved]), [["2026-10-01", "created"], ["2026-12-01", "created"]]);
  assert.equal(first.po.coverageFrom, "2025-12");
  const hola = tables.channel_statements.filter((s) => s.channel_id === HOLA);
  assert.deepEqual(hola.map((s) => s.external_ref), ["testrite:2026-10-01:19907", "testrite:2026-12-01:50134"]);
  assert.equal(tables.orders.find((o) => o.id === "o-other").payment_status, "未付款", "不能動到謝木木的訂單");
  assert.deepEqual(tables.orders.filter((o) => o.customer_id === "cu-hola").map((o) => o.payment_status), ["已結清", "已結清"]);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /📊 特力月結（10\/01 匯款）[\s\S]*\n\n📊 特力月結（12\/01 匯款）/);

  // 再跑一次：都建立過了，不查訂單狀態、不寫入、不推播
  const writes = erp.writes.length;
  const second = await runMonthly({ testrite, erp, telegram, range });
  assert.equal(poCalls, 1);
  assert.equal(second.created.length, 0);
  assert.equal(second.skipped.length, 2);
  assert.equal(erp.writes.length, writes);
  assert.equal(second.telegram.status, "none");
  assert.equal(messages.length, 1);
});

test("runMonthly：電匯單整段沒有匯款也推一則提醒；試跑不寫入", async () => {
  const erp = fakeErp(erpTables());
  const testrite = { bank: async () => ({ remittances: [], notes: [], file: "bank.xls" }), poStatus: async () => assert.fail("沒有匯款不用查訂單狀態") };
  const report = await runMonthly({ testrite, erp, telegram: null, dryRun: true, range: { from: "2026-11-01", to: "2026-12-05" } });
  assert.equal(report.telegram.status, "dry_run");
  assert.equal(report.telegram.text, "📊 特力月結（11/01～12/05）\n電匯對帳單這段期間沒有匯款，請確認特力是否延後付款");
  assert.equal(erp.writes.length, 0);
  assert.equal(statementRef({ remit_date: "2026-12-01", total: 50_134 }), "testrite:2026-12-01:50134");
});

// ---- 整合測試：模擬特力站＋模擬 ERP，跑 monthly.mjs ----
const BOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const USER = "TLW000000";
const SECRET = "JBSWY3DPEHPK3PXPJBSWY3DP";
const skip = process.env.SKIP_BROWSER_TESTS === "1";

/** 模擬站訂單狀態查詢的一列（只有交易費驗算用到的驗收資料） */
const siteRow = (po, orderDate, receiptNo, receiptDate, untaxed) => ({
  po,
  store: "嘉義店",
  orderDate,
  receiptNo,
  receiptDate,
  status: "已入帳",
  statusDate: receiptDate,
  untaxed,
  invoiceNo: "",
  invoiceDate: "",
  taxed: "",
  tax: "",
  batch: "",
  cancelled: false,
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

test("每月對帳（模擬站＋模擬 ERP）：試跑不寫入、正式跑建立對帳單並推播、重跑不重複", { skip, timeout: 300_000 }, async () => {
  const site = await startMockSite({
    user: USER,
    secret: SECRET,
    bankRowsData: bankRows([BANK_FIXTURE[2]]),
    orders: [
      siteRow("1300000001", "2026/06/01", "RC1", "2026/09/03", "28,515"),
      siteRow("1300000002", "2026/06/02", "RC2", "2026/09/20", "28,515"),
      siteRow("1300000003", "2026/07/01", "RC3", "2026/10/08", "28,515"),
    ],
  });
  const erp = await startMockErp({ tables: erpTables() });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "testrite-monthly-"));
  fs.writeFileSync(
    path.join(tmp, ".env"),
    [`TLW_USER=${USER}`, `TLW_TOTP_SECRET=${SECRET}`, `SUPABASE_URL=${erp.url}`, `SUPABASE_SERVICE_ROLE_KEY=${erp.key}`, `TELEGRAM_BOT_TOKEN=${erp.token}`, "TELEGRAM_CHAT_ID=555", ""].join("\n"),
    { mode: 0o600 },
  );
  const run = (args = []) =>
    runCli(["monthly.mjs", "--from", "2026-11-01", "--to", "2026-12-05", ...args], {
      TESTRITE_ENV_FILE: path.join(tmp, ".env"),
      TESTRITE_BASE_URL: site.url,
      TESTRITE_OUTPUT_DIR: path.join(tmp, "output"),
      TELEGRAM_API_BASE: erp.url,
    });
  try {
    // 1. 試跑
    const dry = await run(["--dry-run"]);
    assert.equal(dry.status, 0, `${dry.stderr}\n${dry.stdout}`);
    assert.ok(erp.requests.every((r) => r.method === "GET"), "試跑不能有寫入");
    assert.equal(erp.telegram.messages.length, 0);
    assert.match(dry.stdout, /匯款 1 筆（新的 1 筆、之前建立過 0 筆）/);
    assert.match(dry.stdout, /狀態「已收款」｜試跑，沒有寫入/);
    assert.match(dry.stdout, /✅ 交易費 2026\/09：扣 898；08\/26～09\/25 驗收淨進貨 57,030（2 張）× 1\.5% × 1\.05 ＝ 898/);
    assert.match(dry.stdout, /標記已結清：ORD-678（PO 1053334678）、ORD-597（PO 1053334597）（試跑，沒有寫入）/);
    assert.match(dry.stdout, /試跑，沒有送出。會送出的內容：\n {2}📊 特力月結（12\/01 匯款）/);
    assert.match(dry.stdout, /唯讀保護：沒有擋下任何請求 ✅/);
    assert.equal(site.deleted.length, 0, "不能碰我的報表的刪除");

    // 2. 正式跑
    const real = await run();
    assert.equal(real.status, 0, `${real.stderr}\n${real.stdout}`);
    const st = erp.db.channel_statements.filter((s) => s.channel_id === HOLA);
    assert.equal(st.length, 1);
    assert.deepEqual(
      [st[0].statement_month, st[0].status, st[0].total_amount, st[0].paid_amount, st[0].paid_date, st[0].external_ref],
      ["2026-05-01", "已收款", 51_481, 50_124, "2026-12-01", "testrite:2026-12-01:50134"],
    );
    const lines = erp.db.channel_statement_lines.filter((l) => l.statement_id === st[0].id);
    assert.deepEqual(lines.map((l) => [l.line_type, l.amount, l.order_id]), [
      ["goods", 21_540, "o-678"],
      ["goods", 29_941, "o-597"],
      ["platform_fee", -898, null],
      ["platform_fee", -449, null],
      ["remit_fee", -10, null],
    ]);
    assert.deepEqual(erp.db.orders.map((o) => [o.id, o.payment_status]), [["o-678", "已結清"], ["o-597", "已結清"], ["o-other", "未付款"]]);
    assert.equal(erp.db.channel_statements.find((s) => s.id === "st-other").status, "已收款", "謝木木的對帳單不動");
    assert.deepEqual(erp.telegram.messages.map((m) => m.text), [
      "📊 特力月結（12/01 匯款）\n應付 51,481 ｜實收 50,124\n扣款：交易費 −1,347、匯費 −10\n2 張訂單已標記收款 ✅",
    ]);
    const json = fs.readdirSync(path.join(tmp, "output")).find((f) => /^monthly-.*\.json$/.test(f));
    assert.equal(fs.statSync(path.join(tmp, "output", json)).mode & 0o777, 0o600);

    // 3. 重跑：不重複建立、不推播
    const again = await run();
    assert.equal(again.status, 0, `${again.stderr}\n${again.stdout}`);
    assert.match(again.stdout, /2026-12-01 匯款（電匯單總計 50,134）之前已經建立過，這次略過/);
    assert.equal(erp.db.channel_statements.filter((s) => s.channel_id === HOLA).length, 1);
    assert.equal(erp.telegram.messages.length, 1);
  } finally {
    await site.close();
    await erp.close();
  }
});
