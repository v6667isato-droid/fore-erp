// 銀行電匯對帳單（PayBankReport）的 Excel 解析：月結的核心資料。
// 每筆匯款：匯款日期、明細（貨款行 PO＋發票＋驗收日＋金額；平台交易費代扣等負數行）、總計（= 匯款金額）。
// 一份報表可能有多筆匯款，依匯款日期分組。
//
// 版面還沒看過真的檔案，所以用表頭文字找欄位，不寫死欄位位置；認不出來的會寫在 notes。
import { cellText, dateInText, nonEmpty, toAmount, toIsoDate } from "./xls.mjs";

/** 表頭文字 → 欄位。順序重要：比較明確的放前面 */
const HEADER_RULES = [
  ["remit_date", /匯款日/],
  ["invoice_date", /發票日/],
  ["receipt_date", /驗收日/],
  ["invoice_no", /發票號|折讓單號|發票\/折讓/],
  ["po", /訂單編號|訂單號|採購單號|^PO/i],
  ["receipt_no", /驗收單號|驗收單編號/],
  ["store", /店別|門市|店名/],
  ["description", /摘要|說明|項目|備註|內容|類別|科目/],
  ["amount", /金額|應付|總額|合計/],
];

const TOTAL_ROW = /總計|合計|匯款金額|實付金額/;
const SUBTOTAL_ROW = /小計/;
const PO_IN_TEXT = /(?<!\d)(1\d{9})(?!\d)/;

/** 金額欄有好幾個時（未稅、稅額、含稅），挑明細要用的那一欄：含稅＞應付／付款＞總額／合計＞其他「金額」 */
function pickAmountColumn(columns) {
  const score = ({ text }) => {
    if (/未稅|稅額/.test(text) && !/含稅/.test(text)) return 0;
    if (/含稅/.test(text)) return 4;
    if (/應付|付款|匯款/.test(text)) return 3;
    if (/總額|合計/.test(text)) return 2;
    return 1;
  };
  const ranked = [...columns].sort((a, b) => score(b) - score(a));
  return ranked.length && score(ranked[0]) > 0 ? ranked[0].col : null;
}

/** 這一列是不是表頭：至少認得 3 種欄位，而且沒有金額數字 */
export function mapHeader(row) {
  const cells = nonEmpty(row);
  if (cells.some((x) => x.cell.t === "n")) return null;
  const map = {};
  const amountCols = [];
  for (const { col, text } of cells) {
    if (text.length > 20) continue;
    const rule = HEADER_RULES.find(([, re]) => re.test(text));
    if (!rule) continue;
    if (rule[0] === "amount") amountCols.push({ col, text });
    else if (map[rule[0]] === undefined) map[rule[0]] = col;
  }
  const kinds = Object.keys(map).length + (amountCols.length ? 1 : 0);
  if (kinds < 3 || !amountCols.length) return null;
  map.amount = pickAmountColumn(amountCols);
  map.amountColumns = amountCols;
  map.labels = Object.fromEntries(cells.map((x) => [x.col, x.text]));
  return map;
}

/** 明細行的類型（對應 channel_statement_lines.line_type） */
export function classifyLine({ po, description }) {
  const d = description || "";
  if (/匯費/.test(d)) return "remit_fee";
  if (/未達交貨率|到貨率|延誤交貨/.test(d)) return "delivery_penalty";
  if (/營業稅/.test(d) && /扣款/.test(d)) return "delivery_penalty";
  if (/設定費/.test(d) && !/交易費/.test(d)) return "setup_fee";
  if (/交易費|平台費|服務費/.test(d)) return "platform_fee";
  if (po) return "goods";
  return "other";
}

/** 一列裡的「匯款日期」：同一格（匯款日期：2026/08/03）或後面的格子。有兩個日期的是查詢區間，不算 */
function remitDateInRow(row) {
  const cells = nonEmpty(row);
  const i = cells.findIndex((x) => /匯款日/.test(x.text));
  if (i < 0) return null;
  const dates = cells.map((x) => toIsoDate(x.cell)).filter(Boolean);
  const textDates = cells.map((x) => x.text).join(" ").match(/\d{2,4}[/\-.]\d{1,2}[/\-.]\d{1,2}/g) || [];
  if (textDates.length > 1 || /[~～至]/.test(cells.map((x) => x.text).join(" "))) return null;
  return dateInText(cells[i].text) || dates[0] || null;
}

const lastAmount = (row) => {
  for (let c = row.length - 1; c >= 0; c--) {
    const a = toAmount(row[c]);
    if (a !== null && !(row[c]?.t === "s" && /^\d{8,}$/.test(cellText(row[c])))) return a;
  }
  return null;
};

/**
 * 解析電匯對帳單。
 * @returns {{ remittances: Array<{ remit_date, total, lines, sheet }>, notes: string[], header: object|null }}
 *   line：{ row, po, invoice_no, invoice_date, receipt_date, store, description, amount, line_type }
 */
export function parsePayBank({ sheets }) {
  const notes = [];
  const remittances = [];
  let header = null;
  let firstHeader = null;

  for (const sheet of sheets) {
    let current = null;
    const start = (remitDate, r) => {
      current = { remit_date: remitDate, total: null, lines: [], sheet: sheet.name, startRow: r + 1 };
      remittances.push(current);
    };

    sheet.rows.forEach((row, r) => {
      const cells = nonEmpty(row);
      if (!cells.length) return;
      const text = cells.map((x) => x.text).join(" ");

      const mapped = mapHeader(row);
      if (mapped) {
        header = mapped;
        firstHeader ||= mapped;
        return;
      }

      const remitDate = remitDateInRow(row);
      if (remitDate && !TOTAL_ROW.test(text)) {
        start(remitDate, r);
        return;
      }

      if (!header) return; // 表頭之前的抬頭、查詢條件
      if (SUBTOTAL_ROW.test(text)) return;

      if (TOTAL_ROW.test(text)) {
        const total = (header.amount !== null ? toAmount(row[header.amount]) : null) ?? lastAmount(row);
        if (total === null) return;
        if (!current) start(remitDate, r);
        if (current.total !== null) notes.push(`${sheet.name} 第 ${r + 1} 列：同一筆匯款有第二個總計，取後面那個`);
        current.total = total;
        if (remitDate && !current.remit_date) current.remit_date = remitDate;
        current = null; // 總計之後是下一筆匯款
        return;
      }

      const amount = (header.amount !== null ? toAmount(row[header.amount]) : null) ?? lastAmount(row);
      if (amount === null) return;
      const get = (key) => (header[key] !== undefined ? cellText(row[header[key]]) : "");
      const po = (get("po").match(PO_IN_TEXT) || text.match(PO_IN_TEXT) || [])[1] || null;
      const used = new Set(["po", "invoice_no", "invoice_date", "receipt_date", "store", "receipt_no", "remit_date"].map((k) => header[k]));
      for (const a of header.amountColumns) used.add(a.col);
      const description =
        get("description") ||
        cells
          .filter((x) => !used.has(x.col) && x.cell.t !== "n")
          .map((x) => x.text)
          .join(" ");
      const lineRemitDate = header.remit_date !== undefined ? toIsoDate(row[header.remit_date]) : null;
      if (lineRemitDate && (!current || (current.remit_date && current.remit_date !== lineRemitDate))) start(lineRemitDate, r);
      if (!current) start(null, r);
      if (lineRemitDate && !current.remit_date) current.remit_date = lineRemitDate;
      const line = {
        row: r + 1,
        po,
        invoice_no: get("invoice_no") || null,
        invoice_date: header.invoice_date !== undefined ? toIsoDate(row[header.invoice_date]) : null,
        receipt_date: header.receipt_date !== undefined ? toIsoDate(row[header.receipt_date]) : null,
        store: get("store") || null,
        description: description || null,
        amount,
      };
      line.line_type = classifyLine(line);
      current.lines.push(line);
    });
  }

  const result = remittances.filter((m) => m.lines.length || m.total !== null);
  if (!firstHeader) notes.push("找不到明細的表頭（要有訂單編號、發票號碼、金額之類的欄位），請看結構傾印");
  for (const m of result) {
    if (!m.remit_date) notes.push(`${m.sheet} 第 ${m.startRow} 列開始的那筆匯款找不到匯款日期`);
    const sum = m.lines.reduce((s, l) => s + l.amount, 0);
    if (m.total === null) notes.push(`${m.remit_date || "（無日期）"} 那筆匯款找不到總計列`);
    else if (sum !== m.total) notes.push(`${m.remit_date || "（無日期）"} 明細加總 ${sum} 和總計 ${m.total} 不同`);
  }
  return { remittances: result, notes, header: firstHeader ? { labels: firstHeader.labels, amount: firstHeader.amount } : null };
}

/** 規格附的測試資料（Patrick 人工核對過）：電匯單總計、貨款、扣款各行 */
export const TEST_REMITTANCES = [
  { remit_date: "2026-08-03", total: 388_548, goods: 398_586, goodsCount: 8, deductions: [-3_473, -323, -323, -5_207, -263, -449] },
  { remit_date: "2026-10-01", total: 19_907, goods: 21_540, pos: ["1053334574"], deductions: [-449, -1_184] },
  { remit_date: "2026-12-01", total: 50_134, goods: 51_481, pos: ["1053334678", "1053334597"], deductions: [-898, -449] },
];

/** 和測試資料比對；回傳每筆的檢查結果 */
export function verifyAgainstTestData(remittances, tests = TEST_REMITTANCES) {
  const sortNum = (a) => [...a].sort((x, y) => x - y);
  return tests.map((t) => {
    const m = remittances.find((r) => r.remit_date === t.remit_date);
    if (!m) return { remit_date: t.remit_date, found: false, checks: [] };
    const goodsLines = m.lines.filter((l) => l.line_type === "goods");
    const others = m.lines.filter((l) => l.line_type !== "goods");
    const goods = goodsLines.reduce((s, l) => s + l.amount, 0);
    const checks = [
      { name: "電匯單總計", expected: t.total, actual: m.total },
      { name: "貨款合計", expected: t.goods, actual: goods },
      { name: "扣款各行", expected: sortNum(t.deductions).join(", "), actual: sortNum(others.map((l) => l.amount)).join(", ") },
      { name: "明細加總＝總計", expected: m.total, actual: m.lines.reduce((s, l) => s + l.amount, 0) },
    ];
    if (t.goodsCount) checks.push({ name: "貨款張數", expected: t.goodsCount, actual: goodsLines.length });
    if (t.pos) checks.push({ name: "貨款 PO", expected: [...t.pos].sort().join(", "), actual: goodsLines.map((l) => l.po).sort().join(", ") });
    for (const c of checks) c.ok = String(c.expected) === String(c.actual);
    return { remit_date: t.remit_date, found: true, checks };
  });
}
