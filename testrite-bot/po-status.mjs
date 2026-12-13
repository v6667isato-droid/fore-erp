#!/usr/bin/env node
// 第 2 步：訂單狀態查詢爬蟲。
//
// 抓下單日期 12 個月內、所有狀態的訂單（未取消＋已取消），完整資料存成 output/po-status-*.json
// （含金額，權限 600，只留在主機上）。畫面只印摘要：筆數、各狀態筆數、欄位對應，不印金額。
//
// 用法：
//   npm run po-status
//   npm run po-status -- --po 1053334924,1105712675   另外列出這幾張 PO 的狀態和發票號
//   npm run po-status -- --months 6                   改查 6 個月
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { BOT_DIR, getTestriteConfig } from "./lib/env.mjs";
import { withTestriteSession } from "./lib/session.mjs";
import { PO_STATUS_POST_RULE, fetchPoStatus } from "./lib/po-status.mjs";
import { redactText } from "./lib/redact.mjs";

const FIELD_LABELS = {
  row_no: "（流水號，略過）",
  po_number: "PO",
  vendor_no: "廠商編號",
  vendor_name: "廠商名稱",
  store: "店別",
  order_date: "下單日",
  receipt_no: "驗收單號",
  receipt_date: "驗收日",
  status: "訂單狀態",
  status_date: "狀態日期",
  receipt_amount_untaxed: "驗收金額(未稅)",
  invoice_no: "發票號",
  invoice_date: "發票日",
  invoice_amount_untaxed: "發票金額(未稅)",
  invoice_tax: "發票稅額",
  invoice_amount_taxed: "發票總額(含稅)",
  batch_month: "批號年月",
};

const show = (v) => (v === null || v === undefined || v === "" ? "—" : v);

/** 摘要文字（不含金額） */
export function formatSummary(result, { poList = [], user } = {}) {
  const out = [];
  const now = new Date().toLocaleString("zh-TW", { timeZone: "Asia/Taipei", hour12: false });
  out.push(`特力訂單狀態查詢（${now} 台北時間）`);
  out.push(`下單日期：${result.from} ～ ${result.to}（日期欄位設定方式：${result.dateMethod || "—"}）`);
  const active = result.rows.filter((r) => !r.is_cancelled);
  const cancelled = result.rows.filter((r) => r.is_cancelled);
  out.push(
    `未取消：${active.length} 筆（${result.stats.active?.pages ?? 0} 頁）｜已取消：${cancelled.length} 筆（${result.stats.cancelled?.pages ?? 0} 頁）`,
  );
  out.push(`不重複 PO：${new Set(result.rows.map((r) => r.po_number)).size} 張`);
  out.push("");

  out.push("== 欄位對應 ==");
  if (result.headers.length) {
    out.push(
      result.headers
        .map((h, i) => `${redactText(h, { user })} → ${result.mapping[i] ? FIELD_LABELS[result.mapping[i]] : "（未對應）"}`)
        .join(" / "),
    );
  } else {
    out.push("（沒有抓到結果表格的表頭）");
  }
  if (result.missing.length) out.push(`⚠️ 找不到的欄位：${result.missing.map((f) => FIELD_LABELS[f]).join("、")}`);
  out.push("");

  out.push("== 各狀態筆數 ==");
  for (const [label, rows] of [
    ["未取消", active],
    ["已取消", cancelled],
  ]) {
    const counts = new Map();
    for (const r of rows) counts.set(r.status || "（空白）", (counts.get(r.status || "（空白）") || 0) + 1);
    out.push(`${label}：`);
    if (!counts.size) out.push("  （沒有）");
    for (const [status, n] of [...counts].sort((a, b) => b[1] - a[1])) out.push(`  ${redactText(status, { user })}：${n}`);
  }
  out.push("");

  if (poList.length) {
    const describe = (r) =>
      [
        r.is_cancelled ? "已取消" : "未取消",
        `店別 ${show(r.store)}`,
        `下單 ${show(r.order_date)}`,
        `狀態「${show(r.status)}」${show(r.status_date)}`,
        `驗收 ${show(r.receipt_date)}`,
        `發票 ${show(r.invoice_no)} ${r.invoice_no ? show(r.invoice_date) : ""}`.trim(),
        r.batch_month ? `批號 ${r.batch_month}` : "",
      ]
        .filter(Boolean)
        .join("  ");
    out.push("== 指定 PO（不含金額）==");
    for (const po of poList) {
      const rows = result.rows.filter((r) => r.po_number === po);
      for (const r of rows) out.push(`${po}  ${describe(r)}`);
      if (rows.length) continue;
      const lookup = result.lookups?.[po];
      out.push(`${po}  ❓ 不在這次 ${result.from} ～ ${result.to} 的查詢結果裡`);
      if (!lookup) continue;
      if (lookup.error) out.push(`    用 PO 號單獨查失敗：${redactText(lookup.error, { user })}`);
      else if (!lookup.rows.length) out.push(`    用 PO 號單獨查（近 ${lookup.months} 個月）也查不到：PO 號可能不對，或不是這個帳號的訂單`);
      for (const r of lookup.rows) out.push(`    用 PO 號單獨查（近 ${lookup.months} 個月）：${describe(r)}`);
    }
    out.push("");
  }

  const pagerEntries = Object.entries(result.pager || {}).filter(([, p]) => p);
  if (pagerEntries.length) {
    out.push("== 分頁（取頁數最多的那次查詢，第 1 頁的按鈕和短文字）==");
    for (const [label, p] of pagerEntries) {
      out.push(`${label}：那次查詢 ${p.pageCount} 頁、${p.rows} 筆`);
      out.push(`${label}：按鈕 ${p.controls.length ? p.controls.map((c) => redactText(c, { user })).join(" / ") : "（沒有）"}`);
      if (p.lines.length) out.push(`${label}：文字 ${p.lines.map((l) => redactText(l, { user })).join(" / ")}`);
    }
    const queries = (result.stats.active?.queries ?? 0) + (result.stats.cancelled?.queries ?? 0);
    out.push(`查詢次數：${queries}`);
    out.push("");
  }

  if (result.notes.length) {
    out.push("== 其他狀況 ==");
    for (const n of result.notes) out.push(`- ${redactText(n, { user })}`);
    out.push("");
  }
  return out.join("\n");
}

async function main() {
  const { values } = parseArgs({
    options: { po: { type: "string", default: "" }, months: { type: "string", default: "12" } },
  });
  const poList = values.po.split(/[,\s]+/).filter(Boolean);
  const months = Number(values.months);
  if (!Number.isInteger(months) || months < 1 || months > 24) throw new Error("--months 要是 1～24 的整數");

  const config = getTestriteConfig();
  const { result, violations, allowed } = await withTestriteSession(
    config,
    async ({ page, guard }) => {
      try {
        const result = await fetchPoStatus(page, config, { months, lookupPos: poList });
        return { result, violations: guard.violations, allowed: guard.allowed };
      } catch (error) {
        // 出錯時也要知道唯讀保護有沒有擋到東西（被擋的請求可能就是頁面打不開的原因）
        const blocked = guard.violations.length ? `唯讀保護擋下：${guard.violations.join("、")}` : "唯讀保護：沒有擋下任何請求";
        error.details = [error.details, blocked].filter(Boolean).join("\n");
        throw error;
      }
    },
    { allowPosts: [PO_STATUS_POST_RULE] },
  );

  const dir = process.env.TESTRITE_OUTPUT_DIR || path.join(BOT_DIR, "output");
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  const file = path.join(dir, `po-status-${stamp}.json`);
  const payload = { generated_at: new Date().toISOString(), ...result };
  fs.writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });

  console.log(formatSummary(result, { poList, user: config.user }));
  console.log(`唯讀保護：${violations.length ? `⚠️ 擋下 ${violations.length} 個請求：${violations.join("、")}` : "沒有擋下任何請求 ✅"}`);
  for (const [request, names] of allowed) console.log(`放行的查詢：${request}（送出欄位：${names.join(", ") || "—"}）`);
  console.log(`完整資料（含金額，只存在這台主機）：${path.relative(process.cwd(), file) || file}`);
  if (violations.length) process.exitCode = 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    // Playwright 的錯誤訊息後面會附網址和呼叫紀錄，只印第一行；自己整理過的診斷資訊（details）另外印
    console.error(`❌ ${error.name === "LoginError" ? error.message : redactText(error.message.split("\n")[0])}`);
    if (error.details) console.error(error.details.split("\n").map((line) => redactText(line)).join("\n"));
    process.exit(1);
  });
}
