// 簽收單上傳到特力：ERP 這邊要做的事（找出要上傳的簽收單、下載檔案、記錄結果）和判斷規則。
//
// 簽收單在 order_delivery_receipts（ERP 第 2 步建的表），檔案在 private bucket「delivery-receipts」。
// testrite_* 四個欄位記錄上傳到特力的結果，只有 service role（fore-bot）能寫：
//   testrite_upload_status：null＝還沒處理、「已上傳」＝完成、「失敗」＝這次沒成功（會再試，最多 MAX_ATTEMPTS 次）
//   testrite_uploaded_at：fore-bot 上傳並確認成功的時間（特力上本來就有簽收單、沒有重傳的話留空）
//   testrite_attempts：試過幾次
//   testrite_last_error：最後一次失敗的原因；「已上傳」但沒有重傳時放說明
import { loadHolaChannelId } from "./erp.mjs";

export const RECEIPT_BUCKET = "delivery-receipts";
/** 失敗幾次以後就不再自動重試（要人工看） */
export const MAX_ATTEMPTS = 3;

const RECEIPT_COLUMNS =
  "id,order_id,storage_path,file_name,mime_type,file_size,created_at,testrite_upload_status,testrite_uploaded_at,testrite_attempts,testrite_last_error";

/** 這份簽收單還要不要自動上傳 */
export function isPending(receipt) {
  const status = receipt.testrite_upload_status;
  if (status === null || status === undefined || status === "待上傳") return true;
  return status === "失敗" && (receipt.testrite_attempts ?? 0) < MAX_ATTEMPTS;
}

/**
 * ERP 裡要上傳到特力的簽收單：Hola 通路、訂單沒刪除、有 10 碼 PO 號，每張訂單取最新一份沒刪除的簽收單。
 * - 沒指定 po：只回傳還要上傳的（isPending）
 * - 指定 po：不管狀態都回傳那張 PO 的（由呼叫端決定要不要傳），找不到就回傳空陣列
 * 回傳 [{ po, order: { id, order_number }, receipt }]，依簽收單上傳時間排序（舊的先）
 */
export async function loadReceiptCandidates(erp, { po = null } = {}) {
  const channelId = await loadHolaChannelId(erp);
  const customers = await erp.selectIn("customers", "channel_id", [channelId], { select: "id", order: "id" });
  if (!customers.length) return [];
  const orders = (
    await erp.selectIn(
      "orders",
      "customer_id",
      customers.map((c) => c.id),
      { select: "id,order_number,external_po_number,deleted_at", order: "id" },
    )
  ).filter((o) => !o.deleted_at && /^\d{10}$/.test(o.external_po_number || "") && (!po || o.external_po_number === po));
  if (!orders.length) return [];
  const receipts = await erp.selectIn(
    "order_delivery_receipts",
    "order_id",
    orders.map((o) => o.id),
    { select: RECEIPT_COLUMNS, deleted_at: "is.null", order: "created_at" },
  );
  const newest = new Map();
  for (const r of receipts) {
    const prev = newest.get(r.order_id);
    if (!prev || String(r.created_at) > String(prev.created_at)) newest.set(r.order_id, r);
  }
  const orderById = new Map(orders.map((o) => [o.id, o]));
  return [...newest.values()]
    .filter((r) => po || isPending(r))
    .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))
    .map((r) => {
      const o = orderById.get(r.order_id);
      return { po: o.external_po_number, order: { id: o.id, order_number: o.order_number }, receipt: r };
    });
}

/**
 * 看特力那一列決定要做什麼。
 * row：readDeliveryRows() 的一列；replace：特力上已有簽收單時也重傳（只在指定 --po 時允許）
 * 回傳 { action, reason }：
 *   upload：要上傳
 *   done：不用上傳（已驗收，或特力上已經有簽收單）→ ERP 記「已上傳」，不算 fore-bot 上傳的
 *   manual：要人工確認（退件、取消、沒有上傳按鈕之類）→ ERP 記「失敗」
 */
export function decideAction(row, { replace = false } = {}) {
  const status = row.status || "";
  const shown = status || "（空白）";
  if (/已驗收/.test(status)) {
    return { action: "done", reason: row.hasFile ? "特力已驗收，不用上傳" : "特力已驗收（特力上沒有簽收單），不用上傳" };
  }
  if (/退|取消|作廢|刪除/.test(status)) return { action: "manual", reason: `特力驗收狀態「${shown}」，要人工確認` };
  if (!row.canUpload) return { action: "manual", reason: `特力這列沒有上傳欄位或「上傳附件」按鈕（驗收狀態「${shown}」），要人工確認` };
  if (row.hasFile) {
    return replace
      ? { action: "upload", reason: `特力上已經有簽收單（驗收狀態「${shown}」），依 --replace 重傳取代` }
      : { action: "done", reason: `特力上已經有簽收單（驗收狀態「${shown}」），沒有重傳` };
  }
  return { action: "upload", reason: `特力驗收狀態「${shown}」，還沒有簽收單` };
}

/**
 * 把一次處理的結果寫回 ERP。
 * outcome：
 *   { kind: "uploaded", note? }   fore-bot 上傳成功 → 已上傳、記上傳時間、次數 +1
 *   { kind: "done", note }        不用上傳（特力上已有或已驗收）→ 已上傳、不記上傳時間、次數不變、note 放說明
 *   { kind: "failed", error }     失敗或要人工確認 → 失敗、次數 +1、記原因
 */
export async function recordOutcome(erp, receipt, outcome, { now = new Date() } = {}) {
  const attempts = receipt.testrite_attempts ?? 0;
  let patch;
  if (outcome.kind === "uploaded") {
    patch = {
      testrite_upload_status: "已上傳",
      testrite_uploaded_at: now.toISOString(),
      testrite_attempts: attempts + 1,
      testrite_last_error: outcome.note || null,
    };
  } else if (outcome.kind === "done") {
    patch = { testrite_upload_status: "已上傳", testrite_last_error: outcome.note || null };
  } else if (outcome.kind === "failed") {
    patch = { testrite_upload_status: "失敗", testrite_attempts: attempts + 1, testrite_last_error: String(outcome.error || "").slice(0, 500) };
  } else {
    throw new Error(`不認得的結果：${outcome.kind}`);
  }
  const rows = await erp.update("order_delivery_receipts", { id: `eq.${receipt.id}`, select: "id" }, patch);
  if (rows.length !== 1) throw new Error(`ERP 簽收單 ${receipt.id} 更新了 ${rows.length} 筆（應該是 1 筆）`);
  return patch;
}
