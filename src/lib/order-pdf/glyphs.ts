import type { OrderPdfData } from "./types";

/** 讀取 TrueType 字型 cmap（format 12），回傳「這個字型有沒有這個字」的查詢函式 */
export function fontCoverage(buffer: ArrayBuffer): (codePoint: number) => boolean {
  const view = new DataView(buffer);
  const tableCount = view.getUint16(4);
  for (let i = 0; i < tableCount; i++) {
    const record = 12 + i * 16;
    if (view.getUint32(record) !== 0x636d6170 /* "cmap" */) continue;
    const cmap = view.getUint32(record + 8);
    const subtables = view.getUint16(cmap + 2);
    for (let j = 0; j < subtables; j++) {
      const sub = cmap + view.getUint32(cmap + 4 + j * 8 + 4);
      if (view.getUint16(sub) !== 12) continue;
      const groups = view.getUint32(sub + 12);
      return (cp) => {
        let lo = 0;
        let hi = groups - 1;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          const at = sub + 16 + mid * 12;
          if (cp < view.getUint32(at)) hi = mid - 1;
          else if (cp > view.getUint32(at + 4)) lo = mid + 1;
          else return true;
        }
        return false;
      };
    }
  }
  throw new Error("字型檔格式不支援");
}

const isLineBreak = (ch: string) => ch === "\n";
/** 表情符號與其組合用字元：字型沒有，直接略過 */
const EMOJI_PART = /[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\u200b-\u200d\u20e3\ufe00-\ufe0f]/u;

/** 訂單內所有由使用者輸入、會印在 PDF 上的文字 */
export function mapOrderText(data: OrderPdfData, fn: (s: string) => string): OrderPdfData {
  const opt = (s: string | null | undefined) => (s == null ? null : fn(s));
  return {
    ...data,
    orderNumber: fn(data.orderNumber),
    customerName: fn(data.customerName),
    contactName: opt(data.contactName),
    contactPhone: opt(data.contactPhone),
    address: opt(data.address),
    invoiceTitle: opt(data.invoiceTitle),
    invoiceTaxId: opt(data.invoiceTaxId),
    internalNotes: opt(data.internalNotes),
    externalPoNumber: opt(data.externalPoNumber),
    items: data.items.map((it) => ({
      ...it,
      name: fn(it.name),
      notes: fn(it.notes),
      woodType: opt(it.woodType),
      dimensionText: opt(it.dimensionText),
      specText: opt(it.specText),
    })),
    explanationImages: data.explanationImages.map((img) => ({ ...img, title: opt(img.title) })),
  };
}

/** 統一換行與空白，並去掉表情符號 */
export function normalizePdfText(s: string, has: (cp: number) => boolean): string {
  return Array.from(s.normalize("NFC").replace(/\r\n?/g, "\n").replace(/[\t\u00a0]/g, " "))
    .filter((ch) => isLineBreak(ch) || has(ch.codePointAt(0)!) || !EMOJI_PART.test(ch))
    .join("");
}

/** 找出字型沒有的字（不重複） */
export function missingGlyphs(data: OrderPdfData, has: (cp: number) => boolean): string[] {
  const missing = new Set<string>();
  mapOrderText(data, (s) => {
    for (const ch of s) if (!isLineBreak(ch) && !has(ch.codePointAt(0)!)) missing.add(ch);
    return s;
  });
  return [...missing];
}
