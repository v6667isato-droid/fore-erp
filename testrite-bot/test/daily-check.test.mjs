// 每日檢查：判斷邏輯的單元測試＋對模擬站、模擬 ERP、模擬 Telegram 的整合測試
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  KIND,
  describeItems,
  evaluate,
  evaluatePenalties,
  extractPoNumbers,
  formatTelegram,
  planAlerts,
  planPoBackfill,
  shortItemName,
  shortStore,
} from "../lib/daily-check.mjs";
import { createTelegram, splitMessage } from "../lib/telegram.mjs";
import { EXIT_ALREADY_NOTIFIED } from "../lib/schedule.mjs";
import { createErpClient, inList } from "../lib/erp.mjs";
import { addDays, isoDate, taipeiToday } from "../lib/legacy.mjs";
import { runDailyCheck } from "../daily-check.mjs";
import { startMockErp } from "./mock-erp.mjs";
import { startMockSite } from "./mock-site.mjs";

const TODAY = "2026-12-11";
const day = (offset, base = TODAY) => {
  const t = new Date(`${base}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + offset);
  return t.toISOString().slice(0, 10);
};
const row = (po, opts = {}) => ({
  po_number: po,
  store: opts.store ?? "嘉義店",
  order_date: opts.orderDate ?? day(-30),
  receipt_no: opts.receiptNo ?? (opts.receiptDate ? "RC1" : null),
  receipt_date: opts.receiptDate ?? null,
  status: opts.status ?? (opts.receiptDate ? "訂單已驗收" : "訂單未驗收"),
  invoice_no: opts.invoiceNo ?? null,
  is_cancelled: Boolean(opts.cancelled),
});
const order = (po, opts = {}) => ({
  id: opts.id ?? `id-${po}`,
  order_number: opts.orderNumber ?? `ORD-${po}`,
  status: opts.status ?? "生產中",
  shipped_date: opts.shipped ?? null,
  deleted_at: opts.deleted ? "2026-10-01T00:00:00Z" : null,
  internal_notes: opts.notes ?? null,
  external_po_number: po,
  items: opts.items ?? [],
});
const kinds = (findings) => findings.map((f) => `${f.kind}:${f.external_ref}`).sort();

test("從備註擷取 PO 號：各種冒號和空白、去重複、不吃 11 位數", () => {
  assert.deepEqual(extractPoNumbers("訂單編號：1053334905"), ["1053334905"]);
  assert.deepEqual(extractPoNumbers("訂單編號 : 1053334574\n其他"), ["1053334574"]);
  assert.deepEqual(extractPoNumbers("訂單編號:1105679726 訂單編號：1105679726"), ["1105679726"]);
  assert.deepEqual(extractPoNumbers("訂單編號1300983187"), ["1300983187"]);
  assert.deepEqual(extractPoNumbers("訂單編號：10533349051"), []);
  assert.deepEqual(extractPoNumbers("再補訂單編號\n1/29前要安派送達"), []);
  assert.deepEqual(extractPoNumbers(null), []);
  assert.deepEqual(extractPoNumbers("訂單編號：1053334905 訂單編號：1053334906"), ["1053334905", "1053334906"]);
});

test("店名拿掉 HOLA", () => {
  const rows = [row("1000000001", { store: "HOLA嘉義店", orderDate: "2026-12-02" })];
  const { findings } = evaluate({ rows, orders: [], today: TODAY });
  assert.match(findings[0].message, /^嘉義店 PO 1000000001，/);
  assert.equal(shortStore("HOLA 台中大墩店"), "台中大墩店");
  assert.equal(shortStore("1B23 HOLA嘉義店"), "嘉義店");
  assert.equal(shortStore("新莊店"), "新莊店");
});

test("商品名稱精簡", () => {
  assert.equal(shortItemName("CH04 搖椅"), "搖椅");
  assert.equal(shortItemName("SF01 層架 One Half Shelf"), "層架");
  assert.equal(shortItemName("訂製餐桌"), "訂製餐桌");
  assert.equal(describeItems(["CH04 搖椅", "CH04 搖椅"]), "搖椅");
  assert.equal(describeItems(["SF01 層架 One Half Shelf", "CB01 邊櫃", "CH04 搖椅"]), "層架、邊櫃、搖椅");
  assert.equal(describeItems(["A01 甲", "A02 乙", "A03 丙", "A04 丁"]), "甲、乙、丙等 4 項");
});

test("每日 PO 號回填：只有剛好一個、沒被用掉的才填", () => {
  const orders = [
    { id: "1", order_number: "O1", external_po_number: "1053334909", internal_notes: "" },
    { id: "2", order_number: "O2", external_po_number: null, internal_notes: "訂單編號：1105707574" },
    { id: "3", order_number: "O3", external_po_number: null, internal_notes: "再補訂單編號" },
    { id: "4", order_number: "O4", external_po_number: null, internal_notes: "訂單編號：1111111111、訂單編號：2222222222" },
    { id: "5", order_number: "O5", external_po_number: null, internal_notes: "訂單編號：1053334909" },
  ];
  const { updates, skipped } = planPoBackfill(orders);
  assert.deepEqual(updates.map((u) => [u.order.order_number, u.po]), [["O2", "1105707574"]]);
  assert.deepEqual(skipped.map((s) => [s.order.order_number, s.reason]), [
    ["O3", "no_po"],
    ["O4", "multiple_po"],
    ["O5", "duplicate_po"],
  ]);
});

test("A 已出貨未驗收：出貨超過 7 天才算", () => {
  const rows = [row("1000000001"), row("1000000002"), row("1000000003")];
  const orders = [
    order("1000000001", { status: "已出貨", shipped: day(-8), items: ["CH04 搖椅"] }),
    order("1000000002", { status: "已出貨", shipped: day(-7) }),
    order("1000000003", { status: "已出貨", shipped: day(-30), deleted: true }),
  ];
  const { findings } = evaluate({ rows, orders, today: TODAY });
  const a = findings.filter((f) => f.kind === KIND.A);
  assert.equal(a.length, 1);
  assert.equal(a[0].external_ref, "1000000001");
  assert.equal(a[0].order_id, "id-1000000001");
  assert.equal(a[0].message, "嘉義店 PO 1000000001 搖椅，ERP 12/3 出貨，已 8 天未驗收 → 聯絡店家補驗收");
});

test("A：一張 PO 部分驗收、部分未驗收", () => {
  const rows = [row("1000000001", { receiptDate: day(-3), invoiceNo: "AB1" }), row("1000000001")];
  const orders = [order("1000000001", { status: "已出貨", shipped: day(-10) })];
  const { findings } = evaluate({ rows, orders, today: TODAY });
  assert.match(findings.find((f) => f.kind === KIND.A).message, /已 10 天，還有部分未驗收/);
});

test("C 已驗收未開票：驗收超過 3 天、發票空白；同 PO 多次驗收合併", () => {
  const rows = [
    row("1000000001", { store: "台中大墩店", receiptDate: day(-7) }),
    row("1000000001", { store: "台中大墩店", receiptDate: day(-4), receiptNo: "RC2" }),
    row("1000000002", { receiptDate: day(-3) }),
    row("1000000003", { receiptDate: day(-10), invoiceNo: "HY1" }),
  ];
  const orders = ["1000000001", "1000000002", "1000000003"].map((po) => order(po));
  const { findings } = evaluate({ rows, orders, today: TODAY });
  assert.deepEqual(kinds(findings), [`${KIND.C}:1000000001`]);
  assert.equal(findings[0].message, "台中大墩店 PO 1000000001，12/4、12/7 驗收 → 開發票");
  assert.equal(findings[0].detail.receipts.length, 2);
});

test("D 特力有、ERP 沒有：找不到、或只有已刪除的訂單；已取消的不算", () => {
  const rows = [
    row("1000000001", { store: "新莊店", orderDate: "2026-12-02" }),
    row("1000000002"),
    row("1000000003", { cancelled: true, status: "訂單取消" }),
    row("1000000004"),
  ];
  const orders = [order("1000000002", { deleted: true, orderNumber: "ORD-DEL" }), order("1000000004")];
  const { findings } = evaluate({ rows, orders, today: TODAY });
  assert.deepEqual(kinds(findings), [`${KIND.D}:1000000001`, `${KIND.D}:1000000002`]);
  const missing = findings.find((f) => f.external_ref === "1000000001");
  assert.equal(missing.order_id, null);
  assert.equal(missing.message, "新莊店 PO 1000000001，12/2 下單，ERP 找不到 → 到 ERP 建立訂單，「通路訂貨單號」填 1000000001");
  const deleted = findings.find((f) => f.external_ref === "1000000002");
  assert.match(deleted.message, /ERP 的 ORD-DEL 已刪除，特力仍是「訂單未驗收」/);
});

test("F 特力已取消、ERP 還沒出貨", () => {
  const rows = [
    row("1000000001", { cancelled: true, status: "訂單取消" }),
    row("1000000002", { cancelled: true, status: "訂單取消" }),
    row("1000000003", { cancelled: true, status: "訂單取消" }),
  ];
  const orders = [
    order("1000000001", { status: "生產中", orderNumber: "ORD-A" }),
    order("1000000002", { status: "已出貨" }),
    order("1000000003", { status: "排程中", deleted: true }),
  ];
  const { findings } = evaluate({ rows, orders, today: TODAY });
  assert.deepEqual(kinds(findings), [`${KIND.F}:1000000001`]);
  assert.equal(findings[0].message, "嘉義店 PO 1000000001（ORD-A），ERP 仍是「生產中」→ 確認是否停工");
});

test("異常紀錄：新增、等提醒、7 天提醒、手動已處理、自動解除", () => {
  const now = new Date("2026-12-11T00:00:00Z");
  const iso = (days) => new Date(now.getTime() + days * 86_400_000).toISOString();
  const f = (kind, ref) => ({ kind, external_ref: ref, order_id: null, message: `m${ref}`, detail: {} });
  const findings = [
    f(KIND.A, "1"), // 全新
    f(KIND.A, "2"), // 2 天前通知過 → 等提醒
    f(KIND.C, "3"), // 8 天前通知過 → 提醒
    f(KIND.D, "4"), // 手動已處理、昨天還看到 → 不通知
    f(KIND.D, "5"), // 手動已處理、10 天前最後看到 → 當成新的
    f(KIND.C, "6"), // 未解決但還沒通知過（上次推播失敗）→ 通知
  ];
  const alerts = [
    { id: "a2", kind: KIND.A, external_ref: "2", first_seen: iso(-2), last_seen: iso(-1), last_notified: iso(-2), resolved_at: null },
    { id: "a3", kind: KIND.C, external_ref: "3", first_seen: iso(-8), last_seen: iso(-1), last_notified: iso(-8), resolved_at: null },
    { id: "a4", kind: KIND.D, external_ref: "4", first_seen: iso(-5), last_seen: iso(-1), last_notified: iso(-5), resolved_at: iso(-4), resolution: "manual" },
    { id: "a5", kind: KIND.D, external_ref: "5", first_seen: iso(-20), last_seen: iso(-10), last_notified: iso(-20), resolved_at: iso(-15), resolution: "manual" },
    { id: "a6", kind: KIND.C, external_ref: "6", first_seen: iso(-1), last_seen: iso(-1), last_notified: null, resolved_at: null },
    { id: "a7", kind: KIND.A, external_ref: "7", first_seen: iso(-3), last_seen: iso(-1), last_notified: iso(-3), resolved_at: null },
    { id: "a8", kind: "delivery_penalty", external_ref: "8", first_seen: iso(-3), last_seen: iso(-1), last_notified: iso(-3), resolved_at: null },
  ];
  const plan = planAlerts({ findings, evaluatedKinds: [KIND.A, KIND.C, KIND.D, KIND.F], alerts, now });
  assert.deepEqual(plan.inserts.map((x) => x.external_ref), ["1", "5"]);
  assert.deepEqual(plan.notify.map((n) => [n.finding.external_ref, n.alertId, n.reminder]), [
    ["1", null, false],
    ["3", "a3", true],
    ["5", null, false],
    ["6", "a6", false],
  ]);
  assert.deepEqual(plan.waiting.map((w) => w.alertId), ["a2"]);
  assert.deepEqual(plan.suppressed.map((s) => s.alertId), ["a4"]);
  // a7 異常消失 → 自動解除；a8 這次沒檢查（E）→ 不動
  assert.deepEqual(plan.resolves, ["a7"]);
  assert.deepEqual(plan.touches.map((t) => t.id).sort(), ["a2", "a3", "a4", "a6"]);
  assert.deepEqual(Object.keys(plan.touches.find((t) => t.id === "a4").patch), ["last_seen"]);
});

const penalty = (overrides = {}) => ({
  key: "GS00000001:202638W P02",
  ref: "202638W",
  refFull: "202638W P02",
  hasRef: true,
  doc_no: "GS00000001",
  doc_date: "2026-11-01",
  description: "202638W P02 未達交貨率扣款",
  amount: -13_223,
  tax: -661,
  po: null,
  ym: "2026-10",
  expected_remit_date: "2027-02-28",
  row: 74,
  ...overrides,
});

test("E 到貨率扣款：含稅金額、入帳年月、哪天匯款時扣；退回的不通知", () => {
  const { findings, notes } = evaluatePenalties([penalty(), penalty({ key: "GS2:202640W P01", refFull: "202640W P01", amount: 13_223, tax: 661 })]);
  assert.equal(findings.length, 1);
  assert.deepEqual([findings[0].kind, findings[0].external_ref, findings[0].order_id], [KIND.E, "GS00000001:202638W P02", null]);
  assert.equal(
    findings[0].message,
    "202638W P02 -13,884（含稅），入帳 2026/10，2/28 匯款時扣 → 到「每週到貨率暨延誤交貨扣款明細表」看是哪張 PO，8 週內的訂單可申請不扣款",
  );
  assert.equal(findings[0].detail.doc_no, "GS00000001");
  assert.deepEqual(notes, ["到貨率扣款退回：202640W P01 13,223（入帳 2026/10），月對帳時處理"]);
});

test("E 對到 PO：列出店、PO、商品，連到 ERP 訂單；對不到時列候選", () => {
  const orders = [order("1105679726", { id: "o-P", items: ["CH04 搖椅"] })];
  const links = { "GS00000001:202638W P02": { po: "1105679726", exact: true, candidates: [], row: { store: "1B23 HOLA嘉義店" } } };
  const [f] = evaluatePenalties([penalty()], { links, orders }).findings;
  assert.equal(f.order_id, "o-P");
  assert.equal(f.message, "202638W P02：嘉義店 PO 1105679726 搖椅 -13,884（含稅），入帳 2026/10，2/28 匯款時扣 → 8 週內的訂單可申請不扣款");
  assert.deepEqual([f.detail.po, f.detail.po_exact, f.detail.weekly.store], ["1105679726", true, "1B23 HOLA嘉義店"]);
  // ERP 沒有那張訂單
  const [g] = evaluatePenalties([penalty()], { links, orders: [] }).findings;
  assert.match(g.message, /PO 1105679726（ERP 找不到這張訂單） -13,884/);
  // 對不到唯一一張
  const [h] = evaluatePenalties([penalty()], { links: { "GS00000001:202638W P02": { po: null, candidates: ["1", "2"] } } }).findings;
  assert.match(h.message, /2\/28 匯款時扣，可能是 PO 1、2 → 到「每週到貨率暨延誤交貨扣款明細表」看是哪張 PO/);
  assert.equal(h.order_id, null);
});

test("E 只通知一次：通知過的就算過了 7 天也不提醒", () => {
  const now = new Date("2026-12-20T00:00:00Z");
  const [finding] = evaluatePenalties([penalty()]).findings;
  const alerts = [{ id: "e1", kind: KIND.E, external_ref: finding.external_ref, first_seen: "2026-12-01T00:00:00Z", last_seen: "2026-12-19T00:00:00Z", last_notified: "2026-12-01T00:00:00Z", resolved_at: null }];
  const plan = planAlerts({ findings: [finding], evaluatedKinds: [KIND.E], alerts, now });
  assert.deepEqual(plan.notify, []);
  assert.deepEqual(plan.waiting.map((w) => w.alertId), ["e1"]);
  // 沒通知成功過（推播失敗）的還是要通知
  const retry = planAlerts({ findings: [finding], evaluatedKinds: [KIND.E], alerts: [{ ...alerts[0], last_notified: null }], now });
  assert.deepEqual(retry.notify.map((n) => n.alertId), ["e1"]);
  // 之前通知時沒對到 PO，之後對到了：只更新訊息和訂單連結，不再推播
  const links = { [finding.external_ref]: { po: "1105679726", exact: true, candidates: [], row: { store: "1B23 HOLA嘉義店" } } };
  const [linked] = evaluatePenalties([penalty()], { links, orders: [order("1105679726", { id: "o-P", items: ["CH04 搖椅"] })] }).findings;
  const later = planAlerts({ findings: [linked], evaluatedKinds: [KIND.E], alerts, now });
  assert.deepEqual(later.notify, []);
  assert.equal(later.touches.length, 1);
  assert.deepEqual([later.touches[0].id, later.touches[0].patch.order_id, later.touches[0].patch.detail.po], ["e1", "o-P", "1105679726"]);
  assert.match(later.touches[0].patch.message, /嘉義店 PO 1105679726 搖椅/);
});

test("Telegram 訊息：只有警告也要送；到貨率扣款排在已出貨未驗收後面", () => {
  assert.equal(
    formatTelegram([], { today: TODAY, waitingCount: 3, warnings: ["今天沒檢查到貨率扣款：應付帳款對帳單下載失敗（逾時）"] }),
    "⚠️ 特力每日檢查\n⚠️ 今天沒檢查到貨率扣款：應付帳款對帳單下載失敗（逾時）",
  );
  const n = (kind, ref, message) => ({ finding: { kind, external_ref: ref, message, sortKey: 0 }, reminder: false });
  const text = formatTelegram([n(KIND.F, "1", "f"), n(KIND.E, "2", "e"), n(KIND.A, "3", "a")], { today: TODAY });
  assert.deepEqual(text.split("\n").slice(1), ["【已出貨未驗收】a", "【到貨率扣款】e", "【特力已取消】f"]);
});

test("Telegram 訊息：沒有就不推播；照重要性排序；提醒和未列出的筆數", () => {
  assert.equal(formatTelegram([], { today: TODAY }), null);
  const n = (kind, ref, message, extra = {}) => ({ finding: { kind, external_ref: ref, message, sortKey: 0 }, reminder: false, ...extra });
  const text = formatTelegram(
    [
      n(KIND.C, "1053334924", "台中大墩店 PO 1053334924，12/4 驗收 → 開發票"),
      n(KIND.A, "1105679726", "嘉義店 PO 1105679726 搖椅，ERP 9/2 出貨，已 12 天未驗收 → 聯絡店家補驗收", {
        reminder: true,
        firstSeen: "2026-12-01T00:00:00.000Z",
      }),
    ],
    { today: TODAY, waitingCount: 2 },
  );
  assert.equal(
    text,
    [
      "⚠️ 特力每日檢查",
      "【已出貨未驗收】嘉義店 PO 1105679726 搖椅，ERP 9/2 出貨，已 12 天未驗收 → 聯絡店家補驗收（提醒：12/1 第一次通知，已持續 10 天）",
      "【已驗收未開票】台中大墩店 PO 1053334924，12/4 驗收 → 開發票",
      "（另有 2 筆之前通知過、還沒解決，到提醒時間會再列出）",
    ].join("\n"),
  );
});

test("Telegram 長訊息切段、錯誤訊息不含 token", async () => {
  const long = Array.from({ length: 300 }, (_, i) => `第 ${i} 行 ${"字".repeat(20)}`).join("\n");
  const parts = splitMessage(long, 1000);
  assert.ok(parts.length > 1);
  assert.ok(parts.every((p) => p.length <= 1000));
  assert.equal(parts.join("\n"), long);

  const token = "999:SECRET_TOKEN_VALUE";
  const sent = [];
  const ok = createTelegram({
    token,
    chatIds: ["1", "2"],
    fetchImpl: async (url, init) => {
      sent.push({ url, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });
  assert.equal(await ok.send("hi"), 2);
  assert.deepEqual(sent.map((s) => s.body.chat_id), ["1", "2"]);

  const bad = createTelegram({
    token,
    chatIds: ["1"],
    fetchImpl: async () => {
      throw new Error(`connect failed for /bot${token}/sendMessage`);
    },
  });
  await assert.rejects(bad.send("hi"), (error) => !error.message.includes("SECRET_TOKEN_VALUE") && /連不上/.test(error.message));
});

test("ERP 連線：in 清單加引號、JWT 才放 Authorization、錯誤不含 key", async () => {
  assert.equal(inList(["a", 'b"c']), 'in.("a","b\\"c")');
  const seen = [];
  const fake = async (url, init) => {
    seen.push({ url, headers: init.headers });
    return new Response(JSON.stringify({ message: "bad key sb_secret_ABC" }), { status: 401 });
  };
  const erp = createErpClient({ url: "https://x.supabase.co/", key: "sb_secret_ABC", fetchImpl: fake });
  await assert.rejects(erp.selectAll("orders", { select: "id" }), (e) => /HTTP 401/.test(e.message) && !e.message.includes("sb_secret_ABC"));
  assert.equal(seen[0].headers.apikey, "sb_secret_ABC");
  assert.equal(seen[0].headers.Authorization, undefined);
  assert.match(seen[0].url, /^https:\/\/x\.supabase\.co\/rest\/v1\/orders\?select=id&limit=1000&offset=0$/);
  const jwt = createErpClient({ url: "https://x.supabase.co", key: "eyJhbGciOi.test.sig", fetchImpl: fake });
  await assert.rejects(jwt.selectAll("orders", {}));
  assert.equal(seen[1].headers.Authorization, "Bearer eyJhbGciOi.test.sig");
});

test("ERP 連線：讀取遇到逾時、5xx 自動重試，寫入和 4xx 不重試", async () => {
  const calls = [];
  const retries = [];
  let failures = [];
  const fake = async (url, init) => {
    calls.push(init.method);
    const next = failures.shift();
    if (next === "timeout") throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    if (next) return new Response(JSON.stringify({ message: "oops" }), { status: next });
    return new Response(JSON.stringify([{ id: 1 }]), { status: 200 });
  };
  const erp = createErpClient({ url: "https://x.supabase.co", key: "sb_secret_ABC", fetchImpl: fake, retryWaits: [0, 0], onRetry: (m) => retries.push(m) });

  failures = ["timeout", 503];
  assert.deepEqual(await erp.selectAll("channels", { select: "id" }), [{ id: 1 }]);
  assert.equal(calls.length, 3);
  assert.match(retries[0], /^ERP 連不上（GET channels）：The operation was aborted due to timeout，0 秒後重試（第 1 次）$/);
  assert.match(retries[1], /HTTP 503.*第 2 次/);

  // 重試兩次還是失敗就放棄
  calls.length = 0;
  failures = ["timeout", "timeout", "timeout"];
  await assert.rejects(erp.selectAll("channels", { select: "id" }), /ERP 連不上（GET channels）/);
  assert.equal(calls.length, 3);

  // 4xx 不重試；寫入（POST）連不上也不重試
  calls.length = 0;
  failures = [400];
  await assert.rejects(erp.selectAll("channels", { select: "id" }), /HTTP 400/);
  failures = ["timeout"];
  await assert.rejects(erp.insert("channel_statements", [{ id: 1 }]), /ERP 連不上（POST channel_statements）/);
  assert.deepEqual(calls, ["GET", "POST"]);
});

// ---- 整合測試：模擬 ERP 的資料（PO 號對應 mock-site 的 mockOrders）----

const HOLA = "ch-hola";
const today = taipeiToday();
const ago = (n) => isoDate(addDays(today, -n));

function erpTables() {
  const orders = [];
  const items = [];
  const add = (no, po, opts = {}) => {
    const id = `o-${no}`;
    orders.push({
      id,
      order_number: `ORD-${no}`,
      customer_id: "cu-hola",
      status: opts.status ?? "生產中",
      shipped_date: opts.shipped ?? null,
      deleted_at: opts.deleted ? "2026-10-01T00:00:00Z" : null,
      internal_notes: opts.notes ?? (po ? `訂單編號：${po}` : null),
      external_po_number: opts.backfilled === false ? null : po,
    });
    if (opts.variant) items.push({ id: `i-${no}`, order_id: id, custom_name: null, variant_id: opts.variant, line_order: 1 });
  };
  add("A", "1053334909", { status: "已出貨", shipped: ago(10), variant: "v-chair" }); // A
  add("B", "1053334965", { status: "已出貨", shipped: ago(5) }); // 出貨才 5 天，不算 A
  add("C", "1053334924", { status: "已出貨", shipped: ago(9) }); // 特力已驗收、沒發票 → C
  add("F", "1105693708", { status: "生產中" }); // 特力已取消 → F
  add("N", "1105707574", { backfilled: false }); // 備註有 PO、欄位空白 → 回填
  add("X", null, { notes: "再補訂單編號" }); // 抓不到 → 待人工補
  add("D", "1053334890", { deleted: true }); // 只有已刪除的訂單 → D
  for (const po of ["1300982209", "1105699242", "1300983010", "1053334597"]) add(po, po);
  add("P", "1105679726", { status: "結案", variant: "v-chair" }); // 202638W 到貨率扣款的那張（嘉義店搖椅）
  // 1105712675 在特力有、ERP 沒有 → D
  // 謝木木的訂單，不該被讀進來
  orders.push({ id: "o-other", order_number: "ORD-OTHER", customer_id: "cu-other", status: "生產中", shipped_date: null, deleted_at: null, internal_notes: "訂單編號：1105712675", external_po_number: null });
  return {
    channels: [{ id: HOLA, name: "Hola" }, { id: "ch-other", name: "謝木木工作室" }],
    customers: [{ id: "cu-hola", channel_id: HOLA }, { id: "cu-other", channel_id: "ch-other" }],
    orders,
    order_items: items,
    product_variants: [{ id: "v-chair", series_id: "s-chair" }],
    product_series: [{ id: "s-chair", series_name: "CH04 搖椅" }],
  };
}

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

async function withEnv(erpOptions, fn) {
  const site = await startMockSite({ user: USER, secret: SECRET });
  const erp = await startMockErp(erpOptions);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "testrite-daily-"));
  fs.writeFileSync(
    path.join(tmp, ".env"),
    [
      `TLW_USER=${USER}`,
      `TLW_TOTP_SECRET=${SECRET}`,
      `SUPABASE_URL=${erp.url}`,
      `SUPABASE_SERVICE_ROLE_KEY=${erp.key}`,
      `TELEGRAM_BOT_TOKEN=${erp.token}`,
      "TELEGRAM_CHAT_ID=555",
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  const run = (args = []) =>
    runCli(["daily-check.mjs", ...args], {
      TESTRITE_ENV_FILE: path.join(tmp, ".env"),
      TESTRITE_BASE_URL: site.url,
      TESTRITE_OUTPUT_DIR: path.join(tmp, "output"),
      TELEGRAM_API_BASE: erp.url,
    });
  try {
    return await fn({ run, erp, site, tmp });
  } finally {
    await site.close();
    await erp.close();
  }
}

test("每日檢查（模擬站＋模擬 ERP）：試跑不寫入、正式跑通知一次、隔天不重複", { skip, timeout: 300_000 }, async () => {
  await withEnv({ tables: erpTables() }, async ({ run, erp, tmp, site }) => {
    // 1. 試跑：不寫 ERP、不推播，但印出會送的內容
    const dry = await run(["--dry-run"]);
    assert.equal(dry.status, 0, `${dry.stderr}\n${dry.stdout}`);
    assert.match(dry.stdout, /試跑，沒有送出/);
    assert.match(dry.stdout, /PO 號回填：ORD-N → 1105707574（試跑，沒有寫入）/);
    assert.match(dry.stdout, /通路訂貨單號待補：ORD-X（欄位空白，備註裡也沒有「訂單編號」＋10 位數）→ 到 ERP 訂單填「通路訂貨單號」/);
    assert.equal(erp.db.testrite_alerts.length, 0);
    assert.equal(erp.telegram.messages.length, 0);
    assert.equal(erp.db.orders.find((o) => o.id === "o-N").external_po_number, null);
    assert.ok(erp.requests.every((r) => r.method === "GET"), "試跑不能有寫入");

    // 2. 正式跑：回填、寫入異常、推播一則
    const first = await run();
    assert.equal(first.status, 0, `${first.stderr}\n${first.stdout}`);
    assert.equal(erp.db.orders.find((o) => o.id === "o-N").external_po_number, "1105707574");
    assert.equal(erp.db.orders.find((o) => o.id === "o-other").external_po_number, null, "不能動到其他通路的訂單");
    const open = erp.db.testrite_alerts.map((a) => `${a.kind}:${a.external_ref}`).sort();
    assert.deepEqual(open, [
      `${KIND.D}:1053334890`,
      `${KIND.D}:1105712675`,
      `${KIND.F}:1105693708`,
      `${KIND.C}:1053334924`,
      `${KIND.A}:1053334909`,
      `${KIND.E}:GS00000001:202638W P02`,
    ].sort());
    const e = erp.db.testrite_alerts.find((a) => a.kind === KIND.E);
    assert.deepEqual([e.detail.expected_remit_date, e.detail.po, e.order_id], ["2027-02-28", "1105679726", "o-P"]);
    assert.ok(erp.db.testrite_alerts.every((a) => a.last_notified), "通知後要記下時間");
    assert.equal(erp.db.testrite_alerts.find((a) => a.kind === KIND.A).order_id, "o-A");
    assert.equal(erp.telegram.messages.length, 1);
    const msg = erp.telegram.messages[0];
    assert.equal(msg.chat_id, "555");
    const lines = msg.text.split("\n");
    assert.equal(lines[0], "⚠️ 特力每日檢查");
    assert.match(lines[1], /^【已出貨未驗收】台中大墩店 PO 1053334909 搖椅，ERP \d+\/\d+ 出貨，已 10 天未驗收 → 聯絡店家補驗收$/);
    assert.equal(lines[2], "【到貨率扣款】202638W P02：嘉義店 PO 1105679726 搖椅 -13,884（含稅），入帳 2026/10，2/28 匯款時扣 → 8 週內的訂單可申請不扣款");
    assert.match(lines[3], /^【特力已取消】嘉義店 PO 1105693708（ORD-F），ERP 仍是「生產中」→ 確認是否停工$/);
    assert.ok(lines.some((l) => /^【ERP 沒有這張訂單】嘉義店 PO 1105712675，.*ERP 找不到/.test(l)));
    assert.ok(lines.some((l) => /^【ERP 沒有這張訂單】台中大墩店 PO 1053334890，ERP 的 ORD-D 已刪除/.test(l)));
    assert.match(lines.at(-1), /^【已驗收未開票】台中大墩店 PO 1053334924，\d+\/\d+ 驗收 → 開發票$/);
    assert.match(first.stdout, /已送出 1 則 ✅/);
    assert.match(first.stdout, /唯讀保護：沒有擋下任何請求 ✅/);
    assert.match(first.stdout, /應付帳款對帳單：入帳年月 \d{4}\/\d{2} ～ \d{4}\/\d{2}，到貨率扣款 1 筆（對到 PO 1 筆）/);
    assert.match(first.stderr, /下載每週到貨率暨延誤交貨扣款明細表（2026 第 38 週 ～ 2026 第 38 週）/);
    assert.match(first.stderr, /應付帳款對帳單：下載完成/);
    assert.ok(fs.readdirSync(path.join(tmp, "output", "reports")).some((f) => /^pay-\d{8}-\d{6}\.xlsx$/.test(f)));
    const outDir = path.join(tmp, "output");
    const outFiles = fs.readdirSync(outDir).filter((f) => /^daily-check-\d{8}-\d{6}\.json$/.test(f));
    assert.equal(outFiles.length, 2, "試跑和正式跑各存一份結果");
    for (const f of outFiles) assert.equal(fs.statSync(path.join(outDir, f)).mode & 0o777, 0o600);

    // 3. 再跑一次（同一天）：異常都還在，但已通知過 → 不推播
    const second = await run();
    assert.equal(second.status, 0, `${second.stderr}\n${second.stdout}`);
    assert.equal(erp.telegram.messages.length, 1);
    assert.match(second.stdout, /不推播/);
    assert.match(second.stdout, /已通知過，等 7 天提醒/);
    assert.match(second.stdout, /已通知過（只通知一次）/);
    assert.equal(erp.db.testrite_alerts.length, 6, "不能重複新增");
    // 只有列印報表：應付帳款對帳單每次都印；到貨率明細表只在扣款還沒對到 PO 時印（試跑沒寫 ERP，所以正式跑又印一次）
    assert.deepEqual(site.printed.map((p) => p.action), [
      "PayReport.action", "WeeklyRateReport.action", // 試跑
      "PayReport.action", "WeeklyRateReport.action", // 正式跑
      "PayReport.action", // 再跑：ERP 已經記下 PO
    ]);
    const weeklyForm = site.printed[1].form;
    assert.deepEqual([weeklyForm.startYear, weeklyForm.startWeek, weeklyForm.endYear, weeklyForm.endWeek, weeklyForm.rptFormat], ["2026", "38", "2026", "38", "xls"]);
    assert.equal(weeklyForm.storeStr, "");
    assert.deepEqual(site.deleted, []);
  });
});

test("每日檢查：ERP 出錯時推一則失敗通知，不寫入任何異常", { skip, timeout: 180_000 }, async () => {
  await withEnv({ tables: erpTables(), failTables: ["testrite_alerts"] }, async ({ run, erp }) => {
    const result = await run();
    assert.equal(result.status, EXIT_ALREADY_NOTIFIED, "推過失敗通知要用結束碼 3，排程才不會再推一次");
    assert.match(result.stderr, /ERP GET testrite_alerts 失敗（HTTP 500）/);
    assert.ok(!result.stderr.includes(erp.key));
    assert.equal(erp.telegram.messages.length, 1);
    assert.match(erp.telegram.messages[0].text, /^❌ 特力每日檢查失敗\nERP GET testrite_alerts 失敗/);
  });
});

test("runDailyCheck：特力表格少欄位或沒資料就不判斷", async () => {
  const erp = { selectAll: async () => assert.fail("不該讀 ERP") };
  await assert.rejects(
    runDailyCheck({ fetchTestrite: async () => ({ rows: [row("1")], missing: ["invoice_no"] }), erp, telegram: null }),
    /少了欄位：invoice_no/,
  );
  await assert.rejects(
    runDailyCheck({ fetchTestrite: async () => ({ rows: [], missing: [] }), erp, telegram: null }),
    /沒有任何資料/,
  );
});

test("runDailyCheck：應付帳款對帳單下載失敗時，其他照做、E 不判斷也不解除，Telegram 附警告", async () => {
  const tables = erpTables();
  tables.testrite_alerts = [
    {
      id: "e1", kind: KIND.E, external_ref: "GS00000001:202638W P02", order_id: null, message: "m", detail: {},
      first_seen: "2026-12-01T00:00:00.000Z", last_seen: "2026-12-10T00:00:00.000Z", last_notified: "2026-12-01T00:00:00.000Z",
      resolved_at: null, resolved_by: null, resolution: null,
    },
  ];
  const mock = await startMockErp({ tables });
  try {
    const erp = createErpClient({ url: mock.url, key: mock.key });
    const telegram = createTelegram({ token: mock.token, chatIds: ["555"], apiBase: mock.url });
    const fetchTestrite = async () => ({ rows: [row("1300982209")], missing: [], payReport: { error: "等了 360 秒，「我的報表」還沒有完成的「應付帳款對帳單」" } });
    const report = await runDailyCheck({ fetchTestrite, erp, telegram });
    assert.equal(report.penalty.status, "failed");
    assert.equal(report.telegram.status, "sent");
    assert.match(mock.telegram.messages.at(-1).text, /⚠️ 今天沒檢查到貨率扣款：應付帳款對帳單下載失敗（等了 360 秒/);
    assert.equal(mock.db.testrite_alerts.find((a) => a.id === "e1").resolved_at, null, "沒檢查到的 E 不能被自動解除");

    // 下載成功、扣款已不在報表上 → 自動解除
    const ok = await runDailyCheck({ fetchTestrite: async () => ({ rows: [row("1300982209")], missing: [], payReport: { penalties: [], notes: [], from: "2026/09", to: "2027/02" } }), erp, telegram });
    assert.equal(ok.penalty.status, "ok");
    assert.ok(mock.db.testrite_alerts.find((a) => a.id === "e1").resolved_at);
  } finally {
    await mock.close();
  }
});
