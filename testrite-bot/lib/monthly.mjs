// 第 6 步：每月對帳的判斷邏輯（不含登入、ERP 存取，方便測試）。
//
// 銀行電匯對帳單的一筆匯款 → 一筆 channel_statements（Hola）＋明細行：
//   statement_month 入帳年月（貨款行的入帳年月）、total_amount 應付（貨款合計）、
//   paid_amount 實收（電匯單總計 − 匯費 10）、paid_date 匯款日期、
//   external_ref「testrite:匯款日期:電匯單總計」（同一筆匯款只建立一次）。
// 驗算，任何一項不過就標「異常」：
//   1. 應付 − 扣款 − 匯費 ＝ 實收（明細加總要等於電匯單總計）
//   2. 每月交易費 ＝ 那一期驗收的淨進貨（未稅）× 1.5% × 1.05，整期加總後四捨五入，誤差 ±1
//      一期是「上個月 25 日之後 ～ 這個月 25 日」，12 月結到月底（見 feePeriod）
//   3. 貨款 ＝ ERP 訂單的 channel_unit_price × 數量（含稅）；ERP 上線前驗收的 PO 沒有訂單，不核對
// 對到的 ERP 訂單標記「已結清」（和謝木木的登錄收款一樣只改 payment_status）；
// 收到的貨款不到 ERP 金額的 98%（分批驗收）先不標，等收齊。
import { penaltyRef } from "./pay-report.mjs";

export const REMIT_FEE = 10;
export const FEE_RATE = 0.015 * 1.05;
/** 貨款收到 ERP 金額的幾成算收齊（ERP 通路價常常是整數，和特力差幾十元，例如 30,000 對 29,941） */
export const PAID_RATIO = 0.98;
/** 交易費驗算：驗收月份要比訂單狀態查詢的起點晚幾個月，才算資料齊（訂單下單後幾個月才驗收） */
export const FEE_COVERAGE_LAG_MONTHS = 6;

/**
 * 交易費每月幾日結帳（照驗收日期）。2026/08～12/01 三筆匯款、2025/12～2026/10 共 9 個月的交易費反推：
 * 2/27、6/29、7/27、10/28、10/29 驗收的都算到下個月，5/18 算當月，所以結帳日在 18～26 日之間，先用 25 日；
 * 不過 2025/12/25～12/29 驗收的算在 12 月，看起來 12 月是年底結帳到月底（2026/12 的交易費出來再確認）。
 * 發票日期分月對不上（12 月驗收的發票開在 3/23，交易費還是算 12 月），所以不是照發票。
 */
export const FEE_CUTOFF_DAY = 25;

/** ERP 第一張訂單的日期：在這之前驗收的 PO，ERP 本來就沒有訂單 */
export const ERP_START_DATE = "2026-03-16";

/** 電匯單看不出設定費：規格附的測試資料（Patrick 人工核對過）。key 是交易費的月份 */
export const SETUP_FEES = { "2026-01": 3_150, "2025-11": 263 };

export const LINE_LABEL = {
  goods: "貨款",
  platform_fee: "交易費",
  setup_fee: "設定費",
  delivery_penalty: "到貨率扣款",
  penalty_refund: "扣款退回",
  adjustment: "其他",
  remit_fee: "匯費",
};

const fmt = (n) => (n === null || n === undefined ? "—" : Number(n).toLocaleString("en-US"));
/** 帶正負號的金額，負號用「−」（和規格的訊息一樣） */
export const signed = (n) => `${n < 0 ? "−" : "+"}${fmt(Math.abs(n))}`;
const ymSlash = (ym) => (ym ? ym.replace("-", "/") : "—");
const mmdd = (iso) => (iso ? `${iso.slice(5, 7)}/${iso.slice(8, 10)}` : "—");

/** 同一筆匯款的唯一鍵（channel_statements.external_ref） */
export const statementRef = (remittance) => `testrite:${remittance.remit_date}:${remittance.total}`;

/** YYYY-MM 加減月份 */
export function addYm(ym, months) {
  const [y, m] = ym.split("-").map(Number);
  const total = y * 12 + (m - 1) + months;
  return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, "0")}`;
}

/**
 * 訂單狀態查詢 → 每月驗收的淨進貨（未稅）。同一張驗收單只算一次，已取消的不算。
 * @returns {Map<string, { untaxed: number, receipts: Array<{ po, receipt_no, date, untaxed }> }>}  key 是 YYYY-MM
 */
export function monthlyReceipts(poRows) {
  const out = new Map();
  const seen = new Set();
  for (const r of poRows) {
    if (r.is_cancelled || !r.receipt_date || r.receipt_amount_untaxed === null || r.receipt_amount_untaxed === undefined) continue;
    const key = `${r.po_number}|${r.receipt_no || ""}|${r.receipt_date}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const ym = r.receipt_date.slice(0, 7);
    if (!out.has(ym)) out.set(ym, { untaxed: 0, receipts: [] });
    const month = out.get(ym);
    month.untaxed += r.receipt_amount_untaxed;
    month.receipts.push({ po: r.po_number, receipt_no: r.receipt_no, date: r.receipt_date, untaxed: r.receipt_amount_untaxed });
  }
  return out;
}

/**
 * M 月交易費算哪一段驗收：上個月 day 日之後 ～ M 月 day 日；12 月結到月底，所以 1 月從 1 日開始。
 * @returns {{ from: string, to: string, label: string }}  from 不含、to 含（YYYY-MM-DD 字串比較）
 */
export function feePeriod(ym, day = FEE_CUTOFF_DAY) {
  const prev = addYm(ym, -1);
  const month = Number(ym.slice(5, 7));
  const dd = String(day).padStart(2, "0");
  const fullStart = month === 1 || day >= 31;
  const from = fullStart ? `${prev}-31` : `${prev}-${dd}`;
  const to = month === 12 || day >= 31 ? `${ym}-31` : `${ym}-${dd}`;
  const start = fullStart ? `${ym}-01` : `${prev}-${String(day + 1).padStart(2, "0")}`;
  const end = month === 12 ? "12/31" : day >= 31 ? "月底" : mmdd(to);
  return { from, to, label: `${mmdd(start)}～${end}` };
}

const allReceipts = (receipts) => [...receipts.values()].flatMap((m) => m.receipts);
const sumUntaxed = (list) => list.reduce((s, r) => s + r.untaxed, 0);

/**
 * 交易費對不上時找結帳日：回傳算得出這筆交易費的結帳日 day（1～31，31＝整個月），12 月一樣結到月底。
 * 只是給人判斷用的線索，不影響驗算結果。
 */
export function feeCutoffs(receipts, ym, fee) {
  const all = allReceipts(receipts);
  const out = [];
  for (let day = 1; day <= 31; day += 1) {
    const { from, to } = feePeriod(ym, day);
    const untaxed = sumUntaxed(all.filter((r) => r.date > from && r.date <= to));
    if (Math.abs(Math.round(untaxed * FEE_RATE) - fee) <= 1) out.push(day);
  }
  return out;
}

/** 交易費行的月份：入帳年月欄，沒有的話看說明「20260901平台交易費」 */
function feeMonth(line) {
  if (line.ym) return line.ym;
  const m = String(line.description || "").match(/(20\d{2})(\d{2})\d{2}\s*平台交易費/);
  return m ? `${m[1]}-${m[2]}` : null;
}

/** 最常出現的值 */
function mostCommon(values) {
  const count = new Map();
  for (const v of values.filter(Boolean)) count.set(v, (count.get(v) || 0) + 1);
  return [...count.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? null;
}

/**
 * 一筆匯款 → 要寫進 ERP 的對帳單、明細、驗算結果、要標記收款的訂單。
 * @param {object} remittance  parsePayBank 的一筆 { remit_date, total, lines }
 * @param {object} ctx
 * @param {Array}  ctx.orders       loadHolaOrders 的結果（要有 external_po_number、payment_status、channel_total、deleted_at）
 * @param {Map}    ctx.receipts     monthlyReceipts 的結果；null 代表這次沒查訂單狀態（交易費不驗算）
 * @param {string} ctx.coverageFrom 交易費能驗算的最早月份（YYYY-MM）
 * @param {Map}    ctx.penaltyPos   到貨率扣款 external_ref → PO（每日檢查對到的）
 * @param {Map}    ctx.priorGoods   之前的特力對帳單已經收過的貨款：PO → 金額
 */
export function buildStatement(remittance, { orders = [], receipts = null, coverageFrom = null, penaltyPos = new Map(), priorGoods = new Map() } = {}) {
  const lines = [];
  const checks = [];
  const problems = [];
  const notes = [];
  const byPo = new Map();
  for (const o of orders) {
    if (o.deleted_at || !o.external_po_number) continue;
    if (byPo.has(o.external_po_number)) notes.push(`PO ${o.external_po_number} 在 ERP 有兩張訂單（${byPo.get(o.external_po_number).order_number}、${o.order_number}），用第一張`);
    else byPo.set(o.external_po_number, o);
  }

  // ---- 明細行 ----
  const goods = remittance.lines.filter((l) => l.line_type === "goods");
  for (const l of goods) {
    const order = byPo.get(l.po) || null;
    const parts = [l.store, `PO#${l.po}`].filter(Boolean).join(" ");
    const extra = [l.receipt_date && `驗收 ${l.receipt_date}`, l.invoice_no && `發票 ${l.invoice_no}`].filter(Boolean).join("，");
    lines.push({ line_type: "goods", order_id: order?.id ?? null, description: extra ? `${parts}（${extra}）` : parts, amount: l.amount, external_ref: l.po });
  }
  // 到貨率扣款：營業稅那行跟著同一張折讓單的扣款行用同一個 external_ref（和每日檢查的 testrite_alerts 一樣）
  const penaltyKeyByDoc = new Map();
  for (const l of remittance.lines) {
    if (l.line_type !== "delivery_penalty") continue;
    const { refFull } = penaltyRef(l.description);
    if (refFull && l.invoice_no) penaltyKeyByDoc.set(l.invoice_no, `${l.invoice_no}:${refFull}`);
  }
  const fees = [];
  for (const l of remittance.lines) {
    if (l.line_type === "goods") continue;
    if (l.line_type === "platform_fee" || l.line_type === "setup_fee") {
      const ym = feeMonth(l);
      const setup = l.line_type === "setup_fee" ? -l.amount : Math.min(SETUP_FEES[ym] ?? 0, -l.amount);
      const fee = l.amount + setup; // 負數
      const ref = ym ? `平台交易費:${ym}` : l.description;
      if (fee !== 0) {
        lines.push({ line_type: "platform_fee", order_id: null, description: setup ? `${l.description}（扣掉設定費 ${fmt(setup)}）` : l.description, amount: fee, external_ref: ref });
        fees.push({ ym, amount: fee });
      }
      if (setup) lines.push({ line_type: "setup_fee", order_id: null, description: `${l.description}（含設定費）`, amount: -setup, external_ref: ref });
      continue;
    }
    if (l.line_type === "delivery_penalty") {
      const { refFull } = penaltyRef(l.description);
      const key = refFull && l.invoice_no ? `${l.invoice_no}:${refFull}` : penaltyKeyByDoc.get(l.invoice_no) || l.invoice_no || null;
      const po = key ? penaltyPos.get(key) : null;
      const order = po ? byPo.get(po) || null : null;
      lines.push({
        line_type: l.amount > 0 ? "penalty_refund" : "delivery_penalty",
        order_id: order?.id ?? null,
        description: [l.description, po && `PO ${po}`].filter(Boolean).join("｜"),
        amount: l.amount,
        external_ref: key,
      });
      continue;
    }
    if (l.line_type === "remit_fee") {
      // 電匯單本身有匯費行（目前沒看過）：照列，下面就不再補一行
      lines.push({ line_type: "remit_fee", order_id: null, description: l.description, amount: l.amount, external_ref: null });
      continue;
    }
    lines.push({ line_type: "adjustment", order_id: null, description: l.description || "（沒有說明）", amount: l.amount, external_ref: l.invoice_no || null });
    notes.push(`看不懂的明細：${l.description || "（沒有說明）"} ${fmt(l.amount)}，先記成「其他」`);
  }
  const bankHasRemitFee = remittance.lines.some((l) => l.line_type === "remit_fee");
  if (!bankHasRemitFee) lines.push({ line_type: "remit_fee", order_id: null, description: "匯費（銀行從匯款扣，電匯單上沒有）", amount: -REMIT_FEE, external_ref: null });

  const totalAmount = goods.reduce((s, l) => s + l.amount, 0);
  const paidAmount = remittance.total === null ? null : remittance.total - (bankHasRemitFee ? 0 : REMIT_FEE);
  const deductions = {};
  for (const l of lines) if (l.line_type !== "goods") deductions[l.line_type] = (deductions[l.line_type] || 0) + l.amount;

  // ---- 驗算 1：應付 − 扣款 − 匯費 ＝ 實收 ----
  const lineSum = lines.reduce((s, l) => s + l.amount, 0);
  if (paidAmount === null) {
    checks.push({ name: "應付 − 扣款 − 匯費 ＝ 實收", ok: false, detail: "電匯單找不到總計金額" });
    problems.push("電匯單找不到總計金額");
  } else {
    const ok = lineSum === paidAmount;
    checks.push({ name: "應付 − 扣款 − 匯費 ＝ 實收", ok, detail: `${fmt(totalAmount)} ${signed(lineSum - totalAmount)} ＝ ${fmt(lineSum)}，實收 ${fmt(paidAmount)}` });
    if (!ok) problems.push(`應付 ${fmt(totalAmount)} 扣完是 ${fmt(lineSum)}，實收 ${fmt(paidAmount)}（差 ${signed(paidAmount - lineSum)}）`);
  }

  // ---- 驗算 2：交易費 ----
  for (const f of fees) {
    const name = `交易費 ${ymSlash(f.ym)}`;
    if (!receipts || !f.ym || !coverageFrom || f.ym < coverageFrom) {
      const why = !receipts ? "這次沒有查訂單狀態" : !f.ym ? "看不出是哪個月" : `訂單狀態只查到 ${ymSlash(coverageFrom)} 以後的驗收`;
      checks.push({ name, ok: null, detail: `扣 ${fmt(-f.amount)}，沒有驗算（${why}）` });
      continue;
    }
    const period = feePeriod(f.ym);
    const all = allReceipts(receipts);
    const counted = all.filter((r) => r.date > period.from && r.date <= period.to);
    const untaxed = sumUntaxed(counted);
    const expected = Math.round(untaxed * FEE_RATE);
    const ok = Math.abs(-f.amount - expected) <= 1;
    const basis = `${period.label} 驗收淨進貨 ${fmt(untaxed)}（${counted.length} 張）× 1.5% × 1.05 ＝ ${fmt(expected)}`;
    const check = { name, ok, detail: `扣 ${fmt(-f.amount)}；${basis}` };
    if (!ok) {
      // 對不上：列出上個月初到這個月底的驗收（標出有沒有算進這期），並試別的結帳日
      const prevStart = `${addYm(f.ym, -1)}-01`;
      check.receipts = all
        .filter((r) => r.date >= prevStart && r.date <= `${f.ym}-31`)
        .map((r) => ({ ...r, counted: counted.includes(r) }))
        .sort((a, b) => a.date.localeCompare(b.date));
      check.cutoffs = feeCutoffs(receipts, f.ym, -f.amount);
      problems.push(`交易費 ${ymSlash(f.ym)} 扣 ${fmt(-f.amount)}，照 ${period.label} 的驗收算應該是 ${fmt(expected)}（淨進貨 ${fmt(untaxed)}）`);
    }
    checks.push(check);
  }

  // ---- 驗算 3：貨款 ＝ ERP，順便決定哪些訂單標記收款 ----
  const paidOrders = [];
  const alreadyPaid = [];
  const partial = [];
  const goodsByPo = new Map();
  const receiptByPo = new Map();
  for (const l of goods) {
    goodsByPo.set(l.po, (goodsByPo.get(l.po) || 0) + l.amount);
    if (l.receipt_date && !(receiptByPo.get(l.po) <= l.receipt_date)) receiptByPo.set(l.po, l.receipt_date);
  }
  const beforeErp = [];
  for (const [po, amount] of goodsByPo) {
    const order = byPo.get(po);
    const name = `貨款 PO ${po}`;
    const receiptDate = receiptByPo.get(po);
    if (!order && receiptDate && receiptDate < ERP_START_DATE) {
      checks.push({ name, ok: null, detail: `${fmt(amount)}，${receiptDate.replaceAll("-", "/")} 驗收，在 ERP 上線前，ERP 沒有這張訂單，不核對` });
      beforeErp.push(po);
      continue;
    }
    if (!order) {
      checks.push({ name, ok: false, detail: `${fmt(amount)}，ERP 找不到這張訂單` });
      problems.push(`PO ${po} 貨款 ${fmt(amount)}，ERP 找不到訂單（到 ERP 通路管理 → Hola → 對帳 手動配對）`);
      continue;
    }
    const prior = priorGoods.get(po) || 0;
    const received = prior + amount;
    const priorText = prior ? `（加上之前收的 ${fmt(prior)}）` : "";
    if (order.channel_total === null || order.channel_total === undefined) {
      checks.push({ name, ok: false, detail: `${fmt(amount)}${priorText}，ERP ${order.order_number} 的通路價沒填齊` });
      problems.push(`PO ${po}（${order.order_number}）ERP 通路價沒填齊，沒辦法核對貨款 ${fmt(amount)}`);
    } else {
      const ok = received === order.channel_total;
      const diff = received - order.channel_total;
      checks.push({ name, ok, detail: `${fmt(amount)}${priorText}，ERP ${order.order_number} ${fmt(order.channel_total)}${ok ? "" : `（差 ${signed(diff)}）`}` });
      if (!ok) problems.push(`PO ${po} 貨款 ${fmt(amount)}${priorText}，ERP ${fmt(order.channel_total)}（差 ${signed(diff)}）`);
    }
    const entry = { order_id: order.id, order_number: order.order_number, po, amount, received, erp: order.channel_total ?? null };
    if (order.payment_status === "已結清") alreadyPaid.push(entry);
    else if (order.channel_total && received < order.channel_total * PAID_RATIO) partial.push(entry);
    else paidOrders.push(entry);
  }
  if (beforeErp.length) notes.push(`${beforeErp.length} 張 PO 在 ERP 上線（${ERP_START_DATE.replaceAll("-", "/")}）前驗收，ERP 沒有訂單，貨款不核對：${beforeErp.join("、")}`);
  for (const p of partial) notes.push(`PO ${p.po}（${p.order_number}）只收到 ${fmt(p.received)}／${fmt(p.erp)}，可能是分批驗收，先不標記已結清`);

  const statementMonth = mostCommon(goods.map((l) => l.ym)) || remittance.remit_date?.slice(0, 7) || null;
  return {
    external_ref: statementRef(remittance),
    remit_date: remittance.remit_date,
    bank_total: remittance.total,
    statement_month: statementMonth ? `${statementMonth}-01` : null,
    total_amount: totalAmount,
    paid_amount: paidAmount,
    status: problems.length ? "異常" : "已收款",
    lines,
    deductions,
    checks,
    problems,
    notes,
    paidOrders,
    alreadyPaid,
    partial,
  };
}

/** 寫進 channel_statements.notes 的文字：來源、驗算結果、問題 */
export function statementNotes(built) {
  const passed = built.checks.filter((c) => c.ok === true).length;
  const failed = built.checks.filter((c) => c.ok === false).length;
  const skipped = built.checks.filter((c) => c.ok === null).length;
  const out = [
    `特力電匯單自動對帳：${built.remit_date} 匯款，電匯單總計 ${fmt(built.bank_total)}，匯費 ${REMIT_FEE}。`,
    `驗算：通過 ${passed} 項${failed ? `、沒過 ${failed} 項` : ""}${skipped ? `、沒驗算 ${skipped} 項` : ""}。`,
    ...built.problems.map((p) => `❌ ${p}`),
    ...built.notes.map((n) => `・${n}`),
  ];
  return out.join("\n");
}

/** 扣款摘要：「交易費 −1,347、匯費 −10」（依類型加總，照固定順序） */
export function deductionSummary(deductions) {
  return ["platform_fee", "setup_fee", "delivery_penalty", "penalty_refund", "adjustment", "remit_fee"]
    .filter((k) => deductions[k])
    .map((k) => `${LINE_LABEL[k]} ${signed(deductions[k])}`)
    .join("、");
}

/**
 * Telegram 月結摘要（這次新建的對帳單；一筆匯款一段）。
 * @param {Array} built  buildStatement 的結果
 * @param {object} p
 * @param {{ from: string, to: string }} p.range  預計匯款日期查詢區間（YYYY-MM-DD）
 * @param {number} p.remittanceCount  電匯單上的匯款筆數（包含之前建立過的）
 */
export function formatMonthlyTelegram(built, { range, remittanceCount }) {
  if (!remittanceCount) {
    return `📊 特力月結（${mmdd(range.from)}～${mmdd(range.to)}）\n電匯對帳單這段期間沒有匯款，請確認特力是否延後付款`;
  }
  return built
    .map((b) => {
      const out = [`📊 特力月結（${mmdd(b.remit_date)} 匯款）`, `應付 ${fmt(b.total_amount)} ｜實收 ${fmt(b.paid_amount)}`];
      const ded = deductionSummary(b.deductions);
      if (ded) out.push(`扣款：${ded}`);
      if (b.paidOrders.length) out.push(`${b.paidOrders.length} 張訂單已標記收款 ✅`);
      for (const p of b.partial) out.push(`PO ${p.po} 只收到部分貨款（${fmt(p.received)}／${fmt(p.erp)}），沒有標記收款`);
      if (b.problems.length) {
        out.push("⚠️ 驗算沒過，對帳單標為「異常」：");
        for (const p of b.problems) out.push(`- ${p}`);
      }
      return out.join("\n");
    })
    .join("\n\n");
}
