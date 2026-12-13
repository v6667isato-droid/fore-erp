import { describe, expect, it } from "vitest";
import {
  CHANNEL_ORDER_NUMBER_MAX_LENGTH,
  channelOrderNumberHint,
  isHolaChannel,
  normalizeChannelOrderNumber,
  validateChannelOrderNumber,
} from "@/lib/channel-order-number";

describe("normalizeChannelOrderNumber", () => {
  it("全形數字轉半形、去掉空白（含全形空白）", () => {
    expect(normalizeChannelOrderNumber(" １１０５７１２６７５ ")).toBe("1105712675");
    expect(normalizeChannelOrderNumber("1105 712　675")).toBe("1105712675");
  });

  it("保留開頭 0 和英文", () => {
    expect(normalizeChannelOrderNumber("００12")).toBe("0012");
    expect(normalizeChannelOrderNumber("ＡＢ-12")).toBe("AB-12");
  });

  it("沒有填回傳空字串", () => {
    expect(normalizeChannelOrderNumber(null)).toBe("");
    expect(normalizeChannelOrderNumber(undefined)).toBe("");
    expect(normalizeChannelOrderNumber("   ")).toBe("");
  });
});

describe("isHolaChannel / channelOrderNumberHint", () => {
  it("名稱不分大小寫", () => {
    expect(isHolaChannel("Hola")).toBe(true);
    expect(isHolaChannel(" HOLA ")).toBe(true);
    expect(isHolaChannel("謝木木工作室")).toBe(false);
    expect(isHolaChannel(null)).toBe(false);
  });

  it("特力提示 10 位數，其他通路提示可留空", () => {
    expect(channelOrderNumberHint("Hola")).toContain("10 位數");
    expect(channelOrderNumberHint("謝木木工作室")).toContain("沒有就留空");
  });
});

describe("validateChannelOrderNumber", () => {
  it("空白一律通過", () => {
    expect(validateChannelOrderNumber("", "Hola")).toBeNull();
    expect(validateChannelOrderNumber("", null)).toBeNull();
  });

  it("特力：要剛好 10 位數字", () => {
    expect(validateChannelOrderNumber("1105712675", "Hola")).toBeNull();
    expect(validateChannelOrderNumber("110571267", "Hola")).toBe("特力 PO 號是 10 位數（現在 9 位）");
    expect(validateChannelOrderNumber("11057126750", "Hola")).toBe("特力 PO 號是 10 位數（現在 11 位）");
    expect(validateChannelOrderNumber("PO11057126", "Hola")).toBe("特力 PO 號只能是數字");
  });

  it("其他通路：格式不限，只限長度", () => {
    expect(validateChannelOrderNumber("XM-2026-001", "謝木木工作室")).toBeNull();
    expect(validateChannelOrderNumber("a".repeat(CHANNEL_ORDER_NUMBER_MAX_LENGTH), null)).toBeNull();
    expect(validateChannelOrderNumber("a".repeat(CHANNEL_ORDER_NUMBER_MAX_LENGTH + 1), null)).toContain("最多");
  });
});
