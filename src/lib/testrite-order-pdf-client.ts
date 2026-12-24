import { supabase } from "@/lib/supabase";
import {
  TESTRITE_ORDER_PDFS_BUCKET,
  TESTRITE_ORDER_PDF_URL_SECONDS,
  testriteOrderPdfFileName,
} from "@/lib/testrite-order-pdfs";

/** 一張 PO 的特力訂單 PDF（只留最新版） */
export type TestriteOrderPdf = {
  poNumber: string;
  kind: string;
  storagePath: string;
  fileSize: number;
  pageCount: number | null;
  /** 現在這一版抓下來的時間 */
  fetchedAt: string;
  /** 最後一次到特力確認的時間（內容一樣也會更新） */
  checkedAt: string;
  versionCount: number;
};

type PdfRow = {
  po_number: string;
  kind: string;
  storage_path: string;
  file_size: number;
  page_count: number | null;
  fetched_at: string;
  checked_at: string;
  version_count: number;
};

const PDF_COLUMNS = "po_number, kind, storage_path, file_size, page_count, fetched_at, checked_at, version_count";

/** 查一張 PO 的 PDF；還沒抓到回傳 pdf: null */
export async function getTestriteOrderPdf(
  po: string,
): Promise<{ ok: true; pdf: TestriteOrderPdf | null } | { ok: false; message: string }> {
  const { data, error } = await supabase
    .from("testrite_order_pdfs")
    .select(PDF_COLUMNS)
    .eq("po_number", po)
    .maybeSingle();
  if (error) return { ok: false, message: error.message };
  if (!data) return { ok: true, pdf: null };
  const row = data as PdfRow;
  return {
    ok: true,
    pdf: {
      poNumber: row.po_number,
      kind: row.kind,
      storagePath: row.storage_path,
      fileSize: Number(row.file_size) || 0,
      pageCount: row.page_count ?? null,
      fetchedAt: row.fetched_at,
      checkedAt: row.checked_at,
      versionCount: Number(row.version_count) || 1,
    },
  };
}

/** private bucket 的暫時連結（1 小時） */
export async function getTestriteOrderPdfUrls(
  pdf: Pick<TestriteOrderPdf, "storagePath" | "poNumber">,
): Promise<{ ok: true; viewUrl: string; downloadUrl: string } | { ok: false; message: string }> {
  const bucket = supabase.storage.from(TESTRITE_ORDER_PDFS_BUCKET);
  const [view, download] = await Promise.all([
    bucket.createSignedUrl(pdf.storagePath, TESTRITE_ORDER_PDF_URL_SECONDS),
    bucket.createSignedUrl(pdf.storagePath, TESTRITE_ORDER_PDF_URL_SECONDS, {
      download: testriteOrderPdfFileName(pdf.poNumber),
    }),
  ]);
  const error = view.error ?? download.error;
  if (error || !view.data?.signedUrl || !download.data?.signedUrl) {
    return { ok: false, message: error?.message ?? "拿不到檔案連結" };
  }
  return { ok: true, viewUrl: view.data.signedUrl, downloadUrl: download.data.signedUrl };
}
