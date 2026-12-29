import type { ExplanationImage } from "@/lib/explanation-images";

/** order＝訂購確認單；quotation＝報價單（訂單狀態為「報價中」） */
export type OrderPdfKind = "order" | "quotation";

export interface OrderPdfItem {
  id: string;
  quantity: number;
  unitPrice: number;
  name: string;
  /** 備註列內容（客製說明＋明細備註），沒有為空字串 */
  notes: string;
  imageUrl: string | null;
  woodType: string | null;
  dimensionText: string | null;
  specText: string | null;
}

export interface OrderPdfData {
  orderNumber: string;
  orderDate: string | null;
  expectedDeliveryDate: string | null;
  customerName: string;
  customerType: string | null;
  contactName: string | null;
  contactPhone: string | null;
  address: string | null;
  hasElevator: boolean | null;
  invoiceTitle: string | null;
  invoiceTaxId: string | null;
  internalNotes: string | null;
  /** 通路訂貨單號：特力 PO 號等，沒有為 null */
  externalPoNumber: string | null;
  itemsAmount: number;
  discountAmount: number;
  shippingFee: number;
  /** 稅金外加時的營業稅額（已含在 totalAmount 內）；未外加為 0 */
  taxExtraAmount: number;
  totalAmount: number;
  depositAmount: number;
  /** 備註顯示「報價含營業稅」 */
  quoteIncludesTax: boolean;
  items: OrderPdfItem[];
  explanationImages: ExplanationImage[];
}

export interface PdfImage {
  dataUrl: string;
  width: number;
  height: number;
}

export interface OrderPdfAssets {
  logo: PdfImage | null;
  stamp: PdfImage | null;
  /** 圖片網址 → 已轉檔的圖；載入失敗為 null */
  images: Record<string, PdfImage | null>;
}
