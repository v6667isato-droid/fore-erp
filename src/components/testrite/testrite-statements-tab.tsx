"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { toast } from "sonner";
import { ExternalLink, X } from "lucide-react";
import { supabase } from "@/lib/supabase";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";
import {
  countUnmatchedGoods,
  formatAmount,
  formatYm,
  formatYmd,
  goodsLineState,
  groupDeductions,
  receiptDateOf,
  statementStatusLabel,
  storeOf,
  summarizeStatement,
  type TestriteLine,
} from "@/lib/testrite-recon";
import {
  loadHolaChannelId,
  loadHolaOrders,
  loadTestriteStatements,
  orderHref,
  type HolaOrder,
  type TestriteStatement,
} from "./testrite-data";
import { TestriteMatchDialog, type MatchTarget } from "./testrite-match-dialog";

// 主題沒有定義 destructive 色，紅字沿用其他頁的 red-600／深色主題 red-400
const DANGER_TEXT = "text-red-600 dark:text-red-400";

function StatusBadge({ status }: { status: string }) {
  return (
    <span
      className={cn(
        "inline-flex rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap",
        status === "已收款"
          ? "bg-[var(--badge-done)] text-[var(--badge-done-fg)]"
          : status === "異常"
            ? "bg-red-500/15 text-red-700 dark:text-red-300"
            : "bg-muted text-muted-foreground"
      )}
    >
      {statementStatusLabel(status)}
    </span>
  );
}

function DiffText({ diff }: { diff: number | null }) {
  if (diff === null) return <span className="text-muted-foreground">—</span>;
  return <span className={cn("tabular-nums", diff !== 0 && cn("font-medium", DANGER_TEXT))}>{formatAmount(diff)}</span>;
}

function OrderLink({ order, label }: { order: HolaOrder; label?: string }) {
  return (
    <a
      href={orderHref(order.id)}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex items-center gap-1 text-foreground underline underline-offset-2 hover:text-primary"
    >
      {label ?? order.order_number}
      <ExternalLink className="h-3 w-3 shrink-0" />
    </a>
  );
}

export function TestriteStatementsTab({ canEdit }: { canEdit: boolean }) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [channelId, setChannelId] = useState<string | null>(null);
  const [statements, setStatements] = useState<TestriteStatement[]>([]);
  const [orders, setOrders] = useState<HolaOrder[]>([]);
  const [viewId, setViewId] = useState<string | null>(null);
  const [matchTarget, setMatchTarget] = useState<MatchTarget | null>(null);
  const [confirmStatement, setConfirmStatement] = useState<TestriteStatement | null>(null);

  const reloadOrders = useCallback(async (id: string | null = channelId) => {
    if (!id) return;
    setOrders(await loadHolaOrders(id));
  }, [channelId]);

  const fetchAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const id = channelId ?? (await loadHolaChannelId());
      setChannelId(id);
      const [stmts, holaOrders] = await Promise.all([loadTestriteStatements(id), loadHolaOrders(id)]);
      setStatements(stmts);
      setOrders(holaOrders);
    } catch (e) {
      setError(e instanceof Error ? e.message : "載入特力對帳單失敗");
    } finally {
      setLoading(false);
    }
  }, [channelId]);

  useEffect(() => {
    void fetchAll();
    // 只在第一次進來時載入；之後由操作後的 fetchAll 更新
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const ordersById = useMemo(() => new Map(orders.map((o) => [o.id, o])), [orders]);
  const ordersByPo = useMemo(() => {
    const map = new Map<string, HolaOrder>();
    for (const o of orders) if (o.external_po_number && !map.has(o.external_po_number)) map.set(o.external_po_number, o);
    return map;
  }, [orders]);

  const viewStatement = statements.find((s) => s.id === viewId) ?? null;

  async function markReconciled(s: TestriteStatement) {
    const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Taipei" });
    const note = `${today} 在 ERP 人工確認後改為已對帳`;
    const { error: updateError } = await supabase
      .from("channel_statements")
      .update({ status: "已收款", notes: s.notes ? `${s.notes}\n${note}` : note })
      .eq("id", s.id)
      .eq("status", "異常");
    if (updateError) {
      toast.error(updateError.message || "更新失敗");
      return;
    }
    toast.success(`${formatYmd(s.paid_date)} 匯款已改為已對帳`);
    void fetchAll();
  }

  if (loading && statements.length === 0) {
    return <p className="py-10 text-center text-sm text-muted-foreground">載入中…</p>;
  }
  if (error) {
    return (
      <div className="flex flex-col items-center gap-3 py-10 text-center">
        <p className={cn("text-sm", DANGER_TEXT)}>{error}</p>
        <Button variant="outline" onClick={() => void fetchAll()}>
          重新載入
        </Button>
      </div>
    );
  }
  if (statements.length === 0) {
    return (
      <p className="py-10 text-center text-sm text-muted-foreground">
        還沒有特力對帳單。每月 5 日自動對帳後，每筆匯款會在這裡列一張。
      </p>
    );
  }

  const rows = statements.map((s) => ({
    s,
    summary: summarizeStatement(s.lines, s.paid_amount),
    unmatched: countUnmatchedGoods(s.lines, ordersById, ordersByPo),
  }));

  return (
    <div className="flex flex-col gap-3">
      {/* 手機／平板：卡片 */}
      <div className="grid grid-cols-1 gap-2 md:grid-cols-2 lg:hidden">
        {rows.map(({ s, summary, unmatched }) => (
          <button
            key={s.id}
            type="button"
            onClick={() => setViewId(s.id)}
            className="flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-card p-3 text-left transition-colors hover:bg-accent/40"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm font-medium text-foreground">{formatYmd(s.paid_date)} 匯款</span>
              <StatusBadge status={s.status} />
            </div>
            <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs tabular-nums">
              <span className="text-muted-foreground">入帳月</span>
              <span className="text-right text-foreground">{formatYm(s.statement_month)}</span>
              <span className="text-muted-foreground">應付</span>
              <span className="text-right text-foreground">{formatAmount(s.total_amount)}</span>
              <span className="text-muted-foreground">扣款合計</span>
              <span className="text-right text-foreground">{formatAmount(summary.deductions)}</span>
              <span className="text-muted-foreground">實收</span>
              <span className="text-right font-semibold text-foreground">{formatAmount(s.paid_amount)}</span>
              <span className="text-muted-foreground">差額</span>
              <span className="text-right">
                <DiffText diff={summary.diff} />
              </span>
            </div>
            {unmatched > 0 && <span className={cn("text-xs", DANGER_TEXT)}>{unmatched} 張 PO 對不到 ERP 訂單</span>}
          </button>
        ))}
      </div>

      {/* 桌機：表格 */}
      <div className="hidden overflow-x-auto rounded-xl border border-border bg-card lg:block">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>入帳月</TableHead>
              <TableHead>匯款日</TableHead>
              <TableHead className="text-right">應付</TableHead>
              <TableHead className="text-right">扣款合計</TableHead>
              <TableHead className="text-right">實收</TableHead>
              <TableHead className="text-right">差額</TableHead>
              <TableHead>狀態</TableHead>
              <TableHead className="w-20" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map(({ s, summary, unmatched }) => (
              <TableRow key={s.id} className="cursor-pointer" onClick={() => setViewId(s.id)}>
                <TableCell className="tabular-nums">{formatYm(s.statement_month)}</TableCell>
                <TableCell className="tabular-nums">{formatYmd(s.paid_date)}</TableCell>
                <TableCell className="text-right tabular-nums">{formatAmount(s.total_amount)}</TableCell>
                <TableCell className="text-right tabular-nums">{formatAmount(summary.deductions)}</TableCell>
                <TableCell className="text-right font-medium tabular-nums">{formatAmount(s.paid_amount)}</TableCell>
                <TableCell className="text-right">
                  <DiffText diff={summary.diff} />
                </TableCell>
                <TableCell>
                  <div className="flex flex-wrap items-center gap-2">
                    <StatusBadge status={s.status} />
                    {unmatched > 0 && <span className={cn("text-xs", DANGER_TEXT)}>{unmatched} 張 PO 未配對</span>}
                  </div>
                </TableCell>
                <TableCell className="text-right">
                  <Button
                    type="button"
                    variant="outline"
                    className="h-8 px-2.5 text-xs"
                    onClick={(e) => {
                      e.stopPropagation();
                      setViewId(s.id);
                    }}
                  >
                    明細
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      <StatementDetailDialog
        statement={viewStatement}
        ordersById={ordersById}
        ordersByPo={ordersByPo}
        canEdit={canEdit}
        onOpenChange={(open) => !open && setViewId(null)}
        onMatch={setMatchTarget}
        onMarkReconciled={setConfirmStatement}
      />

      <TestriteMatchDialog
        target={matchTarget}
        orders={orders}
        statementIds={statements.map((s) => s.id)}
        onOpenChange={(open) => !open && setMatchTarget(null)}
        onMatched={() => void fetchAll()}
        onReloadOrders={() => reloadOrders()}
      />

      <ConfirmDialog
        open={confirmStatement !== null}
        onOpenChange={(open) => !open && setConfirmStatement(null)}
        title="改為已對帳？"
        description={
          confirmStatement && (
            <>
              {formatYmd(confirmStatement.paid_date)} 匯款的驗算有沒過的地方。確認已經處理（例如已手動配對、和特力確認過扣款）後再改，
              備註會留下這次人工確認的紀錄。
            </>
          )
        }
        confirmLabel="改為已對帳"
        onConfirm={async () => {
          if (confirmStatement) await markReconciled(confirmStatement);
        }}
      />
    </div>
  );
}

function StatementDetailDialog({
  statement,
  ordersById,
  ordersByPo,
  canEdit,
  onOpenChange,
  onMatch,
  onMarkReconciled,
}: {
  statement: TestriteStatement | null;
  ordersById: Map<string, HolaOrder>;
  ordersByPo: Map<string, HolaOrder>;
  canEdit: boolean;
  onOpenChange: (open: boolean) => void;
  onMatch: (target: MatchTarget) => void;
  onMarkReconciled: (s: TestriteStatement) => void;
}) {
  const s = statement;
  const summary = s ? summarizeStatement(s.lines, s.paid_amount) : null;
  const goods = s ? s.lines.filter((l) => l.line_type === "goods") : [];
  const groups = s ? groupDeductions(s.lines) : [];

  function matchButton(line: TestriteLine, label: string, initialOrderId?: string) {
    if (!canEdit || !line.external_ref) return null;
    return (
      <Button
        type="button"
        variant="outline"
        className="h-8 px-2.5 text-xs"
        onClick={() =>
          onMatch({ po: line.external_ref!, amount: line.amount, description: line.description, initialOrderId })
        }
      >
        {label}
      </Button>
    );
  }

  return (
    <Dialog.Root open={s !== null} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/50 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0" />
        <Dialog.Content
          className="fixed left-1/2 top-1/2 z-50 flex max-h-[90vh] w-[calc(100%-2rem)] max-w-3xl -translate-x-1/2 -translate-y-1/2 flex-col gap-5 overflow-y-auto rounded-xl border border-border bg-card p-5 shadow-lg focus:outline-none"
          aria-describedby="testrite-statement-desc"
          onCloseAutoFocus={(e) => e.preventDefault()}
        >
          {s && summary && (
            <>
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <Dialog.Title className="flex flex-wrap items-center gap-2 text-base font-semibold text-foreground">
                    {formatYmd(s.paid_date)} 匯款
                    <StatusBadge status={s.status} />
                  </Dialog.Title>
                  <p id="testrite-statement-desc" className="mt-1 text-xs text-muted-foreground">
                    入帳月 {formatYm(s.statement_month)}｜特力銀行電匯對帳單自動對帳
                  </p>
                </div>
                <Dialog.Close asChild>
                  <button
                    type="button"
                    className="rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                    aria-label="關閉"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </Dialog.Close>
              </div>

              <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                {[
                  ["應付", formatAmount(s.total_amount)],
                  ["扣款合計", formatAmount(summary.deductions)],
                  ["實收", formatAmount(s.paid_amount)],
                ].map(([label, value]) => (
                  <div key={label} className="rounded-lg border border-border p-2.5">
                    <dt className="text-xs text-muted-foreground">{label}</dt>
                    <dd className="mt-0.5 text-sm font-semibold tabular-nums text-foreground">{value}</dd>
                  </div>
                ))}
                <div className="rounded-lg border border-border p-2.5">
                  <dt className="text-xs text-muted-foreground">差額</dt>
                  <dd className="mt-0.5 text-sm font-semibold">
                    <DiffText diff={summary.diff} />
                  </dd>
                </div>
              </dl>

              <section className="flex flex-col gap-2">
                <h3 className="text-sm font-semibold text-foreground">
                  貨款 <span className="font-normal text-muted-foreground">（{goods.length} 張 PO）</span>
                </h3>
                <ul className="flex flex-col divide-y divide-border rounded-lg border border-border">
                  {goods.map((l) => {
                    const state = goodsLineState(l, ordersById, ordersByPo);
                    const unmatched = state.kind === "unmatched";
                    const receipt = receiptDateOf(l.description);
                    const store = storeOf(l.description);
                    return (
                      <li
                        key={l.id}
                        className={cn("flex flex-col gap-1 px-3 py-2.5", unmatched && "bg-red-50 dark:bg-red-950/30")}
                      >
                        <div className="flex items-baseline justify-between gap-3">
                          <span className={cn("text-sm font-medium tabular-nums", unmatched ? DANGER_TEXT : "text-foreground")}>
                            PO {l.external_ref ?? "—"}
                          </span>
                          <span className="text-sm font-semibold tabular-nums text-foreground">{formatAmount(l.amount)}</span>
                        </div>
                        {(store || receipt) && (
                          <p className="text-xs text-muted-foreground">
                            {[store, receipt && `驗收 ${formatYmd(receipt)}`].filter(Boolean).join("・")}
                          </p>
                        )}
                        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1.5 text-xs">
                          {state.kind === "linked" &&
                            (state.order ? (
                              <OrderLink order={state.order} />
                            ) : (
                              <span className="text-muted-foreground">已配對的訂單已刪除</span>
                            ))}
                          {state.kind === "po_found" && (
                            <>
                              <OrderLink order={state.order} />
                              <span className={DANGER_TEXT}>ERP 有這個 PO，但這行還沒配對</span>
                              {matchButton(l, "配對", state.order.id)}
                            </>
                          )}
                          {state.kind === "pre_erp" && (
                            <>
                              <span className="text-muted-foreground">ERP 上線前驗收，沒有訂單，不核對</span>
                              {matchButton(l, "手動配對")}
                            </>
                          )}
                          {unmatched && (
                            <>
                              <span className={cn("font-medium", DANGER_TEXT)}>ERP 找不到這張訂單</span>
                              {matchButton(l, "手動配對")}
                            </>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </section>

              <section className="flex flex-col gap-2">
                <h3 className="text-sm font-semibold text-foreground">扣款</h3>
                {groups.length === 0 ? (
                  <p className="text-sm text-muted-foreground">沒有扣款</p>
                ) : (
                  <div className="flex flex-col gap-2">
                    {groups.map((g) => (
                      <div key={g.type} className="rounded-lg border border-border">
                        <div className="flex items-baseline justify-between gap-2 border-b border-border bg-muted/40 px-3 py-2">
                          <span className="text-sm font-medium text-foreground">
                            {g.label} <span className="font-normal text-muted-foreground">（{g.lines.length} 筆）</span>
                          </span>
                          <span className="text-sm font-semibold tabular-nums text-foreground">{formatAmount(g.total)}</span>
                        </div>
                        <ul className="divide-y divide-border">
                          {g.lines.map((l) => {
                            const order = l.order_id ? ordersById.get(l.order_id) : undefined;
                            return (
                              <li key={l.id} className="flex items-baseline justify-between gap-3 px-3 py-2 text-sm">
                                <span className="min-w-0 break-words text-foreground">
                                  {l.description || "—"}
                                  {order && (
                                    <span className="ml-2 text-xs">
                                      <OrderLink order={order} />
                                    </span>
                                  )}
                                </span>
                                <span className="shrink-0 tabular-nums text-foreground">{formatAmount(l.amount)}</span>
                              </li>
                            );
                          })}
                        </ul>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              {s.notes && (
                <section className="flex flex-col gap-2">
                  <h3 className="text-sm font-semibold text-foreground">驗算紀錄</h3>
                  <p className="whitespace-pre-wrap break-words rounded-lg bg-muted/40 p-3 text-xs leading-relaxed text-muted-foreground">
                    {s.notes}
                  </p>
                </section>
              )}

              <div className="flex flex-wrap justify-end gap-2">
                {canEdit && s.status === "異常" && (
                  <Button type="button" variant="outline" onClick={() => onMarkReconciled(s)}>
                    確認無誤，改為已對帳
                  </Button>
                )}
                <Dialog.Close asChild>
                  <Button type="button" variant="outline">
                    關閉
                  </Button>
                </Dialog.Close>
              </div>
            </>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
