// 特力訂單 PDF 放進 ERP：testrite_order_pdfs 一張 PO 一筆，檔案在 private bucket testrite-order-pdfs。
// 每張 PO 只留最新版：內容（SHA-256）一樣只更新「最後確認」時間；內容不同就放新檔、改記錄、刪舊檔。
// 特力 PDF 裡的產生時間固定是範本時間（2008/08/20），判斷有沒有新版只能比 SHA-256。
// 不印 PDF 內容（裡面有客人姓名、地址）。
import path from "node:path";
import { QUERY_PAGES, pdfInfo } from "./order-pdf.mjs";

export const ORDER_PDFS_BUCKET = "testrite-order-pdfs";
export const ORDER_PDFS_TABLE = "testrite_order_pdfs";
/** 和 bucket、資料表的上限一致 */
export const ORDER_PDF_MAX_BYTES = 20 * 1024 * 1024;
export const ORDER_PDF_KINDS = ["訂貨單", "廠送PO單"];

const COLUMNS = "id,po_number,kind,storage_path,sha256,file_size,page_count,version_count";

/** 物件路徑：<PO 號>/<SHA-256 前 16 碼>.pdf（換版就換路徑，瀏覽器不會拿到舊檔） */
export const orderPdfStoragePath = (po, sha256) => `${po}/${sha256.slice(0, 16)}.pdf`;

/**
 * 「頁面:PO:檔案」→ { action, kind, po, file }。
 * 頁面和 order-pdf-probe 的 --open 一樣（PoReport.action＝訂貨單、DeliveryPoReport.action＝廠送PO單）；
 * 檔名要用這張 PO 開頭（order-pdf-probe 存的是 <PO>-<時間>.pdf），避免放錯單。
 */
export function parseUploadSpec(spec) {
  const text = String(spec || "").trim();
  const example = "例如 PoReport.action:1105707574:output/order-pdfs/1105707574-20261223-230741.pdf";
  const first = text.indexOf(":");
  const second = first < 0 ? -1 : text.indexOf(":", first + 1);
  if (first < 0 || second < 0) throw new Error(`--file 要寫成「頁面:PO:檔案」，${example}`);
  const action = text.slice(0, first);
  const po = text.slice(first + 1, second);
  const file = text.slice(second + 1);
  if (!QUERY_PAGES[action]) throw new Error(`--file 的頁面只能是 ${Object.keys(QUERY_PAGES).join("、")}（收到 ${action || "空白"}）`);
  if (!/^\d{10}$/.test(po)) throw new Error(`--file 的 PO 號要是 10 碼數字（${example}）`);
  if (!file) throw new Error(`--file 沒有寫檔案（${example}）`);
  if (!path.basename(file).startsWith(`${po}-`) || !/\.pdf$/i.test(file)) {
    throw new Error(`--file 的檔案要是 ${po}-….pdf（檔名和 PO 號對不上，怕放錯單）`);
  }
  return { action, kind: QUERY_PAGES[action].name, po, file };
}

/** 放進 ERP 前檢查；不行就丟錯（不寫任何東西） */
export function checkOrderPdf({ po, kind, buffer }) {
  if (!/^\d{10}$/.test(String(po))) throw new Error("PO 號要是 10 碼數字");
  if (!ORDER_PDF_KINDS.includes(kind)) throw new Error(`種類只能是 ${ORDER_PDF_KINDS.join("、")}（收到 ${kind || "空白"}）`);
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new Error(`${po}：檔案是空的`);
  if (buffer.length > ORDER_PDF_MAX_BYTES) throw new Error(`${po}：檔案 ${Math.ceil(buffer.length / 1024)}K，超過 20 MB`);
  if (buffer.subarray(0, 5).toString("latin1") !== "%PDF-") throw new Error(`${po}：檔案不是 PDF`);
}

/**
 * 和 ERP 現有的記錄比：insert 第一次放、same 內容一樣、replace 換新版
 * @param {object|null} existing  testrite_order_pdfs 現有那一筆
 */
export function planOrderPdfStore(existing, { sha256 }) {
  if (!existing) return { action: "insert", versionCount: 1 };
  const current = Number(existing.version_count) || 1;
  if (existing.sha256 === sha256) return { action: "same", versionCount: current };
  return { action: "replace", versionCount: current + 1, oldPath: existing.storage_path };
}

/** 特力那邊的欄位（下單日期、列印時間、瀏覽狀態）：有給才寫，沒給就不動 */
function testriteFields({ orderDate, printedAt, viewStatus } = {}) {
  const out = {};
  if (orderDate !== undefined) out.testrite_order_date = orderDate;
  if (printedAt !== undefined) out.testrite_printed_at = printedAt;
  if (viewStatus !== undefined) out.testrite_view_status = viewStatus;
  return out;
}

async function loadRow(erp, po) {
  const rows = await erp.selectAll(ORDER_PDFS_TABLE, { select: COLUMNS, po_number: `eq.${po}`, order: "po_number" });
  return rows[0] ?? null;
}

/** 剛放上去的檔案，記錄沒寫成功時清掉；但若資料表已經指到這個檔（別的程序同時放了同一份）就留著 */
async function cleanupUploaded(erp, po, objectPath) {
  try {
    const row = await loadRow(erp, po);
    if (row?.storage_path === objectPath) return "kept";
    await erp.removeObjects(ORDER_PDFS_BUCKET, [objectPath]);
    return "removed";
  } catch {
    return "failed";
  }
}

/**
 * 放一份 PDF 進 ERP。save=false（預設）只比對、回傳會做什麼，不寫任何東西。
 * @returns {Promise<{ po, kind, action, path, pages, size, sha256, versionCount, saved, oldPath?, oldRemoved?, note? }>}
 */
export async function storeOrderPdf(erp, { po, kind, buffer, testrite, now = new Date(), save = false }) {
  checkOrderPdf({ po, kind, buffer });
  const info = pdfInfo(buffer);
  const objectPath = orderPdfStoragePath(po, info.sha256);
  const existing = await loadRow(erp, po);
  const plan = planOrderPdfStore(existing, info);
  const result = {
    po,
    kind,
    action: plan.action,
    path: plan.action === "same" ? existing.storage_path : objectPath,
    pages: info.pages,
    size: info.size,
    sha256: info.sha256,
    versionCount: plan.versionCount,
    kindChanged: Boolean(existing && existing.kind !== kind),
    saved: false,
  };
  if (plan.action === "replace") result.oldPath = plan.oldPath;
  if (!save) return result;

  const stamp = now.toISOString();
  const extra = testriteFields(testrite);

  if (plan.action === "same") {
    const rows = await erp.update(
      ORDER_PDFS_TABLE,
      { po_number: `eq.${po}`, sha256: `eq.${info.sha256}` },
      { kind, checked_at: stamp, updated_at: stamp, ...extra },
    );
    if (!rows?.length) throw new Error(`${po}：ERP 的記錄在比對後被改過，這次沒有更新，請再跑一次`);
    return { ...result, saved: true };
  }

  await erp.upload(ORDER_PDFS_BUCKET, objectPath, buffer, { contentType: "application/pdf" });

  if (plan.action === "insert") {
    try {
      await erp.insert(ORDER_PDFS_TABLE, [
        {
          po_number: po,
          kind,
          storage_path: objectPath,
          sha256: info.sha256,
          file_size: info.size,
          page_count: info.pages || null,
          version_count: 1,
          first_fetched_at: stamp,
          fetched_at: stamp,
          checked_at: stamp,
          updated_at: stamp,
          ...extra,
        },
      ]);
    } catch (error) {
      const cleanup = await cleanupUploaded(erp, po, objectPath);
      error.message += cleanup === "failed" ? `（剛放上去的檔案 ${objectPath} 沒清掉）` : "";
      throw error;
    }
    return { ...result, saved: true };
  }

  // replace：先放新檔 → 改記錄（只改比對時那一版，避免蓋掉別人剛換的）→ 刪舊檔
  let rows;
  try {
    rows = await erp.update(
      ORDER_PDFS_TABLE,
      { po_number: `eq.${po}`, sha256: `eq.${existing.sha256}` },
      {
        kind,
        storage_path: objectPath,
        sha256: info.sha256,
        file_size: info.size,
        page_count: info.pages || null,
        version_count: plan.versionCount,
        fetched_at: stamp,
        checked_at: stamp,
        updated_at: stamp,
        ...extra,
      },
    );
  } catch (error) {
    const cleanup = await cleanupUploaded(erp, po, objectPath);
    error.message += cleanup === "failed" ? `（剛放上去的檔案 ${objectPath} 沒清掉）` : "";
    throw error;
  }
  if (!rows?.length) {
    await cleanupUploaded(erp, po, objectPath);
    throw new Error(`${po}：ERP 的記錄在比對後被改過，這次沒有換版，請再跑一次`);
  }
  let oldRemoved = false;
  if (plan.oldPath && plan.oldPath !== objectPath) {
    try {
      await erp.removeObjects(ORDER_PDFS_BUCKET, [plan.oldPath]);
      oldRemoved = true;
    } catch {
      oldRemoved = false;
    }
  }
  return { ...result, saved: true, oldRemoved };
}
