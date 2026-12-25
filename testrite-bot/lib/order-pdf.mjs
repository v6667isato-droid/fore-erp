// 特力訂單 PDF（特力訂單 PDF 第 1 步偵察用；之後抓 PDF 的程式也會用這裡）。
//
// 兩種單、兩個頁面，PDF 都是點結果頁的「訂單編號」連結打開：
// - 店內訂貨單：「訂貨單」（PoReport.action）
// - 廠送PO（直送客人）：「廠送PO單」（DeliveryPoReport.action）
//   2026/12 偵察：連結呼叫 openOnlineReport(PO)，開一個叫 onLineReport 的新視窗，再把 #rptForm
//   （POST DeliveryPoReport!openOnlineReport.action，欄位 poNo）送到那個視窗。
//
// Patrick 說新訂單在特力是「未開啟」，他們靠這個發現新單；打開 PDF 很可能會把單標成已開啟，
// 所以偵察只查已經開過的單、只讀這一列的瀏覽狀態和列印時間，「訂單編號」連結一律不點。
import crypto from "node:crypto";
import { addDays, clickButton, compareDates, openLegacyFrame, taipeiToday, waitForStable } from "./legacy.mjs";
import { DELIVERY_PO_ACTION, DELIVERY_PO_QUERY_DENY, DELIVERY_PO_QUERY_POST, fillDeliveryPoQuery, isValidDate, slashDate } from "./delivery-po.mjs";

export const PO_REPORT_ACTION = "PoReport.action";
/** 「訂貨單」的查詢（跟廠送PO單同一套系統：送到 PoReport.action，送出鈕是 method:showList） */
export const PO_REPORT_QUERY_POST = /^\/TLW\/PoReport(?:!showList)?\.action$/;

/**
 * 偵察可以按一次「查詢」的頁面。post：唯讀保護要放行的查詢；deny：送出內容像列印、上傳、刪除、更新的照樣擋下。
 * frame：查詢前後找頁面框架用（查詢後網址可能變成 XXX!showList.action）。
 */
export const QUERY_PAGES = {
  [DELIVERY_PO_ACTION]: { name: "廠送PO單", post: DELIVERY_PO_QUERY_POST, deny: DELIVERY_PO_QUERY_DENY, frame: /\/TLW\/DeliveryPoReport[.!]/ },
  [PO_REPORT_ACTION]: { name: "訂貨單", post: PO_REPORT_QUERY_POST, deny: DELIVERY_PO_QUERY_DENY, frame: /\/TLW\/PoReport[.!]/ },
};

/**
 * 打開訂單 PDF 的請求（「訂單編號」連結送出的 #rptForm，只有 poNo 一個欄位）。
 * 會不會把單標成已開啟、改列印時間，是第 2 步要確認的事，所以只在 Patrick 同意的那幾張單放行。
 */
export const OPEN_REPORT_POST = /^\/TLW\/(PoReport|DeliveryPoReport)!openOnlineReport\.action$/;
/** 頁面 → 打開 PDF 的網址（相對於 /TLW/） */
export const openReportPath = (action) => `${action.replace(/\.action$/, "")}!openOnlineReport.action`;

/** 偵察查詢時，下單日期往前、往後各查幾天（ERP 的訂單日期和特力的下單日期可能差一兩天） */
export const QUERY_WINDOW_DAYS = 15;

const parseSlash = (text) => {
  const [y, m, d] = text.split("/").map(Number);
  return { y, m, d };
};

/**
 * 下單日期 date（YYYY/MM/DD）前後各 days 天的查詢區間；結束日不超過今天（台北時間）。
 * @returns {{ startDate: string, endDate: string }}
 */
export function queryWindow(date, { days = QUERY_WINDOW_DAYS, today = taipeiToday() } = {}) {
  const center = parseSlash(date);
  const end = addDays(center, days);
  return { startDate: slashDate(addDays(center, -days)), endDate: slashDate(compareDates(end, today) > 0 ? today : end) };
}

/**
 * --query 的值：「頁面:PO」或「頁面:PO:下單日期」，例如 PoReport.action:1105707574:2026/10/24。
 * @returns {{ action: string, po: string, date: string }}
 */
export function parseQuerySpec(spec) {
  const parts = String(spec || "").trim().split(":");
  const [action, po = "", date = ""] = parts;
  const example = "例如 PoReport.action:1105707574:2026/10/24";
  if (parts.length < 2 || parts.length > 3) throw new Error(`--query 要寫成「頁面:PO」或「頁面:PO:下單日期」，${example}`);
  if (!QUERY_PAGES[action]) {
    throw new Error(`--query 只能查 ${Object.keys(QUERY_PAGES).join("、")}（收到 ${action || "空白"}）`);
  }
  if (!/^\d{10}$/.test(po)) throw new Error(`--query 的 PO 號要是 10 碼數字（${example}）`);
  if (date && !isValidDate(date)) throw new Error(`--query 的下單日期要是 YYYY/MM/DD 格式（${example}）`);
  return { action, po, date };
}

// ---- 以下函式會被送進瀏覽器（iframe）裡執行，不能引用外部變數 ----

/**
 * （在頁面裡執行）「訂貨單」查詢表單：選「訂單進階查詢」、填 PO 號；有給日期時查詢條件選「下單日期」並填起訖。
 * 表單的欄位名稱還沒偵察過，照「廠送PO單」的寫法找，找不到就換常見的名稱；PO 欄位都找不到就丟錯（不送出）。
 * 回傳填了哪些欄位（只有名稱）。
 */
export function fillPoReportQuery({ po, startDate, endDate }) {
  const byName = (name) => document.getElementById(name) || document.querySelector(`[name="${name}"]`);
  const filled = [];
  // 「未開啟訂單／訂單進階查詢」二選一：一定要選到進階查詢，選不到就不查（不去碰未開啟訂單的清單）
  const modes = [...document.querySelectorAll('input[type="radio"][name="isNewForm"]')];
  const advanced = document.getElementById("isNewFormN") || modes.find((r) => r.value === "N") || null;
  if (modes.length && !advanced) throw new Error("找不到「訂單進階查詢」選項，沒有查詢");
  if (advanced) {
    advanced.checked = true;
    filled.push("isNewForm");
  }
  const pairs = [
    ["startPoNo", "endPoNo"],
    ["startFormNo", "endFormNo"],
  ];
  const pair = pairs.find(([a, b]) => byName(a) && byName(b));
  if (pair) {
    for (const name of pair) {
      byName(name).value = po;
      filled.push(name);
    }
  } else {
    const single = ["poNo", "poNumber", "ponumber", "formNo"].find((name) => {
      const el = byName(name);
      return el && el.type !== "checkbox" && el.type !== "hidden";
    });
    if (!single) throw new Error("找不到訂單編號的查詢欄位（欄位名稱見上面），沒有查詢");
    byName(single).value = po;
    filled.push(single);
  }
  if (startDate && endDate) {
    const type = byName("dateType");
    const start = byName("startDate");
    const end = byName("endDate");
    if (type && start && end) {
      const orderDate = [...(type.options || [])].find((o) => /下單/.test(o.textContent));
      if (orderDate) {
        type.value = orderDate.value;
        // 日期欄是唯讀的日曆欄，直接設值
        start.value = startDate;
        end.value = endDate;
        filled.push("dateType", "startDate", "endDate");
      }
    }
  }
  return filled;
}

/**
 * （在頁面裡執行）結果頁裡這張 PO 的那一列：只讀下單日期、列印時間、瀏覽狀態、狀態這幾欄，
 * 和「訂單編號」連結背後的程式（不點）。找不到回傳 { found: false }。
 */
export function readPoRowFlags(po) {
  const clean = (s) => (s || "").replace(/\s+/g, " ").trim();
  const link = [...document.querySelectorAll("a")].find((a) => clean(a.textContent) === po);
  const tr = link ? link.closest("tr") : [...document.querySelectorAll("tr")].find((r) => [...r.cells].some((c) => clean(c.textContent) === po));
  if (!tr) return { found: false };
  // 表頭：同一個表格裡第一個有 th 的列（資料格裡包小表格時往外找）
  let table = tr.closest("table");
  let header = null;
  while (table && !header) {
    header = [...table.rows].find((r) => r.querySelector("th")) || null;
    if (!header) table = table.parentElement && table.parentElement.closest("table");
  }
  let row = tr;
  while (row && table && row.closest("table") !== table) row = row.parentElement && row.parentElement.closest("tr");
  const wanted = [
    ["下單日期", /下單日期/],
    ["列印時間", /列印時間/],
    ["瀏覽狀態", /瀏覽狀態/],
    ["驗收狀態", /驗收狀態/],
    ["訂單狀態", /訂單狀態/],
  ];
  const cells = [];
  if (header && row) {
    const heads = [...header.cells].map((c) => clean(c.textContent));
    for (const [label, re] of wanted) {
      const col = heads.findIndex((h) => re.test(h));
      if (col < 0) continue;
      const cell = row.cells[col];
      cells.push({ label, value: cell ? clean(cell.textContent).slice(0, 30) : "" });
    }
  }
  const href = link ? link.getAttribute("href") || "" : "";
  return {
    found: true,
    hasHeader: Boolean(header),
    cells,
    click: link ? clean(link.getAttribute("onclick") || (/^javascript:/i.test(href) ? href.replace(/^javascript:/i, "") : "")).slice(0, 200) : "",
    href: link && !/^javascript:/i.test(href) ? href.slice(0, 200) : "",
    target: link ? link.getAttribute("target") || "" : "",
  };
}

/**
 * （在頁面裡執行）選「未開啟訂單（含修改之訂單）」，其他欄位不動。找不到這個選項就丟錯（不查）。
 * Patrick 2026/12/24 決定：未開啟的單也直接抓（之後只用 ERP），所以這個清單現在可以查。
 */
export function selectUnopenedMode() {
  const modes = [...document.querySelectorAll('input[type="radio"][name="isNewForm"]')];
  const unopened = document.getElementById("isNewFormY") || modes.find((r) => r.value === "Y") || null;
  if (!unopened) throw new Error("找不到「未開啟訂單」選項，沒有查詢");
  unopened.checked = true;
  return ["isNewForm"];
}

/**
 * （在頁面裡執行）結果表格（表頭有「訂單編號」那一格的表格）裡，每一列的店別、PO、下單日期、預計交貨日、列印時間、
 * 瀏覽狀態、驗收狀態（只讀這幾欄），和特力頁面上寫的「總數」、「1 / 1 頁」。
 * 真實網站的結果表格包在一個大的版面表格裡（裡面還有 script），所以從表頭那一格往上找最近的表格，不能找第一個含「訂單編號」的表格。
 */
export function readListRows() {
  const clean = (s) => (s || "").replace(/\s+/g, " ").trim();
  const bodyText = clean(document.body ? document.body.innerText || document.body.textContent : "");
  const totalMatch = /總數\s*[:：]?\s*(\d+)/.exec(bodyText);
  const pageMatch = /(\d+)\s*[/／]\s*(\d+)\s*頁/.exec(bodyText);
  const total = totalMatch ? Number(totalMatch[1]) : null;
  const pageInfo = pageMatch ? { current: Number(pageMatch[1]), pages: Number(pageMatch[2]) } : null;
  const headCell = [...document.querySelectorAll("th")].find((th) => !th.querySelector("table") && /訂單編號/.test(clean(th.textContent)) && clean(th.textContent).length <= 20);
  const header = headCell ? headCell.closest("tr") : null;
  const table = header ? header.closest("table") : null;
  if (!table) return { hasTable: false, rows: [], empty: total === 0 || /查無資料/.test(bodyText), total, pageInfo, columns: [] };
  const heads = [...header.cells].map((c) => clean(c.textContent).slice(0, 20));
  const col = (re) => heads.findIndex((h) => re.test(h));
  const idx = {
    store: col(/店別/),
    po: col(/訂單編號/),
    orderDate: col(/下單日期/),
    expectedDate: col(/預計交貨日/),
    printedAt: col(/列印時間/),
    viewed: col(/瀏覽狀態/),
    status: col(/驗收狀態/),
  };
  const rows = [];
  for (const tr of table.rows) {
    if (tr === header || tr.querySelector("th")) continue;
    const cell = (i, max = 30) => (i >= 0 && tr.cells[i] ? clean(tr.cells[i].textContent).slice(0, max) : "");
    const po = cell(idx.po);
    if (!/^\d{10}$/.test(po)) continue;
    rows.push({
      po,
      store: cell(idx.store, 40),
      orderDate: cell(idx.orderDate),
      expectedDate: cell(idx.expectedDate),
      printedAt: cell(idx.printedAt),
      viewed: cell(idx.viewed),
      status: cell(idx.status, 20),
      hasLink: Boolean(tr.cells[idx.po] && tr.cells[idx.po].querySelector("a")),
    });
  }
  return { hasTable: true, rows, empty: rows.length === 0 && (total === 0 || /查無資料/.test(bodyText)), total, pageInfo, columns: heads.slice(0, 15) };
}

// ---- Node 端 ----

/** 填查詢表單：廠送PO單用上傳簽收單那一套，訂貨單用上面的通用寫法 */
export async function fillQuery(frame, action, { po, startDate, endDate }) {
  if (action === DELIVERY_PO_ACTION) {
    await frame.evaluate(fillDeliveryPoQuery, { po, startDate, endDate });
    return ["isNewForm", "startPoNo", "endPoNo", ...(startDate ? ["dateType", "startDate", "endDate"] : [])];
  }
  return frame.evaluate(fillPoReportQuery, { po, startDate, endDate });
}

/**
 * 打開頁面、用「訂單進階查詢」查一張 PO（只按「查詢」），回傳 { frame, row, values }。
 * row 是 readPoRowFlags 的結果（那一列的下單日期、列印時間、瀏覽狀態和連結）。
 */
export async function queryOrderPage(page, config, action, { po, startDate, endDate }) {
  const { name, frame: frameRe } = QUERY_PAGES[action];
  await openLegacyFrame(page, config, action);
  let frame = page.frames().find((f) => frameRe.test(f.url()));
  if (!frame) throw new Error(`找不到「${name}」的框架`);
  await fillQuery(frame, action, { po, startDate, endDate });
  await clickButton(frame, "查詢");
  await waitForStable(page);
  frame = page.frames().find((f) => frameRe.test(f.url()));
  if (!frame) throw new Error(`查詢後找不到「${name}」的框架`);
  await frame.waitForLoadState("load", { timeout: 30_000 }).catch(() => {});
  const row = await frame.evaluate(readPoRowFlags, po);
  return { frame, row };
}

/**
 * 打開頁面、選「未開啟訂單（含修改之訂單）」按「查詢」（只按查詢），回傳 { frame, list }。
 * list 是 readListRows 的結果。
 */
export async function queryUnopenedList(page, config, action) {
  const { name, frame: frameRe } = QUERY_PAGES[action];
  await openLegacyFrame(page, config, action);
  let frame = page.frames().find((f) => frameRe.test(f.url()));
  if (!frame) throw new Error(`找不到「${name}」的框架`);
  await frame.evaluate(selectUnopenedMode);
  await clickButton(frame, "查詢");
  await waitForStable(page);
  frame = page.frames().find((f) => frameRe.test(f.url()));
  if (!frame) throw new Error(`查詢後找不到「${name}」的框架`);
  await frame.waitForLoadState("load", { timeout: 30_000 }).catch(() => {});
  const list = await frame.evaluate(readListRows);
  return { frame, list };
}

/** 那一列某一欄的值（沒有這欄回傳 null） */
export const rowValue = (row, label) => (row?.cells || []).find((c) => c.label === label)?.value ?? null;

/** 瀏覽狀態是不是「已開過」 */
export const isViewed = (row) => /^(Y|是|已)/i.test(rowValue(row, "瀏覽狀態") || "");

/**
 * 特力的線上報表服務：打開 PDF 的請求（openOnlineReport.action）回來的是一個中間網頁（框架 OLRHead.jsp、
 * Redirect.jsp，表單 mainForm POST 到 OnLineReportService.do），Redirect.jsp 載入後把 pdfForm
 * POST 到 /TLW/OnlineReportServlet（整個新視窗換成 PDF）（2026/12/21、12/22 第 2 步實測）。
 */
export const REPORT_SERVICE_POST = /^\/TLW\/(?:[\w-]+\/)*(?:OnLineReportService\.do|OnlineReportServlet)$/;
/**
 * 打開 PDF 的新視窗會叫開它的結果頁重新整理（Redirect.jsp：top.opener.refreshForm.submit()，
 * refreshForm 送到 XXX!showList.action，只是重新查一次）。送出內容像列印、上傳、刪除、更新的照樣擋下。
 */
export const OPENER_REFRESH_POST = /^\/TLW\/(?:PoReport|DeliveryPoReport)!showList\.action$/;
export const OPENER_REFRESH_DENY = DELIVERY_PO_QUERY_DENY;
/** 報表服務的請求裡，送出內容像刪除、取消的照樣擋下 */
export const REPORT_SERVICE_DENY = /delete|刪除|cancel|取消|remove/i;
/** 打開一張單的 PDF 時，報表服務最多放行幾次（OnLineReportService.do 和 OnlineReportServlet 合計） */
export const REPORT_SERVICE_MAX = 3;

/**
 * 唯讀保護的額外檢查：
 * - 打開 PDF（openOnlineReport）只准送現在處理的那一頁、那張 PO，只有 poNo 一個欄位，每張一次。
 * - 報表服務（OnLineReportService.do、OnlineReportServlet）只在打開這張單的 PDF 時放行，每張最多 REPORT_SERVICE_MAX 次。
 * getTarget：() => { action, po } | null；opened：Map(PO → 次數)、reports：Map(PO → 次數)，檢查通過才加一。
 */
export function openReportChecks(getTarget, opened = new Map(), reports = new Map()) {
  return [
    {
      path: OPEN_REPORT_POST,
      check: ({ url, body }) => {
        const target = getTarget();
        if (!target) return "現在沒有要打開的單，卻要打開 PDF";
        const page = (url.pathname.match(OPEN_REPORT_POST) || [])[1];
        if (`${page}.action` !== target.action) return `打開的是「${page}」的 PDF，現在處理的是 ${target.action}`;
        const params = new URLSearchParams(body || "");
        const names = [...params.keys()];
        if (names.length !== 1 || names[0] !== "poNo") return `打開 PDF 送出的欄位不對（${names.join(", ") || "空白"}）`;
        if (params.get("poNo") !== target.po) return "打開的 PDF 不是現在處理的這張 PO";
        if ((opened.get(target.po) || 0) >= 1) return "這張 PO 的 PDF 已經打開過一次";
        opened.set(target.po, (opened.get(target.po) || 0) + 1);
        return null;
      },
    },
    {
      path: REPORT_SERVICE_POST,
      check: () => {
        const target = getTarget();
        if (!target) return "現在沒有要打開的單，卻送到報表服務";
        if (!opened.get(target.po)) return "還沒打開這張 PO 的 PDF，卻送到報表服務";
        if ((reports.get(target.po) || 0) >= REPORT_SERVICE_MAX) return `這張 PO 送到報表服務超過 ${REPORT_SERVICE_MAX} 次`;
        reports.set(target.po, (reports.get(target.po) || 0) + 1);
        return null;
      },
    },
  ];
}

/**
 * （在頁面裡執行，用 DOMParser 解析，不執行裡面的程式）中間網頁的結構：框架、表單（欄位只給名稱和種類，
 * 不給值；值剛好是這張 PO、空白、或 PDF／XLS 這類格式字才寫出來）、和送出有關的程式行。
 * 網頁文字不回傳（可能有客人的姓名、地址）。
 */
export function describeHtml({ html, po }) {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const clean = (s) => (s || "").replace(/\s+/g, " ").trim();
  const kind = (value) => {
    const v = String(value ?? "");
    if (v === po) return "這張 PO";
    if (!v) return "空白";
    if (/^(pdf|xls|xlsx|csv|html|doc|rtf|y|n|true|false)$/i.test(v)) return v;
    if (/^\d+$/.test(v)) return `數字 ${v.length} 位`;
    return `文字 ${v.length} 字`;
  };
  const forms = [...doc.forms].map((f) => ({
    name: f.getAttribute("name") || f.id || "",
    action: f.getAttribute("action") || "",
    method: (f.getAttribute("method") || "get").toUpperCase(),
    target: f.getAttribute("target") || "",
    fields: [...f.elements]
      .filter((el) => el.name)
      .map((el) => ({ name: el.name, type: el.type || el.tagName.toLowerCase(), kind: kind(el.value) }))
      .slice(0, 30),
  }));
  const frames = [...doc.querySelectorAll("frame, iframe")].map((el) => ({ name: el.getAttribute("name") || "", src: el.getAttribute("src") || "" }));
  const pattern = /submit|action|target|location|open\(|\.do\b|\.jsp\b|format|report|onload/i;
  const lines = [];
  const sources = [...doc.scripts].filter((s) => !s.src).map((s) => s.textContent || "");
  const onload = doc.body?.getAttribute("onload") || doc.querySelector("frameset")?.getAttribute("onload");
  if (onload) sources.unshift(`onload: ${onload}`);
  for (const text of sources) {
    for (const line of text.split("\n")) {
      const t = clean(line);
      if (t && pattern.test(t) && lines.length < 40) lines.push(t.slice(0, 200));
    }
  }
  return { title: clean(doc.title).slice(0, 60), forms, frames, scripts: [...doc.scripts].filter((s) => s.src).map((s) => s.getAttribute("src")).slice(0, 10), lines };
}

/** PDF 的基本資料（不讀內文）：頁數、產生工具、產生時間、SHA-256 */
export function pdfInfo(buffer) {
  const text = buffer.toString("latin1");
  const pages = (text.match(/\/Type\s*\/Page(?![s\w])/g) || []).length;
  const producer = (/\/Producer\s*\(([^)]{0,80})\)/.exec(text) || [])[1] || "";
  const created = (/\/CreationDate\s*\(D:(\d{4})(\d{2})(\d{2})(\d{2})?(\d{2})?(\d{2})?/.exec(text) || []).slice(1);
  const createdAt = created.length && created[0] ? `${created[0]}/${created[1]}/${created[2]}${created[3] ? ` ${created[3]}:${created[4] || "00"}:${created[5] || "00"}` : ""}` : "";
  return {
    size: buffer.length,
    pages,
    producer: producer.replace(/[^\x20-\x7e]/g, "").trim(),
    createdAt,
    sha256: crypto.createHash("sha256").update(buffer).digest("hex"),
  };
}
