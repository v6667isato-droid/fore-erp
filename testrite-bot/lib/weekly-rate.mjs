// 每週到貨率暨延誤交貨扣款明細表（WeeklyRateReport）的 Excel 解析，用來查到貨率扣款是哪張 PO。
//
// 實際版面（2026/12/12 下載確認，xls，一個工作表）：
//   標題、列印條件（「預計交貨期間/線上驗收期間：2026年第38週2026/09/20~2026/09/26至 2026年第48週…」）
//   兩列表頭：廠商編號｜訂貨單｜訂單下單日｜店別｜預計/交貨日期｜驗收日期｜訂單金額｜驗收金額｜
//            門店交貨率%/線上EC延遲天數｜預計/扣款金額｜實際/扣款金額｜交貨/扣款率｜扣款狀態｜實際扣款/日期｜
//            不扣款/原因｜備註
//   明細：訂貨單就是 PO（10 位數字，沒有「PO#」），店別如「1B23 HOLA嘉義店」，扣款狀態如「已扣款(FI過帳)」，
//         實際扣款日期等於應付帳款對帳單上那筆扣款的折讓日期。只列有扣款的 PO。
//   每週明細後面接「扣款PO張數：」「第38週驗收總計：」「門店平均交貨率：」三列。週別只寫在這裡、沒有年份，
//   年份從列印條件的起始週推（週次變小就是跨年）。最後是扣款說明和不扣款原因代碼（A～O）。
import { cellText, nonEmpty, toAmount, toIsoDate } from "./xls.mjs";
import { poInText } from "./pay-bank.mjs";

const PO_HEADER = /訂貨單|訂單編號|採購單|^PO/i;

/** 表頭文字（兩列合起來）→ 欄位。每一欄套第一條符合的規則 */
const HEADER_RULES = [
  ["vendor", /廠商編號/],
  ["po", PO_HEADER],
  ["store", /店別|門市|店名/],
  ["order_date", /下單日/],
  ["due_date", /預計交貨|交貨日期|交期/],
  ["receipt_date", /驗收日/],
  ["order_amount", /訂單金額|訂貨金額/],
  ["receipt_amount", /驗收金額/],
  ["rate", /交貨率|到貨率|達交率/],
  ["expected_penalty", /預計扣款金額/],
  ["penalty", /扣款金額/], // 實際扣款金額（或只有一欄扣款金額）
  ["penalty_rate", /扣款率/],
  ["status", /扣款狀態/],
  ["penalty_date", /扣款日期/],
  ["reason", /原因/],
  ["note", /備註/],
  ["week", /週別|週次/],
];

/** 「202638」「2026 第38週」「2026年第38週」「2026/38」→「202638」 */
export function weekKey(text) {
  const s = String(text || "");
  let m = s.match(/(20\d{2})\s*(?:年\s*)?第\s*(\d{1,2})\s*週/);
  if (m) return `${m[1]}${m[2].padStart(2, "0")}`;
  m = s.match(/(?<!\d)(20\d{2})[/\-]?(\d{2})(?:W)?(?!\d)/i);
  if (m && Number(m[2]) >= 1 && Number(m[2]) <= 53) return `${m[1]}${m[2]}`;
  return null;
}

const isTextRow = (cells) => cells.length > 0 && cells.every((x) => x.cell.t !== "n");

/** 表頭：這一列要有「訂貨單」之類的 PO 欄；下一列也全是文字就合起來看（實際檔案是兩列表頭） */
function mapHeader(row, next) {
  const cells = nonEmpty(row);
  if (!isTextRow(cells) || !cells.some((x) => PO_HEADER.test(x.text))) return null;
  const nextCells = nonEmpty(next || []);
  const twoRows = isTextRow(nextCells) && !nextCells.some((x) => poInText(x.text)); // 下一列是明細就不合併
  const labels = {};
  for (const { col, text } of [...cells, ...(twoRows ? nextCells : [])]) labels[col] = labels[col] ? `${labels[col]}/${text}` : text;
  const map = {};
  for (const [col, label] of Object.entries(labels)) {
    const plain = label.replace(/\//g, "");
    if (plain.length > 20) continue;
    const rule = HEADER_RULES.find(([, re]) => re.test(plain));
    if (rule && map[rule[0]] === undefined) map[rule[0]] = Number(col);
  }
  if (map.po === undefined || (map.penalty === undefined && map.expected_penalty === undefined)) return null;
  return { map, labels, rows: twoRows ? 2 : 1 };
}

/** 百分比（12.34、「12.34%」）→ 數字，最多兩位小數；格子顯示的文字可能被格式四捨五入，所以先看數值 */
function toPercent(cell) {
  if (!cell) return null;
  const n = cell.t === "n" && typeof cell.v === "number" ? cell.v : Number(cellText(cell).replace(/[%\s,]/g, ""));
  return cellText(cell) !== "" && Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

/** 特力週次的 key：{ y: 2026, w: 38 } →「202638」 */
const keyOf = ({ y, w }) => `${y}${String(w).padStart(2, "0")}`;

/** YYYY-MM-DD → 特力週次 key */
function weekOfIso(iso) {
  const m = String(iso || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? keyOf(weekOfDate({ y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) })) : null;
}

/**
 * @returns {{ rows: Array<{ row, week, po, store, order_date, due_date, receipt_date, order_amount, receipt_amount,
 *   rate, expected_penalty, penalty, penalty_rate, status, penalty_date, reason }>, header, notes }}
 *   penalty 一律是正數：實際扣款金額，沒有的話用預計扣款金額；rate（門店交貨率）、penalty_rate（扣款率）是百分比數字
 */
export function parseWeeklyRate({ sheets }) {
  const rows = [];
  const notes = [];
  let firstHeader = null;
  for (const sheet of sheets) {
    let header = null;
    let skip = 0;
    let start = null; // 列印條件的起始週
    let year = null;
    let lastWeek = null;
    let pending = []; // 還沒遇到「第N週驗收總計」的明細
    let poCount = null;
    sheet.rows.forEach((row, r) => {
      if (skip) {
        skip--;
        return;
      }
      const cells = nonEmpty(row);
      if (!cells.length) return;
      const first = cells[0].text;
      const mapped = mapHeader(row, sheet.rows[r + 1]);
      if (mapped) {
        header = mapped;
        firstHeader ||= mapped;
        skip = mapped.rows - 1;
        return;
      }
      if (!header) {
        // 列印條件：第一個「2026年第38週」是起始週
        const m = cells.map((x) => x.text).join(" ").match(/(20\d{2})\s*年\s*第\s*(\d{1,2})\s*週/);
        if (m && !start) {
          start = { y: Number(m[1]), w: Number(m[2]) };
          [year, lastWeek] = [start.y, start.w];
        }
        return;
      }
      if (/^扣款\s*PO\s*張數/i.test(first)) {
        poCount = toAmount(cells.find((x) => x.cell.t === "n")?.cell);
        return;
      }
      const weekRow = first.match(/^第\s*(\d{1,2})\s*週/);
      if (weekRow) {
        const w = Number(weekRow[1]);
        if (year !== null) {
          if (w < lastWeek) year++;
          lastWeek = w;
        }
        for (const x of pending) {
          const byDate = weekOfIso(x.due_date);
          x.week = year !== null ? keyOf({ y: year, w }) : byDate && Number(byDate.slice(4)) === w ? byDate : null;
        }
        if (poCount !== null && poCount !== pending.length) notes.push(`第 ${w} 週扣款 PO 張數寫 ${poCount}，讀到 ${pending.length} 行`);
        pending = [];
        poCount = null;
        return;
      }
      const get = (key) => (header.map[key] !== undefined ? row[header.map[key]] : null);
      const text = (key) => cellText(get(key)) || null;
      const po = poInText(cellText(get("po")));
      const actual = toAmount(get("penalty"));
      const expected = toAmount(get("expected_penalty"));
      const penalty = actual ?? expected;
      if (!po || penalty === null) return; // 小計、說明文字
      const line = {
        row: r + 1,
        week: weekKey(cellText(get("week"))),
        po,
        store: text("store"),
        order_date: toIsoDate(get("order_date")),
        due_date: toIsoDate(get("due_date")),
        receipt_date: toIsoDate(get("receipt_date")),
        order_amount: toAmount(get("order_amount")),
        receipt_amount: toAmount(get("receipt_amount")),
        rate: toPercent(get("rate")),
        expected_penalty: expected === null ? null : Math.abs(expected),
        penalty: Math.abs(penalty),
        penalty_rate: toPercent(get("penalty_rate")),
        status: text("status"),
        penalty_date: toIsoDate(get("penalty_date")),
        reason: text("reason"),
      };
      rows.push(line);
      if (!line.week) pending.push(line);
    });
    // 最後沒有週小計的（版面變了）：用預計交貨日推週次
    for (const x of pending) x.week = weekOfIso(x.due_date);
  }
  if (!firstHeader) notes.push("找不到到貨率明細的表頭（要有「訂貨單」和「扣款金額」），請看結構傾印");
  const noWeek = rows.filter((x) => !x.week).length;
  if (noWeek) notes.push(`到貨率明細有 ${noWeek} 行讀不到週別，只能用扣款金額對`);
  return { rows, header: firstHeader ? { labels: firstHeader.labels } : null, notes };
}

/**
 * 到貨率扣款（應付帳款對帳單）對到 PO：同一週（202638W → 202638）、扣款金額一樣（未稅，不行再試含稅），
 * 同金額有好幾張再比實際扣款日期。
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
    // 同金額有好幾張：實際扣款日期等於應付帳款對帳單上的折讓日期，用它再篩一次
    if (new Set(hits.map((x) => x.po)).size > 1 && p.doc_date) {
      const sameDay = hits.filter((x) => x.penalty_date === p.doc_date);
      if (sameDay.length) hits = sameDay;
    }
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
