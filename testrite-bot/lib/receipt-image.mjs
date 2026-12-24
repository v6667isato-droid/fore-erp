// 簽收單圖片整理成特力收得下的 jpg：特力的上傳限制是 1024K（maxSize=1024，單位 KB），
// jpg 雖然會標記要縮成 800×600，但程式註解寫後端沒有做，所以要自己先壓。
//
// - 本來就是 jpg 而且夠小：原檔直接用（不重新壓縮，畫質不變）
// - 太大，或是 png／webp：用瀏覽器（同一個 Chromium）畫到 canvas 再存成 jpg，長邊最多 MAX_SIDE，
//   品質從 0.85 往下試，不夠就再縮小，直到小於限制
// - HEIC、PDF：Chromium 讀不了，回報要人工改傳 jpg
// 不用另外裝圖片套件。

/** 留一點餘裕：特力 1024K，這裡用 1000K */
export const DEFAULT_LIMIT_BYTES = 1000 * 1024;
/** 重新壓縮時長邊最多幾個像素（簽收單照片 2000px 還看得清楚） */
export const MAX_SIDE = 2000;

/** 用檔頭判斷格式（不只看 ERP 記的 mime_type） */
export function sniffImageType(buffer) {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "image/jpeg";
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buffer.length >= 12 && buffer.toString("latin1", 0, 4) === "RIFF" && buffer.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  if (buffer.length >= 5 && buffer.toString("latin1", 0, 5) === "%PDF-") return "application/pdf";
  if (buffer.length >= 12 && buffer.toString("latin1", 4, 8) === "ftyp" && /^(heic|heix|hevc|heim|heis|mif1|msf1)$/.test(buffer.toString("latin1", 8, 12))) {
    return "image/heic";
  }
  return null;
}

/** （在瀏覽器裡執行）重新壓成 jpg */
async function reencodeInBrowser({ b64, mime, limit, maxSide }) {
  const img = new Image();
  img.src = `data:${mime};base64,${b64}`;
  await img.decode();
  const w0 = img.naturalWidth;
  const h0 = img.naturalHeight;
  let scale = Math.min(1, maxSide / Math.max(w0, h0));
  for (let round = 0; round < 8; round += 1) {
    const w = Math.max(1, Math.round(w0 * scale));
    const h = Math.max(1, Math.round(h0 * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#ffffff"; // png 透明的地方填白色
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);
    for (const quality of [0.85, 0.75, 0.65]) {
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
      if (blob && blob.size <= limit) {
        const bytes = new Uint8Array(await blob.arrayBuffer());
        let binary = "";
        for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        return { b64: btoa(binary), width: w, height: h, quality, originalWidth: w0, originalHeight: h0 };
      }
    }
    scale *= 0.8;
  }
  throw new Error(`壓到很小還是超過 ${Math.round(limit / 1024)}K`);
}

/**
 * 把簽收單整理成要上傳的 jpg。
 * @param {import('playwright').BrowserContext} context 用來開一個空白分頁做壓縮（不會連到任何網站）
 * @param {{ buffer: Buffer, po: string, limitBytes?: number }} input
 * @returns {Promise<{ buffer: Buffer, name: string, mimeType: string, sourceType: string, compressed: boolean, note: string }>}
 */
export async function prepareReceiptImage(context, { buffer, po, limitBytes = DEFAULT_LIMIT_BYTES }) {
  const name = `${po}.jpg`; // 特力的檔名不能有 & 和 '；用 PO 號最單純
  const sourceType = sniffImageType(buffer);
  const kb = (n) => `${Math.round(n / 1024)}K`;
  if (sourceType === "image/jpeg" && buffer.length <= limitBytes) {
    return { buffer, name, mimeType: "image/jpeg", sourceType, compressed: false, note: `jpg ${kb(buffer.length)}，不用壓縮` };
  }
  if (!["image/jpeg", "image/png", "image/webp"].includes(sourceType)) {
    const label = { "application/pdf": "PDF", "image/heic": "HEIC" }[sourceType] || "不認得的格式";
    throw new Error(`簽收單是 ${label}，fore-bot 沒辦法轉成 jpg，請在 ERP 改傳 jpg 照片`);
  }
  const page = await context.newPage();
  try {
    const out = await page.evaluate(reencodeInBrowser, {
      b64: buffer.toString("base64"),
      mime: sourceType,
      limit: limitBytes,
      maxSide: MAX_SIDE,
    });
    const result = Buffer.from(out.b64, "base64");
    const from = `${sourceType.replace("image/", "")} ${kb(buffer.length)} ${out.originalWidth}×${out.originalHeight}`;
    return {
      buffer: result,
      name,
      mimeType: "image/jpeg",
      sourceType,
      compressed: true,
      note: `${from} → jpg ${kb(result.length)} ${out.width}×${out.height}（品質 ${out.quality}）`,
    };
  } catch (error) {
    throw new Error(`簽收單圖片壓縮失敗：${String(error.message).split("\n")[0].replace(/^page\.evaluate: (Error: )?/, "")}`);
  } finally {
    await page.close().catch(() => {});
  }
}
