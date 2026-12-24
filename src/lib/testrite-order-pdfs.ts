/**
 * 特力訂單 PDF（testrite_order_pdfs）共用規則：PO 號判斷、種類名稱、顯示格式。
 * 檔案由 fore-bot 從特力抓下來放進 ERP，ERP 這邊只讀。Supabase 存取在 testrite-order-pdf-client.ts。
 */
import { normalizeChannelOrderNumber } from "@/lib/channel-order-number";

/** private bucket；路徑：<PO 號>/<SHA-256 前 16 碼>.pdf */
export const TESTRITE_ORDER_PDFS_BUCKET = "testrite-order-pdfs";

/** 暫時連結的有效時間（秒） */
export const TESTRITE_ORDER_PDF_URL_SECONDS = 60 * 60;

/** 連結快過期前就換新的（毫秒）：比有效時間早 10 分鐘 */
export const TESTRITE_ORDER_PDF_URL_REFRESH_MS = (TESTRITE_ORDER_PDF_URL_SECONDS - 10 * 60) * 1000;

export type TestriteOrderPdfKind = "訂貨單" | "廠送PO單";

/**
 * 訂單上存的通路訂貨單號 → 拿來查 PDF 的特力 PO 號。
 * 特力 PO 號固定 10 位數；不是的話（沒填、其他通路的格式）回傳 null，不去查。
 */
export function testritePoForLookup(raw: string | null | undefined): string | null {
  const po = normalizeChannelOrderNumber(raw);
  return /^\d{10}$/.test(po) ? po : null;
}

/** 畫面上的種類名稱 */
export function testriteOrderPdfKindLabel(kind: string): string {
  if (kind === "訂貨單") return "店內訂貨單";
  if (kind === "廠送PO單") return "廠送PO單（直送客人）";
  return kind || "特力訂單";
}

/** 「2 頁」；沒有頁數時回傳空字串 */
export function formatPdfPageCount(pages: number | null | undefined): string {
  return typeof pages === "number" && Number.isFinite(pages) && pages > 0 ? `${pages} 頁` : "";
}

/** 新的 PDF 下載時的檔名：特力訂單-<PO 號>.pdf */
export function testriteOrderPdfFileName(po: string): string {
  return `特力訂單-${po}.pdf`;
}
