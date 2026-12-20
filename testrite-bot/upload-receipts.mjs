#!/usr/bin/env node
// 簽收單第 4 步：把 ERP 的簽收單上傳到特力「廠送PO單」。
//
// 預設是演練：讀 ERP 要上傳的簽收單 → 下載並整理成 1000K 以內的 jpg → 在特力查那張 PO 的那一列 →
// 判斷要不要傳。不選檔、不按「上傳附件」，也不寫 ERP、不推 Telegram。
// 真的上傳要兩個條件都有：加 --upload，而且總開關 TESTRITE_UPLOAD_ENABLED=1（.env 或執行時的環境變數；
// .env 寫 0 是緊急停止，怎樣都不傳）。
//
// 唯讀保護：演練只放行「廠送PO單」的查詢。上傳時多放行兩個請求，而且只准送到現在處理的那張 PO、那一列：
//   POST /TLW/fileUpload.action（attachmentType=specstatusfile、seq=那一列；上傳進度查詢也走這裡）
//   POST /TLW/DeliveryPoReport!doPoProcess.action（poNo=那張 PO）
// 其他（更新日期、刪除、列印、下載、打開 PO）一律擋下。
//
// 用法：
//   npm run upload-receipts                                  演練全部要上傳的簽收單（最多 --max 張）
//   npm run upload-receipts -- --po 1053334890               只演練這張 PO（不管 ERP 記錄的狀態）
//   npm run upload-receipts -- --po 1053334890 --replace     演練：特力上已有簽收單也重傳取代
//   TESTRITE_UPLOAD_ENABLED=1 npm run upload-receipts -- --upload --po 1053334890 --replace   真的上傳這張
// 其他選項：
//   --max N                   這次最多處理幾張（預設 5）
//   --months N                特力查詢的下單日期往回幾個月（預設 12，最多 24；每 2 個月查一次，找到就停）
//   --order-date YYYY/MM/DD   指定下單日期（只查這一天；要搭配 --po）
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { getErpConfig, getTelegramConfig, getTestriteConfig, getUploadSwitch, loadEnvFile } from "./lib/env.mjs";
import { withTestriteSession } from "./lib/session.mjs";
import { addDays, addMonths, compareDates, taipeiToday } from "./lib/legacy.mjs";
import { redactText } from "./lib/redact.mjs";
import { createErpClient } from "./lib/erp.mjs";
import { createTelegram } from "./lib/telegram.mjs";
import { EXIT_ALREADY_NOTIFIED, EXIT_GUARD_BLOCKED } from "./lib/schedule.mjs";
import {
  DELIVERY_PO_QUERY_DENY,
  DELIVERY_PO_QUERY_POST,
  DO_PO_PROCESS_POST,
  FILE_UPLOAD_POST,
  isValidDate,
  queryDeliveryPo,
  slashDate,
} from "./lib/delivery-po.mjs";
import { MAX_ATTEMPTS, RECEIPT_BUCKET, decideAction, loadReceiptCandidates, recordOutcome } from "./lib/receipts.mjs";
import { prepareReceiptImage } from "./lib/receipt-image.mjs";
import { uploadReceiptToRow } from "./lib/upload-receipt.mjs";
import { findFunctionSource, maskDetail } from "./lib/recon-detail.mjs";

function progress(message) {
  const time = new Date().toLocaleTimeString("zh-TW", { timeZone: "Asia/Taipei", hour12: false });
  console.error(`[${time}] ${message}`);
}

/** 檢查命令列參數（登入前就擋掉打錯的） */
export function parseOptions(values) {
  const po = String(values.po || "").trim();
  if (po && !/^\d{10}$/.test(po)) throw new Error("--po 要是 10 碼 PO 號");
  const max = Number(values.max ?? 5);
  if (!Number.isInteger(max) || max < 1 || max > 50) throw new Error("--max 要是 1～50 的整數");
  const months = Number(values.months ?? 12);
  if (!Number.isInteger(months) || months < 1 || months > 24) throw new Error("--months 要是 1～24 的整數");
  const orderDate = String(values["order-date"] || "").trim();
  if (orderDate && !po) throw new Error("--order-date 要搭配 --po");
  if (orderDate && !isValidDate(orderDate)) throw new Error("--order-date 要是 YYYY/MM/DD 格式的日期，例如 2026/10/08");
  const replace = Boolean(values.replace);
  if (replace && !po) throw new Error("--replace 只能搭配 --po（一次只重傳一張）");
  return { po, max, months, orderDate, replace, upload: Boolean(values.upload) };
}

/** 「廠送PO單」一次查幾個月：查詢頁預設就是 2 個月，一次查 12 個月特力會回空的（2026/12/20 fore-bot 演練） */
export const WINDOW_MONTHS = 2;

/**
 * 要查的下單日期區間：指定 orderDate 就只查那一天；不然從今天往回，每 WINDOW_MONTHS 個月一段，
 * 最多往回 months 個月（新的先查，大部分簽收單都是最近的單）。回傳 [{ startDate, endDate }]（YYYY/MM/DD）
 */
export function searchWindows(today, months, orderDate = "") {
  if (orderDate) return [{ startDate: orderDate, endDate: orderDate }];
  const earliest = addMonths(today, -months);
  const windows = [];
  let end = today;
  while (compareDates(end, earliest) >= 0) {
    let start = addMonths(end, -WINDOW_MONTHS);
    if (compareDates(start, earliest) < 0) start = earliest;
    windows.push({ startDate: slashDate(start), endDate: slashDate(end) });
    end = addDays(start, -1);
  }
  return windows;
}

/** 唯讀保護的額外檢查：上傳只准送到現在處理的那一列、那張 PO（target 是 () => { po, index } | null） */
export function uploadChecks(getTarget) {
  return [
    {
      path: FILE_UPLOAD_POST,
      check: ({ url, body }) => {
        const target = getTarget();
        const progressQuery = /GetUploadedPercentage=Yes/i.test(url.search) || /GetUploadedPercentage=Yes/i.test(body || "");
        if (!target) return progressQuery ? "現在沒有在上傳，卻在查上傳進度" : "現在沒有要上傳，卻要送檔案";
        if (progressQuery) return null;
        const type = url.searchParams.get("attachmentType");
        if (type !== "specstatusfile") return `上傳類型不是簽收單（attachmentType=${type || "空白"}）`;
        const seq = url.searchParams.get("seq");
        if (seq !== String(target.index)) return `要上傳到第 ${seq || "?"} 列，現在處理的是第 ${target.index} 列`;
        return null;
      },
    },
    {
      path: DO_PO_PROCESS_POST,
      check: ({ body }) => {
        const target = getTarget();
        if (!target) return "現在沒有要上傳，卻按了「上傳附件」";
        const poNo = new URLSearchParams(body || "").get("poNo");
        if (poNo !== target.po) return "「上傳附件」送出的 PO 不是現在處理的這張";
        return null;
      },
    },
  ];
}

/** 台北時間的文字（Intl 有時會用細空白，統一換成一般空白） */
const taipeiLabel = (date, options = {}) =>
  new Date(date).toLocaleString("zh-TW", { timeZone: "Asia/Taipei", hour12: false, ...options }).replace(/\s+/g, " ");
const taipeiTime = (iso) =>
  iso ? taipeiLabel(iso, { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }) : "—";

function erpStatusText(receipt) {
  const status = receipt.testrite_upload_status;
  if (!status) return "還沒處理";
  if (status === "失敗") return `失敗 ${receipt.testrite_attempts} 次（最多自動試 ${MAX_ATTEMPTS} 次）：${receipt.testrite_last_error || "—"}`;
  if (status === "已上傳") return `已上傳${receipt.testrite_uploaded_at ? `（${taipeiTime(receipt.testrite_uploaded_at)}）` : ""}${receipt.testrite_last_error ? `：${receipt.testrite_last_error}` : ""}`;
  return status;
}

/** （在頁面裡執行）頁面內嵌的 script 原始碼 */
function inlineScripts() {
  return [...document.scripts].filter((s) => !s.src).map((s) => s.textContent).join("\n");
}

/**
 * 主要流程（測試直接呼叫）。回傳報告物件，交給 formatReport／formatTelegram。
 * @param {{ config: object, erp: object, options: ReturnType<typeof parseOptions>, today?: object, log?: Function }} p
 */
export async function runUploadReceipts({ config, erp, options, today = taipeiToday(), log = progress }) {
  const { user } = config;
  const windows = searchWindows(today, options.months, options.orderDate);
  const range = { startDate: windows.at(-1).startDate, endDate: windows[0].endDate, count: windows.length };
  const report = { options, range, total: 0, items: [], violations: [], allowed: new Map(), notes: [], scriptCheck: null, stopped: "" };

  log("讀 ERP 要上傳的簽收單");
  const candidates = await loadReceiptCandidates(erp, { po: options.po || null });
  report.total = candidates.length;
  report.items = candidates.slice(0, options.max).map((c) => ({ ...c, lines: [], result: null, recorded: "" }));
  if (!report.items.length) return report;

  // 先把檔案從 ERP 下載下來（還沒登入特力）
  for (const item of report.items) {
    try {
      item.original = await erp.download(RECEIPT_BUCKET, item.receipt.storage_path);
    } catch (error) {
      item.result = { kind: "failed", icon: "❌", error: `ERP 簽收單檔案下載失敗：${redactText(error.message, { user })}` };
    }
  }

  const record = async (item) => {
    if (!options.upload || !item.result || item.result.kind === "dry" || item.result.kind === "skipped") return;
    try {
      const patch = await recordOutcome(erp, item.receipt, item.result);
      item.recorded = `已記錄「${patch.testrite_upload_status}」`;
    } catch (error) {
      item.recorded = `⚠️ 寫入 ERP 失敗：${redactText(error.message, { user })}`;
    }
  };

  const ready = report.items.filter((i) => i.original);
  if (!ready.length) {
    for (const item of report.items) await record(item);
    return report;
  }

  let target = null;
  await withTestriteSession(
    config,
    async ({ context, page, guard }) => {
      report.violations = guard.violations;
      report.allowed = guard.allowed;
      // 頁面自己開的新視窗（例如誤觸打開 PO）：記下來就關掉。自己開來壓縮圖片的空白分頁沒有 opener，不算
      context.on("page", async (popup) => {
        if (popup === page || !(await popup.opener().catch(() => null))) return;
        report.notes.push("頁面開了新視窗（已關閉）");
        await popup.close().catch(() => {});
      });
      page.on("dialog", async (dialog) => {
        report.notes.push(`對話框（已關閉）：${redactText(dialog.message(), { user }).slice(0, 120)}`);
        await dialog.dismiss().catch(() => {});
      });

      for (const item of report.items) {
        if (item.result) continue; // 下載失敗的
        if (report.stopped) {
          item.result = { kind: "skipped", icon: "⏸️", text: `沒有處理：${report.stopped}` };
          continue;
        }
        if (guard.violations.length) {
          report.stopped = "唯讀保護擋下了請求，後面的先不處理";
          item.result = { kind: "skipped", icon: "⏸️", text: `沒有處理：${report.stopped}` };
          continue;
        }
        const line = (text) => item.lines.push(text);
        let uploadStarted = false;
        try {
          log(`${item.po}：整理簽收單圖片`);
          item.file = await prepareReceiptImage(context, { buffer: item.original, po: item.po });
          line(`圖片：${item.file.note}`);

          // 從最近的下單日期往回一段一段查，找到就停
          let query = null;
          let rows = [];
          let found = null;
          const notices = new Set();
          for (const [n, window] of windows.entries()) {
            log(`${item.po}：在特力「廠送PO單」查詢（下單日期 ${window.startDate} ～ ${window.endDate}，第 ${n + 1}／${windows.length} 段）`);
            query = await queryDeliveryPo(page, config, { po: item.po, ...window });
            for (const notice of query.notices) notices.add(redactText(notice, { user }));
            rows = query.rows.filter((r) => r.po === item.po);
            if (rows.length) {
              found = { ...window, tries: n + 1 };
              break;
            }
          }
          if (!found) {
            const hint = notices.size ? `；頁面提示：${[...notices].join("、")}` : "";
            const how = windows.length > 1 ? `，每 ${WINDOW_MONTHS} 個月查一次，共 ${windows.length} 次` : "";
            throw new Error(
              `特力「廠送PO單」查不到這張 PO（下單日期 ${range.startDate} ～ ${range.endDate}${how}）：可能是店內訂貨單（不用上傳），或下單日期不在這個區間${hint}`,
            );
          }
          item.window = found;
          line(`特力查詢：下單日期 ${found.startDate} ～ ${found.endDate} 找到${windows.length > 1 ? `（第 ${found.tries}／${windows.length} 段）` : ""}`);
          if (rows.length > 1) throw new Error(`特力查到 ${rows.length} 列同一張 PO，不知道要傳哪一列`);
          const row = rows[0];
          line(
            `特力：第 ${row.index} 列，驗收狀態「${redactText(row.status, { user }) || "（空白）"}」，${row.hasFile ? "特力上已經有簽收單" : "特力上還沒有簽收單"}${row.statusDate ? `，狀態更新時間 ${row.statusDate}` : ""}`,
          );
          if (row.maxSizeKb && item.file.buffer.length > row.maxSizeKb * 1024) {
            throw new Error(`特力上傳限制 ${row.maxSizeKb}K，整理後的檔案 ${Math.round(item.file.buffer.length / 1024)}K 還是太大`);
          }

          const decision = decideAction(row, { replace: options.replace });
          line(`判斷：${decision.reason}`);
          if (decision.action === "done") {
            item.result = { kind: "done", icon: "☑️", note: decision.reason, text: decision.reason };
          } else if (decision.action === "manual") {
            item.result = { kind: "failed", icon: "⚠️", error: decision.reason };
          } else if (!options.upload) {
            line(`演練：第 ${row.index} 列的上傳欄位和「上傳附件」按鈕都找到了；沒有選檔、沒有按「上傳附件」`);
            item.result = { kind: "dry", icon: "🧪", text: "演練：真的上傳時會傳這張" };
            if (!report.scriptCheck) {
              const source = findFunctionSource(await query.frame.evaluate(inlineScripts), "setUploadFileId");
              report.scriptCheck = { maxSizeKb: row.maxSizeKb, setUploadFileId: source };
            }
          } else {
            target = { po: item.po, index: row.index };
            uploadStarted = true;
            let uploaded;
            try {
              uploaded = await uploadReceiptToRow(page, query.frame, {
                po: item.po,
                index: row.index,
                file: item.file,
                user,
                onStep: (text) => log(`${item.po}：${text}`),
              });
            } finally {
              target = null;
            }
            line(`上傳：特力收到檔案 ${item.file.name}${uploaded.savedAs ? `，存成 ${uploaded.savedAs}` : ""}`);
            line(`上傳附件：特力回應成功（doPoProcessStatus=Y）${uploaded.statusDate ? `，狀態更新時間 ${uploaded.statusDate}` : ""}`);

            // 上傳已經成功了：重新查詢出錯也不能記成失敗（不然下次會重傳），只附註請人工確認
            log(`${item.po}：重新查詢確認`);
            let after = null;
            let checkError = "";
            try {
              const check = await queryDeliveryPo(page, config, { po: item.po, startDate: item.window.startDate, endDate: item.window.endDate });
              after = check.rows.find((r) => r.po === item.po) || null;
            } catch (error) {
              checkError = redactText(String(error.message).split("\n")[0], { user });
            }
            let note = null;
            if (checkError) {
              note = `特力回應上傳成功，但重新查詢失敗（${checkError}），請人工確認`;
              line(`確認：⚠️ ${note}`);
            } else if (after && /待驗收/.test(after.status) && after.hasFile) {
              const changed =
                row.statusDate && after.statusDate
                  ? after.statusDate !== row.statusDate
                    ? `，狀態更新時間 ${row.statusDate} → ${after.statusDate}（變了，是剛剛傳的）`
                    : `，狀態更新時間還是 ${after.statusDate}（沒變，請在特力按「下載」確認）`
                  : after.statusDate
                    ? `，狀態更新時間 ${after.statusDate}`
                    : "";
              line(`確認：重新查詢，驗收狀態「${after.status}」，有簽收單${changed} ✅`);
            } else {
              const seen = after ? `驗收狀態是「${redactText(after.status, { user }) || "（空白）"}」${after.hasFile ? "" : "、沒有簽收單"}` : "查不到這張 PO";
              note = `特力回應上傳成功，但重新查詢時${seen}，請人工確認`;
              line(`確認：⚠️ ${note}`);
            }
            if (row.hasFile && after && after.fileLabel && after.fileLabel === row.fileLabel) {
              line("提醒：特力顯示的檔名和原本一樣，畫面上分不出是不是新檔，可以在特力按「下載」看一下");
            }
            item.result = {
              kind: "uploaded",
              icon: note ? "⚠️" : "✅",
              note,
              text: note || `已上傳，特力驗收狀態「${after.status}」`,
            };
          }
        } catch (error) {
          item.result = { kind: "failed", icon: "❌", error: redactText(String(error.message).split("\n")[0], { user }) };
          if (uploadStarted) report.stopped = "上一張上傳失敗，這次先停下來，確認原因再繼續";
        }
        await record(item);
      }
    },
    {
      allowPosts: options.upload ? [DELIVERY_PO_QUERY_POST, FILE_UPLOAD_POST, DO_PO_PROCESS_POST] : [DELIVERY_PO_QUERY_POST],
      denyRules: [{ path: DELIVERY_PO_QUERY_POST, body: DELIVERY_PO_QUERY_DENY }],
      checks: options.upload ? uploadChecks(() => target) : [],
    },
  );
  for (const item of report.items) if (!item.recorded) await record(item);
  return report;
}

const resultText = (result) => {
  if (!result) return "—";
  if (result.kind === "failed") return `${result.icon} 失敗：${result.error}`;
  return `${result.icon} ${result.text}`;
};

/** 畫面上的報告（不含金額；PO 號和 ERP 訂單編號照印，要知道是哪一張） */
export function formatReport(report, { now = new Date() } = {}) {
  const { options, range } = report;
  const out = [];
  const time = taipeiLabel(now);
  out.push(`特力簽收單上傳（${options.upload ? "正式上傳" : "演練：不寫入特力、不寫 ERP、不推 Telegram"}）（${time} 台北時間）`);
  if (!report.items.length) {
    out.push(options.po ? `ERP 找不到 PO ${options.po} 的簽收單（要是 Hola 的訂單、通路訂貨單號填這張 PO、有上傳簽收單）` : "ERP 沒有要上傳的簽收單");
  } else {
    out.push(`ERP 要上傳的簽收單：${report.total} 張${report.total > report.items.length ? `，這次處理前 ${report.items.length} 張（--max）` : ""}`);
    out.push(
      `特力查詢的下單日期：${range.startDate} ～ ${range.endDate}${range.count > 1 ? `（每 ${WINDOW_MONTHS} 個月查一次，最多 ${range.count} 次，找到就停）` : ""}`,
    );
  }
  out.push("");
  for (const item of report.items) {
    out.push(`▸ ${item.po}（${item.order.order_number}）`);
    const size = item.receipt.file_size ? `，${Math.round(Number(item.receipt.file_size) / 1024)}K` : "";
    out.push(`  ERP 簽收單：${taipeiTime(item.receipt.created_at)} 上傳${size}；ERP 記錄：${erpStatusText(item.receipt)}`);
    for (const line of item.lines) out.push(`  ${line}`);
    out.push(`  結果：${resultText(item.result)}`);
    if (item.recorded) out.push(`  ERP：${item.recorded}`);
    out.push("");
  }
  if (report.scriptCheck) {
    out.push("== 上傳程式確認（只讀原始碼，正式上傳前核對用）==");
    out.push(`上傳大小限制欄位 maxSize：${report.scriptCheck.maxSizeKb ?? "（沒找到）"}（單位 KB；這次整理檔案的上限是 1000K）`);
    const source = report.scriptCheck.setUploadFileId;
    if (source) {
      out.push("setUploadFileId()（上傳完成後設定這列的檔案編號，「上傳附件」會送出這個編號）：");
      const lines = source.split("\n");
      for (const l of lines.slice(0, 30)) out.push(`  | ${maskDetail(l.replace(/\s+$/, ""), { user: options.user }).slice(0, 200)}`);
      if (lines.length > 30) out.push(`  | …（還有 ${lines.length - 30} 行）`);
    } else {
      out.push("setUploadFileId()：頁面內嵌的程式裡沒找到（可能在外部 js 檔）");
    }
    out.push("");
  }
  out.push("== 唯讀保護 ==");
  out.push(report.violations.length ? `⚠️ 擋下 ${report.violations.length} 個請求：${report.violations.join("、")}` : "沒有擋下任何請求 ✅");
  for (const [request, names] of report.allowed) out.push(`放行的請求：${request}（送出欄位：${names.join(", ") || "—"}）`);
  if (report.stopped) out.push(`⏸️ ${report.stopped}`);
  if (report.notes.length) {
    out.push("");
    out.push("== 其他狀況 ==");
    for (const n of [...new Set(report.notes)]) out.push(`- ${n}`);
  }
  return out.join("\n");
}

/** Telegram 訊息（只在正式上傳、而且有處理任何一張時推） */
export function formatTelegram(report, { now = new Date() } = {}) {
  const time = taipeiLabel(now, { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  const out = [`📎 特力簽收單上傳（${time}）`];
  for (const item of report.items) out.push(`${item.po}（${item.order.order_number}）${resultText(item.result)}`);
  if (report.violations.length) out.push(`⚠️ 唯讀保護擋下 ${report.violations.length} 個請求，請看 fore-bot 紀錄`);
  if (report.stopped) out.push(`⏸️ ${report.stopped}`);
  return out.join("\n");
}

async function main() {
  const { values } = parseArgs({
    options: {
      po: { type: "string", default: "" },
      upload: { type: "boolean", default: false },
      replace: { type: "boolean", default: false },
      max: { type: "string", default: "5" },
      months: { type: "string", default: "12" },
      "order-date": { type: "string", default: "" },
    },
  });
  const options = parseOptions(values);
  const env = loadEnvFile();
  const config = getTestriteConfig(env);
  const erp = createErpClient(getErpConfig(env));
  if (options.upload) {
    const uploadSwitch = getUploadSwitch(env);
    if (!uploadSwitch.enabled) throw new Error(`${uploadSwitch.reason}（不加 --upload 可以跑演練）`);
  }
  const telegramConfig = options.upload ? getTelegramConfig(env) : null;
  if (options.upload && !telegramConfig) console.warn("⚠️ .env 沒有設定 Telegram，上傳結果不會推播");

  const report = await runUploadReceipts({ config, erp, options: { ...options, user: config.user } });
  console.log(formatReport(report));

  let notified = false;
  if (options.upload && telegramConfig && report.items.length) {
    try {
      await createTelegram(telegramConfig).send(formatTelegram(report));
      notified = true;
      console.log("Telegram：已推播 ✅");
    } catch (error) {
      console.log(`Telegram：⚠️ 推播失敗：${redactText(error.message)}`);
    }
  }
  const failed = report.items.some((i) => i.result?.kind === "failed" || /失敗/.test(i.recorded));
  if (report.violations.length) process.exitCode = EXIT_GUARD_BLOCKED;
  else if (failed) process.exitCode = notified ? EXIT_ALREADY_NOTIFIED : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`❌ ${error.name === "LoginError" ? error.message : redactText(String(error.message).split("\n")[0])}`);
    if (error.details) console.error(String(error.details).split("\n").map((line) => redactText(line)).join("\n"));
    process.exit(1);
  });
}
