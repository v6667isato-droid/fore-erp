// 訂單狀態查詢（InvPoStatusQuery.action）：每日檢查的資料來源。
// 不用排隊，按「查詢」直接出表格。未取消和已取消要各查一次（取消狀態只有這兩個選項）。
import { addMonths, clickButton, isoDate, openLegacyFrame, setDateField, splitInHalf, splitRange, taipeiToday } from "./legacy.mjs";
import { redactText, stripUrl } from "./redact.mjs";

export const PO_STATUS_ACTION = "InvPoStatusQuery.action";

/**
 * 查詢會送出的請求，唯讀保護要放行：InvPoStatusQuery.action，或 Struts 的 InvPoStatusQuery!方法.action。
 * 方法名稱看起來像列印、匯出、存檔的一律不放行。
 */
export const PO_STATUS_POST_RULE =
  /\/TLW\/InvPoStatusQuery(!(?![A-Za-z]*(print|export|excel|xls|pdf|report|download|save|update|delete|submit|confirm))[A-Za-z]+)?\.action$/i;

// ---- 解析（純函式，有單元測試） ----

/** 表頭文字 → 欄位名稱。順序重要：比較明確的規則放前面（實際表頭見 test/mock-site.mjs 的 HEADERS） */
const COLUMN_RULES = [
  ["row_no", /^No\.?$/i],
  ["status_date", /狀態日期/],
  ["receipt_amount_untaxed", /驗收金額/],
  ["invoice_amount_untaxed", /發票金額|發票未稅/],
  ["invoice_tax", /稅額/],
  ["invoice_amount_taxed", /發票總額|含稅/],
  ["invoice_date", /發票日/],
  ["invoice_no", /發票號|發票編號/],
  ["receipt_date", /驗收日/],
  ["receipt_no", /驗收單號|驗收單編號|驗收單$/],
  ["order_date", /下單日|訂單日/],
  ["vendor_no", /廠商編號|廠商代號/],
  ["vendor_name", /廠商名稱/],
  ["store", /店別|門市|店名/],
  ["batch_month", /批號/],
  ["status", /狀態/],
  ["po_number", /訂單編號|訂單號|^PO/i],
];

/** 認得但不存的欄位（No. 是每頁的流水號） */
const IGNORED_FIELDS = new Set(["row_no"]);
const DATE_FIELDS = new Set(["order_date", "receipt_date", "status_date", "invoice_date"]);
const AMOUNT_FIELDS = new Set(["receipt_amount_untaxed", "invoice_amount_untaxed", "invoice_tax", "invoice_amount_taxed"]);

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
  const missing = COLUMN_RULES.map(([field]) => field).filter((field) => !used.has(field) && !IGNORED_FIELDS.has(field));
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

/** 批號年月：11510（民國）、202610、2026/10 → 2026-10；認不得就原樣保留，空白回 null */
export function parseYearMonth(text) {
  const raw = String(text ?? "").trim();
  const value = raw.replace(/[/.-]/g, "");
  let match = value.match(/^(\d{4})(\d{2})$/);
  let year = match ? Number(match[1]) : null;
  if (!match) {
    match = value.match(/^(\d{3})(\d{2})$/);
    if (match) year = Number(match[1]) + 1911;
  }
  if (!match || Number(match[2]) < 1 || Number(match[2]) > 12) return raw || null;
  return `${year}-${match[2]}`;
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
    vendor_no: null,
    vendor_name: null,
    store: null,
    order_date: null,
    receipt_no: null,
    receipt_date: null,
    status: null,
    status_date: null,
    receipt_amount_untaxed: null,
    invoice_no: null,
    invoice_date: null,
    invoice_amount_untaxed: null,
    invoice_tax: null,
    invoice_amount_taxed: null,
    batch_month: null,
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
    if (IGNORED_FIELDS.has(field)) return;
    if (DATE_FIELDS.has(field)) row[field] = parseDate(text);
    else if (field === "batch_month") row[field] = parseYearMonth(text);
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

/**
 * 找出結果表格：表頭列至少要命中 4 個關鍵字，而且每格都很短（排除版面用的大表格）。
 * 另外回傳分頁資訊（pager）：表格外面看起來像分頁的按鈕和文字，只取很短的文字，不含資料列。
 */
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
  const raw = document.body?.innerText || "";
  const text = clean(raw);
  const total = text.match(/共\s*(\d[\d,]*)\s*筆/);
  const noData = /查無資料|查無符合|沒有資料|無資料/.test(text);
  const base = { stale, text: text.slice(-2000), noData, total: total ? total[1] : null };
  if (!best) return { ...base, found: false };

  const dataRows = [...best.table.rows]
    .slice(best.index + 1)
    .filter((r) => r.cells.length === best.headers.length && [...r.cells].some((c) => clean(c.textContent)));
  const rows = dataRows.map((r) => [...r.cells].map((c) => clean(c.textContent)));

  // 分頁資訊（診斷用）
  const inData = (el) => dataRows.some((r) => r.contains(el));
  const controls = [];
  for (const el of document.querySelectorAll("a, button, input[type=button], input[type=submit], input[type=image], img, select, [onclick]")) {
    if (inData(el)) continue;
    let label;
    if (el.tagName === "SELECT") {
      const options = [...el.options].map((o) => clean(o.text));
      if (!options.length || !options.every((o) => /^\d{1,4}$/.test(o))) continue;
      label = `頁碼下拉(${options.length})`;
    } else {
      label = clean(el.innerText || el.value || el.getAttribute("alt") || el.getAttribute("title") || "");
      if (!label || label.length > 15) continue;
      if (!/頁|page|next|prev|first|last|上|下|首|末|[<>«»‹›]|^\d{1,3}$/i.test(label)) continue;
    }
    controls.push(`${el.tagName.toLowerCase()}「${label}」`);
  }
  const lines = raw
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && l.length <= 40 && !l.includes("\t") && /頁|筆|page/i.test(l) && /\d/.test(l));
  const pager = { controls: [...new Set(controls)].slice(0, 20), lines: [...new Set(lines)].slice(0, 8) };
  return { ...base, found: true, headers: best.headers, rows, pager };
}

/**
 * 找「下一頁」並標記起來，讓 Playwright 點；沒有就回 false。
 * 認得：文字／value／圖片 alt／title 是「下一頁」「下頁」「Next」「>」「›」「»」「>>」，
 * 找不到時改找頁碼連結 nextNo（例如「1 2 3」這種分頁）。
 */
function markNextPage(nextNo) {
  const clean = (s) => (s || "").replace(/\s+/g, " ").trim();
  const label = (el) =>
    clean(el.innerText || el.value || el.getAttribute("alt") || el.getAttribute("title") || el.getAttribute("aria-label") || "").replace(
      /[\s[\]【】()（）]/g,
      "",
    );
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const disabled = (el) => el.disabled || el.getAttribute("disabled") !== null || /disabled/i.test(String(el.className || ""));
  const clickable = (el) =>
    ["A", "BUTTON", "INPUT"].includes(el.tagName) || el.getAttribute("onclick") || (el.tagName === "IMG" && el.closest("a, [onclick]"));
  const candidates = [...document.querySelectorAll("a, button, input[type=button], input[type=submit], input[type=image], img, [onclick]")].filter(
    (el) => clickable(el) && visible(el) && !disabled(el),
  );
  let next = candidates.find((el) => /^(下一頁|下頁|下一页|next|nextpage|>|›|»|>>|下一頁>|下一頁>>)$/i.test(label(el)));
  if (!next && nextNo) next = candidates.find((el) => ["A", "BUTTON", "INPUT"].includes(el.tagName) && label(el) === String(nextNo));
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

/** 欄位存在才填（真實網站和模擬站的欄位不完全一樣） */
async function fillIfExists(frame, selector, value) {
  const field = frame.locator(selector);
  if (await field.count()) await field.first().fill(value);
}

/** 跑一次查詢（一個日期區間＋一種取消狀態，可指定單一 PO 號），自動翻頁 */
async function querySingle(page, config, { from, to, isCancelled, poNumber = "", resultTimeout }) {
  const frame = await openLegacyFrame(page, config, PO_STATUS_ACTION);

  await frame.check("#searchTypePONO").catch(() => {});
  await fillIfExists(frame, "#startFormNo", poNumber);
  await fillIfExists(frame, "#endFormNo", poNumber);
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
    while (result.found && pages.length < 100 && (await result.frame.evaluate(markNextPage, pages.length + 1).catch(() => false))) {
      const pager = result.frame;
      before = await markAllStale(frame);
      await pager.locator('[data-tb-next="1"]').first().click();
      const next = await waitForResult(frame, dialogs, before, { timeout: resultTimeout });
      if (next.dialog) throw new Error(`翻頁時跳出訊息：${next.dialog}`);
      // 最後一頁的「下一頁」有時還能按，但內容不變 → 停
      if (JSON.stringify(next.rows) === JSON.stringify(result.rows)) break;
      result = next;
      pages.push(result);
    }
    const first = pages.find((p) => p.found);
    return {
      headers: first?.headers || [],
      rawRows: pages.flatMap((p) => p.rows || []),
      pageCount: pages.length,
      totalText: pages[0].total,
      firstPageRows: pages[0].rows?.length || 0,
      pager: first?.pager || null,
      dateMethod,
    };
  } finally {
    page.off("dialog", onDialog);
  }
}

/** 一頁有這麼多筆、卻找不到下一頁時，懷疑有分頁沒翻到 */
export const SPLIT_THRESHOLD = 10;

/**
 * 查一個日期區間。結果只有一頁但筆數很多（≥ state.threshold）時，可能是分頁沒偵測到：
 * 把區間切成兩半再查，直到每段筆數都不多（拆開查一定正確，只是多查幾次）。
 * - 拆開後總筆數變多 → 確定原本被截斷，記下一頁的筆數（state.pageSize）
 * - 拆開後總筆數一樣 → 原本就完整，提高門檻，之後不再為這種筆數拆
 */
async function queryRange(page, config, params, state) {
  const part = await querySingle(page, config, params);
  state.queries += 1;
  const count = part.rawRows.length;
  if (part.pageCount > 1) {
    // 有翻頁 → 第一頁一定是滿的，一頁的筆數就知道了；之後不滿一頁的結果不用再拆
    state.threshold = part.firstPageRows;
    return [part];
  }
  if (count < state.threshold) return [part];
  const halves = splitInHalf(params.from, params.to);
  if (!halves) {
    state.notes.push(`⚠️ ${isoDate(params.from)} 單日就有 ${count} 筆而且找不到下一頁，可能有漏`);
    return [part];
  }
  state.splits += 1;
  const parts = [];
  for (const [from, to] of halves) parts.push(...(await queryRange(page, config, { ...params, from, to }, state)));
  const total = parts.reduce((sum, p) => sum + p.rawRows.length, 0);
  if (total > count) {
    // 一頁最多就是這麼多筆：之後只有剛好滿一頁的結果才需要拆
    state.pageSize = Math.max(state.pageSize || 0, count);
    state.threshold = state.pageSize;
  } else {
    state.threshold = Math.max(state.threshold, count + 1);
  }
  return parts;
}

/**
 * 查一種取消狀態的整個區間；網站限制查詢區間時，自動改成每 3 個月、再不行每 1 個月查一次。
 * state.months 記住上一次成功的切法，下一種取消狀態直接沿用，不再多查一次。
 */
async function queryAllChunks(page, config, { from, to, isCancelled, resultTimeout }, state) {
  const label = isCancelled ? "已取消" : "未取消";
  for (const months of [null, 3, 1].slice([null, 3, 1].indexOf(state.months))) {
    const chunks = months ? splitRange(from, to, months) : [[from, to]];
    try {
      const parts = [];
      for (const [start, end] of chunks) {
        parts.push(...(await queryRange(page, config, { from: start, to: end, isCancelled, resultTimeout }, state)));
      }
      if (months && state.months !== months) state.notes.push(`${label}：查詢區間有限制，改成每 ${months} 個月查一次（共 ${chunks.length} 次）`);
      state.months = months;
      return parts;
    } catch (error) {
      if (!(error instanceof RangeLimitError) || months === 1) throw error;
      state.notes.push(`網站訊息：${error.message}`);
    }
  }
  return [];
}

/**
 * 用 PO 號單獨查（不限這次的 12 個月，往回 36 個月；網站限制區間時改 24、12 個月）。
 * 只用來確認指定的 PO 為什麼不在結果裡，錯誤不會中斷整個工作。
 */
async function lookupPo(page, config, po, { today, resultTimeout }) {
  for (const months of [36, 24, 12]) {
    try {
      const rows = [];
      for (const isCancelled of [false, true]) {
        const part = await querySingle(page, config, { from: addMonths(today, -months), to: today, isCancelled, poNumber: po, resultTimeout });
        const { mapping } = mapColumns(part.headers);
        for (const cells of part.rawRows) {
          const row = normalizeRow(part.headers, mapping, cells, { isCancelled });
          if (row.po_number === po) rows.push(row);
        }
      }
      return { months, rows };
    } catch (error) {
      if (error instanceof RangeLimitError) continue;
      return { months, rows: [], error: redactText(String(error.message).split("\n")[0], { user: config.user }) };
    }
  }
  return { months: null, rows: [], error: "查詢區間有限制，沒辦法單獨查" };
}

/**
 * 抓訂單狀態查詢：下單日期從 months 個月前到今天，所有狀態，未取消和已取消各查一次。
 * lookupPos：結果裡找不到的這些 PO，另外用 PO 號單獨查（最多 10 張），放在 lookups。
 * 回傳 { from, to, headers, mapping, rows, stats, pager, lookups, notes }
 */
export async function fetchPoStatus(page, config, { months = 12, today = taipeiToday(), resultTimeout = 90_000, lookupPos = [] } = {}) {
  const from = addMonths(today, -months);
  const to = today;
  const rows = [];
  const seen = new Set();
  const stats = {};
  const pager = {};
  let headers = [];
  let dateMethod = "";

  const state = { months: null, threshold: SPLIT_THRESHOLD, splits: 0, pageSize: null, queries: 0, notes: [] };
  const notes = state.notes;
  for (const isCancelled of [false, true]) {
    const label = isCancelled ? "已取消" : "未取消";
    const queriesBefore = state.queries;
    const parts = await queryAllChunks(page, config, { from, to, isCancelled, resultTimeout }, state);
    let raw = 0;
    let pageCount = 0;
    let shown = 0;
    let shownAll = parts.length > 0;
    for (const part of parts) {
      if (part.headers.length) headers = part.headers;
      dateMethod ||= part.dateMethod;
      // 分頁資訊取頁數最多（一樣多就取筆數最多）的那次查詢，比較看得到分頁按鈕
      const best = pager[label];
      if (part.pager && (!best || part.pageCount > best.pageCount || (part.pageCount === best.pageCount && part.rawRows.length > best.rows))) {
        pager[label] = { ...part.pager, pageCount: part.pageCount, rows: part.rawRows.length };
      }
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
    stats[isCancelled ? "cancelled" : "active"] = { raw, pages: pageCount, queries: state.queries - queriesBefore, shown: shownAll ? shown : null };
  }
  if (state.pageSize) {
    notes.push(`⚠️ 找不到「下一頁」：一頁最多顯示 ${state.pageSize} 筆，已改成拆日期區間補查（拆了 ${state.splits} 次），資料是完整的`);
  } else if (state.splits) {
    notes.push(`一頁超過 ${SPLIT_THRESHOLD} 筆時會拆日期區間再查一次確認（拆了 ${state.splits} 次），沒有發現漏資料`);
  }

  const found = new Set(rows.map((r) => r.po_number));
  const lookups = {};
  for (const po of [...new Set(lookupPos)].filter((p) => !found.has(p)).slice(0, 10)) {
    lookups[po] = await lookupPo(page, config, po, { today, resultTimeout });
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
    pager,
    lookups,
    notes,
  };
}
