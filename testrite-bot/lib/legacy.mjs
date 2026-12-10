// 操作特力舊系統頁面的共用工具。
// 舊系統頁面放在入口網站的 iframe 裡，網址是 https://tpp.testritegroup.com/TLW/<Action>.action。
import { portalUrl } from "./session.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 等頁面安靜下來：網路閒置後，各框架的元素數連續兩次一樣才算穩定（最多 timeout 毫秒） */
export async function waitForStable(page, timeout = 25_000) {
  await page.waitForLoadState("networkidle", { timeout }).catch(() => {});
  const deadline = Date.now() + timeout;
  let previous = "";
  while (Date.now() < deadline) {
    const parts = [];
    for (const frame of page.frames()) {
      const count = await frame
        .locator("input, select, table, th, a")
        .count()
        .catch(() => -1);
      parts.push(`${frame.url()}:${count}`);
    }
    const snapshot = parts.join("|");
    if (snapshot === previous) return;
    previous = snapshot;
    await sleep(1_000);
  }
}

/** 這個框架是不是某個舊系統頁面（查詢後網址可能變成 InvPoStatusQuery!query.action 之類） */
function isActionFrame(frame, action) {
  const base = action.replace(/\.action$/, "");
  return frame.url().includes(`/TLW/${base}.`) || frame.url().includes(`/TLW/${base}!`);
}

/**
 * 在入口網站打開舊系統頁面，回傳那個 iframe 的 Frame。
 * 同一頁已經開著（例如上一次查詢的結果）時，用 iframe 原本的網址重新載入，拿到乾淨的查詢表單。
 */
export async function openLegacyFrame(page, config, action, { timeout = 60_000 } = {}) {
  const existing = page.frames().find((f) => isActionFrame(f, action));
  const src = existing ? await existing.frameElement().then((el) => el.getAttribute("src")).catch(() => null) : null;
  if (existing && src) {
    await existing.goto(new URL(src, existing.url()).href, { waitUntil: "load", timeout });
    await waitForStable(page, 15_000);
    return existing;
  }

  await page.goto(portalUrl(config, action), { waitUntil: "commit", timeout });
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const frame = page.frames().find((f) => isActionFrame(f, action));
    if (frame) {
      await frame.waitForLoadState("load", { timeout: 30_000 }).catch(() => {});
      await waitForStable(page, 15_000);
      return frame;
    }
    await sleep(500);
  }
  throw new Error(`打不開舊系統頁面 ${action}（等不到 /TLW/${action} 的 iframe）`);
}

// ---- 按鈕 ----

/** 不准按的按鈕：送出、申請、修改、刪除、列印（列印會排報表，只在下載報表的步驟另外處理） */
const FORBIDDEN_BUTTON = /列印|刪除|送出|申請|確認|修改|儲存|存檔|上傳|開立|匯入|核准|同意|退回|作廢|打包/;

export function assertSafeButton(text) {
  if (FORBIDDEN_BUTTON.test(text)) {
    throw new Error(`程式不允許按「${text}」按鈕（唯讀規則）`);
  }
}

/** 按文字剛好是 text 的按鈕（<input type=button|submit> 或 <button>）。不安全的按鈕會直接報錯 */
export async function clickButton(frame, text) {
  assertSafeButton(text);
  const byValue = frame.locator(`input[type="button"][value="${text}"], input[type="submit"][value="${text}"]`);
  const target = (await byValue.count()) ? byValue.first() : frame.getByRole("button", { name: text, exact: true }).first();
  if (!(await target.count())) throw new Error(`找不到「${text}」按鈕`);
  await target.click();
}

// ---- 日期 ----

/** 台北時間的今天，回傳 { y, m, d } */
export function taipeiToday(now = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit" })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  return { y: Number(parts.year), m: Number(parts.month), d: Number(parts.day) };
}

const toUtc = ({ y, m, d }) => new Date(Date.UTC(y, m - 1, d));
const fromUtc = (date) => ({ y: date.getUTCFullYear(), m: date.getUTCMonth() + 1, d: date.getUTCDate() });

/** 加減月份；目標月份沒有那一天時取月底（例如 3/31 減 1 個月 → 2/28） */
export function addMonths(date, months) {
  const total = date.y * 12 + (date.m - 1) + months;
  const y = Math.floor(total / 12);
  const m = (total % 12) + 1;
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { y, m, d: Math.min(date.d, lastDay) };
}

export function addDays(date, days) {
  const t = toUtc(date);
  t.setUTCDate(t.getUTCDate() + days);
  return fromUtc(t);
}

export const compareDates = (a, b) => toUtc(a) - toUtc(b);

/** ISO 格式 YYYY-MM-DD */
export function isoDate({ y, m, d }) {
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** 把 [from, to] 切成每段最多 months 個月的區間（含頭尾） */
export function splitRange(from, to, months) {
  const chunks = [];
  let start = from;
  while (compareDates(start, to) <= 0) {
    let end = addDays(addMonths(start, months), -1);
    if (compareDates(end, to) > 0) end = to;
    chunks.push([start, end]);
    start = addDays(end, 1);
  }
  return chunks;
}

/**
 * 設定唯讀的日期欄位（只能用日曆元件的欄位）：直接設值並觸發 change。
 * 格式判斷順序：WdatePicker 的 dateFmt → 欄位原本的值 → jQuery datepicker → 預設 yyyy/MM/dd。
 * 回傳 { method, value } 方便除錯。
 */
export async function setDateField(frame, id, date) {
  return frame.evaluate(
    ({ id, date }) => {
      const el = document.getElementById(id);
      if (!el) throw new Error(`找不到日期欄位 #${id}`);
      const pad = (n) => String(n).padStart(2, "0");
      const attrs = [el.getAttribute("onclick"), el.getAttribute("onfocus"), el.getAttribute("data-date-format")]
        .filter(Boolean)
        .join(" ");
      let format = null;
      let method = "預設 yyyy/MM/dd";
      const fmt = attrs.match(/dateFmt\s*:\s*['"]([^'"]+)['"]/);
      if (fmt) {
        format = fmt[1];
        method = `WdatePicker ${format}`;
      } else if (/^\d{4}\/\d{2}\/\d{2}$/.test(el.value)) {
        format = "yyyy/MM/dd";
        method = "依原值 yyyy/MM/dd";
      } else if (/^\d{4}-\d{2}-\d{2}$/.test(el.value)) {
        format = "yyyy-MM-dd";
        method = "依原值 yyyy-MM-dd";
      } else if (/^\d{3}\/\d{2}\/\d{2}$/.test(el.value)) {
        format = "roc";
        method = "依原值 民國年";
      } else if (window.jQuery && window.jQuery(el).hasClass("hasDatepicker")) {
        window.jQuery(el).datepicker("setDate", new Date(date.y, date.m - 1, date.d));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return { method: "jQuery datepicker", value: el.value };
      }
      let value;
      if (format === "roc") value = `${date.y - 1911}/${pad(date.m)}/${pad(date.d)}`;
      else
        value = (format || "yyyy/MM/dd")
          .replace("yyyy", String(date.y))
          .replace("MM", pad(date.m))
          .replace("dd", pad(date.d));
      el.value = value;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return { method, value };
    },
    { id, date },
  );
}
