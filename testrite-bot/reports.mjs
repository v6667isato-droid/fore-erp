#!/usr/bin/env node
// 第 5 步：下載並解析特力的 Excel 報表（銀行電匯對帳單、應付帳款對帳單）。
//
// 只在這兩頁按「列印」，報表進「我的報表」排隊，完成後下載（Patrick 2026/12/12 同意）。
// 檔案和結構傾印存在 output/reports/（權限 600）；畫面印出解析結果（含金額，只在這台主機上）。
//
// 用法：
//   npm run reports -- --verify            下載規格測試資料那段期間，和 8/3、10/1、12/1 三筆匯款比對
//   npm run reports                        預計匯款日期：上個月 1 日～本月 5 日；入帳年月：3 個月前～2 個月後
//   npm run reports -- --only bank         只下載銀行電匯對帳單（pay：只下載應付帳款對帳單）
//   npm run reports -- --only weekly       只下載每週到貨率暨延誤交貨扣款明細表（預設最近 10 週；--verify 是第 38～48 週）
//   npm run reports -- --only weekly --weeks 2026-38~2026-48
//   npm run reports -- --bank-from 2026-08-01 --bank-to 2026-12-05 --ym-from 2026-06 --ym-to 2027-02
//   npm run reports -- --verify --local    不登入特力，重新解析 output/reports/ 裡最新下載的檔案（改解析程式後重看結果用）
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { BOT_DIR, getTestriteConfig } from "./lib/env.mjs";
import { withTestriteSession } from "./lib/session.mjs";
import { redactText } from "./lib/redact.mjs";
import {
  REPORT_DENY_RULES,
  REPORT_POST_RULES,
  defaultRanges,
  generateReport,
  payBankConditions,
  payReportConditions,
  weeklyRateConditions,
} from "./lib/report.mjs";
import { linkPenalties, parseWeeklyRate, weekOfDate, weeksBefore } from "./lib/weekly-rate.mjs";
import { taipeiToday } from "./lib/legacy.mjs";
import { dumpWorkbook, readWorkbook } from "./lib/xls.mjs";
import { parsePayBank, verifyAgainstTestData } from "./lib/pay-bank.mjs";
import { parsePayReport } from "./lib/pay-report.mjs";

const VERIFY_RANGE = { bankFrom: "2026-08-01", bankTo: "2026-12-05", ymFrom: "2026-06", ymTo: "2027-02", weeks: "2026-38~2026-48" };

const LINE_LABEL = {
  goods: "貨款",
  platform_fee: "交易費",
  setup_fee: "設定費",
  delivery_penalty: "到貨率扣款",
  remit_fee: "匯費",
  other: "其他",
};

// 整個程式最多跑這麼久（登入＋兩份報表各最多等 6 分鐘＋下載），超過就結束，避免卡住
const OVERALL_LIMIT_MS = 25 * 60_000;

/** 進度訊息印到 stderr（結果在 stdout），前面加台北時間 */
function progress(message) {
  const time = new Date().toLocaleTimeString("zh-TW", { timeZone: "Asia/Taipei", hour12: false });
  console.error(`[${time}] ${message}`);
}

const fmt = (n) => (n === null || n === undefined ? "—" : n.toLocaleString("en-US"));

function parseDateArg(text, name) {
  const m = String(text).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) throw new Error(`${name} 要是 YYYY-MM-DD`);
  return { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) };
}

function parseYmArg(text, name) {
  const m = String(text).match(/^(\d{4})-(\d{2})$/);
  if (!m) throw new Error(`${name} 要是 YYYY-MM`);
  return { y: Number(m[1]), m: Number(m[2]) };
}

export { defaultRanges };

export function formatPayBank(parsed, { verify } = {}) {
  const out = ["== 銀行電匯對帳單：解析結果 =="];
  if (parsed.header) {
    const labels = Object.entries(parsed.header.labels).map(([c, t]) => `${Number(c) === parsed.header.amount ? "★" : ""}${t}`);
    out.push(`明細表頭：${labels.join(" / ")}（★ 是當成金額的欄位）`);
  }
  out.push(`匯款 ${parsed.remittances.length} 筆`);
  for (const m of parsed.remittances) {
    const goods = m.lines.filter((l) => l.line_type === "goods");
    out.push(`- 匯款日 ${m.remit_date || "？"}｜電匯單總計 ${fmt(m.total)}｜貨款 ${goods.length} 行共 ${fmt(goods.reduce((s, l) => s + l.amount, 0))}`);
    for (const l of goods) out.push(`    貨款 PO ${l.po || "？"} 發票 ${l.invoice_no || "—"} 驗收 ${l.receipt_date || "—"} ${fmt(l.amount)}`);
    for (const l of m.lines.filter((x) => x.line_type !== "goods")) {
      out.push(`    ${LINE_LABEL[l.line_type] || l.line_type}「${(l.description || "").slice(0, 40)}」${fmt(l.amount)}`);
    }
  }
  if (verify) {
    out.push("", "== 和規格測試資料比對 ==");
    for (const v of verifyAgainstTestData(parsed.remittances)) {
      if (!v.found) {
        out.push(`❌ ${v.remit_date}：報表裡沒有這天的匯款`);
        continue;
      }
      const bad = v.checks.filter((c) => !c.ok);
      out.push(`${bad.length ? "❌" : "✅"} ${v.remit_date}：${v.checks.map((c) => `${c.name}${c.ok ? "✓" : `✗（應為 ${c.expected}，解析出 ${c.actual}）`}`).join("、")}`);
    }
  }
  if (parsed.notes.length) out.push("", "解析備註：", ...parsed.notes.map((n) => `- ${n}`));
  return out.join("\n");
}

export function formatPayReport(parsed) {
  const out = ["== 應付帳款對帳單：解析結果（不含平台交易費代扣） =="];
  for (const b of parsed.blocks) {
    if (!b.lines.length) {
      out.push(`- 入帳 ${b.ym}：${b.empty ? "沒有應付帳款" : "沒有明細"}`);
      continue;
    }
    const goods = b.lines.filter((l) => l.line_type === "goods");
    const deductions = b.lines.filter((l) => l.line_type !== "goods");
    out.push(
      `- 入帳 ${b.ym}｜預計匯款 ${b.expected_remit_date || "？"}｜總計 ${fmt(b.total)}｜貨款 ${goods.length} 行共 ${fmt(goods.reduce((s, l) => s + l.amount, 0))}` +
        (deductions.length ? `｜扣款 ${fmt(deductions.reduce((s, l) => s + l.amount, 0))}` : ""),
    );
    for (const l of goods) out.push(`    貨款 PO ${l.po || "？"} 發票 ${l.invoice_no || "—"} 驗收 ${l.receipt_date || "—"} ${fmt(l.amount)}`);
    for (const l of deductions) out.push(`    ${LINE_LABEL[l.line_type] || l.line_type}「${(l.description || "").slice(0, 40)}」${l.invoice_no ? ` ${l.invoice_no}` : ""} ${fmt(l.amount)}`);
  }
  out.push("", "== 到貨率扣款 ==");
  if (!parsed.penalties.length) out.push("（沒有找到未達交貨率扣款）");
  for (const p of parsed.penalties) {
    const total = p.amount + (p.tax || 0);
    out.push(
      `- ${p.refFull || "（無單號）"}「${(p.description || "").slice(0, 40)}」${fmt(p.amount)}` +
        `${p.tax !== null ? `＋營業稅 ${fmt(p.tax)}＝${fmt(total)}` : ""}` +
        `｜折讓號碼 ${p.doc_no || "—"}（${p.doc_date || "—"}）｜入帳 ${p.ym}｜預計匯款 ${p.expected_remit_date || "？"}${p.po ? `｜PO ${p.po}` : ""}`,
    );
  }
  if (parsed.notes.length) out.push("解析備註：", ...parsed.notes.map((n) => `- ${n}`));
  return out.join("\n");
}

export function formatWeekly(parsed) {
  const out = ["== 每週到貨率暨延誤交貨扣款明細表：解析結果 =="];
  if (parsed.header) out.push(`明細表頭：${Object.values(parsed.header.labels).join("｜")}`);
  const withPenalty = parsed.rows.filter((x) => x.penalty > 0);
  out.push(`明細 ${parsed.rows.length} 行，有扣款的 ${withPenalty.length} 行`);
  for (const x of withPenalty) {
    out.push(
      `- 週 ${x.week || "？"}｜${x.store || "—"} PO ${x.po}｜預計交貨 ${x.due_date || "—"}｜驗收 ${x.receipt_date || "—"}` +
        `｜訂單 ${fmt(x.order_amount)}｜驗收 ${fmt(x.receipt_amount)}${x.rate !== null ? `｜交貨率 ${x.rate}%` : ""}｜扣款 ${fmt(x.penalty)}` +
        `${x.status ? `｜${x.status}` : ""}${x.penalty_date ? ` ${x.penalty_date}` : ""}${x.reason ? `｜不扣款原因 ${x.reason}` : ""}`,
    );
  }
  if (parsed.notes.length) out.push("解析備註：", ...parsed.notes.map((n) => `- ${n}`));
  return out.join("\n");
}

/** 應付帳款對帳單的到貨率扣款 × 到貨率明細 → 對到的 PO */
export function formatLinks(penalties, weeklyRows) {
  const links = linkPenalties(penalties, weeklyRows);
  const out = ["== 到貨率扣款對到的 PO =="];
  if (!links.size) out.push("（應付帳款對帳單沒有到貨率扣款）");
  for (const p of penalties.filter((x) => links.has(x.key))) {
    const l = links.get(p.key);
    out.push(
      `- ${p.refFull || p.description} ${fmt(p.amount)}：` +
        (l.po ? `PO ${l.po}${l.exact ? "" : "（金額沒對上，那週只有這張有扣款）"}` : `對不到唯一一張${l.candidates.length ? `，候選 ${l.candidates.join("、")}` : ""}`),
    );
  }
  return out.join("\n");
}

const PARSERS = { bank: parsePayBank, pay: parsePayReport, weekly: parseWeeklyRate };

/** 「2026-38~2026-48」→ { from: { y, w }, to: { y, w } } */
function parseWeeksArg(text, name) {
  const m = String(text).match(/^(\d{4})-(\d{1,2})~(\d{4})-(\d{1,2})$/);
  if (!m) throw new Error(`${name} 要寫成 2026-38~2026-48`);
  return { from: { y: Number(m[1]), w: Number(m[2]) }, to: { y: Number(m[3]), w: Number(m[4]) } };
}

/** output/reports/ 裡最新的 bank-*.xls(x) 或 pay-*.xls(x)（檔名有時間，排序就是新舊） */
export function latestDownload(outDir, key) {
  const files = fs.existsSync(outDir) ? fs.readdirSync(outDir).filter((f) => new RegExp(`^${key}-\\d{8}-\\d{6}\\.xlsx?$`).test(f)).sort() : [];
  return files.length ? path.join(outDir, files[files.length - 1]) : null;
}

/** 每一份報表的結果（下載資訊＋解析結果） */
function formatResults(results, { verify, user, penaltySource = null }) {
  const out = [];
  for (const r of results) {
    out.push("", `#### ${r.job.title}`);
    if (r.error) {
      out.push(`❌ ${r.error.name === "LoginError" ? r.error.message : redactText(r.error.message.split("\n")[0], { user })}`);
      if (r.error.details) out.push(...r.error.details.split("\n").map((l) => `  ${redactText(l, { user })}`));
      continue;
    }
    const s = r.saved;
    if (s.conditions) out.push(`查詢條件：${Object.entries(s.conditions).map(([k, v]) => `${k} ${v}`).join("｜")}`);
    if (s.queueRow) out.push(`我的報表：${s.queueRow.name}（${s.queueRow.status}）`);
    out.push(`檔案：${path.basename(s.file)}（${r.workbook.type}，${s.size} bytes${s.suggestedFilename ? `，原檔名 ${s.suggestedFilename}` : ""}）`);
    out.push(`工作表：${r.workbook.sheets.map((sh) => `${sh.name}（${sh.rows.length} 列）`).join("、")}`);
    if (s.dialogs?.length) out.push(`跳出的訊息：${s.dialogs.join("；")}`);
    for (const n of s.notes || []) out.push(`- ${n}`);
    out.push(r.job.key === "bank" ? formatPayBank(r.parsed, { verify }) : r.job.key === "pay" ? formatPayReport(r.parsed) : formatWeekly(r.parsed));
    if (r.dumpFile) out.push(`結構傾印（給人對照版面，含金額）：${path.relative(process.cwd(), r.dumpFile) || r.dumpFile}`);
  }
  // 有到貨率明細時，順便把應付帳款對帳單的扣款對到 PO（這次沒下載應付帳款對帳單就用最新下載的那份）
  const weekly = results.find((r) => r.job.key === "weekly" && r.parsed);
  if (weekly && penaltySource) out.push("", formatLinks(penaltySource, weekly.parsed.rows));
  return out;
}

/** 對 PO 用的到貨率扣款：這次的應付帳款對帳單，沒有就讀最新下載的那份 */
function penaltiesFor(results, outDir) {
  if (!results.some((r) => r.job.key === "weekly" && r.parsed)) return null;
  const pay = results.find((r) => r.job.key === "pay" && r.parsed);
  if (pay) return pay.parsed.penalties;
  const file = latestDownload(outDir, "pay");
  return file ? parsePayReport(readWorkbook(file)).penalties : null;
}

/** --local：不登入，重新解析最新下載的檔案 */
function runLocal(outDir, jobs, { verify }) {
  const results = [];
  for (const job of jobs) {
    const file = latestDownload(outDir, job.key);
    if (!file) {
      results.push({ job, error: new Error(`output/reports/ 裡沒有 ${job.key}-*.xls 檔（先不加 --local 跑一次下載）`) });
      continue;
    }
    const workbook = readWorkbook(file);
    const parsed = PARSERS[job.key](workbook);
    // 結構傾印也重寫一份（改了解析程式、或傾印檔不見時方便對照）
    const dumpFile = file.replace(/\.xlsx?$/, ".dump.txt");
    fs.writeFileSync(dumpFile, `${dumpWorkbook(workbook)}\n`, { mode: 0o600 });
    results.push({ job, workbook, parsed, dumpFile, saved: { file, size: fs.statSync(file).size } });
  }
  const time = new Date().toLocaleString("zh-TW", { timeZone: "Asia/Taipei", hour12: false });
  const penaltySource = penaltiesFor(results, outDir);
  console.log([`特力報表解析（本機已下載的檔案，沒有登入特力；${time} 台北時間）`, ...formatResults(results, { verify, user: "", penaltySource })].join("\n"));
  if (results.some((r) => r.error)) process.exitCode = 1;
}

async function main() {
  const { values } = parseArgs({
    options: {
      verify: { type: "boolean", default: false },
      local: { type: "boolean", default: false },
      only: { type: "string", default: "" },
      weeks: { type: "string" },
      "bank-from": { type: "string" },
      "bank-to": { type: "string" },
      "ym-from": { type: "string" },
      "ym-to": { type: "string" },
    },
  });
  if (values.only && !["bank", "pay", "weekly"].includes(values.only)) throw new Error("--only 只能是 bank、pay 或 weekly");
  const ranges = defaultRanges();
  if (values.verify) {
    ranges.bankFrom = parseDateArg(VERIFY_RANGE.bankFrom);
    ranges.bankTo = parseDateArg(VERIFY_RANGE.bankTo);
    ranges.ymFrom = parseYmArg(VERIFY_RANGE.ymFrom);
    ranges.ymTo = parseYmArg(VERIFY_RANGE.ymTo);
  }
  if (values["bank-from"]) ranges.bankFrom = parseDateArg(values["bank-from"], "--bank-from");
  if (values["bank-to"]) ranges.bankTo = parseDateArg(values["bank-to"], "--bank-to");
  if (values["ym-from"]) ranges.ymFrom = parseYmArg(values["ym-from"], "--ym-from");
  if (values["ym-to"]) ranges.ymTo = parseYmArg(values["ym-to"], "--ym-to");
  const thisWeek = weekOfDate(taipeiToday());
  let weeks = { from: weeksBefore(thisWeek, 9), to: thisWeek };
  if (values.verify) weeks = parseWeeksArg(VERIFY_RANGE.weeks, "--weeks");
  if (values.weeks) weeks = parseWeeksArg(values.weeks, "--weeks");

  const outDir = path.join(process.env.TESTRITE_OUTPUT_DIR || path.join(BOT_DIR, "output"), "reports");
  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  const jobs = [
    { key: "bank", action: "PayBankReport.action", title: "銀行電匯對帳單", fill: payBankConditions(ranges.bankFrom, ranges.bankTo) },
    { key: "pay", action: "PayReport.action", title: "應付帳款對帳單", fill: payReportConditions(ranges.ymFrom, ranges.ymTo) },
    { key: "weekly", action: "WeeklyRateReport.action", title: "每週到貨率暨延誤交貨扣款明細表", fill: weeklyRateConditions(weeks.from, weeks.to) },
  ].filter((j) => (values.only ? j.key === values.only : j.key !== "weekly")); // 到貨率明細只在 --only weekly 時下載
  if (values.local) return runLocal(outDir, jobs, { verify: values.verify });
  const config = getTestriteConfig();

  const results = [];
  let guardInfo = { violations: [], allowed: new Map() };
  const watchdog = setTimeout(() => {
    progress(`超過 ${OVERALL_LIMIT_MS / 60_000} 分鐘還沒跑完，強制結束`);
    process.exit(1);
  }, OVERALL_LIMIT_MS);
  watchdog.unref();
  progress(`開始：${jobs.map((j) => j.title).join("、")}。報表要在特力排隊產生，整個過程大約 3～15 分鐘，每一步都會印出進度`);
  progress("登入特力後台");
  try {
    await withTestriteSession(
      config,
      async ({ page, guard }) => {
        guardInfo = guard;
        progress("登入完成");
        for (const [index, job] of jobs.entries()) {
          const tag = `（${index + 1}/${jobs.length}）${job.title}`;
          try {
            const saved = await generateReport(page, config, job.action, job.fill, {
              outDir,
              baseName: `${job.key}-${stamp}`,
              progress: (message) => progress(`${tag}：${message}`),
            });
            const workbook = readWorkbook(saved.file);
            const dumpFile = path.join(outDir, `${job.key}-${stamp}.dump.txt`);
            fs.writeFileSync(dumpFile, `${dumpWorkbook(workbook)}\n`, { mode: 0o600 });
            const parsed = PARSERS[job.key](workbook);
            results.push({ job, saved, workbook, dumpFile, parsed });
            progress(`${tag}：解析完成`);
          } catch (error) {
            results.push({ job, error });
            progress(`${tag}：失敗${index < jobs.length - 1 ? "，繼續下一份" : ""}（原因在最後的結果裡）`);
          }
        }
      },
      { allowPosts: REPORT_POST_RULES, denyRules: REPORT_DENY_RULES },
    );
  } finally {
    clearTimeout(watchdog);
    const out = [];
    const time = new Date().toLocaleString("zh-TW", { timeZone: "Asia/Taipei", hour12: false });
    out.push(`特力報表下載（${time} 台北時間）`);
    out.push(...formatResults(results, { verify: values.verify, user: config.user, penaltySource: penaltiesFor(results, outDir) }));
    out.push("");
    const v = guardInfo.violations;
    out.push(`唯讀保護：${v.length ? `⚠️ 擋下 ${v.length} 個請求：${v.join("、")}` : "沒有擋下任何請求 ✅"}`);
    for (const [request, names] of guardInfo.allowed) out.push(`放行的請求：${request}（送出欄位：${names.join(", ") || "—"}）`);
    console.log(out.join("\n"));
    if (v.length) process.exitCode = 2;
    else if (results.some((r) => r.error) || results.length < jobs.length) process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`❌ ${error.name === "LoginError" ? error.message : redactText(error.message.split("\n")[0])}`);
    if (error.details) console.error(error.details.split("\n").map((line) => redactText(line)).join("\n"));
    process.exit(1);
  });
}
