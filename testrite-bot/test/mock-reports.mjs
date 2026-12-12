// 測試用：模擬站的報表頁（銀行電匯對帳單、應付帳款對帳單、我的報表）和下載的 Excel 檔。
// Excel 內容依規格附的測試資料（8/3、10/1、12/1 三筆匯款）組出來；版面是猜的，真的版面以實際下載為準。
import XLSX from "xlsx";

const taxed = (untaxed) => untaxed + Math.round(untaxed * 0.05);

/** 規格測試資料的三筆匯款（貨款含稅金額、扣款行） */
export const BANK_FIXTURE = [
  {
    remitDate: "2026/08/03",
    goods: [
      ["1053334520", 50_000], ["1053334521", 50_000], ["1053334522", 50_000], ["1053334523", 50_000],
      ["1053334524", 50_000], ["1053334525", 50_000], ["1053334526", 50_000], ["1053334527", 48_586],
    ],
    fees: [
      ["202601平台交易費(含設定費3,150)", -3_473],
      ["202606平台交易費", -323],
      ["202605平台交易費", -323],
      ["20251201平台交易費", -5_207],
      ["202511平台設定費", -263],
      ["202603平台交易費", -449],
    ],
  },
  { remitDate: "2026/10/01", goods: [["1053334574", 21_540]], fees: [["202607平台交易費", -449], ["202608平台交易費", -1_184]] },
  {
    remitDate: "2026/12/01",
    goods: [["1053334678", 21_540], ["1053334597", 29_941]],
    fees: [["202609平台交易費", -898], ["202610平台交易費", -449]],
  },
];

/** 銀行電匯對帳單的工作表（每筆匯款：匯款日期列、表頭、明細、總計） */
export function bankRows(fixture = BANK_FIXTURE) {
  const rows = [["特力集團 銀行電匯對帳單"], ["廠商：TLW000000 測試木工", "", "預計匯款日期：2026/08/01 ~ 2026/12/05"], []];
  for (const m of fixture) {
    rows.push([`匯款日期：${m.remitDate}`]);
    rows.push(["店別", "發票日期", "發票號碼", "訂單編號", "驗收日期", "未稅金額", "稅額", "含稅金額", "摘要"]);
    for (const [po, amount] of m.goods) {
      const untaxed = Math.round(amount / 1.05);
      rows.push(["HOLA嘉義店", "2026/05/02", `AB${po.slice(-8)}`, po, "2026/04/30", untaxed, amount - untaxed, amount, "貨款"]);
    }
    for (const [desc, amount] of m.fees) rows.push(["", "", "", "", "", "", "", amount, desc]);
    const total = [...m.goods, ...m.fees].reduce((s, [, a]) => s + a, 0);
    rows.push(["總計", "", "", "", "", "", "", total, ""]);
    rows.push([]);
  }
  return rows;
}

/** 應付帳款對帳單：一筆到貨率扣款（含營業稅），其他是貨款 */
export function payRows() {
  return [
    ["應付帳款對帳單"],
    ["入帳年月：202610"],
    ["類別", "單號", "說明", "金額"],
    ["貨款", "AB12345678", "PO 1053334924 貨款", taxed(20_514)],
    ["扣款", "202638W", "未達交貨率扣款 PO 1105679726", -13_223],
    ["扣款", "", "營業稅(扣款)", -661],
    ["合計", "", "", taxed(20_514) - 13_223 - 661],
  ];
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
