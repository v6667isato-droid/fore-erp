import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { formatPdfAmount, formatPdfDate, orderPdfFilename } from "@/lib/order-pdf/format";
import { fontCoverage, normalizePdfText } from "@/lib/order-pdf/glyphs";
import { splitForLineBreak } from "@/lib/order-pdf/line-break";

function coverage(file: string) {
  const buf = readFileSync(path.resolve(__dirname, "../../../public/fonts", file));
  return fontCoverage(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer);
}

describe("訂單 PDF 格式", () => {
  it("日期與金額不受裝置語系影響", () => {
    expect(formatPdfDate("2026-01-05")).toBe("2026/1/5");
    expect(formatPdfDate(null)).toBe("—");
    expect(formatPdfAmount(1234567)).toBe("1,234,567");
  });

  it("檔名包含單據種類、日期、客戶名稱，並去掉不合法字元", () => {
    expect(orderPdfFilename("order", { orderDate: "2026-01-05", customerName: "王 小/明" })).toBe(
      "Fore Furniture_訂購確認單_20260105_王小明.pdf"
    );
    expect(orderPdfFilename("quotation", { orderDate: null, customerName: "" }, new Date(2026, 0, 9))).toBe(
      "Fore Furniture_報價單_20260109_客戶.pdf"
    );
  });
});

describe("訂單 PDF 字型", () => {
  const main = coverage("NotoSansTC-Regular.ttf");
  const fallback = coverage("NotoSansSC-Fallback.ttf");
  const has = (fn: (cp: number) => boolean, ch: string) => fn(ch.codePointAt(0)!);

  it("繁中字型涵蓋單據用字，簡體字由備援字型補上", () => {
    for (const ch of "訂單櫃檯堃Øø㎝（）「」—~") expect(has(main, ch), ch).toBe(true);
    for (const ch of "这们软") {
      expect(has(main, ch), ch).toBe(false);
      expect(has(fallback, ch), ch).toBe(true);
    }
  });

  it("去掉表情符號並統一換行，其他文字保留", () => {
    expect(normalizePdfText("好的👍🏻\r\n谢谢❤️\t3件", main)).not.toMatch(/[👍🏻\r\t\ufe0f]/u);
    expect(normalizePdfText("好的👍🏻\r\n谢谢\t3件", main)).toBe("好的\n谢谢 3件");
  });
});

describe("訂單 PDF 換行", () => {
  it("標點不落在行首、開括號不落在行尾", () => {
    expect(splitForLineBreak("標準(F4星)，請用「微濕布」。")).toEqual([
      "標", "準", "(F4", "星)，", "請", "用", "「微", "濕", "布」。",
    ]);
  });

  it("英數不拆開，過長才切", () => {
    expect(splitForLineBreak("W180")).toEqual(["W180"]);
    expect(splitForLineBreak("a".repeat(40)).map((x) => x.length)).toEqual([18, 18, 4]);
  });
});
