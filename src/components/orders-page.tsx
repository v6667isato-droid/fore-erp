"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { supabase } from "@/lib/supabase";
import {
  isOrderStatusLockedForManualEdit,
  normalizeWorkOrderStage,
  syncWorkOrdersToOrderStatus,
} from "@/lib/work-order-stages";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  OrderOverviewCard,
  fetchOrderOverviewById,
  type OverviewOrder,
} from "@/components/orders-overview-page";
import { ViewCustomerDialog } from "@/components/crm/view-customer-dialog";
import { CustomerIntakeDialog } from "@/components/crm/customer-intake-dialog";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import type { CustomerRow } from "@/types/crm";
import { Search, Plus, Printer, Pencil, Trash2, ArrowUp, ArrowDown, ArrowUpDown, ChevronRight, ChevronDown, Receipt, FileText, FileCheck, Hammer, PackageCheck, Archive, Undo2, History, Sparkles } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { OrderFormDialog } from "@/components/orders/order-form-dialog";
import {
  SalesInvoiceDialog,
  type SalesInvoiceOrderContext,
} from "@/components/accounting/sales-invoice-dialog";
import { fetchOrderInvoiceCounts } from "@/lib/sales-invoice";
import { fetchDeliveryReceiptCounts } from "@/lib/delivery-receipt-client";
import { appendArmHeight, armHeightCm } from "@/lib/product-arm-height";
import { OrderInvoicesDialog } from "@/components/orders/order-invoices-dialog";
import { OrderReturnDialog } from "@/components/orders/order-return-dialog";
import { OrderAuditTrailDialog } from "@/components/order-audit-trail";
import type {
  OrderRow,
  CustomerOption,
  VariantOption,
  OrderItemInput,
  OrderDraft,
  OrderStatus,
  PaymentStatus,
} from "@/components/orders/types";
import {
  mapCustomerViewRow,
  CUSTOMER_VIEW_SELECT,
  isOrderAdminReadOnly,
  orderStatusSortIndex,
  paymentStatusSortIndex,
  statusStyles,
  paymentStatusStyles,
  manualOrderStatusOptions,
  PAYMENT_STATUS_OPTIONS,
  PRODUCTION_STATUSES,
  COMPLETED_OPEN_STATUSES,
  isPaymentUnsettled,
} from "@/components/orders/order-helpers";

function StatusBadge({ status }: { status: OrderStatus }) {
  return (
    <Badge variant="outline" className={statusStyles[status] ?? ""}>
      {status}
    </Badge>
  );
}

type StatusFilterValue =
  | OrderStatus
  | "已結案"
  | "生產中訂單"
  | "完成未結案";

const STATUS_FILTER_OPTIONS: StatusFilterValue[] = [
  "報價中",
  "生產中訂單",
  "完成未結案",
  "已結案",
];

/** 狀態卡片的圖示與固定提示（樣式對齊總覽三卡；「完成未結案」的待收尾款於執行時計算） */
const STATUS_FILTER_CARD_META: Partial<
  Record<StatusFilterValue, { icon: typeof FileText; hint: string | null }>
> = {
  報價中: { icon: FileText, hint: null },
  生產中訂單: { icon: Hammer, hint: "已收訂金 → 完工前" },
  完成未結案: { icon: PackageCheck, hint: null },
  已結案: { icon: Archive, hint: null },
};

/** 可自列表發起退貨的狀態（出貨後；已退貨可再開啟檢視／刪除紀錄） */
const RETURNABLE_STATUSES: OrderStatus[] = ["已完工", "已出貨", "結案", "已退貨"];

type OrderSortKey =
  | "customer_name"
  | "shipping_contact_name"
  | "order_date"
  | "expected_delivery_date"
  | "status"
  | "payment_status"
  | "deposit_amount"
  | "total_amount";

/** 手機卡片的排序選單（與電腦版表頭同一組排序鍵） */
const ORDER_SORT_OPTIONS: { key: OrderSortKey; label: string }[] = [
  { key: "order_date", label: "下單日" },
  { key: "expected_delivery_date", label: "交期" },
  { key: "customer_name", label: "客戶" },
  { key: "status", label: "訂單狀態" },
  { key: "payment_status", label: "付款" },
  { key: "deposit_amount", label: "訂金" },
  { key: "total_amount", label: "總金額" },
];

/** 訂單狀態是否符合狀態篩選（表格列與客戶下拉共用同一套判斷；「已退貨」歸入已結案卡） */
function matchesStatusFilter(status: OrderStatus, filter: StatusFilterValue): boolean {
  if (filter === "已結案") return status === "結案" || status === "已退貨";
  if (filter === "生產中訂單") return PRODUCTION_STATUSES.includes(status);
  if (filter === "完成未結案") return COMPLETED_OPEN_STATUSES.includes(status);
  return status === filter;
}

/** 搜尋字串正規化：小寫並去除空白、連字號與括號，讓「0912-345-678」與「0912345678」互相搜得到 */
function normalizeSearchText(value: string): string {
  return value.toLowerCase().replace(/[ \t\u3000\-()（）]/g, "");
}

/** 多個欄位串成一段搜尋用文字（換行分隔避免跨欄位誤配） */
function joinSearchText(values: unknown[]): string {
  return values
    .filter((v) => v != null && String(v).trim() !== "")
    .map((v) => normalizeSearchText(String(v)))
    .join("\n");
}

/** 總覽三卡點擊 → /?page=orders&ordersStatus=<key>；集合定義與卡片計數共用 order-helpers */
const ORDERS_STATUS_PARAM_TO_FILTER: Record<string, StatusFilterValue> = {
  quote: "報價中",
  production: "生產中訂單",
  completed_open: "完成未結案",
};

export function OrdersPage({
  isAdmin = false,
  canIssueInvoice = false,
  canEditClosedOrders = false,
  canViewAuditTrail = false,
  initialOpenOrderId,
}: {
  isAdmin?: boolean;
  /** 開立發票僅限 admin（isAdmin 含 manager，權限較寬） */
  canIssueInvoice?: boolean;
  /** 修改「結案」訂單僅限 admin（已退貨、刪除仍一律鎖定） */
  canEditClosedOrders?: boolean;
  /** 訂單修改紀錄僅限 admin（audit_logs RLS 僅 admin 可讀） */
  canViewAuditTrail?: boolean;
  /** 若提供，會在載入後自動開啟該筆訂單的編輯窗格 */
  initialOpenOrderId?: string;
} = {}) {
  const [orders, setOrders] = useState<OrderRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [customerFilter, setCustomerFilter] = useState("");
  const searchParams = useSearchParams();
  const ordersStatusParam = searchParams.get("ordersStatus");
  const lifecycleFilter = ordersStatusParam
    ? ORDERS_STATUS_PARAM_TO_FILTER[ordersStatusParam]
    : undefined;
  const [statusFilter, setStatusFilter] = useState<StatusFilterValue>(
    lifecycleFilter ?? "生產中訂單"
  );

  // 總覽卡片點擊時頁面可能已掛載，參數變更需同步 filter
  useEffect(() => {
    if (lifecycleFilter) setStatusFilter(lifecycleFilter);
  }, [lifecycleFilter]);
  const [customers, setCustomers] = useState<CustomerOption[]>([]);
  /** 客戶 id → 主檔所有欄位串成的搜尋文字（訂單搜尋可比對客戶全部資料） */
  const [customerSearchText, setCustomerSearchText] = useState<Map<string, string>>(
    () => new Map()
  );
  const [variants, setVariants] = useState<VariantOption[]>([]);
  const [editingOrder, setEditingOrder] = useState<OrderRow | null>(null);
  const [editingItems, setEditingItems] = useState<OrderItemInput[] | undefined>(
    undefined
  );
  const [formOpen, setFormOpen] = useState(false);
  /** 貼上建立客戶／訂單 */
  const [intakeOpen, setIntakeOpen] = useState(false);
  /** 貼上建立後帶入新訂單表單的內容 */
  const [orderDraft, setOrderDraft] = useState<OrderDraft | null>(null);
  const [deleteConfirmOrder, setDeleteConfirmOrder] = useState<OrderRow | null>(null);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const [overviewById, setOverviewById] = useState<
    Record<string, OverviewOrder | null | "loading">
  >({});
  const [viewCustomer, setViewCustomer] = useState<CustomerRow | null>(null);
  // 開立發票：目標訂單與各訂單已開張數（僅 canIssueInvoice＝admin 載入）
  const [invoiceOrder, setInvoiceOrder] = useState<SalesInvoiceOrderContext | null>(null);
  /** 檢視訂單既有發票（已開過票的訂單按發票鈕先看列表） */
  const [invoiceListOrder, setInvoiceListOrder] = useState<SalesInvoiceOrderContext | null>(null);
  const [invoiceCounts, setInvoiceCounts] = useState<Record<string, number>>({});
  /** 各訂單已上傳的簽收單份數（列表小字顯示；讀取失敗就不顯示） */
  const [deliveryReceiptCounts, setDeliveryReceiptCounts] = useState<Record<string, number>>({});
  /** 退貨對話框（已完工／已出貨／結案後可操作；已退貨訂單可檢視、刪除紀錄） */
  const [returnOrder, setReturnOrder] = useState<OrderRow | null>(null);
  const [historyOrder, setHistoryOrder] = useState<OrderRow | null>(null);
  /** 地址條多選列印：勾選的訂單 id（一次列印多筆省 A4） */
  const [selectedPrintIds, setSelectedPrintIds] = useState<Set<string>>(
    () => new Set()
  );
  const hasAppliedInitialOpenRef = useRef(false);
  const lastInitialOpenOrderIdRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (!canIssueInvoice) return;
    void fetchOrderInvoiceCounts().then(setInvoiceCounts);
  }, [canIssueInvoice]);

  useEffect(() => {
    let cancelled = false;
    void fetchDeliveryReceiptCounts().then((res) => {
      if (cancelled) return;
      if (!res.ok) {
        console.warn("簽收單份數讀取失敗:", res.message);
        return;
      }
      setDeliveryReceiptCounts(Object.fromEntries(res.counts));
    });
    return () => {
      cancelled = true;
    };
  }, []);

  function handleDeliveryReceiptCountChange(orderId: string, count: number) {
    setDeliveryReceiptCounts((prev) => {
      if ((prev[orderId] ?? 0) === count) return prev;
      const next = { ...prev };
      if (count > 0) next[orderId] = count;
      else delete next[orderId];
      return next;
    });
  }

  function toggleOrderExpand(orderId: string) {
    const willExpand = !expandedIds.has(orderId);
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(orderId)) next.delete(orderId);
      else next.add(orderId);
      return next;
    });
    if (willExpand && overviewById[orderId] === undefined) {
      setOverviewById((prev) => ({ ...prev, [orderId]: "loading" }));
      void fetchOrderOverviewById(orderId).then((row) => {
        setOverviewById((prev) => ({ ...prev, [orderId]: row }));
      });
    }
  }

  async function fetchCustomers() {
    const { data: customerData, error: customerError } = await supabase
      .from("customers")
      .select("id, name, alias, company, brand_name, contact_person, phone, line_id, ig_account, delivery_address, has_elevator, tax_id, notes, source, channel_id, customer_type, created_at")
      .is("deleted_at", null)
      .order("created_at", { ascending: false });
    if (!customerError && customerData) {
      // 下拉名單：合作通路置頂，其餘依建立時間新→舊（查詢已按 created_at 排序）
      const rows = customerData as any[];
      const sortedRows = [
        ...rows.filter((c) => c.customer_type === "合作通路"),
        ...rows.filter((c) => c.customer_type !== "合作通路"),
      ];
      setCustomers(
        sortedRows.map((c) => ({
          id: String(c.id),
          name: String(c.name ?? ""),
          alias: c.alias != null ? String(c.alias) : null,
          company: c.company != null ? String(c.company) : null,
          contact_person: c.contact_person != null ? String(c.contact_person) : null,
          phone: c.phone != null ? String(c.phone) : null,
          delivery_address: c.delivery_address
            ? String(c.delivery_address)
            : null,
          has_elevator:
            c.has_elevator === true || c.has_elevator === false
              ? Boolean(c.has_elevator)
              : null,
          tax_id: c.tax_id != null ? String(c.tax_id) : null,
          channel_id: c.channel_id != null ? String(c.channel_id) : null,
        }))
      );
      setCustomerSearchText(
        new Map(
          rows.map((c) => [
            String(c.id),
            joinSearchText([
              c.name,
              c.alias,
              c.company,
              c.brand_name,
              c.contact_person,
              c.phone,
              c.tax_id,
              c.line_id,
              c.ig_account,
              c.delivery_address,
              c.notes,
              c.source,
              c.customer_type,
            ]),
          ])
        )
      );
    } else {
      setCustomers([]);
      setCustomerSearchText(new Map());
    }
  }

  useEffect(() => {
    async function bootstrap() {
      setLoading(true);
      await fetchCustomers();

      // 產品系列名稱／類別（用於規格庫先選系列 & 自動帶入 custom_category）
      // 含已軟刪除系列：舊訂單明細仍需顯示名稱，挑選清單靠 is_deleted 排除
      const { data: seriesData } = await supabase
        .from("product_series")
        .select("id, series_name, category, image_url, deleted_at")
        .order("id", { ascending: true });
      const seriesNameMap = new Map<string, string>();
      const seriesCategoryMap = new Map<string, string | null>();
      const seriesImageMap = new Map<string, string | null>();
      const deletedSeriesIds = new Set<string>();
      (seriesData ?? []).forEach((s: any) => {
        const name = s.series_name ?? "";
        const cat =
          typeof s.category === "string" && s.category.trim()
            ? String(s.category)
            : null;
        const id = String(s.id);
        seriesNameMap.set(id, String(name));
        seriesCategoryMap.set(id, cat);
        const img = s.image_url != null && String(s.image_url).trim() ? String(s.image_url).trim() : null;
        seriesImageMap.set(id, img);
        if (s.deleted_at != null) deletedSeriesIds.add(id);
      });

      // 產品規格選單（含 series_id；含已軟刪除規格，供舊訂單明細顯示）
      const { data: variantData } = await supabase
        .from("product_variants")
        .select(
          "id, series_id, product_code, wood_type, dimension_w, dimension_d, dimension_h, seat_height_cm, arm_height_cm, base_price, spec1, image_url, is_custom_order, deleted_at"
        )
        .order("product_code", { ascending: true });
      setVariants(
        ((variantData ?? []) as any[]).map((v) => {
          const w = v.dimension_w ?? "";
          const d = v.dimension_d ?? "";
          const h = v.dimension_h ?? "";
          const parts = [w, d, h].filter((x: unknown) => x !== "");
          let dim =
            parts.length === 0
              ? ""
              : `W:${parts[0]} x D:${parts[1] ?? "—"} x H:${parts[2] ?? "—"}`;
          const seatH =
            v.seat_height_cm != null ? Number(v.seat_height_cm) : NaN;
          if (Number.isFinite(seatH)) {
            dim =
              dim === ""
                ? `座高 ${seatH} cm`
                : `${dim} · 座高 ${seatH} cm`;
          }
          // 扶手高度未填寫者不進標籤
          dim = appendArmHeight(dim, v.arm_height_cm) ?? dim;
          const seriesId = String(v.series_id ?? "");
          const seriesName = seriesNameMap.get(seriesId) ?? "";
          const labelParts = [
            v.product_code ?? "",
            v.wood_type ?? "",
            v.spec1 ?? "",
            dim,
          ].filter((s: string) => s && s.trim());
          const variantImg =
            v.image_url != null && String(v.image_url).trim()
              ? String(v.image_url).trim()
              : null;
          return {
            id: String(v.id),
            series_id: seriesId,
            series_name: seriesName,
            series_category: seriesCategoryMap.get(seriesId) ?? null,
            series_image_url: variantImg ?? seriesImageMap.get(seriesId) ?? null,
            product_code: v.product_code ?? null,
            label: labelParts.join(" / "),
            base_price:
              v.base_price !== undefined && v.base_price !== null
                ? Number(v.base_price)
                : null,
            is_custom_order: v.is_custom_order === true,
            spec1: v.spec1 ?? null,
            wood_type: v.wood_type ?? null,
            dimension_w: v.dimension_w != null ? Number(v.dimension_w) : null,
            dimension_d: v.dimension_d != null ? Number(v.dimension_d) : null,
            dimension_h: v.dimension_h != null ? Number(v.dimension_h) : null,
            seat_height_cm:
              v.seat_height_cm != null ? Number(v.seat_height_cm) : null,
            arm_height_cm: armHeightCm(v.arm_height_cm),
            is_deleted: v.deleted_at != null || deletedSeriesIds.has(seriesId),
          };
        })
      );

      await fetchOrders();
      setLoading(false);
    }

    async function fetchOrders() {
      const { data, error } = await supabase
        .from("orders")
        .select(
          "id, order_number, order_date, expected_delivery_date, status, payment_status, total_amount, deposit_amount, shipping_fee, shipping_address, shipping_contact_name, shipping_contact_phone, shipping_has_elevator, invoice_title, invoice_tax_id, internal_notes, explanation_image_url, external_po_number, tax_extra, tax_extra_amount, quote_includes_tax, address_label_printed_at, customer_id, customers(name, alias)"
        )
        .is("deleted_at", null)
        .order("order_date", { ascending: false });

      if (error) {
        console.error("訂單讀取失敗:", error);
        toast.error("訂單讀取失敗");
        setOrders([]);
        return;
      }
      const rows = (data ?? []) as any[];
      setOrders(
        rows.map((row) => ({
          id: String(row.id),
          order_number: String(row.order_number ?? ""),
          order_date: row.order_date ?? null,
          expected_delivery_date: row.expected_delivery_date ?? null,
          total_amount: Number(row.total_amount ?? 0),
          status: (row.status as OrderStatus) ?? "報價中",
          payment_status:
            (row.payment_status as PaymentStatus) ?? "未付款",
          deposit_amount: Number(row.deposit_amount ?? 0),
          shipping_fee: Number(row.shipping_fee ?? 0),
          customer_id: row.customer_id ? String(row.customer_id) : null,
          customer_name:
            (row.customers && row.customers.name) ||
            (Array.isArray(row.customers) && row.customers[0]?.name) ||
            "",
          customer_alias:
            (row.customers && row.customers.alias) ||
            (Array.isArray(row.customers) && row.customers[0]?.alias) ||
            null,
          shipping_address: row.shipping_address ?? null,
          shipping_contact_name: row.shipping_contact_name ?? null,
          shipping_contact_phone: row.shipping_contact_phone ?? null,
          shipping_has_elevator:
            row.shipping_has_elevator === true || row.shipping_has_elevator === false
              ? Boolean(row.shipping_has_elevator)
              : null,
          invoice_title: row.invoice_title ?? null,
          invoice_tax_id: row.invoice_tax_id ?? null,
          internal_notes: row.internal_notes ?? null,
          explanation_image_url: row.explanation_image_url ?? null,
          external_po_number: row.external_po_number ?? null,
          tax_extra: Boolean(row.tax_extra),
          tax_extra_amount: Number(row.tax_extra_amount ?? 0),
          quote_includes_tax: Boolean(row.quote_includes_tax),
          address_label_printed_at: row.address_label_printed_at ?? null,
        }))
      );
    }

    bootstrap();
  }, []);

  // 深連結訂單 id 變更時允許再次自動開啟編輯窗
  useEffect(() => {
    if (initialOpenOrderId !== lastInitialOpenOrderIdRef.current) {
      hasAppliedInitialOpenRef.current = false;
      lastInitialOpenOrderIdRef.current = initialOpenOrderId;
    }
  }, [initialOpenOrderId]);

  // 若外部有指定要打開的訂單（例如從生產管理點過來），在首次載入完訂單列表後自動開啟編輯窗格
  useEffect(() => {
    if (!initialOpenOrderId) return;
    if (hasAppliedInitialOpenRef.current) return;
    if (!orders.length) return;
    const target = orders.find((o) => o.id === initialOpenOrderId);
    if (!target) return;
    hasAppliedInitialOpenRef.current = true;
    handleEdit(target);
  }, [initialOpenOrderId, orders]);

  async function reloadOrders() {
    const { data, error } = await supabase
      .from("orders")
      .select(
        "id, order_number, order_date, expected_delivery_date, status, payment_status, total_amount, deposit_amount, shipping_fee, shipping_address, shipping_contact_name, shipping_contact_phone, shipping_has_elevator, invoice_title, invoice_tax_id, internal_notes, explanation_image_url, external_po_number, tax_extra, tax_extra_amount, quote_includes_tax, address_label_printed_at, customer_id, customers(name, alias)"
      )
      .is("deleted_at", null)
      .order("order_date", { ascending: false });

    if (error) {
      console.error("訂單讀取失敗:", error);
      toast.error("訂單讀取失敗");
      setOrders([]);
      return;
    }
    const rows = (data ?? []) as any[];
    setOrders(
      rows.map((row) => ({
        id: String(row.id),
        order_number: String(row.order_number ?? ""),
        order_date: row.order_date ?? null,
        expected_delivery_date: row.expected_delivery_date ?? null,
        total_amount: Number(row.total_amount ?? 0),
        status: (row.status as OrderStatus) ?? "報價中",
        payment_status:
          (row.payment_status as PaymentStatus) ?? "未付款",
        deposit_amount: Number(row.deposit_amount ?? 0),
        shipping_fee: Number(row.shipping_fee ?? 0),
        customer_id: row.customer_id ? String(row.customer_id) : null,
        customer_name:
          (row.customers && row.customers.name) ||
          (Array.isArray(row.customers) && row.customers[0]?.name) ||
          "",
          customer_alias:
            (row.customers && row.customers.alias) ||
            (Array.isArray(row.customers) && row.customers[0]?.alias) ||
            null,
        shipping_address: row.shipping_address ?? null,
        shipping_contact_name: row.shipping_contact_name ?? null,
        shipping_contact_phone: row.shipping_contact_phone ?? null,
        shipping_has_elevator:
          row.shipping_has_elevator === true || row.shipping_has_elevator === false
            ? Boolean(row.shipping_has_elevator)
            : null,
        invoice_title: row.invoice_title ?? null,
        invoice_tax_id: row.invoice_tax_id ?? null,
        internal_notes: row.internal_notes ?? null,
        explanation_image_url: row.explanation_image_url ?? null,
        external_po_number: row.external_po_number ?? null,
        tax_extra: Boolean(row.tax_extra),
        tax_extra_amount: Number(row.tax_extra_amount ?? 0),
        quote_includes_tax: Boolean(row.quote_includes_tax),
        address_label_printed_at: row.address_label_printed_at ?? null,
      }))
    );
  }

  const [monthFilter, setMonthFilter] = useState<string>("");

  const availableMonths = useMemo(() => {
    const set = new Set<string>();
    orders.forEach((o) => {
      if (!o.order_date) return;
      const ym = o.order_date.slice(0, 7);
      if (ym) set.add(ym);
    });
    return Array.from(set).sort().reverse();
  }, [orders]);

  /** 下拉選單：僅列出在目前狀態篩選下有訂單的客戶（含通路，通路置頂並標示 [通路]）；名稱優先取主檔 */
  const customerFilterOptions = useMemo(() => {
    const byId = new Map<string, { name: string; channelId: string | null }>();
    customers.forEach((c) => {
      const ch = c.channel_id != null && String(c.channel_id).trim() ? String(c.channel_id) : null;
      byId.set(c.id, { name: c.name, channelId: ch });
    });
    orders.forEach((o) => {
      if (o.customer_id && !byId.has(o.customer_id)) {
        byId.set(o.customer_id, {
          name: o.customer_name?.trim() || "—",
          channelId: null,
        });
      }
    });
    const visibleIds = new Set<string>();
    orders.forEach((o) => {
      if (o.customer_id && matchesStatusFilter(o.status, statusFilter)) {
        visibleIds.add(o.customer_id);
      }
    });
    return Array.from(byId.entries())
      .filter(([id]) => visibleIds.has(id))
      .map(([id, { name, channelId }]) => {
        const isChannel = channelId != null;
        return {
          id,
          name,
          isChannel,
          label: isChannel ? `[通路] ${name}` : name,
        };
      })
      .sort((a, b) => {
        if (a.isChannel !== b.isChannel) return a.isChannel ? -1 : 1;
        return a.name.localeCompare(b.name, "zh-Hant", { numeric: true });
      });
  }, [customers, orders, statusFilter]);

  // 切換狀態篩選後，若原本選的客戶已不在清單中則清空，避免停在看不見的選項
  useEffect(() => {
    if (
      customerFilter &&
      !customerFilterOptions.some((c) => c.id === customerFilter)
    ) {
      setCustomerFilter("");
    }
  }, [customerFilter, customerFilterOptions]);

  /** 每筆訂單的搜尋文字：訂單編號＋訂單上的收件／發票資料＋客戶主檔所有欄位 */
  const orderSearchText = useMemo(() => {
    const map = new Map<string, string>();
    orders.forEach((o) => {
      map.set(
        o.id,
        joinSearchText([
          o.order_number,
          o.external_po_number,
          o.customer_name,
          o.customer_alias,
          o.shipping_contact_name,
          o.shipping_contact_phone,
          o.shipping_address,
          o.invoice_title,
          o.invoice_tax_id,
          o.customer_id ? customerSearchText.get(o.customer_id) : null,
        ])
      );
    });
    return map;
  }, [orders, customerSearchText]);

  /** 搜尋＋客戶＋月份先過濾（不含狀態）；狀態卡片計數與表格列共用，卡片數字＝點下去看到的筆數 */
  const preStatusFiltered = useMemo(() => {
    const q = normalizeSearchText(search.trim());
    return orders.filter((o) => {
      const matchSearch = !q || (orderSearchText.get(o.id) ?? "").includes(q);
      const matchCustomer =
        !customerFilter || o.customer_id === customerFilter;
      const matchMonth =
        !monthFilter || !o.order_date
          ? !monthFilter
          : o.order_date.slice(0, 7) === monthFilter;
      return matchSearch && matchCustomer && matchMonth;
    });
  }, [orders, orderSearchText, search, customerFilter, monthFilter]);

  const filtered = useMemo(
    () => preStatusFiltered.filter((o) => matchesStatusFilter(o.status, statusFilter)),
    [preStatusFiltered, statusFilter]
  );

  // 篩選變更時把已看不見的勾選剔除，避免印到畫面外的訂單
  useEffect(() => {
    setSelectedPrintIds((prev) => {
      if (prev.size === 0) return prev;
      const visible = new Set(filtered.map((o) => o.id));
      const next = new Set([...prev].filter((id) => visible.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [filtered]);

  function togglePrintSelect(orderId: string) {
    setSelectedPrintIds((prev) => {
      const next = new Set(prev);
      if (next.has(orderId)) next.delete(orderId);
      else next.add(orderId);
      return next;
    });
  }

  const statusCards = useMemo(() => {
    return STATUS_FILTER_OPTIONS.map((f) => {
      const subset = preStatusFiltered.filter((o) =>
        matchesStatusFilter(o.status, f)
      );
      let sub = STATUS_FILTER_CARD_META[f]?.hint ?? null;
      let subWarning = false;
      if (f === "完成未結案") {
        const unpaid = subset.filter((o) =>
          isPaymentUnsettled(o.payment_status)
        ).length;
        if (unpaid > 0) {
          sub = `${unpaid} 筆待收尾款`;
          subWarning = true;
        }
      }
      return { key: f, count: subset.length, sub, subWarning };
    });
  }, [preStatusFiltered]);

  const filteredTotalAmount = useMemo(
    () => filtered.reduce((sum, o) => sum + (o.total_amount || 0), 0),
    [filtered]
  );

  const allFilteredSelected =
    filtered.length > 0 && filtered.every((o) => selectedPrintIds.has(o.id));

  /** 全選／取消全選目前篩選結果（地址條列印） */
  function toggleSelectAllFiltered(checked: boolean) {
    setSelectedPrintIds(checked ? new Set(filtered.map((o) => o.id)) : new Set());
  }

  const [orderSort, setOrderSort] = useState<{ key: OrderSortKey; dir: "asc" | "desc" }>({
    key: "order_date",
    dir: "desc",
  });
  const sortKey = orderSort.key;
  const sortDir = orderSort.dir;

  const sortedOrders = useMemo(() => {
    const list = [...filtered];
    list.sort((a, b) => {
      if (sortKey === "status") {
        const ar = orderStatusSortIndex(a.status);
        const br = orderStatusSortIndex(b.status);
        if (ar !== br) return sortDir === "asc" ? ar - br : br - ar;
        const ap = paymentStatusSortIndex(a.payment_status);
        const bp = paymentStatusSortIndex(b.payment_status);
        if (ap !== bp) return sortDir === "asc" ? ap - bp : bp - ap;
        const ad = a.order_date ?? "";
        const bd = b.order_date ?? "";
        return bd.localeCompare(ad);
      }
      if (sortKey === "payment_status") {
        const ap = paymentStatusSortIndex(a.payment_status);
        const bp = paymentStatusSortIndex(b.payment_status);
        if (ap !== bp) return sortDir === "asc" ? ap - bp : bp - ap;
        const ar = orderStatusSortIndex(a.status);
        const br = orderStatusSortIndex(b.status);
        if (ar !== br) return sortDir === "asc" ? ar - br : br - ar;
        const ad = a.order_date ?? "";
        const bd = b.order_date ?? "";
        return bd.localeCompare(ad);
      }
      const av = a[sortKey];
      const bv = b[sortKey];
      if (av == null && bv == null) return 0;
      if (av == null) return sortDir === "asc" ? -1 : 1;
      if (bv == null) return sortDir === "asc" ? 1 : -1;
      if (typeof av === "number" && typeof bv === "number") {
        return sortDir === "asc" ? av - bv : bv - av;
      }
      const as = String(av);
      const bs = String(bv);
      const cmp = as.localeCompare(bs, "zh-Hant");
      return sortDir === "asc" ? cmp : -cmp;
    });
    return list;
  }, [filtered, sortKey, sortDir]);

  function toggleOrderSort(key: OrderSortKey) {
    setOrderSort((prev) =>
      prev.key === key
        ? { ...prev, dir: prev.dir === "asc" ? "desc" : "asc" }
        : { key, dir: "asc" }
    );
  }

  function OrderSortHeader({ label, sortKey: colKey }: { label: string; sortKey: OrderSortKey }) {
    const active = sortKey === colKey;
    return (
      <span className="inline-flex items-center gap-1">
        {label}
        {active ? (
          sortDir === "asc" ? (
            <ArrowUp className="h-3.5 w-3.5 shrink-0" />
          ) : (
            <ArrowDown className="h-3.5 w-3.5 shrink-0" />
          )
        ) : (
          <ArrowUpDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        )}
      </span>
    );
  }

  /** 勾選多筆後一次開啟地址條列印（依目前列表排序，同一張 A4 連續排版） */
  function openSelectedAddressLabels() {
    const ids = sortedOrders
      .filter((o) => selectedPrintIds.has(o.id))
      .map((o) => o.id);
    if (!ids.length) {
      toast.info("請先勾選要列印地址條的訂單");
      return;
    }
    const path = `/print/address-label/${ids.map(encodeURIComponent).join(",")}`;
    const url = `${typeof window !== "undefined" ? window.location.origin : ""}${path}`;
    window.open(url, "_blank", "noopener,noreferrer");
  }

  async function openCustomerOverview(order: OrderRow) {
    const customerId = order.customer_id?.trim();
    if (!customerId) {
      toast.error("此訂單無綁定客戶");
      return;
    }
    const { data, error } = await supabase
      .from("customers")
      .select(CUSTOMER_VIEW_SELECT)
      .eq("id", customerId)
      .maybeSingle();
    if (error || !data) {
      toast.error(error?.message || "找不到客戶資料");
      return;
    }
    setViewCustomer(mapCustomerViewRow(data as Record<string, unknown>));
  }

  async function handleEdit(order: OrderRow) {
    const itemSelectBase = `
        id,
        variant_id,
        custom_case_id,
        quantity,
        unit_price,
        custom_notes,
        custom_category,
        custom_name,
        custom_description,
        custom_dimension_w,
        custom_dimension_d,
        custom_dimension_h,
        image_url,
        wood_type,
        seat_height_cm,
        work_orders (
          stage,
          assignee_id,
          planned_end_date
        ),
        product_variants (
          series_id,
          base_price,
          dimension_w,
          dimension_d,
          dimension_h,
          seat_height_cm
        ),
        custom_cases (
          kind
        )
      `;
    const itemSelectWithChannel = itemSelectBase.replace(
      "unit_price,",
      "unit_price, channel_unit_price,",
    );
    let data: unknown[] | null = null;
    let error: { message?: string } | null = null;
    const withChannel = await supabase
      .from("order_items")
      .select(itemSelectWithChannel)
      .eq("order_id", order.id)
      .order("line_order", { ascending: true })
      .order("id", { ascending: true });
    data = withChannel.data;
    error = withChannel.error;
    if (error && /column .* does not exist/i.test(error.message ?? "")) {
      const retry = await supabase
        .from("order_items")
        .select(itemSelectBase)
        .eq("order_id", order.id)
        .order("line_order", { ascending: true })
        .order("id", { ascending: true });
      data = retry.data;
      error = retry.error;
    }
    if (error) {
      toast.error(error.message || "讀取訂單明細失敗");
      return;
    }
    const items: OrderItemInput[] = ((data ?? []) as any[]).map((d, idx) => {
      const isCustom = !d.variant_id;
      const pv = d.product_variants as
        | {
            series_id?: string | null;
            base_price?: number | null;
            dimension_w?: number | null;
            dimension_d?: number | null;
            dimension_h?: number | null;
            seat_height_cm?: number | null;
          }
        | null
        | undefined;

      // 若為規格品，且 custom_dimension_* 尚未有值，從 product_variants 尺寸回填一次，讓舊訂單也能顯示尺寸
      const dimW =
        d.custom_dimension_w !== undefined && d.custom_dimension_w !== null
          ? Number(d.custom_dimension_w)
          : pv?.dimension_w !== undefined && pv.dimension_w !== null
          ? Number(pv.dimension_w)
          : null;
      const dimD =
        d.custom_dimension_d !== undefined && d.custom_dimension_d !== null
          ? Number(d.custom_dimension_d)
          : pv?.dimension_d !== undefined && pv.dimension_d !== null
          ? Number(pv.dimension_d)
          : null;
      const dimH =
        d.custom_dimension_h !== undefined && d.custom_dimension_h !== null
          ? Number(d.custom_dimension_h)
          : pv?.dimension_h !== undefined && pv.dimension_h !== null
          ? Number(pv.dimension_h)
          : null;

      const seatH =
        d.seat_height_cm !== undefined && d.seat_height_cm !== null
          ? Number(d.seat_height_cm)
          : pv?.seat_height_cm !== undefined && pv.seat_height_cm !== null
          ? Number(pv.seat_height_cm)
          : null;

      const woRaw = d.work_orders as
        | { stage?: string; assignee_id?: string | null; planned_end_date?: string | null }
        | { stage?: string; assignee_id?: string | null; planned_end_date?: string | null }[]
        | null
        | undefined;
      const wo = Array.isArray(woRaw) ? woRaw[0] : woRaw;

      return {
        id: d.id ? String(d.id) : `item-${idx}`,
        variant_id: d.variant_id ? String(d.variant_id) : "",
        // 從關聯的 product_variants 帶回系列，讓「系列」下拉在編輯時能維持原本選擇
        series_id:
          pv && pv.series_id != null
            ? String(pv.series_id)
            : undefined,
        quantity: Number(d.quantity ?? 1),
        // 牌價快照：以 order_items.unit_price 為準（下單當下凍結）；僅舊資料（NULL）才回退規格庫現價
        unit_price:
          d.unit_price != null && Number.isFinite(Number(d.unit_price))
            ? Number(d.unit_price)
            : d.variant_id && pv?.base_price != null && Number.isFinite(Number(pv.base_price))
            ? Number(pv.base_price)
            : 0,
        // 通路價快照（規格品自動帶入後可能被手動改過；客製品項為手填），原值帶回表單
        channel_unit_price:
          d.channel_unit_price != null && Number.isFinite(Number(d.channel_unit_price))
            ? Number(d.channel_unit_price)
            : null,
        isNewLine: false,
        custom_notes: d.custom_notes ?? "",
        // 有 custom_case_id 時依來源 custom_cases.kind 還原品項類型（case=訂製案例／processing=加工項目）
        kind: !isCustom
          ? "variant"
          : d.custom_case_id
          ? ((Array.isArray(d.custom_cases) ? d.custom_cases[0] : d.custom_cases)
              ?.kind === "processing"
              ? "processing"
              : "case")
          : "custom",
        custom_case_id: d.custom_case_id ? String(d.custom_case_id) : null,
        custom_category: d.custom_category ?? null,
        custom_name: d.custom_name ?? null,
        custom_description: d.custom_description ?? null,
        custom_dimension_w: dimW,
        custom_dimension_d: dimD,
        custom_dimension_h: dimH,
        seat_height_cm: seatH,
        image_url: d.image_url ?? null,
        wood_type: d.wood_type != null && String(d.wood_type).trim() !== "" ? String(d.wood_type) : null,
        work_order_stage: normalizeWorkOrderStage(wo?.stage),
        work_order_assignee_id:
          wo?.assignee_id != null && String(wo.assignee_id).trim()
            ? String(wo.assignee_id)
            : null,
        work_order_planned_end_date:
          wo?.planned_end_date != null && String(wo.planned_end_date).trim()
            ? String(wo.planned_end_date).slice(0, 10)
            : null,
      };
    });
    setEditingOrder(order);
    setEditingItems(items);
    setFormOpen(true);
  }

  function requestDelete(order: OrderRow) {
    if (isOrderAdminReadOnly(order)) {
      toast.error("已結案／已退貨之訂單無法刪除");
      return;
    }
    setDeleteConfirmOrder(order);
  }

  async function performDeleteOrder() {
    if (!deleteConfirmOrder) return;
    const order = deleteConfirmOrder;
    setDeleteConfirmOrder(null);
    if (isOrderAdminReadOnly(order)) {
      toast.error("已結案／已退貨之訂單無法刪除");
      return;
    }
    const { error } = await supabase
      .from("orders")
      .update({ deleted_at: new Date().toISOString() })
      .eq("id", order.id);
    if (error) {
      toast.error(error.message || "刪除訂單失敗");
      return;
    }
    toast.success("已刪除訂單");
    reloadOrders();
  }

  async function updateOrderInline(
    id: string,
    patch: Partial<Pick<OrderRow, "status" | "payment_status" | "deposit_amount" | "expected_delivery_date">>
  ) {
    const row = orders.find((o) => o.id === id);
    if (row && isOrderAdminReadOnly(row, canEditClosedOrders)) {
      toast.error("已結案／已退貨之訂單無法變更");
      return;
    }
    if (
      patch.status != null &&
      row &&
      isOrderStatusLockedForManualEdit(row.status)
    ) {
      toast.error("請至生產管理調整工單工序；訂單為生產中／暫停時無法手動改訂單狀態");
      return;
    }
    const payload: any = {};
    if (patch.status) payload.status = patch.status;
    if (patch.payment_status) payload.payment_status = patch.payment_status;
    if (patch.deposit_amount !== undefined) {
      payload.deposit_amount = patch.deposit_amount;
    }
    if (patch.expected_delivery_date !== undefined) {
      payload.expected_delivery_date = patch.expected_delivery_date;
    }
    if (Object.keys(payload).length === 0) return;
    const { error } = await supabase.from("orders").update(payload).eq("id", id);
    if (error) {
      toast.error(error.message || "更新訂單狀態失敗");
      return;
    }
    if (patch.status) {
      const sync = await syncWorkOrdersToOrderStatus(supabase, id, patch.status);
      if (!sync.ok) {
        toast.error(sync.error || "訂單已更新，但工單工序同步失敗");
      }
    }
    setOrders((prev) =>
      prev.map((o) =>
        o.id === id ? { ...o, ...patch } : o
      )
    );
  }

  /* 以下欄位控制項與操作鈕由電腦版表格與手機卡片共用；
     stopPropagation 是為了不觸發表格列點擊開啟編輯 */
  function renderDeliveryControl(order: OrderRow, readOnly: boolean, className?: string) {
    if (readOnly) {
      return (
        <span className="text-muted-foreground tabular-nums">
          {order.expected_delivery_date
            ? order.expected_delivery_date.replace(/-/g, "/")
            : "—"}
        </span>
      );
    }
    return (
      <input
        type="date"
        value={order.expected_delivery_date ?? ""}
        onChange={(e) => {
          e.stopPropagation();
          updateOrderInline(order.id, {
            expected_delivery_date: e.target.value || null,
          });
        }}
        onClick={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        className={cn(
          "h-7 w-full rounded-md border border-input bg-background px-1 text-xs text-foreground tabular-nums focus:outline-none focus:ring-2 focus:ring-ring",
          className
        )}
        aria-label="預計交貨日"
      />
    );
  }

  /** full：手機卡片撐滿欄寬並加高，方便點選 */
  function renderStatusControl(order: OrderRow, readOnly: boolean, full = false) {
    if (readOnly || isOrderStatusLockedForManualEdit(order.status)) {
      return <StatusBadge status={order.status} />;
    }
    return (
      <div
        className={cn(
          "items-center rounded-md border px-1 py-0.5 text-xs",
          full ? "flex h-8 w-full" : "inline-flex",
          statusStyles[order.status]
        )}
        onClick={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <select
          value={order.status}
          onChange={(e) => {
            e.stopPropagation();
            updateOrderInline(order.id, {
              status: e.target.value as OrderStatus,
            });
          }}
          onClick={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
          aria-label="訂單狀態"
          className={cn(
            "bg-transparent border-none focus:outline-none focus:ring-0 text-inherit",
            full && "w-full"
          )}
        >
          {manualOrderStatusOptions(order.status).map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
      </div>
    );
  }

  function renderPaymentControl(order: OrderRow, readOnly: boolean, full = false) {
    if (readOnly) {
      return (
        <Badge
          variant="outline"
          className={paymentStatusStyles[order.payment_status] ?? ""}
        >
          {order.payment_status}
        </Badge>
      );
    }
    return (
      <div
        className={cn(
          "items-center rounded-md border px-1 py-0.5 text-xs",
          full ? "flex h-8 w-full" : "inline-flex",
          paymentStatusStyles[order.payment_status]
        )}
        onClick={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <select
          value={order.payment_status}
          onChange={(e) => {
            e.stopPropagation();
            updateOrderInline(order.id, {
              payment_status: e.target.value as PaymentStatus,
            });
          }}
          onClick={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
          aria-label="付款狀態"
          className={cn(
            "bg-transparent border-none focus:outline-none focus:ring-0 text-inherit",
            full && "w-full"
          )}
        >
          {PAYMENT_STATUS_OPTIONS.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
      </div>
    );
  }

  function openOrderPrintPath(path: string) {
    const url = `${typeof window !== "undefined" ? window.location.origin : ""}${path}`;
    window.open(url, "_blank", "noopener,noreferrer");
  }

  /** 列印／地址條／發票／退貨／紀錄／編輯／刪除；touch＝手機卡片用較大的按鈕 */
  function renderOrderActions(
    order: OrderRow,
    { readOnly, deleteLocked, touch = false }: { readOnly: boolean; deleteLocked: boolean; touch?: boolean }
  ) {
    const btn = touch ? "h-8 w-8" : "h-6 w-6";
    const icon = touch ? "h-4 w-4" : "h-3 w-3";
    const invoiceCount = invoiceCounts[order.id] ?? 0;
    return (
      <>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={cn(btn, "text-muted-foreground hover:text-foreground")}
          title={order.status === "報價中" ? "報價列印" : "訂單列印"}
          aria-label={order.status === "報價中" ? "報價列印" : "訂單列印"}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            const id = encodeURIComponent(order.id);
            openOrderPrintPath(
              order.status === "報價中" ? `/print/quotation/${id}` : `/print/order/${id}`
            );
          }}
        >
          <Printer className={icon} />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={cn(
            btn,
            order.address_label_printed_at
              ? "text-emerald-600 hover:text-emerald-700 dark:text-emerald-400"
              : "text-muted-foreground hover:text-foreground"
          )}
          title={
            order.address_label_printed_at
              ? `地址條（已於 ${new Date(order.address_label_printed_at).toLocaleString("zh-TW", { hour12: false })} 列印）`
              : "地址條"
          }
          aria-label="地址條"
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            openOrderPrintPath(`/print/address-label/${encodeURIComponent(order.id)}`);
          }}
        >
          <span className={cn("leading-none", touch ? "text-xs" : "text-[10px]")}>標</span>
        </Button>
        {canIssueInvoice && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className={cn(
              btn,
              invoiceCount > 0
                ? "text-emerald-600 hover:text-emerald-700 dark:text-emerald-400"
                : "text-muted-foreground hover:text-foreground"
            )}
            title={
              invoiceCount > 0
                ? `檢視發票（此訂單已開 ${invoiceCount} 張）`
                : "開立發票"
            }
            aria-label={invoiceCount > 0 ? "檢視發票" : "開立發票"}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              const ctx = {
                id: order.id,
                order_number: order.order_number,
                customer_id: order.customer_id,
              };
              if (invoiceCount > 0) setInvoiceListOrder(ctx);
              else setInvoiceOrder(ctx);
            }}
          >
            <Receipt className={icon} />
          </Button>
        )}
        {isAdmin && RETURNABLE_STATUSES.includes(order.status) && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className={cn(
              btn,
              order.status === "已退貨"
                ? "text-rose-600 hover:text-rose-700 dark:text-rose-400"
                : "text-muted-foreground hover:text-foreground"
            )}
            title={order.status === "已退貨" ? "退貨紀錄" : "退貨"}
            aria-label={order.status === "已退貨" ? "退貨紀錄" : "退貨"}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setReturnOrder(order);
            }}
          >
            <Undo2 className={icon} />
          </Button>
        )}
        {canViewAuditTrail && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className={cn(btn, "text-muted-foreground hover:text-foreground")}
            title="修改紀錄"
            aria-label="修改紀錄"
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setHistoryOrder(order);
            }}
          >
            <History className={icon} />
          </Button>
        )}
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={cn(btn, "text-muted-foreground hover:text-foreground")}
          title={readOnly ? "檢視" : "編輯"}
          aria-label={readOnly ? "檢視" : "編輯"}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            handleEdit(order);
          }}
        >
          <Pencil className={icon} />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={cn(btn, "text-muted-foreground hover:text-destructive disabled:opacity-40")}
          title={deleteLocked ? "已結案/已退貨無法刪除" : "刪除"}
          aria-label="刪除"
          disabled={deleteLocked}
          onClick={(e) => { e.preventDefault(); e.stopPropagation(); requestDelete(order); }}
        >
          <Trash2 className={icon} />
        </Button>
      </>
    );
  }

  /** 展開後的訂單內容（電腦表格與手機卡片共用） */
  function renderOrderOverview(orderId: string) {
    const overview = overviewById[orderId];
    if (overview === undefined || overview === "loading") {
      return (
        <p className="py-6 text-center text-sm text-muted-foreground">
          載入訂單內容中…
        </p>
      );
    }
    if (!overview) {
      return (
        <p className="py-6 text-center text-sm text-muted-foreground">
          無法載入訂單內容
        </p>
      );
    }
    return (
      <OrderOverviewCard
        order={overview}
        variant="dialog"
        detailLevel="full"
        showEditButton={false}
      />
    );
  }

  function renderCustomerCell(order: OrderRow) {
    const receiptCount = deliveryReceiptCounts[order.id] ?? 0;
    return (
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-1">
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            void openCustomerOverview(order);
          }}
          className="text-left font-medium text-primary underline-offset-4 hover:underline focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2 rounded"
          title="客戶總覽"
        >
          {order.customer_name || "—"}
          {order.customer_alias && order.customer_alias.trim() && (
            <span className="ml-1 text-xs text-muted-foreground">
              ({order.customer_alias})
            </span>
          )}
        </button>
        {order.shipping_contact_name?.trim() ? (
          <span className="text-xs text-muted-foreground">
            ／{order.shipping_contact_name.trim()}
          </span>
        ) : null}
        {order.external_po_number?.trim() || receiptCount > 0 ? (
          <span className="flex basis-full flex-wrap gap-x-2 text-[11px] text-muted-foreground">
            {order.external_po_number?.trim() ? (
              <span className="font-mono tabular-nums" title="通路訂貨單號">
                通路單號 {order.external_po_number.trim()}
              </span>
            ) : null}
            {receiptCount > 0 ? (
              <span className="inline-flex items-center gap-0.5" title="已上傳的簽收單">
                <FileCheck className="h-3 w-3" aria-hidden />
                簽收單 {receiptCount}
              </span>
            ) : null}
          </span>
        ) : null}
      </div>
    );
  }

  if (loading) {
    return (
      <div className="flex flex-col gap-4">
        <div className="rounded-xl border border-border bg-card p-8 text-center text-muted-foreground">
          載入訂單中…
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {statusCards.map((s) => {
          const meta = STATUS_FILTER_CARD_META[s.key];
          const Icon = meta?.icon ?? FileText;
          const active = statusFilter === s.key;
          return (
            <button
              key={s.key}
              type="button"
              onClick={() => setStatusFilter(s.key)}
              aria-pressed={active}
              title={`篩選：${s.key}`}
              className={`flex items-center gap-2.5 rounded-lg border px-3 py-2 text-left transition-colors ${
                active
                  ? "border-primary bg-accent/30"
                  : "border-border bg-card hover:border-primary/40 hover:bg-accent/20"
              }`}
            >
              <div
                className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-md ${
                  active ? "bg-primary" : "bg-secondary"
                }`}
              >
                <Icon
                  className={`h-3.5 w-3.5 ${
                    active ? "text-primary-foreground" : "text-primary"
                  }`}
                />
              </div>
              <div className="min-w-0">
                <p className="text-[10px] uppercase tracking-wider text-muted-foreground">
                  {s.key}
                </p>
                <p className="text-base font-semibold leading-tight text-foreground">
                  {s.count}
                  <span className="ml-0.5 text-xs font-normal text-muted-foreground">件</span>
                </p>
                {s.sub && (
                  <p
                    className={`text-[9px] leading-snug break-words ${
                      s.subWarning
                        ? "font-medium text-accent-warn"
                        : "text-muted-foreground/90"
                    }`}
                  >
                    {s.sub}
                  </p>
                )}
              </div>
            </button>
          );
        })}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card px-3 py-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-full sm:w-64">
            <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <input
              type="text"
              placeholder="搜尋訂單編號或任一客戶資料..."
              title="可搜尋訂單編號，以及客戶名稱、別名、公司抬頭、品牌、聯絡人、電話、統編、LINE、IG、地址、備註、來源、客戶種類"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="h-8 w-full rounded-lg border border-input bg-background pl-9 pr-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
            />
          </div>
          <div className="flex items-center gap-2">
            <span className="text-xs text-muted-foreground whitespace-nowrap">客戶</span>
            <select
              value={customerFilter}
              onChange={(e) => setCustomerFilter(e.target.value)}
              className="h-8 min-w-[10rem] max-w-[min(100vw-2rem,18rem)] rounded-lg border border-input bg-background px-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
              aria-label="依客戶篩選"
            >
              <option value="">全部客戶</option>
              {customerFilterOptions.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.label}
                </option>
              ))}
            </select>
          </div>
          {isAdmin && (
            <div className="flex items-center gap-2">
              <span className="text-xs text-muted-foreground">月份</span>
              <select
                value={monthFilter}
                onChange={(e) => setMonthFilter(e.target.value)}
                className="h-8 rounded-md border border-input bg-background px-2 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
              >
                <option value="">全部月份</option>
                {availableMonths.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {selectedPrintIds.size > 0 && (
            <Button
              type="button"
              variant="outline"
              className="h-8 px-3 text-xs"
              onClick={openSelectedAddressLabels}
              aria-label={`列印已勾選 ${selectedPrintIds.size} 筆訂單的地址條`}
            >
              <Printer className="h-3.5 w-3.5 mr-1" />
              地址條 ({selectedPrintIds.size})
            </Button>
          )}
          {isAdmin && (
            <>
              <span className="text-xs text-foreground whitespace-nowrap">
                篩選結果總金額：
                <span className="font-semibold ml-1">
                  {filteredTotalAmount.toLocaleString()}
                </span>
              </span>
              <Link
                href="/print/shipping-marks"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center justify-center gap-1 h-8 px-3 text-xs font-medium rounded-md border border-input bg-background hover:bg-accent hover:text-accent-foreground whitespace-nowrap"
                aria-label="開啟物流警示標列印（新分頁）"
              >
                <Printer className="h-3.5 w-3.5 shrink-0" />
                物流警示標
              </Link>
            </>
          )}
          <Button
            type="button"
            variant="outline"
            className="h-8 px-3 text-xs"
            onClick={() => setIntakeOpen(true)}
            aria-label="貼上客戶資料建立客戶／訂單"
          >
            <Sparkles className="h-3.5 w-3.5 mr-1" />
            貼上建立
          </Button>
          <Button
            type="button"
            className="h-8 px-3 text-xs"
            onClick={() => {
              setEditingOrder(null);
              setEditingItems(undefined);
              setOrderDraft(null);
              setFormOpen(true);
            }}
          >
            <Plus className="h-4 w-4 mr-1" />
            新增訂單
          </Button>
        </div>
      </div>

      {/* 手機／平板／小筆電（xl 以下，含側欄後放不下表格）：卡片清單，不需左右滑動 */}
      <div className="flex flex-col gap-2 xl:hidden">
        <div className="flex flex-wrap items-center gap-2">
          <label className="inline-flex h-8 items-center gap-1.5 rounded-md border border-input bg-background px-2 text-xs text-foreground">
            <input
              type="checkbox"
              className="h-3.5 w-3.5"
              checked={allFilteredSelected}
              onChange={(e) => toggleSelectAllFiltered(e.target.checked)}
            />
            全選（地址條）
          </label>
          <select
            value={sortKey}
            onChange={(e) =>
              setOrderSort({ key: e.target.value as OrderSortKey, dir: "asc" })
            }
            aria-label="排序欄位"
            className="h-8 rounded-md border border-input bg-background px-2 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
          >
            {ORDER_SORT_OPTIONS.map((opt) => (
              <option key={opt.key} value={opt.key}>
                排序：{opt.label}
              </option>
            ))}
          </select>
          <Button
            type="button"
            variant="outline"
            className="h-8 gap-1 px-2 text-xs"
            onClick={() =>
              setOrderSort((prev) => ({
                ...prev,
                dir: prev.dir === "asc" ? "desc" : "asc",
              }))
            }
            aria-label={sortDir === "asc" ? "目前升冪，切換為降冪" : "目前降冪，切換為升冪"}
          >
            {sortDir === "asc" ? (
              <ArrowUp className="h-3.5 w-3.5" />
            ) : (
              <ArrowDown className="h-3.5 w-3.5" />
            )}
            {sortDir === "asc" ? "升冪" : "降冪"}
          </Button>
        </div>
        {filtered.length === 0 ? (
          <div className="rounded-xl border border-border bg-card p-8 text-center text-sm text-muted-foreground">
            查無符合條件的訂單
          </div>
        ) : (
          <div className="grid grid-cols-1 items-start gap-2 md:grid-cols-2">
            {sortedOrders.map((order) => {
              const rowReadOnly = isOrderAdminReadOnly(order, canEditClosedOrders);
              // 刪除不隨結案編輯權開放：結案／已退貨一律不可刪
              const rowDeleteLocked = isOrderAdminReadOnly(order);
              const isExpanded = expandedIds.has(order.id);
              return (
                <div
                  key={order.id}
                  className={cn(
                    "flex min-w-0 flex-col gap-2.5 rounded-xl border border-border bg-card p-3",
                    isExpanded && "md:col-span-2"
                  )}
                >
                  <div className="flex min-w-0 items-start gap-2">
                    <input
                      type="checkbox"
                      className="mt-1 h-4 w-4 shrink-0"
                      aria-label={`勾選訂單 ${order.order_number || order.id}（地址條列印）`}
                      checked={selectedPrintIds.has(order.id)}
                      onChange={() => togglePrintSelect(order.id)}
                    />
                    <div className="min-w-0 flex-1 text-sm leading-snug">
                      {renderCustomerCell(order)}
                    </div>
                    <div className="shrink-0 text-right leading-snug">
                      <p className="text-sm font-semibold tabular-nums text-foreground">
                        {order.total_amount.toLocaleString()}
                      </p>
                      <p className="text-[11px] tabular-nums text-muted-foreground">
                        訂金 {order.deposit_amount ? order.deposit_amount.toLocaleString() : "—"}
                      </p>
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div className="flex min-w-0 flex-col gap-0.5">
                      <span className="text-[11px] text-muted-foreground">訂單狀態</span>
                      {renderStatusControl(order, rowReadOnly, true)}
                    </div>
                    <div className="flex min-w-0 flex-col gap-0.5">
                      <span className="text-[11px] text-muted-foreground">付款</span>
                      {renderPaymentControl(order, rowReadOnly, true)}
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div className="flex min-w-0 flex-col gap-0.5">
                      <span className="text-[11px] text-muted-foreground">下單日</span>
                      <span className="flex h-8 items-center text-sm tabular-nums text-muted-foreground">
                        {order.order_date ? order.order_date.replace(/-/g, "/") : "—"}
                      </span>
                    </div>
                    <div className="flex min-w-0 flex-col gap-0.5">
                      <span className="text-[11px] text-muted-foreground">交期</span>
                      <div className="flex h-8 items-center text-sm">
                        {renderDeliveryControl(order, rowReadOnly, "h-8 min-w-0 text-sm")}
                      </div>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1 border-t border-border/60 pt-2">
                    <Button
                      type="button"
                      variant="outline"
                      className="mr-auto h-8 gap-1 px-2 text-xs"
                      aria-expanded={isExpanded}
                      onClick={() => toggleOrderExpand(order.id)}
                    >
                      {isExpanded ? "收合明細" : "明細"}
                      <ChevronDown
                        className={cn("h-3.5 w-3.5 transition-transform", isExpanded && "rotate-180")}
                        aria-hidden
                      />
                    </Button>
                    {renderOrderActions(order, {
                      readOnly: rowReadOnly,
                      deleteLocked: rowDeleteLocked,
                      touch: true,
                    })}
                  </div>
                  {isExpanded ? renderOrderOverview(order.id) : null}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 電腦（xl 以上）：表格 */}
      <div className="hidden rounded-xl border border-border bg-card overflow-x-auto xl:block">
        <Table className="min-w-[56rem]">
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className="w-8 px-1.5 text-center">
                <input
                  type="checkbox"
                  className="h-3.5 w-3.5 align-middle"
                  aria-label="全選（地址條列印）"
                  title="全選／取消全選（地址條列印）"
                  checked={allFilteredSelected}
                  onChange={(e) => toggleSelectAllFiltered(e.target.checked)}
                />
              </TableHead>
              <TableHead
                className="min-w-[8rem] px-1.5 text-xs font-semibold cursor-pointer select-none hover:bg-muted/50 transition-colors"
                onClick={() => toggleOrderSort("customer_name")}
                title="點擊排序"
              >
                <OrderSortHeader label="客戶" sortKey="customer_name" />
              </TableHead>
              <TableHead
                className="w-[5.5rem] px-1.5 text-xs font-semibold whitespace-nowrap cursor-pointer select-none hover:bg-muted/50 transition-colors"
                onClick={() => toggleOrderSort("order_date")}
                title="點擊排序"
              >
                <OrderSortHeader label="下單日" sortKey="order_date" />
              </TableHead>
              <TableHead
                className="w-[7.5rem] px-1.5 text-xs font-semibold whitespace-nowrap cursor-pointer select-none hover:bg-muted/50 transition-colors"
                onClick={() => toggleOrderSort("expected_delivery_date")}
                title="點擊排序"
              >
                <OrderSortHeader label="交期" sortKey="expected_delivery_date" />
              </TableHead>
              <TableHead
                className="w-28 px-1.5 text-xs font-semibold whitespace-nowrap cursor-pointer select-none hover:bg-muted/50 transition-colors"
                onClick={() => toggleOrderSort("status")}
                title="點擊排序"
              >
                <OrderSortHeader label="訂單狀態" sortKey="status" />
              </TableHead>
              <TableHead
                className="w-24 px-1.5 text-xs font-semibold whitespace-nowrap cursor-pointer select-none hover:bg-muted/50 transition-colors"
                onClick={() => toggleOrderSort("payment_status")}
                title="點擊排序"
              >
                <OrderSortHeader label="付款" sortKey="payment_status" />
              </TableHead>
              <TableHead
                className="w-20 px-1.5 text-xs font-semibold text-right whitespace-nowrap cursor-pointer select-none hover:bg-muted/50 transition-colors"
                onClick={() => toggleOrderSort("deposit_amount")}
                title="點擊排序"
              >
                <OrderSortHeader label="訂金" sortKey="deposit_amount" />
              </TableHead>
              <TableHead
                className="w-24 px-1.5 text-xs font-semibold text-right whitespace-nowrap cursor-pointer select-none hover:bg-muted/50 transition-colors"
                onClick={() => toggleOrderSort("total_amount")}
                title="點擊排序"
              >
                <OrderSortHeader label="總金額" sortKey="total_amount" />
              </TableHead>
              <TableHead
                className="w-[11rem] px-1 text-xs font-semibold text-right whitespace-nowrap"
                aria-label="操作"
              >
                操作
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {filtered.length === 0 ? (
              <TableRow>
                <TableCell
                  colSpan={9}
                  className="h-24 text-center text-muted-foreground"
                >
                  查無符合條件的訂單
                </TableCell>
              </TableRow>
            ) : (
              sortedOrders.map((order) => {
                const rowReadOnly = isOrderAdminReadOnly(order, canEditClosedOrders);
                // 刪除不隨結案編輯權開放：結案／已退貨一律不可刪
                const rowDeleteLocked = isOrderAdminReadOnly(order);
                const isExpanded = expandedIds.has(order.id);
                return (
                <Fragment key={order.id}>
                <TableRow
                  className={rowReadOnly ? "group" : "group cursor-pointer"}
                  onClick={rowReadOnly ? undefined : () => handleEdit(order)}
                >
                  <TableCell
                    className="w-8 px-1.5 text-center"
                    onClick={(e) => e.stopPropagation()}
                    onMouseDown={(e) => e.stopPropagation()}
                  >
                    <input
                      type="checkbox"
                      className="h-3.5 w-3.5 align-middle"
                      aria-label={`勾選訂單 ${order.order_number || order.id}（地址條列印）`}
                      checked={selectedPrintIds.has(order.id)}
                      onChange={() => togglePrintSelect(order.id)}
                    />
                  </TableCell>
                  <TableCell className="px-1.5 text-sm whitespace-normal">
                    {renderCustomerCell(order)}
                  </TableCell>
                  <TableCell className="px-1.5 text-sm text-muted-foreground tabular-nums whitespace-nowrap">
                    {order.order_date ? order.order_date.replace(/-/g, "/") : "—"}
                  </TableCell>
                  <TableCell className="px-1.5 text-sm whitespace-nowrap">
                    {renderDeliveryControl(order, rowReadOnly)}
                  </TableCell>
                  <TableCell className="px-1.5 text-sm">
                    {renderStatusControl(order, rowReadOnly)}
                  </TableCell>
                  <TableCell className="px-1.5 text-sm">
                    {renderPaymentControl(order, rowReadOnly)}
                  </TableCell>
                  <TableCell className="px-1.5 text-right text-sm tabular-nums whitespace-nowrap">
                    {order.deposit_amount
                      ? order.deposit_amount.toLocaleString()
                      : "—"}
                  </TableCell>
                  <TableCell className="px-1.5 text-right text-sm font-medium tabular-nums whitespace-nowrap">
                    {order.total_amount.toLocaleString()}
                  </TableCell>
                  <TableCell className="text-right px-1 py-0.5">
                    <div className="flex justify-end gap-0">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="h-6 w-6 text-muted-foreground hover:text-foreground"
                        title={isExpanded ? "收合訂單內容" : "展開訂單內容（品項／明細）"}
                        aria-expanded={isExpanded}
                        onClick={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          toggleOrderExpand(order.id);
                        }}
                      >
                        {isExpanded ? (
                          <ChevronDown className="h-3 w-3" />
                        ) : (
                          <ChevronRight className="h-3 w-3" />
                        )}
                      </Button>
                      {renderOrderActions(order, {
                        readOnly: rowReadOnly,
                        deleteLocked: rowDeleteLocked,
                      })}
                    </div>
                  </TableCell>
                </TableRow>
                {isExpanded ? (
                  <TableRow className="hover:bg-transparent">
                    <TableCell colSpan={9} className="p-0">
                      <div className="border-t border-border bg-muted/20 p-3 sm:p-4">
                        {renderOrderOverview(order.id)}
                      </div>
                    </TableCell>
                  </TableRow>
                ) : null}
                </Fragment>
              );
              })
            )}
          </TableBody>
        </Table>
      </div>

      <p className="text-xs text-muted-foreground">
        顯示 {filtered.length} / {orders.length} 筆訂單
      </p>

      <ViewCustomerDialog
        open={viewCustomer != null}
        onOpenChange={(open) => {
          if (!open) setViewCustomer(null);
        }}
        row={viewCustomer}
      />

      <SalesInvoiceDialog
        open={invoiceOrder != null}
        onOpenChange={(open) => {
          if (!open) setInvoiceOrder(null);
        }}
        order={invoiceOrder}
        onSaved={() => void fetchOrderInvoiceCounts().then(setInvoiceCounts)}
      />

      <OrderInvoicesDialog
        order={invoiceListOrder}
        open={invoiceListOrder != null}
        onOpenChange={(open) => {
          if (!open) setInvoiceListOrder(null);
        }}
        onIssueNew={(ctx) => setInvoiceOrder(ctx)}
      />

      <OrderReturnDialog
        order={returnOrder}
        open={returnOrder != null}
        onOpenChange={(open) => {
          if (!open) setReturnOrder(null);
        }}
        onSaved={reloadOrders}
      />

      <OrderAuditTrailDialog
        order={historyOrder}
        open={historyOrder != null}
        onOpenChange={(open) => {
          if (!open) setHistoryOrder(null);
        }}
      />

      <OrderFormDialog
        key={editingOrder?.id ?? "new-order"}
        readOnly={Boolean(
          editingOrder && isOrderAdminReadOnly(editingOrder, canEditClosedOrders)
        )}
        open={formOpen}
        onOpenChange={(open) => {
          if (!open) {
            setFormOpen(false);
            setEditingOrder(null);
            setEditingItems(undefined);
            setOrderDraft(null);
          } else {
            setFormOpen(true);
          }
        }}
        customers={customers}
        variants={variants}
        initialOrder={editingOrder}
        initialItems={editingItems}
        initialDraft={orderDraft}
        onSaved={reloadOrders}
        onRefreshCustomers={fetchCustomers}
        onDeliveryReceiptCountChange={handleDeliveryReceiptCountChange}
      />

      <CustomerIntakeDialog
        open={intakeOpen}
        onOpenChange={setIntakeOpen}
        variants={variants}
        canManageRules={canViewAuditTrail}
        onCustomerSaved={fetchCustomers}
        onCreateOrder={(draft) => {
          setEditingOrder(null);
          setEditingItems(undefined);
          setOrderDraft(draft);
          setFormOpen(true);
        }}
      />

      <ConfirmDialog
        open={deleteConfirmOrder != null}
        onOpenChange={(open) => !open && setDeleteConfirmOrder(null)}
        title="是否確定刪除訂單？"
        description={
          deleteConfirmOrder ? (
            <>
              <p className="font-medium text-foreground">訂單編號：{deleteConfirmOrder.order_number}</p>
              <p className="mt-2 text-muted-foreground">此操作會一併刪除所有訂單明細，且無法復原。</p>
            </>
          ) : null
        }
        confirmLabel="確定刪除"
        onConfirm={performDeleteOrder}
        destructive
      />
    </div>
  );
}

