import type { WorkOrderStage } from "@/lib/work-order-stages";

export type OrderStatus =
  | "報價中"
  | "繪圖中"
  | "客戶圖面確認"
  | "排程中"
  | "繪製製作圖"
  | "生產中"
  | "暫停"
  | "已完工"
  | "已出貨"
  | "結案"
  | "已退貨";
export type PaymentStatus = "未付款" | "部分付款" | "已付訂金" | "已結清";

export interface OrderRow {
  id: string;
  order_number: string;
  order_date: string | null;
  expected_delivery_date: string | null;
  total_amount: number;
  status: OrderStatus;
  payment_status: PaymentStatus;
  customer_id: string | null;
  customer_name: string;
  customer_alias?: string | null;
  deposit_amount: number;
  shipping_fee?: number;
  shipping_address?: string | null;
  shipping_contact_name?: string | null;
  shipping_contact_phone?: string | null;
  shipping_has_elevator?: boolean | null;
  /** 發票公司抬頭（開單時自客戶主檔帶入，可改） */
  invoice_title?: string | null;
  /** 統一編號（開單時自客戶主檔帶入，可改） */
  invoice_tax_id?: string | null;
  internal_notes?: string | null;
  explanation_image_url?: string | null;
  /** 通路訂貨單號（orders.external_po_number）：通路那邊的訂單編號，特力是 10 位數 PO 號；沒有為 NULL */
  external_po_number?: string | null;
  /** 稅金外加：總金額（折扣後小計＋運費）另加 5% 營業稅 */
  tax_extra?: boolean;
  /** 稅金外加時的營業稅額（已含在 total_amount 內；未勾選為 0） */
  tax_extra_amount?: number;
  /** 報價單備註顯示「報價含營業稅」 */
  quote_includes_tax?: boolean;
  /** 最近一次列印地址條的時間（未列印過為 NULL） */
  address_label_printed_at?: string | null;
}

export interface CustomerOption {
  id: string;
  name: string;
  /** 客戶別名 */
  alias?: string | null;
  /** 公司名稱 */
  company?: string | null;
  contact_person: string | null;
  phone: string | null;
  delivery_address: string | null;
  has_elevator: boolean | null;
  /** 統一編號 */
  tax_id?: string | null;
  channel_id?: string | null;
}

export interface VariantOption {
  id: string;
  series_id: string;
  series_name: string;
  series_category?: string | null;
  /** 示意圖：product_variants.image_url 優先，否則 product_series.image_url */
  series_image_url?: string | null;
  /** 產品編號（如 CB05-W-150H90；訂製款為 CB05-C） */
  product_code?: string | null;
  label: string;
  base_price: number | null;
  /** 訂製款（開單佔位用規格）：牌價改為開單時手動輸入 */
  is_custom_order?: boolean;
  spec1?: string | null;
  wood_type?: string | null;
  dimension_w?: number | null;
  dimension_d?: number | null;
  dimension_h?: number | null;
  seat_height_cm?: number | null;
  /** 扶手高度（cm，英文標示 AH）；未填寫則不顯示 */
  arm_height_cm?: number | null;
  /** 已軟刪除（規格本身或所屬系列）：僅供舊訂單明細顯示名稱，不進規格庫挑選清單 */
  is_deleted?: boolean;
}

/**
 * 品項類型：
 *   variant    規格庫（產品系列 product_variants）
 *   case       訂製案例（custom_cases kind=custom，挑選後帶入名稱等，可再編輯）
 *   processing 加工項目（custom_cases kind=processing，維修保養等，帶入定價）
 *   custom     客製品項（純手填）
 */
export type OrderItemKind = "variant" | "case" | "processing" | "custom";

export interface OrderItemInput {
  id: string;
  variant_id: string;
  series_id?: string | null;
  quantity: number;
  /** 牌價 */
  unit_price: number;
  /** 通路價格：規格品依折扣規則自動帶入、可手動改（個別折扣）；客製品項為手填。有值時結算優先採用 */
  channel_unit_price?: number | null;
  custom_notes: string;
  kind: OrderItemKind;
  /** kind=case／processing 時對應 order_items.custom_case_id（custom_cases.id） */
  custom_case_id?: string | null;
  custom_category?: string | null;
  custom_name?: string | null;
  custom_description?: string | null;
  custom_dimension_w?: number | null;
  custom_dimension_d?: number | null;
  custom_dimension_h?: number | null;
  /** 訂單約定座高（cm），存入 order_items.seat_height_cm */
  seat_height_cm?: number | null;
  image_url?: string | null;
  wood_type?: string | null;
  /** 編輯訂單時：本次表單新增的明細列（可調價）；既有列僅能透過重選規格更新價格 */
  isNewLine?: boolean;
  /** 對應 work_orders.stage */
  work_order_stage?: WorkOrderStage;
  /** 對應 work_orders.assignee_id（employees.id） */
  work_order_assignee_id?: string | null;
  /** 對應 work_orders.planned_end_date */
  work_order_planned_end_date?: string | null;
}

export interface EmployeeOption {
  id: string;
  name: string;
}

export type ExplanationImage = { url: string; title?: string | null };

/** 新增訂單時預先帶入的內容（貼上建立：客戶已選好、寄送資料與品項已填入，仍由使用者確認後儲存） */
export interface OrderDraft {
  customer_id: string;
  shipping_contact_name: string | null;
  shipping_contact_phone: string | null;
  shipping_address: string | null;
  shipping_has_elevator: boolean | null;
  invoice_title: string | null;
  invoice_tax_id: string | null;
  expected_delivery_date: string | null;
  internal_notes: string | null;
  /** 空陣列＝沿用預設的一筆空白品項 */
  items: OrderItemInput[];
  /** 整張訂單折扣 %（null＝不折扣） */
  discount_percent: number | null;
  /** 整張訂單折抵金額（沒有折扣 % 時才用） */
  discount_amount: number | null;
  /** 帶入訂金的比例 %（null 且沒有 deposit_amount＝不帶入訂金） */
  deposit_percent: number | null;
  /** 指定訂金金額（優先於比例） */
  deposit_amount: number | null;
  shipping_fee: number | null;
  /** 貼上的原始訊息：儲存時比對員工修正、讓 AI 學習用（無則不學習） */
  intake_text?: string | null;
}

export interface OrderFormProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  customers: CustomerOption[];
  variants: VariantOption[];
  initialOrder?: OrderRow | null;
  initialItems?: OrderItemInput[];
  /** 新增模式預先帶入的內容（編輯模式忽略） */
  initialDraft?: OrderDraft | null;
  readOnly?: boolean;
  onSaved: () => void;
  onRefreshCustomers: () => Promise<void>;
  /** 簽收單份數變動（載入、上傳、刪除）時通知列表 */
  onDeliveryReceiptCountChange?: (orderId: string, count: number) => void;
}
