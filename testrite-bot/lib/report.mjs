// 特力的非同步報表：在報表頁按「列印」→ 報表進「我的報表」（ReportQueue.action）排隊 → 完成後下載。
//
// Patrick 2026/12/12 同意：只有「銀行電匯對帳單」和「應付帳款對帳單」兩頁可以按列印、下載報表。
// 列印只會產生報表，不會改到特力的訂單、發票或付款資料。其他按鈕、其他頁面照樣全部擋掉。
import fs from "node:fs";
import path from "node:path";
import { openLegacyFrame, setDateField, waitForStable } from "./legacy.mjs";
import { redactText, stripUrl } from "./redact.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 可以按列印的報表頁（鍵是 action），name 用來在「我的報表」裡認出這份報表 */
export const REPORT_PAGES = {
  "PayBankReport.action": { title: "銀行電匯對帳單", match: /電匯/ },
  "PayReport.action": { title: "應付帳款對帳單", match: /應付帳款/ },
};

export const REPORT_QUEUE_ACTION = "ReportQueue.action";

// Struts 方法名稱看起來會改資料的一律不放行（列印、查詢、下載可以）
const DESTRUCTIVE = "save|update|delete|del|remove|cancel|submit|confirm|upload|import|apply|approve|modify|edit";

/** 報表工作要放行的 POST：兩個報表頁（含列印）＋我的報表（不含刪除之類） */
export const REPORT_POST_RULES = [
  new RegExp(`/TLW/(PayBankReport|PayReport)(!(?![A-Za-z]*(${DESTRUCTIVE}))[A-Za-z]+)?\\.action$`, "i"),
  new RegExp(`/TLW/ReportQueue(!(?![A-Za-z]*(${DESTRUCTIVE}))[A-Za-z]+)?\\.action$`, "i"),
];

/** 只有允許的報表頁可以按列印；這是 clickButton 不准按列印的唯一例外 */
export async function clickPrintButton(frame, action) {
  if (!REPORT_PAGES[action]) throw new Error(`程式不允許在 ${action} 按「列印」（只有銀行電匯對帳單、應付帳款對帳單可以）`);
  const byValue = frame.locator('input[type="button"][value="列印"], input[type="submit"][value="列印"]');
  const target = (await byValue.count()) ? byValue.first() : frame.getByRole("button", { name: "列印", exact: true }).first();
  if (!(await target.count())) throw new Error("找不到「列印」按鈕");
  await target.click();
}

/** 報表格式選 Excel：先找 rptFormat 的 Excel 選項，沒有再找下拉選單 */
export async function chooseExcel(frame) {
  const radio = frame.locator('#rptFormatxls, input[type="radio"][name="rptFormat"][value*="xls" i]');
  if (await radio.count()) {
    await radio.first().check();
    return "radio";
  }
  const select = frame.locator("select").filter({ has: frame.locator("option", { hasText: /Excel/i }) });
  if (await select.count()) {
    await select.first().selectOption({ label: (await select.first().locator("option", { hasText: /Excel/i }).first().textContent()).trim() });
    return "select";
  }
  throw new Error("找不到報表格式的 Excel 選項");
}

// ---- 我的報表 ----

/** 讀「我的報表」的表格：每一列的報表名稱、狀態、下載欄裡的元素（只取描述，不取網址參數） */
async function readQueue(frame) {
  return frame.evaluate(() => {
    const clean = (t) => (t || "").replace(/\s+/g, " ").trim();
    const tables = [...document.querySelectorAll("table")];
    for (const table of tables) {
      const rows = [...table.querySelectorAll("tr")];
      const headerIndex = rows.findIndex((r) => /報表名稱/.test(r.textContent) && /狀態/.test(r.textContent));
      if (headerIndex < 0) continue;
      const headers = [...rows[headerIndex].children].map((c) => clean(c.textContent));
      const nameCol = headers.findIndex((h) => /報表名稱/.test(h));
      const statusCol = headers.findIndex((h) => /狀態/.test(h));
      const downloadCol = headers.findIndex((h) => /下載|檔案/.test(h));
      const items = rows.slice(headerIndex + 1).map((r, index) => {
        const cells = [...r.children];
        const dl = cells[downloadCol >= 0 ? downloadCol : cells.length - 1];
        const clickables = dl ? [...dl.querySelectorAll("a, img, input, button")] : [];
        const describe = (el) =>
          [el.tagName.toLowerCase(), el.getAttribute("alt"), el.getAttribute("title"), el.getAttribute("value"), clean(el.textContent),
            (el.getAttribute("src") || "").split("/").pop(), (el.getAttribute("onclick") || "").replace(/\d+/g, "#").slice(0, 80)]
            .filter(Boolean)
            .join(" ");
        return {
          index,
          cells: cells.map((c) => clean(c.textContent)),
          name: clean(cells[nameCol]?.textContent),
          status: clean(cells[statusCol]?.textContent),
          // 這一列的身分：整列文字＋下載元素的屬性（含報表編號），用來分辨「新出現的那一列」
          signature: clean(r.textContent) + "|" + clickables.map((el) => `${el.getAttribute("href") || ""}${el.getAttribute("onclick") || ""}`).join(","),
          links: clickables.map(describe),
        };
      });
      return { headers, items: items.filter((i) => i.cells.some(Boolean)) };
    }
    return { headers: [], items: [] };
  });
}

/** 我的報表的診斷資訊：表頭和每一列（報表名稱、狀態、下載欄元素描述），沒有金額 */
function describeQueue(queue) {
  const lines = [`我的報表表頭：${queue.headers.join(" / ") || "（找不到表格）"}`];
  for (const item of queue.items.slice(0, 15)) {
    lines.push(`- 第 ${item.index + 1} 列：${item.cells.map((c) => c.slice(0, 30)).join(" / ")}｜下載欄：${item.links.join("、") || "（空）"}`);
  }
  return lines.map((l) => redactText(l)).join("\n");
}

const isDone = (item) => /完成|成功|done|finish|complete/i.test(item.status) || (item.links.length > 0 && !/處理|排隊|等待|執行中|產生中/.test(item.status));
const isFailed = (item) => /失敗|錯誤|error|fail/i.test(item.status);

/**
 * 等「我的報表」出現新的那一列並完成，下載檔案。
 * @param {Set<string>} before  列印前「我的報表」各列的 signature
 */
async function waitForReport(page, config, { action, before, timeout, pollMs, notes }) {
  const { match, title } = REPORT_PAGES[action];
  const deadline = Date.now() + timeout;
  let queue;
  while (Date.now() < deadline) {
    const frame = await openLegacyFrame(page, config, REPORT_QUEUE_ACTION);
    queue = await readQueue(frame);
    const fresh = queue.items.filter((i) => match.test(i.name) && !before.has(i.signature));
    // 新列可能還在處理；完成的優先
    const done = fresh.filter((i) => isDone(i) && !isFailed(i));
    if (fresh.some(isFailed) && !done.length) {
      const error = new Error(`「${title}」報表產生失敗（我的報表顯示：${fresh.find(isFailed).status}）`);
      error.details = describeQueue(queue);
      throw error;
    }
    if (done.length) {
      if (done.length > 1) notes.push(`我的報表有 ${done.length} 份新的「${title}」，取表格裡的第一份`);
      return { frame, target: done[0] };
    }
    await sleep(pollMs);
  }
  const error = new Error(`等了 ${Math.round(timeout / 1000)} 秒，「我的報表」還沒有完成的「${title}」`);
  error.details = queue ? describeQueue(queue) : "（讀不到我的報表）";
  throw error;
}

/** 點下載元素，接住下載（主頁面或彈出視窗都可以），存成 600 權限的檔案 */
async function downloadFrom(page, frame, target, { outDir, baseName, timeout }) {
  const context = page.context();
  const rows = frame.locator("tr");
  const count = await rows.count();
  let row = null;
  for (let i = 0; i < count; i++) {
    const text = (await rows.nth(i).textContent()).replace(/\s+/g, " ").trim();
    if (text && target.cells.every((c) => !c || text.includes(c))) {
      row = rows.nth(i);
      break;
    }
  }
  if (!row) throw new Error("在我的報表裡找不到要下載的那一列");
  const candidates = row.locator("a, img[onclick], input[type=button], input[type=image], button");
  const n = await candidates.count();
  if (!n) throw new Error("那一列的下載欄沒有可以點的東西");
  // 優先點看起來是 Excel 的
  let pick = candidates.first();
  for (let i = 0; i < n; i++) {
    const el = candidates.nth(i);
    const desc = await el.evaluate((e) => `${e.getAttribute("alt") || ""} ${e.getAttribute("title") || ""} ${e.getAttribute("src") || ""} ${e.querySelector?.("img")?.getAttribute("src") || ""} ${e.textContent || ""}`);
    if (/xls|excel/i.test(desc)) {
      pick = el;
      break;
    }
  }

  const popups = [];
  const watched = [];
  let onPage;
  let onResponse;
  const result = await new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => settle(reject, new Error(`點了下載，${Math.round(timeout / 1000)} 秒內沒有收到檔案`)), timeout);
    function settle(fn, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    }
    const onDownload = (download) => settle(resolve, { download });
    const watch = (p) => {
      p.on("download", onDownload);
      watched.push(p);
    };
    for (const p of context.pages()) watch(p);
    onPage = (p) => {
      popups.push(p);
      watch(p);
    };
    // 有些系統直接在彈出視窗回傳檔案內容、不觸發下載：看回應的類型
    onResponse = async (response) => {
      const type = (response.headers()["content-type"] || "").toLowerCase();
      const disposition = response.headers()["content-disposition"] || "";
      if (!/excel|spreadsheet|octet-stream/.test(type) && !/attachment/i.test(disposition)) return;
      try {
        const body = await response.body();
        settle(resolve, { body, contentType: type, disposition });
      } catch {
        // 拿不到內容（真的觸發下載時會這樣）：交給下載事件
      }
    };
    context.on("page", onPage);
    context.on("response", onResponse);
    pick.click().catch((error) => settle(reject, error));
  }).finally(() => {
    context.off("page", onPage);
    context.off("response", onResponse);
  });

  fs.mkdirSync(outDir, { recursive: true });
  let file;
  let suggested = "";
  if (result.download) {
    suggested = result.download.suggestedFilename();
    const ext = path.extname(suggested) || ".bin";
    file = path.join(outDir, `${baseName}${ext}`);
    await result.download.saveAs(file);
  } else {
    const m = (result.disposition || "").match(/filename\*?=(?:UTF-8'')?"?([^";]+)/i);
    suggested = m ? decodeURIComponent(m[1]) : "";
    const ext = path.extname(suggested) || (/spreadsheetml/.test(result.contentType) ? ".xlsx" : ".xls");
    file = path.join(outDir, `${baseName}${ext}`);
    fs.writeFileSync(file, result.body);
  }
  fs.chmodSync(file, 0o600);
  for (const p of watched) p.removeAllListeners("download");
  for (const p of popups) await p.close().catch(() => {});
  return { file, suggestedFilename: suggested, size: fs.statSync(file).size };
}

/**
 * 產生並下載一份報表。
 * @param {import('playwright').Page} page
 * @param {object} config  特力設定（baseUrl、user）
 * @param {string} action  PayBankReport.action 或 PayReport.action
 * @param {(frame) => Promise<object>} fill  填查詢條件，回傳要記錄的條件說明
 * @returns {{ file, suggestedFilename, size, conditions, dialogs, notes }}
 */
export async function generateReport(page, config, action, fill, { outDir, baseName, timeout = 6 * 60_000, pollMs = 10_000 } = {}) {
  if (!REPORT_PAGES[action]) throw new Error(`不支援的報表：${action}`);
  const notes = [];
  const dialogs = [];
  // 列印時跳出的訊息：一般提示直接按確定；看起來會改資料的確認框一律按取消
  const onDialog = async (dialog) => {
    const message = redactText(dialog.message(), { user: config.user });
    dialogs.push(`${dialog.type()}：${message}`);
    if (dialog.type() === "confirm" && new RegExp(`刪除|送出|申請|修改|作廢|${DESTRUCTIVE}`, "i").test(dialog.message())) {
      await dialog.dismiss();
    } else {
      await dialog.accept();
    }
  };
  page.on("dialog", onDialog);
  try {
    // 列印前先記下「我的報表」已經有哪些，才分得出哪一份是這次產生的
    const queueFrame = await openLegacyFrame(page, config, REPORT_QUEUE_ACTION);
    const before = new Set((await readQueue(queueFrame)).items.map((i) => i.signature));

    const frame = await openLegacyFrame(page, config, action);
    const conditions = await fill(frame);
    conditions.報表格式 = `Excel（${(await chooseExcel(frame)) === "radio" ? "選項按鈕" : "下拉選單"}）`;
    await clickPrintButton(frame, action);
    await waitForStable(page, 20_000);
    const message = await frame
      .evaluate(() => (document.body?.innerText || "").replace(/\s+/g, " ").trim().slice(0, 300))
      .catch(() => "");
    if (/錯誤|失敗|不可|請輸入|請選擇/.test(message)) notes.push(`列印後頁面訊息：${redactText(message, { user: config.user }).slice(0, 150)}`);

    const { frame: qFrame, target } = await waitForReport(page, config, { action, before, timeout, pollMs, notes });
    const saved = await downloadFrom(page, qFrame, target, { outDir, baseName, timeout: 90_000 });
    return { ...saved, conditions, dialogs, notes, queueRow: { name: target.name, status: target.status } };
  } catch (error) {
    if (dialogs.length) error.details = [error.details, `跳出的訊息：${dialogs.join("；")}`].filter(Boolean).join("\n");
    const frames = page.frames().map((f) => stripUrl(f.url())).filter(Boolean);
    error.details = [error.details, `框架：${frames.join("、")}`].filter(Boolean).join("\n");
    throw error;
  } finally {
    page.off("dialog", onDialog);
  }
}

// ---- 兩份報表的查詢條件 ----

/** 銀行電匯對帳單：預計匯款日期 from～to（{y,m,d}），廠商留空、排序用預設 */
export function payBankConditions(from, to) {
  return async (frame) => {
    const start = await setDateField(frame, "startDate", from);
    const end = await setDateField(frame, "endDate", to);
    return { 預計匯款日期: `${start.value} ～ ${end.value}`, 日期設定方式: start.method };
  };
}

/** 應付帳款對帳單：入帳年月 from～to（{y,m}），選「入帳年月」那個選項 */
export function payReportConditions(from, to) {
  return async (frame) => {
    // 兩個 dateType 選項：選跟年月下拉同一列（或同一個區塊）的那個
    const picked = await frame.evaluate(() => {
      const radios = [...document.querySelectorAll('input[type="radio"][name="dateType"]')];
      const year = document.getElementById("startYear");
      const date = document.getElementById("startDate");
      if (!radios.length || !year) return "沒有日期類型選項";
      const near = radios.find((r) => {
        const row = r.closest("tr");
        return row && row.contains(year) && !row.contains(date);
      });
      // 找不到同一列時用第一個：偵察時看到的順序是「選項、入帳年月下拉、選項、日期」
      const radio = near || radios[0];
      radio.checked = true;
      radio.dispatchEvent(new Event("click", { bubbles: true }));
      radio.dispatchEvent(new Event("change", { bubbles: true }));
      return near ? "年月旁邊的選項" : "第一個選項";
    });
    const pad = (n) => String(n).padStart(2, "0");
    const choose = async (id, label) => {
      const select = frame.locator(`#${id}`);
      if (!(await select.count())) throw new Error(`找不到入帳年月的下拉選單 #${id}`);
      const options = await select.locator("option").allTextContents();
      const value = options.map((o) => o.trim()).find((o) => o === label || o === String(Number(label)));
      if (!value) throw new Error(`入帳年月的 #${id} 沒有「${label}」這個選項（有：${options.map((o) => o.trim()).join("、")}）`);
      await select.selectOption({ label: value });
    };
    await choose("startYear", String(from.y));
    await choose("startMonth", pad(from.m));
    await choose("endYear", String(to.y));
    await choose("endMonth", pad(to.m));
    return { 入帳年月: `${from.y}/${pad(from.m)} ～ ${to.y}/${pad(to.m)}`, 日期類型: picked };
  };
}
