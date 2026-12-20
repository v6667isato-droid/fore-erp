#!/usr/bin/env node
// 第 1 步：登入＋選單偵察。
//
// 只讀選單文字、頁面標題、表單欄位名稱和表頭，不讀任何資料列，也不按任何按鈕
// （唯一的點擊是展開「財務管理」選單和選單連結）。輸出會遮掉帳號、金額和網址參數，
// 可以直接貼給 Claude。結果同時存到 output/recon-*.txt。
//
// 用法：npm run recon
//       npm run recon -- --pages A.action,B.action          只看指定頁面
//       npm run recon -- --pages A.action --detail           另外列出表單送出網址、檔案欄位、按鈕背後的 JavaScript
//                                                            （用來找出「哪個按鈕、哪個請求會寫入特力」，一樣不按按鈕）
//       npm run recon -- --pages 廠送PO單查詢 --detail       不知道網址時寫選單上的名稱，登入後從選單找出對應的頁面
//       npm run recon -- --pages DeliveryPoReport.action --detail --query-po 1053334890
//           「廠送PO單」用「訂單進階查詢」查這一張 PO，只按一次「查詢」，再讀結果頁（每列的上傳按鈕在結果頁才有）。
//           Patrick 2026/12/16 同意；唯讀保護只放行這一頁的查詢，送出內容像列印、上傳、刪除、更新的照樣擋下。
//       npm run recon -- --pages DeliveryPoReport.action --detail --query-po 1053334965 --query-date 2026/10/08
//           查詢預設只查最近兩個月下的單；較早的單要指定下單日期（起訖都填這一天）。
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { BOT_DIR, getTestriteConfig } from "./lib/env.mjs";
import { PORTAL_READY_TEXT, withTestriteSession } from "./lib/session.mjs";
import { redactText, stripUrl } from "./lib/redact.mjs";
import { clickButton, openLegacyFrame, waitForStable } from "./lib/legacy.mjs";
import { extractDetail, formatDetail, maskDetail } from "./lib/recon-detail.mjs";

/** 對帳要用到的頁面（路徑在 #/portal/tlwhome/ 底下） */
export const TARGET_PAGES = [
  { name: "訂單狀態查詢", action: "InvPoStatusQuery.action" },
  { name: "銀行電匯對帳單", action: "PayBankReport.action" },
  { name: "應付帳款對帳單", action: "PayReport.action" },
  { name: "平台交易費彙總表", action: "SupplierFeeSummaryReport.action" },
  { name: "每週到貨率暨延誤交貨扣款明細表", action: "WeeklyRateReport.action" },
  { name: "我的報表", action: "ReportQueue.action" },
];

/** 之後可能用到的頁面（用 --pages 指定才看）：預計交貨日期（異常 B）、折讓退回 */
export const EXTRA_PAGES = [
  { name: "訂貨單資料下載", action: "PoEdi.action" },
  { name: "訂單逾期報表", action: "PoPastReport.action" },
  { name: "訂單報表", action: "PoDetailReport.action" },
  { name: "扣款多退少補明細表", action: "DeductDiffReport.action" },
  // 簽收單（第 3 步偵察，搭配 --detail）
  { name: "廠送PO單送貨(簽收)附件匯入", action: "DeliveryPoReportAttachImport.action" },
  { name: "訂單附件查詢", action: "PoAttachmentQuery.action" },
  { name: "廠送PO單", action: "DeliveryPoReport.action" },
];

const KNOWN_PAGES = [...TARGET_PAGES, ...EXTRA_PAGES];

// ---- 以下三個函式會被送進瀏覽器（或 iframe）裡執行，不能引用外部變數 ----

/** 頁面結構：標題、欄位、按鈕文字、表頭。不讀資料列內容 */
function extractStructure() {
  const clean = (s) => (s || "").replace(/\s+/g, " ").trim();
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && st.visibility !== "hidden" && st.display !== "none";
  };
  const labelOf = (el) => {
    // 勾選框和單選鈕的說明文字通常緊接在後面（例如「<input type=checkbox> 訂單未驗收」）
    if (el.type === "checkbox" || el.type === "radio") {
      if (el.id) {
        const l = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
        if (l && clean(l.textContent)) return clean(l.textContent);
      }
      let next = el.nextSibling;
      while (next && !clean(next.textContent) && !(next.matches && next.matches("input, select"))) next = next.nextSibling;
      if (next && !(next.matches && next.matches("input, select"))) return clean(next.textContent).slice(0, 40);
    }
    if (el.id) {
      const l = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (l && clean(l.textContent)) return clean(l.textContent);
    }
    const wrap = el.closest("label");
    if (wrap && clean(wrap.textContent)) return clean(wrap.textContent);
    const cell = el.closest("td,th");
    if (cell) {
      let p = cell.previousElementSibling;
      while (p && !clean(p.textContent)) p = p.previousElementSibling;
      if (p) return clean(p.textContent);
    }
    // 緊鄰在欄位前面的文字（含純文字節點，例如「週次 <select>」）
    let prev = el.previousSibling;
    while (prev && !clean(prev.textContent)) prev = prev.previousSibling;
    if (prev) return clean(prev.textContent).slice(-40);
    return clean(el.getAttribute("placeholder") || el.getAttribute("title") || el.getAttribute("aria-label") || "");
  };
  // 資料列：在有表頭（th）的表格裡、自己沒有 th 的列。前一格是資料，不能當標籤。
  // 資料格裡再包一層表格時往外找，直到碰到有表頭的那層表格
  const ownTh = (table) => [...table.rows].some((r) => [...r.cells].some((c) => c.tagName === "TH"));
  const inDataRow = (el) => {
    for (let tr = el.closest("tr"); tr; tr = tr.parentElement && tr.parentElement.closest("tr")) {
      const table = tr.closest("table");
      if (!table) return false;
      if (ownTh(table)) return ![...tr.cells].some((c) => c.tagName === "TH");
    }
    return false;
  };
  const controls = [...document.querySelectorAll("input, select, textarea")]
    .filter((el) => el.type !== "hidden" && !["button", "submit", "image", "reset"].includes(el.type) && visible(el))
    .map((el) => ({
      tag: el.tagName.toLowerCase(),
      type: el.tagName === "INPUT" ? el.type : "",
      id: el.id || "",
      name: el.name || "",
      ngModel: el.getAttribute("ng-model") || el.getAttribute("formcontrolname") || "",
      label: labelOf(el).slice(0, 40),
      readonly: el.readOnly === true,
      disabled: el.disabled === true,
      checked: el.type === "checkbox" || el.type === "radio" ? el.checked : undefined,
      options: el.tagName === "SELECT" ? [...el.options].map((o) => clean(o.textContent)) : undefined,
      selected: el.tagName === "SELECT" ? clean(el.options[el.selectedIndex]?.textContent) : undefined,
      inDataRow: inDataRow(el),
    }));
  const buttons = [
    ...document.querySelectorAll(
      'button, input[type="button"], input[type="submit"], input[type="image"], input[type="reset"], a.btn, [role="button"]',
    ),
  ]
    .filter(visible)
    .map((el) => {
      const text = clean(el.textContent) || clean(el.value) || clean(el.title) || clean(el.alt);
      if (text) return text;
      const src = el.getAttribute("src") || el.querySelector("img")?.getAttribute("src") || "";
      return src ? `(圖示 ${src.split("/").pop().split("?")[0]})` : "";
    })
    .filter(Boolean);
  const headers = [...document.querySelectorAll("th")].filter(visible).map((th) => clean(th.textContent)).filter(Boolean);
  const headings = [...document.querySelectorAll('h1, h2, h3, h4, legend, .title, .breadcrumb, [class*="title"]')]
    .filter(visible)
    .map((h) => clean(h.textContent))
    .filter((t) => t && t.length <= 60);
  const tables = [...document.querySelectorAll("table")].filter(visible).map((t) => t.rows.length);
  const hiddenNames = [...document.querySelectorAll('input[type="hidden"]')].map((el) => el.name || el.id).filter(Boolean);
  const errorTexts = [...document.querySelectorAll("body *")]
    .filter((el) => el.children.length === 0 && /系統錯誤|錯誤|Exception|Error/.test(el.textContent || "") && visible(el))
    .map((el) => clean(el.textContent))
    .filter((t) => t.length <= 120)
    .slice(0, 5);
  return {
    title: clean(document.title),
    headings: [...new Set(headings)].slice(0, 10),
    controls,
    buttons: [...new Set(buttons)].slice(0, 40),
    headers: [...new Set(headers)].slice(0, 80),
    tables,
    hiddenNames: [...new Set(hiddenNames)].slice(0, 40),
    errorTexts,
  };
}

/** 所有連結的文字和 href（之後由 Node 端遮蔽網址參數） */
function extractLinks() {
  const clean = (s) => (s || "").replace(/\s+/g, " ").trim();
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
  };
  return [...document.querySelectorAll("a")]
    .map((a) => ({
      text: clean(a.textContent),
      href: a.getAttribute("href") || "",
      click: (a.getAttribute("ng-click") || a.getAttribute("onclick") || "").slice(0, 120),
      visible: visible(a),
    }))
    .filter((l) => l.text);
}

/** 找出文字剛好是 menuText 的節點，列出它所在選單區塊裡的所有項目 */
function extractMenuSubtree(menuText) {
  const clean = (s) => (s || "").replace(/\s+/g, " ").trim();
  const ownText = (el) =>
    clean([...el.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent).join(" "));
  const anchors = [...document.querySelectorAll("body *")].filter((el) => ownText(el) === menuText);
  if (!anchors.length) return null;
  const node = anchors[0];
  const container = node.closest("li") || node.parentElement;
  const items = [];
  for (const el of container.querySelectorAll("*")) {
    const text = ownText(el);
    if (!text || text === menuText) continue;
    const link = el.closest("a");
    items.push({
      text,
      href: link?.getAttribute("href") || "",
      click: (link?.getAttribute("ng-click") || el.getAttribute("ng-click") || "").slice(0, 120),
    });
  }
  return { containerTag: container.tagName.toLowerCase(), items };
}

// ---- Node 端 ----

function formatControl(c, user) {
  const kind = c.tag === "input" ? `input[${c.type}]` : c.tag;
  const ids = [c.id && `id=${c.id}`, c.name && `name=${c.name}`, c.ngModel && `model=${c.ngModel}`].filter(Boolean).join(" ");
  const flags = [c.readonly && "唯讀", c.disabled && "停用", c.checked === true && "已勾", c.checked === false && "未勾"]
    .filter(Boolean)
    .join("、");
  let line = `${kind} ${ids}`.trim();
  if (c.label) line += ` 標籤「${redactText(c.label, { user })}」`;
  if (flags) line += ` ${flags}`;
  if (c.options) {
    const opts = c.options.map((o) => redactText(o, { user }));
    const shown = opts.length > 15 ? [...opts.slice(0, 8), "…", ...opts.slice(-4)] : opts;
    line += ` 選項(${opts.length})：${shown.join(" / ")}`;
    if (c.selected) line += `（目前：${redactText(c.selected, { user })}）`;
  }
  return line;
}

function formatLink(l, user) {
  const target = l.href && l.href !== "#" && !l.href.startsWith("javascript") ? stripUrl(l.href) : "";
  const click = l.click ? `（點擊：${redactText(l.click, { user })}）` : "";
  return `${redactText(l.text, { user })}${target ? `  →  ${target}` : ""}${click}`;
}

async function describeFrames(page, out, user, { detail = false, requests = [] } = {}) {
  for (const frame of page.frames()) {
    const url = frame.url();
    if (!url || url === "about:blank") continue;
    let s;
    try {
      s = await frame.evaluate(extractStructure);
    } catch (error) {
      out.push(`  [框架] ${stripUrl(url)}：讀取失敗（${redactText(error.message.split("\n")[0], { user })}）`);
      continue;
    }
    out.push(`  [${frame === page.mainFrame() ? "主框架" : "iframe"}] ${stripUrl(url)}`);
    if (s.title) out.push(`    標題：${redactText(s.title, { user })}`);
    if (s.headings.length) out.push(`    小標：${s.headings.map((t) => redactText(t, { user })).join(" / ")}`);
    if (s.controls.length) {
      out.push("    欄位：");
      const rowGroups = new Map();
      for (const c of s.controls) {
        if (!c.inDataRow) {
          out.push(`      - ${formatControl(c, user)}`);
          continue;
        }
        // 資料列裡的欄位（例如每列一個選檔案）：合併成一行，不印標籤和選項（那是資料）
        const kind = c.tag === "input" ? `input[${c.type}]` : c.tag;
        const key = `${kind} ${c.name.replace(/\d+/g, "N")}`;
        rowGroups.set(key, (rowGroups.get(key) || 0) + 1);
      }
      for (const [key, count] of rowGroups) out.push(`      - ${maskDetail(key, { user })}（資料列裡，共 ${count} 個）`);
    }
    if (s.buttons.length) out.push(`    按鈕：${s.buttons.map((t) => redactText(t, { user })).join(" / ")}`);
    if (s.headers.length) out.push(`    表頭：${s.headers.map((t) => redactText(t, { user })).join(" / ")}`);
    if (s.tables.length) out.push(`    表格：${s.tables.length} 個（列數 ${s.tables.join("、")}，不讀內容）`);
    if (s.hiddenNames.length) out.push(`    隱藏欄位名稱：${s.hiddenNames.join(", ")}`);
    if (s.errorTexts.length) out.push(`    ⚠️ 頁面錯誤文字：${s.errorTexts.map((t) => redactText(t, { user })).join(" / ")}`);
    // 細節只看舊系統頁面（/TLW/），入口網站本身的 Angular 程式不看
    if (detail && /\/TLW\//.test(url) && !/KeyClockLogin/.test(url)) {
      try {
        out.push(...formatDetail(await frame.evaluate(extractDetail), { user, requests }));
      } catch (error) {
        out.push(`    細節讀取失敗（${redactText(error.message.split("\n")[0], { user })}）`);
      }
    }
  }
}

async function collectLinks(page) {
  const all = [];
  for (const frame of page.frames()) {
    const links = await frame.evaluate(extractLinks).catch(() => []);
    all.push(...links);
  }
  return all;
}

const linkKey = (l) => `${l.text}|${l.href}|${l.click}`;

const actionOfHref = (href) => (String(href).match(/tlwhome\/([^?#/]+\.action)/) || [])[1] || "";

/** 用選單上的名稱找頁面（先找完全相同的，再找包含的），回傳 action 或 null */
async function resolveMenuAction(page, text) {
  const links = (await collectLinks(page)).filter((l) => actionOfHref(l.href));
  const hit = links.find((l) => l.text === text) || links.find((l) => l.text.includes(text));
  return hit ? actionOfHref(hit.href) : null;
}

/** --query-po：只在「廠送PO單」查一次 */
export const DELIVERY_PO_ACTION = "DeliveryPoReport.action";
/** 查詢只放行這個路徑（表單送回同一頁） */
export const DELIVERY_PO_QUERY_POST = /^\/TLW\/DeliveryPoReport\.action$/;
/** 放行的查詢裡，送出內容像列印、上傳、刪除、更新、儲存、匯入的照樣擋下 */
export const DELIVERY_PO_QUERY_DENY = /列印|print|upload|上傳|delete|刪除|remove|update|更新|save|儲存|import|匯入/i;

/** 在「廠送PO單」的查詢表單選「訂單進階查詢」、填 PO 號區間（直接設值，不觸發廠編檢查之類的事件） */
function fillDeliveryPoQuery({ po, date }) {
  const byId = (id) => {
    const el = document.getElementById(id);
    if (!el) throw new Error(`找不到欄位 #${id}`);
    return el;
  };
  byId("isNewFormN").checked = true;
  byId("startPoNo").value = po;
  byId("endPoNo").value = po;
  // 指定下單日期時起訖都填這一天（日期欄是唯讀的日曆欄，直接設值；查詢條件選「下單日期」）
  if (date) {
    const type = byId("dateType");
    const orderDate = [...type.options].find((o) => /下單/.test(o.textContent));
    if (!orderDate) throw new Error("找不到「下單日期」的查詢條件");
    type.value = orderDate.value;
    byId("startDate").value = date;
    byId("endDate").value = date;
  }
}

/** YYYY/MM/DD 而且是真的日期 */
function isValidDate(text) {
  const m = /^(\d{4})\/(\d{2})\/(\d{2})$/.exec(text);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
}

/** mainForm 會送出的欄位值（不含按鈕、檔案；單選／勾選只取有勾的） */
function readMainFormValues() {
  const form = document.forms.mainForm;
  if (!form) return [];
  return [...form.elements]
    .filter((el) => el.name && !["submit", "button", "reset", "image", "file"].includes(el.type))
    .filter((el) => !["radio", "checkbox"].includes(el.type) || el.checked)
    .map((el) => ({ name: el.name, value: String(el.value || "").trim().slice(0, 60) }));
}

/** 細節模式：選單裡和簽收單有關的連結（只列文字和路徑，不點） */
const DETAIL_MENU_PATTERN = /附件|簽收|廠送|安運|圖片|照片/;

/**
 * 偵察。pages 有給的話只看那幾頁（跳過選單），否則看選單＋TARGET_PAGES。
 * detail：另外列出表單送出網址、檔案欄位、按鈕背後的 JavaScript（一樣不按按鈕）。
 * queryPo：「廠送PO單」用「訂單進階查詢」查這一張 PO，只按一次「查詢」，再讀結果頁。
 * queryDate：那張 PO 的下單日期（YYYY/MM/DD）；查詢預設只查最近兩個月，較早的單要指定。
 * @param {{ pages?: {name: string, action: string}[], detail?: boolean, queryPo?: string, queryDate?: string }} options
 */
export async function runRecon(config, { pages, detail = false, queryPo = "", queryDate = "" } = {}) {
  if (queryPo && !/^\d{10}$/.test(queryPo)) throw new Error("--query-po 要是 10 碼 PO 號");
  if (queryDate && !queryPo) throw new Error("--query-date 要搭配 --query-po");
  if (queryDate && !isValidDate(queryDate)) throw new Error("--query-date 要是 YYYY/MM/DD 格式的日期，例如 2026/10/08");
  if (queryPo && !pages?.some((p) => p.action === DELIVERY_PO_ACTION)) {
    throw new Error(`--query-po 只能搭配 --pages ${DELIVERY_PO_ACTION}`);
  }
  const { user } = config;
  const targets = pages?.length ? pages : TARGET_PAGES;
  let violations = [];
  let allowed = new Map();
  const out = [];
  const notes = [];
  const nonGet = new Set();
  // 每頁載入時的網路請求（--detail 才列）：頁面、AJAX，不含圖片、CSS、script
  let pageRequests = [];
  const now = new Date().toLocaleString("zh-TW", { timeZone: "Asia/Taipei", hour12: false });
  out.push(`特力後台偵察結果（${now} 台北時間）`);
  out.push("※ 只含選單文字、頁面標題、欄位名稱和表頭；已遮蔽帳號、金額和網址參數，不含任何資料列");
  if (detail) out.push("※ 細節模式：另外列出表單送出網址、檔案欄位和按鈕背後的程式（只讀原始碼，沒有按任何按鈕；8 位以上的數字已遮蔽）");
  out.push("");

  await withTestriteSession(
    config,
    async ({ context, page, guard }) => {
      violations = guard.violations;
      allowed = guard.allowed;
      // 報表 PDF 等彈出視窗：記下來就關掉（主頁面本身不算）
      context.on("page", async (popup) => {
        if (popup === page) return;
        notes.push(`開了新視窗（已關閉）：${stripUrl(popup.url())}`);
        await popup.close().catch(() => {});
      });
      page.on("dialog", async (dialog) => {
        notes.push(`對話框（已關閉）：${redactText(dialog.message(), { user })}`);
        await dialog.dismiss().catch(() => {});
      });

      out.push("== 登入 ==");
      out.push(`✅ 登入成功，網址：${stripUrl(page.url())}`);
      out.push(`頁面標題：${redactText(await page.title(), { user })}`);
      out.push("");

      // 1. 「財務管理」選單：展開前後各抓一次（只看指定頁面時跳過）
      if (!pages?.length) await reconMenu(page, out, user);
      if (detail) {
        await waitForStable(page);
        const related = (await collectLinks(page)).filter((l) => l.href.includes("#/portal/") && DETAIL_MENU_PATTERN.test(l.text));
        out.push("== 選單裡和附件、簽收、廠送有關的連結（只列出來，沒有點）==");
        for (const line of new Set(related.map((l) => formatLink(l, user)))) out.push(`- ${line}`);
        if (!related.length) out.push("（沒有）");
        out.push("");
      }

      // 2. 逐頁偵察
      for (const target of targets) {
        if (!target.action) {
          // 用選單名稱指定的頁面：從選單找出網址
          const action = await resolveMenuAction(page, target.name);
          if (!action) {
            out.push(`== 頁面：${target.name} ==`);
            out.push(`⚠️ 選單裡找不到「${target.name}」，請改用網址（XXX.action）指定`);
            out.push("");
            continue;
          }
          target.action = action;
        }
        out.push(`== 頁面：${target.name}（${target.action}）==`);
        pageRequests = [];
        // 和正式爬蟲用同一套開頁面的方式（網址直達，不行再點選單）
        try {
          await openLegacyFrame(page, config, target.action);
        } catch (error) {
          out.push(`⚠️ ${redactText(error.message, { user })}`);
          for (const line of String(error.details || "").split("\n").filter(Boolean)) out.push(`  ${redactText(line, { user })}`);
        }
        await waitForStable(page);
        out.push(`網址：${stripUrl(page.url())}`);
        // 先記下載入時的請求，再讀細節（細節會用 GET 讀 script 檔，那些不算）
        await describeFrames(page, out, user, { detail, requests: [...pageRequests] });
        out.push("");

        if (queryPo && target.action === DELIVERY_PO_ACTION) {
          out.push("== 「廠送PO單」查一次：訂單進階查詢，指定的 PO（只按「查詢」，結果頁的按鈕都不按）==");
          const frame = page.frames().find((f) => /\/TLW\/DeliveryPoReport[.!]/.test(f.url()));
          if (!frame) {
            out.push("⚠️ 找不到「廠送PO單」的框架，沒有查詢");
            out.push("");
            continue;
          }
          try {
            await frame.evaluate(fillDeliveryPoQuery, { po: queryPo, date: queryDate });
            // 送出前的查詢條件（PO 號、廠編之類 8 位以上的數字會遮掉）：查不到資料時用來對照畫面上的手動查詢
            const values = await frame.evaluate(readMainFormValues);
            out.push(`送出前的查詢條件：${values.map((v) => `${v.name} = ${v.value ? maskDetail(v.value, { user }) : "（空白）"}`).join("、")}`);
            pageRequests = [];
            await clickButton(frame, "查詢");
          } catch (error) {
            out.push(`⚠️ 查詢失敗：${redactText(error.message.split("\n")[0], { user })}`);
            out.push("");
            continue;
          }
          await waitForStable(page);
          out.push(`網址：${stripUrl(page.url())}`);
          await describeFrames(page, out, user, { detail, requests: [...pageRequests] });
          out.push("");
        }
      }
    },
    {
      // --query-po：只放行「廠送PO單」那一次查詢
      allowPosts: queryPo ? [DELIVERY_PO_QUERY_POST] : [],
      denyRules: queryPo ? [{ path: DELIVERY_PO_QUERY_POST, body: DELIVERY_PO_QUERY_DENY }] : [],
      setupContext: async (context) => {
        context.on("request", (request) => {
          if (request.method() !== "GET") nonGet.add(`${request.method()} ${stripUrl(request.url())}`);
          if (["document", "xhr", "fetch"].includes(request.resourceType())) {
            pageRequests.push(`${request.method()} ${stripUrl(request.url())}（${request.resourceType()}）`);
          }
        });
        context.on("download", () => notes.push("觸發了下載（不應該發生）"));
      },
    },
  );

  out.push("== 非 GET 的網路請求（只列方法和路徑，不含內容）==");
  if (nonGet.size) for (const line of nonGet) out.push(`- ${line}`);
  else out.push("（沒有）");
  out.push("");
  out.push("== 唯讀保護 ==");
  out.push(violations.length ? `⚠️ 擋下 ${violations.length} 個請求：${violations.join("、")}` : "沒有擋下任何請求 ✅（追蹤碼不算）");
  for (const [request, names] of allowed) {
    out.push(`放行的查詢：${request}（送出的欄位名稱：${names.join(", ") || "—"}）`);
  }
  out.push("");
  out.push("== 其他狀況 ==");
  if (notes.length) for (const n of notes) out.push(`- ${n}`);
  else out.push("（沒有）");

  return out.join("\n");
}

/** 「財務管理」選單和入口網站所有選單連結 */
async function reconMenu(page, out, user) {
  await waitForStable(page);
  const before = await collectLinks(page);
  let subtree = null;
  for (const frame of page.frames()) {
    subtree = await frame.evaluate(extractMenuSubtree, PORTAL_READY_TEXT).catch(() => null);
    if (subtree) break;
  }
  await page.getByText(PORTAL_READY_TEXT, { exact: true }).first().click();
  await waitForStable(page, 10_000);
  let subtreeAfter = null;
  for (const frame of page.frames()) {
    subtreeAfter = await frame.evaluate(extractMenuSubtree, PORTAL_READY_TEXT).catch(() => null);
    if (subtreeAfter) break;
  }
  const after = await collectLinks(page);

  out.push(`== 「${PORTAL_READY_TEXT}」選單（展開後）==`);
  const menu = subtreeAfter || subtree;
  if (menu && menu.items.length) {
    const seen = new Set();
    for (const item of menu.items) {
      const line = formatLink(item, user);
      if (seen.has(line)) continue;
      seen.add(line);
      out.push(`- ${line}`);
    }
  } else {
    out.push("（在選單區塊裡找不到子項目，請看下面「展開後新出現的連結」）");
  }
  out.push("");

  const visibleBefore = new Set(before.filter((l) => l.visible).map(linkKey));
  const appeared = after.filter((l) => l.visible && !visibleBefore.has(linkKey(l)));
  out.push("== 展開「財務管理」後新出現（或變成看得到）的連結 ==");
  if (appeared.length) {
    for (const line of new Set(appeared.map((l) => formatLink(l, user)))) out.push(`- ${line}`);
  } else {
    out.push("（沒有）");
  }
  out.push("");

  out.push("== 入口網站所有選單連結（#/portal/ 開頭）==");
  const portalLinks = [...new Set(after.filter((l) => l.href.includes("#/portal/")).map((l) => formatLink(l, user)))];
  for (const line of portalLinks) out.push(`- ${line}`);
  if (!portalLinks.length) out.push("（沒有，選單可能是用點擊事件切換，請看上面的「點擊」欄）");
  out.push("");
}

async function main() {
  const { values } = parseArgs({
    options: {
      pages: { type: "string", default: "" },
      detail: { type: "boolean", default: false },
      "query-po": { type: "string", default: "" },
      "query-date": { type: "string", default: "" },
    },
  });
  const pages = values.pages
    .split(/[,\s]+/)
    .filter(Boolean)
    // XXX.action 是網址；其他的當成選單上的名稱，登入後再找網址
    .map((entry) =>
      /\.action$/.test(entry)
        ? KNOWN_PAGES.find((p) => p.action === entry) || { name: entry, action: entry }
        : KNOWN_PAGES.find((p) => p.name === entry) || { name: entry, action: "" },
    );
  const config = getTestriteConfig();
  const report = await runRecon(config, { pages, detail: values.detail, queryPo: values["query-po"].trim(), queryDate: values["query-date"].trim() });
  const dir = process.env.TESTRITE_OUTPUT_DIR || path.join(BOT_DIR, "output");
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  const file = path.join(dir, `recon-${stamp}.txt`);
  fs.writeFileSync(file, `${report}\n`);
  console.log(report);
  console.log(`\n（同一份結果已存到 ${path.relative(process.cwd(), file) || file}）`);
  // 唯讀保護擋下請求時，結束碼 2（和其他指令一樣）
  if (report.includes("== 唯讀保護 ==\n⚠️")) process.exitCode = 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`❌ ${error.name === "LoginError" ? error.message : redactText(error.message.split("\n")[0])}`);
    process.exit(1);
  });
}
