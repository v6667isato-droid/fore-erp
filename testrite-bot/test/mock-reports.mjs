// 測試用：模擬站的報表頁（銀行電匯對帳單、應付帳款對帳單、我的報表）和下載的 Excel 檔。
// Excel 照 2026/12/12 實際下載的版面組出來（數字用規格附的測試資料；廠商、帳號、發票號碼是假的）。
import XLSX from "xlsx";

// ---- 格子：實際檔案的日期、金額都是數字格子加格式 ----
const serial = (ymd) => {
  const [y, m, d] = ymd.split("/").map(Number);
  return (Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 864e5;
};
const date = (ymd) => ({ t: "n", v: serial(ymd), z: "yyyy/mm/dd" });
const num = (n) => ({ t: "n", v: n, z: "#,##0" });
const money = (n) => ({ t: "n", v: n, z: '"$"#,##0' });
const TIME = { t: "n", v: 0.3733, z: "hh:mm:ss" };
/** { A: …, C: … } → 一列（沒寫的欄位留空） */
const row = (cells) => {
  const out = [];
  for (const [col, value] of Object.entries(cells)) out[XLSX.utils.decode_col(col)] = value;
  return out;
};

/** 規格測試資料的三筆匯款（貨款含稅金額、代扣行；代扣說明照實際檔案的寫法） */
export const BANK_FIXTURE = [
  {
    remitDate: "2026/08/03",
    goods: [
      ["1053334520", 50_000], ["1053334521", 50_000], ["1053334522", 50_000], ["1053334523", 50_000],
      ["1053334524", 50_000], ["1053334525", 50_000], ["1053334526", 50_000], ["1053334527", 48_586],
    ],
    fees: [
      ["20260101平台交易費", -3_473],
      ["20260601平台交易費", -323],
      ["20260501平台交易費", -323],
      ["20251201平台交易費", -5_207],
      ["20251101平台交易費", -263],
      ["20260301平台交易費", -449],
    ],
  },
  { remitDate: "2026/10/01", goods: [["1053334574", 21_540]], fees: [["20260701平台交易費", -449], ["20260801平台交易費", -1_184]] },
  {
    remitDate: "2026/12/01",
    goods: [["1053334678", 21_540], ["1053334597", 29_941]],
    fees: [["20260901平台交易費", -898], ["20261001平台交易費", -449]],
  },
];

const VENDOR = "廠商：0000000000 測試廠商";

/** 銀行電匯對帳單：每筆匯款一段（抬頭有日期、時間數字格子 → 表頭 → 明細 → 總計金額 → 備註） */
export function bankRows(fixture = BANK_FIXTURE) {
  const rows = [[]];
  for (const m of fixture) {
    rows.push(row({ C: "銀行電匯對帳單" }));
    rows.push(row({ H: "日期：", I: date("2026/12/12") }));
    rows.push(row({ C: VENDOR, H: "時間：", I: TIME }));
    rows.push(row({ E: `匯款日期：${m.remitDate}`, H: "頁次：", I: "第 1 頁 共 1 頁" }));
    rows.push(row({ B: "廠商挑選：全部", E: "更新日期：2026/07/31" }));
    rows.push(row({ B: "挑選預計匯款日期：2026/08/01至2026/12/05", E: "帳號：0000000000" }));
    rows.push(row({ A: "項次", B: "進退貨店別", C: "發票/折讓號", D: "發票/折讓日期", E: "訂貨單/合營對帳單/退貨單/折扣名稱", F: "驗收日期", G: "金額", H: "電子憑證", I: "入帳年月" }));
    let i = 0;
    for (const [po, amount] of m.goods) {
      rows.push(row({ A: num(++i), B: "1B23 HOLA嘉義店", C: `AB${po.slice(-8)}`, D: date("2026/05/02"), E: `PO#${po}`, F: date("2026/04/30"), G: num(amount), H: "Y", I: "2026/05" }));
    }
    for (const [desc, amount] of m.fees) rows.push(row({ A: num(++i), E: desc, G: num(amount), I: `${desc.slice(0, 4)}/${desc.slice(4, 6)}` }));
    const total = [...m.goods, ...m.fees].reduce((s, [, a]) => s + a, 0);
    rows.push(row({ D: "總計金額：", H: money(total) }));
    rows.push(row({ A: "備註：", B: "應付帳款對帳單不包含平台費用代扣，平台費用請至平台交易費明細表查詢， 實際付款金額請以銀行電匯對帳單為主" }));
    rows.push(row({ B: "，如有平台費用代扣疑問請聯絡特力零售B2B平台客服專線" }));
  }
  return rows;
}

/** 應付帳款對帳單的入帳年月段落：空白月份、貨款月份、有到貨率扣款的月份 */
export const PAY_FIXTURE = [
  { ym: "2026/06", empty: true },
  {
    ym: "2026/07",
    remit: "2026/11/30",
    lines: [
      ["1B21 HOLA桃園南崁店", "AB00000103", "2026/07/10", "PO#1053334678", "2026/06/10", 21_540],
      ["1B30 HOLA台中大墩店", "AB00000104", "2026/07/10", "PO#1053334597", "2026/06/29", 29_941],
    ],
  },
  {
    ym: "2026/10",
    remit: "2027/02/28",
    lines: [
      ["1B03 HOLA台北內湖店", "AB00000152", "2026/10/21", "PO#1053334699", "2026/09/17", 29_941],
      ["1B08 HOLA高雄左營店", "AB00000153", "2026/10/21", "PO#1300982209", "2026/10/06", 29_941],
      ["", "GS00000001", "2026/11/01", "202638W P02 未達交貨率扣款", "", -13_223],
      ["", "GS00000001", "2026/11/01", "營業稅(扣款)", "", -661],
    ],
  },
  { ym: "2026/11", empty: true },
];

/** 應付帳款對帳單：每個入帳年月一段（抬頭 → 挑選入帳年月 → 兩列表頭 → 明細 → 預計匯款日期／總計金額 → 備註） */
export function payRows(fixture = PAY_FIXTURE) {
  const rows = [[]];
  for (const b of fixture) {
    rows.push(row({ D: "應付帳款對帳單" }));
    rows.push(row({ J: "日期：", K: date("2026/12/12") }));
    rows.push(row({ C: "廠商挑選：全部", D: VENDOR, J: "時間：", K: TIME }));
    rows.push(row({ D: `入帳年月：${b.ym}月`, J: "頁次：", K: "第 1 頁 共 1 頁" }));
    rows.push(row({ D: b.empty ? "帳號：" : "帳號：0000000000" }));
    rows.push(row({ A: "挑選入帳年月：2026/06月至2027/02" }));
    rows.push(row({ A: "項次", B: "進退貨店別", C: "發票/折讓店別", D: "發票/折讓號碼", E: "發票/折讓日期", F: "訂貨單/合營對帳單/", H: "驗收日期", I: "付款條件", J: "金額", K: "電子憑證" }));
    rows.push(row({ F: "退貨單/折扣名稱" }));
    if (b.empty) {
      rows.push(row({ A: num(1) }));
      rows.push(row({ B: "預計匯款日期：", G: "總計金額：" }));
    } else {
      b.lines.forEach(([store, doc, docDate, desc, receipt, amount], i) => {
        rows.push(row({
          A: num(i + 1), ...(store ? { B: store, C: store } : {}), D: doc, E: date(docDate), F: desc,
          ...(receipt ? { H: date(receipt), I: "月結120天" } : {}), J: num(amount), K: "Y",
        }));
      });
      rows.push(row({ B: "預計匯款日期：", C: date(b.remit), G: "總計金額：", K: money(b.lines.reduce((s, l) => s + l[5], 0)) }));
    }
    rows.push(row({ A: "備註: 1. 已有特別付款約定(例如:保留貨款)者，不適用上述預計匯款日期及金額。" }));
    if (b.empty) rows.push(row({ A: "您查詢之本月份之應付帳款為0,請往下一個月份查詢" }));
  }
  return rows;
}

export function workbookBuffer(rows, bookType) {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), "Sheet1");
  return XLSX.write(wb, { type: "buffer", bookType });
}

const pageShell = (title, body, script = "") =>
  `<!doctype html><html><head><title>特力集團零售整合供應鏈平台</title></head><body><h3>${title}</h3>${body}<script>${script}</script></body></html>`;

const formatRadios = `<input type="radio" id="rptFormatpdf" name="rptFormat" value="pdf" checked><label for="rptFormatpdf">PDF 檔案格式</label>
<input type="radio" id="rptFormatxls" name="rptFormat" value="xls"><label for="rptFormatxls">Excel 檔案格式</label>`;

export function payBankPage() {
  return pageShell(
    "銀行電匯對帳單",
    `<form id="f" method="post" action="/TLW/PayBankReport.action"><input type="hidden" name="actionType" id="actionType">
<table><tr><td>排序方式：</td><td><select id="sortColumn" name="sortColumn"><option>標準格式</option><option>發票/折讓店別</option><option>發票號碼</option></select></td></tr>
<tr><td>廠商編號：</td><td><input type="text" id="vendorStr" name="vendorStr"><input type="button" value="選擇"></td></tr>
<tr><td>預計匯款日期：</td><td><input type="text" id="startDate" name="startDate" readonly onclick="WdatePicker({dateFmt:'yyyy/MM/dd'})"> ~
<input type="text" id="endDate" name="endDate" readonly onclick="WdatePicker({dateFmt:'yyyy/MM/dd'})"></td></tr>
<tr><td>報表格式：</td><td>${formatRadios}</td></tr></table>
<input type="button" value="列印" onclick="doPrint()"><input type="button" value="清除"></form>`,
    `function WdatePicker(){}
function doPrint(){
  if(!document.getElementById('startDate').value||!document.getElementById('endDate').value){alert('請輸入預計匯款日期');return;}
  if(!confirm('確定要列印報表？'))return;
  document.getElementById('actionType').value='print';document.getElementById('f').submit();
}`,
  );
}

export function payReportPage() {
  const years = ["2024", "2025", "2026", "2027"].map((y) => `<option${y === "2026" ? " selected" : ""}>${y}</option>`).join("");
  const months = Array.from({ length: 12 }, (_, i) => String(i + 1).padStart(2, "0"))
    .map((m) => `<option${m === "11" ? " selected" : ""}>${m}</option>`)
    .join("");
  return pageShell(
    "應付帳款對帳單",
    `<form id="f" method="post" action="/TLW/PayReport.action"><input type="hidden" name="actionType" id="actionType">
<table><tr><td>排序方式：</td><td><select id="sortColumn" name="sortColumn"><option>標準格式</option></select></td></tr>
<tr><td>廠商編號：</td><td><input type="text" id="vendorStr" name="vendorStr"></td></tr>
<tr><td><input type="radio" id="dateType" name="dateType" value="1">1. 入帳年月：</td>
<td><select id="startYear" name="startYear">${years}</select><select id="startMonth" name="startMonth">${months}</select> ~
<select id="endYear" name="endYear">${years}</select><select id="endMonth" name="endMonth">${months}</select></td></tr>
<tr><td><input type="radio" id="dateType" name="dateType" value="2" checked>2. 預計匯款日期：</td>
<td><input type="text" id="startDate" name="startDate" readonly> ~ <input type="text" id="endDate" name="endDate" readonly></td></tr>
<tr><td>報表格式：</td><td>${formatRadios}</td></tr></table>
<input type="button" value="列印" onclick="doPrint()"><input type="button" value="清除"></form>`,
    `function doPrint(){
  var t=document.querySelector('input[name=dateType]:checked');
  if(t.value==='2'&&!document.getElementById('startDate').value){alert('請輸入預計匯款日期');return;}
  document.getElementById('actionType').value='print';document.getElementById('f').submit();
}`,
  );
}

/** 特力的週次：第 1 週從那年第一個星期日開始（2026 年是 1/4），一週日～六 */
export function testriteWeeks(year) {
  const jan1 = new Date(Date.UTC(year, 0, 1));
  const first = new Date(jan1.getTime() + ((7 - jan1.getUTCDay()) % 7) * 864e5);
  const fmt = (d) => d.toISOString().slice(0, 10).replaceAll("-", "/");
  return Array.from({ length: 52 }, (_, i) => {
    const from = new Date(first.getTime() + i * 7 * 864e5);
    return `第${i + 1}週 ${fmt(from)}~${fmt(new Date(from.getTime() + 6 * 864e5))}`;
  });
}

/** 每週到貨率暨延誤交貨扣款明細表：年度改了，週次選單用 JS 換成那一年的週（真的頁面可能也是這樣） */
export function weeklyRatePage() {
  const years = ["2024", "2025", "2026", "2027"].map((y) => `<option${y === "2026" ? " selected" : ""}>${y}</option>`).join("");
  const weeks = testriteWeeks(2026).map((w, i) => `<option value="${i + 1}"${i === 47 ? " selected" : ""}>${w}</option>`).join("");
  const weekTable = JSON.stringify(Object.fromEntries(["2024", "2025", "2026", "2027"].map((y) => [y, testriteWeeks(Number(y))])));
  return pageShell(
    "每週到貨率暨延誤交貨扣款明細表",
    `<form id="f" method="post" action="/TLW/WeeklyRateReport.action"><input type="hidden" name="actionType" id="actionType">
<table><tr><td>店別：</td><td><input type="text" id="storeStr" name="storeStr"><input type="button" value="選擇"></td></tr>
<tr><td>廠商編號：</td><td><input type="text" id="vendorStr" name="vendorStr"></td></tr>
<tr><td>週別：</td><td><select id="startYear" name="startYear" onchange="fill('startWeek', this.value)">${years}</select><select id="startWeek" name="startWeek">${weeks}</select> ~
<select id="endYear" name="endYear" onchange="fill('endWeek', this.value)">${years}</select><select id="endWeek" name="endWeek">${weeks}</select></td></tr>
<tr><td>報表格式：</td><td>${formatRadios}</td></tr></table>
<input type="button" value="列印" onclick="doPrint()"><input type="button" value="清除"></form>`,
    `var WEEKS=${weekTable};
function fill(id, year){ setTimeout(function(){ var s=document.getElementById(id); s.innerHTML='';
  WEEKS[year].forEach(function(w,i){ var o=document.createElement('option'); o.value=String(i+1); o.textContent=w; s.appendChild(o); }); }, 300); }
function doPrint(){ document.getElementById('actionType').value='print'; document.getElementById('f').submit(); }`,
  );
}

/**
 * 每週到貨率暨延誤交貨扣款明細表：照 2026/12/12 實際下載的版面——兩列表頭、只列有扣款的 PO、
 * 每週明細後面接「扣款PO張數」「第N週驗收總計」「門店平均交貨率」三列（週別只寫在這裡，沒有年份）。
 * 第 38 週那張用規格的例子（嘉義店搖椅 PO 1105679726，扣 20% 13,223）；其他數字是假的。
 * [週, PO, 下單日, 店別, 預計交貨日, 驗收日, 訂單金額, 驗收金額, 交貨率%, 扣款金額, 扣款狀態, 實際扣款日期]
 */
export const WEEKLY_FIXTURE = [
  [38, "1105679726", "2026/08/20", "1B23 HOLA嘉義店", "2026/09/23", "", 66_115, 0, 0, 13_223, "已扣款(FI過帳)", "2026/11/01"],
  [40, "1000000040", "2026/09/10", "1B21 HOLA桃園南崁店", "2026/09/30", "2026/10/20", 28_515, 0, 0, 5_703, "已扣款(FI過帳)", "2026/11/15"],
  [40, "1000000041", "2026/09/12", "1B21 HOLA桃園南崁店", "2026/10/01", "2026/10/02", 10_000, 5_000, 50, 1_000, "未扣款", ""],
];

const WEEK_LABEL = { 38: "2026年第38週2026/09/20~2026/09/26", 48: "2026年第48週2026/11/29~2026/12/05" };

export function weeklyRows(fixture = WEEKLY_FIXTURE, { from = WEEK_LABEL[38], to = WEEK_LABEL[48] } = {}) {
  const rows = [
    [],
    [],
    row({ E: "每週到貨率暨延誤交貨扣款明細表" }),
    row({ O: "日期：", P: date("2026/12/12") }),
    row({ D: "廠商挑選：", E: "全部", G: "預計交貨期間/線上驗收期間：", J: from, O: "時間：", P: TIME }),
    row({ D: "店別挑選：", E: "全部", O: "頁次：", P: "第 1 頁 共 1 頁" }),
    row({ A: "預計交貨期間/線上驗收期間：", E: `${from}至 ${to}` }),
    row({ A: "廠商編號", B: "訂貨單", D: "訂單下單日", E: "店別", F: "預計", G: "驗收日期", H: "訂單金額", I: "驗收金額", J: "門店交貨率%", K: "預計", L: "實際", M: "交貨", N: "扣款狀態", O: "實際扣款", P: "不扣款", Q: "備註" }),
    row({ F: "交貨日期", J: "線上EC延遲天數", K: "扣款金額", L: "扣款金額", M: "扣款率", O: "日期", P: "原因" }),
  ];
  const pct = (n) => ({ t: "n", v: n, z: "0.00" });
  for (const week of [...new Set(fixture.map((x) => x[0]))]) {
    const lines = fixture.filter((x) => x[0] === week);
    for (const [, po, ordered, store, due, receipt, order, received, rate, penalty, status, paid] of lines) {
      const deducted = status.startsWith("已扣款");
      rows.push(row({
        A: "0000000000", B: po, D: date(ordered), E: store, F: date(due), ...(receipt ? { G: date(receipt) } : {}),
        H: num(order), I: num(received), J: pct(rate), K: num(penalty), ...(deducted ? { L: num(penalty) } : {}),
        M: pct(20), N: status, ...(paid ? { O: date(paid) } : {}),
      }));
    }
    const sum = (i) => lines.reduce((s, x) => s + x[i], 0);
    rows.push(row({ A: "扣款PO張數：", C: num(lines.length), H: num(sum(6)), I: num(sum(7)) }));
    rows.push(row({ A: `第${week}週驗收總計：`, C: num(lines.length) }));
    rows.push(row({ A: "門店平均交貨率：", C: "0.00%", E: "(排除DIP採購單, MD新開店採購單, 門店客訂採購單, 急單, 不足最小金額, 總驗收金額/總訂單金額=門店平均交貨率)" }));
  }
  rows.push(
    row({ A: "延誤交貨扣款說明：" }),
    row({ A: "1. 交貨率計算公式: 總驗收金額/總訂單金額" }),
    row({ A: "2. 預計交貨日期未交貨視同缺交，交貨率為0%" }),
    row({ A: "不扣款原因代碼說明：" }),
    row({ A: "A：確實未收到訂單", F: "B：不可抗拒之天災" }),
    row({ A: "E：已簽收店未做RC", F: "F：SO開錯為一般訂單" }),
  );
  return rows;
}

/**
 * 我的報表：照 2026/12/12 實跑看到的版面——外層排版表格包著報表清單，
 * 欄位：刪除（勾選框）｜報表名稱｜列印日期時間｜報表說明｜報表格式（只是圖示）｜報表內容（「未點選」連結）｜報表狀態｜完成時間。
 * 最新的在最上面；處理中的沒有連結。下面有「刪除」按鈕（測試要確定程式絕對不會碰到）。
 */
export function reportQueuePage(jobs, { downloadMode = "popup", user = "TLW000000" } = {}) {
  const rows = [...jobs]
    .reverse()
    .map((j) => {
      const icon = `<img src="/images/${j.format === "xls" ? "excel" : "pdf"}.gif" alt="${j.format === "xls" ? "Excel" : "PDF"}">`;
      const href = `/TLW/ReportQueue!download.action?rptId=${j.id}`;
      const label = j.clicked ? "已點選" : "未點選";
      const content =
        j.status !== "完成"
          ? ""
          : downloadMode === "popup"
            ? `<a href="javascript:void(0)" onclick="window.open('${href}','rpt','width=600,height=400')">${label}</a>`
            : `<a href="${href}">${label}</a>`;
      return `<tr><td><input type="checkbox" name="delIds" value="${j.id}"></td><td>${j.name}</td><td>${j.printedAt}</td><td>${j.description}</td>` +
        `<td>${icon}</td><td>${content}</td><td>${j.status}</td><td>${j.status === "完成" ? j.printedAt : ""}</td></tr>`;
    })
    .join("");
  return pageShell(
    "",
    `<form id="queueForm" method="post" action="/TLW/ReportQueue.action"><table width="100%"><tr><td>
<table width="100%"><tr><td>使用者帳號 : ${user}</td><td>現在時間：2026/12/12 08:41:42</td></tr></table>
<table border="1"><tr><th>刪除</th><th>報表名稱</th><th>列印日期時間</th><th>報表說明</th><th>報表格式</th><th>報表內容</th><th>報表狀態</th><th>完成時間</th></tr>${rows}</table>
<input type="hidden" name="method" value="delete"><input type="button" value="刪除" onclick="document.getElementById('queueForm').submit()">
</td></tr></table></form>`,
  );
}
