// 應付帳款對帳單（PayReport）的 Excel 解析：只找「未達交貨率扣款」和它的營業稅（每日檢查 E 用）。
// 例：「202638W 未達交貨率扣款 -13,223」、下一行「營業稅(扣款) -661」。
import { cellText, nonEmpty, toAmount } from "./xls.mjs";

const PENALTY = /未達交貨率|到貨率|延誤交貨/;
const TAX = /營業稅/;
const PO_IN_TEXT = /(?<!\d)(1\d{9})(?!\d)/;
const REF_IN_TEXT = /(?<![\dA-Za-z])(\d{6}[A-Z])(?![\dA-Za-z])/; // 例：202638W（年＋週次＋W）
const YM_IN_TEXT = /入帳年月\D{0,3}(\d{4})[/\-]?(\d{2})/;

const lastAmount = (row) => {
  for (let c = row.length - 1; c >= 0; c--) {
    const text = cellText(row[c]);
    if (row[c]?.t !== "n" && !/^[-−(]?[\d,]+\)?$/.test(text)) continue;
    if (/^\d{8,}$/.test(text)) continue; // PO 號、日期之類
    const a = toAmount(row[c]);
    if (a !== null) return a;
  }
  return null;
};

/**
 * @returns {{ penalties: Array<{ ref, description, amount, tax, po, ym, row }>, notes: string[] }}
 *   ref：扣款單號（例如 202638W），找不到時用「入帳年月:說明:金額」當代號
 */
export function parsePayReport({ sheets }) {
  const penalties = [];
  const notes = [];
  for (const sheet of sheets) {
    let ym = null;
    let last = null;
    sheet.rows.forEach((row, r) => {
      const cells = nonEmpty(row);
      if (!cells.length) return;
      const text = cells.map((x) => x.text).join(" ");
      const ymMatch = text.match(YM_IN_TEXT);
      if (ymMatch) ym = `${ymMatch[1]}-${ymMatch[2]}`;

      if (PENALTY.test(text)) {
        const amount = lastAmount(row);
        if (amount === null) return; // 表頭或說明文字
        const ref = (text.match(REF_IN_TEXT) || [])[1] || null;
        const description = cells
          .filter((x) => x.cell.t !== "n" && toAmount(x.cell) === null)
          .map((x) => x.text)
          .join(" ");
        last = {
          ref: ref || `${ym || "?"}:${description}:${amount}`,
          hasRef: Boolean(ref),
          description,
          amount,
          tax: null,
          po: (text.match(PO_IN_TEXT) || [])[1] || null,
          ym,
          row: r + 1,
          sheet: sheet.name,
        };
        penalties.push(last);
        return;
      }
      // 扣款後面 3 列內的「營業稅(扣款)」算這筆扣款的稅
      if (last && TAX.test(text) && r + 1 - last.row <= 3) {
        const amount = lastAmount(row);
        if (amount !== null && last.tax === null) last.tax = amount;
        return;
      }
    });
  }
  for (const p of penalties) if (!p.hasRef) notes.push(`第 ${p.row} 列的到貨率扣款找不到扣款單號，用說明和金額當代號`);
  return { penalties, notes };
}
