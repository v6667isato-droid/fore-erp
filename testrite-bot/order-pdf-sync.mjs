#!/usr/bin/env node
// 特力訂單 PDF 第 4 步：把特力「未開啟訂單（含修改之訂單）」的 PDF 抓進 ERP。
//
// Patrick 2026/12/24 決定：未開啟的單也直接抓，之後只用 ERP 看新單和改過的單（特力上的「未開啟」標記不再當作提醒）。
// 每一頁（訂貨單、廠送PO單）選「未開啟訂單（含修改之訂單）」按「查詢」，列出清單 → 和 ERP 比對
// （有沒有這張訂單、ERP 有沒有這張的 PDF）→ 預設只演練：印出會點開哪些單，**不點開、不寫 ERP**。
// 加 --fetch 才真的點開（和點「訂單編號」連結一樣，點開後特力會標成已開啟），一次最多 --max 張（預設 3），
// PDF 用 SHA-256 和 ERP 現有的比：新單放第 1 版、改過的單換新版、內容一樣只更新確認時間。最後再查一次清單，
// 看點開的單是不是已經不在未開啟清單裡。
// 唯讀保護：只放行兩頁的查詢；--fetch 時另外放行這次清單裡、正在處理的那一張 PO 的打開 PDF（每張一次）
// 和產生 PDF 的報表服務。不印 PDF 內容、客人資料。
//
// 用法：
//   npm run order-pdf-sync                       演練：列出未開啟清單和會做什麼
//   npm run order-pdf-sync -- --fetch --max 1    真的抓最舊的 1 張
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { getErpConfig, getTestriteConfig, loadEnvFile } from "./lib/env.mjs";
import { createErpClient } from "./lib/erp.mjs";
import { withTestriteSession } from "./lib/session.mjs";
import { redactText } from "./lib/redact.mjs";
import { DELIVERY_PO_ACTION } from "./lib/delivery-po.mjs";
import {
  OPENER_REFRESH_DENY,
  OPENER_REFRESH_POST,
  OPEN_REPORT_POST,
  PO_REPORT_ACTION,
  QUERY_PAGES,
  REPORT_SERVICE_DENY,
  REPORT_SERVICE_POST,
  openReportChecks,
  queryUnopenedList,
  readPoRowFlags,
} from "./lib/order-pdf.mjs";
import { ORDER_PDFS_TABLE, storeOrderPdf } from "./lib/order-pdf-store.mjs";
import { parseMax, planSync, printedAtToIso, slashDateToIso } from "./lib/order-pdf-sync.mjs";
import { startReportWatch } from "./order-pdf-probe.mjs";

export const SYNC_PAGES = [PO_REPORT_ACTION, DELIVERY_PO_ACTION];

const progress = (text) => {
  const time = new Date().toLocaleTimeString("zh-TW", { timeZone: "Asia/Taipei", hour12: false });
  console.error(`[${time}] ${text}`);
};

const kb = (n) => `${Math.max(1, Math.round(n / 1024))}K`;

/** ERP：這些 PO 的訂單（沒刪除的）和已存的 PDF */
async function loadErp(erp, pos) {
  const erpOrders = new Map();
  const pdfs = new Map();
  if (!pos.length) return { erpOrders, pdfs };
  const orders = await erp.selectIn("orders", "external_po_number", pos, {
    select: "order_number,external_po_number",
    deleted_at: "is.null",
    order: "order_number",
  });
  for (const o of orders) {
    if (!erpOrders.has(o.external_po_number)) erpOrders.set(o.external_po_number, []);
    erpOrders.get(o.external_po_number).push(o.order_number);
  }
  const rows = await erp.selectIn(ORDER_PDFS_TABLE, "po_number", pos, {
    select: "po_number,kind,sha256,version_count,fetched_at",
    order: "po_number",
  });
  for (const r of rows) pdfs.set(r.po_number, r);
  return { erpOrders, pdfs };
}

/**
 * 主要流程（測試直接呼叫）。回傳報告物件，交給 formatSyncReport。
 * @param {{ config: object, erp: object, fetch?: boolean, max?: number, pages?: string[], log?: Function, wait?: object, now?: Date }} p
 */
export async function runOrderPdfSync({ config, erp, fetch = false, max = 3, pages = SYNC_PAGES, log = progress, wait = {}, now }) {
  const { user } = config;
  const report = { fetch, max, pages: [], items: [], violations: [], allowed: new Map(), notes: [] };
  let target = null;
  let activeWatch = null;
  const opened = new Map();
  const reports = new Map();
  const allowPosts = [...pages.map((action) => QUERY_PAGES[action].post), ...(fetch ? [OPEN_REPORT_POST, REPORT_SERVICE_POST, OPENER_REFRESH_POST] : [])];
  const denyRules = [
    ...pages.map((action) => ({ path: QUERY_PAGES[action].post, body: QUERY_PAGES[action].deny })),
    { path: REPORT_SERVICE_POST, body: REPORT_SERVICE_DENY },
    { path: OPENER_REFRESH_POST, body: OPENER_REFRESH_DENY },
  ];

  await withTestriteSession(
    config,
    async ({ context, page, guard }) => {
      report.violations = guard.violations;
      report.allowed = guard.allowed;
      context.on("page", (popup) => {
        if (popup === page) return;
        if (activeWatch) return activeWatch.addPopup(popup);
        report.notes.push("頁面開了新視窗（已關閉）");
        popup.close().catch(() => {});
      });
      page.on("dialog", async (dialog) => {
        report.notes.push(`對話框（已關閉）：${redactText(dialog.message(), { user }).slice(0, 120)}`);
        await dialog.dismiss().catch(() => {});
      });

      // 1. 兩頁的未開啟清單
      for (const action of pages) {
        const entry = { action, name: QUERY_PAGES[action].name, list: null, error: null };
        report.pages.push(entry);
        try {
          log(`在特力「${entry.name}」查「未開啟訂單（含修改之訂單）」`);
          entry.list = (await queryUnopenedList(page, config, action)).list;
        } catch (error) {
          entry.error = redactText(error.message.split("\n")[0], { user });
        }
      }
      if (guard.violations.length) return;

      // 2. 和 ERP 比對
      const lists = report.pages.filter((p) => p.list).map((p) => ({ action: p.action, rows: p.list.rows }));
      const pos = [...new Set(lists.flatMap((l) => l.rows.map((r) => r.po)))];
      log(`未開啟清單共 ${pos.length} 張，查 ERP`);
      const { erpOrders, pdfs } = await loadErp(erp, pos);
      report.items = planSync(lists, erpOrders, pdfs).map((item, i) => ({ ...item, selected: i < max, result: null, afterListed: null }));
      if (!fetch) return;

      // 3. 點開、放進 ERP（最舊的先，最多 max 張）
      const frameFor = (action) => page.frames().find((f) => QUERY_PAGES[action].frame.test(f.url())) || null;
      const hasRow = async (frame, po) => Boolean(frame && (await frame.evaluate(readPoRowFlags, po).catch(() => ({ found: false }))).found);
      const touched = new Set();
      for (const item of report.items.filter((i) => i.selected)) {
        if (guard.violations.length) {
          item.result = { icon: "⏸️", kind: "skipped", text: "唯讀保護擋下了請求，後面的不處理" };
          continue;
        }
        let sent = false;
        try {
          // 結果頁可能換成另一頁、或被新視窗叫去重新整理：找不到這一列就重新查一次未開啟清單
          let frame = frameFor(item.action);
          if (!(await hasRow(frame, item.po))) {
            log(`${item.po}：重新查「${item.kind}」的未開啟清單`);
            frame = (await queryUnopenedList(page, config, item.action)).frame;
          }
          if (!(await hasRow(frame, item.po))) {
            item.result = { icon: "⏭️", kind: "skipped", text: "已經不在未開啟清單裡（可能剛被開過），這次沒有點開" };
            continue;
          }
          const hasLink = await frame.evaluate(() => typeof window.openOnlineReport === "function").catch(() => false);
          if (!hasLink) throw new Error("結果頁沒有 openOnlineReport（頁面可能改版了），沒有點開");

          log(`${item.po}：點開 PDF（和點「訂單編號」連結一樣）`);
          const watch = startReportWatch({ context, page, origin: new URL(frame.url()).origin, po: item.po });
          activeWatch = watch;
          target = { action: item.action, po: item.po };
          sent = true;
          touched.add(item.action);
          try {
            await frame.evaluate((po) => window.openOnlineReport(po), item.po);
            await watch.waitForPdf(wait);
          } finally {
            await watch.stop();
            activeWatch = null;
            target = null;
          }
          if (watch.tooLarge) throw new Error(`PDF 太大（${kb(watch.tooLarge)}），沒有存`);
          if (!watch.pdf) throw new Error("沒有拿到 PDF");

          log(`${item.po}：放進 ERP`);
          const stored = await storeOrderPdf(erp, {
            po: item.po,
            kind: item.kind,
            buffer: watch.pdf.buffer,
            testrite: { orderDate: slashDateToIso(item.orderDate), printedAt: printedAtToIso(item.printedAt), viewStatus: item.viewed || null },
            save: true,
            now: now ?? new Date(),
          });
          item.stored = stored;
          item.result = { icon: "✅", kind: "done", text: storedText(stored) };
        } catch (error) {
          const text = redactText(error.message.split("\n")[0], { user });
          item.result = { icon: "❌", kind: "failed", text: sent ? `${text}（已經點開過，特力那邊可能已標成已開啟；下次再跑會重抓）` : text };
        }
      }

      // 4. 再查一次清單：點開的單還在不在未開啟清單裡
      for (const action of touched) {
        try {
          log(`重新查「${QUERY_PAGES[action].name}」的未開啟清單，看點開的單還在不在`);
          const { list } = await queryUnopenedList(page, config, action);
          const still = new Set(list.rows.map((r) => r.po));
          for (const item of report.items.filter((i) => i.action === action && i.selected && i.result && i.result.kind !== "skipped")) {
            item.afterListed = still.has(item.po);
          }
        } catch (error) {
          report.notes.push(`點開後重新查「${QUERY_PAGES[action].name}」失敗：${redactText(error.message.split("\n")[0], { user })}`);
        }
      }
    },
    {
      allowPosts,
      denyRules,
      checks: openReportChecks(() => target, opened, reports),
      // 點開時新視窗的請求由唯讀保護代送，PDF 才不會被瀏覽器內建的檢視器接走
      inspect: [{ path: /^\//, when: (request) => Boolean(activeWatch?.wants(request)), inspect: (r) => activeWatch?.inspect(r) }],
    },
  );
  return report;
}

/** 讀到的張數和特力頁面寫的對不上、或有好幾頁 */
export function listWarnings(list) {
  if (!list) return [];
  const warnings = [];
  if (list.total !== null && list.total !== list.rows.length) warnings.push(`表格讀到 ${list.rows.length} 張，但特力頁面寫總數 ${list.total}（可能有分頁或頁面改版了）`);
  if (list.pageInfo && list.pageInfo.pages > 1) warnings.push(`清單有 ${list.pageInfo.pages} 頁，這次只讀了第 ${list.pageInfo.current} 頁`);
  return warnings;
}

function storedText(r) {
  const size = `${r.pages ? `${r.pages} 頁，` : ""}${kb(r.size)}，SHA-256 ${r.sha256.slice(0, 12)}…`;
  if (r.action === "insert") return `已放進 ERP（第 1 版；${size}）`;
  if (r.action === "replace") return `PDF 和 ERP 的不同，已換成第 ${r.versionCount} 版${r.oldRemoved ? "" : "（⚠️ 舊檔沒刪掉）"}（${size}）`;
  return `PDF 和 ERP 現有的一樣，只更新確認時間（${size}）`;
}

const taipeiTime = (iso) =>
  new Date(iso).toLocaleString("zh-TW", { timeZone: "Asia/Taipei", hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });

export function formatSyncReport(report, { now = new Date(), user } = {}) {
  const time = now.toLocaleString("zh-TW", { timeZone: "Asia/Taipei", hour12: false }).replace(/\s+/g, " ");
  const mode = report.fetch ? `點開並放進 ERP，最多 ${report.max} 張` : "演練：只查詢，不點開、不寫 ERP";
  const out = [`特力訂單 PDF 同步（${mode}）（${time} 台北時間）`, ""];
  for (const p of report.pages) {
    out.push(`== ${p.name}：未開啟訂單（含修改之訂單）==`);
    if (p.error) {
      out.push(`❌ 查詢失敗：${p.error}`, "");
      continue;
    }
    const { list } = p;
    const site = [list.total !== null ? `總數 ${list.total}` : "", list.pageInfo ? `${list.pageInfo.current} / ${list.pageInfo.pages} 頁` : ""].filter(Boolean).join("，");
    if (!list.hasTable) out.push(list.empty ? `沒有未開啟的單${site ? `（特力頁面：${site}）` : ""}` : "⚠️ 結果頁找不到有「訂單編號」的表格（頁面可能改版了）");
    else out.push(`共 ${list.rows.length} 張${site ? `（特力頁面：${site}）` : "（⚠️ 頁面上找不到「總數」）"}`);
    for (const warning of listWarnings(list)) out.push(`⚠️ ${warning}`);
    if (list.hasTable && list.columns.length) out.push(`表格欄位：${list.columns.filter(Boolean).join("、")}`);
    out.push("");
  }

  if (report.items.length) {
    out.push("== 每一張 ==");
    for (const item of report.items) {
      const tag = item.reason === "new" ? "新單" : "改過的單";
      out.push(`▸ ${item.po}（${item.kind}，${tag}）${redactText(item.store, { user })}，下單 ${item.orderDate || "（空白）"}，預計交貨 ${item.expectedDate || "（空白）"}`);
      out.push(`  特力：列印時間 ${item.printedAt || "（空白）"}，瀏覽狀態 ${item.viewed || "（空白）"}${item.status ? `，驗收狀態 ${item.status}` : ""}${item.hasLink ? "" : "，⚠️ 沒有訂單編號連結"}`);
      out.push(`  ERP 訂單：${item.erpOrders.length ? item.erpOrders.join("、") : "⚠️ 還沒有通路訂貨單號是這張 PO 的訂單"}`);
      out.push(`  ERP 的 PDF：${item.existing ? `已有第 ${item.existing.version_count} 版（${taipeiTime(item.existing.fetched_at)} 抓的）` : "還沒有"}`);
      if (!report.fetch) {
        out.push(`  會做：${item.selected ? "點開抓 PDF（點開後特力會標成已開啟）" : `這次不點開（超過 --max ${report.max}，下次再抓）`}`);
      } else if (item.result) {
        out.push(`  結果：${item.result.icon} ${item.result.text}`);
        if (item.afterListed !== null) out.push(`  點開後：${item.afterListed ? "還在未開啟清單裡" : "已經不在未開啟清單（特力標成已開啟了）"}`);
      } else {
        out.push(`  結果：這次不點開（超過 --max ${report.max}，下次再抓）`);
      }
    }
    out.push("");
  }

  const selected = report.items.filter((i) => i.selected).length;
  if (!report.fetch) {
    out.push(`演練完成：未開啟 ${report.items.length} 張，真的抓會點開 ${selected} 張。沒有點開、沒有寫 ERP；要抓請加 --fetch（一次最多 --max 張）。`);
  } else {
    const done = report.items.filter((i) => i.result?.kind === "done").length;
    const failed = report.items.filter((i) => i.result?.kind === "failed").length;
    out.push(`完成：點開 ${selected} 張，放進 ERP ${done} 張${failed ? `，失敗 ${failed} 張` : ""}；未開啟清單還有 ${report.items.length - selected} 張這次沒處理。`);
  }
  out.push("", "== 唯讀保護 ==");
  out.push(report.violations.length ? `⚠️ 擋下 ${report.violations.length} 個請求：${report.violations.join("、")}` : "沒有擋下任何請求 ✅");
  for (const [request, names] of report.allowed) out.push(`放行的請求：${request}（送出欄位：${names.join(", ") || "—"}）`);
  if (report.notes.length) {
    out.push("", "== 其他狀況 ==");
    for (const note of report.notes) out.push(`- ${note}`);
  }
  return out.join("\n");
}

async function main() {
  const { values } = parseArgs({ options: { fetch: { type: "boolean", default: false }, max: { type: "string" } } });
  const max = parseMax(values.max);
  const env = loadEnvFile();
  const config = getTestriteConfig(env);
  const erp = createErpClient(getErpConfig(env));
  const report = await runOrderPdfSync({ config, erp, fetch: values.fetch, max });
  console.log(formatSyncReport(report, { user: config.user }));
  if (report.violations.length) process.exitCode = 2;
  else if (report.pages.some((p) => p.error || listWarnings(p.list).length) || report.items.some((i) => i.result?.kind === "failed")) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`❌ ${error.name === "LoginError" ? error.message : redactText(String(error.message).split("\n")[0])}`);
    process.exit(1);
  });
}
