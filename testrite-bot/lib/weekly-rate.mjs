// 每週到貨率暨延誤交貨扣款明細表（WeeklyRateReport）的 Excel 解析，用來查到貨率扣款是哪張 PO。
//
// 規格說這份報表有：PO、預計交貨日、驗收日、訂單金額、驗收金額、扣款金額。
// 實際版面還沒看過（2026/12/12 才同意列印），所以用表頭文字找欄位；週別可能是一欄，也可能是段落抬頭。
// 認不出來的寫在 notes，再對照結構傾印修正。
import { cellText, nonEmpty, toAmount, toIsoDate } from "./xls.mjs";
import { poInText } from "./pay-bank.mjs";

/** 表頭文字 → 欄位（比較明確的放前面） */
const HEADER_RULES = [
  ["due_date", /預計交貨|交貨日|交期/],
  ["receipt_date", /驗收日/],
  ["order_amount", /訂單金額|訂貨金額/],
  ["receipt_amount", /驗收金額/],
  ["penalty", /扣款金額|扣款/],
  ["rate", /到貨率|交貨率|達交率/],
  ["week", /週別|週次|^週$/],
  ["po", /訂單編號|訂貨單號|訂單號|採購單|^PO/i],
  ["store", /店別|門市|店名/],
];

/** 「202638」「2026 第38週」「2026/38」→「202638」 */
export function weekKey(text) {
  const s = String(text || "");
  let m = s.match(/(20\d{2})\s*(?:年\s*)?第\s*(\d{1,2})\s*週/);
  if (m) return `${m[1]}${m[2].padStart(2, "0")}`;
  m = s.match(/(?<!\d)(20\d{2})[/\-]?(\d{2})(?:W)?(?!\d)/i);
  if (m && Number(m[2]) >= 1 && Number(m[2]) <= 53) return `${m[1]}${m[2]}`;
  return null;
}

function mapHeader(row) {
  const cells = nonEmpty(row);
  if (cells.some((x) => x.cell.t === "n")) return null;
  const map = {};
  for (const { col, text } of cells) {
    if (text.length > 20) continue;
    const rule = HEADER_RULES.find(([, re]) => re.test(text));
    if (rule && map[rule[0]] === undefined) map[rule[0]] = col;
  }
  // 至少要認得 PO 和扣款金額，再加一種
  if (map.po === undefined || map.penalty === undefined || Object.keys(map).length < 3) return null;
  map.labels = Object.fromEntries(cells.map((x) => [x.col, x.text]));
  return map;
}

/**
 * @returns {{ rows: Array<{ row, week, po, store, due_date, receipt_date, order_amount, receipt_amount, penalty }>, header, notes }}
 *   penalty 一律是正數（扣款金額）
 */
export function parseWeeklyRate({ sheets }) {
  const rows = [];
  const notes = [];
  let firstHeader = null;
  for (const sheet of sheets) {
    let header = null;
    let blockWeek = null;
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
      // 段落抬頭的週別（例如「週別：202638」），不含區間的才算
      if (/週/.test(text) && !/[~～至]/.test(text) && !poInText(text)) {
        const wk = weekKey(text);
        if (wk) blockWeek = wk;
      }
      if (!header) return;
      const get = (key) => (header[key] !== undefined ? row[header[key]] : null);
      const po = poInText(cellText(get("po"))) || poInText(text);
      const penalty = toAmount(get("penalty"));
      if (!po || penalty === null) return; // 小計、說明文字
      rows.push({
        row: r + 1,
        week: weekKey(cellText(get("week"))) || blockWeek,
        po,
        store: cellText(get("store")) || null,
        due_date: toIsoDate(get("due_date")),
        receipt_date: toIsoDate(get("receipt_date")),
        order_amount: toAmount(get("order_amount")),
        receipt_amount: toAmount(get("receipt_amount")),
        rate: cellText(get("rate")) || null,
        penalty: Math.abs(penalty),
      });
    });
  }
  if (!firstHeader) notes.push("找不到到貨率明細的表頭（要有 PO／訂單編號和扣款金額），請看結構傾印");
  else if (rows.length && rows.every((x) => !x.week)) notes.push("到貨率明細讀不到週別，只能用扣款金額對");
  return { rows, header: firstHeader ? { labels: firstHeader.labels } : null, notes };
}

/**
 * 到貨率扣款（應付帳款對帳單）對到 PO：同一週（202638W → 202638）、扣款金額一樣（未稅，不行再試含稅）。
 * 金額對不上、但那週只有一張有扣款，也算（exact: false）；其他情況不猜，回傳候選。
 * @returns {Map<string, { po: string|null, exact: boolean, candidates: string[], row: object|null }>}  key 是 penalty.key
 */
export function linkPenalties(penalties, weeklyRows) {
  const result = new Map();
  for (const p of penalties) {
    if (p.amount >= 0) continue;
    const week = p.ref ? p.ref.slice(0, 6) : null;
    const amount = Math.abs(p.amount);
    const inWeek = weeklyRows.filter((x) => x.penalty > 0 && (!x.week || !week || x.week === week));
    let hits = inWeek.filter((x) => x.penalty === amount);
    if (!hits.length && p.tax !== null) hits = inWeek.filter((x) => x.penalty === amount + Math.abs(p.tax));
    const exactPos = [...new Set(hits.map((x) => x.po))];
    const weekPos = [...new Set(inWeek.map((x) => x.po))];
    if (exactPos.length === 1) result.set(p.key, { po: exactPos[0], exact: true, candidates: [], row: hits[0] });
    else if (!exactPos.length && week && weekPos.length === 1 && inWeek.every((x) => x.week === week)) {
      result.set(p.key, { po: weekPos[0], exact: false, candidates: [], row: inWeek[0] });
    } else result.set(p.key, { po: null, exact: false, candidates: exactPos.length > 1 ? exactPos : weekPos, row: null });
  }
  return result;
}

/** 到貨率扣款的單號 202638W → 要查的週別 { y: 2026, w: 38 } */
export function weekOfRef(ref) {
  const m = String(ref || "").match(/^(20\d{2})(\d{2})W$/);
  return m ? { y: Number(m[1]), w: Number(m[2]) } : null;
}

/** 特力的週次：第 1 週從那年第一個星期日開始（2026 年是 1/4~1/10，和網頁的選項一致），日～六一週 */
export function weekOfDate({ y, m, d }) {
  const firstSunday = (year) => {
    const jan1 = Date.UTC(year, 0, 1);
    return jan1 + ((7 - new Date(jan1).getUTCDay()) % 7) * 86_400_000;
  };
  const t = Date.UTC(y, m - 1, d);
  let year = y;
  if (t < firstSunday(y)) year = y - 1; // 1 月初還沒到第 1 週：算前一年最後一週
  return { y: year, w: Math.min(52, Math.floor((t - firstSunday(year)) / (7 * 86_400_000)) + 1) };
}

/** 往前推 n 週（跨年時用前一年的第 52 週往回算） */
export function weeksBefore({ y, w }, n) {
  let year = y;
  let week = w - n;
  while (week < 1) {
    year -= 1;
    week += 52;
  }
  return { y: year, w: week };
}
