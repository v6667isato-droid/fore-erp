// 操作特力舊系統頁面的共用工具。
// 舊系統頁面放在入口網站的 iframe 裡，網址是 https://tpp.testritegroup.com/TLW/<Action>.action。
import { PORTAL_READY_TEXT, portalUrl } from "./session.mjs";
import { redactText, stripUrl } from "./redact.mjs";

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

/** 最多等 timeout 毫秒，直到出現這個舊系統頁面的 iframe */
async function waitForActionFrame(page, action, timeout) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const frame = page.frames().find((f) => isActionFrame(f, action));
    if (frame) return frame;
    await sleep(500);
  }
  return null;
}

/** 入口網站選單裡指向這個頁面的連結（選單收合時也在 DOM 裡） */
const menuLink = (page, action) => page.locator(`a[href*="tlwhome/${action}"]`).first();

/** 像使用者一樣點選單連結：看得到就直接點，看不到就先展開「財務管理」，還是看不到就送 click 事件 */
async function clickMenuLink(page, action) {
  const link = menuLink(page, action);
  if (!(await link.count())) throw new Error("選單裡沒有這個頁面的連結");
  if (!(await link.isVisible())) {
    await page.getByText(PORTAL_READY_TEXT, { exact: true }).first().click({ timeout: 5_000 }).catch(() => {});
    await sleep(1_000);
  }
  if (await link.isVisible()) await link.click({ timeout: 10_000 });
  else await link.dispatchEvent("click");
}

/** 打不開頁面時的診斷資訊：網址、各框架網址與標題（不含網址參數和內容） */
async function describeFramesBrief(page, action) {
  const lines = [`目前網址：${stripUrl(page.url())}`];
  for (const frame of page.frames()) {
    const title = await frame.title().catch(() => "");
    lines.push(`框架：${stripUrl(frame.url()) || "（空白）"}${title ? `（標題：${title.slice(0, 40)}）` : ""}`);
  }
  const link = menuLink(page, action);
  const count = await page.locator(`a[href*="tlwhome/${action}"]`).count().catch(() => 0);
  lines.push(`選單連結：${count ? `找到 ${count} 個，${(await link.isVisible().catch(() => false)) ? "看得到" : "看不到"}` : "找不到"}`);
  return lines.join("\n");
}

/**
 * 在入口網站打開舊系統頁面，回傳那個 iframe 的 Frame。
 * - 同一頁已經開著（例如上一次查詢的結果）時，用 iframe 原本的網址重新載入，拿到乾淨的查詢表單。
 * - 先試網址直達（#/portal/tlwhome/<action>），沒載入就改點選單連結。
 * - 都失敗時丟出錯誤，error.details 是診斷資訊（框架網址、選單連結狀況）。
 */
export async function openLegacyFrame(page, config, action, { timeout = 60_000 } = {}) {
  const existing = page.frames().find((f) => isActionFrame(f, action));
  const src = existing ? await existing.frameElement().then((el) => el.getAttribute("src")).catch(() => null) : null;
  if (existing && src) {
    await existing.goto(new URL(src, existing.url()).href, { waitUntil: "load", timeout });
    await waitForStable(page, 15_000);
    return existing;
  }

  const tried = [];
  const attempts = [
    ["網址直達", () => page.goto(portalUrl(config, action), { waitUntil: "commit", timeout }), 20_000],
    ["點選單連結", () => clickMenuLink(page, action), timeout],
  ];
  for (const [name, go, wait] of attempts) {
    try {
      await go();
    } catch (error) {
      tried.push(`${name}：${redactText(String(error.message).split("\n")[0], { user: config.user })}`);
      continue;
    }
    await waitForStable(page, 15_000);
    const frame = await waitForActionFrame(page, action, wait);
    if (frame) {
      await frame.waitForLoadState("load", { timeout: 30_000 }).catch(() => {});
      await waitForStable(page, 15_000);
      return frame;
    }
    tried.push(`${name}：等不到 iframe`);
  }
  const error = new Error(`打不開舊系統頁面 ${action}（等不到 /TLW/${action} 的 iframe）`);
  error.details = `試過：${tried.join("；")}\n${await describeFramesBrief(page, action)}`;
  throw error;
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

/** 兩個日期相差幾天（to - from） */
export const daysBetween = (from, to) => Math.round(compareDates(to, from) / 86_400_000);

/** 把 [from, to] 從中間切成兩段；只有一天時回傳 null */
export function splitInHalf(from, to) {
  const days = daysBetween(from, to);
  if (days < 1) return null;
  const mid = addDays(from, Math.floor(days / 2));
  return [
    [from, mid],
    [addDays(mid, 1), to],
  ];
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
