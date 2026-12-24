import { describe, expect, it } from "vitest";
import {
  TESTRITE_ORDER_PDF_URL_REFRESH_MS,
  TESTRITE_ORDER_PDF_URL_SECONDS,
  formatPdfPageCount,
  testriteOrderPdfFileName,
  testriteOrderPdfKindLabel,
  testritePoForLookup,
} from "@/lib/testrite-order-pdfs";

describe("testritePoForLookup", () => {
  it("10 位數的 PO 號照樣回傳", () => {
    expect(testritePoForLookup("1105707574")).toBe("1105707574");
  });

  it("全形數字、空白會先整理", () => {
    expect(testritePoForLookup(" １１０５７０７５７４ ")).toBe("1105707574");
    expect(testritePoForLookup("11057 07574")).toBe("1105707574");
  });

  it("沒填或不是 10 位數就不查", () => {
    expect(testritePoForLookup(null)).toBeNull();
    expect(testritePoForLookup(undefined)).toBeNull();
    expect(testritePoForLookup("")).toBeNull();
    expect(testritePoForLookup("110570757")).toBeNull();
    expect(testritePoForLookup("11057075740")).toBeNull();
    expect(testritePoForLookup("SH-20261224")).toBeNull();
  });
});

describe("testriteOrderPdfKindLabel", () => {
  it("兩種特力訂單", () => {
    expect(testriteOrderPdfKindLabel("訂貨單")).toBe("店內訂貨單");
    expect(testriteOrderPdfKindLabel("廠送PO單")).toBe("廠送PO單（直送客人）");
  });

  it("沒看過的種類照原文顯示，空的顯示「特力訂單」", () => {
    expect(testriteOrderPdfKindLabel("其他")).toBe("其他");
    expect(testriteOrderPdfKindLabel("")).toBe("特力訂單");
  });
});

describe("formatPdfPageCount", () => {
  it("有頁數才顯示", () => {
    expect(formatPdfPageCount(2)).toBe("2 頁");
    expect(formatPdfPageCount(0)).toBe("");
    expect(formatPdfPageCount(null)).toBe("");
    expect(formatPdfPageCount(Number.NaN)).toBe("");
  });
});

describe("其他", () => {
  it("下載檔名帶 PO 號", () => {
    expect(testriteOrderPdfFileName("1053334890")).toBe("特力訂單-1053334890.pdf");
  });

  it("連結在過期前就換新", () => {
    expect(TESTRITE_ORDER_PDF_URL_REFRESH_MS).toBeGreaterThan(0);
    expect(TESTRITE_ORDER_PDF_URL_REFRESH_MS).toBeLessThan(TESTRITE_ORDER_PDF_URL_SECONDS * 1000);
  });
});
