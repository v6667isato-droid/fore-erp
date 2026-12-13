"use client";

import { supabase } from "@/lib/supabase";
import { HOLA_CHANNEL_NAME } from "@/lib/channel-order-number";
import { TESTRITE_STATEMENT_PREFIX, type MatchableOrder, type TestriteLine } from "@/lib/testrite-recon";

/** 和 testrite-bot 一樣：通路名稱是「Hola」（定義在 channel-order-number，訂單表單也用） */
export { HOLA_CHANNEL_NAME };

export interface TestriteStatement {
  id: string;
  statement_month: string;
  status: string;
  total_amount: number;
  paid_amount: number | null;
  paid_date: string | null;
  notes: string | null;
  external_ref: string | null;
  lines: TestriteLine[];
}

export interface HolaOrder extends MatchableOrder {
  status: string | null;
  payment_status: string | null;
  order_date: string | null;
  shipped_date: string | null;
  channel_total: number | null;
}

export async function loadHolaChannelId(): Promise<string> {
  const { data, error } = await supabase.from("channels").select("id").eq("name", HOLA_CHANNEL_NAME);
  if (error) throw new Error(error.message);
  if (!data?.length) throw new Error(`找不到名稱是「${HOLA_CHANNEL_NAME}」的通路`);
  if (data.length > 1) throw new Error(`有 ${data.length} 個名稱是「${HOLA_CHANNEL_NAME}」的通路`);
  return data[0].id;
}

/** 特力的對帳單（每筆匯款一張），新的在前 */
export async function loadTestriteStatements(channelId: string): Promise<TestriteStatement[]> {
  const { data, error } = await supabase
    .from("channel_statements")
    .select(
      "id, statement_month, status, total_amount, paid_amount, paid_date, notes, external_ref, channel_statement_lines(id, line_type, order_id, description, amount, external_ref, created_at)"
    )
    .eq("channel_id", channelId)
    .like("external_ref", `${TESTRITE_STATEMENT_PREFIX}%`)
    .order("paid_date", { ascending: false });
  if (error) throw new Error(error.message);
  return (data ?? []).map((r) => {
    const lines = [...(r.channel_statement_lines ?? [])].sort((a, b) =>
      String(a.created_at ?? "").localeCompare(String(b.created_at ?? ""))
    );
    return {
      id: r.id,
      statement_month: r.statement_month,
      status: r.status,
      total_amount: Number(r.total_amount ?? 0),
      paid_amount: r.paid_amount != null ? Number(r.paid_amount) : null,
      paid_date: r.paid_date,
      notes: r.notes,
      external_ref: r.external_ref,
      lines: lines.map((l) => ({
        id: l.id,
        line_type: l.line_type,
        order_id: l.order_id,
        description: l.description,
        amount: Number(l.amount ?? 0),
        external_ref: l.external_ref,
      })),
    };
  });
}

/** Hola 的訂單（不含已刪除），附上給 HOLA 的含稅金額（channel_unit_price × 數量 加總） */
export async function loadHolaOrders(channelId: string): Promise<HolaOrder[]> {
  const { data: customers, error: customerError } = await supabase
    .from("customers")
    .select("id")
    .eq("channel_id", channelId);
  if (customerError) throw new Error(customerError.message);
  const ids = (customers ?? []).map((c) => c.id);
  if (!ids.length) return [];
  const { data, error } = await supabase
    .from("orders")
    .select(
      "id, order_number, external_po_number, internal_notes, status, payment_status, order_date, shipped_date, order_items(channel_unit_price, quantity)"
    )
    .in("customer_id", ids)
    .is("deleted_at", null)
    .order("order_date", { ascending: false });
  if (error) throw new Error(error.message);
  return (data ?? []).map((o) => {
    const items = o.order_items ?? [];
    const priced = items.every((i) => i.channel_unit_price != null);
    const total = items.reduce((s, i) => s + Math.round(Number(i.channel_unit_price ?? 0) * Number(i.quantity ?? 0)), 0);
    return {
      id: o.id,
      order_number: o.order_number,
      external_po_number: o.external_po_number,
      internal_notes: o.internal_notes,
      status: o.status,
      payment_status: o.payment_status,
      order_date: o.order_date,
      shipped_date: o.shipped_date,
      channel_total: items.length && priced ? total : null,
    };
  });
}

/** 開啟 ERP 訂單（新分頁，訂單管理的深連結） */
export function orderHref(orderId: string): string {
  return `/?page=orders&openOrder=${encodeURIComponent(orderId)}`;
}
