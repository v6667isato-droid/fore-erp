"use client";

import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { ExternalLink } from "lucide-react";
import { getSupabaseSession, supabase } from "@/lib/supabase";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { alertKindMeta, daysOpen, formatTaipeiMd, sortAlerts } from "@/lib/testrite-recon";
import { orderHref } from "./testrite-data";

interface AlertRow {
  id: string;
  kind: string;
  external_ref: string;
  order_id: string | null;
  order_number: string | null;
  message: string | null;
  first_seen: string;
  last_seen: string;
  last_notified: string | null;
}

/** 還沒解決的異常，照急迫程度排好 */
async function queryOpenAlerts(): Promise<{ rows: AlertRow[]; error: string | null }> {
  const { data, error } = await supabase
    .from("testrite_alerts")
    .select("id, kind, external_ref, order_id, message, first_seen, last_seen, last_notified, orders(order_number)")
    .is("resolved_at", null);
  if (error) return { rows: [], error: error.message || "載入異常失敗" };
  const rows = (data ?? []).map((a) => ({
    id: a.id,
    kind: a.kind,
    external_ref: a.external_ref,
    order_id: a.order_id,
    order_number: a.orders?.order_number ?? null,
    message: a.message,
    first_seen: a.first_seen,
    last_seen: a.last_seen,
    last_notified: a.last_notified,
  }));
  return { rows: sortAlerts(rows), error: null };
}

/** 待處理異常：每日檢查還沒解決的 A–F。標記「已處理」後，異常一直都在也不會再通知 */
export function TestriteAlertsTab({ canEdit, onCountChange }: { canEdit: boolean; onCountChange: (n: number) => void }) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [alerts, setAlerts] = useState<AlertRow[]>([]);
  const [resolving, setResolving] = useState<AlertRow | null>(null);

  const applyResult = useCallback(
    ({ rows, error: loadError }: { rows: AlertRow[]; error: string | null }) => {
      setLoading(false);
      setError(loadError);
      if (loadError) return;
      setAlerts(rows);
      onCountChange(rows.length);
    },
    [onCountChange]
  );

  const fetchAlerts = useCallback(() => queryOpenAlerts().then(applyResult), [applyResult]);

  useEffect(() => {
    let cancelled = false;
    void queryOpenAlerts().then((result) => {
      if (!cancelled) applyResult(result);
    });
    return () => {
      cancelled = true;
    };
  }, [applyResult]);

  async function resolve(a: AlertRow) {
    const { data: sessionData } = await getSupabaseSession();
    const { data, error: updateError } = await supabase
      .from("testrite_alerts")
      .update({
        resolved_at: new Date().toISOString(),
        resolution: "manual",
        resolved_by: sessionData.session?.user.id ?? null,
      })
      .eq("id", a.id)
      .is("resolved_at", null)
      .select("id");
    if (updateError) {
      toast.error(updateError.message || "更新失敗");
      return;
    }
    toast.success(data?.length ? "已標記為已處理" : "這個異常已經解除了");
    void fetchAlerts();
  }

  if (loading && alerts.length === 0) {
    return <p className="py-10 text-center text-sm text-muted-foreground">載入中…</p>;
  }
  if (error) {
    return (
      <div className="flex flex-col items-center gap-3 py-10 text-center">
        <p className="text-sm text-red-600 dark:text-red-400">{error}</p>
        <Button variant="outline" onClick={() => void fetchAlerts()}>
          重新載入
        </Button>
      </div>
    );
  }
  if (alerts.length === 0) {
    return <p className="py-10 text-center text-sm text-muted-foreground">目前沒有待處理的異常 👍</p>;
  }

  // 依種類分組（sortAlerts 已經照急迫程度排好）
  const groups: { kind: string; items: AlertRow[] }[] = [];
  for (const a of alerts) {
    const last = groups[groups.length - 1];
    if (last && last.kind === a.kind) last.items.push(a);
    else groups.push({ kind: a.kind, items: [a] });
  }

  return (
    <div className="flex flex-col gap-4">
      <p className="text-xs text-muted-foreground">
        每日檢查發現、還沒解決的異常。異常消失（例如店家補驗收了）會自動解除；按「已處理」後，只要異常一直都在就不會再推播。
      </p>
      {groups.map((g) => {
        const meta = alertKindMeta(g.kind);
        return (
          <section key={g.kind} className="flex flex-col gap-2">
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
              <h3 className="text-sm font-semibold text-foreground">
                {meta.code}. {meta.label}
                <span className="ml-1 font-normal text-muted-foreground">（{g.items.length}）</span>
              </h3>
              {meta.action && <span className="text-xs text-muted-foreground">{meta.action}</span>}
            </div>
            <ul className="flex flex-col divide-y divide-border rounded-lg border border-border bg-card">
              {g.items.map((a) => (
                <li key={a.id} className="flex flex-col gap-2 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex min-w-0 flex-col gap-1">
                    <p className="break-words text-sm text-foreground">{a.message || a.external_ref}</p>
                    <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
                      <span>第一次發現 {formatTaipeiMd(a.first_seen)}（{daysOpen(a.first_seen)} 天）</span>
                      <span>最近檢查 {formatTaipeiMd(a.last_seen)}</span>
                      {a.order_id && (
                        <a
                          href={orderHref(a.order_id)}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 text-foreground underline underline-offset-2 hover:text-primary"
                        >
                          {a.order_number ?? "ERP 訂單"}
                          <ExternalLink className="h-3 w-3" />
                        </a>
                      )}
                    </p>
                  </div>
                  {canEdit && (
                    <Button
                      type="button"
                      variant="outline"
                      className="h-8 shrink-0 self-start px-2.5 text-xs sm:self-center"
                      onClick={() => setResolving(a)}
                    >
                      已處理
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          </section>
        );
      })}

      <ConfirmDialog
        open={resolving !== null}
        onOpenChange={(open) => !open && setResolving(null)}
        title="標記為已處理？"
        description={
          resolving && (
            <>
              <span className="block text-foreground">{resolving.message || resolving.external_ref}</span>
              <span className="mt-2 block">
                標記後就不會再推播這個異常。如果異常消失超過 3 天後又出現，會當成新的異常再通知。
              </span>
            </>
          )
        }
        confirmLabel="已處理"
        onConfirm={async () => {
          if (resolving) await resolve(resolving);
        }}
      />
    </div>
  );
}
