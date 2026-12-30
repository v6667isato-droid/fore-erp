import type { PdfImage } from "./types";

/**
 * 下載圖片並縮到適當大小。統一經過 canvas 轉檔：webp／svg 等 PDF 不支援的格式也能用，
 * 手機照片的旋轉方向會一併修正，檔案也不會太大。失敗回傳 null。
 */
export async function loadPdfImage(
  url: string,
  { maxEdge, format }: { maxEdge: number; format: "jpeg" | "png" }
): Promise<PdfImage | null> {
  let objectUrl: string | null = null;
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    objectUrl = URL.createObjectURL(await res.blob());
    const img = new Image();
    img.src = objectUrl;
    await img.decode();
    // 沒有標示尺寸的 svg 讀到的寬高為 0
    const naturalWidth = img.naturalWidth || maxEdge;
    const naturalHeight = img.naturalHeight || maxEdge;
    const scale = Math.min(1, maxEdge / Math.max(naturalWidth, naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(naturalHeight * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("canvas 無法使用");
    if (format === "jpeg") {
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return {
      dataUrl: canvas.toDataURL(`image/${format}`, 0.88),
      width: canvas.width,
      height: canvas.height,
    };
  } catch (err) {
    console.error("PDF 圖片載入失敗", url, err);
    return null;
  } finally {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  }
}
