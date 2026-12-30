import { orderPdfFilename } from "./format";
import { loadPdfImage } from "./images";
import { loadOrderPdfData } from "./load-order";
import type { OrderPdfKind, PdfImage } from "./types";

export interface OrderPdfResult {
  file: File;
  /** 需要提醒使用者檢查的事項（圖片載入失敗、字型缺字） */
  warnings: string[];
}

export async function createOrderPdf(orderId: string, kind: OrderPdfKind): Promise<OrderPdfResult> {
  // PDF 函式庫只在瀏覽器使用；判斷要和 import 寫在同一個運算式，伺服器端 bundle 才不會把它包進去
  const rendererPromise =
    typeof window !== "undefined"
      ? import("./render")
      : Promise.reject(new Error("PDF 只能在瀏覽器產生"));
  // 先讀訂單失敗時，避免函式庫載入錯誤變成 unhandled rejection
  rendererPromise.catch(() => {});
  const data = await loadOrderPdfData(orderId, kind);

  const images: Record<string, PdfImage | null> = {};
  const explanationUrls = new Set(data.explanationImages.map((i) => i.url));
  const itemUrls = new Set(data.items.flatMap((i) => (i.imageUrl ? [i.imageUrl] : [])));
  const [logo, stamp] = await Promise.all([
    loadPdfImage("/logo.png", { maxEdge: 800, format: "png" }),
    loadPdfImage("/company-stamp.png", { maxEdge: 512, format: "png" }),
    ...[...new Set([...explanationUrls, ...itemUrls])].map(async (url) => {
      images[url] = await loadPdfImage(url, {
        maxEdge: explanationUrls.has(url) ? 1800 : 300,
        format: "jpeg",
      });
    }),
  ]);

  const { renderOrderPdf } = await rendererPromise;
  const { blob, unsupported } = await renderOrderPdf(kind, data, { logo: logo ?? null, stamp: stamp ?? null, images });

  const failedImages = Object.values(images).filter((i) => i === null).length + (logo ? 0 : 1) + (stamp ? 0 : 1);
  const warnings: string[] = [];
  if (failedImages > 0) warnings.push(`有 ${failedImages} 張圖片無法載入`);
  if (unsupported.length > 0) warnings.push(`這些字無法顯示，已用 □ 代替：${unsupported.join(" ")}`);

  return { file: new File([blob], orderPdfFilename(kind, data), { type: "application/pdf" }), warnings };
}

export function downloadFile(file: File): void {
  const url = URL.createObjectURL(file);
  const a = document.createElement("a");
  a.href = url;
  a.download = file.name;
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  a.remove();
  // 手機瀏覽器可能會先詢問才開始下載，不能立刻釋放
  setTimeout(() => URL.revokeObjectURL(url), 5 * 60_000);
}
