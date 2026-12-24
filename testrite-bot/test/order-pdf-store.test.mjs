// 特力訂單 PDF 放進 ERP（第 3 步）：比對版本、放檔、換版、刪舊檔、演練不寫。
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startMockErp } from "./mock-erp.mjs";
import { createErpClient } from "../lib/erp.mjs";
import {
  ORDER_PDFS_BUCKET,
  checkOrderPdf,
  orderPdfStoragePath,
  parseUploadSpec,
  planOrderPdfStore,
  storeOrderPdf,
} from "../lib/order-pdf-store.mjs";
import { formatUploadReport, parseUploadSpecs, runOrderPdfUpload } from "../order-pdf-upload.mjs";

const KEY = "test-service-key";

/** 假的 PDF：pages 頁，text 不同內容就不同 */
function fakePdf(pages, text = "a") {
  const objects = Array.from({ length: pages }, (_, i) => `${i + 3} 0 obj << /Type /Page /Parent 2 0 R >> endobj`).join("\n");
  return Buffer.from(`%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Count ${pages} >> endobj\n${objects}\n% ${text}\n%%EOF\n`, "latin1");
}
const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

async function setup(options = {}) {
  const mock = await startMockErp({ key: KEY, ...options });
  const erp = createErpClient({ url: mock.url, key: KEY, retryWaits: [0, 0], onRetry: () => {} });
  return { mock, erp };
}

test("parseUploadSpec：頁面決定種類，檔名要和 PO 對得上", () => {
  assert.deepEqual(parseUploadSpec("PoReport.action:1105707574:output/order-pdfs/1105707574-20261223-230741.pdf"), {
    action: "PoReport.action",
    kind: "訂貨單",
    po: "1105707574",
    file: "output/order-pdfs/1105707574-20261223-230741.pdf",
  });
  assert.equal(parseUploadSpec("DeliveryPoReport.action:1053334890:/tmp/x/1053334890-1.pdf").kind, "廠送PO單");
  assert.throws(() => parseUploadSpec("PoReport.action:1105707574"), /頁面:PO:檔案/);
  assert.throws(() => parseUploadSpec("Other.action:1105707574:1105707574-1.pdf"), /頁面只能是/);
  assert.throws(() => parseUploadSpec("PoReport.action:110570757:110570757-1.pdf"), /10 碼/);
  assert.throws(() => parseUploadSpec("PoReport.action:1105707574:output/order-pdfs/1053334890-1.pdf"), /對不上/);
  assert.throws(() => parseUploadSpec("PoReport.action:1105707574:1105707574-1.txt"), /對不上/);
  assert.throws(() => parseUploadSpec("PoReport.action:1105707574:"), /沒有寫檔案/);
});

test("parseUploadSpecs：至少一張、最多 10 張、PO 不能重複", () => {
  assert.throws(() => parseUploadSpecs([]), /--file/);
  assert.throws(
    () => parseUploadSpecs(["PoReport.action:1105707574:1105707574-1.pdf", "PoReport.action:1105707574:1105707574-2.pdf"]),
    /重複/,
  );
  const many = Array.from({ length: 11 }, (_, i) => `PoReport.action:11057075${String(i).padStart(2, "0")}:11057075${String(i).padStart(2, "0")}-1.pdf`);
  assert.throws(() => parseUploadSpecs(many), /最多 10 張/);
});

test("checkOrderPdf：不是 PDF、空檔、太大、種類不對都擋下", () => {
  assert.doesNotThrow(() => checkOrderPdf({ po: "1105707574", kind: "訂貨單", buffer: fakePdf(1) }));
  assert.throws(() => checkOrderPdf({ po: "1105707574", kind: "訂貨單", buffer: Buffer.from("<html>") }), /不是 PDF/);
  assert.throws(() => checkOrderPdf({ po: "1105707574", kind: "訂貨單", buffer: Buffer.alloc(0) }), /空的/);
  assert.throws(() => checkOrderPdf({ po: "1105707574", kind: "訂貨單", buffer: Buffer.concat([Buffer.from("%PDF-"), Buffer.alloc(20 * 1024 * 1024)]) }), /20 MB/);
  assert.throws(() => checkOrderPdf({ po: "1105707574", kind: "其他", buffer: fakePdf(1) }), /種類/);
  assert.throws(() => checkOrderPdf({ po: "123", kind: "訂貨單", buffer: fakePdf(1) }), /10 碼/);
});

test("planOrderPdfStore：第一次、內容一樣、內容不同", () => {
  assert.deepEqual(planOrderPdfStore(null, { sha256: "a" }), { action: "insert", versionCount: 1 });
  assert.deepEqual(planOrderPdfStore({ sha256: "a", version_count: 2, storage_path: "p" }, { sha256: "a" }), { action: "same", versionCount: 2 });
  assert.deepEqual(planOrderPdfStore({ sha256: "a", version_count: 2, storage_path: "p" }, { sha256: "b" }), {
    action: "replace",
    versionCount: 3,
    oldPath: "p",
  });
});

test("storeOrderPdf：演練不寫；第一次放；一樣只更新確認時間；不同就換版刪舊檔", async () => {
  const { mock, erp } = await setup();
  try {
    const v1 = fakePdf(2, "v1");
    const path1 = orderPdfStoragePath("1053334890", sha(v1));
    assert.match(path1, /^1053334890\/[0-9a-f]{16}\.pdf$/);

    // 演練
    const dry = await storeOrderPdf(erp, { po: "1053334890", kind: "廠送PO單", buffer: v1 });
    assert.equal(dry.action, "insert");
    assert.equal(dry.saved, false);
    assert.equal(dry.pages, 2);
    assert.equal(mock.db.testrite_order_pdfs.length, 0);
    assert.deepEqual(Object.keys(mock.storage), []);
    assert.ok(mock.requests.every((r) => r.method === "GET"), "演練只有讀");

    // 第一次放
    const t1 = new Date("2026-12-24T01:00:00Z");
    const first = await storeOrderPdf(erp, { po: "1053334890", kind: "廠送PO單", buffer: v1, now: t1, save: true });
    assert.equal(first.action, "insert");
    assert.equal(first.saved, true);
    assert.deepEqual(Object.keys(mock.storage), [`${ORDER_PDFS_BUCKET}/${path1}`]);
    assert.ok(mock.storage[`${ORDER_PDFS_BUCKET}/${path1}`].equals(v1));
    const upload = mock.requests.find((r) => r.method === "POST" && r.table === `storage:${ORDER_PDFS_BUCKET}`);
    assert.equal(upload.contentType, "application/pdf");
    const [row] = mock.db.testrite_order_pdfs;
    assert.equal(row.po_number, "1053334890");
    assert.equal(row.kind, "廠送PO單");
    assert.equal(row.storage_path, path1);
    assert.equal(row.sha256, sha(v1));
    assert.equal(row.file_size, v1.length);
    assert.equal(row.page_count, 2);
    assert.equal(row.version_count, 1);
    assert.equal(row.fetched_at, t1.toISOString());
    assert.equal(row.first_fetched_at, t1.toISOString());
    assert.equal("testrite_printed_at" in row, false, "沒給特力的欄位就不寫");

    // 一樣的內容：不放檔，只更新確認時間
    const uploadsBefore = mock.requests.filter((r) => r.method === "POST" && r.table.startsWith("storage:")).length;
    const t2 = new Date("2026-12-25T01:00:00Z");
    const same = await storeOrderPdf(erp, { po: "1053334890", kind: "廠送PO單", buffer: Buffer.from(v1), now: t2, save: true });
    assert.equal(same.action, "same");
    assert.equal(same.path, path1);
    assert.equal(mock.requests.filter((r) => r.method === "POST" && r.table.startsWith("storage:")).length, uploadsBefore);
    assert.equal(mock.db.testrite_order_pdfs[0].checked_at, t2.toISOString());
    assert.equal(mock.db.testrite_order_pdfs[0].fetched_at, t1.toISOString());
    assert.equal(mock.db.testrite_order_pdfs[0].version_count, 1);

    // 內容不同：放新檔、改記錄、刪舊檔
    const v2 = fakePdf(3, "v2");
    const path2 = orderPdfStoragePath("1053334890", sha(v2));
    const dryReplace = await storeOrderPdf(erp, { po: "1053334890", kind: "廠送PO單", buffer: v2 });
    assert.equal(dryReplace.action, "replace");
    assert.equal(dryReplace.versionCount, 2);
    assert.equal(dryReplace.oldPath, path1);
    assert.deepEqual(Object.keys(mock.storage), [`${ORDER_PDFS_BUCKET}/${path1}`], "演練換版也不動檔案");

    const t3 = new Date("2026-12-26T01:00:00Z");
    const replaced = await storeOrderPdf(erp, { po: "1053334890", kind: "廠送PO單", buffer: v2, now: t3, save: true });
    assert.equal(replaced.action, "replace");
    assert.equal(replaced.oldRemoved, true);
    assert.deepEqual(Object.keys(mock.storage), [`${ORDER_PDFS_BUCKET}/${path2}`]);
    assert.equal(mock.db.testrite_order_pdfs.length, 1);
    assert.equal(mock.db.testrite_order_pdfs[0].storage_path, path2);
    assert.equal(mock.db.testrite_order_pdfs[0].version_count, 2);
    assert.equal(mock.db.testrite_order_pdfs[0].page_count, 3);
    assert.equal(mock.db.testrite_order_pdfs[0].fetched_at, t3.toISOString());
    assert.equal(mock.db.testrite_order_pdfs[0].first_fetched_at, t1.toISOString());
  } finally {
    await mock.close();
  }
});

test("storeOrderPdf：有給特力的欄位才寫", async () => {
  const { mock, erp } = await setup();
  try {
    await storeOrderPdf(erp, {
      po: "1105707574",
      kind: "訂貨單",
      buffer: fakePdf(1),
      testrite: { orderDate: "2026-10-24", printedAt: "2026-10-24T06:13:57Z", viewStatus: "Y" },
      save: true,
    });
    const [row] = mock.db.testrite_order_pdfs;
    assert.equal(row.testrite_order_date, "2026-10-24");
    assert.equal(row.testrite_printed_at, "2026-10-24T06:13:57Z");
    assert.equal(row.testrite_view_status, "Y");
  } finally {
    await mock.close();
  }
});

test("storeOrderPdf：寫記錄失敗時清掉剛放的檔；上傳失敗就不寫記錄", async () => {
  {
    const { mock, erp } = await setup();
    try {
      const orig = erp.insert;
      erp.insert = async () => {
        throw new Error("模擬的寫入錯誤");
      };
      await assert.rejects(storeOrderPdf(erp, { po: "1105707574", kind: "訂貨單", buffer: fakePdf(1), save: true }), /模擬的寫入錯誤/);
      erp.insert = orig;
      assert.deepEqual(Object.keys(mock.storage), [], "剛放的檔已清掉");
      assert.equal(mock.db.testrite_order_pdfs.length, 0);
    } finally {
      await mock.close();
    }
  }
  {
    const { mock, erp } = await setup({ failStorage: ["upload"] });
    try {
      await assert.rejects(storeOrderPdf(erp, { po: "1105707574", kind: "訂貨單", buffer: fakePdf(1), save: true }), /上傳失敗/);
      assert.equal(mock.db.testrite_order_pdfs.length, 0);
    } finally {
      await mock.close();
    }
  }
});

test("storeOrderPdf：換版時舊檔刪不掉，記錄照樣換、回報舊檔沒刪", async () => {
  const v1 = fakePdf(1, "v1");
  const { mock, erp } = await setup({ failStorage: ["delete"] });
  try {
    await storeOrderPdf(erp, { po: "1105707574", kind: "訂貨單", buffer: v1, save: true });
    const r = await storeOrderPdf(erp, { po: "1105707574", kind: "訂貨單", buffer: fakePdf(1, "v2"), save: true });
    assert.equal(r.action, "replace");
    assert.equal(r.oldRemoved, false);
    assert.equal(mock.db.testrite_order_pdfs[0].sha256, r.sha256);
    assert.match(formatUploadReport({ save: true, items: [{ po: "1105707574", kind: "訂貨單", fileName: "x.pdf", orders: [], result: r, error: null }] }), /舊檔沒刪掉/);
  } finally {
    await mock.close();
  }
});

test("storeOrderPdf：比對後記錄被改過就不換版，也清掉剛放的檔", async () => {
  const { mock, erp } = await setup();
  try {
    await storeOrderPdf(erp, { po: "1105707574", kind: "訂貨單", buffer: fakePdf(1, "v1"), save: true });
    const realUpdate = erp.update;
    // 模擬：比對完、要改記錄前，別人已經換成另一版
    erp.update = async (table, query, patch) => {
      mock.db.testrite_order_pdfs[0].sha256 = "f".repeat(64);
      return realUpdate(table, query, patch);
    };
    await assert.rejects(storeOrderPdf(erp, { po: "1105707574", kind: "訂貨單", buffer: fakePdf(1, "v2"), save: true }), /被改過/);
    assert.equal(Object.keys(mock.storage).length, 1, "只剩原本那份");
  } finally {
    await mock.close();
  }
});

test("runOrderPdfUpload：讀檔、對 ERP 訂單、演練和寫入的報告", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "order-pdf-upload-"));
  const { mock, erp } = await setup({
    tables: {
      orders: [
        { id: "o1", order_number: "ORD-20261027-1882", external_po_number: "1105707574", deleted_at: null },
        { id: "o2", order_number: "ORD-OLD", external_po_number: "1053334890", deleted_at: "2026-09-01T00:00:00Z" },
      ],
    },
  });
  try {
    fs.writeFileSync(path.join(dir, "1105707574-20261223-230741.pdf"), fakePdf(1, "store"));
    fs.writeFileSync(path.join(dir, "1053334890-20261223-230926.pdf"), fakePdf(2, "delivery"));
    const specs = parseUploadSpecs([
      "PoReport.action:1105707574:1105707574-20261223-230741.pdf",
      "DeliveryPoReport.action:1053334890:1053334890-20261223-230926.pdf",
      "PoReport.action:1105700000:1105700000-missing.pdf",
    ]);

    const dry = await runOrderPdfUpload({ erp, specs, baseDir: dir });
    const dryText = formatUploadReport(dry);
    assert.match(dryText, /演練，不寫 ERP/);
    assert.match(dryText, /1105707574（訂貨單）/);
    assert.match(dryText, /ERP 訂單：ORD-20261027-1882/);
    assert.match(dryText, /1053334890（廠送PO單）[\s\S]*找不到通路訂貨單號/, "刪掉的訂單不算");
    assert.match(dryText, /2 頁/);
    assert.match(dryText, /會第一次放進 ERP（演練，沒有寫）/);
    assert.match(dryText, /❌ 找不到檔案 1105700000-missing\.pdf/);
    assert.match(dryText, /演練完成：2 張可以放，1 張有問題/);
    assert.equal(mock.db.testrite_order_pdfs.length, 0);
    assert.doesNotMatch(dryText, /%PDF|store|delivery/, "不印 PDF 內容");

    const saved = await runOrderPdfUpload({ erp, specs: specs.slice(0, 2), baseDir: dir, save: true });
    const savedText = formatUploadReport(saved);
    assert.match(savedText, /✅ 已放進 ERP（第 1 版）/);
    assert.match(savedText, /完成：2 張寫進 ERP/);
    assert.equal(mock.db.testrite_order_pdfs.length, 2);
    assert.deepEqual(mock.db.testrite_order_pdfs.map((r) => r.kind).sort(), ["廠送PO單", "訂貨單"].sort());

    const again = formatUploadReport(await runOrderPdfUpload({ erp, specs: specs.slice(0, 1), baseDir: dir }));
    assert.match(again, /內容和 ERP 現有的一樣/);
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ERP client：放檔、刪檔用 service role，網址有編碼", async () => {
  const { mock, erp } = await setup();
  try {
    await erp.upload(ORDER_PDFS_BUCKET, "1105707574/abc.pdf", Buffer.from("%PDF-1"), { contentType: "application/pdf" });
    assert.ok(mock.storage[`${ORDER_PDFS_BUCKET}/1105707574/abc.pdf`]);
    const req = mock.requests.find((r) => r.method === "POST");
    assert.equal(req.upsert, "true");
    assert.deepEqual(await erp.removeObjects(ORDER_PDFS_BUCKET, ["1105707574/abc.pdf", "nope.pdf"]), ["1105707574/abc.pdf"]);
    assert.deepEqual(await erp.removeObjects(ORDER_PDFS_BUCKET, []), []);
    const bad = createErpClient({ url: mock.url, key: "wrong", retryWaits: [0, 0], onRetry: () => {} });
    await assert.rejects(bad.upload(ORDER_PDFS_BUCKET, "x/y.pdf", Buffer.from("%PDF-")), (e) => /HTTP 401/.test(e.message) && !e.message.includes("wrong"));
  } finally {
    await mock.close();
  }
});
