"use client";

import { useEffect, useState } from "react";
import { Download, ExternalLink, FileText, Loader2 } from "lucide-react";
import { buttonVariants } from "@/components/ui/button";
import { formatDeliveryReceiptTime, formatFileSize } from "@/lib/delivery-receipts";
import {
  getTestriteOrderPdf,
  getTestriteOrderPdfUrls,
  type TestriteOrderPdf,
} from "@/lib/testrite-order-pdf-client";
import {
  TESTRITE_ORDER_PDF_URL_REFRESH_MS,
  formatPdfPageCount,
  testriteOrderPdfKindLabel,
} from "@/lib/testrite-order-pdfs";
import { cn } from "@/lib/utils";

type Urls = { viewUrl: string; downloadUrl: string };

/** 「最後確認」和抓取時間差超過 1 分鐘才顯示（同一次抓的就不重複顯示） */
const CHECKED_AT_MIN_GAP_MS = 60 * 1000;

/**
 * 訂單的「特力訂單 PDF」區塊：fore-bot 從特力抓下來的店內訂貨單或廠送PO單，只能查看、下載。
 * 用訂單已存檔的通路訂貨單號（特力 PO 號）去對，所以 ERP 晚建的訂單填上 PO 也看得到。
 */
export function TestriteOrderPdfSection({
  orderSaved,
  po,
  className,
}: {
  /** 還沒存檔的新訂單傳 false：只顯示提示 */
  orderSaved: boolean;
  /** 已存檔的特力 PO 號（10 位數）；沒有就傳 null */
  po: string | null;
  className?: string;
}) {
  // 查詢結果都標上是哪一張 PO、哪一個檔案的，PO 換了就自然當成「讀取中」，不必在 effect 裡先清空
  const [result, setResult] = useState<
    { po: string; pdf: TestriteOrderPdf | null; error: string | null } | null
  >(null);
  const [urlState, setUrlState] = useState<
    { path: string; urls: Urls | null; error: string | null } | null
  >(null);

  useEffect(() => {
    if (!orderSaved || !po) return;
    let cancelled = false;
    void getTestriteOrderPdf(po).then((res) => {
      if (cancelled) return;
      setResult(res.ok ? { po, pdf: res.pdf, error: null } : { po, pdf: null, error: res.message });
    });
    return () => {
      cancelled = true;
    };
  }, [orderSaved, po]);

  const current = result && result.po === po ? result : null;
  const loading = orderSaved && Boolean(po) && current == null;
  const loadError = current?.error ?? null;
  const pdf = current?.pdf ?? null;

  // 暫時連結 1 小時就失效：先拿一次，視窗開著的時候每 50 分鐘換新的
  useEffect(() => {
    if (!pdf) return;
    let cancelled = false;
    const path = pdf.storagePath;
    const load = () =>
      void getTestriteOrderPdfUrls(pdf).then((res) => {
        if (cancelled) return;
        setUrlState((prev) =>
          res.ok
            ? { path, urls: { viewUrl: res.viewUrl, downloadUrl: res.downloadUrl }, error: null }
            : // 換新失敗時，舊連結可能還能用一下，先留著
              { path, urls: prev?.path === path ? prev.urls : null, error: res.message },
        );
      });
    load();
    const timer = window.setInterval(load, TESTRITE_ORDER_PDF_URL_REFRESH_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [pdf]);

  const currentUrls = pdf && urlState?.path === pdf.storagePath ? urlState : null;
  const urls = currentUrls?.urls ?? null;
  const urlError = currentUrls?.error ?? null;

  const linkClass = cn(buttonVariants({ variant: "outline" }), "h-9 px-3 text-sm");
  const showCheckedAt =
    pdf != null &&
    new Date(pdf.checkedAt).getTime() - new Date(pdf.fetchedAt).getTime() > CHECKED_AT_MIN_GAP_MS;

  return (
    <section
      className={cn("space-y-3 rounded-lg border border-border bg-card p-4 shadow-sm", className)}
      aria-labelledby="testrite-order-pdf-title"
    >
      <h3
        id="testrite-order-pdf-title"
        className="font-[family-name:var(--font-manrope)] text-sm font-semibold text-foreground"
      >
        特力訂單 PDF
      </h3>

      {!orderSaved ? (
        <p className="text-xs text-muted-foreground">訂單儲存、填上特力 PO 號後，就會顯示特力的訂單 PDF。</p>
      ) : !po ? (
        <p className="text-xs text-muted-foreground">
          填上 10 位數的特力 PO 號（通路訂貨單號）並儲存後，就會顯示特力的訂單 PDF。
        </p>
      ) : loadError ? (
        <p className="text-xs text-destructive" role="alert">
          特力訂單 PDF 讀取失敗：{loadError}
        </p>
      ) : loading ? (
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
          讀取中…
        </p>
      ) : !pdf ? (
        <p className="text-xs text-muted-foreground">還沒有 PO {po} 的特力訂單 PDF。</p>
      ) : (
        <>
          <p className="text-xs text-muted-foreground">
            系統從特力後台抓下來的訂單，每張 PO 只留最新版，這裡只能查看。
          </p>
          <div className="flex flex-col gap-3 rounded-md border border-border p-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 items-start gap-3">
              <FileText className="mt-0.5 h-8 w-8 shrink-0 text-muted-foreground" aria-hidden />
              <div className="min-w-0 space-y-0.5 text-xs leading-snug">
                <p className="text-sm font-medium text-foreground">
                  {testriteOrderPdfKindLabel(pdf.kind)}
                </p>
                <p className="text-muted-foreground tabular-nums">PO {pdf.poNumber}</p>
                <p className="text-muted-foreground tabular-nums">
                  抓取時間 {formatDeliveryReceiptTime(pdf.fetchedAt)}
                </p>
                <p className="text-muted-foreground tabular-nums">
                  {[
                    formatPdfPageCount(pdf.pageCount),
                    formatFileSize(pdf.fileSize),
                    pdf.versionCount > 1 ? `第 ${pdf.versionCount} 版` : "",
                  ]
                    .filter(Boolean)
                    .join("・")}
                </p>
                {showCheckedAt ? (
                  <p className="text-muted-foreground tabular-nums">
                    最後確認 {formatDeliveryReceiptTime(pdf.checkedAt)}（內容沒變）
                  </p>
                ) : null}
              </div>
            </div>
            {urls ? (
              <div className="flex flex-wrap gap-2">
                <a href={urls.viewUrl} target="_blank" rel="noopener noreferrer" className={linkClass}>
                  <ExternalLink className="h-4 w-4" aria-hidden />
                  打開 PDF
                </a>
                <a href={urls.downloadUrl} className={linkClass}>
                  <Download className="h-4 w-4" aria-hidden />
                  下載
                </a>
              </div>
            ) : urlError ? (
              <p className="text-xs text-destructive" role="alert">
                暫時打不開這份 PDF：{urlError}
              </p>
            ) : (
              <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                準備連結…
              </p>
            )}
          </div>
        </>
      )}
    </section>
  );
}
