// 偵察細節（recon --detail）的純函式：找函式原始碼、追呼叫、抓 .action 網址、遮蔽
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  actionUrls,
  calledNames,
  findCallers,
  findFunctionSource,
  formatDetail,
  globalsUsed,
  maskDetail,
  pageSendFunctions,
  sendLines,
  traceHandlers,
} from "../lib/recon-detail.mjs";

const SCRIPT = `
// 註解裡的 } 不能算進去
function doUpload(form) {
  var msg = "大括號 } 在字串裡";
  if (!checkForm()) { return; }
  /* 這裡也有 } */
  form.submit();
}
var Uploader = {
  send: function (poNo) {
    $.ajax({ url: 'DeliveryPoReportAttachImport!upload.action?poNo=' + poNo, type: 'POST' });
  }
};
window.removeFile = function (id) { location.href = 'Attach!delete.action?id=' + id; };
const arrow = (x) => { return x + 1; };
`;

test("findFunctionSource：各種寫法都找得到，字串和註解裡的大括號不影響", () => {
  const up = findFunctionSource(SCRIPT, "doUpload");
  assert.ok(up.startsWith("function doUpload(form) {"));
  assert.ok(up.trimEnd().endsWith("form.submit();\n}"));
  assert.match(findFunctionSource(SCRIPT, "send"), /^send: function \(poNo\) \{\n.*\$\.ajax/s);
  assert.match(findFunctionSource(SCRIPT, "removeFile"), /Attach!delete\.action/);
  assert.match(findFunctionSource(SCRIPT, "arrow"), /^arrow = \(x\) => \{ return x \+ 1; \}$/);
  assert.equal(findFunctionSource(SCRIPT, "notThere"), null);
  // 名稱是別的函式名稱的一部分時不能誤認
  assert.equal(findFunctionSource("function doUploadAll(){ a(); }", "doUpload"), null);
});

test("calledNames：只留自訂函式，不含內建、jQuery 方法和函式宣告", () => {
  assert.deepEqual(calledNames("if(confirm('x')) doUpload(this.form); return false;"), ["doUpload"]);
  assert.deepEqual(calledNames("Uploader.send('123'); $('#f').submit(); WdatePicker({})"), ["send"]);
  assert.deepEqual(calledNames("function a() { b(); }"), ["b"]);
  assert.deepEqual(calledNames(""), []);
  // 直接呼叫的 go()、submit() 是頁面自己寫的函式（真實網站「確 定」= go()）；當成方法呼叫才是內建的
  assert.deepEqual(calledNames("go()"), ["go"]);
  assert.deepEqual(calledNames("history.go(-1); form.submit(); submit()"), ["submit"]);
});

test("actionUrls：只留路徑，去掉參數", () => {
  assert.deepEqual(actionUrls(SCRIPT).sort(), ["Attach!delete.action", "DeliveryPoReportAttachImport!upload.action"]);
  assert.deepEqual(actionUrls("<form action=\"/TLW/X.action;jsessionid=abc?a=1\">"), ["/TLW/X.action"]);
});

test("maskDetail：遮掉帳號、金額、token 和 8 位以上的數字", () => {
  assert.equal(maskDetail("delAttach('1105712675','88001') TLW000123 1,234", { user: "TLW000123" }), "delAttach('<編號>','88001') <帳號> <金額>");
});

test("sendLines：挑出會送資料的程式行", () => {
  assert.deepEqual(sendLines(SCRIPT), [
    "form.submit();",
    "$.ajax({ url: 'DeliveryPoReportAttachImport!upload.action?poNo=' + poNo, type: 'POST' });",
    "window.removeFile = function (id) { location.href = 'Attach!delete.action?id=' + id; };",
  ]);
});

const DETAIL = {
  url: "/TLW/A.action",
  forms: [{ ref: "f", action: "A!upload.action?menuId=1", method: "POST", enctype: "multipart/form-data", target: "", onsubmit: "", fileInputs: 1, fields: 3 }],
  files: [{ id: "file", name: "file", accept: "", multiple: true, visible: false, disabled: false, form: "f", onchange: "", inDataRow: false }],
  clickables: [
    { tag: "input", type: "button", text: "上傳", click: "doUpload(document.f)", href: "", submits: "", visible: true, disabled: false, inDataRow: false },
    { tag: "a", type: "", text: "1105712675.pdf", click: "", href: "Download.action?id=1", submits: "", visible: true, disabled: false, inDataRow: true },
    { tag: "a", type: "", text: "1053334924.pdf", click: "", href: "Download.action?id=2", submits: "", visible: true, disabled: false, inDataRow: true },
  ],
  scripts: [{ src: "頁面內第 1 段", inline: true, sameOrigin: true, text: SCRIPT }],
  htmlActions: ["A!upload.action", "Download.action"],
  hints: ["檔案大小 2MB 以內"],
};

test("traceHandlers：從按鈕追到函式，再往下追一層", () => {
  const found = traceHandlers(DETAIL).map((h) => h.name);
  assert.deepEqual(found, ["doUpload"]); // checkForm 不在 script 裡，找不到就略過
});

test("formatDetail：表單、檔案欄位、資料列合併、函式原始碼、.action 網址", () => {
  const out = formatDetail(DETAIL, { requests: ["GET http://x/TLW/A.action（document）"] }).join("\n");
  assert.match(out, /- #f：POST（multipart\/form-data） → A!upload\.action；含 1 個檔案欄位；共 3 個欄位/);
  assert.match(out, /- name=file；id=file；accept=（不限）；可多選；在表單 #f；看不到（可能由按鈕觸發）/);
  assert.match(out, /- 按鈕「上傳」：點擊：doUpload\(document\.f\)/);
  assert.match(out, /- 連結「<編號>\.pdf」（資料列裡，共 2 個）：→ Download\.action/);
  assert.match(out, /▸ doUpload\(\)（在 頁面內第 1 段）\n +\| function doUpload\(form\) \{/);
  for (const url of ["A!upload.action", "Attach!delete.action", "DeliveryPoReportAttachImport!upload.action", "Download.action"]) {
    assert.ok(out.includes(`  - ${url}\n`), url);
  }
  assert.match(out, /說明文字：\n +- 檔案大小 2MB 以內/);
  assert.match(out, /- GET http:\/\/x\/TLW\/A\.action（document）/);
  assert.doesNotMatch(out, /1105712675|1053334924|menuId|id=1/);
});

test("pageSendFunctions：頁面內會送資料的函式，略過已追到的和不送資料的", () => {
  const detail = {
    scripts: [
      { src: "頁面內第 1 段", inline: true, text: "function a(){ form.submit(); }\nfunction b(){ return 1; }\nfunction c(){ location.href = 'X.action'; }" },
      { src: "/js/lib.js", inline: false, text: "function d(){ form.submit(); }" },
    ],
  };
  assert.deepEqual(pageSendFunctions(detail, new Set(["a"])).map((f) => f.name), ["c"]);
});

test("findCallers：往上找出是誰呼叫上傳函式（計時器、body onload），不把網址和遞迴當成呼叫", () => {
  const text = [
    "function upload(){ if (retry) upload(); location.href = 'X!upload.action'; }",
    "function poll(){",
    "  if (queue.length) { upload(); }",
    "}",
    'setInterval("poll()", 500);',
    "var del = function(){ location.href = 'Y!upload.action'; };",
  ].join("\n");
  const detail = { scripts: [{ src: "頁面內第 1 段", inline: true, text }], onload: "init(); poll();" };
  const { calls, functions } = findCallers(detail, ["upload"]);
  assert.deepEqual(calls, [
    { target: "upload", sites: [{ where: "頁面內第 1 段", caller: "poll" }] },
    {
      target: "poll",
      sites: [
        { where: "頁面內第 1 段", line: 'setInterval("poll()", 500);' },
        { where: "頁面載入（body onload）", line: "init(); poll();" },
      ],
    },
  ]);
  assert.deepEqual(functions.map((f) => f.name), ["poll"]);
  assert.match(functions[0].source, /^function poll\(\)\{\n {2}if \(queue\.length\) \{ upload\(\); \}\n\}$/);
});

test("formatDetail：資料列數、查無資料提示、預設日期、大小限制（大小限制不套 8 位數遮蔽）", () => {
  const out = formatDetail(
    {
      ...DETAIL,
      dataRows: [0],
      notices: ["查無資料"],
      prefilledDates: [{ name: "startDate", value: "2026/11/17" }],
      sizeLimits: [{ name: "maxSize", value: "10485760" }],
      onload: "init()",
    },
    {},
  ).join("\n");
  assert.match(out, /有表頭的表格：資料列 0 列（只數列數，不讀內容）/);
  assert.match(out, /頁面提示：查無資料/);
  assert.match(out, /欄位裡的預設日期：startDate = 2026\/11\/17/);
  assert.match(out, /上傳大小限制欄位：maxSize = 10485760（單位看上傳程式的註解，KB 或 bytes）/);
  assert.match(out, /頁面載入時執行（body onload）：init\(\)/);
});

test("globalsUsed：列出送資料的函式用到的最上層變數、回呼物件和被當成值傳的函式，不列區域變數", () => {
  const text = [
    "var runningSEQ = null;",
    'var sUrl = "fileUpload.action";',
    "var cb = {",
    "  upload: done,",
    "  failure: function(o) { alert('x'); }",
    "};",
    "function done(o) { runningSEQ = null; }",
    "function poll() { return 1; }",
    "function send() {",
    "  var local = 1;",
    "  timer = setInterval(poll, 500);",
    '  YAHOO.util.Connect.asyncRequest("POST", sUrl + "?seq=" + runningSEQ + "&n=" + local, cb);',
    "}",
  ].join("\n");
  const detail = { scripts: [{ src: "頁面內第 1 段", inline: true, text }] };
  const send = findFunctionSource(text, "send");
  const found = globalsUsed(detail, [send], { skip: new Set(["send"]) });
  assert.deepEqual(
    found.map((x) => `${x.kind}:${x.name}`),
    ["function:poll", "var:sUrl", "var:runningSEQ", "var:cb", "function:done"],
  );
  assert.equal(found.find((x) => x.name === "sUrl").source, 'var sUrl = "fileUpload.action";');
  assert.match(found.find((x) => x.name === "cb").source, /^var cb = \{\n {2}upload: done,\n.*\n\}$/);
  assert.ok(!found.some((x) => x.name === "local"));
});
