import { supabase } from "@/lib/supabase";
import { parseExplanationImages } from "@/lib/explanation-images";
import { appendArmHeight, armHeightCm } from "@/lib/product-arm-height";
import { stripSpecSuffixCodes } from "@/lib/strip-spec-suffix";
import type { OrderPdfData, OrderPdfItem, OrderPdfKind } from "./types";

type Dim = number | string | null | undefined;

function formatWdh(w: Dim, d: Dim, h: Dim): string | null {
  const parts = [
    w != null ? `W${w}` : null,
    d != null ? `D${d}` : null,
    h != null ? `H${h}` : null,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" ") : null;
}

function trimmed(v: unknown): string | null {
  const s = v == null ? "" : String(v).trim();
  return s || null;
}

function uniqueIds(values: (string | null)[]): string[] {
  return Array.from(new Set(values.filter((v): v is string => !!v)));
}

/** 讀取一張訂單／報價單輸出 PDF 所需的全部資料；讀不到時丟出錯誤 */
export async function loadOrderPdfData(orderId: string, kind: OrderPdfKind): Promise<OrderPdfData> {
  const [orderRes, itemsRes] = await Promise.all([
    supabase
      .from("orders")
      .select(
        "id, order_number, order_date, expected_delivery_date, total_amount, deposit_amount, shipping_fee, explanation_image_url, shipping_address, shipping_contact_name, shipping_contact_phone, shipping_has_elevator, invoice_title, invoice_tax_id, internal_notes, external_po_number, tax_extra, tax_extra_amount, quote_includes_tax, customers(name, customer_type)"
      )
      .eq("id", orderId)
      .single(),
    supabase
      .from("order_items")
      .select(
        "id, variant_id, quantity, unit_price, custom_notes, custom_category, custom_name, custom_description, custom_dimension_w, custom_dimension_d, custom_dimension_h, seat_height_cm, image_url, wood_type"
      )
      .eq("order_id", orderId)
      .order("line_order", { ascending: true })
      .order("id", { ascending: true }),
  ]);
  if (orderRes.error || !orderRes.data) throw new Error(orderRes.error?.message || "找不到此訂單");
  if (itemsRes.error) throw new Error(itemsRes.error.message || "讀取訂單明細失敗");
  const order = orderRes.data;
  const rows = itemsRes.data ?? [];

  const variantIds = uniqueIds(rows.map((r) => r.variant_id));
  const variantRes = variantIds.length
    ? await supabase
        .from("product_variants")
        .select(
          "id, series_id, product_code, image_url, wood_type, dimension_w, dimension_d, dimension_h, seat_height_cm, arm_height_cm, spec1"
        )
        .in("id", variantIds)
    : null;
  if (variantRes?.error) throw new Error(variantRes.error.message || "讀取產品規格失敗");
  const variants = new Map((variantRes?.data ?? []).map((v) => [v.id, v]));

  const seriesIds = uniqueIds([...variants.values()].map((v) => v.series_id));
  const seriesRes = seriesIds.length
    ? await supabase.from("product_series").select("id, series_name, image_url").in("id", seriesIds)
    : null;
  if (seriesRes?.error) throw new Error(seriesRes.error.message || "讀取產品系列失敗");
  const seriesMap = new Map((seriesRes?.data ?? []).map((s) => [s.id, s]));

  const items = rows.map((r): OrderPdfItem => {
    const variant = r.variant_id ? variants.get(r.variant_id) : undefined;
    const series = variant?.series_id ? seriesMap.get(variant.series_id) : undefined;
    const isCustom = !r.variant_id;

    // 尺寸與座高：明細有填優先，沒填才退回規格庫
    const size =
      formatWdh(r.custom_dimension_w, r.custom_dimension_d, r.custom_dimension_h) ??
      (variant ? formatWdh(variant.dimension_w, variant.dimension_d, variant.dimension_h) : null);
    const seat = r.seat_height_cm ?? variant?.seat_height_cm ?? null;
    const sizeWithSeat =
      [size, seat != null ? `座高 ${Number(seat)} cm` : null].filter(Boolean).join(" · ") || null;

    let name: string;
    if (!isCustom) {
      // 規格品只顯示系列名稱（規格、木種、尺寸另有欄位）
      name = series?.series_name || variant?.product_code || "產品項目";
    } else if (kind === "quotation") {
      name = [r.custom_category, r.custom_name].filter(Boolean).join(" ") || "客製品項";
    } else {
      // 訂單只顯示客製名稱，不前綴類別（避免出現「櫃 訂製櫃」）
      name = r.custom_name || r.custom_category || "客製品項";
    }

    return {
      id: String(r.id),
      quantity: Number(r.quantity ?? 1),
      unitPrice: Number(r.unit_price ?? 0),
      name,
      notes: [isCustom ? trimmed(r.custom_description) : null, trimmed(r.custom_notes)]
        .filter(Boolean)
        .join("\n"),
      imageUrl: r.image_url ?? variant?.image_url ?? series?.image_url ?? null,
      woodType: trimmed(r.wood_type) ?? trimmed(variant?.wood_type),
      dimensionText: appendArmHeight(sizeWithSeat, armHeightCm(variant?.arm_height_cm)),
      specText: stripSpecSuffixCodes(String(variant?.spec1 ?? "")) || null,
    };
  });

  const totalAmount = Number(order.total_amount ?? 0);
  const shippingFee = Number(order.shipping_fee ?? 0);
  const taxExtraAmount = Math.max(0, Number(order.tax_extra_amount ?? 0));
  const itemsAmount = items.reduce((sum, it) => sum + it.quantity * it.unitPrice, 0);
  const customer = Array.isArray(order.customers) ? order.customers[0] : order.customers;

  return {
    orderNumber: String(order.order_number ?? ""),
    orderDate: order.order_date ?? null,
    expectedDeliveryDate: order.expected_delivery_date ?? null,
    customerName: customer?.name ?? "",
    customerType: customer?.customer_type ?? null,
    contactName: trimmed(order.shipping_contact_name),
    contactPhone: trimmed(order.shipping_contact_phone),
    address: trimmed(order.shipping_address),
    hasElevator: order.shipping_has_elevator ?? null,
    invoiceTitle: trimmed(order.invoice_title),
    invoiceTaxId: trimmed(order.invoice_tax_id),
    internalNotes: trimmed(order.internal_notes),
    externalPoNumber: trimmed(order.external_po_number),
    itemsAmount,
    // totalAmount 已含運費與外加稅額，折扣僅計算商品金額的差異
    discountAmount: Math.max(0, itemsAmount - Math.max(0, totalAmount - shippingFee - taxExtraAmount)),
    shippingFee,
    taxExtraAmount: order.tax_extra ? taxExtraAmount : 0,
    totalAmount,
    depositAmount: Number(order.deposit_amount ?? 0),
    quoteIncludesTax: Boolean(order.quote_includes_tax),
    items,
    explanationImages: parseExplanationImages(order.explanation_image_url),
  };
}
