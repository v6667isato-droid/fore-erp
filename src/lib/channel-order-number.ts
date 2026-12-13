/**
 * 通路訂貨單號（orders.external_po_number）：通路那邊的訂單編號，各通路共用一個欄位。
 * 特力（Hola）是 10 位數的 PO 號；其他通路格式不固定，沒有就留空。
 *
 * 是「代碼」不是數字（可能有開頭 0、也可能有英文），一律當字串處理。
 */

/** 特力（HOLA）在 ERP 的通路名稱 */
export const HOLA_CHANNEL_NAME = "Hola";

/** 一般通路訂貨單號的長度上限（避免貼進整段訊息） */
export const CHANNEL_ORDER_NUMBER_MAX_LENGTH = 40;

/** 全形轉半形、去掉所有空白（含全形空白）；空字串代表沒有填 */
export function normalizeChannelOrderNumber(raw: string | null | undefined): string {
  return String(raw ?? "")
    .normalize("NFKC")
    .replace(/\s+/g, "");
}

export function isHolaChannel(channelName: string | null | undefined): boolean {
  return (channelName ?? "").trim().toLowerCase() === HOLA_CHANNEL_NAME.toLowerCase();
}

/** 輸入框的提示文字 */
export function channelOrderNumberHint(channelName: string | null | undefined): string {
  return isHolaChannel(channelName) ? "特力 PO 號，10 位數" : "通路那邊的訂單編號，沒有就留空";
}

/**
 * 檢查格式；回傳錯誤訊息，沒問題回傳 null。空白（沒有填）一律通過。
 * @param value 已經 normalizeChannelOrderNumber 過的值
 */
export function validateChannelOrderNumber(value: string, channelName: string | null | undefined): string | null {
  if (!value) return null;
  if (isHolaChannel(channelName)) {
    if (!/^\d+$/.test(value)) return "特力 PO 號只能是數字";
    if (value.length !== 10) return `特力 PO 號是 10 位數（現在 ${value.length} 位）`;
    return null;
  }
  if (value.length > CHANNEL_ORDER_NUMBER_MAX_LENGTH) {
    return `通路訂貨單號最多 ${CHANNEL_ORDER_NUMBER_MAX_LENGTH} 個字`;
  }
  return null;
}
