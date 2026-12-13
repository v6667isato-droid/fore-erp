"use client";

import { useCallback, useEffect, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { supabase } from "@/lib/supabase";
import { cn } from "@/lib/utils";
import { TestriteStatementsTab } from "./testrite-statements-tab";
import { TestriteAlertsTab } from "./testrite-alerts-tab";

type TabId = "statements" | "alerts";

/**
 * 特力（HOLA）對帳：fore-bot 上的 testrite-bot 每月 5 日把銀行電匯對帳單寫成對帳單、
 * 每天檢查已出貨未驗收等異常；這裡負責查看、手動配對、標記已處理。
 * 放在「客戶資料 → 通路管理 → Hola → 對帳」（/channels/<Hola>/statements），分頁記在網址的 testriteTab。
 */
export function TestritePage({ canEdit }: { canEdit: boolean }) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const tab: TabId = searchParams.get("testriteTab") === "alerts" ? "alerts" : "statements";
  const [alertCount, setAlertCount] = useState<number | null>(null);

  const setTab = useCallback(
    (next: TabId) => {
      const params = new URLSearchParams(searchParams.toString());
      if (next === "alerts") params.set("testriteTab", "alerts");
      else params.delete("testriteTab");
      const query = params.toString();
      router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
    },
    [router, pathname, searchParams]
  );

  // 分頁標籤上的待處理數量（進到異常分頁後由分頁自己更新）
  useEffect(() => {
    let cancelled = false;
    void supabase
      .from("testrite_alerts")
      .select("id", { count: "exact", head: true })
      .is("resolved_at", null)
      .then(({ count }) => {
        if (!cancelled && count !== null) setAlertCount(count);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const tabs: { id: TabId; label: string }[] = [
    { id: "statements", label: "對帳單" },
    { id: "alerts", label: alertCount ? `待處理異常（${alertCount}）` : "待處理異常" },
  ];

  return (
    <div className="flex flex-col gap-4">
      <div className="flex gap-1 overflow-x-auto border-b border-border" role="tablist" aria-label="特力對帳分頁">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            onClick={() => setTab(t.id)}
            className={cn(
              "-mb-px whitespace-nowrap rounded-t-md border-b-2 px-4 py-2.5 text-sm font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              tab === t.id
                ? "border-primary text-foreground"
                : "border-transparent text-muted-foreground hover:text-foreground"
            )}
          >
            {t.label}
          </button>
        ))}
      </div>

      {tab === "statements" ? (
        <TestriteStatementsTab canEdit={canEdit} />
      ) : (
        <TestriteAlertsTab canEdit={canEdit} onCountChange={setAlertCount} />
      )}
    </div>
  );
}
