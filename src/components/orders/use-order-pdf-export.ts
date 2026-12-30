"use client";

import { useRef, useState } from "react";
import { toast } from "sonner";
import { createOrderPdf, downloadFile } from "@/lib/order-pdf/export-order-pdf";
import type { OrderPdfKind } from "@/lib/order-pdf/types";

export function orderPdfKind(status: string | null | undefined): OrderPdfKind {
  return status === "報價中" ? "quotation" : "order";
}

function canShareOnTouchDevice(file: File): boolean {
  return (
    window.matchMedia("(pointer: coarse)").matches &&
    typeof navigator.share === "function" &&
    Boolean(navigator.canShare?.({ files: [file] }))
  );
}

/** 訂單／報價單：按下後直接產生 PDF 並下載，不經過瀏覽器列印 */
export function useOrderPdfExport() {
  const [exportingId, setExportingId] = useState<string | null>(null);
  const busy = useRef(false);

  async function exportOrderPdf(orderId: string, kind: OrderPdfKind) {
    if (busy.current) return;
    busy.current = true;
    setExportingId(orderId);
    const id = toast.loading("產生 PDF 中…");
    try {
      const { file, warnings } = await createOrderPdf(orderId, kind);
      downloadFile(file);
      const options = {
        id,
        description: warnings.length > 0 ? warnings.join("；") : file.name,
        duration: warnings.length > 0 ? 20_000 : 10_000,
        // 手機可直接傳到 LINE 等 App；分享必須由使用者點擊觸發，不能自動跳出
        action: canShareOnTouchDevice(file)
          ? {
              label: "分享",
              onClick: () => {
                navigator.share({ files: [file] }).catch((err: unknown) => {
                  if (!(err instanceof DOMException && err.name === "AbortError")) {
                    toast.error("無法分享，請從下載項目開啟 PDF");
                  }
                });
              },
            }
          : undefined,
      };
      if (warnings.length > 0) toast.warning("PDF 已產生，請檢查內容", options);
      else toast.success("PDF 已下載", options);
    } catch (err) {
      console.error(err);
      toast.error("PDF 產生失敗", { id, description: err instanceof Error ? err.message : undefined });
    } finally {
      busy.current = false;
      setExportingId(null);
    }
  }

  return { exportingId, exportOrderPdf };
}
