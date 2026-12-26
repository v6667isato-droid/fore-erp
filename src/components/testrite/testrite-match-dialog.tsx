"use client";

import { useEffect, useMemo, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { toast } from "sonner";
import { Copy, ExternalLink, RefreshCw, X } from "lucide-react";
import { supabase } from "@/lib/supabase";
import { Button, buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { formatAmount, formatYmd, rankMatchCandidates, receiptDateOf, storeOf } from "@/lib/testrite-recon";
import type { HolaOrder } from "./testrite-data";

export interface MatchTarget {
  po: string;
  amount: number;
  description: string | null;
  /** 一鍵配對（ERP 已經有同 PO 號的訂單）時預先選好的訂單 */
  initialOrderId?: string | null;
}

/**
 * 手動配對：把電匯單上對不到 ERP 訂單的 PO 連到既有訂單。
 * - 所有特力對帳單裡同一個 PO、還沒連訂單的貨款行一起連上（分批驗收會出現在好幾筆匯款）
 * - 訂單還沒有 PO 號就補上（之後每日檢查、月結都對得到）
 * - 可選擇同時標記已結清（錢已經收到了）
 */
export function TestriteMatchDialog({
  target,
  orders,
  statementIds,
  onOpenChange,
  onMatched,
  onReloadOrders,
}: {
  target: MatchTarget | null;
  orders: HolaOrder[];
  statementIds: string[];
  onOpenChange: (open: boolean) => void;
  onMatched: () => void;
  onReloadOrders: () => Promise<void>;
}) {
  const [search, setSearch] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [markPaid, setMarkPaid] = useState(true);
  const [saving, setSaving] = useState(false);
  const [reloading, setReloading] = useState(false);

  useEffect(() => {
    if (!target) return;
    setSearch("");
    setSelectedId(target.initialOrderId ?? null);
    setMarkPaid(true);
  }, [target]);

  const candidates = useMemo(
    () => (target ? rankMatchCandidates(orders, target.po, target.amount, search) : []),
    [orders, target, search]
  );
  const selected = orders.find((o) => o.id === selectedId) ?? null;
  const poText = target?.po ?? "";

  async function copyPo() {
    try {
      await navigator.clipboard.writeText(poText);
      toast.success("已複製 PO 號");
    } catch {
      toast.error("複製失敗，請手動輸入");
    }
  }

  async function reloadOrders() {
    setReloading(true);
    try {
      await onReloadOrders();
    } finally {
      setReloading(false);
    }
  }

  async function confirm() {
    if (!target || !selected) return;
    setSaving(true);
    try {
      const { data: linked, error: lineError } = await supabase
        .from("channel_statement_lines")
        .update({ order_id: selected.id })
        .in("statement_id", statementIds)
        .eq("line_type", "goods")
        .eq("external_ref", target.po)
        .is("order_id", null)
        .select("id");
      if (lineError) throw new Error(`連結貨款行失敗：${lineError.message}`);

      if (!selected.external_po_number) {
        const { error } = await supabase
          .from("orders")
          .update({ external_po_number: target.po })
          .eq("id", selected.id)
          .is("external_po_number", null);
        if (error) throw new Error(`貨款行已連上，但補訂單的 PO 號失敗：${error.message}`);
      }
      if (markPaid && selected.payment_status !== "已結清") {
        const { error } = await supabase.from("orders").update({ payment_status: "已結清" }).eq("id", selected.id);
        if (error) throw new Error(`貨款行已連上，但標記已結清失敗：${error.message}`);
      }
      toast.success(
        `PO ${target.po} 已配對到 ${selected.order_number}（${linked?.length ?? 0} 行貨款）${
          markPaid && selected.payment_status !== "已結清" ? "，並標記已結清" : ""
        }`
      );
      onMatched();
      onOpenChange(false);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "配對失敗");
    } finally {
      setSaving(false);
    }
  }

  const store = target ? storeOf(target.description) : null;
  const receiptDate = target ? receiptDateOf(target.description) : null;

  return (
    <Dialog.Root open={target !== null} onOpenChange={(open) => !saving && onOpenChange(open)}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/50 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0" />
        <Dialog.Content
          className="fixed left-1/2 top-1/2 z-50 flex max-h-[90vh] w-[calc(100%-2rem)] max-w-xl -translate-x-1/2 -translate-y-1/2 flex-col gap-4 overflow-y-auto rounded-xl border border-border bg-card p-5 shadow-lg focus:outline-none"
          aria-describedby="testrite-match-desc"
          onCloseAutoFocus={(e) => e.preventDefault()}
        >
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <Dialog.Title className="text-base font-semibold text-foreground">手動配對 PO {target?.po}</Dialog.Title>
              <p id="testrite-match-desc" className="mt-1 text-xs text-muted-foreground">
                {[store, receiptDate && `驗收 ${formatYmd(receiptDate)}`, target && `貨款 ${formatAmount(target.amount)}`]
                  .filter(Boolean)
                  .join("｜")}
              </p>
            </div>
            <Dialog.Close asChild>
              <button
                type="button"
                className="rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                aria-label="關閉"
                disabled={saving}
              >
                <X className="h-4 w-4" />
              </button>
            </Dialog.Close>
          </div>

          <section className="flex flex-col gap-2">
            <h3 className="text-sm font-medium text-foreground">選既有訂單</h3>
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜尋訂單編號、PO 號或備註"
              className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
            <div className="max-h-72 overflow-y-auto rounded-lg border border-border">
              {candidates.length === 0 ? (
                <p className="py-6 text-center text-sm text-muted-foreground">沒有符合的 Hola 訂單</p>
              ) : (
                <ul className="divide-y divide-border">
                  {candidates.map((c) => {
                    const active = c.order.id === selectedId;
                    return (
                      <li key={c.order.id}>
                        <button
                          type="button"
                          disabled={Boolean(c.otherPo)}
                          onClick={() => setSelectedId(c.order.id)}
                          aria-pressed={active}
                          className={cn(
                            "flex w-full flex-col gap-1 px-3 py-2 text-left text-sm transition-colors",
                            active ? "bg-accent" : "hover:bg-accent/50",
                            c.otherPo && "cursor-not-allowed opacity-50 hover:bg-transparent"
                          )}
                        >
                          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                            <span className="font-medium text-foreground">{c.order.order_number}</span>
                            {c.notesHasPo && (
                              <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-foreground">備註有這個 PO</span>
                            )}
                            {c.amountMatches && (
                              <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-foreground">金額相同</span>
                            )}
                            {c.otherPo && (
                              <span className="text-[11px] text-muted-foreground">已有 PO {c.otherPo}</span>
                            )}
                          </span>
                          <span className="flex flex-wrap gap-x-3 text-xs text-muted-foreground tabular-nums">
                            <span>下單 {formatYmd(c.order.order_date)}</span>
                            <span>出貨 {formatYmd(c.order.shipped_date)}</span>
                            <span>通路價 {formatAmount(c.order.channel_total)}</span>
                            <span>{c.order.payment_status ?? "—"}</span>
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
            <label className="flex items-center gap-2 text-sm text-foreground">
              <input
                type="checkbox"
                checked={markPaid}
                onChange={(e) => setMarkPaid(e.target.checked)}
                className="h-4 w-4 rounded border-input"
              />
              同時把訂單標記為已結清（這筆貨款特力已經匯款）
            </label>
          </section>

          <section className="flex flex-col gap-2 rounded-lg border border-dashed border-border p-3">
            <h3 className="text-sm font-medium text-foreground">ERP 沒有這張訂單？</h3>
            <p className="text-xs text-muted-foreground">
              到「訂單管理」新增 Hola 訂單，「通路訂貨單號」填 <span className="font-mono">{poText}</span>
              。存好後回來按「重新載入訂單」，再從上面選這張訂單。
            </p>
            <div className="flex flex-wrap gap-2">
              <a
                href="/?page=orders"
                target="_blank"
                rel="noopener noreferrer"
                className={buttonVariants({ variant: "outline", className: "h-8 px-2.5 text-xs" })}
              >
                <ExternalLink className="h-3.5 w-3.5" />
                開啟訂單管理
              </a>
              <Button type="button" variant="outline" className="h-8 px-2.5 text-xs" onClick={copyPo}>
                <Copy className="h-3.5 w-3.5" />
                複製 PO 號
              </Button>
              <Button type="button" variant="outline" className="h-8 px-2.5 text-xs" onClick={reloadOrders} disabled={reloading}>
                <RefreshCw className={cn("h-3.5 w-3.5", reloading && "animate-spin")} />
                重新載入訂單
              </Button>
            </div>
          </section>

          <div className="flex flex-wrap justify-end gap-2">
            <Dialog.Close asChild>
              <Button type="button" variant="outline" disabled={saving}>
                取消
              </Button>
            </Dialog.Close>
            <Button type="button" onClick={confirm} disabled={!selected || saving}>
              {saving ? "配對中…" : selected ? `配對到 ${selected.order_number}` : "請先選訂單"}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
