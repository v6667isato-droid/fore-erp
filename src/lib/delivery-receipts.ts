/**
 * 簽收單（order_delivery_receipts）共用規則：檔案類型、大小、路徑、刪除權限、顯示格式。
 * 這裡只放純函式，方便測試；Supabase 存取在 delivery-receipt-client.ts。
 */

/** private bucket；路徑：<orders.id>/<uuid>.<副檔名> */
export const DELIVERY_RECEIPTS_BUCKET = "delivery-receipts";

/** 單檔上限 10 MB（和 bucket、資料表 check 一致） */
export const DELIVERY_RECEIPT_MAX_BYTES = 10 * 1024 * 1024;

/** 檔名顯示上限（太長的截掉中間） */
export const DELIVERY_RECEIPT_FILE_NAME_MAX = 120;

/** 檔案選擇器的 accept：圖片和 PDF */
export const DELIVERY_RECEIPT_ACCEPT =
  "image/jpeg,image/png,image/webp,image/heic,image/heif,application/pdf,.heic,.heif,.pdf";

export type DeliveryReceiptKind = "image" | "pdf";

const MIME_BY_EXT: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  heic: "image/heic",
  heif: "image/heif",
  pdf: "application/pdf",
};

const EXT_BY_MIME: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/heic": "heic",
  "image/heif": "heif",
  "application/pdf": "pdf",
};

function extOf(name: string): string {
  const m = /\.([a-z0-9]+)$/i.exec(name.trim());
  return m ? m[1].toLowerCase() : "";
}

/**
 * 判斷檔案能不能當簽收單：回傳正規化後的 MIME 與種類；不支援回傳 null。
 * 有些手機給的 type 是空字串（例如 HEIC），這時改看副檔名。
 */
export function classifyDeliveryReceiptFile(
  name: string,
  type: string,
): { mime: string; ext: string; kind: DeliveryReceiptKind } | null {
  const t = (type || "").trim().toLowerCase();
  const mime = EXT_BY_MIME[t] ? t : MIME_BY_EXT[extOf(name)];
  if (!mime) return null;
  return {
    mime,
    ext: EXT_BY_MIME[mime],
    kind: mime === "application/pdf" ? "pdf" : "image",
  };
}

/** 上傳前檢查；可以上傳回傳 null，不行回傳給使用者看的原因 */
export function validateDeliveryReceiptFile(file: {
  name: string;
  type: string;
  size: number;
}): string | null {
  const label = file.name.trim() || "這個檔案";
  if (!classifyDeliveryReceiptFile(file.name, file.type)) {
    return `${label}：只能上傳照片（JPG、PNG、WebP、HEIC）或 PDF`;
  }
  if (!(file.size > 0)) return `${label}：檔案是空的`;
  if (file.size > DELIVERY_RECEIPT_MAX_BYTES) {
    return `${label}：檔案 ${formatOversize(file.size)}，超過 10 MB`;
  }
  return null;
}

/** 物件路徑；第一層一定是訂單 id（storage RLS 和資料表 check 都靠這個） */
export function deliveryReceiptStoragePath(orderId: string, uuid: string, ext: string): string {
  return `${orderId}/${uuid}.${ext}`;
}

/** 顯示用檔名：去掉路徑、前後空白；太長的保留開頭和副檔名 */
export function normalizeDeliveryReceiptFileName(name: string, fallbackExt: string): string {
  const base = (name.split(/[\\/]/).pop() ?? "").trim();
  const safe = base || `簽收單.${fallbackExt}`;
  if (safe.length <= DELIVERY_RECEIPT_FILE_NAME_MAX) return safe;
  const ext = extOf(safe);
  const keep = DELIVERY_RECEIPT_FILE_NAME_MAX - (ext ? ext.length + 2 : 1);
  return `${safe.slice(0, keep)}…${ext ? `.${ext}` : ""}`;
}

/** 刪除權限：上傳的人本人，或 admin／manager（和資料表 RLS 一致） */
export function canDeleteDeliveryReceipt(params: {
  uploadedBy: string | null;
  currentUserId: string | null;
  role: string | null;
}): boolean {
  const role = (params.role ?? "").trim().toLowerCase();
  if (role === "admin" || role === "manager") return true;
  return Boolean(params.currentUserId && params.uploadedBy === params.currentUserId);
}

/** 超過上限時的大小：無條件進位到 0.1 MB，避免出現「10.0 MB，超過 10 MB」 */
export function formatOversize(bytes: number): string {
  return `${(Math.ceil((bytes / (1024 * 1024)) * 10) / 10).toFixed(1)} MB`;
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 KB";
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** 上傳時間：台北時間 YYYY/MM/DD HH:mm */
export function formatDeliveryReceiptTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const parts = new Intl.DateTimeFormat("zh-TW", {
    timeZone: "Asia/Taipei",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(d);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const hour = get("hour") === "24" ? "00" : get("hour");
  return `${get("year")}/${get("month")}/${get("day")} ${hour}:${get("minute")}`;
}

/** 依訂單統計簽收單份數（列表用；呼叫端只傳未刪除的） */
export function countDeliveryReceiptsByOrder(rows: { order_id: string }[]): Map<string, number> {
  const map = new Map<string, number>();
  for (const r of rows) map.set(r.order_id, (map.get(r.order_id) ?? 0) + 1);
  return map;
}
