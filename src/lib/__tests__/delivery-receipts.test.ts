import { describe, expect, it } from "vitest";
import {
  DELIVERY_RECEIPT_FILE_NAME_MAX,
  DELIVERY_RECEIPT_MAX_BYTES,
  canDeleteDeliveryReceipt,
  classifyDeliveryReceiptFile,
  countDeliveryReceiptsByOrder,
  deliveryReceiptStoragePath,
  formatDeliveryReceiptTime,
  formatFileSize,
  normalizeDeliveryReceiptFileName,
  validateDeliveryReceiptFile,
} from "@/lib/delivery-receipts";

describe("classifyDeliveryReceiptFile", () => {
  it("照片和 PDF 依 MIME 判斷", () => {
    expect(classifyDeliveryReceiptFile("a.jpg", "image/jpeg")).toEqual({ mime: "image/jpeg", ext: "jpg", kind: "image" });
    expect(classifyDeliveryReceiptFile("a.png", "image/png")?.kind).toBe("image");
    expect(classifyDeliveryReceiptFile("簽收.pdf", "application/pdf")).toEqual({
      mime: "application/pdf",
      ext: "pdf",
      kind: "pdf",
    });
  });

  it("手機沒給 type 時看副檔名（HEIC 常見）", () => {
    expect(classifyDeliveryReceiptFile("IMG_0001.HEIC", "")).toEqual({ mime: "image/heic", ext: "heic", kind: "image" });
    expect(classifyDeliveryReceiptFile("scan.PDF", "")?.mime).toBe("application/pdf");
  });

  it("不支援的檔案回傳 null", () => {
    expect(classifyDeliveryReceiptFile("a.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document")).toBeNull();
    expect(classifyDeliveryReceiptFile("a.gif", "image/gif")).toBeNull();
    expect(classifyDeliveryReceiptFile("noext", "")).toBeNull();
  });
});

describe("validateDeliveryReceiptFile", () => {
  it("可以上傳時回傳 null", () => {
    expect(validateDeliveryReceiptFile({ name: "a.jpg", type: "image/jpeg", size: 1000 })).toBeNull();
    expect(validateDeliveryReceiptFile({ name: "a.pdf", type: "application/pdf", size: DELIVERY_RECEIPT_MAX_BYTES })).toBeNull();
  });

  it("類型不對、空檔、超過 10 MB 都說明原因", () => {
    expect(validateDeliveryReceiptFile({ name: "a.zip", type: "application/zip", size: 10 })).toContain("只能上傳照片");
    expect(validateDeliveryReceiptFile({ name: "a.jpg", type: "image/jpeg", size: 0 })).toContain("空的");
    const msg = validateDeliveryReceiptFile({ name: "大.pdf", type: "application/pdf", size: DELIVERY_RECEIPT_MAX_BYTES + 1 });
    expect(msg).toContain("大.pdf");
    expect(msg).toContain("超過 10 MB");
    expect(msg).toContain("10.1 MB");
  });
});

describe("deliveryReceiptStoragePath", () => {
  it("第一層是訂單 id", () => {
    expect(deliveryReceiptStoragePath("order-1", "uuid-2", "jpg")).toBe("order-1/uuid-2.jpg");
  });
});

describe("normalizeDeliveryReceiptFileName", () => {
  it("去掉路徑和空白，空的給預設名", () => {
    expect(normalizeDeliveryReceiptFileName("  C:\\fakepath\\簽收.jpg ", "jpg")).toBe("簽收.jpg");
    expect(normalizeDeliveryReceiptFileName("   ", "pdf")).toBe("簽收單.pdf");
  });

  it("太長的保留副檔名", () => {
    const out = normalizeDeliveryReceiptFileName(`${"a".repeat(300)}.jpeg`, "jpg");
    expect(out.length).toBeLessThanOrEqual(DELIVERY_RECEIPT_FILE_NAME_MAX);
    expect(out.endsWith("….jpeg")).toBe(true);
  });
});

describe("canDeleteDeliveryReceipt", () => {
  it("上傳的人本人可以刪", () => {
    expect(canDeleteDeliveryReceipt({ uploadedBy: "u1", currentUserId: "u1", role: "staff" })).toBe(true);
  });
  it("admin／manager 可以刪別人的（大小寫、空白不影響）", () => {
    expect(canDeleteDeliveryReceipt({ uploadedBy: "u1", currentUserId: "u2", role: " Admin " })).toBe(true);
    expect(canDeleteDeliveryReceipt({ uploadedBy: "u1", currentUserId: "u2", role: "manager" })).toBe(true);
  });
  it("其他員工、沒登入、上傳者不明都不行", () => {
    expect(canDeleteDeliveryReceipt({ uploadedBy: "u1", currentUserId: "u2", role: "staff" })).toBe(false);
    expect(canDeleteDeliveryReceipt({ uploadedBy: "u1", currentUserId: null, role: null })).toBe(false);
    expect(canDeleteDeliveryReceipt({ uploadedBy: null, currentUserId: null, role: "staff" })).toBe(false);
  });
});

describe("formatFileSize／formatDeliveryReceiptTime", () => {
  it("KB／MB", () => {
    expect(formatFileSize(0)).toBe("0 KB");
    expect(formatFileSize(300)).toBe("1 KB");
    expect(formatFileSize(512 * 1024)).toBe("512 KB");
    expect(formatFileSize(3.25 * 1024 * 1024)).toBe("3.3 MB");
  });
  it("轉成台北時間", () => {
    expect(formatDeliveryReceiptTime("2026-12-13T16:05:00Z")).toBe("2026/12/14 00:05");
    expect(formatDeliveryReceiptTime("not a date")).toBe("");
  });
});

describe("countDeliveryReceiptsByOrder", () => {
  it("依訂單算份數", () => {
    const m = countDeliveryReceiptsByOrder([{ order_id: "a" }, { order_id: "b" }, { order_id: "a" }]);
    expect(m.get("a")).toBe(2);
    expect(m.get("b")).toBe(1);
    expect(m.get("c")).toBeUndefined();
  });
});
