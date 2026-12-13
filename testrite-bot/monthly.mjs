#!/usr/bin/env node
// 第 6 步：每月對帳（每月 5 日 09:00 跑）。
//
// 流程：登入特力（唯讀）下載銀行電匯對帳單（預計匯款日期：上個月 1 日～本月 5 日）→
//       ERP 已經有的匯款略過；有新的匯款才查訂單狀態（交易費驗算用）→
//       每筆新匯款建立一筆 channel_statements（Hola）＋明細 → 驗算（不過就標「異常」）→
//       對到的訂單標記已結清 → Telegram 月結摘要。
// 特力和謝木木用同一組表，但邏輯都在這裡，不動謝木木的流程（謝木木的明細是 order／return／adjustment）。
//
// 用法：
//   npm run monthly -- --dry-run                            試跑：印出會建立的對帳單和 Telegram，不寫 ERP、不推播
//   npm run monthly                                         正式跑
//   npm run monthly -- --from 2026-08-01 --to 2026-12-05    指定預計匯款日期（補建以前的匯款）
//   npm run monthly -- --po-months 24                       訂單狀態查幾個月（預設 18；要驗算比較舊的交易費時加大）
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { BOT_DIR, getErpConfig, getTelegramConfig, getTestriteConfig, loadEnvFile } from "./lib/env.mjs";
import { withTestriteSession } from "./lib/session.mjs";
import { PO_STATUS_POST_RULE, fetchPoStatus } from "./lib/po-status.mjs";
import { REPORT_DENY_RULES, REPORT_POST_RULES, defaultRanges, generateReport, payBankConditions } from "./lib/report.mjs";
import { parsePayBank } from "./lib/pay-bank.mjs";
import { readWorkbook } from "./lib/xls.mjs";
import { isoDate } from "./lib/legacy.mjs";
import { redactText } from "./lib/redact.mjs";
import {
  createErpClient,
  loadHolaChannelId,
  loadHolaOrders,
  loadPenaltyPos,
  loadTestriteStatements,
  markOrdersPaid,
  saveStatement,
} from "./lib/erp.mjs";
import { createTelegram } from "./lib/telegram.mjs";
import { EXIT_ALREADY_NOTIFIED } from "./lib/schedule.mjs";
import {
  FEE_COVERAGE_LAG_MONTHS,
  LINE_LABEL,
  addYm,
  buildStatement,
  formatMonthlyTelegram,
  monthlyReceipts,
  statementNotes,
  statementRef,
} from "./lib/monthly.mjs";

export const DEFAULT_PO_MONTHS = 18;

/**
 * 每月對帳本體（不含登入和設定檔，方便測試）。
 * @param {object} p
 * @param {object} p.testrite  { bank(): Promise<{ remittances, notes, file }>, poStatus(months): Promise<{ rows, from }> }
 * @param {object} p.erp       createErpClient 的結果
 * @param {object|null} p.telegram
 * @param {{ from: string, to: string }} p.range  預計匯款日期（YYYY-MM-DD），只用在訊息
 */
export async function runMonthly({ testrite, erp, telegram, dryRun = false, range, poMonths = DEFAULT_PO_MONTHS }) {
  const notes = [];
  const bank = await testrite.bank();
  notes.push(...bank.notes.map((n) => `電匯對帳單：${n}`));

  const channelId = await loadHolaChannelId(erp);
  const prior = await loadTestriteStatements(erp, channelId);
  const existing = new Map(prior.statements.map((s) => [s.external_ref, s]));

  const remittances = [...bank.remittances].sort((a, b) => String(a.remit_date).localeCompare(String(b.remit_date)));
  const usable = [];
  for (const r of remittances) {
    if (!r.remit_date || r.total === null) notes.push(`有一筆匯款${!r.remit_date ? "找不到匯款日期" : "找不到總計"}，沒有建立對帳單（請看電匯單）`);
    else usable.push(r);
  }
  const fresh = usable.filter((r) => !existing.has(statementRef(r)));
  const skipped = usable.filter((r) => existing.has(statementRef(r))).map((r) => ({ remit_date: r.remit_date, total: r.total, statement: existing.get(statementRef(r)) }));

  let po = null;
  if (fresh.length) {
    try {
      const result = await testrite.poStatus(poMonths);
      const receipts = monthlyReceipts(result.rows);
      po = { from: result.from, to: result.to, rows: result.rows.length, receipts, coverageFrom: addYm(result.from.slice(0, 7), FEE_COVERAGE_LAG_MONTHS) };
    } catch (error) {
      notes.push(`訂單狀態查詢失敗，交易費這次沒有驗算：${redactText(error.message.split("\n")[0])}`);
    }
  }

  const orders = fresh.length ? (await loadHolaOrders(erp)).map((o) => ({ ...o })) : [];
  const penaltyPos = fresh.length ? await loadPenaltyPos(erp) : new Map();
  const goodsByPo = new Map(prior.goodsByPo);
  const created = [];
  for (const r of fresh) {
    const built = buildStatement(r, { orders, receipts: po?.receipts ?? null, coverageFrom: po?.coverageFrom ?? null, penaltyPos, priorGoods: goodsByPo });
    built.notesText = statementNotes(built);
    if (dryRun) {
      built.saved = "dry_run";
    } else {
      const saved = await saveStatement(erp, channelId, built, built.notesText);
      if (saved.existed) {
        built.saved = "existed";
        skipped.push({ remit_date: r.remit_date, total: r.total, statement: null });
        continue;
      }
      built.saved = "created";
      built.statement_id = saved.id;
      if (built.paidOrders.length) built.markedPaid = await markOrdersPaid(erp, built.paidOrders.map((p) => p.order_id));
    }
    // 同一次跑有好幾筆匯款時，後面那筆要看得到前面收過的貨款和已結清的訂單
    for (const l of built.lines) if (l.line_type === "goods" && l.external_ref) goodsByPo.set(l.external_ref, (goodsByPo.get(l.external_ref) || 0) + l.amount);
    for (const p of built.paidOrders) {
      const order = orders.find((o) => o.id === p.order_id);
      if (order) order.payment_status = "已結清";
    }
    created.push(built);
  }

  // Telegram：有新的對帳單、或電匯單整段沒有匯款（提醒確認特力是否延後付款）才送
  let tg = { status: "none" };
  const shouldSend = created.length > 0 || remittances.length === 0;
  if (shouldSend) {
    let text = formatMonthlyTelegram(created, { range, remittanceCount: remittances.length });
    const warnings = notes.filter((n) => /沒有建立對帳單|訂單狀態查詢失敗/.test(n));
    if (warnings.length) text += `\n${warnings.map((w) => `⚠️ ${w}`).join("\n")}`;
    if (dryRun) tg = { status: "dry_run", text };
    else if (!telegram) tg = { status: "not_configured", text };
    else {
      try {
        await telegram.send(text);
        tg = { status: "sent", text };
      } catch (error) {
        tg = { status: "failed", text, error: error.message };
      }
    }
  }

  return { range, file: bank.file, remittances: remittances.length, created, skipped, po, notes, telegram: tg, orders };
}

const fmt = (n) => (n === null || n === undefined ? "—" : Number(n).toLocaleString("en-US"));

/** 畫面上的結果 */
export function formatMonthlyReport(report, { dryRun, now = new Date() }) {
  const time = now.toLocaleString("zh-TW", { timeZone: "Asia/Taipei", hour12: false });
  const out = [`特力每月對帳（${time} 台北時間）${dryRun ? "【試跑：不寫 ERP、不推播】" : ""}`];
  out.push(
    `銀行電匯對帳單：預計匯款日期 ${report.range.from} ～ ${report.range.to}，匯款 ${report.remittances} 筆` +
      `（新的 ${report.created.length} 筆、之前建立過 ${report.skipped.length} 筆）`,
  );
  if (report.po) {
    out.push(`訂單狀態：下單日期 ${report.po.from} ～ ${report.po.to}，${report.po.rows} 列；交易費能驗算 ${report.po.coverageFrom.replace("-", "/")} 以後的月份`);
  }
  for (const s of report.skipped) out.push(`- ${s.remit_date} 匯款（電匯單總計 ${fmt(s.total)}）之前已經建立過，這次略過`);
  const orderName = new Map(report.orders.map((o) => [o.id, o.order_number]));

  for (const b of report.created) {
    out.push("", `== ${b.remit_date} 匯款（電匯單總計 ${fmt(b.bank_total)}）==`);
    const state = { dry_run: "試跑，沒有寫入", created: "已建立 ✅" }[b.saved] || b.saved;
    out.push(`對帳單：入帳年月 ${b.statement_month?.slice(0, 7).replace("-", "/") || "—"}｜應付 ${fmt(b.total_amount)}｜實收 ${fmt(b.paid_amount)}｜狀態「${b.status}」｜${state}`);
    out.push("明細：");
    for (const l of b.lines) {
      const preErp = l.line_type === "goods" && b.checks.some((c) => c.name === `貨款 PO ${l.external_ref}` && c.ok === null);
      const order = l.order_id ? ` → ${orderName.get(l.order_id) || l.order_id}` : preErp ? " → ERP 上線前，沒有訂單" : l.line_type === "goods" ? " → ❌ ERP 找不到訂單" : "";
      out.push(`  ${LINE_LABEL[l.line_type] || l.line_type}｜${l.description}｜${fmt(l.amount)}${order}`);
    }
    out.push("驗算：");
    for (const c of b.checks) {
      out.push(`  ${c.ok === true ? "✅" : c.ok === false ? "❌" : "－"} ${c.name}：${c.detail}`);
      if (c.ok !== false || !c.receipts) continue;
      // 交易費對不上：列出前後兩個月的驗收（✓ 算進這期），並試別的結帳日，方便找出特力怎麼分期
      for (const r of c.receipts) {
        out.push(`      ${r.counted ? "✓" : "·"} 驗收 ${r.date.replaceAll("-", "/")}｜PO ${r.po}｜未稅 ${fmt(r.untaxed)}`);
      }
      const days = c.cutoffs || [];
      out.push(
        days.length
          ? `      改成每月 N 日結帳（上個月 N 日之後～這個月 N 日，12 月到月底），N ＝ ${days.join("、")} 就對得上`
          : "      改成每月 N 日結帳（N ＝ 1～31）也都對不上",
      );
    }
    const names = (list) => list.map((p) => `${p.order_number}（PO ${p.po}）`).join("、");
    if (b.paidOrders.length) out.push(`標記已結清：${names(b.paidOrders)}${b.saved === "dry_run" ? "（試跑，沒有寫入）" : ""}`);
    if (b.alreadyPaid.length) out.push(`本來就是已結清：${names(b.alreadyPaid)}`);
    for (const n of b.notes) out.push(`・${n}`);
  }

  out.push("", "== Telegram ==");
  const tg = report.telegram;
  if (tg.status === "none") out.push("沒有新的對帳單，不推播");
  else if (tg.status === "sent") out.push("已送出 ✅");
  else if (tg.status === "dry_run") out.push("試跑，沒有送出。會送出的內容：");
  else if (tg.status === "not_configured") out.push("⚠️ .env 沒有設定 Telegram，沒有送出。內容：");
  else out.push(`❌ 送出失敗：${redactText(tg.error)}（對帳單已經寫入，下次不會再送）。內容：`);
  if (tg.text && tg.status !== "sent") out.push(tg.text.split("\n").map((l) => `  ${l}`).join("\n"));
  if (report.notes.length) {
    out.push("", "== 其他狀況 ==");
    for (const n of report.notes) out.push(`- ${n}`);
  }
  return out.join("\n");
}

/** 進度訊息印到 stderr（結果在 stdout），前面加台北時間 */
function progress(message) {
  const time = new Date().toLocaleTimeString("zh-TW", { timeZone: "Asia/Taipei", hour12: false });
  console.error(`[${time}] ${message}`);
}

/** 「2026-08-01」→ { y, m, d } */
function parseDateArg(text, name) {
  const m = String(text).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) throw new Error(`${name} 要寫成 YYYY-MM-DD，例如 2026-08-01`);
  return { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) };
}

async function main() {
  const { values } = parseArgs({
    options: {
      "dry-run": { type: "boolean", default: false },
      from: { type: "string" },
      to: { type: "string" },
      "po-months": { type: "string" },
    },
  });
  const dryRun = values["dry-run"];
  const ranges = defaultRanges();
  const from = values.from ? parseDateArg(values.from, "--from") : ranges.bankFrom;
  const to = values.to ? parseDateArg(values.to, "--to") : ranges.bankTo;
  const poMonths = values["po-months"] ? Number(values["po-months"]) : DEFAULT_PO_MONTHS;
  if (!Number.isInteger(poMonths) || poMonths < 1 || poMonths > 24) throw new Error("--po-months 要是 1～24");

  // 先檢查設定，避免登入特力後才發現 ERP 沒設定
  const env = loadEnvFile();
  const config = getTestriteConfig(env);
  const erp = createErpClient(getErpConfig(env));
  const telegramConfig = getTelegramConfig(env);
  const telegram = telegramConfig ? createTelegram(telegramConfig) : null;
  if (!telegram) console.warn("⚠️ .env 沒有設定 TELEGRAM_BOT_TOKEN／TELEGRAM_CHAT_ID，這次不會推播");

  const outDir = process.env.TESTRITE_OUTPUT_DIR || path.join(BOT_DIR, "output");
  const reportsDir = path.join(outDir, "reports");
  fs.mkdirSync(reportsDir, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  const range = { from: isoDate(from), to: isoDate(to) };
  let guardInfo = { violations: [], allowed: new Map() };

  progress("登入特力後台");
  let report;
  try {
    report = await withTestriteSession(
      config,
      async ({ page, guard }) => {
        guardInfo = guard;
        const testrite = {
          async bank() {
            progress(`下載銀行電匯對帳單（預計匯款日期 ${range.from} ～ ${range.to}）`);
            const saved = await generateReport(page, config, "PayBankReport.action", payBankConditions(from, to), {
              outDir: reportsDir,
              baseName: `bank-${stamp}`,
              progress: (m) => progress(`電匯對帳單：${m}`),
            });
            const parsed = parsePayBank(readWorkbook(saved.file));
            progress(`電匯對帳單：匯款 ${parsed.remittances.length} 筆，讀 ERP`);
            return { ...parsed, file: saved.file };
          },
          async poStatus(months) {
            progress(`查訂單狀態（下單日期 ${months} 個月內，交易費驗算用）`);
            const result = await fetchPoStatus(page, config, { months });
            progress("建立對帳單、驗算");
            return result;
          },
        };
        return runMonthly({ testrite, erp, telegram, dryRun, range, poMonths });
      },
      { allowPosts: [PO_STATUS_POST_RULE, ...REPORT_POST_RULES], denyRules: REPORT_DENY_RULES },
    );
  } catch (error) {
    error.telegram = telegram;
    error.dryRun = dryRun;
    throw error;
  }

  const file = path.join(outDir, `monthly-${stamp}.json`);
  const json = {
    generated_at: new Date().toISOString(),
    ...report,
    orders: undefined, // ERP 訂單只是比對用，不存
    po: report.po ? { ...report.po, receipts: Object.fromEntries(report.po.receipts) } : null,
  };
  fs.writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`, { mode: 0o600 });

  console.log(formatMonthlyReport(report, { dryRun }));
  const violations = guardInfo.violations;
  console.log(`\n唯讀保護：${violations.length ? `⚠️ 擋下 ${violations.length} 個請求：${violations.join("、")}` : "沒有擋下任何請求 ✅"}`);
  for (const [request] of guardInfo.allowed) console.log(`放行的請求：${request}`);
  console.log(`完整結果（只存在這台主機）：${path.relative(process.cwd(), file) || file}`);
  if (violations.length) process.exitCode = 2;
  else if (report.telegram.status === "failed") process.exitCode = 1;
}

/** 失敗時也推一則 Telegram（回傳有沒有推出去），避免月結默默沒跑 */
async function notifyFailure(error) {
  if (!error.telegram || error.dryRun) return false;
  const reason = error.name === "LoginError" ? error.message : redactText(error.message.split("\n")[0]);
  try {
    await error.telegram.send(`❌ 特力月結失敗\n${reason}\n請到 fore-bot 看執行紀錄`);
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
