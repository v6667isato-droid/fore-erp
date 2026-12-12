// 特力的非同步報表：在報表頁按「列印」→ 報表進「我的報表」（ReportQueue.action）排隊 → 完成後下載。
//
// Patrick 2026/12/12 同意：只有「銀行電匯對帳單」「應付帳款對帳單」「每週到貨率暨延誤交貨扣款明細表」三頁
// 可以按列印、下載報表（到貨率明細表是後來同意的，用來查到貨率扣款是哪張 PO）。
// 列印只會產生報表，不會改到特力的訂單、發票或付款資料。其他按鈕、其他頁面照樣全部擋掉。
import fs from "node:fs";
import path from "node:path";
import { addMonths, openLegacyFrame, setDateField, taipeiToday, waitForStable } from "./legacy.mjs";
import { redactText, stripUrl } from "./redact.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 可以按列印的報表頁（鍵是 action），name 用來在「我的報表」裡認出這份報表 */
export const REPORT_PAGES = {
  "PayBankReport.action": { title: "銀行電匯對帳單", match: /電匯/ },
  "PayReport.action": { title: "應付帳款對帳單", match: /應付帳款/ },
  "WeeklyRateReport.action": { title: "每週到貨率暨延誤交貨扣款明細表", match: /到貨率/ },
};

export const REPORT_QUEUE_ACTION = "ReportQueue.action";

// Struts 方法名稱看起來會改資料的一律不放行（列印、查詢、下載可以）
const DESTRUCTIVE = "save|update|delete|del|remove|cancel|submit|confirm|upload|import|apply|approve|modify|edit";

/** 報表工作要放行的 POST：三個報表頁（含列印）＋我的報表（不含刪除之類） */
export const REPORT_POST_RULES = [
  new RegExp(`/TLW/(PayBankReport|PayReport|WeeklyRateReport)(!(?![A-Za-z]*(${DESTRUCTIVE}))[A-Za-z]+)?\\.action$`, "i"),
  new RegExp(`/TLW/ReportQueue(!(?![A-Za-z]*(${DESTRUCTIVE}))[A-Za-z]+)?\\.action$`, "i"),
];

/** 放行的路徑上，送出內容（欄位名稱或值）像刪除、取消的一律擋下：防止誤按我的報表的「刪除」 */
export const REPORT_DENY_BODY = /刪除|(?:^|[^A-Za-z])(?:[Dd]el|[Dd]elete|[Rr]emove|[Cc]ancel|DEL|DELETE|REMOVE)(?![a-z])/;

/** 唯讀保護的 denyRules：報表頁和我的報表上，送出內容像刪除的照樣擋（其他工作的查詢不受影響） */
export const REPORT_DENY_RULES = [{ path: /\/TLW\/(PayBankReport|PayReport|WeeklyRateReport|ReportQueue)\b/, body: REPORT_DENY_BODY }];

/** 預設期間：預計匯款日期上個月 1 日～本月 5 日；入帳年月 3 個月前～2 個月後 */
export function defaultRanges(today = taipeiToday()) {
  const lastMonth = addMonths({ ...today, d: 1 }, -1);
  return {
    bankFrom: lastMonth,
    bankTo: { ...today, d: 5 },
    ymFrom: addMonths({ ...today, d: 1 }, -3),
    ymTo: addMonths({ ...today, d: 1 }, 2),
  };
}

/** 只有允許的報表頁可以按列印；這是 clickButton 不准按列印的唯一例外 */
export async function clickPrintButton(frame, action) {
  if (!REPORT_PAGES[action]) throw new Error(`程式不允許在 ${action} 按「列印」（只有銀行電匯對帳單、應付帳款對帳單、每週到貨率暨延誤交貨扣款明細表可以）`);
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

// 我的報表的實際版面（2026/12/12 第一次實跑看到的）：外層排版表格裡再包一個表格，欄位是
// 刪除｜報表名稱｜列印日期時間｜報表說明｜報表格式｜報表內容｜報表狀態｜完成時間。
// 報表名稱像「HOLA-銀行電匯對帳單」，報表說明是查詢條件，報表內容是「未點選／已點選」（下載過沒有）。

/** 下載欄裡可以點的元素（單純的圖示不算：「報表格式」欄的 Excel 圖示只是顯示用） */
const CLICKABLE = "a, button, input[type=image], input[type=button], [onclick]";

/**
 * 讀「我的報表」的表格。
 * 每一列：名稱、狀態、識別用的 signature（不含會變的狀態、點選、完成時間）、下載欄裡可以點的元素。
 * 「刪除」那一欄完全不讀，下載元素也排除任何看起來是刪除的東西。
 */
async function readQueue(frame) {
  return frame.evaluate((CLICKABLE) => {
    const clean = (t) => (t || "").replace(/\s+/g, " ").trim();
    const allRows = [...document.querySelectorAll("tr")];
    // 表頭：同一列裡有一格就是「報表名稱」、一格是「…狀態」（外層排版表格的列整包文字都有，要排除）
    const headerRow = allRows.find((r) => {
      const texts = [...r.children].map((c) => clean(c.textContent));
      return texts.some((t) => t.length <= 8 && /報表名稱/.test(t)) && texts.some((t) => t.length <= 8 && /狀態/.test(t));
    });
    if (!headerRow) return { headers: [], items: [], page: clean(document.body?.innerText).slice(0, 200) };
    const headers = [...headerRow.children].map((c) => clean(c.textContent));
    const col = (re) => headers.findIndex((h) => re.test(h));
    const nameCol = col(/報表名稱/);
    const statusCol = col(/狀態/);
    const deleteCol = col(/刪除/);
    // 下載元素在哪一欄：有「下載／檔案」欄就用它，否則看「報表格式」「報表內容」，都沒有就看名稱、狀態、刪除以外的欄
    let downloadCols = headers.map((h, i) => (/下載|檔案/.test(h) ? i : -1)).filter((i) => i >= 0);
    if (!downloadCols.length) downloadCols = headers.map((h, i) => (/格式|內容/.test(h) ? i : -1)).filter((i) => i >= 0);
    if (!downloadCols.length) downloadCols = headers.map((_, i) => i).filter((i) => ![nameCol, statusCol, deleteCol].includes(i));
    // 識別一列用的欄：狀態、點選、完成時間、下載、刪除以外的（名稱＋列印時間＋報表說明）
    const idCols = headers.map((h, i) => i).filter((i) => i !== statusCol && i !== deleteCol && !/內容|完成|下載|檔案/.test(headers[i]));

    const describe = (el) =>
      [el.tagName.toLowerCase(), el.getAttribute("type"), el.getAttribute("alt"), el.getAttribute("title"), el.getAttribute("value"),
        clean(el.textContent), (el.getAttribute("src") || el.querySelector("img")?.getAttribute("src") || "").split("/").pop(),
        (el.getAttribute("onclick") || el.getAttribute("href") || "").replace(/\d+/g, "#").slice(0, 80)]
        .filter(Boolean)
        .join(" ");
    const forbidden = (el) =>
      el.matches("input[type=checkbox], input[type=radio], input[type=submit], input[type=reset]") ||
      /刪除|delete|remove|(^|[^a-z])del([^a-z]|$)/i.test(
        [el.getAttribute("value"), el.getAttribute("title"), el.getAttribute("alt"), el.getAttribute("name"), el.getAttribute("id"),
          el.getAttribute("onclick"), el.getAttribute("href"), el.textContent].join(" "),
      );

    const table = headerRow.closest("table");
    const rows = [...table.rows];
    const items = rows.slice(rows.indexOf(headerRow) + 1).map((r, index) => {
      const cells = [...r.children];
      const links = [];
      for (const c of downloadCols) {
        const cell = cells[c];
        if (!cell) continue;
        [...cell.querySelectorAll(CLICKABLE)].forEach((el, k) => {
          // 包在連結裡的元素只算外面那個連結
          if (el.tagName !== "A" && el.closest("a") && cell.contains(el.closest("a"))) return;
          if (forbidden(el)) return;
          links.push({ col: c, k, desc: describe(el) });
        });
      }
      const texts = cells.map((c) => clean(c.textContent));
      return {
        index,
        domIndex: allRows.indexOf(r),
        cells: texts,
        name: texts[nameCol] || "",
        status: texts[statusCol] || "",
        signature: idCols.map((i) => texts[i] || "").join("|"),
        links,
      };
    });
    return { headers, items: items.filter((i) => i.name || i.status) };
  }, CLICKABLE);
}

/** 我的報表的診斷資訊：表頭和每一列（名稱、時間、條件、狀態、下載欄元素描述），沒有金額 */
function describeQueue(queue) {
  const lines = [`我的報表表頭：${queue.headers.join(" / ") || `（找不到表格；頁面開頭：${queue.page || "—"}）`}`];
  for (const item of queue.items.slice(0, 8)) {
    lines.push(`- 第 ${item.index + 1} 列：${item.cells.map((c) => c.slice(0, 40)).join(" / ")}｜下載欄：${item.links.map((l) => l.desc).join("、") || "（空）"}`);
  }
  return lines.map((l) => redactText(l)).join("\n");
}

const isDone = (item) => /完成|成功|done|finish|complete/i.test(item.status) || (item.links.length > 0 && !/處理|排隊|等待|執行中|產生中/.test(item.status));
const isFailed = (item) => /失敗|錯誤|error|fail/i.test(item.status);

/** 進度訊息裡的一列報表：名稱「狀態」 */
const rowLabel = (item) => redactText(`${item.name || "（沒有名稱）"}「${item.status || "—"}」`);

/**
 * 等「我的報表」出現新的那一列並完成。
 * @param {Set<string>} before  列印前「我的報表」各列的 signature
 * @param {number} noRowTimeout  按了列印這麼久，我的報表連一列新的都沒有，就當作列印沒送出、提早結束
 */
async function waitForReport(page, config, { action, before, timeout, noRowTimeout, pollMs, notes, progress }) {
  const { match, title } = REPORT_PAGES[action];
  const started = Date.now();
  const deadline = started + timeout;
  let queue;
  while (Date.now() < deadline) {
    const frame = await openLegacyFrame(page, config, REPORT_QUEUE_ACTION);
    queue = await readQueue(frame);
    const waited = Math.round((Date.now() - started) / 1000);
    const freshAll = queue.items.filter((i) => !before.has(i.signature));
    const fresh = freshAll.filter((i) => match.test(i.name));
    // 新列可能還在處理；完成的優先
    const done = fresh.filter((i) => isDone(i) && !isFailed(i));
    if (fresh.some(isFailed) && !done.length) {
      const error = new Error(`「${title}」報表產生失敗（我的報表顯示：${fresh.find(isFailed).status}）`);
      error.details = describeQueue(queue);
      throw error;
    }
    if (done.length) {
      if (done.length > 1) notes.push(`我的報表有 ${done.length} 份新的「${title}」，取表格裡的第一份`);
      return { frame, target: done[0], queue };
    }
    // 名稱對不上：列印後只多了一份、而且已經完成，就是這次的報表（報表名稱可能不是頁面標題）
    const others = freshAll.filter((i) => !match.test(i.name));
    if (!fresh.length && others.length === 1 && isDone(others[0]) && !isFailed(others[0])) {
      notes.push(`我的報表裡的名稱是「${redactText(others[0].name)}」，不像「${title}」；因為是列印後唯一新增的報表，就用它`);
      return { frame, target: others[0], queue };
    }
    if (!freshAll.length && Date.now() - started > noRowTimeout) {
      const error = new Error(`按了列印 ${waited} 秒，「我的報表」都沒有出現新的報表（列印可能沒有送出）`);
      error.details = describeQueue(queue);
      throw error;
    }
    progress(
      freshAll.length
        ? `等報表完成（已等 ${waited} 秒）：${freshAll.map(rowLabel).join("、")}`
        : `我的報表還沒出現新的報表（已等 ${waited} 秒）`,
    );
    await sleep(pollMs);
  }
  const error = new Error(`等了 ${Math.round(timeout / 1000)} 秒，「我的報表」還沒有完成的「${title}」`);
  error.details = queue ? describeQueue(queue) : "（讀不到我的報表）";
  throw error;
}

/** 點下載元素，接住下載（主頁面或彈出視窗都可以），存成 600 權限的檔案 */
async function downloadFrom(page, frame, target, { outDir, baseName, timeout }) {
  const context = page.context();
  if (!target.links.length) throw new Error(`「${target.name}」那一列的報表格式／報表內容欄沒有可以點的東西`);
  // 優先點看起來是 Excel 的
  const link = target.links.find((l) => /xls|excel/i.test(l.desc)) || target.links[0];
  // 用 readQueue 記下的位置找元素，點之前再確認一次：同一列、不是刪除
  const handle = await frame.evaluateHandle(
    ({ domIndex, col, k, name, signatureCells, CLICKABLE }) => {
      const row = document.querySelectorAll("tr")[domIndex];
      if (!row) return null;
      const text = row.textContent.replace(/\s+/g, " ");
      if (!text.includes(name) || !signatureCells.every((c) => text.includes(c))) return null;
      const el = row.children[col]?.querySelectorAll(CLICKABLE)[k];
      if (!el || el.matches("input[type=checkbox], input[type=submit]")) return null;
      const attrs = [el.getAttribute("value"), el.getAttribute("title"), el.getAttribute("alt"), el.getAttribute("onclick"), el.getAttribute("href"), el.textContent].join(" ");
      return /刪除|delete|remove/i.test(attrs) ? null : el;
    },
    {
      domIndex: target.domIndex,
      col: link.col,
      k: link.k,
      name: target.name,
      signatureCells: target.signature.split("|").filter((c) => c && c.length < 60),
      CLICKABLE,
    },
  );
  const pick = handle.asElement();
  if (!pick) throw new Error("我的報表在讀取後變了，找不到要下載的那一列（為了安全不點）");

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
    // saveAs 會等下載完成，本身沒有逾時
    let timer;
    await Promise.race([
      result.download.saveAs(file),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`檔案 ${Math.round(timeout / 1000)} 秒內沒有下載完`)), timeout);
      }),
    ]).finally(() => clearTimeout(timer));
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
 * @param {(message: string) => void} [progress]  進度訊息（不含金額和登入資料）
 * @returns {{ file, suggestedFilename, size, conditions, dialogs, notes }}
 */
export async function generateReport(
  page,
  config,
  action,
  fill,
  { outDir, baseName, timeout = 6 * 60_000, noRowTimeout = 2 * 60_000, pollMs = 10_000, progress = () => {} } = {},
) {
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
    progress("讀取我的報表（列印前）");
    const queueFrame = await openLegacyFrame(page, config, REPORT_QUEUE_ACTION);
    const before = new Set((await readQueue(queueFrame)).items.map((i) => i.signature));

    progress(`打開「${REPORT_PAGES[action].title}」、填查詢條件`);
    const frame = await openLegacyFrame(page, config, action);
    const conditions = await fill(frame);
    conditions.報表格式 = `Excel（${(await chooseExcel(frame)) === "radio" ? "選項按鈕" : "下拉選單"}）`;
    progress(`按列印（${Object.entries(conditions).map(([k, v]) => `${k} ${v}`).join("｜")}）`);
    await clickPrintButton(frame, action);
    await waitForStable(page, 20_000);
    const message = await frame
      .evaluate(() => (document.body?.innerText || "").replace(/\s+/g, " ").trim().slice(0, 300))
      .catch(() => "");
    if (/錯誤|失敗|不可|請輸入|請選擇/.test(message)) notes.push(`列印後頁面訊息：${redactText(message, { user: config.user }).slice(0, 150)}`);

    const { frame: qFrame, target, queue } = await waitForReport(page, config, { action, before, timeout, noRowTimeout, pollMs, notes, progress });
    progress(`報表完成，下載中：${rowLabel(target)}`);
    let saved;
    try {
      saved = await downloadFrom(page, qFrame, target, { outDir, baseName, timeout: 90_000 });
    } catch (error) {
      error.details = [error.details, describeQueue(queue)].filter(Boolean).join("\n");
      throw error;
    }
    progress(`下載完成（${saved.size} bytes）`);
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

// ---- 每週到貨率暨延誤交貨扣款明細表 ----

/** 「第38週 2026/09/20~2026/09/26」→ { week: 38, from: "2026-09-20", to: "2026-09-26" } */
export function parseWeekOption(label) {
  const m = String(label).match(/第\s*(\d+)\s*週\s*(\d{4})\/(\d{2})\/(\d{2})\s*[~～]\s*(\d{4})\/(\d{2})\/(\d{2})/);
  if (!m) return null;
  return { week: Number(m[1]), from: `${m[2]}-${m[3]}-${m[4]}`, to: `${m[5]}-${m[6]}-${m[7]}` };
}

/** 年度下拉改了之後，等週次選單換成那一年的週（有的頁面會重新載入選項） */
async function chooseYearWeek(frame, yearId, weekId, { y, w }) {
  const year = frame.locator(`#${yearId}`);
  if (!(await year.count())) throw new Error(`找不到週別的年度下拉選單 #${yearId}`);
  const years = (await year.locator("option").allTextContents()).map((o) => o.trim());
  if (!years.includes(String(y))) throw new Error(`#${yearId} 沒有 ${y} 年（有：${years.join("、")}）`);
  if ((await year.inputValue()) !== String(y)) await year.selectOption({ label: String(y) });
  const week = frame.locator(`#${weekId}`);
  const deadline = Date.now() + 15_000;
  let labels = [];
  while (Date.now() < deadline) {
    labels = (await week.locator("option").allTextContents().catch(() => [])).map((o) => o.trim());
    // 第 1 週的結束日在那一年，代表選項已經換成那一年的週
    const first = labels.map(parseWeekOption).find((o) => o && o.week === 1);
    if (first && first.to.startsWith(String(y))) break;
    await sleep(500);
  }
  const label = labels.find((l) => parseWeekOption(l)?.week === w);
  if (!label) throw new Error(`#${weekId} 找不到 ${y} 年第 ${w} 週（有 ${labels.length} 個選項：${labels.slice(0, 3).join("、")}…）`);
  await week.selectOption({ label });
  return label;
}

/**
 * 每週到貨率暨延誤交貨扣款明細表：週別 from～to（{ y, w }，w 是特力的週次「第N週」）。店別、廠商留空＝全部。
 */
export function weeklyRateConditions(from, to) {
  return async (frame) => {
    const start = await chooseYearWeek(frame, "startYear", "startWeek", from);
    const end = await chooseYearWeek(frame, "endYear", "endWeek", to);
    return { 週別: `${from.y} ${start} ～ ${to.y} ${end}` };
  };
}
