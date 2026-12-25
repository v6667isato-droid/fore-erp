// 測試用的特力後台模擬站：Keycloak 登入 → Angular 風格入口網站 → iframe 裡的舊系統頁面（/TLW/*.action）。
// 會記錄所有非 GET 請求，讓測試確認程式沒有按到任何會送出的按鈕。
// 訂單狀態查詢模擬了：唯讀日期欄位（WdatePicker）、取消狀態下拉、狀態勾選框、翻頁、查詢區間上限 3 個月。
import http from "node:http";
import { verifySync, createGuardrails } from "otplib";
import { addDays, isoDate, taipeiToday } from "../lib/legacy.mjs";
import { bankRows, payBankPage, payReportPage, payRows, reportQueuePage, weeklyRatePage, weeklyRows, workbookBuffer } from "./mock-reports.mjs";

const guardrails = createGuardrails({ MIN_SECRET_BYTES: 10 });

export const PAGE_SIZE = 5;
export const MAX_RANGE_DAYS = 92;

// 銀行電匯對帳單、應付帳款對帳單、我的報表由 mock-reports.mjs 動態產生（這裡只用來產生選單連結）
const LEGACY_PAGES = {
  "PayBankReport.action": { title: "銀行電匯對帳單", dynamic: true },
  "PayReport.action": { title: "應付帳款對帳單", dynamic: true },
  "SupplierFeeSummaryReport.action": { title: "平台交易費彙總表", form: `<button>列印</button>` },
  "WeeklyRateReport.action": { title: "每週到貨率暨延誤交貨扣款明細表", dynamic: true },
  "ReportQueue.action": { title: "我的報表", dynamic: true },
  "PoEdi.action": { title: "訂貨單資料下載", form: `<button>下載</button>` },
  // 簽收單附件頁面（attachImportPage／attachQueryPage 產生）
  "DeliveryPoReportAttachImport.action": { title: "廠送PO單送貨(簽收)附件匯入", dynamic: true },
  "PoAttachmentQuery.action": { title: "訂單附件查詢", dynamic: true },
  "DeliveryPoReport.action": { title: "廠送PO單", dynamic: true },
  "PoReport.action": { title: "訂貨單", dynamic: true },
  "DeliveryPoQuery.action": {
    title: "廠送PO單查詢",
    form: `<form id="qf" method="post" action="DeliveryPoQuery.action"><input type="text" name="poNo"><input type="button" value="查詢" onclick="document.getElementById('qf').submit()"></form>`,
  },
};

/**
 * 「廠送PO單送貨(簽收)附件匯入」：multipart 表單＋選檔案＋「上傳」，下面列出已上傳的附件（含資料列裡的刪除連結）。
 * 實際長相未知，這裡只是讓測試確認偵察能列出送出網址、按鈕背後的程式，而且不按任何按鈕、不洩漏資料列。
 */
function attachImportPage() {
  return `<!doctype html><html><head><title>特力集團零售整合供應鏈平台</title>
<script src="/TLW/js/attachUpload.js"></script></head><body>
<h3>廠送PO單送貨(簽收)附件匯入</h3>
<form id="importForm" name="importForm" method="post" action="DeliveryPoReportAttachImport!upload.action?menuId=9" enctype="multipart/form-data" onsubmit="return checkForm()">
<input type="hidden" name="struts.token" value="SECRETTOKENVALUE1234567890ABCDEFGHIJ">
<table class="query">
<tr><th>訂單編號：</th><td><input type="text" id="poNo" name="poNo"></td></tr>
<tr><th>簽收單檔案：</th><td><input type="file" id="upload" name="upload" accept=".pdf,.jpg,.jpeg" onchange="checkFile(this)"></td></tr>
</table>
<p class="note">※ 檔案格式限 PDF、JPG，單檔大小上限 5MB</p>
<a href="/TLW/download/attachTemplate.xls">格式下載</a>
<input type="button" value="上傳" onclick="go()">
<input type="button" value="清除" onclick="document.getElementById('importForm').reset()">
</form>
<table class="grid" border="1"><tr><th>訂單編號</th><th>附件檔名</th><th>上傳日期</th><th>功能</th></tr>
<tr><td>1105712675</td><td>1105712675_嘉義店.pdf</td><td>2026/12/10</td><td><a href="javascript:delAttach('1105712675','88001')">刪除</a> <input type="file" name="reUpload_0"></td></tr>
<tr><td>1053334924</td><td>1053334924_台中大墩店.jpg</td><td>2026/12/11</td><td><a href="javascript:delAttach('1053334924','88002')">刪除</a> <input type="file" name="reUpload_1"></td></tr>
</table>
<script>
function go() {
  if (!checkForm()) return;
  if (!confirm('確定上傳？')) return;
  document.getElementById('importForm').submit();
}
function uploadRow(idx) {
  var f = document.getElementById('importForm');
  f.action = 'DeliveryPoReport!uploadAttach.action?row=' + idx;
  f.submit();
}
function formatDate(d) { return d.replace(/-/g, '/'); }
function delAttach(poNo, id) {
  if (confirm('確定刪除？')) { location.href = 'DeliveryPoReportAttachImport!delete.action?poNo=' + poNo + '&attachId=' + id; }
}
</script></body></html>`;
}

const ATTACH_UPLOAD_JS = `// 簽收單上傳的檢查
function checkForm() {
  var po = document.getElementById('poNo').value;
  if (!/^\\d{10}$/.test(po)) { alert('請輸入 10 碼訂單編號'); return false; }
  return checkFile(document.getElementById('upload'));
}
function checkFile(el) {
  if (el.files && el.files[0] && el.files[0].size > 5 * 1024 * 1024) { alert('檔案超過 5MB'); return false; }
  return true;
}
var AttachApi = {
  preview: function (poNo) {
    return fetch('PoAttachmentQuery!preview.action?poNo=' + poNo);
  }
};
`;

/** 廠送PO單的測試資料（真實網站 2026/12/16 截圖的樣子） */
const DELIVERY_POS = [
  { po: "1053334890", store: "1B03 HOLA 台北內湖店", status: "待出貨", file: "", orderDate: "2026/12/01", printedAt: "2026/12/01 15:02:11", viewed: "Y" },
  { po: "1053334909", store: "1B08 HOLA 高雄左營店", status: "待驗收", file: "1053334909.jpg", orderDate: "2026/11/20", statusDate: "2026/12/18 11:20:05", printedAt: "", viewed: "N" },
  // 下單日期在預設查詢區間（最近兩個月）之前：要指定日期才查得到
  { po: "1053334924", store: "1B30 HOLA 台中大墩店", status: "已驗收", file: "1796369646925.jpg", orderDate: "2026/10/08", printedAt: "2026/10/08 10:00:00", viewed: "Y" },
];

/** 「訂貨單」（店內訂貨單）的測試資料：PDF 一樣是點「訂單編號」連結打開，打開後瀏覽狀態變 Y */
const STORE_POS = [
  { po: "1105707574", store: "1B21 HOLA 嘉義店", orderDate: "2026/10/24", expectedDate: "2026/11/07", printedAt: "2026/10/24 16:40:03", viewed: "Y" },
  { po: "1105712675", store: "1B21 HOLA 嘉義店", orderDate: "2026/12/10", expectedDate: "2026/12/24", printedAt: "", viewed: "N" },
];

/** 訂單 PDF（兩頁，像報表工具產生的） */
function mockOrderPdf(po) {
  return [
    "%PDF-1.4",
    "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
    "2 0 obj << /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >> endobj",
    "3 0 obj << /Type /Page /Parent 2 0 R >> endobj",
    "4 0 obj << /Type /Page /Parent 2 0 R >> endobj",
    `5 0 obj << /Producer (JasperReports Library version 6.20.0) /CreationDate (D:20261221150000+08'00') /Title (PO ${po}) >> endobj`,
    "%%EOF",
  ].join("\n");
}

/**
 * 打開訂單 PDF 後回來的中間網頁，照真實網站的樣子（2026/12/22 實測）：mainForm（POST OnLineReportService.do，
 * 報表參數）、fbutton，框架 head → OLRHead.jsp、content → Redirect.jsp。Redirect.jsp 載入後把 mainForm 的
 * 參數抄到 pdfForm，POST 到 /TLW/OnlineReportServlet（target=_top，整個新視窗換成 PDF），再叫開它的結果頁重新整理。
 * 網頁裡有客人資料、帳號，報告不能印出來。init 不是 pdf 時報表服務回網頁（模擬拿不到 PDF）。
 */
function onlineReportPage(po, { user, init = "pdf" }) {
  return `<html><head><title></title></head>
<body>
<form name="mainForm" method="post" action="OnLineReportService.do">
<input type="hidden" name="promptcurrentUser" value="${user}">
<input type="hidden" name="init" value="${init}">
<input type="hidden" name="doAfterrun" value="Y">
<input type="hidden" name="report" value="/report/tlw/po/PoReport.jasper">
<input type="hidden" name="userid" value="${user}">
<input type="hidden" name="promptpdfName" value="PO_${po}_王小明.pdf">
<input type="hidden" name="saveAs" value="">
</form>
<form name="fbutton" method="post" action="OnLineReportService.do"><input type="hidden" name="close" value=""></form>
<div>客戶 王小明 0912345678</div>
<iframe name="head" src="./jsp/common/OLRHead.jsp"></iframe>
<iframe name="content" src="./jsp/common/Redirect.jsp"></iframe>
</body></html>`;
}

const OLR_HEAD_JSP = `<html><head><title></title><script>
function openPDF() {
    for (var i = 0; i < buttonForm.children.length; i++) {
        if (buttonForm.children[i].name == "promptinit_format") {
            buttonForm.target = 'content';
            buttonForm.submit();
        }
    }
}
</script></head><body onload="openPDF()"><form name="buttonForm" method="post" action="/TLW/OnLineReportService.do"></form></body></html>`;

const REDIRECT_JSP = `<html><head><title></title><script>
function openPDF() {
    var src = top.document.mainForm;
    for (var i = 0; i < src.elements.length; i++) {
        var e = document.createElement("input");
        e.type = "hidden"; e.name = src.elements[i].name; e.value = src.elements[i].value;
        pdfForm.appendChild(e);
    }
    pdfForm.submit();
    if (top.opener && top.opener.refreshForm) {
        top.opener.refreshForm.submit();
    }
}
</script></head><body onload="openPDF()"><form name="pdfForm" method="post" action="/TLW/OnlineReportServlet" target="_top"></form>報表產生中，請稍候…</body></html>`;

/** 打開訂單 PDF 的函式（兩頁一樣：開 onLineReport 視窗，把 #rptForm 送過去）和表單 */
function onlineReportScript(action, form = {}) {
  // 重新整理結果頁用的表單（真實網站有；打開 PDF 的新視窗會叫它重新查一次）
  const keep = ["isNewForm", "startPoNo", "endPoNo", "dateType", "startDate", "endDate"];
  const hidden = keep.map((k) => `<input type="hidden" name="${k}" value="${form[k] ?? ""}">`).join("");
  return `<form id="refreshForm" name="refreshForm" method="post" action="${action}!showList.action">${hidden}</form>
<form id="vlRefreshForm" name="vlRefreshForm" method="post"></form>
<form id="rptForm" name="rptForm" method="post" action="${action}!openOnlineReport.action" target="onLineReport"><input type="hidden" name="poNo"></form>
<script>
function openOnlineReport(primarykey) {
    window.open('', 'onLineReport', 'resizable=yes,scrollbars=yes,height=800,width=600');
    document.rptForm.poNo.value=primarykey;
    document.rptForm.submit();
}
</script>`;
}

/** 「訂貨單」查詢表單（跟廠送PO單同一套寫法） */
function poReportForm() {
  return `<form id="mainForm" name="mainForm" method="post" action="PoReport.action">
<input type="hidden" name="fid" value="po">
<table class="query">
<tr><td><input type="radio" id="isNewFormY" name="isNewForm" value="Y" checked>未開啟訂單(含修改之訂單)</td>
  <td><input type="radio" id="isNewFormN" name="isNewForm" value="N">訂單進階查詢</td></tr>
<tr><td>訂單編號：</td><td><input type="text" id="startPoNo" name="startPoNo"> ~ <input type="text" id="endPoNo" name="endPoNo"></td></tr>
<tr><td><select id="dateType" name="dateType"><option value="orderDate">下單日期</option><option value="expDate">預計交貨日</option></select>：</td>
  <td><input type="text" id="startDate" name="startDate" value="2026/10/21" readonly> ~ <input type="text" id="endDate" name="endDate" value="2026/12/21" readonly></td></tr>
</table>
<input type="submit" name="method:showList" value="查詢">
<input type="submit" name="method:print" value="列印">
</form>`;
}

/** 「訂貨單」查詢結果：未開啟訂單只列瀏覽狀態 N 的；進階查詢照 PO 號和下單日期 */
function poReportResults(form, allRows) {
  const inDates = (r) => !form.startDate || (r.orderDate >= form.startDate && r.orderDate <= form.endDate);
  const rows = allRows.filter((r) => (form.isNewForm === "N" ? r.po >= form.startPoNo && r.po <= form.endPoNo && inDates(r) : r.viewed === "N"));
  const tr = (r) => `<tr><td><input type="checkbox" name="poNo" value="${r.po}"></td><td>0000148547</td><td>${r.store}</td>
<td><a href="javascript:openOnlineReport('${r.po}')">${r.po}</a></td><td>${r.orderDate}</td><td>${r.expectedDate}</td><td>${r.printedAt}</td><td>${r.viewed}</td></tr>`;
  return `<!doctype html><html><head><title>特力集團零售整合供應鏈平台</title></head><body><h3>訂貨單</h3>
<table class="layout" width="100%"><tr><td><div class="title">訂貨單查詢</div>
<form id="mainForm" name="mainForm" method="post" action="PoReport.action">
<table class="grid" border="1"><tr><th><input type="checkbox"></th><th>廠商編號</th><th>訂貨店別</th><th>訂單編號</th><th>下單日期</th><th>預計交貨日</th><th>列印時間</th><th>瀏覽狀態</th></tr>
${rows.map(tr).join("\n")}
</table>
<div>總數：<span>${rows.length}</span> &nbsp; 1 / 1 頁</div>
<input type="submit" name="method:print" value="列印"><input type="submit" name="method:back" value="回上頁">
</form></td></tr></table>
${onlineReportScript("PoReport", form)}
</body></html>`;
}

/** 「廠送PO單」查詢表單：「查詢」和「列印」都是送出鈕，用按鈕的 name 分辨（Struts 的 method:xxx） */
function deliveryPoForm() {
  return `<form id="mainForm" name="mainForm" method="post" action="DeliveryPoReport.action">
<input type="hidden" name="fid" value="deliveryPo"><input type="hidden" name="actionType" value="">
<table class="query">
<tr><td><input type="radio" id="isNewFormY" name="isNewForm" value="Y" checked onclick="changePrintedRadio()">未開啟訂單(含修改之訂單)</td>
  <td><input type="radio" id="isNewFormN" name="isNewForm" value="N" onclick="changePrintedRadio()">訂單進階查詢</td></tr>
<tr><td>訂單編號：</td><td><input type="text" id="startPoNo" name="startPoNo" onclick="changeRadio()"> ~ <input type="text" id="endPoNo" name="endPoNo" onclick="changeRadio()"></td></tr>
<tr><td><select id="dateType" name="dateType"><option value="1">下單日期</option><option value="2">預計交貨日</option></select>：</td>
  <td><input type="text" id="startDate" name="startDate" value="2026/11/17" readonly> ~ <input type="text" id="endDate" name="endDate" value="2026/12/17" readonly></td></tr>
</table>
<input type="submit" name="method:showList" value="查詢">
<input type="submit" name="method:print" value="列印">
</form>
<script>
function changePrintedRadio(){ var obj = document.getElementsByName("isNewForm"); if (obj[0].checked) { mainForm.reset(); } else { obj[1].checked = true; } }
function changeRadio(){ document.getElementsByName("isNewForm")[1].checked = true; }
</script>`;
}

/**
 * 「廠送PO單」查詢結果（照真實網站 2026/12 偵察到的結構）：
 * 表格上方有 20 組上傳表單（frmUpload1～20，每組一個 inputfile，透明疊在每列的「瀏覽...」上），
 * 選檔只排進佇列，由 setInterval 定時呼叫 makeUploadRequest()，用 YAHOO.util.Connect 的隱藏框架
 * 把表單送到 fileUpload.action（回傳 XML）；完成後 uploadDone() 填檔名、setUploadFileId() 設檔案編號。
 * 每列的「上傳附件」呼叫 doPoProcess()（同步 AJAX，成功就重新載入），「更新日期」呼叫 doPoUpdateDate()。
 * rows 是這個模擬站自己的資料（上傳後會變）。
 */
function deliveryPoResults(form, allRows = DELIVERY_POS, { maxRangeDays = null } = {}) {
  // 進階查詢：PO 號區間＋下單日期區間（跟真實網站一樣，日期沒涵蓋到的單查不到）
  const inDates = (r) => !form.startDate || (r.orderDate >= form.startDate && r.orderDate <= form.endDate);
  // 真實網站一次查 12 個月會回空的表格（沒有「查無資料」，也沒有訊息）
  const day = (t) => Date.UTC(...String(t).split("/").map((x, i) => Number(x) - (i === 1 ? 1 : 0)));
  const tooLong = maxRangeDays !== null && form.isNewForm === "N" && form.startDate && (day(form.endDate) - day(form.startDate)) / 86_400_000 > maxRangeDays;
  // 未開啟訂單（含修改之訂單）：只列瀏覽狀態 N 的
  const rows = tooLong ? [] : allRows.filter((r) => (form.isNewForm === "N" ? r.po >= form.startPoNo && r.po <= form.endPoNo && inDates(r) : r.viewed === "N"));
  const slot = (i) => `<form id="frmUpload${i}" name="frmUpload${i}" method="get" enctype="multipart/form-data" style="position:absolute;opacity:0">
<input type="file" id="inputfile${i}" name="inputfile" onchange="addRequestQueue(${i});"><input type="hidden" id="maxSize${i}" name="maxSize" value="1024">
<input type="hidden" id="attach_sourceName_${i}" name="attach_sourceName_${i}"><input type="hidden" id="attach_targetName_${i}" name="attach_targetName_${i}">
<input type="hidden" id="attach_webURI_${i}" name="attach_webURI_${i}"><input type="hidden" id="checkImgType_${i}" name="checkImgType_${i}">
<input type="hidden" id="imgW_${i}" name="imgW_${i}"><input type="hidden" id="imgH_${i}" name="imgH_${i}"></form>`;
  const tr = (r, idx) => {
    const i = idx + 1;
    const open = r.status !== "已驗收";
    return `<tr><td><input type="checkbox" name="poNo" value="${r.po}"></td><td>0000148547</td><td>${r.store}</td><td><a href="javascript:openOnlineReport('${r.po}')">${r.po}</a></td>
<td>${r.orderDate}</td><td>2026/12/31</td><td>${r.printedAt || ""}</td><td>${r.viewed || ""}</td>
<td><table><tr><td><input type="text" id="attachDesc${i}" name="attachDesc${i}"><input type="text" id="fileLabel${i}" value="${r.file}" readonly>
  <input type="hidden" id="attachId${i}" value="${r.attachId || (r.file ? "88001" : "")}"><span id="ProgressStatus${i}" style="display:none"><span id="ProgressBar${i}"></span></span>
  ${open && !r.file ? `<input type="button" id="fileName${i}" value="瀏覽...">` : ""}
  ${r.file && open ? `<input type="button" id="deleteButton${i}" value="刪除" onclick="doDelete(${i})">` : ""}${r.file ? `<input type="button" id="downloadButton${i}" value="下載" onclick="doDownload(${i})">` : ""}</td></tr></table></td>
<td id="specStatus${i}">${r.status}</td><td id="statusDate${i}">${r.statusDate || ""}</td>
<td>${open ? `<input type="text" id="expShipDate${i}" value="2026/12/31">` : "2026/12/20"}</td>
<td>${open ? `<input type="button" value="上傳附件" onclick="doPoProcess('${r.po}', ${i})"><input type="button" value="更新日期" onclick="doPoUpdateDate('${r.po}', ${i})">` : ""}</td></tr>`;
  };
  const uploadIfs = Array.from({ length: 20 }, (_, k) => k + 1)
    .map((k) => `${k === 1 ? "" : "  else "}if (runningSEQ == ${k}) {\n    savePrefixName = document.getElementById("attachId${k}").value;\n  }`)
    .join("\n");
  return `<!doctype html><html><head><title>特力集團零售整合供應鏈平台</title><script src="/TLW/js/mock-libs.js"></script></head><body><h3>廠送PO單</h3>
${Array.from({ length: 20 }, (_, k) => slot(k + 1)).join("\n")}
<table class="layout" width="100%"><tr><td><div class="title">廠送PO單查詢</div>
<form id="mainForm" name="mainForm" method="post" action="DeliveryPoReport.action">
<table class="grid" border="1"><tr><th><input type="checkbox" onclick="for(i=0;i<this.form.elements.length;i++){if(this.form.elements[i].name=='poNo'){this.form.elements[i].checked=this.checked;}}"></th>
<th>廠商編號</th><th>訂貨店別</th><th>訂單編號</th><th>下單日期</th><th>預計交貨日</th><th>列印時間</th><th>瀏覽狀態</th><th>上傳送貨(簽收)附件及說明</th><th>驗收狀態</th><th>狀態更新時間</th><th>*預計送貨日</th><th></th></tr>
${rows.length ? rows.map(tr).join("\n") : tooLong ? "" : `<tr><td colspan="13">查無資料</td></tr>`}
</table>
<div>總數：<span>${rows.length}</span> &nbsp; 1 / 1 頁</div>
<input type="submit" name="method:print" value="列印"><input type="submit" name="method:back" value="回上頁">
</form></td></tr></table>
<script>
var workList = new Array(20);
var runningSEQ = null;
var timeId = null;
var sUrl = "fileUpload.action";
var uploadCallback = {
  upload: uploadDone,
  failure: function(o) { alert("上傳失敗"); }
};
function uploadDone(o) {
  var xmldoc = o.responseXML;
  try {
    var targetName = xmldoc.getElementsByTagName('RENAMETO')[0].firstChild.data;
  } catch (x) {
    alert("上傳檔案超過系統限定大小(" + document.getElementById('maxSize' + runningSEQ).value + "K)!!");
    window.clearInterval(timeId); timeId = null; runningSEQ = null;
    return;
  }
  var sourceName = xmldoc.getElementsByTagName('ORIGINNAME')[0].firstChild.data;
  window.clearInterval(timeId); timeId = null;
  document.getElementById("ProgressStatus" + runningSEQ).style.display = "none";
  document.getElementById("fileLabel" + runningSEQ).value = sourceName;
  document.getElementById("attach_sourceName_" + runningSEQ).value = sourceName;
  document.getElementById("attach_targetName_" + runningSEQ).value = targetName;
  setUploadFileId(runningSEQ, targetName);
  runningSEQ = null;
}
function setUploadFileId(seq, fileId) {
  document.getElementById("attachId" + seq).value = fileId;
}
function toUpdateRequest() {
  YAHOO.util.Connect.asyncRequest('GET', 'fileUpload!progress.action?seq=' + runningSEQ, { success: function(o) {} });
}
function addRequestQueue(seq) {
  if (checkFileType(seq)) {
    workList[seq-1] = seq;
    document.getElementById("ProgressStatus" + seq).style.display = "";
  }
}
function checkFileType(seq) {
  var filename = document.getElementById("inputfile" + seq).value;
  if (filename.indexOf("&") != -1) { alert("上傳檔名不可有[&],[']字元!!"); return false; }
  return true;
}
function checkWorkList() {
  if (runningSEQ) return;
  for (var i = 0; i < workList.length; i++) {
    if (workList[i]) { runningSEQ = workList[i]; workList[i] = 0; makeUploadRequest(); return; }
  }
}
function makeUploadRequest() {
  var maxSize = document.getElementById('maxSize' + runningSEQ).value;
  var savePrefixName = '';
${uploadIfs}
  timeId = window.setInterval(toUpdateRequest, 500);
  var formObject = document.getElementById("frmUpload" + runningSEQ);
  var checkImgType = document.getElementById("checkImgType_" + runningSEQ).value;
  YAHOO.util.Connect.setForm(formObject, true);
  YAHOO.util.Connect.asyncRequest('POST', sUrl + "?attachmentType=specstatusfile&seq=" + runningSEQ + "&savePrefixName=" + savePrefixName + "&maxSize=" + maxSize + "&checkImgType=" + checkImgType, uploadCallback);
}
function doPoProcess(poNo, index) {
  var attachDesc = $('#attachDesc' + index).val();
  var attachId = $('#attachId' + index).val();
  var fileLabel = $('#fileLabel' + index).val();
  if (fileLabel == '') { alert("上傳送貨(簽收)附件為必填!"); return false; }
  $.ajax({ type: "POST", async: false, url: "DeliveryPoReport!doPoProcess.action", dataType: "json", data: { 'poNo': poNo, 'attachDesc': attachDesc, 'attachId': attachId },
    success: function(data) {
      if (data.dataObj.doPoProcessStatus == 'Y') { $('#specStatus' + index).text("待驗收"); location.reload(); }
      else { alert("驗收狀態已變動，請重新確認!"); }
    },
    error: function(jqXHR, textStatus) { alert("處理失敗：" + textStatus); } });
}
function doPoUpdateDate(poNo, index) {
  $.ajax({ type: "POST", url: "DeliveryPoReport!doPoUpdateDate.action", data: { 'poNo': poNo, 'expShipDate': $('#expShipDate' + index).val() } });
}
function doDownload(seq) { document.fileUploadForm.submit(); }
function doDelete(seq) { if (confirm('確定刪除？')) { location.href = 'DeliveryPoReport!doDelete.action?seq=' + seq; } }
setInterval("checkWorkList()", 500);
</script>
${onlineReportScript("DeliveryPoReport", form)}
</body></html>`;
}

/**
 * 模擬真實網站用的 YUI Connection（隱藏框架上傳檔案）和 jQuery（$('#id').val()、$.ajax）裡用到的那一小部分。
 * 放在外部 script 檔，跟真實網站一樣。
 */
const MOCK_LIBS_JS = `
var YAHOO = { util: { Connect: {
  _form: null, _upload: false, _n: 0,
  setForm: function (form, isUpload) { this._form = form; this._upload = !!isUpload; },
  asyncRequest: function (method, url, callback, postData) {
    if (this._form && this._upload) {
      var form = this._form, name = "yuiIO" + (++this._n);
      this._form = null;
      var io = document.createElement("iframe");
      io.name = name; io.id = name; io.style.display = "none";
      document.body.appendChild(io);
      io.onload = function () {
        var doc = io.contentWindow.document;
        var text = doc.documentElement ? doc.documentElement.outerHTML : "";
        if (callback && callback.upload) callback.upload({ responseXML: doc, responseText: text });
      };
      form.setAttribute("action", url); form.setAttribute("method", "POST");
      form.setAttribute("enctype", "multipart/form-data"); form.setAttribute("target", name);
      form.submit();
      return;
    }
    var xhr = new XMLHttpRequest();
    xhr.open(method, url, true);
    xhr.onload = function () { if (callback && callback.success) callback.success({ responseText: xhr.responseText }); };
    xhr.send(postData || null);
  }
} } };
function $(selector) {
  var el = document.getElementById(String(selector).replace(/^#/, ""));
  return {
    val: function () { return el ? el.value : undefined; },
    text: function (t) { if (el && t !== undefined) el.textContent = t; return el ? el.textContent : ""; },
    show: function () { if (el) el.style.display = ""; },
    hide: function () { if (el) el.style.display = "none"; }
  };
}
$.ajax = function (o) {
  var xhr = new XMLHttpRequest();
  var body = Object.keys(o.data || {}).map(function (k) { return encodeURIComponent(k) + "=" + encodeURIComponent(o.data[k] == null ? "" : o.data[k]); }).join("&");
  xhr.open(o.type || "GET", o.url, o.async !== false);
  xhr.setRequestHeader("Content-Type", "application/x-www-form-urlencoded; charset=UTF-8");
  var done = function () {
    if (xhr.status >= 200 && xhr.status < 300) {
      var data = xhr.responseText;
      if (o.dataType === "json") { try { data = JSON.parse(data); } catch (e) { if (o.error) o.error(xhr, "parsererror"); return; } }
      if (o.success) o.success(data, "success");
    } else if (o.error) { o.error(xhr, "error"); }
  };
  if (o.async !== false) xhr.onload = done;
  xhr.send(body);
  if (o.async === false) done();
};
`;

/** multipart/form-data 拆成欄位（測試用，夠用就好） */
function parseMultipart(buffer, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || "");
  if (!m) return [];
  const boundary = Buffer.from(`--${m[1] || m[2]}`);
  const parts = [];
  let pos = buffer.indexOf(boundary);
  while (pos !== -1) {
    const start = pos + boundary.length;
    if (buffer.subarray(start, start + 2).toString() === "--") break;
    const next = buffer.indexOf(boundary, start);
    if (next === -1) break;
    const part = buffer.subarray(start + 2, next - 2);
    const sep = part.indexOf("\r\n\r\n");
    const head = part.subarray(0, sep).toString("utf8");
    parts.push({ name: /name="([^"]*)"/.exec(head)?.[1], filename: /filename="([^"]*)"/.exec(head)?.[1], body: part.subarray(sep + 4) });
    pos = next;
  }
  return parts;
}

/** 「訂單附件查詢」：查詢表單（POST），按「查詢」才送出 */
function attachQueryPage() {
  return `<!doctype html><html><head><title>特力集團零售整合供應鏈平台</title></head><body>
<h3>訂單附件查詢</h3>
<form id="queryForm" method="post" action="PoAttachmentQuery.action">
<input type="hidden" name="actionType" id="actionType">
<table class="query">
<tr><td>訂單編號：</td><td><input type="text" id="startPoNo" name="startPoNo"> ~ <input type="text" id="endPoNo" name="endPoNo"></td></tr>
<tr><td>上傳日期：</td><td><input type="text" id="startDate" name="startDate" readonly onclick="WdatePicker({dateFmt:'yyyy/MM/dd'})"> ~
  <input type="text" id="endDate" name="endDate" readonly onclick="WdatePicker({dateFmt:'yyyy/MM/dd'})"></td></tr>
</table>
<input type="button" value="查詢" onclick="doQuery()">
<input type="button" value="清除">
</form>
<script>function doQuery(){ document.getElementById('actionType').value='query'; document.getElementById('queryForm').submit(); }</script>
</body></html>`;
}

/** 測試資料：下單日相對今天的天數。金額都不該出現在摘要裡 */
export function mockOrders(today = taipeiToday()) {
  const day = (offset) => (offset === null ? "" : isoDate(addDays(today, offset)).replaceAll("-", "/"));
  const row = (po, store, order, status, opts = {}) => ({
    po,
    store,
    orderDate: day(order),
    receiptNo: opts.rc || "",
    receiptDate: day(opts.rcDay ?? null),
    status,
    statusDate: day(opts.statusDay ?? order),
    untaxed: opts.untaxed ?? "",
    invoiceNo: opts.inv || "",
    invoiceDate: day(opts.invDay ?? null),
    taxed: opts.taxed ?? "",
    tax: opts.taxed ? String(Number(opts.taxed.replace(/,/g, "")) - Number(opts.untaxed.replace(/,/g, ""))) : "",
    // 真實網站的批號年月是民國年，例如 11510
    batch: opts.inv ? `${Number(day(opts.invDay).slice(0, 4)) - 1911}${day(opts.invDay).slice(5, 7)}` : "",
    cancelled: Boolean(opts.cancelled),
  });
  return [
    row("1053334924", "台中大墩店", -20, "已驗收", { rc: "RC001", rcDay: -6, statusDay: -6, untaxed: "20,514", taxed: "21,540" }),
    row("1105712675", "嘉義店", -8, "發票寄送中,並等待財務審核", {
      rc: "RC002", rcDay: -5, statusDay: -3, untaxed: "28,515", taxed: "29,941", inv: "HY28514853", invDay: -3,
    }),
    row("1300982209", "新莊店", -200, "已入帳", {
      rc: "RC003", rcDay: -150, statusDay: -120, untaxed: "11,000", taxed: "11,550", inv: "FW22959752", invDay: -140,
    }),
    row("1105707574", "嘉義店", -30, "訂單未驗收"),
    row("1053334965", "台中大墩店", -40, "訂單未驗收"),
    row("1105699242", "嘉義店", -50, "訂單未驗收"),
    row("1053334890", "台中大墩店", -60, "訂單未驗收"),
    row("1300983010", "新莊店", -70, "訂單未驗收"),
    row("1053334909", "台中大墩店", -80, "訂單未驗收"),
    row("1105679726", "嘉義店", -252, "訂單未驗收"),
    // 一張訂單兩次驗收 → 兩列都要留著
    row("1053334597", "台中大墩店", -100, "發票無誤,財務審核完成", {
      rc: "RC004", rcDay: -90, untaxed: "10,000", taxed: "10,500", inv: "AB00000001", invDay: -88,
    }),
    row("1053334597", "台中大墩店", -100, "發票無誤,財務審核完成", {
      rc: "RC005", rcDay: -85, untaxed: "5,000", taxed: "5,250", inv: "AB00000002", invDay: -84,
    }),
    row("1105693708", "嘉義店", -45, "訂單取消", { cancelled: true }),
    row("1300982344", "新莊店", -130, "訂單取消", { cancelled: true }),
    // 超過 12 個月，不該被抓到
    row("1000000001", "嘉義店", -400, "已入帳", { rc: "RC000", rcDay: -390, inv: "ZZ00000000", invDay: -380 }),
  ];
}

/** 真實網站的結果表頭（2026/12/11 在 fore-bot 實際查詢看到的） */
export const HEADERS = [
  "No.", "廠商編號", "廠商名稱", "訂單編號", "驗收單編號", "店別", "下單日期", "驗收日期", "訂單狀態", "狀態日期",
  "驗收金額(未稅)", "發票號碼", "發票日期", "發票金額(未稅)", "發票稅額", "發票總額(含稅)", "批號年月",
];

function loginPage(error) {
  return `<!doctype html><html><head><title>Log in to 特力集團 - 夥伴登入</title></head><body>
<form id="kc-form-login" action="/auth/realms/partner/login-actions/authenticate?session_code=abc&tab_id=xyz" method="post">
<input id="username" name="username" type="text"><input id="password" name="password" type="password">
${error ? '<span id="input-error" class="kc-feedback-text">Invalid username or password.</span>' : ""}
<input id="kc-login" type="submit" value="Sign In"></form></body></html>`;
}

// strictMenu：只有帶選單參數（menuId）的網址才會載入舊系統頁面，網址直達會沒反應 → 測試要改點選單
function portalPage(user, { strictMenu = false } = {}) {
  const finance = [...Object.entries(LEGACY_PAGES), ["InvPoStatusQuery.action", { title: "訂單狀態查詢" }]]
    .map(([action, p]) => `<li><a href="#/portal/tlwhome/${action}?menuId=9">${p.title}</a></li>`)
    .join("");
  return `<!doctype html><html><head><title>特力夥伴入口網站</title></head><body>
<header>歡迎 ${user}｜本月應收 12,345</header>
<ul class="nav">
  <li><a href="#/portal/tlwhome/Home.action">首頁</a></li>
  <li class="menu"><span id="fin">財務管理</span><ul id="finsub" style="display:none">${finance}</ul></li>
  <li><a href="#/portal/tlwhome/Invoice.action">發票管理</a></li>
</ul>
<iframe id="content" name="content" style="width:1200px;height:700px"></iframe>
<form id="tlwLogin" method="post" action="/TLW/KeyClockLogin.action" target="content"><input type="hidden" name="token" value="x"></form>
<script>
  document.getElementById('fin').onclick = () => { const s = document.getElementById('finsub'); s.style.display = s.style.display === 'none' ? 'block' : 'none'; };
  const strict = ${strictMenu ? "true" : "false"};
  function route() {
    const m = location.hash.match(/tlwhome\\/([^?]+)(\\?.*)?$/);
    if (!m || m[1] === 'tppLogin') return;
    if (strict && !(m[2] || '').includes('menuId=')) return;
    setTimeout(() => { document.getElementById('content').src = '/TLW/' + m[1] + (m[2] || ''); }, 300);
  }
  window.addEventListener('hashchange', route);
  // 入口網站載入後，在背景登入舊系統（真實網站也有這個 POST）
  document.getElementById('tlwLogin').submit();
  route();
</script></body></html>`;
}

function legacyPage(action) {
  const p = LEGACY_PAGES[action];
  if (!p) return `<html><head><title>找不到</title></head><body>系統錯誤</body></html>`;
  return `<!doctype html><html><head><title>${p.title}</title></head><body><h3>${p.title}</h3>${p.form}</body></html>`;
}

function poStatusForm(values = {}) {
  const v = (k) => values[k] ?? "";
  const checked = (k, dflt) => ((values.__submitted ? values[k] : dflt) ? "checked" : "");
  return `<form id="f" method="post" action="InvPoStatusQuery.action">
<input type="hidden" name="actionType" id="actionType"><input type="hidden" name="pageNo" id="pageNo" value="1">
<input type="hidden" name="struts.token" value="SECRETTOKENVALUE1234567890ABCDEFGHIJ">
<table class="query">
<tr><td colspan="2"><input type="radio" id="searchTypePONO" name="searchType" value="PONO" checked>依訂單查詢
  <input type="radio" id="searchTypeRCNO" name="searchType" value="RCNO">依驗收單查詢</td></tr>
<tr><td>1. 訂單編號：</td><td><input type="text" id="startFormNo" name="startFormNo" value="${v("startFormNo")}"> ~
  <input type="text" id="endFormNo" name="endFormNo" value="${v("endFormNo")}"></td></tr>
<tr><td>2. 下單日期：</td><td>
  <input type="text" id="startDate" name="startDate" readonly value="${v("startDate")}" onclick="WdatePicker({dateFmt:'yyyy/MM/dd'})"> ~
  <input type="text" id="endDate" name="endDate" readonly value="${v("endDate")}" onclick="WdatePicker({dateFmt:'yyyy/MM/dd'})"></td></tr>
<tr><td>5. 訂單取消狀態：</td><td><select id="cancelStatus" name="cancelStatus">
  <option value="N" ${v("cancelStatus") === "Y" ? "" : "selected"}>未取消</option><option value="Y" ${v("cancelStatus") === "Y" ? "selected" : ""}>已取消</option></select></td></tr>
<tr><td><input type="checkbox" id="statusCode_A" name="statusCode_A" value="true" ${checked("statusCode_A", true)}>訂單未驗收</td>
  <td><input type="checkbox" id="statusCode_1" name="statusCode_1" value="true" ${checked("statusCode_1", false)}>其他狀態</td></tr>
<tr><td>8. 報表排序方式：</td><td><select id="orderBy" name="orderBy"><option>訂單編號</option><option>店別</option></select></td></tr>
</table>
<input type="button" value="查詢" onclick="document.getElementById('actionType').value='query';document.getElementById('pageNo').value='1';document.getElementById('f').submit()">
<input type="button" value="列印" onclick="fetch('/TLW/ReportPrint.action',{method:'POST'})">
<input type="button" value="清除">
</form>
<script>function goPage(n){document.getElementById('actionType').value='query';document.getElementById('pageNo').value=n;document.getElementById('f').submit();}</script>`;
}

const parseYmd = (s) => {
  const m = String(s).match(/^(\d{4})\/(\d{2})\/(\d{2})$/);
  return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
};

/**
 * 查詢結果頁。options：
 * - pageSize：一頁幾筆
 * - pager："link"（「下一頁」連結＋「共 N 筆」）、"images"（真實網站的 First/Previous/Next/Last 圖片）、
 *   "numbers"（只有頁碼 1 2 3）、"none"（只顯示第一頁，沒有分頁）
 * - maxRangeDays：查詢區間上限（null 表示不限）
 */
function poStatusPage(form, orders, { pageSize, pager, maxRangeDays }) {
  const shell = (body, script = "") =>
    `<!doctype html><html><head><title>特力集團零售整合供應鏈平台</title></head><body><h3>訂單狀態查詢</h3>${poStatusForm({ ...form, __submitted: true })}${body}${script}</body></html>`;
  const start = parseYmd(form.startDate);
  const end = parseYmd(form.endDate);
  if (start === null || end === null) return shell("", "<script>alert('下單日期格式錯誤')</script>");
  if (maxRangeDays && (end - start) / 86_400_000 > maxRangeDays) return shell("", "<script>alert('查詢區間不可超過3個月')</script>");

  const cancelled = form.cancelStatus === "Y";
  const rows = orders
    .filter((o) => o.cancelled === cancelled)
    .filter((o) => {
      const t = parseYmd(o.orderDate);
      return t >= start && t <= end;
    })
    .filter((o) => !form.startFormNo || o.po >= form.startFormNo)
    .filter((o) => !form.endFormNo || o.po <= form.endFormNo)
    .filter((o) => (o.status === "訂單未驗收" ? form.statusCode_A : form.statusCode_1) || o.cancelled)
    .sort((a, b) => a.po.localeCompare(b.po) || a.receiptNo.localeCompare(b.receiptNo));
  if (!rows.length) return shell("<p>查無資料</p>");

  const pageCount = Math.ceil(rows.length / pageSize);
  const pageNo = pager === "none" ? 1 : Number(form.pageNo || 1);
  const pageRows = rows.slice((pageNo - 1) * pageSize, pageNo * pageSize);
  const tr = (o, i) =>
    `<tr>${[
      (pageNo - 1) * pageSize + i + 1, "100383", "測試家具", o.po, o.receiptNo, o.store, o.orderDate, o.receiptDate, o.status, o.statusDate,
      o.untaxed, o.invoiceNo, o.invoiceDate, o.untaxed, o.tax, o.taxed, o.batch,
    ]
      .map((c) => `<td>${c}</td>`)
      .join("")}</tr>`;
  let footer = "";
  if (pager === "link") {
    const next = pageNo < pageCount ? `<a href="javascript:void(0)" onclick="goPage(${pageNo + 1})">下一頁</a>` : "";
    footer = `<div>共 ${rows.length} 筆，第 ${pageNo} 頁 ${next}</div>`;
  } else if (pager === "images") {
    // 真實網站的樣子：First / Previous / 頁碼 / Next / Last 圖片按鈕＋「1 / 2 頁」。最後一頁的 Next 還能按，但會回到同一頁
    const img = (alt, n) => `<a href="javascript:void(0)" onclick="goPage(${n})"><img alt="${alt}" width="16" height="16"></a>`;
    const numbers = Array.from({ length: pageCount }, (_, i) =>
      i + 1 === pageNo ? `<b>${i + 1}</b>` : `<a href="javascript:void(0)" onclick="goPage(${i + 1})">${i + 1}</a>`,
    );
    footer = `<div>${img("First", 1)} ${img("Previous", Math.max(1, pageNo - 1))} ${numbers.join(" ")} ${img("Next", Math.min(pageCount, pageNo + 1))} ${img("Last", pageCount)}
      <span>${pageNo} / ${pageCount} 頁</span> <input type="button" value="回查詢頁面"></div>`;
  } else if (pager === "numbers") {
    const links = Array.from({ length: pageCount }, (_, i) =>
      i + 1 === pageNo ? `<b>${i + 1}</b>` : `<a href="javascript:void(0)" onclick="goPage(${i + 1})">${i + 1}</a>`,
    );
    footer = `<div class="pages">${links.join(" ")}</div>`;
  }
  return shell(`<table class="grid" border="1">
<tr>${HEADERS.map((h) => `<th>${h}</th>`).join("")}</tr>
${pageRows.map(tr).join("\n")}
<tr><td colspan="10">合計</td><td>99,999</td><td colspan="4"></td><td>99,999</td><td></td></tr>
</table>${footer}`);
}

/** 啟動模擬站，回傳 { url, posts, close } */
export async function startMockSite({
  user,
  secret,
  orders = mockOrders(),
  strictMenu = false,
  pageSize = PAGE_SIZE,
  pager = "link",
  maxRangeDays = MAX_RANGE_DAYS,
  downloadMode = "popup",
  bankRowsData = bankRows(),
  payRowsData = payRows(),
  weeklyRowsData = weeklyRows(),
  printCreatesJob = true,
  queueNames = { bank: "HOLA-銀行電匯對帳單", pay: "HOLA-應付帳款對帳單", weekly: "HOLA-每週到貨率暨延誤交貨扣款明細表" },
  // 廠送PO單：「上傳附件」一律回 N（模擬「驗收狀態已變動」）
  processFails = false,
  // 廠送PO單：下單日期區間超過幾天就回空的（真實網站 2 個月可以、12 個月回空的）
  deliveryMaxRangeDays = 62,
  // 打開訂單 PDF：olr＝像真實網站（2026/12/22 實測），回中間網頁，Redirect.jsp 載入後把表單送到
  // OnlineReportServlet 產生 PDF；olr-nopdf＝同上，但報表服務回的是網頁（沒有 PDF）；pdf＝直接回 PDF；
  // html＝回一個網頁，PDF 在內嵌的 iframe 裡（另一個 GET）
  onlineReportMode = "olr",
}) {
  const posts = [];
  // 我的報表：一開始就有一份舊的應付帳款對帳單（測試要能分辨哪一份是這次產生的）
  const jobs = [
    { id: 1, name: "HOLA-應付帳款對帳單", printedAt: "2026/12/08 11:03:21", description: "入帳年月區間:2026/10~2026/12", kind: "pay-old", format: "xls", status: "完成", polls: 0 },
  ];
  const deleted = [];
  const printed = [];
  const deliveryQueries = [];
  const poReportQueries = [];
  // 打開訂單 PDF（點「訂單編號」連結）：偵察不該發生；發生的話照真實網站把瀏覽狀態改成 Y
  const openedReports = [];
  // 報表服務（OnLineReportService.do、OnlineReportServlet）收到的表單：{ service, ...欄位 }
  const reportServicePosts = [];
  // 結果頁被打開 PDF 的新視窗叫去重新整理（XXX!showList.action）
  const refreshes = [];
  // olr：OnlineReportServlet 產生的是最後一次打開的那張單（真實網站的參數裡沒有 PO 號）
  let lastOpenedPo = null;
  const storePos = structuredClone(STORE_POS);
  // 廠送PO單：這個模擬站自己的資料（上傳後會變），收到的檔案、「上傳附件」
  const deliveryPos = structuredClone(DELIVERY_POS);
  const uploads = [];
  const processed = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    const loggedIn = /(^|;\s*)SESSION=ok/.test(req.headers.cookie || "");
    const legacyLoggedIn = /(^|;\s*)TLWSESSION=ok/.test(req.headers.cookie || "");
    const html = (status, body, headers = {}) => {
      res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", ...headers });
      res.end(body);
    };
    const readBuffer = (cb) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => cb(Buffer.concat(chunks)));
    };
    const readForm = (cb) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => cb(Object.fromEntries(new URLSearchParams(body))));
    };
    if (req.method !== "GET") posts.push(`${req.method} ${url.pathname}`);

    if (url.pathname === "/tppweb/" && req.method === "GET") {
      if (loggedIn) return html(200, portalPage(user, { strictMenu }));
      return html(302, "", { Location: "/auth/realms/partner/protocol/openid-connect/auth?client_id=csis&state=s1" });
    }
    if (url.pathname === "/auth/realms/partner/protocol/openid-connect/auth") return html(200, loginPage(false));
    if (url.pathname === "/auth/realms/partner/login-actions/authenticate" && req.method === "POST") {
      return readForm((form) => {
        const token = form.password || "";
        const ok =
          form.username === user && /^\d{6}$/.test(token) && verifySync({ secret, token, guardrails, epochTolerance: 30 }).valid;
        if (ok) return html(302, "", { Location: "/tppweb/", "Set-Cookie": "SESSION=ok; Path=/" });
        return html(200, loginPage(true));
      });
    }
    if (url.pathname.startsWith("/TLW/")) {
      if (!loggedIn) return html(403, "forbidden");
      const action = url.pathname.split("/").pop();
      // 舊系統登入：故意慢 1.5 秒，太早開舊系統頁面會拿不到 session
      if (action === "KeyClockLogin.action" && req.method === "POST") {
        return readForm(() =>
          setTimeout(
            () => html(200, "<html><head><title>首頁</title></head><body>歡迎</body></html>", { "Set-Cookie": "TLWSESSION=ok; Path=/" }),
            1_500,
          ),
        );
      }
      if (action === "SessionTimeout.action") return html(200, "<html><head><title>系統逾時</title></head><body>請重新登入</body></html>");
      if (!legacyLoggedIn) return html(302, "", { Location: "/TLW/SessionTimeout.action" });
      if (action === "InvPoStatusQuery.action") {
        if (req.method === "GET") {
          return html(
            200,
            `<!doctype html><html><head><title>特力集團零售整合供應鏈平台</title></head><body><h3>訂單狀態查詢</h3>${poStatusForm()}</body></html>`,
          );
        }
        return readForm((form) => html(200, poStatusPage(form, orders, { pageSize, pager, maxRangeDays })));
      }
      if (action === "PayBankReport.action" || action === "PayReport.action") {
        const bank = action === "PayBankReport.action";
        const page = bank ? payBankPage() : payReportPage();
        if (req.method === "GET") return html(200, page);
        return readForm((form) => {
          if (form.actionType !== "print") return html(200, page);
          printed.push({ action, form });
          const id = jobs.length + 1;
          const description = bank
            ? `預計匯款日期區間:${form.startDate}~${form.endDate}`
            : `入帳年月區間:${form.startYear}/${form.startMonth}~${form.endYear}/${form.endMonth}`;
          if (printCreatesJob) jobs.push({ id, name: bank ? queueNames.bank : queueNames.pay, printedAt: `2026/12/12 08:${String(20 + id).padStart(2, "0")}:00`, description, kind: bank ? "bank" : "pay", format: form.rptFormat || "pdf", status: "處理中", polls: 0 });
          return html(200, page.replace("</body>", "<script>alert('報表已排入「我的報表」，完成後請至我的報表下載');</script></body>"));
        });
      }
      if (action === "WeeklyRateReport.action") {
        if (req.method === "GET") return html(200, weeklyRatePage());
        return readForm((form) => {
          if (form.actionType !== "print") return html(200, weeklyRatePage());
          printed.push({ action, form });
          const id = jobs.length + 1;
          const description = `週別區間:${form.startYear}${String(form.startWeek).padStart(2, "0")}~${form.endYear}${String(form.endWeek).padStart(2, "0")}`;
          if (printCreatesJob) jobs.push({ id, name: queueNames.weekly, printedAt: `2026/12/12 08:${String(20 + id).padStart(2, "0")}:00`, description, kind: "weekly", format: form.rptFormat || "pdf", status: "處理中", polls: 0 });
          return html(200, weeklyRatePage());
        });
      }
      if (action === "ReportQueue.action" && req.method === "GET") {
        // 處理中的報表：被看過 2 次後才完成（測試程式要會等）
        for (const j of jobs) if (j.status === "處理中" && ++j.polls >= 2) j.status = "完成";
        return html(200, reportQueuePage(jobs, { downloadMode, user }));
      }
      if (action === "ReportQueue.action" && req.method === "POST") {
        // 真的會刪：測試用來確認程式從來沒有送出刪除
        return readForm((form) => {
          const ids = new URLSearchParams(Object.entries(form)).getAll("delIds");
          deleted.push(...ids);
          return html(200, reportQueuePage(jobs.filter((j) => !ids.includes(String(j.id))), { downloadMode, user }));
        });
      }
      if (action === "ReportQueue!download.action" && req.method === "GET") {
        const job = jobs.find((j) => String(j.id) === url.searchParams.get("rptId"));
        if (!job || job.status !== "完成") return html(404, "找不到報表");
        job.clicked = true;
        if (job.format !== "xls") {
          res.writeHead(200, { "Content-Type": "application/pdf", "Content-Disposition": 'attachment; filename="report.pdf"' });
          return res.end("%PDF-1.4 fake");
        }
        const rows = { bank: bankRowsData, pay: payRowsData, weekly: weeklyRowsData }[job.kind] || [["應付帳款對帳單"], ["（舊的報表）"]];
        const bookType = job.kind === "bank" ? "biff8" : "xlsx";
        const body = workbookBuffer(rows, bookType);
        res.writeHead(200, {
          "Content-Type": bookType === "biff8" ? "application/vnd.ms-excel" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          "Content-Disposition": `attachment; filename="${job.kind}.${bookType === "biff8" ? "xls" : "xlsx"}"`,
        });
        return res.end(body);
      }
      if (url.pathname === "/TLW/js/attachUpload.js" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
        return res.end(ATTACH_UPLOAD_JS);
      }
      if (action === "DeliveryPoReportAttachImport.action" && req.method === "GET") return html(200, attachImportPage());
      if (action === "PoAttachmentQuery.action" && req.method === "GET") return html(200, attachQueryPage());
      if (action === "DeliveryPoReport.action" && req.method === "GET") {
        return html(200, `<!doctype html><html><head><title>特力集團零售整合供應鏈平台</title></head><body><h3>廠送PO單</h3>${deliveryPoForm()}</body></html>`);
      }
      if (action === "DeliveryPoReport.action" && req.method === "POST") {
        // 測試用來確認只按了「查詢」（不是「列印」）、查的是進階查詢的那一張 PO
        return readForm((form) => {
          deliveryQueries.push(form);
          return html(200, deliveryPoResults(form, deliveryPos, { maxRangeDays: deliveryMaxRangeDays }));
        });
      }
      if (action === "PoReport.action" && req.method === "GET") {
        return html(200, `<!doctype html><html><head><title>特力集團零售整合供應鏈平台</title></head><body><h3>訂貨單</h3>${poReportForm()}</body></html>`);
      }
      if (action === "PoReport.action" && req.method === "POST") {
        return readForm((form) => {
          poReportQueries.push(form);
          return html(200, poReportResults(form, storePos));
        });
      }
      if (/^(PoReport|DeliveryPoReport)!openOnlineReport\.action$/.test(action) && req.method === "POST") {
        return readForm((form) => {
          openedReports.push({ action, poNo: form.poNo, fields: Object.keys(form) });
          const row = [...storePos, ...deliveryPos].find((r) => r.po === form.poNo);
          // 真實網站：打開 PDF 這一步不會改列印時間（2026/12/22 實測），產生 PDF（OnlineReportServlet）才算
          if (onlineReportMode === "olr" || onlineReportMode === "olr-nopdf") {
            lastOpenedPo = form.poNo;
            return html(200, onlineReportPage(form.poNo, { user, init: onlineReportMode === "olr" ? "pdf" : "" }));
          }
          if (row) Object.assign(row, { viewed: "Y", printedAt: `2026/12/21 15:0${openedReports.length}:00` });
          if (onlineReportMode === "html") {
            return html(200, `<html><head><title>訂單列印</title></head><body>客戶 王小明 0912345678
<iframe src="/TLW/report/viewPdf.action?poNo=${form.poNo}&token=SECRETTOKENVALUE"></iframe></body></html>`);
          }
          res.writeHead(200, { "Content-Type": "application/pdf;charset=UTF-8", "Content-Disposition": `inline; filename="${form.poNo}.pdf"` });
          return res.end(mockOrderPdf(form.poNo));
        });
      }
      if ((action === "OnLineReportService.do" || action === "OnlineReportServlet") && req.method === "POST") {
        return readForm((form) => {
          reportServicePosts.push({ service: action, ...form });
          if (action !== "OnlineReportServlet" || form.init !== "pdf" || !lastOpenedPo) {
            return html(200, "<html><head><title>報表</title></head><body>報表工具列</body></html>");
          }
          const row = [...storePos, ...deliveryPos].find((r) => r.po === lastOpenedPo);
          const done = reportServicePosts.filter((p) => p.service === "OnlineReportServlet" && p.init === "pdf").length;
          if (row) Object.assign(row, { viewed: "Y", printedAt: `2026/12/22 09:0${done}:00` });
          res.writeHead(200, { "Content-Type": "application/pdf", "Content-Disposition": 'inline; filename="report.pdf"' });
          return res.end(mockOrderPdf(lastOpenedPo));
        });
      }
      if (/^(PoReport|DeliveryPoReport)!showList\.action$/.test(action) && req.method === "POST") {
        return readForm((form) => {
          refreshes.push({ action, fields: Object.keys(form) });
          if (action.startsWith("PoReport")) return html(200, poReportResults(form, storePos));
          return html(200, deliveryPoResults(form, deliveryPos, { maxRangeDays: deliveryMaxRangeDays }));
        });
      }
      if (url.pathname === "/TLW/jsp/common/OLRHead.jsp" && req.method === "GET") return html(200, OLR_HEAD_JSP);
      if (url.pathname === "/TLW/jsp/common/Redirect.jsp" && req.method === "GET") return html(200, REDIRECT_JSP);
      if (action === "viewPdf.action" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/pdf" });
        return res.end(mockOrderPdf(url.searchParams.get("poNo")));
      }
      if (url.pathname === "/TLW/js/mock-libs.js" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
        return res.end(MOCK_LIBS_JS);
      }
      if (action === "fileUpload!progress.action" && req.method === "GET") return html(200, "50");
      if (action === "fileUpload.action" && req.method === "POST") {
        // 收檔：存到暫存區，回傳 XML（太大就回一般網頁，頁面解析 XML 失敗會跳「超過系統限定大小」）
        return readBuffer((body) => {
          const file = parseMultipart(body, req.headers["content-type"]).find((p) => p.filename !== undefined);
          const q = url.searchParams;
          const maxKb = Number(q.get("maxSize") || 1024);
          if (!file || file.body.length > maxKb * 1024) return html(200, "<html><body>檔案太大</body></html>");
          const target = q.get("savePrefixName") || `17963${String(uploads.length + 1).padStart(8, "0")}.jpg`;
          uploads.push({
            seq: q.get("seq"),
            attachmentType: q.get("attachmentType"),
            savePrefixName: q.get("savePrefixName") || "",
            name: file.filename,
            size: file.body.length,
            head: file.body.subarray(0, 3).toString("hex"),
            target,
          });
          res.writeHead(200, { "Content-Type": "text/xml; charset=utf-8" });
          return res.end(
            `<?xml version="1.0" encoding="UTF-8"?><ROOT><SEQ>${q.get("seq")}</SEQ><MSG>OK</MSG><ORIGINNAME>${file.filename}</ORIGINNAME><RENAMETO>${target}</RENAMETO><FULLPATH>/data/upload/${target}</FULLPATH><WEBURI>/upload</WEBURI></ROOT>`,
          );
        });
      }
      if (action === "DeliveryPoReport!doPoProcess.action" && req.method === "POST") {
        return readForm((form) => {
          processed.push(form);
          const row = deliveryPos.find((r) => r.po === form.poNo);
          const upload = uploads.find((u) => u.target === form.attachId);
          const ok = !processFails && row && row.status !== "已驗收" && upload;
          const statusDate = `2026/12/20 10:${String(10 + processed.length).padStart(2, "0")}:00`;
          if (ok) Object.assign(row, { status: "待驗收", file: upload.target, attachId: upload.target, statusDate });
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          return res.end(JSON.stringify({ dataObj: { doPoProcessStatus: ok ? "Y" : "N", statusDate } }));
        });
      }
      if (req.method === "GET") return html(200, legacyPage(action));
      return html(200, "ok"); // 任何其他 POST（例如列印）：記錄下來，測試會檢查不該出現
    }
    html(404, "not found");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    posts,
    jobs,
    printed,
    deleted,
    deliveryQueries,
    poReportQueries,
    openedReports,
    reportServicePosts,
    refreshes,
    storePos,
    deliveryPos,
    uploads,
    processed,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
