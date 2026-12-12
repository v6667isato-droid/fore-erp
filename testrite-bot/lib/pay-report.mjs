// 應付帳款對帳單（PayReport）的 Excel 解析：依入帳年月分段，每段有貨款、扣款、預計匯款日期、總計金額。
// 每日檢查 E 用它找「未達交貨率扣款」；之後的對帳頁也可以用各段的預計匯款日期和金額。
//
// 實際版面（2026/12/12 下載）：每個入帳年月一段——
//   抬頭「入帳年月：2026/10月」（另有一列「挑選入帳年月：2026/06月至2027/02」是查詢條件，不是這段的年月）
//   表頭 項次｜進退貨店別｜發票/折讓店別｜發票/折讓號碼｜發票/折讓日期｜訂貨單/合營對帳單/（下一列：退貨單/折扣名稱）
//        ｜驗收日期｜付款條件｜金額｜電子憑證
//   明細 貨款「PO#1053334699」；扣款「202638W P02 未達交貨率扣款」-13,223、下一列「營業稅(扣款)」-661（同一個折讓號碼）
//   結尾「預計匯款日期：2027/02/28」「總計金額：$45,998」；沒有資料的月份寫「您查詢之本月份之應付帳款為0」
// 這份報表不含平台交易費代扣，實際匯款以銀行電匯對帳單為準。
import { cellText, nonEmpty, toAmount, toIsoDate } from "./xls.mjs";
import { classifyLine, lastAmount, mapHeader, poInText } from "./pay-bank.mjs";

const PENALTY = /未達交貨率|到貨率|延誤交貨/;
const TAX = /營業稅/;
const BLOCK_YM = /^入帳年月\s*[:：]\s*(\d{4})\s*[/\-年]\s*(\d{1,2})/;
// 扣款單號：202638W（年＋週次＋W），後面可能接序號，例如「202638W P02」
const REF_IN_TEXT = /(?<![\dA-Za-z])(\d{6}[A-Z])(?:\s+([A-Z]\d{1,3}))?(?![\dA-Za-z])/;

/** 結尾列：「預計匯款日期：」後面的日期、「總計金額：」後面的金額 */
function readFooter(row) {
  const cells = nonEmpty(row);
  const i = cells.findIndex((x) => /預計匯款日/.test(x.text));
  const date = i >= 0 ? cells.slice(i + 1).map((x) => toIsoDate(x.cell)).find(Boolean) || null : null;
  const total = cells.some((x) => /總計金額|合計金額/.test(x.text)) ? lastAmount(row) : null;
  return { date, total };
}

/**
 * @returns {{
 *   blocks: Array<{ ym, expected_remit_date, total, empty, lines, sheet, row }>,
 *   penalties: Array<{ key, ref, refFull, hasRef, doc_no, doc_date, description, amount, tax, po, ym, expected_remit_date, row }>,
 *   notes: string[]
 * }}
 *   line：{ row, store, invoice_no, invoice_date, description, po, receipt_date, terms, amount, line_type }
 */
/** 扣款說明裡的單號：「202638W P02 未達交貨率扣款」→ { ref: "202638W", refFull: "202638W P02" }（每月對帳也用） */
export function penaltyRef(description) {
  const m = String(description || "").match(REF_IN_TEXT);
  return m ? { ref: m[1], refFull: m[2] ? `${m[1]} ${m[2]}` : m[1] } : { ref: null, refFull: null };
}

export function parsePayReport({ sheets }) {
  const blocks = [];
  const notes = [];
  for (const sheet of sheets) {
    let block = null;
    let header = null;
    sheet.rows.forEach((row, r) => {
      const cells = nonEmpty(row);
      if (!cells.length) return;
      const text = cells.map((x) => x.text).join(" ");

      const ymCell = cells.find((x) => BLOCK_YM.test(x.text));
      if (ymCell) {
        const m = ymCell.text.match(BLOCK_YM);
        block = { ym: `${m[1]}-${m[2].padStart(2, "0")}`, expected_remit_date: null, total: null, empty: false, lines: [], sheet: sheet.name, row: r + 1 };
        blocks.push(block);
        header = null;
        return;
      }
      if (!block) return;
      if (/應付帳款為0/.test(text)) {
        block.empty = true;
        return;
      }
      const mapped = mapHeader(row);
      if (mapped) {
        header = mapped;
        return;
      }
      if (/預計匯款日|總計金額/.test(text)) {
        const { date, total } = readFooter(row);
        if (date) block.expected_remit_date = date;
        if (total !== null) block.total = total;
        return;
      }
      if (!header || header.amount === null) return;
      const amount = toAmount(row[header.amount]);
      if (amount === null) return; // 空白月份的「項次 1」、表頭第二列之類
      const get = (key) => (header[key] !== undefined ? cellText(row[header[key]]) : "");
      const description = get("description");
      const line = {
        row: r + 1,
        store: get("store") || null,
        invoice_no: get("invoice_no") || null,
        invoice_date: header.invoice_date !== undefined ? toIsoDate(row[header.invoice_date]) : null,
        description: description || null,
        po: poInText(description) || poInText(get("po")),
        receipt_date: header.receipt_date !== undefined ? toIsoDate(row[header.receipt_date]) : null,
        terms: get("terms") || null,
        amount,
      };
      line.line_type = classifyLine(line);
      block.lines.push(line);
    });
  }

  // 到貨率扣款：主行＋後面同一個折讓號碼（或緊接著）的「營業稅(扣款)」
  const penalties = [];
  for (const block of blocks) {
    block.lines.forEach((line, i) => {
      if (!PENALTY.test(line.description || "")) return;
      const taxLine = block.lines
        .slice(i + 1, i + 4)
        .find((l) => TAX.test(l.description || "") && (!line.invoice_no || !l.invoice_no || l.invoice_no === line.invoice_no));
      const { ref, refFull } = penaltyRef(line.description);
      penalties.push({
        key: `${line.invoice_no || block.ym}:${refFull || `${line.description}:${line.amount}`}`,
        ref,
        refFull,
        hasRef: Boolean(ref),
        doc_no: line.invoice_no,
        doc_date: line.invoice_date,
        description: line.description,
        amount: line.amount,
        tax: taxLine ? taxLine.amount : null,
        po: line.po,
        ym: block.ym,
        expected_remit_date: block.expected_remit_date,
        row: line.row,
      });
    });
  }

  if (!blocks.length) notes.push("找不到「入帳年月：」的段落，請看結構傾印");
  for (const b of blocks) {
    const sum = b.lines.reduce((s, l) => s + l.amount, 0);
    if (b.lines.length && b.total === null) notes.push(`入帳年月 ${b.ym} 找不到總計金額`);
    else if (b.lines.length && sum !== b.total) notes.push(`入帳年月 ${b.ym} 明細加總 ${sum} 和總計金額 ${b.total} 不同`);
    if (!b.lines.length && !b.empty && b.total) notes.push(`入帳年月 ${b.ym} 有總計金額 ${b.total} 但讀不到明細`);
    for (const l of b.lines) {
      if (l.line_type === "other") notes.push(`入帳年月 ${b.ym} 第 ${l.row} 列認不出類型：「${(l.description || "").slice(0, 30)}」${l.amount}`);
    }
  }
  for (const p of penalties) {
    if (!p.hasRef) notes.push(`第 ${p.row} 列的到貨率扣款找不到扣款單號（例如 202638W），用說明和金額當代號`);
    if (p.tax === null) notes.push(`第 ${p.row} 列的到貨率扣款找不到它的營業稅`);
  }
  return { blocks, penalties, notes };
}
