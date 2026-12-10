// 訂單狀態查詢（InvPoStatusQuery.action）：每日檢查的資料來源。
// 不用排隊，按「查詢」直接出表格。未取消和已取消要各查一次（取消狀態只有這兩個選項）。
import { addMonths, clickButton, isoDate, openLegacyFrame, setDateField, splitRange, taipeiToday } from "./legacy.mjs";
import { redactText, stripUrl } from "./redact.mjs";

export const PO_STATUS_ACTION = "InvPoStatusQuery.action";

/**
 * 查詢會送出的請求，唯讀保護要放行：InvPoStatusQuery.action，或 Struts 的 InvPoStatusQuery!方法.action。
 * 方法名稱看起來像列印、匯出、存檔的一律不放行。
 */
export const PO_STATUS_POST_RULE =
  /\/TLW\/InvPoStatusQuery(!(?![A-Za-z]*(print|export|excel|xls|pdf|report|download|save|update|delete|submit|confirm))[A-Za-z]+)?\.action$/i;

// ---- 解析（純函式，有單元測試） ----

/** 表頭文字 → 欄位名稱。順序重要：比較明確的規則放前面 */
const COLUMN_RULES = [
  ["status_date", /狀態日期/],
  ["receipt_amount_untaxed", /驗收金額/],
  ["amount_taxed", /含稅/],
  ["invoice_date", /發票日/],
  ["invoice_no", /發票號|發票編號/],
  ["receipt_date", /驗收日/],
  ["receipt_no", /驗收單號|驗收單編號|驗收單$/],
  ["order_date", /下單日|訂單日/],
  ["store", /店別|門市|店名/],
  ["status", /狀態/],
  ["po_number", /訂單編號|訂單號|^PO/i],
];

const DATE_FIELDS = new Set(["order_date", "receipt_date", "status_date", "invoice_date"]);
const AMOUNT_FIELDS = new Set(["receipt_amount_untaxed", "amount_taxed"]);

/** 依表頭決定每一欄對應哪個欄位；對不到的欄位回傳在 unmapped */
export function mapColumns(headers) {
  const used = new Set();
  const mapping = headers.map((header) => {
    const text = String(header).replace(/\s+/g, "");
    for (const [field, rule] of COLUMN_RULES) {
      if (!used.has(field) && rule.test(text)) {
        used.add(field);
        return field;
      }
    }
    return null;
  });
  const unmapped = headers.filter((_, i) => !mapping[i]);
  const missing = COLUMN_RULES.map(([field]) => field).filter((field) => !used.has(field));
  return { mapping, unmapped, missing };
}

/** 2026/12/04、2026-12-04、115/12/04（民國）、2026/12/04 10:00 → 2026-12-04；空白回 null */
export function parseDate(text) {
  const value = String(text ?? "").trim();
  const match = value.match(/^(\d{2,4})[/.-](\d{1,2})[/.-](\d{1,2})/);
  if (!match) return null;
  let year = Number(match[1]);
  if (year < 1911) year += 1911;
  return `${year}-${match[2].padStart(2, "0")}-${match[3].padStart(2, "0")}`;
}

/** 13,884 → 13884；-661 → -661；空白回 null */
export function parseAmount(text) {
  const value = String(text ?? "").replace(/[,\s$＄元]/g, "").replace(/^−/, "-");
  if (!value || !/^-?\d+(\.\d+)?$/.test(value)) return null;
  return Number(value);
}

/** 一列儲存格 → 一筆記錄 */
export function normalizeRow(headers, mapping, cells, { isCancelled }) {
  const row = {
    po_number: null,
    store: null,
    order_date: null,
    receipt_no: null,
    receipt_date: null,
    status: null,
    status_date: null,
    receipt_amount_untaxed: null,
    invoice_no: null,
    invoice_date: null,
    amount_taxed: null,
    is_cancelled: isCancelled,
    extra: {},
  };
  cells.forEach((cell, i) => {
    const field = mapping[i];
    const text = String(cell ?? "").trim();
    if (!field) {
      if (text) row.extra[headers[i] || `第${i + 1}欄`] = text;
      return;
    }
    if (DATE_FIELDS.has(field)) row[field] = parseDate(text);
    else if (AMOUNT_FIELDS.has(field)) row[field] = parseAmount(text);
    else row[field] = text || null;
  });
  return row;
}

/** 同一筆訂單可能有多張驗收單／發票，用這三個欄位去重 */
export const rowKey = (row) => [row.po_number, row.receipt_no, row.invoice_no, row.is_cancelled].join("|");

// ---- 瀏覽器端（送進 iframe 執行） ----

/**
 * 按查詢／下一頁之前，在目前的頁面做記號並記下目前的結果。
 * 之後看到記號消失（換了新頁面）或結果變了，才算是新的結果，避免讀到上一次的表格。
 */
function markStale() {
  document.documentElement.setAttribute("data-tb-stale", "1");
  const clean = (s) => (s || "").replace(/\s+/g, " ").trim();
  const text = clean(document.body?.innerText || "");
  return { text: text.slice(-2000), noData: /查無資料|查無符合|沒有資料|無資料/.test(text) };
}

/** 找出結果表格：表頭列至少要命中 4 個關鍵字，而且每格都很短（排除版面用的大表格） */
function extractResult() {
  const clean = (s) => (s || "").replace(/\s+/g, " ").trim();
  const stale = document.documentElement.getAttribute("data-tb-stale") === "1";
  const keywords = ["訂單", "店", "驗收", "狀態", "發票", "金額", "日期"];
  let best = null;
  for (const table of document.querySelectorAll("table")) {
    const rows = [...table.rows];
    for (let i = 0; i < Math.min(rows.length, 6); i++) {
      const cells = [...rows[i].cells].map((c) => clean(c.textContent));
      if (cells.length < 5 || cells.some((c) => c.length > 30)) continue;
      const hits = keywords.filter((k) => cells.some((c) => c.includes(k))).length;
      if (hits >= 4 && (!best || hits > best.hits)) best = { table, index: i, hits, headers: cells };
    }
  }
  const text = clean(document.body?.innerText || "");
  const total = text.match(/共\s*(\d[\d,]*)\s*筆/);
  const noData = /查無資料|查無符合|沒有資料|無資料/.test(text);
  const base = { stale, text: text.slice(-2000), noData, total: total ? total[1] : null };
  if (!best) return { ...base, found: false };
  const rows = [...best.table.rows]
    .slice(best.index + 1)
    .map((r) => [...r.cells].map((c) => clean(c.textContent)))
    .filter((cells) => cells.length === best.headers.length && cells.some(Boolean));
  return { ...base, found: true, headers: best.headers, rows };
}

/** 找「下一頁」連結並標記起來，讓 Playwright 點；沒有就回 false */
function markNextPage() {
  const clean = (s) => (s || "").replace(/\s+/g, " ").trim();
  const candidates = [...document.querySelectorAll("a, input[type=button], input[type=submit], button, span")];
  const next = candidates.find((el) => {
    const text = clean(el.textContent || el.value);
    if (!/^(下一頁|下頁|下一页|Next|next|>|›)$/.test(text)) return false;
    if (el.disabled || el.getAttribute("disabled") !== null || /disabled/.test(el.className)) return false;
    if (el.tagName === "SPAN" && !el.onclick) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  });
  document.querySelectorAll("[data-tb-next]").forEach((el) => el.removeAttribute("data-tb-next"));
  if (!next) return false;
  next.setAttribute("data-tb-next", "1");
  return true;
}

// ---- 查詢流程 ----

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class RangeLimitError extends Error {
  constructor(message) {
    super(message);
    this.name = "RangeLimitError";
  }
}

const RANGE_LIMIT_TEXT = /區間|超過|不得大於|不可大於|不能大於|最多|上限|限制/;

/** 這個框架和它裡面的所有子框架（結果有可能放在舊系統頁面裡的另一層 iframe） */
const frameScope = (frame) => [frame, ...frame.childFrames().flatMap(frameScope)];

/** 在每一層框架做記號，回傳 Map(框架 → 按之前的內容) */
async function markAllStale(frame) {
  const before = new Map();
  for (const f of frameScope(frame)) before.set(f, await f.evaluate(markStale).catch(() => null));
  return before;
}

/** 等不到結果時，描述頁面上有什麼（只有表格第一列的短文字和框架網址，不含資料列和金額） */
function describeTables() {
  const clean = (s) => (s || "").replace(/\s+/g, " ").trim();
  return [...document.querySelectorAll("table")]
    .map((t) => [...(t.rows[0]?.cells || [])].map((c) => clean(c.textContent).slice(0, 20)))
    .filter((cells) => cells.length >= 3 && cells.length <= 20)
    .slice(0, 8)
    .map((cells) => cells.join(" / "));
}

async function describePage(frame) {
  const lines = [];
  for (const f of frameScope(frame)) {
    lines.push(`框架 ${stripUrl(f.url())}`);
    for (const header of await f.evaluate(describeTables).catch(() => [])) lines.push(`  表格第一列：${redactText(header)}`);
  }
  return lines.join("\n");
}

/** 等查詢結果：出現新的結果表格、查無資料或對話框（最多 timeout 毫秒）。before 是 markAllStale 的回傳值 */
async function waitForResult(frame, dialogs, before, { timeout = 90_000 } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (dialogs.length) return { dialog: dialogs.splice(0).join(" / ") };
    for (const f of frameScope(frame)) {
      const result = await f.evaluate(extractResult).catch(() => null);
      // 還是按之前的同一個頁面、內容也沒變 → 還沒有新結果
      const fresh = result && (!result.stale || result.text !== before.get(f)?.text);
      if (fresh && result.found) return { ...result, frame: f };
      if (fresh && result.noData) return { ...result, rows: [], frame: f };
    }
    await sleep(1_000);
  }
  const error = new Error(`等不到查詢結果（${timeout / 1000} 秒）`);
  error.details = `頁面上看到：\n${await describePage(frame)}`;
  throw error;
}

/** 跑一次查詢（一個日期區間＋一種取消狀態），自動翻頁 */
async function querySingle(page, config, { from, to, isCancelled, resultTimeout }) {
  const frame = await openLegacyFrame(page, config, PO_STATUS_ACTION);

  await frame.check("#searchTypePONO").catch(() => {});
  const dateMethod = (await setDateField(frame, "startDate", from)).method;
  await setDateField(frame, "endDate", to);
  await frame.selectOption("#cancelStatus", { label: isCancelled ? "已取消" : "未取消" });
  for (const box of await frame.locator('input[type="checkbox"][name^="statusCode_"]').all()) {
    await box.check();
  }
  await frame.selectOption("#orderBy", { label: "訂單編號" }).catch(() => {});

  const dialogs = [];
  const onDialog = async (dialog) => {
    dialogs.push(dialog.message());
    await dialog.accept().catch(() => {});
  };
  page.on("dialog", onDialog);
  try {
    let before = await markAllStale(frame);
    await clickButton(frame, "查詢");
    let result = await waitForResult(frame, dialogs, before, { timeout: resultTimeout });
    if (result.dialog) {
      if (RANGE_LIMIT_TEXT.test(result.dialog)) throw new RangeLimitError(result.dialog);
      throw new Error(`查詢時跳出訊息：${result.dialog}`);
    }
    const pages = [result];
    // 翻頁：最多 100 頁，避免無窮迴圈
    while (result.found && pages.length < 100 && (await result.frame.evaluate(markNextPage).catch(() => false))) {
      const pager = result.frame;
      before = await markAllStale(frame);
      await pager.locator('[data-tb-next="1"]').first().click();
      result = await waitForResult(frame, dialogs, before, { timeout: resultTimeout });
      if (result.dialog) throw new Error(`翻頁時跳出訊息：${result.dialog}`);
      pages.push(result);
    }
    const headers = pages.find((p) => p.found)?.headers || [];
    return {
      headers,
      rawRows: pages.flatMap((p) => p.rows || []),
      pageCount: pages.length,
      totalText: pages[0].total,
      dateMethod,
    };
  } finally {
    page.off("dialog", onDialog);
  }
}

/**
 * 查一種取消狀態的整個區間；網站限制查詢區間時，自動改成每 3 個月、再不行每 1 個月查一次。
 * state.months 記住上一次成功的切法，下一種取消狀態直接沿用，不再多查一次。
 */
async function queryAllChunks(page, config, { from, to, isCancelled, resultTimeout }, state, notes) {
  const label = isCancelled ? "已取消" : "未取消";
  for (const months of [null, 3, 1].slice([null, 3, 1].indexOf(state.months))) {
    const chunks = months ? splitRange(from, to, months) : [[from, to]];
    try {
      const parts = [];
      for (const [start, end] of chunks) parts.push(await querySingle(page, config, { from: start, to: end, isCancelled, resultTimeout }));
      if (months && state.months !== months) notes.push(`${label}：查詢區間有限制，改成每 ${months} 個月查一次（共 ${chunks.length} 次）`);
      state.months = months;
      return parts;
    } catch (error) {
      if (!(error instanceof RangeLimitError) || months === 1) throw error;
      notes.push(`網站訊息：${error.message}`);
    }
  }
  return [];
}

/**
 * 抓訂單狀態查詢：下單日期從 months 個月前到今天，所有狀態，未取消和已取消各查一次。
 * 回傳 { from, to, headers, mapping, rows, stats, notes }
 */
export async function fetchPoStatus(page, config, { months = 12, today = taipeiToday(), resultTimeout = 90_000 } = {}) {
  const from = addMonths(today, -months);
  const to = today;
  const notes = [];
  const rows = [];
  const seen = new Set();
  const stats = {};
  let headers = [];
  let dateMethod = "";

  const state = { months: null };
  for (const isCancelled of [false, true]) {
    const label = isCancelled ? "已取消" : "未取消";
    const parts = await queryAllChunks(page, config, { from, to, isCancelled, resultTimeout }, state, notes);
    let raw = 0;
    let pageCount = 0;
    let shown = 0;
    let shownAll = parts.length > 0;
    for (const part of parts) {
      if (part.headers.length) headers = part.headers;
      dateMethod ||= part.dateMethod;
      pageCount += part.pageCount;
      const { mapping } = mapColumns(part.headers);
      for (const cells of part.rawRows) {
        raw += 1;
        const row = normalizeRow(part.headers, mapping, cells, { isCancelled });
        const key = rowKey(row);
        if (seen.has(key)) continue;
        seen.add(key);
        rows.push(row);
      }
      if (part.totalText) shown += Number(part.totalText.replace(/,/g, ""));
      else if (part.rawRows.length) shownAll = false;
    }
    // 頁面上的「共 N 筆」和實際抓到的列數對一下，確認翻頁沒有漏
    if (shownAll && shown !== raw) notes.push(`⚠️ ${label}：頁面顯示共 ${shown} 筆，實際抓到 ${raw} 列（可能有分頁沒翻到）`);
    else if (shownAll) notes.push(`${label}：頁面顯示共 ${shown} 筆，和抓到的列數一致`);
    stats[isCancelled ? "cancelled" : "active"] = { raw, pages: pageCount, shown: shownAll ? shown : null };
  }

  const columns = mapColumns(headers);
  return {
    from: isoDate(from),
    to: isoDate(to),
    dateMethod,
    headers,
    mapping: columns.mapping,
    unmapped: columns.unmapped,
    missing: columns.missing,
    rows,
    stats,
    notes,
  };
}
