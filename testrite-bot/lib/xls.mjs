// 讀 Excel 報表（.xls、.xlsx，或偽裝成 .xls 的 HTML 都可以），轉成「列 × 儲存格」的純資料。
import fs from "node:fs";
import XLSX from "xlsx";

/** 看檔頭判斷檔案種類（不靠副檔名） */
export function sniffFileType(buffer) {
  const head = buffer.subarray(0, 8);
  if (head[0] === 0x50 && head[1] === 0x4b) return "xlsx";
  if (head.toString("hex") === "d0cf11e0a1b11ae1") return "xls";
  if (head.subarray(0, 4).toString() === "%PDF") return "pdf";
  const text = buffer.subarray(0, 512).toString("utf8").trimStart().toLowerCase();
  if (text.startsWith("<")) return "html";
  return "unknown";
}

/**
 * 讀活頁簿：回傳 [{ name, rows: [[{ v, t, w }...]] }]
 * v：原始值（數字或文字）、t：類型（n 數字、s 文字、d 日期、b 布林）、w：Excel 顯示的文字
 */
export function readWorkbook(input) {
  const buffer = Buffer.isBuffer(input) ? input : fs.readFileSync(input);
  const type = sniffFileType(buffer);
  if (type === "pdf") throw new Error("下載到的是 PDF，不是 Excel（報表格式要選 Excel）");
  const wb = XLSX.read(buffer, { type: "buffer", cellDates: false, raw: false });
  const sheets = wb.SheetNames.map((name) => {
    const ws = wb.Sheets[name];
    const ref = ws["!ref"];
    if (!ref) return { name, rows: [] };
    const range = XLSX.utils.decode_range(ref);
    const rows = [];
    for (let r = range.s.r; r <= range.e.r; r++) {
      const row = [];
      for (let c = range.s.c; c <= range.e.c; c++) {
        const cell = ws[XLSX.utils.encode_cell({ r, c })];
        row.push(cell ? { v: cell.v, t: cell.t, w: cell.w ?? String(cell.v ?? "") } : null);
      }
      // 合併儲存格：值只在左上角，其他格補同樣的值會讓欄位錯位，所以不補
      rows.push(row);
    }
    return { name, rows };
  });
  return { type, sheets };
}

/** 儲存格的文字（去掉前後空白和換行） */
export const cellText = (cell) => (cell ? String(cell.w ?? cell.v ?? "").replace(/\s+/g, " ").trim() : "");

/** 一列裡非空的儲存格：[{ col, text, cell }] */
export function nonEmpty(row) {
  return row.map((cell, col) => ({ col, text: cellText(cell), cell })).filter((x) => x.text);
}

/** 結構傾印：每一列非空的儲存格「欄號:文字」，給人對照版面用（會含金額，只存在主機上） */
export function dumpWorkbook({ type, sheets }, { maxRows = 400 } = {}) {
  const out = [`檔案類型：${type}`];
  for (const sheet of sheets) {
    out.push(`== 工作表「${sheet.name}」：${sheet.rows.length} 列 ==`);
    let shown = 0;
    sheet.rows.forEach((row, r) => {
      const cells = nonEmpty(row);
      if (!cells.length || shown >= maxRows) return;
      shown++;
      out.push(`R${r + 1}: ${cells.map((x) => `${XLSX.utils.encode_col(x.col)}[${x.cell.t}]=${x.text}`).join(" | ")}`);
    });
    if (shown >= maxRows) out.push(`（只列前 ${maxRows} 列）`);
  }
  return out.join("\n");
}

/** 把數字或「-1,234」「(1,234)」這種文字轉成整數；不是金額就回傳 null */
export function toAmount(cell) {
  if (!cell) return null;
  if (cell.t === "n" && typeof cell.v === "number") return Math.round(cell.v);
  const text = cellText(cell).replace(/[,\s元NT$]/g, "");
  if (!text) return null;
  const neg = /^\(.*\)$/.test(text) || /^[-−]/.test(text);
  const digits = text.replace(/^[(\-−]|\)$/g, "");
  if (!/^\d+(\.\d+)?$/.test(digits)) return null;
  const value = Math.round(Number(digits));
  return neg ? -value : value;
}

/** 文字裡的日期（2026/08/03、2026-08-03、115/08/03）轉 YYYY-MM-DD；Excel 日期序號也可以 */
export function toIsoDate(cell) {
  if (!cell) return null;
  if (cell.t === "n" && typeof cell.v === "number" && cell.v > 30000 && cell.v < 80000) {
    const d = XLSX.SSF.parse_date_code(cell.v);
    return `${d.y}-${String(d.m).padStart(2, "0")}-${String(d.d).padStart(2, "0")}`;
  }
  return dateInText(cellText(cell));
}

export function dateInText(text) {
  const m = String(text).match(/(\d{2,4})[/\-.](\d{1,2})[/\-.](\d{1,2})/);
  if (!m) {
    const compact = String(text).match(/(?<!\d)(20\d{2})(\d{2})(\d{2})(?!\d)/);
    if (!compact) return null;
    return `${compact[1]}-${compact[2]}-${compact[3]}`;
  }
  let y = Number(m[1]);
  if (y < 1000) y += 1911;
  return `${y}-${String(m[2]).padStart(2, "0")}-${String(m[3]).padStart(2, "0")}`;
}
