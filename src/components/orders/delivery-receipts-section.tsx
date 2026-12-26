"use client";

import { openInNewTab } from "@/lib/open-in-new-tab";
import { useCallback, useEffect, useRef, useState } from "react";
import { Camera, FileText, Loader2, Paperclip, ZoomIn } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { ImageLightbox } from "@/components/ui/image-lightbox";
import {
  getDeliveryReceiptViewer,
  listDeliveryReceipts,
  softDeleteDeliveryReceipt,
  uploadDeliveryReceipt,
  type DeliveryReceipt,
} from "@/lib/delivery-receipt-client";
import {
  DELIVERY_RECEIPT_ACCEPT,
  canDeleteDeliveryReceipt,
  formatDeliveryReceiptTime,
  formatFileSize,
} from "@/lib/delivery-receipts";
import { cn } from "@/lib/utils";

/**
 * 訂單的「簽收單」區塊：拍照或選檔（圖片／PDF）上傳、檢視、刪除。
 * 上傳和刪除會直接存檔，不必按訂單的「儲存」；已結案的訂單也可以補傳。
 */
export function DeliveryReceiptsSection({
  orderId,
  className,
  onCountChange,
}: {
  /** 還沒存檔的新訂單傳 null：只顯示提示 */
  orderId: string | null;
  className?: string;
  /** 份數有變（載入、上傳、刪除後）時通知列表更新 */
  onCountChange?: (orderId: string, count: number) => void;
}) {
  const [receipts, setReceipts] = useState<DeliveryReceipt[]>([]);
  const [loading, setLoading] = useState(() => Boolean(orderId));
  const [loadError, setLoadError] = useState<string | null>(null);
  const [uploadProgress, setUploadProgress] = useState<{ done: number; total: number } | null>(null);
  const [viewer, setViewer] = useState<{ userId: string | null; role: string | null }>({
    userId: null,
    role: null,
  });
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const [pendingDelete, setPendingDelete] = useState<DeliveryReceipt | null>(null);
  const [brokenThumbs, setBrokenThumbs] = useState<Set<string>>(() => new Set());
  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const onCountChangeRef = useRef(onCountChange);
  useEffect(() => {
    onCountChangeRef.current = onCountChange;
  }, [onCountChange]);

  const applyList = useCallback((id: string, res: Awaited<ReturnType<typeof listDeliveryReceipts>>) => {
    setLoading(false);
    if (!res.ok) {
      setLoadError(res.message);
      return;
    }
    setLoadError(null);
    setReceipts(res.receipts);
    onCountChangeRef.current?.(id, res.receipts.length);
  }, []);

  const reload = useCallback(
    async (id: string) => applyList(id, await listDeliveryReceipts(id)),
    [applyList],
  );

  // 訂單視窗以訂單 id 當 key，換訂單會重新掛載，這裡不必清空舊資料
  useEffect(() => {
    if (!orderId) return;
    let cancelled = false;
    void listDeliveryReceipts(orderId).then((res) => {
      if (!cancelled) applyList(orderId, res);
    });
    return () => {
      cancelled = true;
    };
  }, [orderId, applyList]);

  useEffect(() => {
    if (!orderId) return;
    let cancelled = false;
    void getDeliveryReceiptViewer().then((v) => {
      if (!cancelled) setViewer(v);
    });
    return () => {
      cancelled = true;
    };
  }, [orderId]);

  async function handleFiles(list: FileList | null) {
    if (!orderId || !list || list.length === 0) return;
    const files = Array.from(list);
    let ok = 0;
    const errors: string[] = [];
    setUploadProgress({ done: 0, total: files.length });
    for (const [i, file] of files.entries()) {
      const res = await uploadDeliveryReceipt(orderId, file);
      if (res.ok) ok += 1;
      else errors.push(res.message);
      setUploadProgress({ done: i + 1, total: files.length });
    }
    setUploadProgress(null);
    if (ok > 0) toast.success(ok === 1 ? "簽收單已上傳" : `已上傳 ${ok} 份簽收單`);
    for (const msg of errors) toast.error(msg);
    await reload(orderId);
  }

  async function confirmDelete() {
    const target = pendingDelete;
    if (!target || !orderId) return;
    const res = await softDeleteDeliveryReceipt(target.id);
    if (!res.ok) {
      toast.error(res.message);
      return;
    }
    toast.success("簽收單已刪除");
    await reload(orderId);
  }

  const uploading = uploadProgress != null;
  const imageReceipts = receipts.filter((r) => r.kind === "image" && r.url && !brokenThumbs.has(r.id));
  const lightboxImages = imageReceipts.map((r) => ({
    url: r.url as string,
    title: `${r.fileName}（${r.uploadedByName}・${formatDeliveryReceiptTime(r.createdAt)}）`,
  }));

  function openReceipt(r: DeliveryReceipt) {
    const idx = imageReceipts.findIndex((x) => x.id === r.id);
    if (idx >= 0) {
      setLightboxIndex(idx);
      return;
    }
    if (r.url) openInNewTab(r.url);
    else toast.error("暫時打不開這份簽收單，請重新整理後再試");
  }

  return (
    <section
      className={cn("space-y-3 rounded-lg border border-border bg-card p-4 shadow-sm", className)}
      aria-labelledby="delivery-receipts-title"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3
          id="delivery-receipts-title"
          className="font-[family-name:var(--font-manrope)] text-sm font-semibold text-foreground"
        >
          簽收單{orderId && receipts.length > 0 ? `（${receipts.length}）` : ""}
        </h3>
        {orderId ? (
          <div className="flex flex-wrap gap-2">
            <input
              ref={cameraInputRef}
              type="file"
              accept="image/*"
              capture="environment"
              className="hidden"
              aria-hidden
              tabIndex={-1}
              onChange={(e) => {
                const files = e.target.files;
                void handleFiles(files);
                e.target.value = "";
              }}
            />
            <input
              ref={fileInputRef}
              type="file"
              accept={DELIVERY_RECEIPT_ACCEPT}
              multiple
              className="hidden"
              aria-hidden
              tabIndex={-1}
              onChange={(e) => {
                const files = e.target.files;
                void handleFiles(files);
                e.target.value = "";
              }}
            />
            <Button
              type="button"
              variant="outline"
              className="h-9 px-3 text-sm"
              disabled={uploading}
              onClick={() => cameraInputRef.current?.click()}
            >
              <Camera className="mr-1.5 h-4 w-4" aria-hidden />
              拍照上傳
            </Button>
            <Button
              type="button"
              variant="outline"
              className="h-9 px-3 text-sm"
              disabled={uploading}
              onClick={() => fileInputRef.current?.click()}
            >
              <Paperclip className="mr-1.5 h-4 w-4" aria-hidden />
              選擇檔案
            </Button>
          </div>
        ) : null}
      </div>

      {!orderId ? (
        <p className="text-xs text-muted-foreground">訂單儲存後就能上傳簽收單。</p>
      ) : (
        <>
          <p className="text-xs text-muted-foreground">
            客戶簽收後拍照或上傳 PDF，可以傳好幾份，每份最多 10 MB。上傳和刪除會直接存檔，不用再按「儲存」。
          </p>
          {uploading ? (
            <p className="flex items-center gap-1.5 text-xs text-foreground" role="status">
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
              上傳中 {uploadProgress.done}/{uploadProgress.total}…
            </p>
          ) : null}
          {loadError ? (
            <p className="text-xs text-destructive" role="alert">
              簽收單讀取失敗：{loadError}
            </p>
          ) : loading && receipts.length === 0 ? (
            <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
              讀取中…
            </p>
          ) : receipts.length === 0 ? (
            <p className="text-xs text-muted-foreground">還沒有簽收單。</p>
          ) : (
            <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4">
              {receipts.map((r) => {
                const showThumb = r.kind === "image" && r.url && !brokenThumbs.has(r.id);
                const deletable = canDeleteDeliveryReceipt({
                  uploadedBy: r.uploadedBy,
                  currentUserId: viewer.userId,
                  role: viewer.role,
                });
                return (
                  <li key={r.id} className="flex min-w-0 flex-col gap-1.5">
                    <button
                      type="button"
                      onClick={() => openReceipt(r)}
                      className="relative flex aspect-[4/3] w-full items-center justify-center overflow-hidden rounded-md border border-border bg-muted/30 focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      title={showThumb ? "點擊放大" : "在新分頁打開"}
                      aria-label={`打開簽收單 ${r.fileName}`}
                    >
                      {showThumb ? (
                        <>
                          {/* private bucket 的暫時連結，不走 next/image 最佳化 */}
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img
                            src={r.url as string}
                            alt={`簽收單 ${r.fileName}`}
                            className="h-full w-full object-cover"
                            onError={() =>
                              setBrokenThumbs((prev) => {
                                const next = new Set(prev);
                                next.add(r.id);
                                return next;
                              })
                            }
                          />
                          <span className="pointer-events-none absolute bottom-1 right-1 rounded bg-black/60 p-1 text-white">
                            <ZoomIn className="h-3.5 w-3.5" aria-hidden />
                          </span>
                        </>
                      ) : (
                        <span className="flex flex-col items-center gap-1 text-muted-foreground">
                          <FileText className="h-8 w-8" aria-hidden />
                          <span className="text-[11px] font-medium uppercase">
                            {r.kind === "pdf" ? "PDF" : r.mimeType.replace("image/", "")}
                          </span>
                        </span>
                      )}
                    </button>
                    <div className="min-w-0 text-[11px] leading-snug">
                      <p className="truncate font-medium text-foreground" title={r.fileName}>
                        {r.fileName}
                      </p>
                      <p className="truncate text-muted-foreground" title={r.uploadedByName}>
                        {r.uploadedByName}
                      </p>
                      <p className="text-muted-foreground tabular-nums">
                        {formatDeliveryReceiptTime(r.createdAt)}・
                        <span className="whitespace-nowrap">{formatFileSize(r.fileSize)}</span>
                      </p>
                    </div>
                    {deletable ? (
                      <button
                        type="button"
                        onClick={() => setPendingDelete(r)}
                        disabled={uploading}
                        className="self-start rounded text-[11px] text-destructive underline-offset-2 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                      >
                        刪除
                      </button>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}

      <ImageLightbox images={lightboxImages} index={lightboxIndex} onIndexChange={setLightboxIndex} />
      <ConfirmDialog
        open={pendingDelete != null}
        onOpenChange={(open) => {
          if (!open) setPendingDelete(null);
        }}
        title="刪除這份簽收單？"
        description={
          pendingDelete ? (
            <>
              「{pendingDelete.fileName}」刪除後就不會再顯示。檔案會保留在系統裡，需要找回請聯絡管理者。
            </>
          ) : null
        }
        confirmLabel="刪除"
        destructive
        onConfirm={confirmDelete}
      />
    </section>
  );
}
