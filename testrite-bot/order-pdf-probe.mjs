#!/usr/bin/env node
// 特力訂單 PDF 第 2 步：點開幾張「已經開過」的單的 PDF，確認 PDF 怎麼來、點開後列印時間和瀏覽狀態會不會變。
//
// 每一張：用「訂單進階查詢」查這張 PO → 記下那一列的列印時間、瀏覽狀態 → 瀏覽狀態不是 Y 就不點
// （不能動到「未開啟訂單」）→ 呼叫結果頁自己的 openOnlineReport（和點「訂單編號」連結一模一樣：開 onLineReport
// 新視窗、送出 poNo）→ 讓新視窗自己跑完（2026/12/21 實測：先回一個中間網頁，網頁再送到 OnLineReportService.do
// 產生 PDF）→ 列出新視窗的每個請求和中間網頁的結構（表單、欄位名稱、框架，不印網頁文字）→ PDF 存在這台主機的
// output/order-pdfs/（權限 600，不進 git，不上傳到別的地方）→ 不管有沒有拿到 PDF，都再查一次，比對兩欄。
// 唯讀保護只放行查詢、指定的這幾張 PO 的打開 PDF（每張一次）、打開時的報表服務（OnLineReportService.do、
// OnlineReportServlet，每張最多 3 次）、和新視窗叫結果頁重新查一次（XXX!showList.action）；不寫 ERP、不推 Telegram。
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
import { maskDetail } from "./lib/recon-detail.mjs";
import {
  OPENER_REFRESH_DENY,
  OPENER_REFRESH_POST,
  OPEN_REPORT_POST,
  QUERY_PAGES,
  REPORT_SERVICE_DENY,
  REPORT_SERVICE_POST,
  describeHtml,
  isViewed,
  openReportChecks,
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
/** 點開後最多等多久拿到 PDF；新視窗安靜這麼久也不再等 */
export const PDF_WAIT_MS = 60_000;
export const IDLE_MS = 20_000;
/** 報告最多列幾個請求 */
const MAX_EVENTS = 15;
/** 這幾種請求才讀內容（看是不是 PDF、網頁結構）；圖片、CSS、程式檔只記網址 */
const BODY_TYPES = new Set(["document", "xhr", "fetch", "other"]);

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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isPdfBuffer = (buffer) => buffer.subarray(0, 5).toString("latin1") === "%PDF-";

/** 網頁內容依 content-type 的編碼解成文字（特力舊系統可能是 Big5），不認得的編碼用 UTF-8 */
function decodeHtml(buffer, contentType) {
  const charset = (/charset=["']?([\w-]+)/i.exec(contentType || "") || [])[1];
  try {
    return new TextDecoder(charset || "utf-8").decode(buffer);
  } catch {
    return new TextDecoder("utf-8").decode(buffer);
  }
}

/**
 * 點開一張單時，看著新視窗跑完：記下每個請求（主頁面背景的請求不算）、讀網頁結構、抓第一個 PDF
 * （直接回 PDF 或變成下載都抓得到）。PDF 只放在記憶體，由呼叫端決定存不存。
 * @param {{ context: import('playwright').BrowserContext, page: import('playwright').Page, origin: string, po: string, maxBytes?: number }} p
 */
export function startReportWatch({ context, page, origin, po, maxBytes = MAX_PDF_BYTES }) {
  const popups = new Set();
  const pending = new Set();
  // 唯讀保護代送、已經看過內容的請求（回應事件就不再讀一次）
  const inspected = new WeakSet();
  const watch = { events: [], notes: [], pdf: null, tooLarge: 0, popupCount: 0 };
  let lastActivity = Date.now();

  const track = (promise) => {
    const p = promise.catch(() => {});
    pending.add(p);
    p.finally(() => pending.delete(p));
  };
  const keepPdf = (buffer, from) => {
    if (watch.pdf) return;
    if (buffer.length > maxBytes) watch.tooLarge = buffer.length;
    else watch.pdf = { buffer, from };
  };

  /** 這個請求是不是點開這張單引起的（新視窗裡的，或打開 PDF、報表服務本身）；主頁面背景的請求不算 */
  const related = (request) => {
    try {
      const url = new URL(request.url());
      if (url.origin !== origin) return false;
      if (OPEN_REPORT_POST.test(url.pathname) || REPORT_SERVICE_POST.test(url.pathname)) return true;
      return request.frame().page() !== page;
    } catch {
      return false; // service worker 之類沒有 frame
    }
  };
  const describe = (entry, body, contentType) => {
    if (!/html/i.test(entry.type) || !body.length) return;
    track(
      page.evaluate(describeHtml, { html: decodeHtml(body, contentType), po }).then(
        (html) => {
          entry.html = html;
        },
        () => {
          entry.note = "網頁結構讀不出來";
        },
      ),
    );
  };

  /** 唯讀保護要不要代送這個請求（拿到瀏覽器會吃掉的原始內容，例如新視窗裡的 PDF） */
  watch.wants = (request) => related(request) && BODY_TYPES.has(request.resourceType());
  /** 唯讀保護代送後交過來的回應 */
  watch.inspect = ({ request, status, headers, body }) => {
    inspected.add(request);
    lastActivity = Date.now();
    const contentType = headers["content-type"] || "";
    const entry = { method: request.method(), url: request.url(), status, type: contentType.split(";")[0].trim(), size: body.length, isPdf: isPdfBuffer(body), html: null, note: "" };
    watch.events.push(entry);
    if (entry.isPdf) keepPdf(body, "回應");
    else describe(entry, body, contentType);
  };

  const onResponse = (response) =>
    track(
      (async () => {
        const request = response.request();
        if (inspected.has(request) || !related(request)) return;
        lastActivity = Date.now();
        const contentType = response.headers()["content-type"] || "";
        const type = contentType.split(";")[0].trim();
        const entry = { method: request.method(), url: response.url(), status: response.status(), type, size: null, isPdf: false, html: null, note: "" };
        watch.events.push(entry);
        if (response.status() >= 300 && response.status() < 400) return;
        if (!BODY_TYPES.has(request.resourceType()) && !/pdf|octet-stream/i.test(type)) return;
        let buffer;
        try {
          buffer = await response.body();
        } catch {
          entry.note = "讀不到內容，可能變成下載";
          return;
        }
        entry.size = buffer.length;
        entry.isPdf = isPdfBuffer(buffer);
        if (entry.isPdf) keepPdf(buffer, "回應");
        else describe(entry, buffer, contentType);
      })(),
    );

  const onDownload = (download) => {
    lastActivity = Date.now();
    track(
      (async () => {
        const entry = { download: true, url: download.url(), name: download.suggestedFilename(), size: null, isPdf: false, note: "" };
        watch.events.push(entry);
        const file = await download.path().catch(() => null);
        if (!file) {
          entry.note = `下載失敗：${redactText((await download.failure().catch(() => null)) || "原因不明")}`;
          return;
        }
        const buffer = fs.readFileSync(file);
        entry.size = buffer.length;
        entry.isPdf = isPdfBuffer(buffer);
        if (entry.isPdf) keepPdf(buffer, "下載");
        await download.delete().catch(() => {});
      })(),
    );
  };

  const onDialog = async (dialog) => {
    watch.notes.push(`新視窗跳出對話框（已關閉）：${maskDetail(dialog.message()).slice(0, 120)}`);
    await dialog.dismiss().catch(() => {});
  };

  context.on("response", onResponse);
  page.on("download", onDownload);

  /** 新視窗（context 的 page 事件交給這裡）：掛上下載、對話框 */
  watch.addPopup = (popup) => {
    if (popups.has(popup)) return;
    popups.add(popup);
    watch.popupCount++;
    lastActivity = Date.now();
    popup.on("download", onDownload);
    popup.on("dialog", onDialog);
  };

  /** 等到拿到 PDF、超過 timeout，或新視窗安靜 idle 毫秒（而且沒有正在讀的回應、下載） */
  watch.waitForPdf = async ({ timeout = PDF_WAIT_MS, idle = IDLE_MS } = {}) => {
    const started = Date.now();
    while (!watch.pdf && !watch.tooLarge) {
      const now = Date.now();
      if (now - started >= timeout) break;
      if (now - lastActivity >= idle && !pending.size) break;
      await sleep(200);
    }
    return watch.pdf;
  };

  /** 停止監看：關掉新視窗、拿掉監聽，等正在讀的回應（最多 10 秒） */
  watch.stop = async () => {
    for (const popup of popups) await popup.close().catch(() => {});
    await Promise.race([Promise.allSettled([...pending]), sleep(10_000)]);
    context.off("response", onResponse);
    page.off("download", onDownload);
  };
  return watch;
}

/** 一個請求（或下載）在報告裡的幾行；網址去掉參數，網頁只列結構，不列文字和欄位值 */
export function formatEvent(entry, { user } = {}) {
  const size = entry.size === null ? "" : `，${kb(entry.size)}`;
  const pdf = entry.isPdf ? "，是 PDF ✅" : "";
  const note = entry.note ? `（${entry.note}）` : "";
  // 檔名可能有客人姓名，只列副檔名
  if (entry.download) {
    const ext = (/\.([A-Za-z0-9]{1,5})$/.exec(entry.name || "") || [])[1];
    return [`下載：${stripUrl(entry.url)}，檔名${ext ? `是 .${ext.toLowerCase()} 檔` : "沒有副檔名"}${size}${pdf}${note}`];
  }
  const out = [`請求：${entry.method} ${stripUrl(entry.url)} → ${entry.status} ${entry.type || "（沒寫類型）"}${size}${pdf}${note}`];
  const html = entry.html;
  if (!html) return out;
  const sub = (text) => out.push(`　${text}`);
  sub(`網頁標題「${maskDetail(html.title, { user }) || "（沒有）"}」`);
  if (html.frames.length) sub(`框架：${html.frames.map((f) => `${maskDetail(f.name) || "（沒名稱）"} → ${stripUrl(f.src) || "（空白）"}`).join("、")}`);
  for (const form of html.forms) {
    const fields = form.fields.map((f) => `${maskDetail(f.name)}（${f.type}，${f.kind}）`).join("、") || "（沒有）";
    sub(
      `表單 ${maskDetail(form.name) || "（沒名稱）"}：${form.method} ${stripUrl(form.action) || "（同一頁）"}${form.target ? `，送到視窗 ${maskDetail(form.target)}` : ""}；欄位 ${fields}`,
    );
  }
  if (html.scripts.length) sub(`外部程式：${html.scripts.map((s) => stripUrl(s)).join("、")}`);
  for (const text of html.lines.slice(0, 20)) sub(`程式：${maskDetail(text, { user })}`);
  return out;
}

/**
 * 主要流程（測試直接呼叫）。回傳報告物件，交給 formatProbeReport。
 * @param {{ config: object, specs: {action: string, po: string, date: string}[], outputDir: string, log?: Function, wait?: { timeout?: number, idle?: number } }} p
 */
export async function runOrderPdfProbe({ config, specs, outputDir, log = progress, wait = {} }) {
  const { user } = config;
  const report = { items: specs.map((spec) => ({ ...spec, lines: [], result: null })), violations: [], allowed: new Map(), notes: [] };
  let target = null;
  let activeWatch = null;
  const opened = new Map();
  const reports = new Map();
  const actions = [...new Set(specs.map((s) => s.action))];
  const allowPosts = [...actions.map((action) => QUERY_PAGES[action].post), OPEN_REPORT_POST, REPORT_SERVICE_POST, OPENER_REFRESH_POST];
  const denyRules = [
    ...actions.map((action) => ({ path: QUERY_PAGES[action].post, body: QUERY_PAGES[action].deny })),
    { path: REPORT_SERVICE_POST, body: REPORT_SERVICE_DENY },
    { path: OPENER_REFRESH_POST, body: OPENER_REFRESH_DENY },
  ];

  await withTestriteSession(
    config,
    async ({ context, page, guard }) => {
      report.violations = guard.violations;
      report.allowed = guard.allowed;
      // 點開時開的新視窗交給監看；其他時候開的新視窗直接關掉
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

      for (const item of report.items) {
        const line = (text) => item.lines.push(text);
        const { name } = QUERY_PAGES[item.action];
        if (guard.violations.length) {
          item.result = { icon: "⏸️", kind: "skipped", text: "唯讀保護擋下了請求，後面的不處理" };
          continue;
        }
        let range;
        let before;
        let sent = false;
        try {
          range = queryWindow(item.date);
          line(`特力查詢：「${name}」下單日期 ${range.startDate} ～ ${range.endDate}`);
          log(`${item.po}：在特力「${name}」查詢`);
          before = await queryOrderPage(page, config, item.action, { po: item.po, ...range });
          if (!before.row.found) throw new Error("查詢結果找不到這張 PO（下單日期可能不對，或不在這一頁）");
          line(`點開前：下單日期 ${rowValue(before.row, "下單日期") || "（空白）"}、${rowText(before.row, { user })}`);
          if (!isViewed(before.row)) {
            item.result = { icon: "⏭️", kind: "skipped", text: "瀏覽狀態不是 Y，沒有點開（不能動到「未開啟訂單」）" };
            continue;
          }
          const hasLink = await before.frame.evaluate(() => typeof window.openOnlineReport === "function").catch(() => false);
          if (!hasLink) throw new Error("結果頁沒有 openOnlineReport（頁面可能改版了），沒有點開");

          log(`${item.po}：點開 PDF（呼叫結果頁的 openOnlineReport，和點「訂單編號」連結一樣），等新視窗跑完`);
          const watch = startReportWatch({ context, page, origin: new URL(before.frame.url()).origin, po: item.po });
          activeWatch = watch;
          target = { action: item.action, po: item.po };
          sent = true;
          try {
            await before.frame.evaluate((po) => window.openOnlineReport(po), item.po);
            await watch.waitForPdf(wait);
          } finally {
            await watch.stop();
            activeWatch = null;
            target = null;
            line(`新視窗：${watch.popupCount} 個（看完已關閉）`);
            const lines = watch.events.slice(0, MAX_EVENTS).flatMap((entry) => formatEvent(entry, { user }));
            for (const text of lines) line(text);
            if (watch.events.length > MAX_EVENTS) line(`（還有 ${watch.events.length - MAX_EVENTS} 個請求沒有列出）`);
            for (const note of watch.notes) line(note);
          }
          if (watch.tooLarge) throw new Error(`PDF 太大（${kb(watch.tooLarge)}），沒有存`);
          if (!watch.pdf) throw new Error("沒有拿到 PDF");

          const { buffer, from } = watch.pdf;
          const info = pdfInfo(buffer);
          fs.mkdirSync(outputDir, { recursive: true, mode: 0o700 });
          const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
          const file = path.join(outputDir, `${item.po}-${stamp}.pdf`);
          fs.writeFileSync(file, buffer, { mode: 0o600 });
          item.saved = file;
          line(
            `PDF（從${from}拿到）：${info.pages ? `${info.pages} 頁` : "讀不到頁數"}，${kb(info.size)}${info.producer ? `，產生工具 ${redactText(info.producer, { user })}` : ""}${info.createdAt ? `，產生時間 ${info.createdAt}` : ""}，SHA-256 ${info.sha256.slice(0, 12)}`,
          );
          line(`存在這台主機：${path.relative(process.cwd(), file) || file}（權限 600）`);
          item.result = { icon: "✅", kind: "done", text: "拿到 PDF" };
        } catch (error) {
          item.result = { icon: "❌", kind: "failed", text: redactText(error.message.split("\n")[0], { user }) };
        }

        // 有點開（不管有沒有拿到 PDF）就再查一次，看列印時間和瀏覽狀態有沒有變
        if (!sent) continue;
        try {
          log(`${item.po}：重新查詢，看列印時間和瀏覽狀態有沒有變`);
          const after = await queryOrderPage(page, config, item.action, { po: item.po, ...range });
          if (!after.row.found) {
            line("點開後：重新查詢找不到這張 PO，沒辦法比對");
          } else {
            const changes = ["列印時間", "瀏覽狀態", "驗收狀態"].map((label) => compareCell(label, before.row, after.row)).filter(Boolean);
            line(`點開後：${changes.join("、")}`);
          }
        } catch (error) {
          line(`點開後：重新查詢失敗（${redactText(error.message.split("\n")[0], { user })}）`);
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
