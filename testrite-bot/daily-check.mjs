#!/usr/bin/env node
// 第 4 步：每日異常檢查。
//
// 流程：登入特力（唯讀）抓訂單狀態查詢 → 讀 ERP 的 Hola 訂單 → 回填新訂單的 PO 號 →
//       判斷異常（A 已出貨未驗收、C 已驗收未開票、D ERP 沒有、F 特力已取消）→
//       寫入 testrite_alerts（同一個異常只記一筆）→ 只有新的異常、或到了 7 天提醒時間的才推 Telegram。
// E（到貨率扣款）要下載報表，等第 5 步的報表下載做好再接上；B（交期快到）特力表格沒有交期，先不做。
//
// 用法：
//   npm run daily-check                試跑以外都會寫 ERP、推 Telegram
//   npm run daily-check -- --dry-run   試跑：只印結果和要推播的訊息，不寫 ERP、不推播
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { BOT_DIR, getErpConfig, getTelegramConfig, getTestriteConfig, loadEnvFile } from "./lib/env.mjs";
import { withTestriteSession } from "./lib/session.mjs";
import { PO_STATUS_POST_RULE, fetchPoStatus } from "./lib/po-status.mjs";
import { isoDate, taipeiToday } from "./lib/legacy.mjs";
import { redactText } from "./lib/redact.mjs";
import { applyAlertPlan, createErpClient, loadAlerts, loadHolaOrders, markNotified, saveOrderPo } from "./lib/erp.mjs";
import { createTelegram } from "./lib/telegram.mjs";
import {
  DEFAULTS,
  KIND_ORDER,
  evaluate,
  formatAlertLine,
  formatTelegram,
  planAlerts,
  planPoBackfill,
} from "./lib/daily-check.mjs";

/** 特力資料一定要有的欄位；少了就不判斷，避免整批誤報或誤解除 */
const REQUIRED_FIELDS = ["po_number", "store", "order_date", "receipt_date", "status", "invoice_no"];

const BACKFILL_REASON = {
  no_po: "備註裡沒有「訂單編號」＋10 位數",
  multiple_po: "備註裡有多個 PO 號",
  duplicate_po: "這個 PO 號已經在別張訂單上",
};

/**
 * 每日檢查本體（不含登入和設定檔，方便測試）。
 * @param {object} p
 * @param {() => Promise<object>} p.fetchTestrite  回傳 fetchPoStatus 的結果
 * @param {object} p.erp        createErpClient 的結果
 * @param {object|null} p.telegram  createTelegram 的結果；null 代表沒設定 Telegram
 * @param {boolean} p.dryRun    試跑：不寫 ERP、不推播
 */
export async function runDailyCheck({ fetchTestrite, erp, telegram, dryRun = false, now = new Date(), options = {} }) {
  const opt = { ...DEFAULTS, ...options };
  const today = isoDate(taipeiToday(now));

  const testrite = await fetchTestrite();
  const missing = REQUIRED_FIELDS.filter((f) => testrite.missing?.includes(f));
  if (missing.length) throw new Error(`特力訂單狀態查詢的表格少了欄位：${missing.join("、")}，這次不判斷`);
  if (!testrite.rows.length) throw new Error("特力訂單狀態查詢沒有任何資料，可能查詢失敗，這次不判斷");

  // ERP 訂單（複製一份，回填的 PO 號先放在記憶體，試跑也能照回填後的結果判斷）
  const orders = (await loadHolaOrders(erp)).map((o) => ({ ...o }));
  const backfill = planPoBackfill(orders);
  const backfilled = [];
  for (const { order, po } of backfill.updates) {
    const saved = dryRun ? true : await saveOrderPo(erp, order.id, po);
    if (saved) {
      order.external_po_number = po;
      backfilled.push({ order_number: order.order_number, po });
    }
  }

  const { findings, evaluatedKinds, notes } = evaluate({ rows: testrite.rows, orders, today, options: opt });
  const manualSince = new Date(now.getTime() - opt.continuityDays * 86_400_000).toISOString();
  const alerts = await loadAlerts(erp, { manualSince });
  const plan = planAlerts({ findings, evaluatedKinds, alerts, now, options: opt });

  let newIds = new Map();
  if (!dryRun) newIds = await applyAlertPlan(erp, plan, { now });

  const text = formatTelegram(plan.notify, { today, waitingCount: plan.waiting.length });
  let telegramResult;
  if (!text) telegramResult = { status: "none" };
  else if (dryRun) telegramResult = { status: "dry_run", text };
  else if (!telegram) telegramResult = { status: "not_configured", text };
  else {
    try {
      const messages = await telegram.send(text);
      const ids = plan.notify.map((n) => n.alertId ?? newIds.get(`${n.finding.kind}|${n.finding.external_ref}`)).filter(Boolean);
      await markNotified(erp, ids, { now });
      telegramResult = { status: "sent", messages, text };
    } catch (error) {
      // 推播失敗：last_notified 沒更新，下次執行會再送
      telegramResult = { status: "failed", error: error.message, text };
    }
  }

  return {
    today,
    dryRun,
    testrite: {
      from: testrite.from,
      to: testrite.to,
      active: testrite.rows.filter((r) => !r.is_cancelled).length,
      cancelled: testrite.rows.filter((r) => r.is_cancelled).length,
      pos: new Set(testrite.rows.map((r) => r.po_number)).size,
      notes: testrite.notes || [],
    },
    erp: {
      orders: orders.length,
      withPo: orders.filter((o) => o.external_po_number).length,
      backfilled,
      backfillSkipped: backfill.skipped
        .filter((s) => !s.order.deleted_at)
        .map((s) => ({ order_number: s.order.order_number, reason: s.reason, pos: s.pos })),
    },
    findings,
    plan: {
      inserted: plan.inserts.length,
      notify: plan.notify.map((n) => ({ kind: n.finding.kind, external_ref: n.finding.external_ref, reminder: n.reminder })),
      waiting: plan.waiting.map((w) => ({ kind: w.finding.kind, external_ref: w.finding.external_ref })),
      suppressed: plan.suppressed.map((s) => ({ kind: s.finding.kind, external_ref: s.finding.external_ref })),
      resolved: plan.resolves.length,
    },
    notes,
    telegram: telegramResult,
  };
}

/** 畫面摘要（不含金額） */
export function formatReport(report, { user } = {}) {
  const out = [];
  const time = new Date().toLocaleString("zh-TW", { timeZone: "Asia/Taipei", hour12: false });
  out.push(`特力每日檢查（${time} 台北時間）${report.dryRun ? "【試跑：不寫 ERP、不推播】" : ""}`);
  const t = report.testrite;
  out.push(`特力：下單日期 ${t.from} ～ ${t.to}，未取消 ${t.active} 筆、已取消 ${t.cancelled} 筆，共 ${t.pos} 張 PO`);
  out.push(`ERP：Hola 訂單 ${report.erp.orders} 張（有 PO 號 ${report.erp.withPo} 張）`);
  if (report.erp.backfilled.length) {
    out.push(`PO 號回填：${report.erp.backfilled.map((b) => `${b.order_number} → ${b.po}`).join("、")}${report.dryRun ? "（試跑，沒有寫入）" : ""}`);
  }
  for (const s of report.erp.backfillSkipped) {
    out.push(`PO 號待人工補：${s.order_number}（${BACKFILL_REASON[s.reason]}${s.pos.length ? `：${s.pos.join("、")}` : ""}）`);
  }
  out.push("");

  const state = new Map();
  for (const n of report.plan.notify) state.set(`${n.kind}|${n.external_ref}`, n.reminder ? "提醒" : "新");
  for (const w of report.plan.waiting) state.set(`${w.kind}|${w.external_ref}`, "已通知過，等 7 天提醒");
  for (const s of report.plan.suppressed) state.set(`${s.kind}|${s.external_ref}`, "已標記處理，不通知");

  out.push(`== 異常 ${report.findings.length} 筆 ==`);
  if (!report.findings.length) out.push("（沒有）");
  const rank = (f) => KIND_ORDER.indexOf(f.kind);
  for (const f of [...report.findings].sort((a, b) => rank(a) - rank(b) || (a.sortKey ?? 0) - (b.sortKey ?? 0))) {
    const line = formatAlertLine({ finding: f, reminder: false }, {});
    out.push(`- ${redactText(line, { user })}｜${state.get(`${f.kind}|${f.external_ref}`) || "—"}`);
  }
  out.push(`這次新增 ${report.plan.inserted} 筆、異常已消失自動解除 ${report.plan.resolved} 筆`);
  out.push("");

  out.push("== Telegram ==");
  const tg = report.telegram;
  if (tg.status === "none") out.push("沒有新的異常、也還沒到提醒時間，不推播");
  else if (tg.status === "sent") out.push(`已送出 ${tg.messages} 則 ✅`);
  else if (tg.status === "dry_run") out.push("試跑，沒有送出。會送出的內容：");
  else if (tg.status === "not_configured") out.push("⚠️ .env 沒有設定 Telegram，沒有送出（設定後下次執行會補送）。內容：");
  else out.push(`❌ 送出失敗：${redactText(tg.error, { user })}（下次執行會再送）。內容：`);
  if (tg.text && tg.status !== "sent") out.push(tg.text.split("\n").map((l) => `  ${l}`).join("\n"));
  out.push("");

  const notes = [...report.notes, ...report.testrite.notes];
  if (notes.length) {
    out.push("== 其他狀況 ==");
    for (const n of notes) out.push(`- ${redactText(n, { user })}`);
    out.push("");
  }
  out.push(`尚未納入：E 到貨率扣款（第 5 步報表下載後接上）、B 交期快到（特力表格沒有交期，先不做）`);
  return out.join("\n");
}

async function main() {
  const { values } = parseArgs({ options: { "dry-run": { type: "boolean", default: false } } });
  const dryRun = values["dry-run"];

  // 先檢查設定，避免登入特力後才發現 ERP 或 Telegram 沒設定
  const env = loadEnvFile();
  const config = getTestriteConfig(env);
  const erp = createErpClient(getErpConfig(env));
  const telegramConfig = getTelegramConfig(env);
  const telegram = telegramConfig ? createTelegram(telegramConfig) : null;
  if (!telegram) console.warn("⚠️ .env 沒有設定 TELEGRAM_BOT_TOKEN／TELEGRAM_CHAT_ID，這次不會推播");

  let guardInfo = { violations: [], allowed: new Map() };
  const fetchTestrite = () =>
    withTestriteSession(
      config,
      async ({ page, guard }) => {
        guardInfo = guard;
        try {
          return await fetchPoStatus(page, config, { months: DEFAULTS.months });
        } catch (error) {
          const blocked = guard.violations.length ? `唯讀保護擋下：${guard.violations.join("、")}` : "唯讀保護：沒有擋下任何請求";
          error.details = [error.details, blocked].filter(Boolean).join("\n");
          throw error;
        }
      },
      { allowPosts: [PO_STATUS_POST_RULE] },
    );

  let report;
  try {
    report = await runDailyCheck({ fetchTestrite, erp, telegram, dryRun });
  } catch (error) {
    error.telegram = telegram;
    error.dryRun = dryRun;
    throw error;
  }

  const dir = process.env.TESTRITE_OUTPUT_DIR || path.join(BOT_DIR, "output");
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  const file = path.join(dir, `daily-check-${stamp}.json`);
  fs.writeFileSync(file, `${JSON.stringify({ generated_at: new Date().toISOString(), ...report }, null, 2)}\n`, { mode: 0o600 });

  console.log(formatReport(report, { user: config.user }));
  const violations = guardInfo.violations;
  console.log(`唯讀保護：${violations.length ? `⚠️ 擋下 ${violations.length} 個請求：${violations.join("、")}` : "沒有擋下任何請求 ✅"}`);
  console.log(`完整結果（只存在這台主機）：${path.relative(process.cwd(), file) || file}`);
  if (violations.length) process.exitCode = 2;
  else if (report.telegram.status === "failed") process.exitCode = 1;
}

/** 失敗時也推一則 Telegram，避免檢查默默停掉沒人發現 */
async function notifyFailure(error) {
  if (!error.telegram || error.dryRun) return;
  const reason = error.name === "LoginError" ? error.message : redactText(error.message.split("\n")[0]);
  try {
    await error.telegram.send(`❌ 特力每日檢查失敗\n${reason}\n請到 fore-bot 看執行紀錄`);
  } catch (sendError) {
    console.error(`（失敗通知也送不出去：${redactText(sendError.message)}）`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(async (error) => {
    console.error(`❌ ${error.name === "LoginError" ? error.message : redactText(error.message.split("\n")[0])}`);
    if (error.details) console.error(error.details.split("\n").map((line) => redactText(line)).join("\n"));
    await notifyFailure(error);
    process.exit(1);
  });
}

