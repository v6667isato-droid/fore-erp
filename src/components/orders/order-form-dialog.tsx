"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import imageCompression from "browser-image-compression";
import { supabase } from "@/lib/supabase";
import {
  DEFAULT_WORK_ORDER_STAGE,
  isOrderStatusLockedForManualEdit,
  normalizeWorkOrderStage,
  plannedEndDateFromOrderDelivery,
  syncWorkOrdersToOrderStatus,
  WORK_ORDER_STAGES,
  type WorkOrderStage,
} from "@/lib/work-order-stages";
import { DEFAULT_SEAT_HEIGHT_CM, hasSeatSpecs } from "@/lib/product-seat-height";
import { useWoodTypeOptions } from "@/lib/use-wood-type-options";
import { Button } from "@/components/ui/button";
import { NumericInput } from "@/components/ui/numeric-input";
import { ImageLightbox, type LightboxImage } from "@/components/ui/image-lightbox";
import { ExplanationImagesEditor } from "@/components/orders/explanation-images-editor";
import { DeliveryReceiptsSection } from "@/components/orders/delivery-receipts-section";
import { TestriteOrderPdfSection } from "@/components/orders/testrite-order-pdf-section";
import { testritePoForLookup } from "@/lib/testrite-order-pdfs";
import { serializeExplanationImages } from "@/lib/explanation-images";
import { CUSTOM_ITEM_CATEGORIES } from "@/lib/portal-order-rules";
import { toNumericText } from "@/lib/numeric-input";
import {
  channelOrderNumberHint,
  isHolaChannel,
  normalizeChannelOrderNumber,
  validateChannelOrderNumber,
} from "@/lib/channel-order-number";
import {
  planOrderItemSave,
  workOrderPatch,
  type WorkOrderFormFields,
} from "@/lib/order-items-save";
import * as Dialog from "@radix-ui/react-dialog";
import { orderPdfKind, useOrderPdfExport } from "@/components/orders/use-order-pdf-export";
import { AddCustomerDialog } from "@/components/crm/add-customer-dialog";
import {
  Plus,
  Image as ImageIcon,
  Loader2,
  UserPlus,
  FileDown,
  Pencil,
  ArrowUp,
  ArrowDown,
  ArrowLeft,
  MoreVertical,
  ZoomIn,
} from "lucide-react";
import { toast } from "sonner";
import type {
  OrderFormProps,
  OrderDraft,
  OrderStatus,
  PaymentStatus,
  OrderItemInput,
  OrderItemKind,
  EmployeeOption,
  ExplanationImage,
  CustomerOption,
} from "./types";
import {
  CUSTOM_CASE_CATEGORY_OPTIONS,
  TABLE_CUSTOM_CASES,
  type CustomCaseKind,
} from "@/lib/custom-cases-db";
import {
  orderDiscountSubtotalField,
  generateOrderNumber,
  isStockCustomerName,
  swapOrderNumberPrefix,
  parseExplanationImages,
  manualOrderStatusOptions,
  PAYMENT_STATUS_OPTIONS,
} from "./order-helpers";
import {
  applicableBomLines,
  fetchMaterials,
  resolveMaterialCode,
  specKeyFromSpec1,
} from "@/lib/part-variants";
import {
  diffIntakeOrder,
  formatDimensions,
  type IntakeOrderSnapshot,
  type IntakeSnapshotItem,
} from "@/lib/intake-learning";
import { submitIntakeLearning } from "@/lib/intake-learning-client";

const IMAGE_BUCKET = "product-images";
const IMAGE_COMPRESSION_OPTIONS = {
  maxSizeMB: 0.5,
  maxWidthOrHeight: 1920,
  useWebWorker: true,
} as const;



/** 品項類型切換選項：規格庫（產品系列）／訂製案例／加工項目（加工區）／客製家具（手填） */
const ITEM_KIND_OPTIONS: { kind: OrderItemKind; label: string }[] = [
  { kind: "variant", label: "規格庫" },
  { kind: "case", label: "訂製案例" },
  { kind: "processing", label: "加工項目" },
  { kind: "custom", label: "客製家具" },
];

/**
 * BOM resolve 預檢：隨單材質（by_material）線在訂單材質下必須有對應零件變體。
 * 與 DB trigger work_orders_auto_deduct_parts 同語義，提前到建單時擋下提示；
 * 預檢本身查詢失敗時不擋單（開工扣料 trigger 仍會把關）。
 */
async function precheckBomResolve(
  items: { variantId: string; woodType: string | null }[],
): Promise<{ ok: boolean; message?: string }> {
  if (items.length === 0) return { ok: true };
  const variantIds = [...new Set(items.map((i) => i.variantId))];
  const { data: pvs, error: pvErr } = await supabase
    .from("product_variants")
    .select("id, series_id, wood_type, spec1")
    .in("id", variantIds);
  if (pvErr || !pvs) return { ok: true };
  const pvById = new Map(pvs.map((v) => [v.id, v]));
  const seriesIds = [...new Set(pvs.map((v) => v.series_id).filter(Boolean))] as string[];
  if (seriesIds.length === 0) return { ok: true };
  const { data: lines } = await supabase
    .from("bom_lines")
    .select("series_id, line_type, part_id, exclusive_key, parts!part_id(name)")
    .eq("line_type", "by_material")
    .in("series_id", seriesIds);
  if (!lines || lines.length === 0) return { ok: true };
  const materials = await fetchMaterials().catch(() => null);
  if (!materials) return { ok: true };
  const partIds = [...new Set(lines.map((l) => l.part_id).filter(Boolean))] as string[];
  const { data: pvars } = await supabase
    .from("part_variants")
    .select("part_id, material_code")
    .in("part_id", partIds)
    .is("deleted_at", null);
  const existing = new Set((pvars ?? []).map((v) => `${v.part_id}|${v.material_code}`));
  const missing = new Set<string>();
  for (const it of items) {
    const pv = pvById.get(it.variantId);
    if (!pv?.series_id) continue;
    const woodType = (it.woodType ?? "").trim() || pv.wood_type;
    const specKey = specKeyFromSpec1(pv.spec1);
    const seriesLines = applicableBomLines(
      lines.filter((l) => l.series_id === pv.series_id),
      specKey,
    );
    if (seriesLines.length === 0) continue;
    const code = resolveMaterialCode(woodType, materials);
    for (const l of seriesLines) {
      const partName =
        (l.parts as unknown as { name: string } | null)?.name ?? "零件";
      if (!code) {
        missing.add(`「${partName}」無法對應材質「${woodType ?? "—"}」`);
      } else if (!existing.has(`${l.part_id}|${code}`)) {
        missing.add(`「${partName}」缺 ${code} 材質變體`);
      }
    }
  }
  if (missing.size === 0) return { ok: true };
  return {
    ok: false,
    message: `BOM 缺變體，無法儲存訂單：${[...missing].join("、")}。請先於零件庫存建立變體`,
  };
}

/** 挑選下拉的顯示格式：類別 / 品名 / 價格（缺項自動略過） */
function caseOptionLabel(c: OrderCaseOption): string {
  return [
    c.category,
    c.name_zh,
    c.base_price != null ? `NTD ${c.base_price.toLocaleString()}` : null,
  ]
    .filter(Boolean)
    .join(" / ");
}

/** 開單挑選用的 custom_cases 精簡列（訂製案例／加工項目共用） */
interface OrderCaseOption {
  id: string;
  kind: CustomCaseKind;
  case_code: string | null;
  name_zh: string;
  category: string | null;
  material: string | null;
  dimension_w: number | null;
  dimension_d: number | null;
  dimension_h: number | null;
  image_url: string | null;
  base_price: number | null;
}
const WOOD_TYPE_DATALIST_ID = "order-form-wood-type-list";

/** 訂金比例下拉選項（%）；不在清單內的比例顯示為「自訂」 */
const DEPOSIT_PERCENT_OPTIONS = ["30", "40", "50"];

/** 實際折扣 %（不論用折扣 % 或直接改折扣後金額），貼上建立學習時比對用 */
function effectiveDiscountPercent(total: number, discounted: number): number | null {
  return total > 0 && discounted < total ? Math.round((1 - discounted / total) * 1000) / 10 : null;
}

/** 訂金占折扣後金額的比例（%） */
function depositPercentOf(deposit: number, discounted: number): number | null {
  return deposit > 0 && discounted > 0 ? Math.round((deposit / discounted) * 100) : null;
}

function WoodTypeComboboxInput({
  id,
  value,
  onChange,
  readOnly = false,
  placeholder = "選擇或輸入木種",
}: {
  id: string;
  value: string;
  onChange: (v: string) => void;
  readOnly?: boolean;
  placeholder?: string;
}) {
  return (
    <input
      id={id}
      type="text"
      list={readOnly ? undefined : WOOD_TYPE_DATALIST_ID}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      readOnly={readOnly}
      placeholder={placeholder}
      className="h-9 w-full rounded-lg border border-input bg-background px-3 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring read-only:bg-muted/30 read-only:cursor-default"
      autoComplete="off"
    />
  );
}

/** 客戶搜尋下拉：可輸入關鍵字過濾客戶名稱，點選後帶入 */
function CustomerSearchSelect({
  id,
  customers,
  value,
  onSelect,
  className = "",
}: {
  id: string;
  customers: CustomerOption[];
  value: string;
  onSelect: (id: string) => void;
  className?: string;
}) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const selected = customers.find((c) => c.id === value) ?? null;

  useEffect(() => {
    function handlePointerDown(e: MouseEvent | TouchEvent) {
      if (!containerRef.current?.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("touchstart", handlePointerDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("touchstart", handlePointerDown);
    };
  }, []);

  const keyword = query.trim().toLowerCase();
  const filtered = keyword
    ? customers.filter((c) =>
        [c.name, c.alias, c.company].some(
          (field) => field != null && field.toLowerCase().includes(keyword)
        )
      )
    : customers;

  function choose(customerId: string) {
    onSelect(customerId);
    setQuery("");
    setOpen(false);
  }

  return (
    <div ref={containerRef} className={`relative min-w-0 ${className}`}>
      <input
        id={id}
        type="text"
        role="combobox"
        aria-expanded={open}
        value={open ? query : selected?.name ?? ""}
        onFocus={() => {
          setQuery("");
          setOpen(true);
        }}
        onChange={(e) => {
          setQuery(e.target.value);
          setOpen(true);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            if (open && filtered.length > 0) {
              choose(filtered[0].id);
            }
          } else if (e.key === "Escape") {
            setOpen(false);
          }
        }}
        placeholder={selected ? selected.name : "輸入名稱搜尋或點選客戶"}
        autoComplete="off"
        className="h-10 w-full max-w-full rounded-lg border border-border bg-card px-3 text-sm text-foreground outline-none transition placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring/30"
      />
      {open ? (
        <div className="absolute left-0 right-0 top-full z-30 mt-1 max-h-56 overflow-y-auto rounded-lg border border-border bg-card py-1 shadow-lg">
          {filtered.length === 0 ? (
            <p className="px-3 py-2 text-xs text-muted-foreground">找不到符合的客戶</p>
          ) : (
            filtered.map((c) => (
              <button
                key={c.id}
                type="button"
                onClick={() => choose(c.id)}
                className={`flex w-full flex-col items-start px-3 py-2 text-left text-sm hover:bg-muted/60 ${
                  c.id === value ? "font-semibold" : ""
                } text-foreground`}
              >
                <span>
                  {c.name}
                  {c.alias ? (
                    <span className="ml-1.5 text-xs text-muted-foreground">
                      （{c.alias}）
                    </span>
                  ) : null}
                </span>
                {c.company ? (
                  <span className="text-xs text-muted-foreground">{c.company}</span>
                ) : null}
              </button>
            ))
          )}
        </div>
      ) : null}
    </div>
  );
}

/** 對話框參考資料快取時間：期間內重新掛載直接沿用，不再查資料庫 */
const ORDER_FORM_REFERENCE_TTL_MS = 60_000;
const orderFormReferenceCache = new Map<string, { at: number; promise: Promise<unknown> }>();

/**
 * 訂單表單的參考資料共用快取。OrderFormDialog 以 key 切換新增／編輯，每次換 key 都會重新掛載，
 * 原本每次掛載都重查訂製案例、員工、系列折扣、通路四張表（系列折扣是全站呼叫次數最多的查詢）。
 * 查詢失敗不快取，下次掛載會重查。
 */
function loadOrderFormReference<T>(key: string, fetcher: () => Promise<T>): Promise<T> {
  const hit = orderFormReferenceCache.get(key);
  if (hit && Date.now() - hit.at < ORDER_FORM_REFERENCE_TTL_MS) return hit.promise as Promise<T>;
  const promise = fetcher();
  orderFormReferenceCache.set(key, { at: Date.now(), promise });
  promise.catch(() => {
    if (orderFormReferenceCache.get(key)?.promise === promise) orderFormReferenceCache.delete(key);
  });
  return promise;
}

async function fetchCustomCaseOptions(): Promise<OrderCaseOption[]> {
  const { data, error } = await supabase
    .from(TABLE_CUSTOM_CASES)
    .select(
      "id, kind, case_code, name_zh, category, material, dimension_w, dimension_d, dimension_h, image_url, base_price, sort_order"
    )
    .is("deleted_at", null)
    .order("sort_order", { ascending: true, nullsFirst: false })
    .order("case_code", { ascending: true });
  if (error) throw error;
  return ((data ?? []) as any[]).map((c) => ({
    id: String(c.id),
    kind: c.kind === "processing" ? "processing" : "custom",
    case_code: c.case_code != null ? String(c.case_code) : null,
    name_zh: String(c.name_zh ?? ""),
    category: c.category != null ? String(c.category) : null,
    material: c.material != null ? String(c.material) : null,
    dimension_w: c.dimension_w != null ? Number(c.dimension_w) : null,
    dimension_d: c.dimension_d != null ? Number(c.dimension_d) : null,
    dimension_h: c.dimension_h != null ? Number(c.dimension_h) : null,
    image_url: c.image_url != null ? String(c.image_url) : null,
    base_price: c.base_price != null ? Number(c.base_price) : null,
  }));
}

async function fetchEmployeeOptions(): Promise<EmployeeOption[]> {
  const { data, error } = await supabase
    .from("employees")
    .select("id, name")
    .is("deleted_at", null)
    .order("name", { ascending: true });
  if (error) throw error;
  return ((data ?? []) as { id: string; name?: string }[]).map((e) => ({
    id: String(e.id),
    name: String(e.name ?? ""),
  }));
}

async function fetchSeriesChannelDiscounts(): Promise<
  Record<string, { channel_id: string; discount_percent: number }[]>
> {
  const { data, error } = await supabase
    .from("product_series_channel_discounts")
    .select("series_id, channel_id, discount_percent");
  if (error) throw error;
  const map: Record<string, { channel_id: string; discount_percent: number }[]> = {};
  ((data ?? []) as any[]).forEach((row) => {
    const sid = String(row.series_id);
    if (!map[sid]) map[sid] = [];
    map[sid].push({
      channel_id: String(row.channel_id),
      discount_percent: Number(row.discount_percent ?? 0),
    });
  });
  return map;
}

async function fetchChannelNames(): Promise<Map<string, string>> {
  const { data, error } = await supabase.from("channels").select("id, name");
  if (error) throw error;
  const rows = (data ?? []) as { id: string; name: string | null }[];
  return new Map(rows.map((row) => [String(row.id), String(row.name ?? "")]));
}

function OrderFormDialog({
  open,
  onOpenChange,
  customers,
  variants,
  initialOrder,
  initialItems,
  initialDraft,
  readOnly = false,
  onSaved,
  onRefreshCustomers,
  onDeliveryReceiptCountChange,
}: OrderFormProps) {
  const woodTypeOptions = useWoodTypeOptions(open);
  const isEdit = Boolean(initialOrder);
  /** 依「已儲存」訂單狀態鎖定；未儲存前可從繪圖改回，避免誤選生產中後無法復原 */
  const savedOrderStatusLocked =
    isEdit &&
    initialOrder != null &&
    isOrderStatusLockedForManualEdit(initialOrder.status);
  /** 結案檢視：勿用 fieldset disabled（會讓 select 無法展開閱讀），改以唯讀欄位呈現 */
  const viewFieldClass =
    "flex min-h-10 w-full items-center rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground [overflow-wrap:anywhere]";
  /** Warm Ivory Ledger：表單輸入共用樣式 */
  const ledgerIn =
    "h-10 w-full max-w-full rounded-lg border border-border bg-card px-3 text-sm text-foreground outline-none transition placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring/30 read-only:bg-background read-only:cursor-default";
  const ledgerSelect =
    "h-10 w-full max-w-full rounded-lg border border-border bg-card px-3 text-sm text-foreground outline-none focus:border-ring focus:ring-2 focus:ring-ring/30";
  const ledgerTa =
    "min-h-[72px] w-full rounded-lg border border-border bg-card px-3 py-2 text-sm text-foreground outline-none transition placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring/30 read-only:bg-background read-only:cursor-default";
  const ledgerCard =
    "rounded-lg border border-border bg-card p-4 shadow-sm";
  const ledgerLabel =
    "text-[11px] font-medium uppercase tracking-[0.06em] text-muted-foreground";
  const ledgerLabelZh = "text-xs text-muted-foreground";
  const [saving, setSaving] = useState(false);
  const { exportingId, exportOrderPdf } = useOrderPdfExport();
  const todayLocal = new Date(Date.now() - new Date().getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, 10);
  const [customerId, setCustomerId] = useState<string>(
    initialOrder?.customer_id ?? ""
  );
  const [orderDate, setOrderDate] = useState<string>(
    initialOrder?.order_date ?? todayLocal
  );
  const [expectedDate, setExpectedDate] = useState<string>(
    initialOrder?.expected_delivery_date ?? ""
  );
  const [status, setStatus] = useState<OrderStatus>(
    initialOrder?.status ?? "報價中"
  );
  const [paymentStatus, setPaymentStatus] = useState<PaymentStatus>(
    initialOrder?.payment_status ?? "未付款"
  );
  // 折扣後總價（可手動輸入）；編輯模式一進來就要 locked=true，否則第一輪 effect 仍讀到 false 而覆寫掉 DB 帶入的值
  const [discountTotal, setDiscountTotal] = useState<string>(() =>
    initialOrder ? orderDiscountSubtotalField(initialOrder) : ""
  );
  const [discountLocked, setDiscountLocked] = useState(() => Boolean(initialOrder));
  /** 折扣 %（例：輸入 10 = 打 9 折）；輸入後自動計算折扣後總金額，手改折扣後金額則清空 */
  const [discountPct, setDiscountPct] = useState<string>("");
  /** 稅金外加：勾選後總金額（折扣後小計＋運費）另加 5% 營業稅 */
  const [taxExtra, setTaxExtra] = useState<boolean>(() =>
    Boolean(initialOrder?.tax_extra)
  );
  /** 報價含營業稅：勾選後報價單備註顯示「報價含營業稅」 */
  const [quoteIncludesTax, setQuoteIncludesTax] = useState<boolean>(() =>
    Boolean(initialOrder?.quote_includes_tax)
  );
  const [deposit, setDeposit] = useState<string>(() => {
    if (initialOrder?.deposit_amount != null) {
      return String(initialOrder.deposit_amount);
    }
    if (initialOrder?.total_amount != null) {
      // 若舊訂單沒有訂金紀錄，預設用折扣後總價的 50% 當作初始顯示值
      return String(Math.round(Number(initialOrder.total_amount) * 0.5));
    }
    return "0";
  });
  const [depositPercent, setDepositPercent] = useState<string>("50");
  const [shippingFee, setShippingFee] = useState<string>(() => {
    if (initialOrder?.shipping_fee != null) {
      return String(initialOrder.shipping_fee);
    }
    return "0";
  });
  const prevCustomerIdRef = useRef<string>("");
  /** 上一次選取是否為備貨客戶；切回一般客戶時用來還原自動帶入的付款狀態 */
  const wasStockCustomerRef = useRef(false);
  const [draftOrderNumber, setDraftOrderNumber] = useState<string>(() => {
    return initialOrder?.order_number ?? generateOrderNumber();
  });
  const [shippingAddress, setShippingAddress] = useState<string>("");
  const [shippingContactName, setShippingContactName] = useState<string>("");
  const [shippingContactPhone, setShippingContactPhone] = useState<string>("");
  /** null = 未填；true/false = 有／無電梯 */
  const [shippingHasElevator, setShippingHasElevator] = useState<boolean | null>(null);
  /** 發票公司抬頭／統編：選客戶時自動帶入客戶主檔，仍可手動修改 */
  const [invoiceTitle, setInvoiceTitle] = useState<string>("");
  const [invoiceTaxId, setInvoiceTaxId] = useState<string>("");
  /** 通路訂貨單號（orders.external_po_number）：輸入中的原始文字，儲存時才正規化 */
  const [channelOrderNumber, setChannelOrderNumber] = useState<string>(
    () => initialOrder?.external_po_number ?? ""
  );
  /** 通路 id → 名稱（判斷是不是特力、要不要檢查 10 位數） */
  const [channelNames, setChannelNames] = useState<Map<string, string>>(() => new Map());
  /** 同一個通路已經用了這個通路訂貨單號的其他訂單（訂單編號） */
  const [duplicateChannelOrders, setDuplicateChannelOrders] = useState<string[]>([]);
  const [internalNotes, setInternalNotes] = useState<string>(
    ""
  );
  const [orderExplanationImages, setOrderExplanationImages] = useState<ExplanationImage[]>(() =>
    parseExplanationImages(initialOrder?.explanation_image_url)
  );
  const [uploadingImageItemId, setUploadingImageItemId] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<{ images: LightboxImage[]; index: number } | null>(
    null
  );
  const [addCustomerOpen, setAddCustomerOpen] = useState(false);
  const [editCustomerOpen, setEditCustomerOpen] = useState(false);
  const [seriesDiscounts, setSeriesDiscounts] = useState<
    Record<string, { channel_id: string; discount_percent: number }[]>
  >({});
  const [employees, setEmployees] = useState<EmployeeOption[]>([]);
  /** 用於品項總額變動時同步「折扣後總金額」；從 props 載入表單時須重設，否則會沿用上一筆對話的總計造成 delta 錯誤 */
  const prevTotalAmountRef = useRef<number | null>(null);
  /** 貼上建立：等這組品項寫入 state 後，再依草稿補通路價、套用折扣與訂金 */
  const pendingDraftPricingRef = useRef<{ draft: OrderDraft; items: OrderItemInput[] } | null>(null);
  /** 貼上建立：自動帶入當下的內容快照，儲存時比對員工修正、送去學習 */
  const intakeSnapshotRef = useRef<{ text: string; snapshot: IntakeOrderSnapshot } | null>(null);
  const [items, setItems] = useState<OrderItemInput[]>(
    initialItems && initialItems.length
      ? initialItems
      : [
          {
            id: "item-0",
            variant_id: "",
            quantity: 1,
            unit_price: 0,
            channel_unit_price: null,
            custom_notes: "",
            kind: "variant",
            wood_type: null,
            seat_height_cm: null,
            work_order_stage: DEFAULT_WORK_ORDER_STAGE,
            work_order_assignee_id: null,
            work_order_planned_end_date: null,
          },
        ]
  );

  /** 訂製案例／加工區項目（custom_cases）：品項類型為 case／processing 時的挑選清單 */
  const [customCases, setCustomCases] = useState<OrderCaseOption[]>([]);
  /** 挑選下拉前的「類別」篩選（key = 品項列 id；僅過濾清單，不影響已帶入欄位） */
  const [casePickerCategory, setCasePickerCategory] = useState<Record<string, string>>({});

  // 參考資料（訂製案例、員工、系列折扣、通路）：對話框每次換 key（開／關編輯）都會重新掛載，
  // 改由 loadOrderFormReference 共用 60 秒快取，避免每次掛載都重查這四張表。
  useEffect(() => {
    let cancelled = false;
    loadOrderFormReference("custom_cases", fetchCustomCaseOptions)
      .then((rows) => {
        if (!cancelled) setCustomCases(rows);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    loadOrderFormReference("employees", fetchEmployeeOptions)
      .then((rows) => {
        if (!cancelled) setEmployees(rows);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  // 系列 x 通路折扣
  useEffect(() => {
    let cancelled = false;
    loadOrderFormReference("series_channel_discounts", fetchSeriesChannelDiscounts)
      .then((map) => {
        if (!cancelled) setSeriesDiscounts(map);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  // 通路名稱：通路訂貨單號的提示與格式檢查要知道是不是特力
  useEffect(() => {
    let cancelled = false;
    loadOrderFormReference("channel_names", fetchChannelNames)
      .then((names) => {
        if (!cancelled) setChannelNames(names);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const selectedChannelId = customers.find((c) => c.id === customerId)?.channel_id ?? null;
  const selectedChannelName = selectedChannelId ? channelNames.get(selectedChannelId) ?? null : null;
  const normalizedChannelOrderNumber = normalizeChannelOrderNumber(channelOrderNumber);
  const channelOrderNumberError = validateChannelOrderNumber(normalizedChannelOrderNumber, selectedChannelName);
  /** 客戶屬於某個通路才顯示；直客沒有通路訂貨單號，但已經有值的舊資料照樣顯示，才看得到、改得掉 */
  const showChannelOrderNumber = Boolean(selectedChannelId) || normalizedChannelOrderNumber !== "";

  // 同一個通路已經有訂單用了這個號碼：輸入停下來 0.4 秒後查一次，顯示提醒（儲存時再確認一次）
  useEffect(() => {
    setDuplicateChannelOrders([]);
    if (!normalizedChannelOrderNumber || !selectedChannelId || channelOrderNumberError) return;
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      let query = supabase
        .from("orders")
        .select("id, order_number, customers!inner(channel_id)")
        .eq("external_po_number", normalizedChannelOrderNumber)
        .eq("customers.channel_id", selectedChannelId)
        .is("deleted_at", null);
      if (initialOrder?.id) query = query.neq("id", initialOrder.id);
      const { data, error } = await query;
      if (cancelled || error || !data) return;
      const rows = data as { order_number: string | null }[];
      setDuplicateChannelOrders(rows.map((row) => String(row.order_number ?? "")).filter(Boolean));
    }, 400);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [normalizedChannelOrderNumber, selectedChannelId, channelOrderNumberError, initialOrder?.id]);

  useEffect(() => {
    if (initialOrder) {
      setCustomerId(initialOrder.customer_id ?? "");
      setOrderDate(initialOrder.order_date ?? todayLocal);
      setExpectedDate(initialOrder.expected_delivery_date ?? "");
      setStatus(initialOrder.status);
      setPaymentStatus(initialOrder.payment_status);
      setOrderExplanationImages(parseExplanationImages(initialOrder.explanation_image_url));
      setInternalNotes(initialOrder.internal_notes ?? "");
      setChannelOrderNumber(initialOrder.external_po_number ?? "");
      setDraftOrderNumber(initialOrder.order_number);
      setDiscountTotal(orderDiscountSubtotalField(initialOrder));
      setDiscountLocked(true);
      setDiscountPct("");
      setTaxExtra(Boolean(initialOrder.tax_extra));
      setQuoteIncludesTax(Boolean(initialOrder.quote_includes_tax));
      setDeposit(
        initialOrder.deposit_amount != null
          ? String(initialOrder.deposit_amount)
          : initialOrder.total_amount != null
          ? String(Math.round(Number(initialOrder.total_amount) * 0.5))
          : "0"
      );
      setShippingFee(
        initialOrder.shipping_fee != null ? String(initialOrder.shipping_fee) : "0"
      );
    }
    if (initialItems && initialItems.length) {
      setItems(initialItems);
    }
    if (initialOrder || (initialItems != null && initialItems.length > 0)) {
      prevTotalAmountRef.current = null;
    }
  }, [initialOrder, initialItems, todayLocal]);

  // 每次以「新增模式」打開時，重置表單為空白狀態
  useEffect(() => {
    if (!open || initialOrder) return;
    setCustomerId("");
    setOrderDate(todayLocal);
    setExpectedDate("");
    setStatus("報價中");
    setPaymentStatus("未付款");
    setDeposit("0");
    setDepositPercent("50");
    setShippingFee("0");
    prevCustomerIdRef.current = "";
    wasStockCustomerRef.current = false;
    setDraftOrderNumber(generateOrderNumber());
    setDiscountLocked(false);
    setDiscountPct("");
    setDiscountTotal("");
    setTaxExtra(false);
    setQuoteIncludesTax(false);
    setShippingAddress("");
    setShippingContactName("");
    setShippingContactPhone("");
    setShippingHasElevator(null);
    setInvoiceTitle("");
    setInvoiceTaxId("");
    setInternalNotes("");
    setChannelOrderNumber("");
    setDuplicateChannelOrders([]);
    setOrderExplanationImages([]);
    const blankItems: OrderItemInput[] = [
      {
        id: "item-0",
        variant_id: "",
        quantity: 1,
        unit_price: 0,
        channel_unit_price: null,
        custom_notes: "",
        kind: "variant",
        wood_type: null,
        seat_height_cm: null,
        work_order_stage: DEFAULT_WORK_ORDER_STAGE,
        work_order_assignee_id: null,
        work_order_planned_end_date: null,
      },
    ];
    setItems(blankItems);
    prevTotalAmountRef.current = null;
    pendingDraftPricingRef.current = null;
    intakeSnapshotRef.current = null;

    // 貼上建立：客戶、寄送／發票資料與品項預先帶入（不走選客戶的自動帶入，保留這次訊息中的新地址等）
    if (initialDraft) {
      setCustomerId(initialDraft.customer_id);
      setExpectedDate(initialDraft.expected_delivery_date ?? "");
      setShippingContactName(initialDraft.shipping_contact_name ?? "");
      setShippingContactPhone(initialDraft.shipping_contact_phone ?? "");
      setShippingAddress(initialDraft.shipping_address ?? "");
      setShippingHasElevator(initialDraft.shipping_has_elevator);
      setInvoiceTitle(initialDraft.invoice_title ?? "");
      setInvoiceTaxId(initialDraft.invoice_tax_id ?? "");
      setInternalNotes(initialDraft.internal_notes ?? "");
      if (initialDraft.shipping_fee != null) setShippingFee(String(initialDraft.shipping_fee));
      const draftItems = initialDraft.items.length > 0 ? initialDraft.items : blankItems;
      setItems(draftItems);
      // 折扣／訂金要等品項進 state、算得出總計後才套用（見下方「貼上建立：套用折扣與訂金」）
      pendingDraftPricingRef.current = { draft: initialDraft, items: draftItems };
    }
  }, [open, initialOrder, initialDraft, todayLocal]);

  // 新增模式：選到特定通路時，將訂金%預設改為 0%
  useEffect(() => {
    if (isEdit) return;

    const selected = customers.find((c) => c.id === customerId);
    const isXiemumu = Boolean(selected?.name?.includes("謝木木工作室"));

    const prevId = prevCustomerIdRef.current;
    const prevSelected = customers.find((c) => c.id === prevId);
    const wasXiemumu = Boolean(prevSelected?.name?.includes("謝木木工作室"));

    prevCustomerIdRef.current = customerId;

    // 只在「仍是預設狀態」時自動切換，避免覆蓋使用者手動輸入
    if (isXiemumu) {
      if (depositPercent === "50" && (deposit === "" || deposit === "0")) {
        setDepositPercent("0");
        setDeposit("0");
      }
      return;
    }

    if (wasXiemumu) {
      if (depositPercent === "0" && (deposit === "" || deposit === "0")) {
        setDepositPercent("50");
      }
    }
  }, [customerId, customers, isEdit, deposit, depositPercent]);

  // 新增模式：選到備貨客戶（名稱含「備貨」）時，編號改用 STK- 前綴、付款狀態帶「已結清」
  useEffect(() => {
    if (isEdit) return;
    const isStock = isStockCustomerName(
      customers.find((c) => c.id === customerId)?.name
    );
    if (isStock) {
      setDraftOrderNumber((n) => swapOrderNumberPrefix(n, "STK"));
      setPaymentStatus((p) => (p === "未付款" ? "已結清" : p));
    } else {
      setDraftOrderNumber((n) => swapOrderNumberPrefix(n, "ORD"));
      // 只還原自動帶入的「已結清」，不動使用者手動選的狀態
      if (wasStockCustomerRef.current) {
        setPaymentStatus((p) => (p === "已結清" ? "未付款" : p));
      }
    }
    wasStockCustomerRef.current = isStock;
  }, [customerId, customers, isEdit]);

  // 若是編輯模式，初始化寄送資訊
  useEffect(() => {
    if (!initialOrder) return;
    setShippingAddress(initialOrder.shipping_address ?? "");
    setShippingContactName(initialOrder.shipping_contact_name ?? "");
    setShippingContactPhone(initialOrder.shipping_contact_phone ?? "");
    setShippingHasElevator(
      initialOrder.shipping_has_elevator === true ||
        initialOrder.shipping_has_elevator === false
        ? initialOrder.shipping_has_elevator
        : null
    );
    setInvoiceTitle(initialOrder.invoice_title ?? "");
    setInvoiceTaxId(initialOrder.invoice_tax_id ?? "");
  }, [initialOrder]);

  /** 以客戶主檔覆蓋寄送／發票欄位（選客戶自動帶入與「帶入客戶資料」共用） */
  function fillShippingFromCustomer(customer: CustomerOption) {
    setShippingContactName(customer.contact_person?.trim() ?? "");
    setShippingContactPhone(customer.phone?.trim() ?? "");
    setShippingAddress(customer.delivery_address?.trim() ?? "");
    setShippingHasElevator(
      customer.has_elevator === true || customer.has_elevator === false
        ? customer.has_elevator
        : null
    );
    // 公司抬頭直接採用客戶主檔的「公司抬頭」（customers.company）
    setInvoiceTitle(customer.company?.trim() ?? "");
    setInvoiceTaxId(customer.tax_id?.trim() ?? "");
  }

  function applyShippingFromCustomer() {
    if (!customerId) {
      toast.error("請先選擇客戶");
      return;
    }
    const customer = customers.find((c) => c.id === customerId);
    if (!customer) {
      toast.error("找不到客戶資料");
      return;
    }
    fillShippingFromCustomer(customer);
    toast.success("已帶入客戶寄送資料");
  }

  const itemRows = items;

  /**
   * 非規格品項「類別」建議清單（可自由輸入新分類，與產品資料頁一致）：
   * 預設選項 + 既有 custom_cases 資料已使用的分類
   */
  const itemCategorySuggestions = useMemo(() => {
    const build = (kind: CustomCaseKind, defaults: readonly string[]) => {
      const set = new Set<string>(defaults);
      customCases.forEach((c) => {
        if (c.kind === kind && c.category?.trim()) set.add(c.category.trim());
      });
      return Array.from(set);
    };
    return {
      case: build("custom", CUSTOM_CASE_CATEGORY_OPTIONS.custom),
      processing: build("processing", CUSTOM_CASE_CATEGORY_OPTIONS.processing),
      // 客製品項固定六類（表單以下拉單選）
      custom: [...CUSTOM_ITEM_CATEGORIES],
      variant: [] as string[],
    };
  }, [customCases]);

  /** 挑選下拉「類別」篩選選項：從既有 custom_cases 資料推出（僅列實際有項目的分類） */
  const casePickerCategories = useMemo(() => {
    const build = (kind: CustomCaseKind) =>
      [
        ...new Set(
          customCases
            .filter((c) => c.kind === kind && c.category?.trim())
            .map((c) => c.category!.trim())
        ),
      ].sort((a, b) => a.localeCompare(b));
    return { case: build("custom"), processing: build("processing") };
  }, [customCases]);

  // 系列下拉選項：從 variants 推出唯一系列列表
  // 已軟刪除的系列（如搬到加工區的「維修保養」）標記 is_deleted，只在舊明細已選中時顯示
  const seriesOptions = useMemo(() => {
    const map = new Map<string, { name: string; is_deleted: boolean }>();
    variants.forEach((v) => {
      if (!v.series_id) return;
      const name = v.series_name || v.series_id;
      const prev = map.get(v.series_id);
      map.set(v.series_id, {
        name,
        // 系列底下只要還有未刪除的規格就可挑選
        is_deleted: (prev?.is_deleted ?? true) && v.is_deleted === true,
      });
    });
    return Array.from(map.entries()).map(([id, s]) => ({
      id,
      name: s.name,
      is_deleted: s.is_deleted,
    }));
  }, [variants]);

  /**
   * 計算指定品項在目前客戶下的「通路成交價」。
   * 客戶有所屬通路且該系列設定折扣 % 時，回傳 base_price * (1 - pct/100)，否則回傳 null。
   */
  const resolveChannelUnitPriceFor = useCallback(
    (
      forCustomerId: string,
      variantId: string | null | undefined,
      seriesId: string | null | undefined,
    ): number | null => {
      if (!variantId) return null;
      const variant = variants.find((v) => v.id === variantId);
      const base = variant?.base_price ?? null;
      if (base == null || !Number.isFinite(Number(base))) return null;

      const customer = customers.find((c) => c.id === forCustomerId);
      const channelId = customer?.channel_id ?? null;
      const sid = seriesId ?? variant?.series_id ?? null;
      if (!channelId || !sid) return null;

      const discounts = seriesDiscounts[sid] ?? [];
      const row = discounts.find((d) => d.channel_id === channelId);
      const pct = row?.discount_percent ?? 0;
      if (!(pct > 0)) return null;

      return Math.round(Number(base) * (1 - pct / 100));
    },
    [variants, customers, seriesDiscounts]
  );

  const resolveChannelUnitPrice = useCallback(
    (variantId: string | null | undefined, seriesId: string | null | undefined): number | null =>
      resolveChannelUnitPriceFor(customerId, variantId, seriesId),
    [resolveChannelUnitPriceFor, customerId]
  );

  /** 產品規格「現行」牌價（base_price）；僅供改選規格時帶入與舊資料回退用，既有明細以快照 unit_price 為準 */
  const resolveListUnitPrice = useCallback(
    (variantId: string | null | undefined): number => {
      if (!variantId) return 0;
      const variant = variants.find((v) => v.id === variantId);
      const base = variant?.base_price;
      return base != null && Number.isFinite(Number(base)) ? Number(base) : 0;
    },
    [variants]
  );

  /** 訂製款規格（開單佔位用）：無牌價，價格由開單時手動輸入 */
  const isCustomOrderVariant = useCallback(
    (variantId: string | null | undefined): boolean => {
      if (!variantId) return false;
      return variants.find((v) => v.id === variantId)?.is_custom_order === true;
    },
    [variants]
  );

  function handleVariantSelect(it: OrderItemInput, variantId: string) {
    if (variantId === it.variant_id) return;
    const selected = variants.find((v) => v.id === variantId);
    const wt = selected?.wood_type?.trim();
    const dimW = selected?.dimension_w ?? null;
    const dimD = selected?.dimension_d ?? null;
    const dimH = selected?.dimension_h ?? null;
    const seatResolved =
      selected?.seat_height_cm != null
        ? Number(selected.seat_height_cm)
        : hasSeatSpecs(selected?.series_category)
          ? DEFAULT_SEAT_HEIGHT_CM
          : null;
    const nextUnitPrice = resolveListUnitPrice(variantId);
    updateItem(it.id, {
      variant_id: variantId,
      series_id: selected?.series_id ?? it.series_id ?? null,
      unit_price: nextUnitPrice,
      // 自動帶入通路價（可再手動改，給個別折扣）；重選規格會依折扣規則重算
      channel_unit_price: resolveChannelUnitPrice(
        variantId,
        selected?.series_id ?? it.series_id ?? null
      ),
      wood_type: wt ? wt : null,
      custom_dimension_w: dimW,
      custom_dimension_d: dimD,
      custom_dimension_h: dimH,
      seat_height_cm: seatResolved,
    });
  }

  /**
   * 挑選訂製案例／加工項目：帶入名稱、類別、材質、尺寸、圖片與定價（有 base_price 時）。
   * 帶入後欄位仍可編輯；重選會覆蓋前次帶入值。
   */
  function handleCaseSelect(it: OrderItemInput, caseId: string) {
    if (caseId === (it.custom_case_id ?? "")) return;
    if (!caseId) {
      updateItem(it.id, { custom_case_id: null });
      return;
    }
    const selected = customCases.find((c) => c.id === caseId);
    if (!selected) return;
    // 以新選項為準整組帶入（含空值），避免換選項後殘留上一個項目的價格／圖片
    updateItem(it.id, {
      custom_case_id: caseId,
      custom_name: selected.name_zh || null,
      custom_category: selected.category,
      wood_type: selected.material?.trim() || null,
      custom_dimension_w: selected.dimension_w,
      custom_dimension_d: selected.dimension_d,
      custom_dimension_h: selected.dimension_h,
      image_url: selected.image_url,
      unit_price: selected.base_price ?? 0,
    });
  }

  /** 規格品項牌價由產品主檔帶入，不可手動改價；訂製款例外（無牌價，需手動輸入） */
  function isVariantUnitPriceLocked(it: OrderItemInput): boolean {
    return (
      it.kind === "variant" &&
      Boolean(it.variant_id) &&
      !isCustomOrderVariant(it.variant_id)
    );
  }

  /**
   * 結算單價：「通路價格」欄位有值時優先採用（自動帶入後可手動改，給個別折扣），
   * 否則採用牌價（unit_price）。用於品項小計、訂單合計等結算用途；與明細欄位「牌價」分開。
   */
  const resolveItemSettlementPrice = useCallback(
    (it: OrderItemInput): number => {
      const channelPrice = it.channel_unit_price;
      if (
        channelPrice != null &&
        Number.isFinite(Number(channelPrice)) &&
        Number(channelPrice) > 0
      ) {
        return Number(channelPrice);
      }
      // 訂製款：無牌價也無通路折扣基準，直接採用手動輸入的價格
      if (it.kind === "variant" && it.variant_id && !isCustomOrderVariant(it.variant_id)) {
        // 快照優先：既有明細沿用下單當下的牌價，僅無快照（舊資料）才回退規格庫現價
        return Number(it.unit_price) || resolveListUnitPrice(it.variant_id) || 0;
      }
      return Number(it.unit_price) || 0;
    },
    [resolveListUnitPrice, isCustomOrderVariant]
  );

  /** 貼上建立學習用的品項快照（沒有規格、系列或品名的空白列不列入） */
  const snapshotItems = useCallback(
    (list: OrderItemInput[]): IntakeSnapshotItem[] =>
      list.flatMap((it) => {
        let product: string | null;
        if (it.kind === "variant") {
          const v = it.variant_id ? variants.find((x) => x.id === it.variant_id) : undefined;
          const seriesName = it.series_id ? variants.find((x) => x.series_id === it.series_id)?.series_name : null;
          product = v ? v.product_code || v.label : seriesName ? `系列：${seriesName}（未選規格）` : null;
        } else {
          product = it.custom_name?.trim() || null;
        }
        if (!product) return [];
        return [
          {
            ref: it.id,
            product,
            quantity: Number(it.quantity) || 0,
            unit_price: resolveItemSettlementPrice(it) || null,
            wood_type: it.wood_type?.trim() || null,
            dimensions: formatDimensions(it.custom_dimension_w, it.custom_dimension_d, it.custom_dimension_h),
            notes: it.custom_notes?.trim() || null,
          },
        ];
      }),
    [variants, resolveItemSettlementPrice]
  );

  function itemLedgerSummary(it: OrderItemInput): {
    code: string;
    title: string;
    thumb: string | null;
  } {
    if (it.kind === "variant" && it.variant_id) {
      const v = variants.find((x) => x.id === it.variant_id);
      const code = v?.label?.split(/\s+/)[0]?.slice(0, 24) ?? "—";
      const title = v
        ? v.series_name
          ? `${v.series_name} · ${v.label}`
          : v.label
        : "—";
      return { code, title, thumb: it.image_url ?? null };
    }
    if (it.kind === "case" || it.kind === "processing") {
      const cc = customCases.find((c) => c.id === it.custom_case_id);
      return {
        code:
          cc?.case_code?.trim() ||
          it.custom_category?.trim() ||
          (it.kind === "case" ? "案例" : "加工"),
        title:
          it.custom_name?.trim() ||
          cc?.name_zh ||
          (it.kind === "case" ? "訂製案例" : "加工項目"),
        thumb: it.image_url ?? cc?.image_url ?? null,
      };
    }
    return {
      code: it.custom_category?.trim() || "客製",
      title:
        it.custom_name?.trim() ||
        it.custom_description?.trim() ||
        "客製家具",
      thumb: it.image_url ?? null,
    };
  }

  // 每項小計：通路價格優先（有設定折扣 % 時）、其次採用牌價
  const itemSubtotals = itemRows.map(
    (it) => (Number(it.quantity) || 0) * resolveItemSettlementPrice(it)
  );
  const totalAmount = itemSubtotals.reduce((sum, v) => sum + v, 0);
  const shippingFeeAmount = Math.max(0, Number(shippingFee) || 0);

  const discountBase = (() => {
    const raw = discountTotal.trim();
    if (raw === "") return totalAmount;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) return totalAmount;
    return n;
  })();
  /** 稅金外加：以折扣後小計＋運費為基礎另加 5% 營業稅 */
  const taxExtraAmount = taxExtra
    ? Math.round((discountBase + shippingFeeAmount) * 0.05)
    : 0;
  const grandTotal = discountBase + shippingFeeAmount + taxExtraAmount;

  /** 依訂金比例與折扣後底額計算訂金試算；不會自動寫入預收訂金，須按「帶入訂金」 */
  const trialDepositAmount = useMemo(() => {
    const p = Number(depositPercent);
    if (depositPercent === "" || !Number.isFinite(p) || p <= 0) return null;
    if (discountBase <= 0) return null;
    return Math.round((discountBase * p) / 100);
  }, [depositPercent, discountBase]);

  // 品項總額變動 → 同步「折扣後總金額」（單一 effect，避免與載入 effect 競態）
  // - 未鎖定（新增或尚未手改折扣）：直接等於品項總計
  // - 已鎖定：初次僅記錄品項總計；之後品項有增刪變動則依折扣 % 重算（未設 % 則回歸品項總計）
  useEffect(() => {
    const pct = Number(discountPct);
    const hasPct =
      discountPct.trim() !== "" && Number.isFinite(pct) && pct > 0 && pct <= 100;
    const applyPct = (base: number) =>
      hasPct ? Math.max(0, Math.round(base * (1 - pct / 100))) : Math.max(0, base);

    if (!discountLocked) {
      setDiscountTotal(totalAmount > 0 ? String(totalAmount) : "");
      prevTotalAmountRef.current = totalAmount;
      return;
    }

    const prev = prevTotalAmountRef.current;
    if (prev === null) {
      prevTotalAmountRef.current = totalAmount;
      return;
    }
    if (prev === totalAmount) return;

    prevTotalAmountRef.current = totalAmount;
    const nextBase = applyPct(totalAmount);
    setDiscountTotal(nextBase > 0 ? String(nextBase) : "");
  }, [totalAmount, discountLocked, discountPct]);

  // 貼上建立：套用折扣與訂金（須宣告在上方同步 effect 之後，同一輪執行時以這裡的值為準）
  useEffect(() => {
    const pending = pendingDraftPricingRef.current;
    if (!pending || items !== pending.items) return;
    pendingDraftPricingRef.current = null;
    const { draft } = pending;

    // 規格品通路價：與手動選規格相同，依客戶所屬通路的系列折扣帶入（訊息有指定價格者保留）
    let repriced = false;
    const priced = items.map((it) => {
      if (it.kind !== "variant" || !it.variant_id || it.channel_unit_price != null) return it;
      const channelPrice = resolveChannelUnitPriceFor(draft.customer_id, it.variant_id, it.series_id ?? null);
      if (channelPrice == null) return it;
      repriced = true;
      return { ...it, channel_unit_price: channelPrice };
    });
    if (repriced) setItems(priced);
    const total = priced.reduce(
      (sum, it) => sum + (Number(it.quantity) || 0) * resolveItemSettlementPrice(it),
      0
    );

    // 折扣：與手動輸入折扣 % 相同（鎖定後品項再變動仍依 % 重算）；折抵金額只在有總計時套用
    let base = total;
    const pct = draft.discount_percent;
    if (pct != null && pct > 0) {
      base = Math.max(0, Math.round(total * (1 - Math.min(100, pct) / 100)));
      setDiscountPct(String(pct));
      setDiscountLocked(true);
      setDiscountTotal(base > 0 ? String(base) : "");
      prevTotalAmountRef.current = total;
    } else if (draft.discount_amount != null && draft.discount_amount > 0 && total > 0) {
      base = Math.max(0, total - draft.discount_amount);
      setDiscountPct("");
      setDiscountLocked(true);
      setDiscountTotal(String(base));
      prevTotalAmountRef.current = total;
    }

    // 訂金：指定金額優先；否則依比例以折扣後金額試算（等同按「帶入訂金」）
    let depositValue = 0;
    if (draft.deposit_amount != null) {
      setDepositPercent("");
      setDeposit(String(draft.deposit_amount));
      depositValue = draft.deposit_amount;
    } else if (draft.deposit_percent != null) {
      const p = draft.deposit_percent;
      setDepositPercent(DEPOSIT_PERCENT_OPTIONS.includes(String(p)) ? String(p) : "");
      if (base > 0) {
        depositValue = Math.round((base * p) / 100);
        setDeposit(String(depositValue));
      }
    }

    // 記下自動帶入的內容，儲存時比對員工改了什麼
    if (draft.intake_text) {
      intakeSnapshotRef.current = {
        text: draft.intake_text,
        snapshot: {
          items: snapshotItems(priced),
          expected_delivery_date: draft.expected_delivery_date,
          discount_percent: effectiveDiscountPercent(total, base),
          deposit_percent: depositPercentOf(depositValue, base),
          shipping_fee: draft.shipping_fee != null && draft.shipping_fee > 0 ? draft.shipping_fee : null,
          notes: draft.internal_notes?.trim() || null,
        },
      };
    }
  }, [items, resolveChannelUnitPriceFor, resolveItemSettlementPrice, snapshotItems]);

  /** 折扣 % 變更：立即以品項總計換算折扣後總金額；清空則回歸品項總計 */
  function handleDiscountPctChange(raw: string) {
    setDiscountPct(raw);
    const pct = Number(raw);
    if (raw.trim() === "" || !Number.isFinite(pct) || pct <= 0) {
      setDiscountLocked(false);
      return;
    }
    const clamped = Math.min(100, Math.max(0, pct));
    setDiscountLocked(true);
    setDiscountTotal(
      String(Math.max(0, Math.round(totalAmount * (1 - clamped / 100))))
    );
  }

  async function handleItemImageUpload(id: string, file: File) {
    if (!file.type.startsWith("image/")) {
      toast.error("請選擇圖片檔案");
      return;
    }
    setUploadingImageItemId(id);
    try {
      const compressed = await imageCompression(file, IMAGE_COMPRESSION_OPTIONS);
      const ext = compressed.name.split(".").pop()?.toLowerCase() || "webp";
      const safeExt = ["jpg", "jpeg", "png", "webp"].includes(ext) ? ext : "webp";
      const filename = `${crypto.randomUUID()}.${safeExt}`;
      const { data, error } = await supabase.storage
        .from(IMAGE_BUCKET)
        .upload(filename, compressed, {
          cacheControl: "3600",
          upsert: false,
        });
      if (error) {
        throw error;
      }
      const {
        data: { publicUrl },
      } = supabase.storage.from(IMAGE_BUCKET).getPublicUrl(data.path);
      updateItem(id, { image_url: publicUrl });
      toast.success("圖片上傳成功");
    } catch (err) {
      console.error(err);
      toast.error(err instanceof Error ? err.message : "圖片上傳失敗");
    } finally {
      setUploadingImageItemId(null);
    }
  }

  function clearItemImage(id: string) {
    updateItem(id, { image_url: null });
  }

  function updateItem(id: string, patch: Partial<OrderItemInput>) {
    setItems((prev) =>
      prev.map((it) => (it.id === id ? { ...it, ...patch } : it))
    );
  }

  function addItem() {
    setItems((prev) => [
      {
        id: `item-${Date.now()}`,
        variant_id: "",
        quantity: 1,
        unit_price: 0,
        channel_unit_price: null,
        custom_notes: "",
        kind: "variant",
        wood_type: null,
        seat_height_cm: null,
        isNewLine: isEdit,
        work_order_stage: DEFAULT_WORK_ORDER_STAGE,
        work_order_assignee_id: null,
        work_order_planned_end_date: null,
      },
      ...prev,
    ]);
  }

  function removeItem(id: string) {
    if (items.length <= 1) return;
    const confirmed = window.confirm("是否確定移除此筆訂單明細？");
    if (!confirmed) return;
    setItems((prev) => prev.filter((it) => it.id !== id));
  }

  function moveItem(id: string, direction: -1 | 1) {
    setItems((prev) => {
      const idx = prev.findIndex((x) => x.id === id);
      if (idx < 0) return prev;
      const next = idx + direction;
      if (next < 0 || next >= prev.length) return prev;
      const copy = [...prev];
      [copy[idx], copy[next]] = [copy[next], copy[idx]];
      return copy;
    });
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (readOnly) return;
    if (!customerId) {
      toast.error("請選擇客戶");
      return;
    }
    const validItems = items.filter(
      (it) =>
        (it.kind === "variant" ? it.variant_id : it.custom_name) &&
        it.quantity > 0
    );
    if (!validItems.length) {
      toast.error("請至少新增一筆有效的品項");
      return;
    }
    if (channelOrderNumberError) {
      toast.error(channelOrderNumberError);
      return;
    }
    if (
      normalizedChannelOrderNumber &&
      duplicateChannelOrders.length > 0 &&
      !window.confirm(
        `通路訂貨單號 ${normalizedChannelOrderNumber} 已經用在 ${duplicateChannelOrders.join("、")}，確定還要儲存嗎？`
      )
    ) {
      return;
    }

    setSaving(true);
    try {
      const resolveCheck = await precheckBomResolve(
        validItems
          .filter((it) => it.kind === "variant" && it.variant_id)
          .map((it) => ({
            variantId: it.variant_id as string,
            woodType: it.wood_type ?? null,
          })),
      );
      if (!resolveCheck.ok) {
        toast.error(resolveCheck.message ?? "BOM 缺變體，請先於零件庫存建立");
        return;
      }

      const orderPayload = {
        order_number: initialOrder?.order_number ?? draftOrderNumber,
        customer_id: customerId,
        order_date: orderDate || null,
        expected_delivery_date: expectedDate || null,
        status,
        payment_status: paymentStatus,
        // 總金額以折扣後總價為主，若未輸入則回退為品項總金額
        total_amount: grandTotal,
        deposit_amount: Number(deposit) || 0,
        shipping_fee: shippingFeeAmount,
        tax_extra: taxExtra,
        tax_extra_amount: taxExtraAmount,
        quote_includes_tax: quoteIncludesTax,
        shipping_address: shippingAddress || null,
        shipping_contact_name: shippingContactName.trim() || null,
        shipping_contact_phone: shippingContactPhone.trim() || null,
        shipping_has_elevator: shippingHasElevator,
        invoice_title: invoiceTitle.trim() || null,
        invoice_tax_id: invoiceTaxId.trim() || null,
        internal_notes: internalNotes || null,
        explanation_image_url: serializeExplanationImages(orderExplanationImages),
        external_po_number: normalizedChannelOrderNumber || null,
      };

      const hasOrderId =
        initialOrder?.id != null && String(initialOrder.id).trim() !== "";
      let orderId = hasOrderId ? initialOrder!.id : null;

      if (!orderId) {
        const { data, error } = await supabase
          .from("orders")
          .insert(orderPayload)
          .select("id")
          .single();
        if (error || !data) {
          toast.error(error?.message || "建立訂單失敗");
          return;
        }
        orderId = data.id as string;
      } else {
        const { error } = await supabase
          .from("orders")
          .update(orderPayload)
          .eq("id", orderId);
        if (error) {
          toast.error(error.message || "更新訂單失敗");
          return;
        }
      }

      // 品項沿用原 id 更新，只新增／刪除真正增減的列（理由見 planOrderItemSave）
      let existingItemIds: string[] = [];
      if (hasOrderId) {
        const { data: existingItems, error: existingErr } = await supabase
          .from("order_items")
          .select("id")
          .eq("order_id", orderId);
        if (existingErr) {
          toast.error(existingErr.message || "讀取訂單明細失敗");
          return;
        }
        existingItemIds = (existingItems ?? []).map((x: { id: string }) => x.id);
      }
      const plan = planOrderItemSave(existingItemIds, validItems);

      const buildItemRow = (it: OrderItemInput, lineIndex: number) => {
        // 若為規格品且尚未指定 custom_category，依 series 對應的 product_series.category 自動帶入
        let resolvedCategory = it.custom_category ?? null;
        if (it.kind === "variant" && !resolvedCategory && it.series_id) {
          const vo = variants.find((v) => v.id === it.variant_id);
          if (vo?.series_category) {
            resolvedCategory = vo.series_category;
          }
        }

        return {
          order_id: orderId,
          line_order: lineIndex,
          variant_id: it.kind === "variant" ? it.variant_id || null : null,
          quantity: it.quantity,
          // 牌價快照凍結：既有明細沿用載入時的 unit_price（改選規格時 handleVariantSelect 已重帶現價），
          // 僅無快照（舊資料回填失敗）時才以規格庫現價補上，避免重存訂單被現價覆寫
          unit_price:
            it.kind === "variant" &&
            it.variant_id &&
            !isCustomOrderVariant(it.variant_id)
              ? Number(it.unit_price) || resolveListUnitPrice(it.variant_id)
              : it.unit_price,
          custom_case_id:
            it.kind === "case" || it.kind === "processing"
              ? it.custom_case_id || null
              : null,
          // 通路價快照：存「通路價格」欄位值（自動帶入折扣價後可手動改）。
          // NULL 表示無通路價（結算用牌價）。供統計／發票等頁面直接讀取，不需重算。
          channel_unit_price:
            it.channel_unit_price != null &&
            Number.isFinite(Number(it.channel_unit_price)) &&
            Number(it.channel_unit_price) > 0
              ? Number(it.channel_unit_price)
              : null,
          custom_notes: it.custom_notes || null,
          custom_category:
            it.kind !== "variant" ? it.custom_category || null : resolvedCategory,
          custom_name: it.kind !== "variant" ? it.custom_name || null : null,
          custom_description:
            it.kind !== "variant" ? it.custom_description || null : null,
          custom_dimension_w:
            it.custom_dimension_w != null ? it.custom_dimension_w : null,
          custom_dimension_d:
            it.custom_dimension_d != null ? it.custom_dimension_d : null,
          custom_dimension_h:
            it.custom_dimension_h != null ? it.custom_dimension_h : null,
          seat_height_cm:
            it.seat_height_cm != null && Number.isFinite(Number(it.seat_height_cm))
              ? Number(it.seat_height_cm)
              : null,
          image_url: it.image_url ?? null,
          wood_type: it.wood_type ?? null,
        };
      };

      /** 舊 schema 沒有 channel_unit_price／custom_case_id 時，去掉這兩欄重試一次 */
      async function writeItemRows<R extends { error: { message: string } | null }>(
        rows: Record<string, unknown>[],
        write: (rows: Record<string, unknown>[]) => PromiseLike<R>,
      ): Promise<R> {
        const first = await write(rows);
        if (!first.error || !/column .* does not exist/i.test(first.error.message)) return first;
        return write(
          rows.map((p) => {
            const row = { ...p };
            delete row.channel_unit_price;
            delete row.custom_case_id;
            return row;
          }),
        );
      }

      if (plan.keep.length > 0) {
        const { error: keepErr } = await writeItemRows(
          plan.keep.map((k) => ({ id: k.id, ...buildItemRow(k.item, k.lineOrder) })),
          // eslint-disable-next-line @typescript-eslint/no-explicit-any -- 漸進刪除欄位以相容舊 schema
          (rows) => supabase.from("order_items").upsert(rows as any, { onConflict: "id" }),
        );
        if (keepErr) {
          toast.error(keepErr.message || "更新訂單明細失敗");
          return;
        }
      }

      let insertedItemIds: string[] = [];
      if (plan.insert.length > 0) {
        const { data: insertedItems, error: insertErr } = await writeItemRows(
          plan.insert.map((x) => buildItemRow(x.item, x.lineOrder)),
          // eslint-disable-next-line @typescript-eslint/no-explicit-any -- 漸進刪除欄位以相容舊 schema
          (rows) => supabase.from("order_items").insert(rows as any).select("id"),
        );
        if (insertErr) {
          toast.error(insertErr.message || "寫入訂單明細失敗");
          return;
        }
        insertedItemIds = ((insertedItems ?? []) as { id: string }[]).map((r) => r.id);
      }

      if (plan.removeIds.length > 0) {
        // 工單隨 FK on delete cascade 一併刪除
        const { error: removeErr } = await supabase
          .from("order_items")
          .delete()
          .in("id", plan.removeIds);
        if (removeErr) {
          toast.error(removeErr.message || "移除訂單明細失敗");
          return;
        }
      }

      // 工單：新品項建立工單；沿用的品項只回寫表單上改過的欄位，沒有工單的舊資料補建
      const plannedFromDelivery = plannedEndDateFromOrderDelivery(expectedDate);
      const workOrderFields = (it: OrderItemInput): WorkOrderFormFields => ({
        stage: it.work_order_stage
          ? normalizeWorkOrderStage(it.work_order_stage)
          : DEFAULT_WORK_ORDER_STAGE,
        assignee_id: it.work_order_assignee_id?.trim() || null,
        planned_end_date: it.work_order_planned_end_date?.trim() || plannedFromDelivery,
      });

      const workOrderErrors: string[] = [];
      const itemsWithWorkOrder = new Set<string>();
      let keptWorkOrdersLoaded = true;
      if (plan.keep.length > 0) {
        const { data: woRows, error: woReadErr } = await supabase
          .from("work_orders")
          .select("order_item_id")
          .in(
            "order_item_id",
            plan.keep.map((k) => k.id),
          );
        if (woReadErr) {
          workOrderErrors.push(woReadErr.message);
          keptWorkOrdersLoaded = false;
        }
        for (const w of (woRows ?? []) as { order_item_id: string }[]) {
          itemsWithWorkOrder.add(w.order_item_id);
        }
      }

      const initialItemById = new Map((initialItems ?? []).map((it) => [it.id, it]));
      const workOrderInserts: (WorkOrderFormFields & { order_item_id: string; status: string })[] = [];
      const workOrderPatches: { itemId: string; patch: Partial<WorkOrderFormFields> }[] = [];
      for (const k of keptWorkOrdersLoaded ? plan.keep : []) {
        const next = workOrderFields(k.item);
        if (!itemsWithWorkOrder.has(k.id)) {
          workOrderInserts.push({ order_item_id: k.id, status: "未開始", ...next });
          continue;
        }
        const initial = initialItemById.get(k.id);
        const patch = workOrderPatch(
          initial
            ? {
                stage: normalizeWorkOrderStage(initial.work_order_stage),
                assignee_id: initial.work_order_assignee_id ?? null,
                planned_end_date: initial.work_order_planned_end_date ?? null,
              }
            : undefined,
          next,
        );
        if (Object.keys(patch).length > 0) workOrderPatches.push({ itemId: k.id, patch });
      }
      plan.insert.forEach((x, i) => {
        const itemId = insertedItemIds[i];
        if (itemId) {
          workOrderInserts.push({ order_item_id: itemId, status: "未開始", ...workOrderFields(x.item) });
        }
      });

      for (const { itemId, patch } of workOrderPatches) {
        // 工序推進到生產站別時 DB trigger 會自動扣料，BOM 對不到時會擋下並回傳原因
        const { error: woUpdateErr } = await supabase
          .from("work_orders")
          .update(patch)
          .eq("order_item_id", itemId);
        if (woUpdateErr) workOrderErrors.push(woUpdateErr.message);
      }
      if (workOrderInserts.length > 0) {
        const { error: woInsertErr } = await supabase.from("work_orders").insert(workOrderInserts);
        if (woInsertErr) workOrderErrors.push(woInsertErr.message);
      }
      if (workOrderErrors.length > 0) {
        // 不阻擋訂單儲存，只提示
        console.error("工單寫入失敗:", workOrderErrors);
        toast.error(
          `訂單已${isEdit ? "更新" : "建立"}，但工單寫入失敗，請到生產管理檢查：${workOrderErrors[0]}`,
        );
      } else {
        const sync = await syncWorkOrdersToOrderStatus(supabase, orderId!, status);
        if (!sync.ok) {
          console.warn("[orders] 工單與訂單狀態同步失敗:", sync.error);
        }
      }

      toast.success(isEdit ? "已更新訂單" : "已建立訂單");

      // 貼上建立：比對自動帶入 vs 儲存內容，AI 解析錯的地方送去學習（不等待、不擋儲存）
      const intake = intakeSnapshotRef.current;
      if (intake && !isEdit) {
        intakeSnapshotRef.current = null;
        const finalSnapshot: IntakeOrderSnapshot = {
          items: snapshotItems(validItems),
          expected_delivery_date: expectedDate || null,
          discount_percent: effectiveDiscountPercent(totalAmount, discountBase),
          deposit_percent: depositPercentOf(Number(deposit) || 0, discountBase),
          shipping_fee: shippingFeeAmount > 0 ? shippingFeeAmount : null,
          notes: internalNotes.trim() || null,
        };
        submitIntakeLearning({
          kind: "order",
          text: intake.text,
          diffs: diffIntakeOrder(intake.text, intake.snapshot, finalSnapshot),
          orderId,
        });
      }

      onSaved();
      onOpenChange(false);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/50 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0" />
        <Dialog.Content
          className="fixed inset-0 z-50 flex max-h-[100dvh] flex-col overflow-hidden bg-background shadow-xl focus:outline-none sm:inset-auto sm:left-1/2 sm:top-1/2 sm:max-h-[90vh] sm:w-[calc(100%-2rem)] sm:max-w-4xl sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-lg sm:border sm:border-border"
          onCloseAutoFocus={(e) => e.preventDefault()}
        >
          <div className="sticky top-0 z-20 flex shrink-0 items-center justify-between gap-2 border-b border-border bg-background/95 px-3 py-3 backdrop-blur-sm sm:px-4">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <Dialog.Close asChild>
                <button
                  type="button"
                  className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-foreground hover:bg-muted/60 focus:outline-none focus:ring-2 focus:ring-ring/30"
                  aria-label="返回"
                >
                  <ArrowLeft className="h-5 w-5" />
                </button>
              </Dialog.Close>
              <Dialog.Title className="min-w-0 truncate font-[family-name:var(--font-manrope)] text-base font-semibold tracking-tight text-foreground">
                {isEdit ? (readOnly ? "檢視訂單" : "編輯訂單") : "新增訂單"}
              </Dialog.Title>
            </div>
            <details className="relative shrink-0">
              <summary className="flex cursor-pointer list-none items-center justify-center rounded-lg p-2 text-foreground hover:bg-muted/60 focus:outline-none focus:ring-2 focus:ring-ring/30 [&::-webkit-details-marker]:hidden">
                <MoreVertical className="h-5 w-5" aria-hidden />
                <span className="sr-only">更多</span>
              </summary>
              <div className="absolute right-0 top-full z-30 mt-1 min-w-[10rem] rounded-lg border border-border bg-card py-1 text-sm shadow-lg">
                {initialOrder?.id ? (
                  <button
                    type="button"
                    disabled={exportingId !== null}
                    className="flex w-full items-center gap-2 px-3 py-2 text-left text-foreground hover:bg-muted/60 disabled:opacity-50"
                    onClick={() => void exportOrderPdf(initialOrder.id, orderPdfKind(initialOrder.status))}
                  >
                    {exportingId ? (
                      <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
                    ) : (
                      <FileDown className="h-4 w-4 shrink-0" />
                    )}
                    {initialOrder.status === "報價中" ? "下載報價單 PDF" : "下載訂單 PDF"}
                  </button>
                ) : (
                  <p className="px-3 py-2 text-xs text-muted-foreground">儲存後可下載 PDF</p>
                )}
              </div>
            </details>
          </div>
          <Dialog.Description className="sr-only">
            {isEdit
              ? readOnly
                ? "檢視訂單內容與明細"
                : "編輯訂單內容、寄送資訊與品項明細"
              : "建立新訂單"}
          </Dialog.Description>

          <form
            onSubmit={handleSubmit}
            className="flex min-h-0 flex-1 flex-col"
          >
            {readOnly ? (
              <div className="mx-4 mb-2 mt-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-950 sm:mx-5">
                已結案／已退貨之訂單無法修改；請關閉視窗離開。
              </div>
            ) : null}
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <div className="flex-1 space-y-4 overflow-y-auto px-4 pb-4 pt-2 sm:px-5 sm:pb-6">
              <div className="px-0.5">
                <p className={ledgerLabel}>Order reference</p>
                <p className="mt-1 font-[family-name:var(--font-manrope)] text-xl font-semibold tracking-tight text-foreground sm:text-2xl">
                  {draftOrderNumber || "—"}
                </p>
              </div>
              <datalist id={WOOD_TYPE_DATALIST_ID}>
                {woodTypeOptions.map((w) => (
                  <option key={w} value={w} />
                ))}
              </datalist>
              <section className={`${ledgerCard} space-y-3`}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="font-[family-name:var(--font-manrope)] text-sm font-semibold text-foreground">
                    客戶選擇
                  </h3>
                  {!readOnly ? (
                    <div className="flex items-center gap-1">
                      <Button
                        type="button"
                        variant="outline"
                        size="icon"
                        className="h-9 w-9 shrink-0 rounded-lg border-border text-foreground hover:bg-muted/60"
                        onClick={() => {
                          if (!customerId) return;
                          setEditCustomerOpen(true);
                        }}
                        disabled={!customerId}
                        title="編輯客戶"
                      >
                        <Pencil className="h-4 w-4" />
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="icon"
                        className="h-9 w-9 shrink-0 rounded-lg border-border text-foreground hover:bg-muted/60"
                        onClick={() => setAddCustomerOpen(true)}
                        title="新增客戶"
                      >
                        <UserPlus className="h-4 w-4" />
                      </Button>
                    </div>
                  ) : null}
                </div>
                <div className="min-w-0 flex flex-col gap-1.5">
                  <label htmlFor="order-customer" className={ledgerLabelZh}>
                    客戶 *
                  </label>
                  <div className="flex flex-wrap items-center gap-2">
                    {readOnly ? (
                      <div className={`${viewFieldClass} flex-1`}>
                        {customers.find((c) => c.id === customerId)?.name ?? "—"}
                      </div>
                    ) : (
                      <CustomerSearchSelect
                        id="order-customer"
                        customers={customers}
                        value={customerId}
                        onSelect={(id) => {
                          setCustomerId(id);
                          const customer = customers.find((c) => c.id === id);
                          // 選客戶＝自動帶入寄送／發票資訊（聯絡人、電話、地址、電梯、公司抬頭、統編）
                          if (customer) {
                            fillShippingFromCustomer(customer);
                          }
                          // 換客戶＝換通路：規格品項的通路價依新客戶重新帶入（會覆蓋手動改過的值）
                          setItems((prev) =>
                            prev.map((it) =>
                              it.kind === "variant" && it.variant_id
                                ? {
                                    ...it,
                                    channel_unit_price: resolveChannelUnitPriceFor(
                                      id,
                                      it.variant_id,
                                      it.series_id ?? null
                                    ),
                                  }
                                : it
                            )
                          );
                        }}
                        className="flex-1"
                      />
                    )}
                  </div>
                  <AddCustomerDialog
                    channels={[]}
                    open={addCustomerOpen}
                    onOpenChange={setAddCustomerOpen}
                    onSuccess={async () => {
                      await onRefreshCustomers();
                    }}
                  />
                  <AddCustomerDialog
                    channels={[]}
                    open={editCustomerOpen}
                    onOpenChange={setEditCustomerOpen}
                    customerId={customerId || null}
                    onSuccess={async () => {
                      await onRefreshCustomers();
                    }}
                  />
                </div>
              </section>

              <section className={`${ledgerCard} space-y-3`}>
                <h3 className="font-[family-name:var(--font-manrope)] text-sm font-semibold text-foreground">
                  訂單資訊
                </h3>
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-2 lg:grid-cols-4 lg:items-end">
                  <div className="flex min-w-0 flex-col gap-1.5">
                    <label htmlFor="order-date" className={ledgerLabelZh}>
                      下單日期
                    </label>
                    <input
                      id="order-date"
                      type="date"
                      value={orderDate ?? ""}
                      onChange={(e) => setOrderDate(e.target.value)}
                      readOnly={readOnly}
                      className={ledgerIn}
                    />
                  </div>
                  <div className="flex min-w-0 flex-col gap-1.5">
                    <label htmlFor="order-expected" className={ledgerLabelZh}>
                      預計交貨日
                    </label>
                    <input
                      id="order-expected"
                      type="date"
                      value={expectedDate ?? ""}
                      onChange={(e) => setExpectedDate(e.target.value)}
                      readOnly={readOnly}
                      className={ledgerIn}
                    />
                  </div>
                  <div className="flex min-w-0 flex-col gap-1.5">
                    <label htmlFor="order-payment" className={ledgerLabelZh}>
                      付款狀態
                    </label>
                    {readOnly ? (
                      <div id="order-payment" className={viewFieldClass}>
                        {paymentStatus}
                      </div>
                    ) : (
                      <select
                        id="order-payment"
                        value={paymentStatus}
                        onChange={(e) =>
                          setPaymentStatus(e.target.value as PaymentStatus)
                        }
                        className={ledgerSelect}
                      >
                        {PAYMENT_STATUS_OPTIONS.map((s) => (
                          <option key={s} value={s}>
                            {s}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                  <div className="flex min-w-0 flex-col gap-1.5">
                    <label htmlFor="order-status" className={ledgerLabelZh}>
                      訂單狀態
                    </label>
                    {readOnly || savedOrderStatusLocked ? (
                      <div id="order-status" className={viewFieldClass}>
                        {status}
                      </div>
                    ) : (
                      <select
                        id="order-status"
                        value={status}
                        onChange={(e) =>
                          setStatus(e.target.value as OrderStatus)
                        }
                        className={ledgerSelect}
                      >
                        {manualOrderStatusOptions(status).map((s) => (
                          <option key={s} value={s}>
                            {s}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                </div>
                {showChannelOrderNumber ? (
                  <div className="flex min-w-0 flex-col gap-1.5 sm:max-w-sm">
                    <label htmlFor="order-channel-order-number" className={ledgerLabelZh}>
                      通路訂貨單號
                    </label>
                    {readOnly ? (
                      <div id="order-channel-order-number" className={`${viewFieldClass} font-mono tabular-nums`}>
                        {normalizedChannelOrderNumber || "—"}
                      </div>
                    ) : (
                      <input
                        id="order-channel-order-number"
                        type="text"
                        inputMode={isHolaChannel(selectedChannelName) ? "numeric" : "text"}
                        autoComplete="off"
                        value={channelOrderNumber}
                        onChange={(e) => setChannelOrderNumber(e.target.value)}
                        onBlur={() => setChannelOrderNumber(normalizedChannelOrderNumber)}
                        placeholder={channelOrderNumberHint(selectedChannelName)}
                        aria-invalid={channelOrderNumberError ? true : undefined}
                        aria-describedby="order-channel-order-number-help"
                        className={`${ledgerIn} font-mono tabular-nums`}
                      />
                    )}
                    <div id="order-channel-order-number-help" aria-live="polite">
                      {!readOnly && channelOrderNumberError ? (
                        <p className="text-xs text-destructive">{channelOrderNumberError}</p>
                      ) : duplicateChannelOrders.length > 0 ? (
                        <p className="text-xs text-amber-700 dark:text-amber-500">
                          {duplicateChannelOrders.join("、")} 已經用了這個號碼
                        </p>
                      ) : null}
                    </div>
                  </div>
                ) : null}
              </section>

                <section className={`${ledgerCard} space-y-3`}>
                  <div className="flex flex-col gap-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h4 className="font-[family-name:var(--font-manrope)] text-sm font-semibold text-foreground">
                        寄送資訊
                      </h4>
                      <Button
                        type="button"
                        variant="outline"
                        className="h-8 rounded-lg border-border px-2.5 text-[11px] font-medium uppercase tracking-wide text-foreground hover:bg-muted/60"
                        onClick={applyShippingFromCustomer}
                        disabled={readOnly || !customerId}
                      >
                        帶入客戶資料
                      </Button>
                    </div>
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div className="flex min-w-0 flex-col gap-1.5">
                        <label
                          htmlFor="order-ship-contact"
                          className={ledgerLabelZh}
                        >
                          聯絡人
                        </label>
                        <input
                          id="order-ship-contact"
                          type="text"
                          value={shippingContactName}
                          onChange={(e) => setShippingContactName(e.target.value)}
                          readOnly={readOnly}
                          className={ledgerIn}
                          placeholder="收貨聯絡人"
                        />
                      </div>
                      <div className="flex min-w-0 flex-col gap-1.5">
                        <label
                          htmlFor="order-ship-phone"
                          className={ledgerLabelZh}
                        >
                          聯絡電話
                        </label>
                        <input
                          id="order-ship-phone"
                          type="text"
                          value={shippingContactPhone}
                          onChange={(e) => setShippingContactPhone(e.target.value)}
                          readOnly={readOnly}
                          className={ledgerIn}
                          placeholder="手機或市話"
                        />
                      </div>
                      <div className="flex min-w-0 flex-col gap-1.5">
                        <label
                          htmlFor="order-invoice-title"
                          className={ledgerLabelZh}
                        >
                          公司抬頭
                        </label>
                        <input
                          id="order-invoice-title"
                          type="text"
                          value={invoiceTitle}
                          onChange={(e) => setInvoiceTitle(e.target.value)}
                          readOnly={readOnly}
                          className={ledgerIn}
                          placeholder="發票公司抬頭"
                        />
                      </div>
                      <div className="flex min-w-0 flex-col gap-1.5">
                        <label
                          htmlFor="order-invoice-tax-id"
                          className={ledgerLabelZh}
                        >
                          統一編號
                        </label>
                        <input
                          id="order-invoice-tax-id"
                          type="text"
                          value={invoiceTaxId}
                          onChange={(e) => setInvoiceTaxId(e.target.value)}
                          readOnly={readOnly}
                          className={ledgerIn}
                          placeholder="8 碼統編"
                          inputMode="numeric"
                          maxLength={8}
                        />
                      </div>
                      <div className="flex min-w-0 flex-col gap-1.5 sm:col-span-2">
                        <label
                          htmlFor="order-shipping"
                          className={ledgerLabelZh}
                        >
                          送貨地址
                        </label>
                        <div className="flex items-center gap-3">
                          <input
                            id="order-shipping"
                            type="text"
                            value={shippingAddress}
                            onChange={(e) => setShippingAddress(e.target.value)}
                            readOnly={readOnly}
                            className={`${ledgerIn} min-w-0 flex-1`}
                            placeholder="送貨地址；選客戶時自動帶入，亦可按「帶入客戶資料」重新帶入。"
                          />
                          <div className="flex shrink-0 items-center">
                            {readOnly ? (
                              <div
                                id="order-ship-elevator"
                                className={`${viewFieldClass} text-sm`}
                              >
                                {shippingHasElevator === true
                                  ? "有電梯"
                                  : shippingHasElevator === false
                                    ? "無電梯"
                                    : "未填"}
                              </div>
                            ) : (
                              <label
                                htmlFor="order-ship-elevator"
                                className="flex cursor-pointer items-center gap-2 text-sm text-foreground"
                              >
                                <input
                                  id="order-ship-elevator"
                                  type="checkbox"
                                  checked={shippingHasElevator === true}
                                  onChange={(e) =>
                                    setShippingHasElevator(e.target.checked ? true : false)
                                  }
                                  className="h-4 w-4 rounded border-border text-primary focus:ring-ring/30"
                                />
                                <span className="whitespace-nowrap">有電梯</span>
                              </label>
                            )}
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                </section>
                <section className={`${ledgerCard} space-y-2`}>
                  <label htmlFor="order-notes" className={ledgerLabelZh}>
                    訂單備註
                  </label>
                  <textarea
                    id="order-notes"
                    value={internalNotes}
                    onChange={(e) => setInternalNotes(e.target.value)}
                    readOnly={readOnly}
                    className={`${ledgerTa} min-h-[88px]`}
                  />
                </section>
                <ExplanationImagesEditor
                  images={orderExplanationImages}
                  onChange={setOrderExplanationImages}
                  readOnly={readOnly}
                  label="訂單說明圖（用於列印，建議放訂製品尺寸／圖樣示意，可多張；通路下單上傳的製作圖也在這裡）"
                  labelClassName={ledgerLabelZh}
                />
                {isHolaChannel(selectedChannelName) ? (
                  <TestriteOrderPdfSection
                    orderSaved={Boolean(initialOrder?.id)}
                    po={testritePoForLookup(initialOrder?.external_po_number)}
                  />
                ) : null}
                <DeliveryReceiptsSection
                  orderId={initialOrder?.id ?? null}
                  onCountChange={onDeliveryReceiptCountChange}
                />

              <section className="space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="font-[family-name:var(--font-manrope)] text-sm font-semibold text-foreground">
                    品項明細（{itemRows.length}）
                  </h3>
                  {!readOnly ? (
                    <Button
                      type="button"
                      variant="outline"
                      className="h-9 rounded-lg border-border px-3 text-xs font-semibold uppercase tracking-wide text-foreground hover:bg-muted/60"
                      onClick={addItem}
                    >
                      <Plus className="mr-1 h-3.5 w-3.5" />
                      新增品項
                    </Button>
                  ) : null}
                </div>
                <div className="space-y-3">
                  {itemRows.map((it, idx) => {
                    const summary = itemLedgerSummary(it);
                    return (
                    <div
                      key={it.id}
                      className={`${ledgerCard} space-y-2 p-3 sm:p-4`}
                    >
                      <div className="flex gap-3 border-b border-border pb-3">
                        <div className="relative h-14 w-14 shrink-0 overflow-hidden rounded-lg border border-border bg-background">
                          {summary.thumb ? (
                            <img
                              src={summary.thumb}
                              alt=""
                              className="h-full w-full object-cover"
                            />
                          ) : (
                            <div className="flex h-full w-full items-center justify-center text-[10px] font-medium text-muted-foreground/70">
                              無圖
                            </div>
                          )}
                        </div>
                        <div className="min-w-0 flex-1">
                          <p className="font-mono text-xs font-semibold text-foreground">
                            {summary.code}
                          </p>
                          <p className="mt-0.5 line-clamp-2 text-sm text-foreground">
                            {summary.title}
                          </p>
                          <p className="mt-1 text-xs tabular-nums text-muted-foreground">
                            NTD{" "}
                            {(it.kind === "variant" &&
                            it.variant_id &&
                            !isCustomOrderVariant(it.variant_id)
                              ? Number(it.unit_price) ||
                                resolveListUnitPrice(it.variant_id)
                              : Number(it.unit_price) || 0
                            ).toLocaleString()}{" "}
                            ×{" "}
                            {it.quantity}
                          </p>
                        </div>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <p className="text-xs font-medium text-muted-foreground">
                          品項 {idx + 1}
                        </p>
                        {!readOnly && itemRows.length > 1 && (
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              title="上移"
                              disabled={idx === 0}
                              onClick={() => moveItem(it.id, -1)}
                              className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-border bg-background text-muted-foreground hover:bg-accent disabled:pointer-events-none disabled:opacity-40"
                              aria-label="上移"
                            >
                              <ArrowUp className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              title="下移"
                              disabled={idx === itemRows.length - 1}
                              onClick={() => moveItem(it.id, 1)}
                              className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-border bg-background text-muted-foreground hover:bg-accent disabled:pointer-events-none disabled:opacity-40"
                              aria-label="下移"
                            >
                              <ArrowDown className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => removeItem(it.id)}
                              className="text-[11px] text-muted-foreground hover:text-destructive focus:outline-none focus:ring-2 focus:ring-ring rounded px-2 py-0.5"
                            >
                              移除
                            </button>
                          </div>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                          <span>品項類型：</span>
                          {ITEM_KIND_OPTIONS.map(({ kind, label }) => (
                            <button
                              key={kind}
                              type="button"
                              disabled={readOnly}
                              onClick={() => {
                                if (kind === it.kind) return;
                                if (kind === "variant") {
                                  // 切回規格模式時保留原 variant_id / 價格
                                  updateItem(it.id, { kind });
                                  return;
                                }
                                // 切換非規格類型時整組重置，避免前一類型帶入的欄位殘留
                                setCasePickerCategory((prev) => ({
                                  ...prev,
                                  [it.id]: "",
                                }));
                                updateItem(it.id, {
                                  kind,
                                  variant_id: "",
                                  channel_unit_price: null,
                                  custom_case_id: null,
                                  custom_name: null,
                                  custom_category: null,
                                  custom_description: null,
                                  custom_dimension_w: null,
                                  custom_dimension_d: null,
                                  custom_dimension_h: null,
                                  seat_height_cm: null,
                                  wood_type: null,
                                  unit_price: 0,
                                  image_url: null,
                                });
                              }}
                              className={`rounded-full px-2 py-0.5 border text-[11px] ${
                                it.kind === kind
                                  ? "border-primary bg-primary/10 text-primary"
                                  : "border-border bg-background"
                              } disabled:opacity-50 disabled:pointer-events-none`}
                            >
                              {label}
                            </button>
                          ))}
                        </div>
                      </div>

                      {it.kind === "variant" ? (
                        <>
                          <div className="grid grid-cols-1 gap-3 lg:grid-cols-[minmax(0,9rem)_minmax(0,1.45fr)_minmax(0,5.5rem)_minmax(0,7rem)_minmax(0,7rem)] lg:items-end">
                            <div className="flex flex-col gap-1.5">
                              <label className="text-xs text-muted-foreground">
                                系列
                              </label>
                              {readOnly ? (
                                <div className={viewFieldClass}>
                                  {it.series_id
                                    ? seriesOptions.find((s) => s.id === it.series_id)
                                        ?.name ?? "—"
                                    : "全部系列"}
                                </div>
                              ) : (
                                <select
                                  value={it.series_id ?? ""}
                                  onChange={(e) =>
                                    updateItem(it.id, {
                                      series_id: e.target.value || null,
                                      // 重選系列時先清空規格
                                      variant_id: "",
                                    })
                                  }
                                  className="h-9 rounded-lg border border-input bg-background px-3 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                                >
                                  <option value="">全部系列</option>
                                  {seriesOptions
                                    .filter(
                                      (s) =>
                                        !s.is_deleted || s.id === it.series_id
                                    )
                                    .map((s) => (
                                      <option key={s.id} value={s.id}>
                                        {s.name}
                                      </option>
                                    ))}
                                </select>
                              )}
                            </div>
                            <div className="flex flex-col gap-1.5">
                              <label
                                className="text-xs text-muted-foreground"
                                htmlFor={`item-variant-${it.id}`}
                              >
                                產品規格 *
                              </label>
                              {readOnly ? (
                                <div className="flex w-full min-w-0 flex-col gap-1.5">
                                  <div
                                    id={`item-variant-${it.id}`}
                                    className={`${viewFieldClass} w-full min-w-0`}
                                  >
                                    {(() => {
                                      const v = variants.find(
                                        (vv) => vv.id === it.variant_id
                                      );
                                      if (!v) return "—";
                                      return v.series_name
                                        ? `${v.series_name} / ${v.label}`
                                        : v.label;
                                    })()}
                                  </div>
                                </div>
                              ) : (
                                <div className="flex w-full min-w-0 flex-col gap-1.5">
                                  <select
                                    id={`item-variant-${it.id}`}
                                    value={it.variant_id}
                                    onChange={(e) =>
                                      handleVariantSelect(it, e.target.value)
                                    }
                                    className="h-9 w-full min-w-0 rounded-lg border border-input bg-background px-3 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                                    required
                                  >
                                    <option value="">請選擇規格</option>
                                    {variants
                                      .filter(
                                        (v) =>
                                          // 已刪除規格只在舊明細已選中時保留，避免出現在挑選清單
                                          (!v.is_deleted ||
                                            v.id === it.variant_id) &&
                                          (it.series_id
                                            ? v.series_id === it.series_id
                                            : true)
                                      )
                                      .map((v) => (
                                        <option key={v.id} value={v.id}>
                                          {v.series_name
                                            ? `${v.series_name} / ${v.label}`
                                            : v.label}
                                        </option>
                                      ))}
                                  </select>
                                </div>
                              )}
                            </div>
                            <div className="flex flex-col gap-1.5">
                              <label
                                className="text-xs text-muted-foreground"
                                htmlFor={`item-qty-${it.id}`}
                              >
                                數量
                              </label>
                              <NumericInput
                                id={`item-qty-${it.id}`}
                                min={1}
                                value={it.quantity}
                                // 清空時 state 保留 1（欄位維持空白直到失焦），避免數量 0 在儲存時被當無效品項略過
                                onValueChange={(v) =>
                                  updateItem(it.id, { quantity: Math.max(1, v ?? 1) })
                                }
                                readOnly={readOnly}
                              />
                            </div>
                            <div className="flex flex-col gap-1.5">
                              <label
                                className="text-xs text-muted-foreground"
                                htmlFor={`item-price-${it.id}`}
                              >
                                牌價
                              </label>
                              <NumericInput
                                id={`item-price-${it.id}`}
                                min={0}
                                value={
                                  it.variant_id &&
                                  !isCustomOrderVariant(it.variant_id)
                                    ? Number(it.unit_price) ||
                                      resolveListUnitPrice(it.variant_id)
                                    : Number(it.unit_price)
                                }
                                onValueChange={(v) => updateItem(it.id, { unit_price: v ?? 0 })}
                                readOnly={readOnly || isVariantUnitPriceLocked(it)}
                              />
                            </div>
                            <div className="flex flex-col gap-1.5">
                              <label
                                className="text-xs text-muted-foreground"
                                htmlFor={`item-channel-price-${it.id}`}
                              >
                                通路價格 / 折扣價格
                              </label>
                              <NumericInput
                                id={`item-channel-price-${it.id}`}
                                min={0}
                                value={Number(it.channel_unit_price) || null}
                                onValueChange={(v) =>
                                  updateItem(it.id, {
                                    channel_unit_price: v != null && v > 0 ? v : null,
                                  })
                                }
                                placeholder="無（依牌價結算）"
                                readOnly={readOnly}
                                className="placeholder:text-xs"
                              />
                            </div>
                          </div>
                          <div className="grid grid-cols-1 gap-3 sm:grid-cols-5">
                            <div className="flex flex-col gap-1.5">
                              <label
                                className="text-xs text-muted-foreground"
                                htmlFor={`item-wood-variant-${it.id}`}
                              >
                                木種
                              </label>
                              <WoodTypeComboboxInput
                                id={`item-wood-variant-${it.id}`}
                                value={it.wood_type ?? ""}
                                readOnly={readOnly}
                                onChange={(v) =>
                                  updateItem(it.id, {
                                    wood_type: v.trim() || null,
                                  })
                                }
                              />
                            </div>
                            <div className="flex flex-col gap-1.5">
                              <label className="text-xs text-muted-foreground">
                                W
                              </label>
                              <NumericInput
                                placeholder="W"
                                value={it.custom_dimension_w ?? ""}
                                allowDecimal
                                onValueChange={(v) => updateItem(it.id, { custom_dimension_w: v })}
                                readOnly={readOnly}
                                className="h-9 rounded-lg border border-input bg-background px-2 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-ring read-only:bg-muted/30 read-only:cursor-default"
                              />
                            </div>
                            <div className="flex flex-col gap-1.5">
                              <label className="text-xs text-muted-foreground">
                                D
                              </label>
                              <NumericInput
                                placeholder="D"
                                value={it.custom_dimension_d ?? ""}
                                allowDecimal
                                onValueChange={(v) => updateItem(it.id, { custom_dimension_d: v })}
                                readOnly={readOnly}
                                className="h-9 rounded-lg border border-input bg-background px-2 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-ring read-only:bg-muted/30 read-only:cursor-default"
                              />
                            </div>
                            <div className="flex flex-col gap-1.5">
                              <label className="text-xs text-muted-foreground">
                                H
                              </label>
                              <NumericInput
                                placeholder="H"
                                value={it.custom_dimension_h ?? ""}
                                allowDecimal
                                onValueChange={(v) => updateItem(it.id, { custom_dimension_h: v })}
                                readOnly={readOnly}
                                className="h-9 rounded-lg border border-input bg-background px-2 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-ring read-only:bg-muted/30 read-only:cursor-default"
                              />
                            </div>
                            <div className="flex flex-col gap-1.5">
                              <label
                                className="text-xs text-muted-foreground"
                                htmlFor={`item-seat-${it.id}`}
                              >
                                座高（cm）
                              </label>
                              <NumericInput
                                id={`item-seat-${it.id}`}
                                placeholder="cm"
                                value={it.seat_height_cm ?? ""}
                                allowDecimal
                                onValueChange={(v) => updateItem(it.id, { seat_height_cm: v })}
                                readOnly={readOnly}
                                className="h-9 rounded-lg border border-input bg-background px-2 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-ring read-only:bg-muted/30 read-only:cursor-default"
                              />
                            </div>
                          </div>
                          <div className="flex flex-col gap-1.5">
                            <label
                              className="text-xs text-muted-foreground"
                              htmlFor={`item-notes-${it.id}`}
                            >
                              客製化備註
                            </label>
                            <textarea
                              id={`item-notes-${it.id}`}
                              value={it.custom_notes}
                              onChange={(e) =>
                                updateItem(it.id, {
                                  custom_notes: e.target.value,
                                })
                              }
                              readOnly={readOnly}
                              placeholder={'客製品名稱：\n尺寸：\n材料：\n客製化說明：'}
                              className="min-h-[100px] rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring read-only:bg-muted/30 read-only:cursor-default"
                            />
                          </div>
                          <div className="flex flex-col gap-1.5">
                            <span className="text-xs text-muted-foreground">
                              圖片（用於列印）
                            </span>
                            <div className="flex items-center gap-3">
                              {it.image_url ? (
                                <div className="flex items-center gap-2">
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setLightbox({
                                        images: [{ url: it.image_url!, title: summary.title }],
                                        index: 0,
                                      })
                                    }
                                    className="relative h-12 w-12 shrink-0 cursor-zoom-in overflow-hidden rounded-md border border-border focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                    title="點擊放大"
                                    aria-label="放大檢視品項圖片"
                                  >
                                    <img
                                      src={it.image_url}
                                      alt="品項圖片預覽"
                                      className="h-full w-full object-cover"
                                    />
                                    <span className="pointer-events-none absolute bottom-0.5 right-0.5 rounded bg-black/60 p-0.5 text-white">
                                      <ZoomIn className="h-3 w-3" />
                                    </span>
                                  </button>
                                  {!readOnly ? (
                                    <Button
                                      type="button"
                                      variant="outline"
                                      className="h-8 px-2 text-xs"
                                      onClick={() => clearItemImage(it.id)}
                                    >
                                      移除圖片
                                    </Button>
                                  ) : null}
                                </div>
                              ) : (
                                <span className="text-xs text-muted-foreground">
                                  尚未上傳圖片
                                </span>
                              )}
                              {!readOnly ? (
                                <label className="inline-flex items-center gap-1.5">
                                  <input
                                    type="file"
                                    accept="image/jpeg,image/png,image/webp"
                                    className="hidden"
                                    onChange={(e) => {
                                      const file = e.target.files?.[0];
                                      if (file) {
                                        void handleItemImageUpload(it.id, file);
                                      }
                                      e.target.value = "";
                                    }}
                                  />
                                  <Button
                                    type="button"
                                    variant="outline"
                                    className="h-8 px-2 text-xs"
                                    disabled={uploadingImageItemId === it.id}
                                    onClick={(e) => {
                                      const input = (e.currentTarget
                                        .previousSibling as HTMLInputElement | null);
                                      if (input) {
                                        input.click();
                                      }
                                    }}
                                  >
                                    {uploadingImageItemId === it.id ? (
                                      <>
                                        <Loader2 className="mr-1 h-3 w-3 animate-spin" />
                                        上傳中…
                                      </>
                                    ) : (
                                      <>
                                        <ImageIcon className="mr-1 h-3 w-3" />
                                        上傳圖片
                                      </>
                                    )}
                                  </Button>
                                </label>
                              ) : null}
                            </div>
                          </div>
                        </>
                      ) : (
                        <>
                          {(it.kind === "case" || it.kind === "processing") && (
                            <div
                              className={
                                readOnly
                                  ? "grid grid-cols-1 gap-3"
                                  : "grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,9rem)_minmax(0,1fr)]"
                              }
                            >
                              {!readOnly && (
                                <div className="flex flex-col gap-1.5">
                                  <label
                                    className="text-xs text-muted-foreground"
                                    htmlFor={`item-case-cat-${it.id}`}
                                  >
                                    類別
                                  </label>
                                  <select
                                    id={`item-case-cat-${it.id}`}
                                    value={casePickerCategory[it.id] ?? ""}
                                    onChange={(e) => {
                                      const next = e.target.value;
                                      setCasePickerCategory((prev) => ({
                                        ...prev,
                                        [it.id]: next,
                                      }));
                                      // 換類別時先清空挑選（比照系列→規格），已帶入欄位保留
                                      if (it.custom_case_id) {
                                        updateItem(it.id, { custom_case_id: null });
                                      }
                                    }}
                                    className="h-9 rounded-lg border border-input bg-background px-3 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                                  >
                                    <option value="">全部類別</option>
                                    {casePickerCategories[it.kind].map((cat) => (
                                      <option key={cat} value={cat}>
                                        {cat}
                                      </option>
                                    ))}
                                  </select>
                                </div>
                              )}
                              <div className="flex flex-col gap-1.5">
                                <label
                                  className="text-xs text-muted-foreground"
                                  htmlFor={`item-case-${it.id}`}
                                >
                                  {it.kind === "case"
                                    ? "訂製案例（挑選後帶入，可再修改）"
                                    : "加工項目（挑選後帶入定價，可再修改）"}
                                </label>
                                {readOnly ? (
                                  <div className={viewFieldClass}>
                                    {(() => {
                                      const cc = customCases.find(
                                        (c) => c.id === it.custom_case_id
                                      );
                                      return cc ? caseOptionLabel(cc) : "—";
                                    })()}
                                  </div>
                                ) : (
                                  <select
                                    id={`item-case-${it.id}`}
                                    value={it.custom_case_id ?? ""}
                                    onChange={(e) => handleCaseSelect(it, e.target.value)}
                                    className="h-9 rounded-lg border border-input bg-background px-3 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                                  >
                                    <option value="">
                                      {it.kind === "case"
                                        ? "請選擇訂製案例"
                                        : "請選擇加工項目"}
                                    </option>
                                    {customCases
                                      .filter(
                                        (c) =>
                                          (it.kind === "case"
                                            ? c.kind === "custom"
                                            : c.kind === "processing") &&
                                          (!casePickerCategory[it.id] ||
                                            c.category?.trim() ===
                                              casePickerCategory[it.id])
                                      )
                                      .map((c) => (
                                        <option key={c.id} value={c.id}>
                                          {caseOptionLabel(c)}
                                        </option>
                                      ))}
                                  </select>
                                )}
                              </div>
                            </div>
                          )}
                          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                            {/* 加工項目挑選後已自動帶入類別（handleCaseSelect），不再重複顯示類別欄 */}
                            {it.kind !== "processing" && (
                              <div className="flex flex-col gap-1.5">
                                <label className="text-xs text-muted-foreground">
                                  類別
                                </label>
                                {readOnly ? (
                                  <div className={viewFieldClass}>
                                    {it.custom_category?.trim()
                                      ? it.custom_category
                                      : "—"}
                                  </div>
                                ) : it.kind === "custom" ? (
                                  <select
                                    value={it.custom_category ?? ""}
                                    onChange={(e) =>
                                      updateItem(it.id, {
                                        custom_category: e.target.value || null,
                                      })
                                    }
                                    className="h-9 rounded-lg border border-input bg-background px-3 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                                  >
                                    <option value="">請選擇類別</option>
                                    {/* 舊資料若有不在清單內的類別（如「架」），保留為選項避免被清掉 */}
                                    {[
                                      ...new Set([
                                        ...itemCategorySuggestions.custom,
                                        ...(it.custom_category?.trim()
                                          ? [it.custom_category.trim()]
                                          : []),
                                      ]),
                                    ].map((opt) => (
                                      <option key={opt} value={opt}>
                                        {opt}
                                      </option>
                                    ))}
                                  </select>
                                ) : (
                                  <>
                                    <input
                                      type="text"
                                      list={`item-category-list-${it.id}`}
                                      value={it.custom_category ?? ""}
                                      onChange={(e) =>
                                        updateItem(it.id, {
                                          custom_category: e.target.value || null,
                                        })
                                      }
                                      placeholder="選擇或輸入分類"
                                      autoComplete="off"
                                      className="h-9 rounded-lg border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                                    />
                                    <datalist id={`item-category-list-${it.id}`}>
                                      {itemCategorySuggestions[it.kind].map((opt) => (
                                        <option key={opt} value={opt} />
                                      ))}
                                    </datalist>
                                  </>
                                )}
                              </div>
                            )}
                            <div
                              className={
                                it.kind === "processing"
                                  ? "flex flex-col gap-1.5 sm:col-span-2"
                                  : "flex flex-col gap-1.5"
                              }
                            >
                              <label className="text-xs text-muted-foreground">
                                品名 *
                              </label>
                              <input
                                type="text"
                                value={it.custom_name ?? ""}
                                onChange={(e) =>
                                  updateItem(it.id, {
                                    custom_name: e.target.value,
                                  })
                                }
                                readOnly={readOnly}
                                className="h-9 rounded-lg border border-input bg-background px-3 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring read-only:bg-muted/30 read-only:cursor-default"
                                required={!readOnly}
                              />
                            </div>
                            <div className="flex flex-col gap-1.5">
                              <label className="text-xs text-muted-foreground">
                                W / D / H
                              </label>
                              <div className="grid grid-cols-3 gap-1.5">
                                <NumericInput
                                  placeholder="W"
                                  value={it.custom_dimension_w ?? ""}
                                  allowDecimal
                                  onValueChange={(v) => updateItem(it.id, { custom_dimension_w: v })}
                                  readOnly={readOnly}
                                  className="h-9 rounded-lg border border-input bg-background px-2 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-ring read-only:bg-muted/30 read-only:cursor-default"
                                />
                                <NumericInput
                                  placeholder="D"
                                  value={it.custom_dimension_d ?? ""}
                                  allowDecimal
                                  onValueChange={(v) => updateItem(it.id, { custom_dimension_d: v })}
                                  readOnly={readOnly}
                                  className="h-9 rounded-lg border border-input bg-background px-2 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-ring read-only:bg-muted/30 read-only:cursor-default"
                                />
                                <NumericInput
                                  placeholder="H"
                                  value={it.custom_dimension_h ?? ""}
                                  allowDecimal
                                  onValueChange={(v) => updateItem(it.id, { custom_dimension_h: v })}
                                  readOnly={readOnly}
                                  className="h-9 rounded-lg border border-input bg-background px-2 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-ring read-only:bg-muted/30 read-only:cursor-default"
                                />
                              </div>
                            </div>
                          </div>
                          <div className="flex flex-col gap-1.5 sm:max-w-[12rem]">
                            <label className="text-xs text-muted-foreground">
                              座高（cm）
                            </label>
                            <NumericInput
                              placeholder="cm"
                              value={it.seat_height_cm ?? ""}
                              allowDecimal
                              onValueChange={(v) => updateItem(it.id, { seat_height_cm: v })}
                              readOnly={readOnly}
                              className="h-9 rounded-lg border border-input bg-background px-2 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-ring read-only:bg-muted/30 read-only:cursor-default"
                            />
                          </div>
                          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4 mt-1.5 lg:items-end">
                            <div className="flex flex-col gap-1.5">
                              <label
                                className="text-xs text-muted-foreground"
                                htmlFor={`item-wood-custom-${it.id}`}
                              >
                                木種
                              </label>
                              <WoodTypeComboboxInput
                                id={`item-wood-custom-${it.id}`}
                                value={it.wood_type ?? ""}
                                readOnly={readOnly}
                                onChange={(v) =>
                                  updateItem(it.id, {
                                    wood_type: v.trim() || null,
                                  })
                                }
                              />
                            </div>
                            <div className="flex flex-col gap-1.5">
                              <label className="text-xs text-muted-foreground">
                                數量
                              </label>
                              <NumericInput
                                min={1}
                                value={it.quantity}
                                // 清空時 state 保留 1（欄位維持空白直到失焦），避免數量 0 在儲存時被當無效品項略過
                                onValueChange={(v) =>
                                  updateItem(it.id, { quantity: Math.max(1, v ?? 1) })
                                }
                                readOnly={readOnly}
                              />
                            </div>
                            <div className="flex flex-col gap-1.5">
                              <label
                                className="text-xs text-muted-foreground"
                                htmlFor={`item-list-price-custom-${it.id}`}
                              >
                                牌價
                              </label>
                              <NumericInput
                                id={`item-list-price-custom-${it.id}`}
                                min={0}
                                value={Number(it.unit_price)}
                                onValueChange={(v) => updateItem(it.id, { unit_price: v ?? 0 })}
                                readOnly={readOnly}
                              />
                            </div>
                            <div className="flex flex-col gap-1.5">
                              <label
                                className="text-xs text-muted-foreground"
                                htmlFor={`item-channel-price-custom-${it.id}`}
                              >
                                通路價格 / 折扣價格
                              </label>
                              <NumericInput
                                id={`item-channel-price-custom-${it.id}`}
                                min={0}
                                value={Number(it.channel_unit_price) || null}
                                onValueChange={(v) =>
                                  updateItem(it.id, {
                                    channel_unit_price: v != null && v > 0 ? v : null,
                                  })
                                }
                                placeholder="選填"
                                readOnly={readOnly}
                              />
                            </div>
                          </div>
                          <div className="flex flex-col gap-1.5">
                            <label className="text-xs text-muted-foreground">
                              詳細描述 / 備註
                            </label>
                            <textarea
                              value={it.custom_description ?? ""}
                              onChange={(e) =>
                                updateItem(it.id, {
                                  custom_description: e.target.value,
                                })
                              }
                              readOnly={readOnly}
                              placeholder={'客製品名稱：\n尺寸：\n材料：\n客製化說明：'}
                              className="min-h-[100px] rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring read-only:bg-muted/30 read-only:cursor-default"
                            />
                          </div>
                          <div className="flex flex-col gap-1.5">
                            <span className="text-xs text-muted-foreground">
                              圖片（用於列印）
                            </span>
                            <div className="flex items-center gap-3">
                              {it.image_url ? (
                                <div className="flex items-center gap-2">
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setLightbox({
                                        images: [{ url: it.image_url!, title: summary.title }],
                                        index: 0,
                                      })
                                    }
                                    className="relative h-12 w-12 shrink-0 cursor-zoom-in overflow-hidden rounded-md border border-border focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                    title="點擊放大"
                                    aria-label="放大檢視品項圖片"
                                  >
                                    <img
                                      src={it.image_url}
                                      alt="品項圖片預覽"
                                      className="h-full w-full object-cover"
                                    />
                                    <span className="pointer-events-none absolute bottom-0.5 right-0.5 rounded bg-black/60 p-0.5 text-white">
                                      <ZoomIn className="h-3 w-3" />
                                    </span>
                                  </button>
                                  {!readOnly ? (
                                    <Button
                                      type="button"
                                      variant="outline"
                                      className="h-8 px-2 text-xs"
                                      onClick={() => clearItemImage(it.id)}
                                    >
                                      移除圖片
                                    </Button>
                                  ) : null}
                                </div>
                              ) : (
                                <span className="text-xs text-muted-foreground">
                                  尚未上傳圖片
                                </span>
                              )}
                              {!readOnly ? (
                                <label className="inline-flex items-center gap-1.5">
                                  <input
                                    type="file"
                                    accept="image/jpeg,image/png,image/webp"
                                    className="hidden"
                                    onChange={(e) => {
                                      const file = e.target.files?.[0];
                                      if (file) {
                                        void handleItemImageUpload(it.id, file);
                                      }
                                      e.target.value = "";
                                    }}
                                  />
                                  <Button
                                    type="button"
                                    variant="outline"
                                    className="h-8 px-2 text-xs"
                                    disabled={uploadingImageItemId === it.id}
                                    onClick={(e) => {
                                      const input = (e.currentTarget
                                        .previousSibling as HTMLInputElement | null);
                                      if (input) {
                                        input.click();
                                      }
                                    }}
                                  >
                                    {uploadingImageItemId === it.id ? (
                                      <>
                                        <Loader2 className="mr-1 h-3 w-3 animate-spin" />
                                        上傳中…
                                      </>
                                    ) : (
                                      <>
                                        <ImageIcon className="mr-1 h-3 w-3" />
                                        上傳圖片
                                      </>
                                    )}
                                  </Button>
                                </label>
                              ) : null}
                            </div>
                          </div>
                        </>
                      )}
                      <div className="grid grid-cols-1 gap-3 border-t border-border pt-3 sm:grid-cols-2">
                        <div className="flex flex-col gap-1.5">
                          <label
                            className="text-xs text-muted-foreground"
                            htmlFor={`item-stage-${it.id}`}
                          >
                            工序
                          </label>
                          {readOnly ? (
                            <div className={viewFieldClass}>
                              {it.work_order_stage ?? DEFAULT_WORK_ORDER_STAGE}
                            </div>
                          ) : (
                            <select
                              id={`item-stage-${it.id}`}
                              value={it.work_order_stage ?? DEFAULT_WORK_ORDER_STAGE}
                              onChange={(e) =>
                                updateItem(it.id, {
                                  work_order_stage: e.target.value as WorkOrderStage,
                                })
                              }
                              className="h-9 rounded-lg border border-input bg-background px-3 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                            >
                              {WORK_ORDER_STAGES.map((s) => (
                                <option key={s} value={s}>
                                  {s}
                                </option>
                              ))}
                            </select>
                          )}
                        </div>
                        <div className="flex flex-col gap-1.5">
                          <label
                            className="text-xs text-muted-foreground"
                            htmlFor={`item-assignee-${it.id}`}
                          >
                            負責人
                          </label>
                          {readOnly ? (
                            <div className={viewFieldClass}>
                              {it.work_order_assignee_id
                                ? employees.find((e) => e.id === it.work_order_assignee_id)
                                    ?.name ?? "—"
                                : "未指派"}
                            </div>
                          ) : (
                            <select
                              id={`item-assignee-${it.id}`}
                              value={it.work_order_assignee_id ?? ""}
                              onChange={(e) =>
                                updateItem(it.id, {
                                  work_order_assignee_id: e.target.value || null,
                                })
                              }
                              className="h-9 rounded-lg border border-input bg-background px-3 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                            >
                              <option value="">未指派</option>
                              {employees.map((emp) => (
                                <option key={emp.id} value={emp.id}>
                                  {emp.name}
                                </option>
                              ))}
                            </select>
                          )}
                        </div>
                      </div>
                      <p className="text-xs text-muted-foreground text-right">
                        小計：{" "}
                        <span className="font-semibold text-foreground">
                          {itemSubtotals[idx].toLocaleString()}
                        </span>
                      </p>
                    </div>
                  );
                  })}
                </div>
              </section>

              <section className="flex flex-col gap-3 border-t border-border pt-3">
                <div className="flex items-center justify-between">
                  <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                    金額摘要
                  </p>
                  <p className="text-[11px] text-muted-foreground">單位：NTD</p>
                </div>

                <div className="grid gap-3 rounded-xl border border-border/60 bg-muted/20 p-3 sm:grid-cols-3">
                  <div className="rounded-lg border border-border/40 bg-background px-3 py-2.5">
                    <p className="text-[11px] text-muted-foreground">品項總計</p>
                    <p className="mt-1 text-right text-lg font-semibold tabular-nums text-foreground">
                      {totalAmount.toLocaleString()}
                    </p>
                  </div>
                  <div className="rounded-lg border border-border/40 bg-background px-3 py-2.5">
                    <p className="text-[11px] text-muted-foreground">應收總額（含運費總額）</p>
                    <p className="mt-1 text-right text-lg font-semibold tabular-nums text-foreground">
                      {grandTotal.toLocaleString()}
                    </p>
                  </div>
                  <div className="rounded-lg border border-emerald-200 bg-emerald-50/50 px-3 py-2.5">
                    <p className="text-[11px] text-emerald-700">尾款金額</p>
                    <p className="mt-1 text-right text-lg font-semibold tabular-nums text-emerald-700">
                      {Math.max(
                        grandTotal - (Number(deposit) || 0),
                        0
                      ).toLocaleString()}
                    </p>
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-3 rounded-xl border border-border/60 bg-background/60 p-3 sm:grid-cols-3 lg:items-end lg:gap-x-3">
                  <div className="flex flex-col gap-1.5 min-w-0">
                    <span className="text-xs text-muted-foreground">折扣前金額（品項總計）</span>
                    <div className="flex h-9 items-center justify-end rounded-lg border border-dashed border-border bg-muted/40 px-3 text-sm tabular-nums text-muted-foreground">
                      {totalAmount.toLocaleString()}
                    </div>
                  </div>

                  <label className="flex flex-col gap-1.5 min-w-0">
                    <span className="text-xs text-muted-foreground">折扣 %（輸入 10 = 打 9 折）</span>
                    {readOnly ? (
                      <div className={`${viewFieldClass} tabular-nums`}>
                        {(() => {
                          const after = Number(discountTotal);
                          if (
                            totalAmount > 0 &&
                            Number.isFinite(after) &&
                            after > 0 &&
                            after < totalAmount
                          ) {
                            return `${Math.round((1 - after / totalAmount) * 1000) / 10}%`;
                          }
                          return "—";
                        })()}
                      </div>
                    ) : (
                      <div className="flex items-center gap-1.5">
                        <NumericInput
                          max={100}
                          step="0.5"
                          value={discountPct}
                          allowDecimal
                          onValueChange={(v) => handleDiscountPctChange(toNumericText(v))}
                          className="h-9 w-full max-w-full rounded-lg border border-input bg-background px-3 text-sm tabular-nums text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                          placeholder="0"
                        />
                        <span className="shrink-0 text-xs text-muted-foreground">%</span>
                      </div>
                    )}
                  </label>

                  <label className="flex flex-col gap-1.5 min-w-0">
                    <span className="text-xs text-muted-foreground">折扣後總金額</span>
                    {readOnly ? (
                      <div className={`${viewFieldClass} tabular-nums`}>
                        {discountTotal !== "" && discountTotal != null
                          ? Number(discountTotal).toLocaleString()
                          : totalAmount > 0
                            ? totalAmount.toLocaleString()
                            : "0"}
                      </div>
                    ) : (
                      <NumericInput
                        value={discountTotal}
                        keepZero
                        onValueChange={(v) => {
                          setDiscountLocked(true);
                          setDiscountPct("");
                          setDiscountTotal(toNumericText(v));
                        }}
                        className="h-9 w-full max-w-full rounded-lg border border-input bg-background px-3 text-sm tabular-nums text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                        placeholder={totalAmount > 0 ? String(totalAmount) : "0"}
                      />
                    )}
                  </label>

                  <div className="flex flex-wrap items-center gap-x-6 gap-y-2 border-t border-border/60 pt-2.5 sm:col-span-3">
                    <label className="flex cursor-pointer items-center gap-2 text-sm text-foreground">
                      <input
                        type="checkbox"
                        checked={taxExtra}
                        disabled={readOnly}
                        onChange={(e) => setTaxExtra(e.target.checked)}
                        className="h-4 w-4 rounded border-border text-primary focus:ring-ring/30"
                      />
                      稅金外加 5%
                      {taxExtra && (
                        <span className="text-xs tabular-nums text-muted-foreground">
                          （營業稅 +{taxExtraAmount.toLocaleString()}）
                        </span>
                      )}
                    </label>
                    <label className="flex cursor-pointer items-center gap-2 text-sm text-foreground">
                      <input
                        type="checkbox"
                        checked={quoteIncludesTax}
                        disabled={readOnly}
                        onChange={(e) => setQuoteIncludesTax(e.target.checked)}
                        className="h-4 w-4 rounded border-border text-primary focus:ring-ring/30"
                      />
                      報價含營業稅
                      <span className="text-xs text-muted-foreground">
                        （報價單備註顯示）
                      </span>
                    </label>
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-3 rounded-xl border border-border/60 bg-background/60 p-3 sm:grid-cols-2 lg:grid-cols-[minmax(0,7.5rem)_minmax(0,1fr)_minmax(0,11rem)] lg:items-end lg:gap-x-3">
                  <label className="flex flex-col gap-1.5 min-w-0 max-w-[7.5rem]">
                    <span className="text-xs text-muted-foreground">運費</span>
                    {readOnly ? (
                      <div className={`${viewFieldClass} tabular-nums`}>
                        {(Number(shippingFee) || 0).toLocaleString()}
                      </div>
                    ) : (
                      <NumericInput
                        id="order-shipping-fee"
                        min={0}
                        value={Number(shippingFee)}
                        onValueChange={(v) => setShippingFee(v == null ? "" : String(v))}
                        className="w-full max-w-full tabular-nums"
                      />
                    )}
                  </label>

                  <div className="flex flex-col gap-1.5 min-w-0">
                    <span className="text-xs text-muted-foreground">訂金比例</span>
                    {readOnly ? (
                      <div className={viewFieldClass}>
                        {depositPercent === "" || depositPercent == null
                          ? "自訂"
                          : `${depositPercent}%`}
                      </div>
                    ) : (
                      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-2">
                        <select
                          value={depositPercent}
                          onChange={(e) => setDepositPercent(e.target.value)}
                          className="h-9 w-full min-w-0 shrink-0 rounded-lg border border-input bg-background px-3 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring sm:w-[7.25rem]"
                          aria-label="訂金比例"
                        >
                          <option value="">自訂</option>
                          {DEPOSIT_PERCENT_OPTIONS.map((p) => (
                            <option key={p} value={p}>
                              {p}%
                            </option>
                          ))}
                        </select>
                        <div className="flex flex-1 flex-wrap items-center justify-end gap-2 sm:justify-end">
                          <span className="text-xs text-muted-foreground tabular-nums">
                            訂金試算
                            {trialDepositAmount != null ? (
                              <>
                                {" "}
                                <span className="font-semibold text-foreground">
                                  {trialDepositAmount.toLocaleString()}
                                </span>
                              </>
                            ) : (
                              <span className="text-muted-foreground/80"> —</span>
                            )}
                          </span>
                          <Button
                            type="button"
                            variant="outline"
                            className="h-8 shrink-0 px-2.5 text-xs"
                            disabled={trialDepositAmount == null}
                            onClick={() => {
                              if (trialDepositAmount != null) {
                                setDeposit(String(trialDepositAmount));
                              }
                            }}
                          >
                            帶入訂金
                          </Button>
                        </div>
                      </div>
                    )}
                  </div>

                  <label className="flex flex-col gap-1.5 min-w-0">
                    <span className="text-xs text-muted-foreground leading-snug">
                      預收訂金（計算訂金不含運費）
                    </span>
                    {readOnly ? (
                      <div className={`${viewFieldClass} tabular-nums`}>
                        {(Number(deposit) || 0).toLocaleString()}
                      </div>
                    ) : (
                      <NumericInput
                        id="order-deposit"
                        min={0}
                        value={Number(deposit)}
                        onValueChange={(v) => setDeposit(v == null ? "" : String(v))}
                        className="w-full max-w-full tabular-nums"
                      />
                    )}
                  </label>
                </div>
              </section>
            </div>
            </div>

            <div className="sticky bottom-0 z-20 shrink-0 border-t border-sidebar-border bg-sidebar px-4 py-4 shadow-[0_-8px_24px_rgba(0,0,0,0.12)] sm:px-5">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:gap-8">
                  <div>
                    <p className="text-[11px] font-medium uppercase tracking-[0.12em] text-sidebar-foreground/55">
                      應收總額（NTD）
                    </p>
                    <p className="mt-0.5 font-[family-name:var(--font-manrope)] text-2xl font-semibold tabular-nums tracking-tight text-sidebar-foreground">
                      {grandTotal.toLocaleString()}
                    </p>
                  </div>
                  <div>
                    <p className="text-[11px] font-medium uppercase tracking-[0.12em] text-sidebar-foreground/55">
                      應收訂金金額
                    </p>
                    <p className="mt-0.5 font-[family-name:var(--font-manrope)] text-2xl font-semibold tabular-nums tracking-tight text-sidebar-foreground">
                      {(Number(deposit) || 0).toLocaleString()}
                    </p>
                  </div>
                </div>
                <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:items-center sm:justify-end sm:gap-3">
                  <Dialog.Close asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      disabled={saving}
                      className="h-11 rounded-lg text-sidebar-foreground/85 hover:bg-sidebar-foreground/10 hover:text-sidebar-foreground"
                    >
                      {readOnly ? "關閉" : "取消"}
                    </Button>
                  </Dialog.Close>
                  {!readOnly ? (
                    <Button
                      type="submit"
                      disabled={saving}
                      className="h-12 min-w-[10rem] rounded-lg border-0 bg-sidebar-primary font-semibold text-sidebar-primary-foreground shadow-sm hover:bg-sidebar-primary/90 focus-visible:ring-2 focus-visible:ring-sidebar-primary/40"
                    >
                      {saving ? "儲存中…" : "儲存訂單"}
                    </Button>
                  ) : null}
                </div>
              </div>
            </div>
          </form>
          <ImageLightbox
            images={lightbox?.images ?? []}
            index={lightbox?.index ?? null}
            onIndexChange={(index) =>
              setLightbox((prev) => (prev && index != null ? { ...prev, index } : null))
            }
          />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export { OrderFormDialog };
