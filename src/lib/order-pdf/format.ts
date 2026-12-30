import type { OrderPdfData, OrderPdfKind } from "./types";

/** "2026-01-05" → "2026/1/5"；直接拆字串，不受裝置時區與語系影響 */
export function formatPdfDate(date: string | null): string {
  const m = date?.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[1]}/${Number(m[2])}/${Number(m[3])}` : "—";
}

export function formatPdfAmount(n: number): string {
  return n.toLocaleString("en-US");
}

export function orderPdfFilename(
  kind: OrderPdfKind,
  order: Pick<OrderPdfData, "orderDate" | "customerName">,
  now: Date = new Date()
): string {
  const m = order.orderDate?.match(/^(\d{4})-(\d{2})-(\d{2})/);
  const date = m
    ? `${m[1]}${m[2]}${m[3]}`
    : `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`;
  const customer =
    order.customerName
      .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "")
      .replace(/\s+/g, "")
      .slice(0, 80) || "客戶";
  return `Fore Furniture_${kind === "quotation" ? "報價單" : "訂購確認單"}_${date}_${customer}.pdf`;
}
