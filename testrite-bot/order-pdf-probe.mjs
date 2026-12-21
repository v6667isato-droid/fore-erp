#!/usr/bin/env node
// 特力訂單 PDF 第 2 步：點開幾張「已經開過」的單的 PDF，確認 PDF 怎麼來、點開後列印時間和瀏覽狀態會不會變。
//
// 每一張：用「訂單進階查詢」查這張 PO → 記下那一列的列印時間、瀏覽狀態 → 瀏覽狀態不是 Y 就不點
// （不能動到「未開啟訂單」）→ 送出和「訂單編號」連結一樣的請求（POST poNo，不開新視窗）
// → PDF 存在這台主機的 output/order-pdfs/（權限 600，不進 git，不上傳到別的地方）→ 再查一次，比對兩欄。
// 唯讀保護只放行查詢，和指定的這幾張 PO 的打開 PDF（每張一次）；不寫 ERP、不推 Telegram。
//
// 用法：npm run order-pdf-probe -- --open PoReport.action:1105707574:2026/10/24 --open DeliveryPoReport.action:1053334890:2026/08/30
//       （Patrick 2026/12/21 同意點開這兩張，都已經開過）
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { BOT_DIR, getTestriteConfig } from "./lib/env.mjs";
import { withTestriteSession } from "./lib/session.mjs";
import { redactText, stripUrl } from "./lib/redact.mjs";
import {
  OPEN_REPORT_POST,
  QUERY_PAGES,
  fetchOnlineReport,
  isViewed,
  openReportChecks,
  openReportPath,
  parseQuerySpec,
  pdfInfo,
  queryOrderPage,
  queryWindow,
  rowValue,
} from "./lib/order-pdf.mjs";

/** 一次最多點開幾張（第 2 步只是確認做法） */
export const MAX_OPEN = 3;
/** PDF 太大就不存（正常的訂單 PDF 不會超過） */
const MAX_PDF_BYTES = 20 * 1024 * 1024;

/** --open 的值：頁面:PO:下單日期（日期一定要給，用來查詢） */
export function parseOpenSpecs(values) {
  const specs = (values || []).map((value) => {
    let spec;
    try {
      spec = parseQuerySpec(value);
    } catch (error) {
      throw new Error(error.message.replaceAll("--query", "--open"));
    }
    if (!spec.date) throw new Error(`--open 要寫下單日期：頁面:PO:下單日期（收到 ${value}）`);
    return spec;
  });
  if (!specs.length) throw new Error("要用 --open 指定點開哪幾張，例如 --open PoReport.action:1105707574:2026/10/24");
  if (specs.length > MAX_OPEN) throw new Error(`一次最多點開 ${MAX_OPEN} 張`);
  if (new Set(specs.map((s) => s.po)).size !== specs.length) throw new Error("同一張 PO 只能點開一次");
  return specs;
}

const progress = (text) => {
  const time = new Date().toLocaleTimeString("zh-TW", { timeZone: "Asia/Taipei", hour12: false });
  console.error(`[${time}] ${text}`);
};

const kb = (n) => `${Math.max(1, Math.round(n / 1024))}K`;

/** 那一列的列印時間、瀏覽狀態（和驗收狀態）文字 */
function rowText(row, { user } = {}) {
  return (row?.cells || [])
    .filter((c) => c.label !== "下單日期")
    .map((c) => `${c.label} ${redactText(c.value, { user }) || "（空白）"}`)
    .join("、");
}

/** 點開前後比對一欄 */
function compareCell(label, before, after) {
  const a = rowValue(before, label);
  const b = rowValue(after, label);
  if (a === null && b === null) return null;
  const show = (v) => (v === null ? "（沒有這欄）" : v || "（空白）");
  return a === b ? `${label} ${show(a)}（沒變）` : `${label} ${show(a)} → ${show(b)}（變了）`;
}

/**
 * 主要流程（測試直接呼叫）。回傳報告物件，交給 formatProbeReport。
 * @param {{ config: object, specs: {action: string, po: string, date: string}[], outputDir: string, log?: Function }} p
 */
export async function runOrderPdfProbe({ config, specs, outputDir, log = progress }) {
  const { user } = config;
  const report = { items: specs.map((spec) => ({ ...spec, lines: [], result: null })), violations: [], allowed: new Map(), notes: [] };
  let target = null;
  const opened = new Map();
  const allowPosts = [...new Set(specs.map((s) => QUERY_PAGES[s.action].post)), OPEN_REPORT_POST];
  const denyRules = [...new Set(specs.map((s) => s.action))].map((action) => ({ path: QUERY_PAGES[action].post, body: QUERY_PAGES[action].deny }));

  await withTestriteSession(
    config,
    async ({ context, page, guard }) => {
      report.violations = guard.violations;
      report.allowed = guard.allowed;
      context.on("page", async (popup) => {
        if (popup === page || !(await popup.opener().catch(() => null))) return;
        report.notes.push("頁面開了新視窗（已關閉）");
        await popup.close().catch(() => {});
      });
      context.on("download", () => report.notes.push("觸發了下載（程式沒有下載任何東西，不應該發生）"));
      page.on("dialog", async (dialog) => {
        report.notes.push(`對話框（已關閉）：${redactText(dialog.message(), { user }).slice(0, 120)}`);
        await dialog.dismiss().catch(() => {});
      });

      for (const item of report.items) {
        const line = (text) => item.lines.push(text);
        const { name } = QUERY_PAGES[item.action];
        if (guard.violations.length) {
          item.result = { icon: "⏸️", kind: "skipped", text: "唯讀保護擋下了請求，後面的不處理" };
          continue;
        }
        try {
          const window = queryWindow(item.date);
          line(`特力查詢：「${name}」下單日期 ${window.startDate} ～ ${window.endDate}`);
          log(`${item.po}：在特力「${name}」查詢`);
          const before = await queryOrderPage(page, config, item.action, { po: item.po, ...window });
          if (!before.row.found) throw new Error("查詢結果找不到這張 PO（下單日期可能不對，或不在這一頁）");
          line(`點開前：下單日期 ${rowValue(before.row, "下單日期") || "（空白）"}、${rowText(before.row, { user })}`);
          if (!isViewed(before.row)) {
            item.result = { icon: "⏭️", kind: "skipped", text: "瀏覽狀態不是 Y，沒有點開（不能動到「未開啟訂單」）" };
            continue;
          }

          log(`${item.po}：打開 PDF（和點「訂單編號」連結一樣的請求）`);
          target = { action: item.action, po: item.po };
          let fetched;
          try {
            fetched = await before.frame.evaluate(fetchOnlineReport, { path: openReportPath(item.action), po: item.po, maxBytes: MAX_PDF_BYTES });
          } finally {
            target = null;
          }
          for (const step of fetched.steps) {
            const type = step.contentType.split(";")[0] || "（沒寫類型）";
            const disposition = step.disposition ? `，${redactText(step.disposition.replace(/filename\*?=[^;]+/gi, "filename=…"), { user })}` : "";
            line(
              `請求：${step.method} ${stripUrl(step.url)}${step.redirected ? "（轉址後）" : ""} → ${step.status} ${type}，${kb(step.size)}${disposition}${step.isPdf ? "，是 PDF ✅" : ""}`,
            );
          }
          if (fetched.html) {
            line(
              `回來的是網頁：標題「${redactText(fetched.html.title, { user }) || "（沒有）"}」；表單 ${fetched.html.forms.map((f) => stripUrl(f)).join("、") || "（沒有）"}；內嵌網址 ${fetched.html.candidates} 個`,
            );
          }
          if (fetched.tooLarge) throw new Error(`PDF 太大（${kb(fetched.tooLarge)}），沒有存`);
          if (!fetched.pdfBase64) throw new Error("沒有拿到 PDF");

          const buffer = Buffer.from(fetched.pdfBase64, "base64");
          const info = pdfInfo(buffer);
          fs.mkdirSync(outputDir, { recursive: true, mode: 0o700 });
          const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
          const file = path.join(outputDir, `${item.po}-${stamp}.pdf`);
          fs.writeFileSync(file, buffer, { mode: 0o600 });
          item.saved = file;
          line(
            `PDF：${info.pages ? `${info.pages} 頁` : "讀不到頁數"}，${kb(info.size)}${info.producer ? `，產生工具 ${redactText(info.producer, { user })}` : ""}${info.createdAt ? `，產生時間 ${info.createdAt}` : ""}，SHA-256 ${info.sha256.slice(0, 12)}`,
          );
          line(`存在這台主機：${path.relative(process.cwd(), file) || file}（權限 600）`);

          log(`${item.po}：重新查詢，看列印時間和瀏覽狀態有沒有變`);
          const after = await queryOrderPage(page, config, item.action, { po: item.po, ...window });
          if (!after.row.found) {
            line("點開後：重新查詢找不到這張 PO，沒辦法比對");
          } else {
            const changes = ["列印時間", "瀏覽狀態", "驗收狀態"].map((label) => compareCell(label, before.row, after.row)).filter(Boolean);
            line(`點開後：${changes.join("、")}`);
          }
          item.result = { icon: "✅", kind: "done", text: "拿到 PDF" };
        } catch (error) {
          item.result = { icon: "❌", kind: "failed", text: redactText(error.message.split("\n")[0], { user }) };
        }
      }
    },
    { allowPosts, denyRules, checks: openReportChecks(() => target, opened) },
  );
  return report;
}

export function formatProbeReport(report, { now = new Date() } = {}) {
  const time = now.toLocaleString("zh-TW", { timeZone: "Asia/Taipei", hour12: false }).replace(/\s+/g, " ");
  const out = [`特力訂單 PDF 第 2 步：點開已經開過的單（${time} 台北時間）`, ""];
  for (const item of report.items) {
    out.push(`▸ ${item.po}（${QUERY_PAGES[item.action].name}）`);
    for (const text of item.lines) out.push(`  ${text}`);
    out.push(`  結果：${item.result ? `${item.result.icon} ${item.result.text}` : "（沒有處理）"}`);
    out.push("");
  }
  out.push("== 唯讀保護 ==");
  out.push(report.violations.length ? `⚠️ 擋下 ${report.violations.length} 個請求：${report.violations.join("、")}` : "沒有擋下任何請求 ✅");
  for (const [request, names] of report.allowed) out.push(`放行的請求：${request}（送出欄位：${names.join(", ") || "—"}）`);
  if (report.notes.length) {
    out.push("");
    out.push("== 其他狀況 ==");
    for (const note of report.notes) out.push(`- ${note}`);
  }
  return out.join("\n");
}

async function main() {
  const { values } = parseArgs({ options: { open: { type: "string", multiple: true, default: [] } } });
  const specs = parseOpenSpecs(values.open);
  const config = getTestriteConfig();
  const outputDir = path.join(process.env.TESTRITE_OUTPUT_DIR || path.join(BOT_DIR, "output"), "order-pdfs");
  const report = await runOrderPdfProbe({ config, specs, outputDir });
  console.log(formatProbeReport(report));
  if (report.violations.length) process.exitCode = 2;
  else if (report.items.some((i) => i.result?.kind === "failed")) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`❌ ${error.name === "LoginError" ? error.message : redactText(String(error.message).split("\n")[0])}`);
    process.exit(1);
  });
}
