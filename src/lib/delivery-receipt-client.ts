import imageCompression from "browser-image-compression";
import { supabase } from "@/lib/supabase";
import {
  DELIVERY_RECEIPTS_BUCKET,
  DELIVERY_RECEIPT_MAX_BYTES,
  classifyDeliveryReceiptFile,
  countDeliveryReceiptsByOrder,
  deliveryReceiptStoragePath,
  formatOversize,
  normalizeDeliveryReceiptFileName,
  validateDeliveryReceiptFile,
  type DeliveryReceiptKind,
} from "@/lib/delivery-receipts";

export type DeliveryReceipt = {
  id: string;
  orderId: string;
  storagePath: string;
  fileName: string;
  mimeType: string;
  kind: DeliveryReceiptKind;
  fileSize: number;
  uploadedBy: string | null;
  uploadedByName: string;
  createdAt: string;
  /** private bucket 的暫時連結（1 小時）；拿不到時為 null */
  url: string | null;
};

type ReceiptRow = {
  id: string;
  order_id: string;
  storage_path: string;
  file_name: string;
  mime_type: string;
  file_size: number;
  uploaded_by: string | null;
  created_at: string;
};

const RECEIPT_COLUMNS =
  "id, order_id, storage_path, file_name, mime_type, file_size, uploaded_by, created_at";

const SIGNED_URL_SECONDS = 60 * 60;

/** 簽收單照片要看得清楚簽名和手寫字，壓縮比訂單說明圖保守 */
const RECEIPT_COMPRESSION_OPTIONS = {
  maxSizeMB: 4,
  maxWidthOrHeight: 3200,
  initialQuality: 0.92,
  useWebWorker: true,
} as const;

/** 目前登入的人和角色（決定能不能刪除） */
export async function getDeliveryReceiptViewer(): Promise<{ userId: string | null; role: string | null }> {
  const { data } = await supabase.auth.getSession();
  const userId = data.session?.user?.id ?? null;
  if (!userId) return { userId: null, role: null };
  const { data: profile } = await supabase
    .from("user_profiles")
    .select("role")
    .eq("user_id", userId)
    .maybeSingle();
  return { userId, role: (profile?.role as string | null) ?? null };
}

async function uploaderNames(ids: string[]): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  if (ids.length === 0) return names;
  const { data } = await supabase.from("user_profiles").select("user_id, full_name, email").in("user_id", ids);
  for (const p of (data ?? []) as { user_id: string; full_name: string | null; email: string | null }[]) {
    const nm = (p.full_name ?? "").trim() || (p.email ?? "").trim();
    if (nm) names.set(p.user_id, nm);
  }
  return names;
}

/** 某張訂單的簽收單（未刪除，舊的在前），附上傳者名字和暫時連結 */
export async function listDeliveryReceipts(
  orderId: string,
): Promise<{ ok: true; receipts: DeliveryReceipt[] } | { ok: false; message: string }> {
  const { data, error } = await supabase
    .from("order_delivery_receipts")
    .select(RECEIPT_COLUMNS)
    .eq("order_id", orderId)
    .is("deleted_at", null)
    .order("created_at", { ascending: true });
  if (error) return { ok: false, message: error.message };
  const rows = (data ?? []) as ReceiptRow[];
  if (rows.length === 0) return { ok: true, receipts: [] };

  const uploaderIds = [...new Set(rows.map((r) => r.uploaded_by).filter((v): v is string => Boolean(v)))];
  const [names, signed] = await Promise.all([
    uploaderNames(uploaderIds),
    supabase.storage
      .from(DELIVERY_RECEIPTS_BUCKET)
      .createSignedUrls(
        rows.map((r) => r.storage_path),
        SIGNED_URL_SECONDS,
      ),
  ]);
  const urlByPath = new Map<string, string>();
  for (const s of signed.data ?? []) {
    if (s.path && s.signedUrl) urlByPath.set(s.path, s.signedUrl);
  }

  return {
    ok: true,
    receipts: rows.map((r) => ({
      id: r.id,
      orderId: r.order_id,
      storagePath: r.storage_path,
      fileName: r.file_name,
      mimeType: r.mime_type,
      kind: r.mime_type === "application/pdf" ? "pdf" : "image",
      fileSize: Number(r.file_size) || 0,
      uploadedBy: r.uploaded_by,
      uploadedByName: r.uploaded_by ? (names.get(r.uploaded_by) ?? "（已離職或未設定名字）") : "（不明）",
      createdAt: r.created_at,
      url: urlByPath.get(r.storage_path) ?? null,
    })),
  };
}

/** JPG／PNG／WebP 先壓縮；HEIC、PDF 或壓縮失敗就用原檔 */
async function prepareFile(file: File): Promise<{ blob: Blob; mime: string; ext: string; size: number }> {
  const info = classifyDeliveryReceiptFile(file.name, file.type);
  if (!info) throw new Error(validateDeliveryReceiptFile(file) ?? "不支援的檔案");
  if (info.kind === "image" && ["image/jpeg", "image/png", "image/webp"].includes(info.mime)) {
    try {
      const compressed = await imageCompression(file, RECEIPT_COMPRESSION_OPTIONS);
      const c = classifyDeliveryReceiptFile(compressed.name || file.name, compressed.type);
      if (c && compressed.size > 0 && compressed.size < file.size) {
        return { blob: compressed, mime: c.mime, ext: c.ext, size: compressed.size };
      }
    } catch (err) {
      console.warn("簽收單照片壓縮失敗，改傳原檔", err);
    }
  }
  return { blob: file, mime: info.mime, ext: info.ext, size: file.size };
}

/**
 * 上傳一份簽收單：先放檔案，再寫一筆紀錄。
 * 檔案上傳成功但紀錄寫入失敗時，檔案會留在 private bucket（員工沒有刪檔權限），不影響畫面。
 */
export async function uploadDeliveryReceipt(
  orderId: string,
  file: File,
): Promise<{ ok: true } | { ok: false; message: string }> {
  const invalid = validateDeliveryReceiptFile(file);
  // 照片超過 10 MB 還有機會壓縮到 10 MB 內，先不擋；PDF／HEIC 直接擋
  const info = classifyDeliveryReceiptFile(file.name, file.type);
  const compressible = info != null && ["image/jpeg", "image/png", "image/webp"].includes(info.mime);
  if (invalid && !(compressible && file.size > DELIVERY_RECEIPT_MAX_BYTES)) {
    return { ok: false, message: invalid };
  }

  const { data: sessionData } = await supabase.auth.getSession();
  const userId = sessionData.session?.user?.id;
  if (!userId) return { ok: false, message: "請先登入再上傳簽收單" };

  let prepared: Awaited<ReturnType<typeof prepareFile>>;
  try {
    prepared = await prepareFile(file);
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : "檔案讀取失敗" };
  }
  if (prepared.size > DELIVERY_RECEIPT_MAX_BYTES) {
    return {
      ok: false,
      message: `${file.name}：壓縮後還有 ${formatOversize(prepared.size)}，超過 10 MB`,
    };
  }

  const path = deliveryReceiptStoragePath(orderId, crypto.randomUUID(), prepared.ext);
  const { error: upErr } = await supabase.storage
    .from(DELIVERY_RECEIPTS_BUCKET)
    .upload(path, prepared.blob, { contentType: prepared.mime, upsert: false, cacheControl: "3600" });
  if (upErr) return { ok: false, message: `${file.name}：上傳失敗（${upErr.message}）` };

  const { error: insErr } = await supabase.from("order_delivery_receipts").insert({
    order_id: orderId,
    storage_path: path,
    file_name: normalizeDeliveryReceiptFileName(file.name, prepared.ext),
    mime_type: prepared.mime,
    file_size: prepared.size,
    uploaded_by: userId,
  });
  if (insErr) return { ok: false, message: `${file.name}：紀錄寫入失敗（${insErr.message}）` };
  return { ok: true };
}

/** 軟刪除：只標記，不刪檔；沒有權限時資料庫會回 0 筆 */
export async function softDeleteDeliveryReceipt(
  id: string,
): Promise<{ ok: true } | { ok: false; message: string }> {
  const { data: sessionData } = await supabase.auth.getSession();
  const userId = sessionData.session?.user?.id;
  if (!userId) return { ok: false, message: "請先登入" };
  const { data, error } = await supabase
    .from("order_delivery_receipts")
    .update({ deleted_at: new Date().toISOString(), deleted_by: userId })
    .eq("id", id)
    .is("deleted_at", null)
    .select("id");
  if (error) return { ok: false, message: error.message };
  if (!data || data.length === 0) {
    return { ok: false, message: "只有上傳的人或主管可以刪除這份簽收單" };
  }
  return { ok: true };
}

/** 每張訂單有幾份簽收單（列表用；分頁抓齊，避免超過 1000 筆被截斷） */
export async function fetchDeliveryReceiptCounts(): Promise<
  { ok: true; counts: Map<string, number> } | { ok: false; message: string }
> {
  const pageSize = 1000;
  const rows: { order_id: string }[] = [];
  for (let page = 0; ; page++) {
    const { data, error } = await supabase
      .from("order_delivery_receipts")
      .select("order_id")
      .is("deleted_at", null)
      .order("id", { ascending: true })
      .range(page * pageSize, (page + 1) * pageSize - 1);
    if (error) return { ok: false, message: error.message };
    const batch = (data ?? []) as { order_id: string }[];
    rows.push(...batch);
    if (batch.length < pageSize) break;
  }
  return { ok: true, counts: countDeliveryReceiptsByOrder(rows) };
}
