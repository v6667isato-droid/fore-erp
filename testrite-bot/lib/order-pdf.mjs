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
import { addDays, compareDates, taipeiToday } from "./legacy.mjs";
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

// ---- Node 端 ----

/** 填查詢表單：廠送PO單用上傳簽收單那一套，訂貨單用上面的通用寫法 */
export async function fillQuery(frame, action, { po, startDate, endDate }) {
  if (action === DELIVERY_PO_ACTION) {
    await frame.evaluate(fillDeliveryPoQuery, { po, startDate, endDate });
    return ["isNewForm", "startPoNo", "endPoNo", ...(startDate ? ["dateType", "startDate", "endDate"] : [])];
  }
  return frame.evaluate(fillPoReportQuery, { po, startDate, endDate });
}
