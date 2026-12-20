// 「廠送PO單」（DeliveryPoReport.action）共用工具：偵察（recon --query-po）和上傳簽收單都用這裡。
//
// 真實網站的結構（2026/12 偵察）：
// - 查詢表單 mainForm：選「訂單進階查詢」、填 PO 號區間、「下單日期」起訖，按「查詢」（name=method:showList）。
//   日期預設只查最近兩個月，更早下的單要帶日期才查得到。廠編欄位有 AJAX 檢查，不填。
// - 結果頁每列有一個序號 N：上傳欄位是表格上方的 #inputfileN（在 #frmUploadN 裡，透明疊在「瀏覽...」上），
//   「上傳附件」是 doPoProcess('PO','N')，驗收狀態在 #specStatusN，已上傳的檔名在 #fileLabelN，
//   已上傳時「下載」鈕 #downloadButtonN 才看得到。
import { clickButton, openLegacyFrame, waitForStable } from "./legacy.mjs";

export const DELIVERY_PO_ACTION = "DeliveryPoReport.action";
/** 查詢只放行這個路徑（表單送回同一頁） */
export const DELIVERY_PO_QUERY_POST = /^\/TLW\/DeliveryPoReport\.action$/;
/** 放行的查詢裡，送出內容像列印、上傳、刪除、更新、儲存、匯入的照樣擋下 */
export const DELIVERY_PO_QUERY_DENY = /列印|print|upload|上傳|delete|刪除|remove|update|更新|save|儲存|import|匯入/i;
/** 選檔後頁面自動把檔案送到這裡（存到特力的暫存區，回傳存好的檔名），也用來查上傳進度 */
export const FILE_UPLOAD_POST = /^\/TLW\/fileUpload\.action$/;
/** 「上傳附件」：把暫存的檔案掛到 PO，驗收狀態變「待驗收」 */
export const DO_PO_PROCESS_POST = /^\/TLW\/DeliveryPoReport!doPoProcess\.action$/;

/** YYYY/MM/DD 而且是真的日期 */
export function isValidDate(text) {
  const m = /^(\d{4})\/(\d{2})\/(\d{2})$/.exec(text);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
}

/** { y, m, d } → YYYY/MM/DD */
export const slashDate = ({ y, m, d }) => `${y}/${String(m).padStart(2, "0")}/${String(d).padStart(2, "0")}`;

/**
 * （在頁面裡執行）查詢表單選「訂單進階查詢」、填 PO 號區間；有給日期時查詢條件選「下單日期」並填起訖。
 * 直接設值，不觸發廠編檢查之類的事件。date 是舊的寫法（起訖同一天）。
 */
export function fillDeliveryPoQuery({ po, date, startDate, endDate }) {
  const byId = (id) => {
    const el = document.getElementById(id);
    if (!el) throw new Error(`找不到欄位 #${id}`);
    return el;
  };
  const from = startDate || date;
  const to = endDate || date;
  byId("isNewFormN").checked = true;
  byId("startPoNo").value = po;
  byId("endPoNo").value = po;
  if (from && to) {
    const type = byId("dateType");
    const orderDate = [...type.options].find((o) => /下單/.test(o.textContent));
    if (!orderDate) throw new Error("找不到「下單日期」的查詢條件");
    type.value = orderDate.value;
    // 日期欄是唯讀的日曆欄，直接設值
    byId("startDate").value = from;
    byId("endDate").value = to;
  }
}

/** （在頁面裡執行）mainForm 會送出的欄位值（不含按鈕、檔案；單選／勾選只取有勾的） */
export function readMainFormValues() {
  const form = document.forms.mainForm;
  if (!form) return [];
  return [...form.elements]
    .filter((el) => el.name && !["submit", "button", "reset", "image", "file"].includes(el.type))
    .filter((el) => !["radio", "checkbox"].includes(el.type) || el.checked)
    .map((el) => ({ name: el.name, value: String(el.value || "").trim().slice(0, 60) }));
}

/**
 * （在頁面裡執行）結果頁每一列的狀態。只回傳上傳需要的東西，不讀店名、日期之類的其他欄位。
 * 回傳 [{ index, po, status, statusDate, hasFile, fileLabel, attachId, canUpload, maxSizeKb }]
 * - index：這列的序號 N（上傳欄位 #inputfileN、「上傳附件」doPoProcess('PO','N')）
 * - hasFile：特力上已經有簽收單（「下載」鈕看得到，或檔名欄有值）
 * - canUpload：這列有上傳欄位和「上傳附件」按鈕
 */
export function readDeliveryRows() {
  const visible = (el) => {
    if (!el) return false;
    for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.display === "none" || style.visibility === "hidden") return false;
    }
    return true;
  };
  const text = (el) => (el ? el.textContent.replace(/\s+/g, " ").trim() : "");
  const value = (id) => {
    const el = document.getElementById(id);
    return el && "value" in el ? String(el.value || "").trim() : "";
  };
  const INDEX_ID = /^(?:attachDesc|specStatus|fileLabel|attachId|expShipDate|expInstallDate|statusDate|downloadButton|deleteButton|fileName|fileZone)(\d+)$/;
  const PROCESS = /doPoProcess\(\s*'([^']*)'\s*,\s*'?(\d+)'?\s*\)/;
  const maxSizeEl = document.querySelector('input[name="maxSize"]');
  const maxSizeKb = maxSizeEl && /^\d+$/.test(maxSizeEl.value) ? Number(maxSizeEl.value) : null;

  const rows = [];
  for (const box of document.querySelectorAll('input[type="checkbox"][name="poNo"]')) {
    const tr = box.closest("tr");
    if (!tr) continue;
    let index = null;
    let po = "";
    for (const el of tr.querySelectorAll("[onclick]")) {
      const m = PROCESS.exec(el.getAttribute("onclick") || "");
      if (m) {
        po = m[1];
        index = Number(m[2]);
        break;
      }
    }
    if (index === null) {
      for (const el of tr.querySelectorAll("[id]")) {
        const m = INDEX_ID.exec(el.id);
        if (m) {
          index = Number(m[1]);
          break;
        }
      }
    }
    if (!po) po = String(box.value || "").trim();

    // 驗收狀態：#specStatusN；狀態更新時間：#statusDateN。沒有的話照表頭找同一欄
    const table = tr.closest("table");
    const header = table && [...table.rows].find((r) => r.querySelector("th"));
    const byHeader = (re) => {
      const col = header ? [...header.cells].findIndex((c) => re.test(c.textContent)) : -1;
      return col >= 0 && tr.cells[col] ? text(tr.cells[col]) : "";
    };
    let status = index !== null ? text(document.getElementById(`specStatus${index}`)) : "";
    if (!status) status = byHeader(/驗收狀態/);
    let statusDate = index !== null ? text(document.getElementById(`statusDate${index}`)) : "";
    if (!statusDate) statusDate = byHeader(/狀態更新時間/);
    const fileLabel = index !== null ? value(`fileLabel${index}`) : "";
    const download = index !== null ? document.getElementById(`downloadButton${index}`) : null;
    const hasUploadButton = [...tr.querySelectorAll("[onclick]")].some((el) => PROCESS.test(el.getAttribute("onclick") || ""));
    rows.push({
      index,
      po,
      status: status.slice(0, 30),
      // 只留日期時間的字（上傳附件成功時特力會改成當下時間，用來分辨是不是剛傳的）
      statusDate: (statusDate.match(/\d{4}[/-]\d{2}[/-]\d{2}(?:\s+\d{2}:\d{2}(?::\d{2})?)?/) || [""])[0],
      hasFile: visible(download) || Boolean(fileLabel),
      fileLabel,
      attachId: index !== null ? value(`attachId${index}`) : "",
      canUpload: index !== null && hasUploadButton && Boolean(document.getElementById(`inputfile${index}`)),
      maxSizeKb,
    });
  }
  return rows;
}

/** （在頁面裡執行）頁面上「查無資料」之類的提示 */
function readNotices() {
  const out = [];
  for (const el of document.querySelectorAll("td, div, span, p, font")) {
    if (el.children.length) continue;
    const t = el.textContent.replace(/\s+/g, " ").trim();
    if (t && t.length <= 30 && /查無|無資料|沒有資料|無符合/.test(t)) out.push(t);
  }
  return [...new Set(out)];
}

/** 找「廠送PO單」的框架（查詢後網址可能變成 DeliveryPoReport!showList.action 之類） */
export function findDeliveryFrame(page) {
  return page.frames().find((f) => /\/TLW\/DeliveryPoReport[.!]/.test(f.url())) || null;
}

/**
 * 打開「廠送PO單」，用「訂單進階查詢」查一張 PO（下單日期 startDate～endDate，YYYY/MM/DD），只按「查詢」。
 * 回傳 { frame, rows, notices, values }，values 是送出前的查詢條件（除錯用）。
 */
export async function queryDeliveryPo(page, config, { po, startDate, endDate }) {
  if (!/^\d{10}$/.test(po)) throw new Error(`PO 號要是 10 碼數字：${po}`);
  await openLegacyFrame(page, config, DELIVERY_PO_ACTION);
  let frame = findDeliveryFrame(page);
  if (!frame) throw new Error("找不到「廠送PO單」的框架");
  await frame.evaluate(fillDeliveryPoQuery, { po, startDate, endDate });
  const values = await frame.evaluate(readMainFormValues);
  await clickButton(frame, "查詢");
  await waitForStable(page);
  frame = findDeliveryFrame(page);
  if (!frame) throw new Error("查詢後找不到「廠送PO單」的框架");
  await frame.waitForLoadState("load", { timeout: 30_000 }).catch(() => {});
  const rows = await frame.evaluate(readDeliveryRows);
  const notices = await frame.evaluate(readNotices);
  return { frame, rows, notices, values };
}
