// 特力訂單 PDF 第 4 步：從「未開啟訂單（含修改之訂單）」清單決定要抓哪些單（純函式，方便測試）。
// Patrick 2026/12/24 決定：未開啟的單也直接抓（之後只用 ERP），新單和改過的單都在這個清單裡。
import { QUERY_PAGES } from "./order-pdf.mjs";

/** 一次最多點開幾張（預設、上限） */
export const SYNC_DEFAULT_MAX = 3;
export const SYNC_MAX_LIMIT = 20;

/** 「2026/12/10」→「2026-12-10」；格式不對回傳 null */
export function slashDateToIso(text) {
  const m = /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/.exec(String(text || "").trim());
  if (!m) return null;
  return `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
}

/** 特力的列印時間（台北時間「2026/10/24 16:40:03」）→ ISO（+08:00）；空白或格式不對回傳 null */
export function printedAtToIso(text) {
  const m = /^(\d{4})\/(\d{1,2})\/(\d{1,2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(text || "").trim());
  if (!m) return null;
  const pad = (v) => String(v).padStart(2, "0");
  return `${m[1]}-${pad(m[2])}-${pad(m[3])}T${pad(m[4])}:${m[5]}:${m[6] || "00"}+08:00`;
}

/**
 * 兩頁的未開啟清單 → 要處理的單（舊的先處理）。
 * @param {{ action: string, rows: object[] }[]} lists  每一頁 readListRows 的列
 * @param {Map<string, string[]>} erpOrders  PO → ERP 訂單編號（沒刪除的）
 * @param {Map<string, object>} pdfs  PO → testrite_order_pdfs 現有那一筆
 */
export function planSync(lists, erpOrders, pdfs) {
  const seen = new Set();
  const items = [];
  for (const { action, rows } of lists) {
    for (const row of rows || []) {
      if (seen.has(row.po)) continue;
      seen.add(row.po);
      const existing = pdfs.get(row.po) || null;
      items.push({
        action,
        kind: QUERY_PAGES[action].name,
        ...row,
        erpOrders: erpOrders.get(row.po) || [],
        existing,
        reason: existing ? "revised" : "new",
      });
    }
  }
  const key = (item) => slashDateToIso(item.orderDate) || "9999-99-99";
  return items.sort((a, b) => key(a).localeCompare(key(b)) || a.po.localeCompare(b.po));
}

export function parseMax(value) {
  if (value === undefined || value === null || value === "") return SYNC_DEFAULT_MAX;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > SYNC_MAX_LIMIT) throw new Error(`--max 要是 1～${SYNC_MAX_LIMIT} 的整數`);
  return n;
}
