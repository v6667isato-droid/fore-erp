/**
 * 特力（HOLA）對帳頁面用的純函式：對帳單金額彙總、扣款分組、貨款行配對狀態、每日檢查異常的說明。
 * 資料由 fore-bot 主機上的 testrite-bot 寫入（channel_statements external_ref = "testrite:…"、testrite_alerts），
 * 這裡只負責顯示與手動處理，判斷規則和 testrite-bot 保持一致。
 */

/** ERP 第一張訂單的日期：在這之前驗收的 PO，ERP 本來就沒有訂單（同 testrite-bot/lib/monthly.mjs 的 ERP_START_DATE） */
export const TESTRITE_ERP_START_DATE = "2026-03-16";

/** 特力對帳單的 external_ref 前綴（每筆匯款一張） */
export const TESTRITE_STATEMENT_PREFIX = "testrite:";

export function isTestriteStatement(externalRef: string | null | undefined): boolean {
  return String(externalRef ?? "").startsWith(TESTRITE_STATEMENT_PREFIX);
}

export type TestriteLineType =
  | "goods"
  | "platform_fee"
  | "setup_fee"
  | "delivery_penalty"
  | "penalty_refund"
  | "adjustment"
  | "remit_fee";

export interface TestriteLine {
  id: string;
  line_type: string;
  order_id: string | null;
  description: string | null;
  amount: number;
  external_ref: string | null;
}

export const LINE_TYPE_LABEL: Record<string, string> = {
  goods: "貨款",
  platform_fee: "平台交易費",
  setup_fee: "設定費",
  delivery_penalty: "到貨率扣款",
  penalty_refund: "扣款退回",
  adjustment: "其他",
  remit_fee: "匯費",
};

/** 扣款分組的顯示順序 */
const DEDUCTION_ORDER = ["platform_fee", "setup_fee", "delivery_penalty", "penalty_refund", "adjustment", "remit_fee"];

/** 狀態顯示：月結驗算通過寫「已收款」，畫面上叫「已對帳」 */
export function statementStatusLabel(status: string): string {
  return status === "已收款" ? "已對帳" : status;
}

export interface StatementSummary {
  goods: number;
  /** 扣款合計（負數） */
  deductions: number;
  /** 實收 −（應付＋扣款）；明細加總對得上實收時是 0。實收還沒有時是 null */
  diff: number | null;
}

/** 應付（貨款）、扣款合計、差額 */
export function summarizeStatement(lines: TestriteLine[], paidAmount: number | null): StatementSummary {
  let goods = 0;
  let deductions = 0;
  for (const l of lines) {
    if (l.line_type === "goods") goods += Number(l.amount);
    else deductions += Number(l.amount);
  }
  return { goods, deductions, diff: paidAmount === null ? null : paidAmount - (goods + deductions) };
}

export interface DeductionGroup {
  type: string;
  label: string;
  total: number;
  lines: TestriteLine[];
}

/** 扣款依類型分組（固定順序，沒有的類型不列；不認得的類型排最後） */
export function groupDeductions(lines: TestriteLine[]): DeductionGroup[] {
  const groups = new Map<string, DeductionGroup>();
  for (const l of lines) {
    if (l.line_type === "goods") continue;
    if (!groups.has(l.line_type)) {
      groups.set(l.line_type, { type: l.line_type, label: LINE_TYPE_LABEL[l.line_type] ?? l.line_type, total: 0, lines: [] });
    }
    const g = groups.get(l.line_type)!;
    g.total += Number(l.amount);
    g.lines.push(l);
  }
  const rank = (t: string) => {
    const i = DEDUCTION_ORDER.indexOf(t);
    return i === -1 ? DEDUCTION_ORDER.length : i;
  };
  return [...groups.values()].sort((a, b) => rank(a.type) - rank(b.type));
}

/** 貨款行說明裡的驗收日期：「…PO#1053334678（驗收 2026-06-10，發票 …）」→ "2026-06-10" */
export function receiptDateOf(description: string | null | undefined): string | null {
  const m = String(description ?? "").match(/驗收\s*(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : null;
}

/** 貨款行說明的店別：「1B21 HOLA桃園南崁店 PO#…」→「桃園南崁店」 */
export function storeOf(description: string | null | undefined): string | null {
  const head = String(description ?? "").split(/\s*PO#/)[0].trim();
  if (!head) return null;
  const store = head.replace(/^\d[0-9A-Z]{2,4}\s+/, "").replace(/^HOLA\s*/i, "").trim();
  return store || null;
}

export interface MatchableOrder {
  id: string;
  order_number: string;
  external_po_number: string | null;
  internal_notes?: string | null;
  /** 給 HOLA 的含稅金額（channel_unit_price × 數量 加總）；有商品沒填通路價時是 null */
  channel_total?: number | null;
  payment_status?: string | null;
  status?: string | null;
  order_date?: string | null;
  shipped_date?: string | null;
}

export type GoodsLineState<O extends MatchableOrder = MatchableOrder> =
  /** 對帳單已經連到 ERP 訂單 */
  | { kind: "linked"; order: O | null }
  /** 對帳單沒連，但 ERP 現在有 external_po_number 相同的訂單（例如之後才補 PO 號）：一鍵就能配對 */
  | { kind: "po_found"; order: O }
  /** ERP 上線前驗收的 PO，本來就沒有訂單 */
  | { kind: "pre_erp"; receiptDate: string }
  /** 對不到 ERP 訂單 */
  | { kind: "unmatched" };

export function goodsLineState<O extends MatchableOrder>(
  line: TestriteLine,
  ordersById: Map<string, O>,
  ordersByPo: Map<string, O>,
): GoodsLineState<O> {
  if (line.order_id) return { kind: "linked", order: ordersById.get(line.order_id) ?? null };
  const byPo = line.external_ref ? ordersByPo.get(line.external_ref) : undefined;
  if (byPo) return { kind: "po_found", order: byPo };
  const receiptDate = receiptDateOf(line.description);
  if (receiptDate && receiptDate < TESTRITE_ERP_START_DATE) return { kind: "pre_erp", receiptDate };
  return { kind: "unmatched" };
}

/** 對帳單裡對不到 ERP 訂單、要人工處理的貨款行數（ERP 上線前的不算） */
export function countUnmatchedGoods<O extends MatchableOrder>(
  lines: TestriteLine[],
  ordersById: Map<string, O>,
  ordersByPo: Map<string, O>,
): number {
  return lines.filter((l) => {
    if (l.line_type !== "goods") return false;
    const kind = goodsLineState(l, ordersById, ordersByPo).kind;
    return kind === "unmatched" || kind === "po_found";
  }).length;
}

/** 和 testrite-bot 一樣的規則：「訂單編號」後面接 10 位數，冒號可有可無、全形半形都可 */
const PO_IN_NOTES = /訂單編號\s*[:：]?\s*(\d{10})(?!\d)/g;

export function extractPoNumbers(notes: string | null | undefined): string[] {
  const found: string[] = [];
  for (const m of String(notes ?? "").matchAll(PO_IN_NOTES)) {
    if (!found.includes(m[1])) found.push(m[1]);
  }
  return found;
}

export interface MatchCandidate<O extends MatchableOrder = MatchableOrder> {
  order: O;
  /** 備註寫了這個 PO 號 */
  notesHasPo: boolean;
  /** ERP 通路價合計和這行貨款相同 */
  amountMatches: boolean;
  /** 已經有別的 PO 號：不能配對（避免把兩張 PO 混在一張訂單） */
  otherPo: string | null;
}

/**
 * 手動配對的候選訂單：備註有這個 PO、金額相同的排前面；已經有別的 PO 號的排最後（不能選）。
 * search 會比對訂單編號、PO 號和備註。
 */
export function rankMatchCandidates<O extends MatchableOrder>(
  orders: O[],
  po: string,
  amount: number,
  search = "",
): MatchCandidate<O>[] {
  const q = search.trim().toLowerCase();
  const list = orders
    .filter((o) => {
      if (!q) return true;
      return [o.order_number, o.external_po_number, o.internal_notes].some((v) => String(v ?? "").toLowerCase().includes(q));
    })
    .map((order) => ({
      order,
      notesHasPo: extractPoNumbers(order.internal_notes).includes(po),
      amountMatches: order.channel_total != null && Math.round(order.channel_total) === Math.round(amount),
      otherPo: order.external_po_number && order.external_po_number !== po ? order.external_po_number : null,
    }));
  const score = (c: MatchCandidate<O>) => (c.otherPo ? 100 : 0) - (c.notesHasPo ? 2 : 0) - (c.amountMatches ? 1 : 0);
  return list.sort(
    (a, b) => score(a) - score(b) || String(b.order.order_date ?? "").localeCompare(String(a.order.order_date ?? "")),
  );
}

// ---- 待處理異常 ----

export interface AlertKindMeta {
  code: string;
  label: string;
  /** 該怎麼處理 */
  action: string;
}

export const ALERT_KIND_META: Record<string, AlertKindMeta> = {
  shipped_not_received: { code: "A", label: "已出貨未驗收", action: "聯絡店家補驗收；8 週內的訂單可以申請不扣款" },
  cancelled_in_production: { code: "F", label: "特力已取消，ERP 還在做", action: "確認是否停工，或和店家確認是否重新下單" },
  delivery_penalty: { code: "E", label: "到貨率扣款", action: "到「每週到貨率暨延誤交貨扣款明細表」確認是哪張 PO；8 週內可申請不扣款" },
  missing_in_erp: { code: "D", label: "特力有、ERP 沒有", action: "到 ERP 建立訂單，內部備註寫「訂單編號：PO 號」" },
  received_no_invoice: { code: "C", label: "已驗收未開發票", action: "開發票；越晚開，入帳和收款就越晚" },
  due_not_shipped: { code: "B", label: "交期快到還沒出貨", action: "提早改期或趕工，避免被扣 20%" },
};

/** 顯示順序：最急的（已出貨未驗收）在前 */
const ALERT_ORDER = ["shipped_not_received", "cancelled_in_production", "delivery_penalty", "missing_in_erp", "received_no_invoice", "due_not_shipped"];

export function alertKindMeta(kind: string): AlertKindMeta {
  return ALERT_KIND_META[kind] ?? { code: "?", label: kind, action: "" };
}

export interface AlertLike {
  kind: string;
  first_seen: string;
}

export function sortAlerts<A extends AlertLike>(alerts: A[]): A[] {
  const rank = (k: string) => {
    const i = ALERT_ORDER.indexOf(k);
    return i === -1 ? ALERT_ORDER.length : i;
  };
  return [...alerts].sort((a, b) => rank(a.kind) - rank(b.kind) || a.first_seen.localeCompare(b.first_seen));
}

/** 從第一次發現到 now 過了幾天（台北日期相減） */
export function daysOpen(firstSeen: string, now: Date = new Date()): number {
  const day = (d: Date) => {
    const t = new Date(d.getTime() + 8 * 3_600_000);
    return Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate());
  };
  return Math.max(0, Math.round((day(now) - day(new Date(firstSeen))) / 86_400_000));
}

// ---- 格式 ----

export function formatAmount(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return "—";
  const v = Math.round(Number(n));
  return `${v < 0 ? "−" : ""}${Math.abs(v).toLocaleString("en-US")}`;
}

/** "2026-07-01" → "2026/07" */
export function formatYm(date: string | null | undefined): string {
  return date ? `${date.slice(0, 4)}/${date.slice(5, 7)}` : "—";
}

/** "2026-12-01" → "2026/12/01" */
export function formatYmd(date: string | null | undefined): string {
  return date ? date.slice(0, 10).replaceAll("-", "/") : "—";
}

/** timestamptz → 台北日期 "12/11" */
export function formatTaipeiMd(ts: string | null | undefined): string {
  if (!ts) return "—";
  const t = new Date(new Date(ts).getTime() + 8 * 3_600_000);
  return `${t.getUTCMonth() + 1}/${t.getUTCDate()}`;
}
