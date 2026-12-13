import { describe, expect, it } from "vitest";
import {
  alertKindMeta,
  countUnmatchedGoods,
  daysOpen,
  extractPoNumbers,
  formatAmount,
  formatTaipeiMd,
  formatYm,
  goodsLineState,
  groupDeductions,
  isTestriteStatement,
  rankMatchCandidates,
  receiptDateOf,
  sortAlerts,
  statementStatusLabel,
  storeOf,
  summarizeStatement,
  type MatchableOrder,
  type TestriteLine,
} from "@/lib/testrite-recon";

const line = (id: string, line_type: string, amount: number, extra: Partial<TestriteLine> = {}): TestriteLine => ({
  id,
  line_type,
  amount,
  order_id: null,
  description: null,
  external_ref: null,
  ...extra,
});

// 12/01 匯款（規格的測試資料）
const DEC = [
  line("g1", "goods", 21_540, { order_id: "o678", external_ref: "1053334678", description: "1B21 HOLA桃園南崁店 PO#1053334678（驗收 2026-06-10，發票 AB00000103）" }),
  line("g2", "goods", 29_941, { external_ref: "1053334597", description: "1B30 HOLA台中大墩店 PO#1053334597（驗收 2026-06-29，發票 AB00000104）" }),
  line("f1", "platform_fee", -898, { description: "20260901平台交易費" }),
  line("r1", "remit_fee", -10),
  line("f2", "platform_fee", -449, { description: "20261001平台交易費" }),
];

describe("對帳單彙總", () => {
  it("應付、扣款合計、差額", () => {
    expect(summarizeStatement(DEC, 50_124)).toEqual({ goods: 51_481, deductions: -1_357, diff: 0 });
    expect(summarizeStatement(DEC, 50_000).diff).toBe(-124);
    expect(summarizeStatement(DEC, null).diff).toBeNull();
  });

  it("扣款依類型分組、固定順序", () => {
    const groups = groupDeductions([...DEC, line("p1", "delivery_penalty", -13_223), line("s1", "setup_fee", -263)]);
    expect(groups.map((g) => [g.label, g.total, g.lines.length])).toEqual([
      ["平台交易費", -1_347, 2],
      ["設定費", -263, 1],
      ["到貨率扣款", -13_223, 1],
      ["匯費", -10, 1],
    ]);
  });

  it("狀態、對帳單來源", () => {
    expect(statementStatusLabel("已收款")).toBe("已對帳");
    expect(statementStatusLabel("異常")).toBe("異常");
    expect(isTestriteStatement("testrite:2026-12-01:50134")).toBe(true);
    expect(isTestriteStatement(null)).toBe(false);
  });
});

describe("貨款行", () => {
  const order = (id: string, po: string | null, extra: Partial<MatchableOrder> = {}): MatchableOrder => ({
    id,
    order_number: `ORD-${id}`,
    external_po_number: po,
    ...extra,
  });

  it("驗收日期、店別", () => {
    expect(receiptDateOf(DEC[0].description)).toBe("2026-06-10");
    expect(receiptDateOf("20260901平台交易費")).toBeNull();
    expect(storeOf(DEC[0].description)).toBe("桃園南崁店");
    expect(storeOf("PO#1053334678")).toBeNull();
  });

  it("已連訂單／ERP 補了 PO 號／ERP 上線前／對不到", () => {
    const o678 = order("o678", "1053334678");
    const o597 = order("o597", "1053334597");
    const byId = new Map([[o678.id, o678]]);
    expect(goodsLineState(DEC[0], byId, new Map())).toEqual({ kind: "linked", order: o678 });
    expect(goodsLineState(DEC[1], byId, new Map())).toEqual({ kind: "unmatched" });
    expect(goodsLineState(DEC[1], byId, new Map([["1053334597", o597]]))).toEqual({ kind: "po_found", order: o597 });
    const early = line("g9", "goods", 69_421, { external_ref: "1105665681", description: "1B08 HOLA高雄左營店 PO#1105665681（驗收 2025-12-25，發票 X）" });
    expect(goodsLineState(early, byId, new Map())).toEqual({ kind: "pre_erp", receiptDate: "2025-12-25" });
    // ERP 上線前、對不到的不算要處理；對到 PO 但還沒配對的要算
    expect(countUnmatchedGoods([...DEC, early], byId, new Map())).toBe(1);
    expect(countUnmatchedGoods([...DEC, early], byId, new Map([["1053334597", o597]]))).toBe(1);
  });

  it("備註的 PO 號", () => {
    expect(extractPoNumbers("訂單編號：1053334905\n訂單編號 : 1053334574 訂單編號:1053334905")).toEqual(["1053334905", "1053334574"]);
    expect(extractPoNumbers("再補訂單編號")).toEqual([]);
    expect(extractPoNumbers("訂單編號：12345678901")).toEqual([]);
  });

  it("手動配對候選：備註有 PO、金額相同的優先，有別的 PO 號的排最後", () => {
    const orders = [
      order("a", null, { order_date: "2026-11-01" }),
      order("b", "1999999999", { channel_total: 29_941, order_date: "2026-12-01" }),
      order("c", null, { channel_total: 29_941, order_date: "2026-10-01" }),
      order("d", null, { internal_notes: "訂單編號：1053334597", order_date: "2026-09-01" }),
      order("e", "1053334597", { order_date: "2026-08-01" }),
    ];
    const ranked = rankMatchCandidates(orders, "1053334597", 29_941);
    expect(ranked.map((c) => c.order.id)).toEqual(["d", "c", "a", "e", "b"]);
    expect(ranked.find((c) => c.order.id === "b")?.otherPo).toBe("1999999999");
    expect(ranked.find((c) => c.order.id === "e")?.otherPo).toBeNull();
    expect(rankMatchCandidates(orders, "1053334597", 29_941, "ord-c").map((c) => c.order.id)).toEqual(["c"]);
    expect(rankMatchCandidates(orders, "1053334597", 29_941, "1999").map((c) => c.order.id)).toEqual(["b"]);
  });
});

describe("待處理異常", () => {
  it("最急的排前面，同類照第一次發現的時間", () => {
    const alerts = [
      { kind: "received_no_invoice", first_seen: "2026-12-01T00:00:00Z" },
      { kind: "missing_in_erp", first_seen: "2026-12-02T00:00:00Z" },
      { kind: "shipped_not_received", first_seen: "2026-12-05T00:00:00Z" },
      { kind: "shipped_not_received", first_seen: "2026-12-03T00:00:00Z" },
    ];
    expect(sortAlerts(alerts).map((a) => `${a.kind}@${a.first_seen.slice(8, 10)}`)).toEqual([
      "shipped_not_received@03",
      "shipped_not_received@05",
      "missing_in_erp@02",
      "received_no_invoice@01",
    ]);
    expect(alertKindMeta("shipped_not_received")).toMatchObject({ code: "A", label: "已出貨未驗收" });
    expect(alertKindMeta("unknown").label).toBe("unknown");
  });

  it("天數照台北日期算", () => {
    // 台北 12/11 00:46 第一次看到，台北 12/13 23:00 → 2 天；UTC 還是 12/10，不能算成 3 天
    expect(daysOpen("2026-12-10T16:46:00Z", new Date("2026-12-13T15:00:00Z"))).toBe(2);
    expect(daysOpen("2026-12-11T16:46:00Z", new Date("2026-12-13T15:00:00Z"))).toBe(1);
    expect(formatTaipeiMd("2026-12-11T16:46:22Z")).toBe("12/12");
  });
});

describe("格式", () => {
  it("金額、年月", () => {
    expect(formatAmount(-1357)).toBe("−1,357");
    expect(formatAmount(50124)).toBe("50,124");
    expect(formatAmount(null)).toBe("—");
    expect(formatYm("2026-07-01")).toBe("2026/07");
  });
});
