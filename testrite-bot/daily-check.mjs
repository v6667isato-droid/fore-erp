#!/usr/bin/env node
// 第 4 步：每日異常檢查。
//
// 流程：登入特力（唯讀）抓訂單狀態查詢＋下載應付帳款對帳單 → 讀 ERP 的 Hola 訂單 → 回填新訂單的 PO 號 →
//       判斷異常（A 已出貨未驗收、C 已驗收未開票、D ERP 沒有、E 到貨率扣款、F 特力已取消）→
//       寫入 testrite_alerts（同一個異常只記一筆）→ 只有新的異常、或到了 7 天提醒時間的才推 Telegram。
// 應付帳款對帳單下載失敗時，其他檢查照做，E 這次不判斷（不會誤解除），Telegram 附一行警告。
// B（交期快到）特力表格沒有交期，先不做。
//
// 用法：
//   npm run daily-check                試跑以外都會寫 ERP、推 Telegram
//   npm run daily-check -- --dry-run   試跑：只印結果和要推播的訊息，不寫 ERP、不推播
//   npm run daily-check -- --skip-e    不下載應付帳款對帳單（E 這次不判斷）
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { BOT_DIR, getErpConfig, getTelegramConfig, getTestriteConfig, loadEnvFile } from "./lib/env.mjs";
import { withTestriteSession } from "./lib/session.mjs";
import { PO_STATUS_POST_RULE, fetchPoStatus } from "./lib/po-status.mjs";
import { REPORT_DENY_RULES, REPORT_POST_RULES, defaultRanges, generateReport, payReportConditions, weeklyRateConditions } from "./lib/report.mjs";
import { linkPenalties, parseWeeklyRate, weekOfRef } from "./lib/weekly-rate.mjs";
import { readWorkbook } from "./lib/xls.mjs";
import { parsePayReport } from "./lib/pay-report.mjs";
import { isoDate, taipeiToday } from "./lib/legacy.mjs";
import { redactText } from "./lib/redact.mjs";
import { applyAlertPlan, createErpClient, loadAlerts, loadHolaOrders, loadPenaltyPos, markNotified, saveOrderPo } from "./lib/erp.mjs";
import { createTelegram } from "./lib/telegram.mjs";
import { EXIT_ALREADY_NOTIFIED } from "./lib/schedule.mjs";
import {
  DEFAULTS,
  KIND,
  KIND_ORDER,
  NOTIFY_ONCE_KINDS,
  evaluate,
  evaluatePenalties,
  formatAlertLine,
  formatTelegram,
  planAlerts,
  planPoBackfill,
} from "./lib/daily-check.mjs";

/** 特力資料一定要有的欄位；少了就不判斷，避免整批誤報或誤解除 */
const REQUIRED_FIELDS = ["po_number", "store", "order_date", "receipt_date", "status", "invoice_no"];

const BACKFILL_REASON = {
  no_po: "欄位空白，備註裡也沒有「訂單編號」＋10 位數",
  multiple_po: "備註裡有多個 PO 號",
  duplicate_po: "這個 PO 號已經在別張訂單上",
};

/**
 * 每日檢查本體（不含登入和設定檔，方便測試）。
 * @param {object} p
 * @param {(ctx) => Promise<object>} p.fetchTestrite  回傳 fetchPoStatus 的結果，另加 payReport：
 *   { penalties, notes, from, to, links, weeklyError }（應付帳款對帳單解析結果＋對到的 PO）、{ error }（下載失敗）或沒有（--skip-e）
 *   ctx.knownPenaltyPos()：ERP 裡已經對到 PO 的到貨率扣款（external_ref → PO），這些不用再查到貨率明細表
 * @param {object} p.erp        createErpClient 的結果
 * @param {object|null} p.telegram  createTelegram 的結果；null 代表沒設定 Telegram
 * @param {boolean} p.dryRun    試跑：不寫 ERP、不推播
 */
export async function runDailyCheck({ fetchTestrite, erp, telegram, dryRun = false, now = new Date(), options = {} }) {
  const opt = { ...DEFAULTS, ...options };
  const today = isoDate(taipeiToday(now));

  const testrite = await fetchTestrite({ knownPenaltyPos: () => loadPenaltyPos(erp) });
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

  // E：到貨率扣款。報表下載失敗就不判斷（evaluatedKinds 不含 E，舊的 E 不會被自動解除）
  const warnings = [];
  const pay = testrite.payReport;
  let penalty = { status: "skipped" };
  if (pay?.error) {
    penalty = { status: "failed", error: pay.error, details: pay.details };
    warnings.push(`今天沒檢查到貨率扣款：應付帳款對帳單下載失敗（${pay.error}）`);
  } else if (pay) {
    const e = evaluatePenalties(pay.penalties, { links: pay.links || {}, orders });
    findings.push(...e.findings);
    evaluatedKinds.push(KIND.E);
    notes.push(...e.notes, ...(pay.notes || []).map((n) => `應付帳款對帳單：${n}`), ...(pay.weeklyNotes || []).map((n) => `到貨率明細表：${n}`));
    const linked = e.findings.filter((f) => f.detail.po).length;
    penalty = { status: "ok", from: pay.from, to: pay.to, count: e.findings.length, linked, weeklyError: pay.weeklyError || null };
    if (pay.weeklyError && linked < e.findings.length) {
      warnings.push(`到貨率扣款沒查到是哪張 PO：每週到貨率暨延誤交貨扣款明細表下載失敗（${pay.weeklyError}），明天會再查`);
    }
  }
  const manualSince = new Date(now.getTime() - opt.continuityDays * 86_400_000).toISOString();
  const alerts = await loadAlerts(erp, { manualSince });
  const plan = planAlerts({ findings, evaluatedKinds, alerts, now, options: opt });

  let newIds = new Map();
  if (!dryRun) newIds = await applyAlertPlan(erp, plan, { now });

  // 不再提醒的 E 不算在「到提醒時間會再列出」裡
  const waitingCount = plan.waiting.filter((w) => !NOTIFY_ONCE_KINDS.has(w.finding.kind)).length;
  const text = formatTelegram(plan.notify, { today, waitingCount, warnings });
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
    penalty,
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
  const pen = report.penalty || { status: "skipped" };
  if (pen.status === "ok") {
    out.push(`應付帳款對帳單：入帳年月 ${pen.from} ～ ${pen.to}，到貨率扣款 ${pen.count} 筆${pen.count ? `（對到 PO ${pen.linked ?? 0} 筆）` : ""}`);
    if (pen.weeklyError) out.push(`每週到貨率暨延誤交貨扣款明細表：❌ 下載失敗：${redactText(pen.weeklyError, { user })}`);
  }
  else if (pen.status === "failed") {
    out.push(`應付帳款對帳單：❌ 下載失敗，E 到貨率扣款這次不判斷：${redactText(pen.error, { user })}`);
    if (pen.details) out.push(...pen.details.split("\n").map((l) => `  ${redactText(l, { user })}`));
  } else out.push("應付帳款對帳單：這次沒下載（--skip-e），E 到貨率扣款不判斷");
  if (report.erp.backfilled.length) {
    out.push(`PO 號回填：${report.erp.backfilled.map((b) => `${b.order_number} → ${b.po}`).join("、")}${report.dryRun ? "（試跑，沒有寫入）" : ""}`);
  }
  for (const s of report.erp.backfillSkipped) {
    out.push(
      `通路訂貨單號待補：${s.order_number}（${BACKFILL_REASON[s.reason]}${s.pos.length ? `：${s.pos.join("、")}` : ""}）→ 到 ERP 訂單填「通路訂貨單號」`,
    );
  }
  out.push("");

  const state = new Map();
  for (const n of report.plan.notify) state.set(`${n.kind}|${n.external_ref}`, n.reminder ? "提醒" : "新");
  for (const w of report.plan.waiting) {
    state.set(`${w.kind}|${w.external_ref}`, NOTIFY_ONCE_KINDS.has(w.kind) ? "已通知過（只通知一次）" : "已通知過，等 7 天提醒");
  }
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
  out.push("尚未納入：B 交期快到（特力表格沒有交期，先不做）");
  return out.join("\n");
}

/** 進度訊息印到 stderr（結果在 stdout），前面加台北時間 */
function progress(message) {
  const time = new Date().toLocaleTimeString("zh-TW", { timeZone: "Asia/Taipei", hour12: false });
  console.error(`[${time}] ${message}`);
}

async function main() {
  const { values } = parseArgs({
    options: { "dry-run": { type: "boolean", default: false }, "skip-e": { type: "boolean", default: false } },
  });
  const dryRun = values["dry-run"];

  // 先檢查設定，避免登入特力後才發現 ERP 或 Telegram 沒設定
  const env = loadEnvFile();
  const config = getTestriteConfig(env);
  const erp = createErpClient(getErpConfig(env));
  const telegramConfig = getTelegramConfig(env);
  const telegram = telegramConfig ? createTelegram(telegramConfig) : null;
  if (!telegram) console.warn("⚠️ .env 沒有設定 TELEGRAM_BOT_TOKEN／TELEGRAM_CHAT_ID，這次不會推播");

  const outDir = process.env.TESTRITE_OUTPUT_DIR || path.join(BOT_DIR, "output");
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  let guardInfo = { violations: [], allowed: new Map() };

  /** 應付帳款對帳單（E 用）：失敗只回傳 error，不影響其他檢查 */
  async function fetchPayReport(page) {
    const { ymFrom, ymTo } = defaultRanges();
    const ym = (v) => `${v.y}/${String(v.m).padStart(2, "0")}`;
    progress(`下載應付帳款對帳單（入帳年月 ${ym(ymFrom)} ～ ${ym(ymTo)}）`);
    try {
      const reportsDir = path.join(outDir, "reports");
      fs.mkdirSync(reportsDir, { recursive: true, mode: 0o700 });
      const saved = await generateReport(page, config, "PayReport.action", payReportConditions(ymFrom, ymTo), {
        outDir: reportsDir,
        baseName: `pay-${stamp}`,
        progress: (m) => progress(`應付帳款對帳單：${m}`),
      });
      const parsed = parsePayReport(readWorkbook(saved.file));
      return { ...parsed, from: ym(ymFrom), to: ym(ymTo) };
    } catch (error) {
      progress("應付帳款對帳單下載失敗，E 這次不判斷");
      return { error: redactText(error.message.split("\n")[0], { user: config.user }), details: error.details || null };
    }
  }

  /** 還沒對到 PO 的到貨率扣款：下載那幾週的到貨率明細表來對（失敗只記 weeklyError） */
  async function linkPenaltyPos(page, penalties, knownPenaltyPos) {
    const links = {};
    const deductions = penalties.filter((p) => p.amount < 0);
    if (!deductions.length) return { links };
    const known = knownPenaltyPos ? await knownPenaltyPos() : new Map();
    const need = [];
    for (const p of deductions) {
      if (known.get(p.key)) links[p.key] = { po: known.get(p.key), exact: true, candidates: [], row: null };
      else need.push(p);
    }
    const weeks = need.map((p) => weekOfRef(p.ref)).filter(Boolean).sort((a, b) => a.y * 100 + a.w - (b.y * 100 + b.w));
    if (!weeks.length) return { links, weeklyNotes: need.length ? ["到貨率扣款沒有週別單號（例如 202638W），沒辦法查 PO"] : [] };
    const [from, to] = [weeks[0], weeks.at(-1)];
    progress(`下載每週到貨率暨延誤交貨扣款明細表（${from.y} 第 ${from.w} 週 ～ ${to.y} 第 ${to.w} 週），查扣款是哪張 PO`);
    try {
      const saved = await generateReport(page, config, "WeeklyRateReport.action", weeklyRateConditions(from, to), {
        outDir: path.join(outDir, "reports"),
        baseName: `weekly-${stamp}`,
        progress: (m) => progress(`到貨率明細表：${m}`),
      });
      const parsed = parseWeeklyRate(readWorkbook(saved.file));
      for (const [key, link] of linkPenalties(need, parsed.rows)) links[key] = link;
      return { links, weeklyNotes: parsed.notes };
    } catch (error) {
      progress("到貨率明細表下載失敗，扣款這次對不到 PO");
      return { links, weeklyError: redactText(error.message.split("\n")[0], { user: config.user }) };
    }
  }

  const fetchTestrite = (ctx = {}) => {
    progress("登入特力後台");
    return withTestriteSession(
      config,
      async ({ page, guard }) => {
        guardInfo = guard;
        let poStatus;
        try {
          progress("查訂單狀態");
          poStatus = await fetchPoStatus(page, config, { months: DEFAULTS.months });
        } catch (error) {
          const blocked = guard.violations.length ? `唯讀保護擋下：${guard.violations.join("、")}` : "唯讀保護：沒有擋下任何請求";
          error.details = [error.details, blocked].filter(Boolean).join("\n");
          throw error;
        }
        const payReport = values["skip-e"] ? undefined : await fetchPayReport(page);
        if (payReport && !payReport.error) Object.assign(payReport, await linkPenaltyPos(page, payReport.penalties, ctx.knownPenaltyPos));
        progress("讀 ERP、判斷異常");
        return { ...poStatus, payReport };
      },
      { allowPosts: [PO_STATUS_POST_RULE, ...REPORT_POST_RULES], denyRules: REPORT_DENY_RULES },
    );
  };

  let report;
  try {
    report = await runDailyCheck({ fetchTestrite, erp, telegram, dryRun });
  } catch (error) {
    error.telegram = telegram;
    error.dryRun = dryRun;
    throw error;
  }

  fs.mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, `daily-check-${stamp}.json`);
  fs.writeFileSync(file, `${JSON.stringify({ generated_at: new Date().toISOString(), ...report }, null, 2)}\n`, { mode: 0o600 });

  console.log(formatReport(report, { user: config.user }));
  const violations = guardInfo.violations;
  console.log(`唯讀保護：${violations.length ? `⚠️ 擋下 ${violations.length} 個請求：${violations.join("、")}` : "沒有擋下任何請求 ✅"}`);
  for (const [request] of guardInfo.allowed) console.log(`放行的請求：${request}`);
  console.log(`完整結果（只存在這台主機）：${path.relative(process.cwd(), file) || file}`);
  if (violations.length) process.exitCode = 2;
  else if (report.telegram.status === "failed") process.exitCode = 1;
}

/** 失敗時也推一則 Telegram（回傳有沒有推出去），避免檢查默默停掉沒人發現 */
async function notifyFailure(error) {
  if (!error.telegram || error.dryRun) return false;
  const reason = error.name === "LoginError" ? error.message : redactText(error.message.split("\n")[0]);
  try {
    await error.telegram.send(`❌ 特力每日檢查失敗\n${reason}\n請到 fore-bot 看執行紀錄`);
    return true;
  } catch (sendError) {
    console.error(`（失敗通知也送不出去：${redactText(sendError.message)}）`);
    return false;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(async (error) => {
    console.error(`❌ ${error.name === "LoginError" ? error.message : redactText(error.message.split("\n")[0])}`);
    if (error.details) console.error(error.details.split("\n").map((line) => redactText(line)).join("\n"));
    // 推出去了就用結束碼 3，排程的失敗通知（scheduled-failure.mjs）不會重複推
    process.exit((await notifyFailure(error)) ? EXIT_ALREADY_NOTIFIED : 1);
  });
}

