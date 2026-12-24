#!/usr/bin/env node
// 特力訂單 PDF 第 3 步：把 fore-bot 抓下來的訂單 PDF 放進 ERP（testrite_order_pdfs＋private bucket testrite-order-pdfs）。
// 不連特力，只讀這台主機上的檔案、寫 ERP。每張 PO 只留最新版：內容一樣只更新確認時間，內容不同就換版、刪舊檔。
// 預設只演練：讀檔、和 ERP 現有的比，印出會做什麼，不寫 ERP。加 --save 才真的寫。
// 不印 PDF 內容（裡面有客人姓名、地址），只印頁數、大小、SHA-256 前 12 碼。
//
// 用法：
//   npm run order-pdf-upload -- --file PoReport.action:1105707574:output/order-pdfs/1105707574-20261223-230741.pdf
//   npm run order-pdf-upload -- --save --file …   真的寫進 ERP
//   頁面：PoReport.action＝訂貨單、DeliveryPoReport.action＝廠送PO單（和 order-pdf-probe 的 --open 一樣）
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { BOT_DIR, getErpConfig, loadEnvFile } from "./lib/env.mjs";
import { createErpClient } from "./lib/erp.mjs";
import { redactText } from "./lib/redact.mjs";
import { parseUploadSpec, storeOrderPdf } from "./lib/order-pdf-store.mjs";

/** 一次最多放幾張（第 3 步只是先放兩張測試） */
export const MAX_FILES = 10;

export function parseUploadSpecs(list) {
  const specs = (list || []).map(parseUploadSpec);
  if (!specs.length) throw new Error("要用 --file 指定要放進 ERP 的 PDF（例如 --file PoReport.action:1105707574:output/order-pdfs/1105707574-….pdf）");
  if (specs.length > MAX_FILES) throw new Error(`一次最多 ${MAX_FILES} 張`);
  const seen = new Set();
  for (const spec of specs) {
    if (seen.has(spec.po)) throw new Error(`PO ${spec.po} 重複了（每張 PO 只留一版，一次給一個檔案就好）`);
    seen.add(spec.po);
  }
  return specs;
}

/**
 * @param {object} p
 * @param {ReturnType<typeof createErpClient>} p.erp
 * @param {{ action, kind, po, file }[]} p.specs
 * @param {boolean} [p.save]  false＝演練
 * @param {string} [p.baseDir]  相對路徑從哪裡算（預設 testrite-bot/）
 */
export async function runOrderPdfUpload({ erp, specs, save = false, baseDir = BOT_DIR, now = new Date() }) {
  const items = [];
  for (const spec of specs) {
    const file = path.resolve(baseDir, spec.file);
    const item = { po: spec.po, kind: spec.kind, fileName: path.basename(file), orders: null, result: null, error: null };
    items.push(item);
    try {
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new Error(`找不到檔案 ${item.fileName}`);
      const buffer = fs.readFileSync(file);
      const orders = await erp.selectAll("orders", {
        select: "order_number",
        external_po_number: `eq.${spec.po}`,
        deleted_at: "is.null",
        order: "order_number",
      });
      item.orders = orders.map((o) => o.order_number).filter(Boolean);
      item.result = await storeOrderPdf(erp, { po: spec.po, kind: spec.kind, buffer, now, save });
    } catch (error) {
      item.error = redactText(String(error.message).split("\n")[0]);
    }
  }
  return { save, items };
}

const kb = (bytes) => `${Math.max(1, Math.round(bytes / 1024))}K`;

function resultLine(r, save) {
  const draft = save ? "" : "（演練，沒有寫）";
  if (r.action === "insert") return save ? `✅ 已放進 ERP（第 1 版）` : `🆕 會第一次放進 ERP${draft}`;
  if (r.action === "same") {
    return save ? "✅ 內容和 ERP 現有的一樣，只更新最後確認時間" : `➖ 內容和 ERP 現有的一樣，只會更新最後確認時間${draft}`;
  }
  if (!save) return `🔄 內容和 ERP 現有的不同，會換成第 ${r.versionCount} 版、刪掉舊檔${draft}`;
  return `✅ 已換成第 ${r.versionCount} 版${r.oldRemoved ? "，舊檔已刪掉" : `，⚠️ 舊檔沒刪掉（${r.oldPath}）`}`;
}

export function formatUploadReport(report, { now = new Date() } = {}) {
  const time = now.toLocaleString("zh-TW", { timeZone: "Asia/Taipei", hour12: false }).replace(/\s+/g, " ");
  const mode = report.save ? "寫入 ERP" : "演練，不寫 ERP";
  const out = [`特力訂單 PDF 放進 ERP（${mode}）（${time} 台北時間）`, ""];
  for (const item of report.items) {
    out.push(`▸ ${item.po}（${item.kind}）`);
    const r = item.result;
    if (r) out.push(`  檔案：${item.fileName}，${r.pages ? `${r.pages} 頁，` : ""}${kb(r.size)}，SHA-256 ${r.sha256.slice(0, 12)}…`);
    else out.push(`  檔案：${item.fileName}`);
    if (item.orders) {
      if (!item.orders.length) out.push("  ERP 訂單：⚠️ 找不到通路訂貨單號是這個 PO 的訂單（PDF 照樣放，訂單填上 PO 後就看得到）");
      else out.push(`  ERP 訂單：${item.orders.join("、")}${item.orders.length > 1 ? "（⚠️ 不只一張）" : ""}`);
    }
    if (r?.kindChanged) out.push("  ⚠️ 種類和 ERP 現有的記錄不同，會改成這次的種類");
    out.push(`  結果：${item.error ? `❌ ${item.error}` : resultLine(r, report.save)}`);
    out.push("");
  }
  const failed = report.items.filter((i) => i.error).length;
  const ok = report.items.length - failed;
  if (report.save) out.push(`完成：${ok} 張寫進 ERP${failed ? `，${failed} 張失敗` : ""}`);
  else out.push(`演練完成：${ok} 張可以放${failed ? `，${failed} 張有問題` : ""}。沒有寫 ERP，確認沒問題再加 --save。`);
  return out.join("\n");
}

async function main() {
  const { values } = parseArgs({
    options: { file: { type: "string", multiple: true, default: [] }, save: { type: "boolean", default: false } },
  });
  const specs = parseUploadSpecs(values.file);
  const erp = createErpClient(getErpConfig(loadEnvFile()));
  const report = await runOrderPdfUpload({ erp, specs, save: values.save });
  console.log(formatUploadReport(report));
  if (report.items.some((i) => i.error)) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`❌ ${redactText(String(error.message).split("\n")[0])}`);
    process.exit(1);
  });
}
