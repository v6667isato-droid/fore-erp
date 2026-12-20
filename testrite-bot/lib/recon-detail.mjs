// 偵察細節（recon --detail）：在頁面上找出「哪個按鈕、哪個請求會寫入特力」，但一個按鈕都不按。
//
// 只讀頁面上已經有的東西：表單的送出網址和編碼、檔案欄位、按鈕和連結背後的 JavaScript、
// 頁面和同網域 script 檔裡出現的 .action 網址、頁面上的說明文字。
// 讀 script 檔是 GET，唯讀保護照樣會放行；不會送出任何表單。
// 輸出會遮掉帳號、金額、token、網址參數，以及 8 位以上的數字（PO 號、驗收單號之類）。
import { redactText, stripUrl } from "./redact.mjs";

// ---- 以下函式會被送進瀏覽器（iframe）裡執行，不能引用外部變數 ----

/** 讀表單、檔案欄位、可點的東西、script 原始碼、說明文字 */
export async function extractDetail() {
  const clean = (s) => (s || "").replace(/\s+/g, " ").trim();
  const cut = (s, n) => {
    const t = clean(s);
    return t.length > n ? `${t.slice(0, n)}…` : t;
  };
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && st.visibility !== "hidden" && st.display !== "none";
  };
  // 資料列：在有表頭（th）的表格裡、自己沒有 th 的列。這裡的文字是資料，不能當標籤印出來。
  // 資料格裡再包一層表格（舊系統常見）時往外找，直到碰到有表頭的那層表格
  const ownTh = (table) => [...table.rows].some((r) => [...r.cells].some((c) => c.tagName === "TH"));
  const isHeaderRow = (tr) => [...tr.cells].some((c) => c.tagName === "TH");
  const inDataRow = (el) => {
    for (let tr = el.closest("tr"); tr; tr = tr.parentElement && tr.parentElement.closest("tr")) {
      const table = tr.closest("table");
      if (!table) return false;
      if (ownTh(table)) return !isHeaderRow(tr);
    }
    return false;
  };
  const formRef = (f) => (f ? f.id || f.getAttribute("name") || `第 ${[...document.forms].indexOf(f) + 1} 個表單` : "");

  const forms = [...document.forms].map((f, i) => ({
    ref: f.id || f.getAttribute("name") || `第 ${i + 1} 個表單`,
    action: f.getAttribute("action") || "",
    method: (f.getAttribute("method") || "get").toUpperCase(),
    enctype: f.getAttribute("enctype") || "",
    target: f.getAttribute("target") || "",
    onsubmit: cut(f.getAttribute("onsubmit"), 200),
    fileInputs: f.querySelectorAll('input[type="file"]').length,
    fields: f.elements.length,
  }));

  const files = [...document.querySelectorAll('input[type="file"]')].map((el) => ({
    id: el.id || "",
    name: el.name || "",
    accept: el.getAttribute("accept") || "",
    multiple: el.multiple === true,
    visible: visible(el),
    disabled: el.disabled === true,
    form: formRef(el.form),
    onchange: cut(el.getAttribute("onchange"), 200),
    inDataRow: inDataRow(el),
    // 透明或疊在別處的檔案欄位：畫面上看到的「瀏覽...」可能是另一個按鈕，實際選檔的是這個
    // （opacity 不會繼承，所以自己和外層都要看）
    transparent: (() => {
      for (let n = el; n && n.nodeType === 1; n = n.parentElement) if (getComputedStyle(n).opacity === "0") return true;
      return false;
    })(),
  }));

  const clickables = [
    ...document.querySelectorAll(
      'button, input[type="button"], input[type="submit"], input[type="image"], input[type="reset"], a, [onclick], [ng-click]',
    ),
  ]
    .filter((el) => {
      if (el.tagName !== "A") return true;
      const href = (el.getAttribute("href") || "").trim();
      // 有點擊事件或實際網址的連結都列（例如「格式下載」），只有 # 或空白的不列
      return el.getAttribute("onclick") || el.getAttribute("ng-click") || (href && href !== "#" && !/^javascript:\s*(void\(0\);?)?$/i.test(href));
    })
    .map((el) => {
      const href = el.getAttribute("href") || "";
      const img = el.querySelector("img");
      // 文字輸入欄位（例如有 onclick 的日期欄）用欄位名稱，不用 value（那是資料）
      const isField = el.tagName === "INPUT" && !["button", "submit", "image", "reset"].includes(el.type);
      const text = isField
        ? `${el.type}欄位 ${el.name || el.id || ""}`.trim()
        : clean(el.textContent) ||
          clean(el.value) ||
          clean(el.title) ||
          clean(el.alt) ||
          clean(img?.alt) ||
          (img?.getAttribute("src") ? `(圖示 ${img.getAttribute("src").split("/").pop().split("?")[0]})` : "");
      const isSubmit =
        el.form &&
        (el.type === "submit" || el.type === "image" || (el.tagName === "BUTTON" && (el.getAttribute("type") || "submit") === "submit"));
      return {
        tag: el.tagName.toLowerCase(),
        type: el.tagName === "INPUT" ? el.type : "",
        text: cut(text, 40),
        click: cut(el.getAttribute("onclick") || el.getAttribute("ng-click") || (/^javascript:/i.test(href) ? href.replace(/^javascript:/i, "") : ""), 240),
        href: /^javascript:/i.test(href) ? "" : href,
        submits: isSubmit ? formRef(el.form) : "",
        visible: visible(el),
        disabled: el.disabled === true,
        inDataRow: inDataRow(el),
      };
    })
    .filter((c) => c.text || c.click || c.href);

  // script：頁面內的直接讀；同網域的外部檔用 GET 讀回來（最多 15 個、每個 800 KB 以內）
  const scripts = [];
  for (const [i, s] of [...document.scripts].filter((x) => !x.src).entries()) {
    scripts.push({ src: `頁面內第 ${i + 1} 段`, inline: true, sameOrigin: true, text: s.textContent || "" });
  }
  let fetched = 0;
  for (const s of [...document.scripts].filter((x) => x.src)) {
    let url;
    try {
      url = new URL(s.getAttribute("src"), location.href);
    } catch {
      continue;
    }
    const sameOrigin = url.origin === location.origin;
    const entry = { src: sameOrigin ? url.pathname : `${url.origin}${url.pathname}`, inline: false, sameOrigin, text: "", note: "" };
    if (!sameOrigin) entry.note = "其他網域，沒讀";
    else if (fetched >= 15) entry.note = "太多檔案，沒讀";
    else {
      fetched++;
      try {
        const r = await fetch(url.href, { credentials: "include" });
        const t = r.ok ? await r.text() : "";
        if (!r.ok) entry.note = `讀取失敗 HTTP ${r.status}`;
        else if (t.length > 800_000) entry.note = `檔案太大（${Math.round(t.length / 1024)} KB），沒讀`;
        else entry.text = t;
      } catch {
        entry.note = "讀取失敗";
      }
    }
    scripts.push(entry);
  }

  // 頁面 HTML 裡出現的 .action 網址（連結、表單、onclick、script 都算）
  const html = document.documentElement.outerHTML;
  const htmlActions = [...new Set(html.match(/[\w./!-]*\.action/g) || [])];

  // 說明文字：提到檔案、上傳、格式、大小限制的短句（不讀資料列）
  const hintPattern = /檔案|附件|上傳|格式|大小|限制|注意|說明|簽收|\bMB\b|\bKB\b|\.(?:pdf|jpe?g|png|gif|tiff?|zip)\b/i;
  const hints = [...document.querySelectorAll("body *")]
    // 表頭、小標上面已經列過；「xxx：」這種短標籤也列過了
    .filter((el) => !["SCRIPT", "STYLE", "OPTION", "SELECT", "TEXTAREA", "TH", "H1", "H2", "H3", "H4", "LEGEND"].includes(el.tagName))
    .filter((el) => [...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && clean(n.textContent)))
    .filter((el) => !inDataRow(el) && visible(el))
    .map((el) => clean([...el.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent).join(" ")))
    .filter((t) => t.length >= 2 && t.length <= 160 && hintPattern.test(t))
    .filter((t) => !(t.length <= 12 && /[：:]$/.test(t)));

  // 有表頭的表格各有幾列資料（只數列數；只有一格的列多半是「查無資料」之類的訊息，不算）
  const dataRows = [...document.querySelectorAll("table")]
    .filter((t) => ownTh(t) && visible(t))
    .map((t) => [...t.rows].filter((r) => !isHeaderRow(r) && r.cells.length >= 2).length);

  // 「查無資料」這類提示：短句、固定用語，不是資料，資料列裡的也讀
  const noticePattern = /查無|無資料|沒有資料|無符合|共\s*\d+\s*筆|總筆數|no data|no record|not found/i;
  const notices = [...document.querySelectorAll("body *")]
    .filter((el) => !["SCRIPT", "STYLE", "OPTION", "SELECT", "TEXTAREA"].includes(el.tagName) && visible(el))
    .map((el) => clean([...el.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent).join(" ")))
    .filter((t) => t.length >= 2 && t.length <= 30 && noticePattern.test(t));

  // 查詢欄位的預設日期（例如下單日期區間）：日期不是敏感資料，列出來才知道查詢有沒有被日期限制
  const datePattern = /^\d{4}[/-]\d{1,2}[/-]\d{1,2}$/;
  const prefilledDates = [...document.querySelectorAll('input[type="text"], input:not([type])')]
    .filter((el) => !inDataRow(el) && datePattern.test((el.value || "").trim()))
    .map((el) => ({ name: el.name || el.id || "", value: el.value.trim() }))
    .slice(0, 10);

  // 上傳大小限制（隱藏欄位，例如 maxSize）：只收純數字
  const sizeLimits = [];
  for (const el of document.querySelectorAll('input[type="hidden"]')) {
    const name = el.name || el.id || "";
    const value = (el.value || "").trim();
    if (!/max.?size|max.?file|file.?size|size.?limit/i.test(name) || !/^\d{1,12}$/.test(value)) continue;
    if (!sizeLimits.some((x) => x.value === value)) sizeLimits.push({ name, value });
    if (sizeLimits.length >= 5) break;
  }

  return {
    url: location.pathname,
    forms,
    files,
    clickables,
    scripts,
    htmlActions,
    hints: [...new Set(hints)].slice(0, 20),
    dataRows,
    notices: [...new Set(notices)].slice(0, 5),
    prefilledDates,
    sizeLimits,
    onload: clean(document.body?.getAttribute("onload")).slice(0, 300),
  };
}

// ---- Node 端：分析和輸出（純函式，方便測試） ----

/** 遮蔽：帳號、金額、token，再加上 8 位以上的數字（PO 號、驗收單號） */
export function maskDetail(raw, { user } = {}) {
  return redactText(raw, { user }).replace(/\d{8,}/g, "<編號>");
}

/** 直接呼叫（前面沒有「.」）時不用追的：關鍵字、瀏覽器內建的全域函式、jQuery 本身 */
const IGNORED_BARE_CALLS = new Set(
  (
    "if for while switch catch return function typeof new void alert confirm prompt eval " +
    "setTimeout setInterval clearTimeout clearInterval parseInt parseFloat isNaN isFinite " +
    "Number String Boolean Date Array Object RegExp Error encodeURIComponent decodeURIComponent encodeURI decodeURI " +
    "escape unescape $ jQuery WdatePicker"
  ).split(/\s+/),
);

/**
 * 當成方法呼叫（x.name(…)）時不用追的：DOM、字串、陣列、jQuery 的方法。
 * 只看前面有「.」的呼叫；頁面自己寫的 go()、submit() 之類直接呼叫照樣會追。
 */
const IGNORED_METHOD_CALLS = new Set(
  (
    "submit click focus blur reset select getElementById getElementsByName getElementsByTagName getElementsByClassName " +
    "querySelector querySelectorAll setAttribute getAttribute removeAttribute appendChild removeChild createElement " +
    "addEventListener removeEventListener preventDefault stopPropagation open close print reload replace assign back go " +
    "trim split join push pop shift unshift slice splice indexOf lastIndexOf substring substr toUpperCase toLowerCase " +
    "test match exec toString valueOf charAt charCodeAt concat forEach map filter some every find includes keys values " +
    "ajax post get getJSON load val attr prop css html text show hide toggle each addClass removeClass hasClass is on " +
    "off bind unbind trigger serialize serializeArray closest parent parents children siblings next prev eq first last " +
    "ready append prepend remove empty data width height log write writeln"
  ).split(/\s+/),
);

/** 一段 JavaScript 裡呼叫的函式名稱（只取最後一段，例如 obj.doUpload( → doUpload） */
export function calledNames(code) {
  const text = String(code || "");
  const names = [];
  for (const m of text.matchAll(/([A-Za-z_$][\w$]*)\s*\(/g)) {
    const name = m[1];
    if (names.includes(name)) continue;
    const before = text.slice(Math.max(0, m.index - 9), m.index);
    // 前面是 "function " 的是宣告，不是呼叫
    if (/function\s+$/.test(before)) continue;
    const isMethod = /\.\s*$/.test(before);
    if (isMethod ? IGNORED_METHOD_CALLS.has(name) : IGNORED_BARE_CALLS.has(name)) continue;
    names.push(name);
  }
  return names;
}

/** 從 start（"{" 的位置）找到對應的 "}"，略過字串和註解；找不到回傳 -1 */
function matchBrace(text, start, limit = 8_000) {
  let depth = 0;
  let quote = "";
  const end = Math.min(text.length, start + limit);
  for (let i = start; i < end; i++) {
    const c = text[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
      continue;
    }
    if (c === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i);
      i = nl === -1 ? end : nl;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      i = close === -1 ? end : close + 1;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return i;
  }
  return -1;
}

const escapeRe = (s) => s.replace(/[$.*+?^()[\]{}|\\]/g, "\\$&");

/** 在 script 原始碼裡找函式定義（function x(…){…}、x = function(…){…}、x: function(…){…}、x = (…) => {…}） */
export function findFunctionSource(text, name) {
  const n = escapeRe(name);
  const patterns = [
    new RegExp(`function\\s+${n}\\s*\\(`),
    new RegExp(`(?:^|[^\\w$])${n}\\s*[=:]\\s*function\\b[^(]*\\(`),
    new RegExp(`(?:^|[^\\w$])${n}\\s*=\\s*(?:async\\s*)?\\([^)]*\\)\\s*=>\\s*\\{`),
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    if (!m) continue;
    const open = text.indexOf("{", m.index + m[0].length - 1);
    if (open === -1) continue;
    const close = matchBrace(text, open, 30_000);
    const startAt = m.index + (m[0].match(/^[^\w$]/) ? 1 : 0);
    if (close === -1) return `${text.slice(startAt, open + 2_000)}\n…（太長，只列開頭）`;
    return text.slice(startAt, close + 1);
  }
  return null;
}

/** 文字裡的 .action 網址（只留路徑，去掉參數） */
export function actionUrls(text) {
  const found = new Set();
  for (const m of String(text || "").matchAll(/[\w./!-]*\.action\b/g)) {
    const url = stripUrl(m[0]);
    if (url && url !== ".action") found.add(url);
  }
  return [...found];
}

/** 看起來會送資料出去的程式片段（ajax、表單送出、FormData、上傳元件） */
export const SEND_PATTERN =
  /\.submit\s*\(|\$\.(?:ajax|post|get)\s*\(|\.ajax(?:Submit|Form)?\s*\(|FormData|XMLHttpRequest|fetch\s*\(|\.action\b|\.upload\b|uploadify|plupload|fileupload|ajaxFileUpload|\.send\s*\(|asyncRequest\s*\(|location\.href\s*=|window\.open\s*\(/i;

/**
 * 從可點的東西出發，在 script 裡找處理函式（再往下追一層呼叫），最多 limit 個。
 * @returns {{ name: string, where: string, source: string }[]}
 */
export function traceHandlers(detail, { limit = 12 } = {}) {
  const seeds = [
    ...detail.clickables.map((c) => c.click),
    ...detail.forms.map((f) => f.onsubmit),
    ...detail.files.map((f) => f.onchange),
  ];
  const queue = [];
  for (const code of seeds) for (const name of calledNames(code)) if (!queue.includes(name)) queue.push(name);
  const found = [];
  const seen = new Set();
  for (let depth = 0; depth < 3 && queue.length && found.length < limit; depth++) {
    const next = [];
    for (const name of queue.splice(0)) {
      if (seen.has(name) || found.length >= limit) continue;
      seen.add(name);
      for (const s of detail.scripts) {
        if (!s.text) continue;
        const source = findFunctionSource(s.text, name);
        if (!source) continue;
        found.push({ name, where: s.src, source });
        for (const inner of calledNames(source.slice(source.indexOf("{")))) if (!seen.has(inner)) next.push(inner);
        break;
      }
    }
    queue.push(...next);
  }
  return found;
}

/**
 * 頁面內（inline）script 裡定義、而且會送資料的函式（不含已經從按鈕追到的），最多 limit 個。
 * 只看頁面內的 script：外部的 jQuery 之類函式庫太多，不列。
 */
export function pageSendFunctions(detail, skip = new Set(), { limit = 10 } = {}) {
  const found = [];
  for (const s of detail.scripts) {
    if (!s.inline || !s.text) continue;
    for (const m of s.text.matchAll(/function\s+([A-Za-z_$][\w$]*)\s*\(/g)) {
      const name = m[1];
      if (skip.has(name) || found.some((f) => f.name === name)) continue;
      const source = findFunctionSource(s.text, name);
      if (source && SEND_PATTERN.test(source)) found.push({ name, where: s.src, source });
      if (found.length >= limit) return found;
    }
  }
  return found;
}

/** 一段 script 裡所有具名函式的位置（function x(){…}、x = function(){…}） */
function definedFunctions(text) {
  const defs = [];
  const patterns = [/function\s+([A-Za-z_$][\w$]*)\s*\(/g, /(?:^|[^\w$.])([A-Za-z_$][\w$]*)\s*=\s*function\b[^(]*\(/g];
  for (const re of patterns) {
    for (const m of text.matchAll(re)) {
      const open = text.indexOf("{", m.index + m[0].length - 1);
      if (open === -1) continue;
      const close = matchBrace(text, open, 30_000);
      if (close === -1) continue;
      const start = m.index + (/^[^\w$]/.test(m[0]) ? 1 : 0);
      defs.push({ name: m[1], start, end: close + 1, source: text.slice(start, close + 1) });
    }
  }
  return defs;
}

/**
 * 誰會呼叫這些函式（往上追 depth 層）：找出上傳之類的動作是怎麼被觸發的
 * （例如選檔只排進佇列，另有 setInterval 定時呼叫上傳函式）。只看頁面內的 script 和 body onload。
 * @returns {{ calls: { target: string, sites: { where: string, caller?: string, line?: string }[] }[],
 *             functions: { name: string, where: string, source: string }[] }}
 */
export function findCallers(detail, targets, { depth = 2, maxFunctions = 6, maxSites = 10 } = {}) {
  const sources = detail.scripts.filter((s) => s.inline && s.text).map((s) => ({ where: s.src, text: s.text }));
  if (detail.onload) sources.push({ where: "頁面載入（body onload）", text: detail.onload });
  const defsBySource = new Map(sources.map((src) => [src, definedFunctions(src.text)]));
  const calls = [];
  const functions = [];
  const seen = new Set(targets);
  let queue = [...targets];
  for (let level = 0; level < depth && queue.length; level++) {
    const next = [];
    for (const target of queue) {
      // 呼叫或當成參數傳（setInterval(f, …)、"f()" 字串）都算；宣告本身、網址裡的同名字（X!f.action）不算
      const ref = new RegExp(`(?:^|[^\\w$.!/])${escapeRe(target)}(?![\\w$]|\\.action)`, "g");
      const sites = [];
      for (const src of sources) {
        const defs = defsBySource.get(src);
        for (const m of src.text.matchAll(ref)) {
          const at = m.index + (/^[^\w$.!/]/.test(m[0]) ? 1 : 0);
          const before = src.text.slice(Math.max(0, at - 9), at);
          const after = src.text.slice(at + target.length, at + target.length + 12);
          if (/function\s+$/.test(before) || /^\s*=\s*function\b/.test(after)) continue;
          const around = defs.filter((d) => d.start <= at && at < d.end).sort((a, b) => a.end - a.start - (b.end - b.start));
          // 自己呼叫自己（遞迴）不算
          if (around[0]?.name === target) continue;
          const inside = around[0];
          if (inside) {
            if (sites.some((x) => x.caller === inside.name)) continue;
            sites.push({ where: src.where, caller: inside.name });
            if (!seen.has(inside.name)) {
              seen.add(inside.name);
              next.push(inside.name);
              if (functions.length < maxFunctions) functions.push({ name: inside.name, where: src.where, source: inside.source });
            }
          } else {
            const lineStart = src.text.lastIndexOf("\n", at) + 1;
            const lineEnd = src.text.indexOf("\n", at);
            const line = src.text.slice(lineStart, lineEnd === -1 ? undefined : lineEnd).trim();
            if (line && !sites.some((x) => x.line === line)) sites.push({ where: src.where, line });
          }
          if (sites.length >= maxSites) break;
        }
      }
      calls.push({ target, sites });
    }
    queue = next;
  }
  return { calls, functions };
}

const JS_WORDS = new Set(
  (
    "var let const if else for while do switch case break continue return function typeof instanceof new void delete " +
    "true false null undefined this in of try catch finally throw document window location alert confirm Array Object " +
    "String Number Date RegExp Math JSON parseInt parseFloat setTimeout setInterval clearTimeout clearInterval YAHOO jQuery"
  ).split(/\s+/),
);

/** 一段程式裡用到的名稱（不含「.屬性」、關鍵字、字串裡的字） */
function referencedNames(code) {
  const text = String(code || "").replace(/(["'])(?:\\.|(?!\1).)*\1/g, "''");
  const names = new Set();
  for (const m of text.matchAll(/(?:^|[^\w$.])([A-Za-z_$][\w$]*)/g)) if (!JS_WORDS.has(m[1])) names.add(m[1]);
  return [...names];
}

/**
 * 送資料的函式用到的「外面」的東西：最上層的變數（例如 var sUrl = "fileUpload.action"、回呼物件），
 * 以及只被當成值傳遞（沒有直接呼叫）的函式（例如 setInterval(toUpdateRequest, …)、回呼物件裡的 upload: done）。
 * 只看頁面內的 script，往下追兩層。
 * @returns {{ name: string, where: string, kind: "var" | "function", source: string }[]}
 */
export function globalsUsed(detail, sources, { skip = new Set(), maxItems = 20 } = {}) {
  const scripts = detail.scripts.filter((s) => s.inline && s.text);
  const defs = new Map(scripts.map((s) => [s, definedFunctions(s.text)]));
  const found = [];
  const seen = new Set(skip);
  let queue = sources.flatMap((src) => referencedNames(src.slice(src.indexOf("{"))));
  for (let level = 0; level < 2 && queue.length && found.length < maxItems; level++) {
    const next = [];
    for (const name of queue) {
      if (seen.has(name) || found.length >= maxItems) continue;
      seen.add(name);
      for (const s of scripts) {
        const fn = defs.get(s).find((d) => d.name === name);
        if (fn) {
          found.push({ name, where: s.src, kind: "function", source: fn.source });
          next.push(...referencedNames(fn.source.slice(fn.source.indexOf("{"))));
          break;
        }
        // 最上層的 var 宣告（不在任何函式裡）
        const re = new RegExp(`(?:^|[;\\n])[ \\t]*(?:var|let|const)\\s+${escapeRe(name)}\\s*=`, "g");
        let hit = null;
        for (const m of s.text.matchAll(re)) {
          const at = m.index + m[0].search(/\S/);
          if (!defs.get(s).some((d) => d.start <= at && at < d.end)) {
            hit = at;
            break;
          }
        }
        if (hit === null) continue;
        const eq = s.text.indexOf("=", hit);
        const valueAt = eq + 1 + (s.text.slice(eq + 1).match(/^\s*/)[0].length);
        let end;
        if (s.text[valueAt] === "{") end = matchBrace(s.text, valueAt, 5_000) + 1;
        else {
          const semi = s.text.indexOf(";", valueAt);
          const nl = s.text.indexOf("\n", valueAt);
          end = [semi === -1 ? Infinity : semi + 1, nl === -1 ? Infinity : nl, s.text.length].reduce((a, b) => Math.min(a, b));
        }
        if (end <= 0) end = Math.min(s.text.length, valueAt + 300);
        const source = s.text.slice(hit, end);
        found.push({ name, where: s.src, kind: "var", source });
        next.push(...referencedNames(source.slice(source.indexOf("=") + 1)));
        break;
      }
    }
    queue = next;
  }
  return found;
}

/** 從整份 script 裡挑出會送資料的程式行（找不到處理函式時的備案），每個檔最多 max 行 */
export function sendLines(text, max = 15) {
  const lines = [];
  for (const line of String(text || "").split("\n")) {
    if (lines.length >= max) break;
    if (SEND_PATTERN.test(line) && line.trim().length <= 400) lines.push(line.trim());
  }
  return lines;
}

/** 原始碼縮成最多 maxLines 行、每行最多 160 字，遮蔽後加上「| 」 */
function sourceLines(source, user, maxLines = 40, maxWidth = 160) {
  const lines = source.split("\n").filter((l) => l.trim());
  const shown = lines.slice(0, maxLines).map((l) => {
    const indent = Math.min(8, l.match(/^\s*/)[0].replace(/\t/g, "  ").length);
    const body = maskDetail(l.trim(), { user });
    return `${" ".repeat(indent)}${body.length > maxWidth ? `${body.slice(0, maxWidth)}…` : body}`;
  });
  if (lines.length > maxLines) shown.push(`…（還有 ${lines.length - maxLines} 行）`);
  return shown;
}

/** 同樣的按鈕／連結合併（資料列裡的每列一個，數字換成 N），回傳 [{ item, count }] */
function groupClickables(list) {
  const groups = new Map();
  for (const c of list) {
    const shape = (s) => String(s || "").replace(/\d+/g, "N");
    const key = c.inDataRow ? `row|${c.tag}|${shape(c.text)}|${shape(c.click)}|${shape(stripUrl(c.href))}` : `${c.tag}|${c.text}|${c.click}|${c.href}|${c.submits}`;
    const g = groups.get(key);
    if (g) g.count++;
    else groups.set(key, { item: c, count: 1 });
  }
  return [...groups.values()];
}

/**
 * 細節輸出（每行已縮排，直接接在 describeFrames 的輸出後面）。
 * @param {Awaited<ReturnType<typeof extractDetail>>} detail
 * @param {{ user?: string, requests?: string[] }} options requests：載入這頁時的網路請求（方法＋路徑）
 */
export function formatDetail(detail, { user, requests = [] } = {}) {
  const m = (s) => maskDetail(s, { user });
  const out = [];
  const pad = "    ";

  out.push(`${pad}── 細節（只讀頁面原始碼，沒有按任何按鈕）──`);
  out.push(`${pad}表單：${detail.forms.length ? "" : "（沒有 <form>）"}`);
  for (const f of detail.forms) {
    const parts = [`#${m(f.ref)}：${f.method}`];
    if (f.enctype) parts.push(`（${f.enctype}）`);
    parts.push(` → ${f.action ? m(stripUrl(f.action)) : "（沒寫 action，送回同一頁）"}`);
    const extra = [
      f.target && `target=${m(f.target)}`,
      f.fileInputs && `含 ${f.fileInputs} 個檔案欄位`,
      `共 ${f.fields} 個欄位`,
      f.onsubmit && `onsubmit：${m(f.onsubmit)}`,
    ].filter(Boolean);
    out.push(`${pad}  - ${parts.join("")}；${extra.join("；")}`);
  }

  out.push(`${pad}檔案欄位：${detail.files.length ? "" : "（沒有）"}`);
  const fileGroups = new Map();
  for (const f of detail.files) {
    // 資料列裡每列一個（reUpload_0、reUpload_1…）：數字換成 N 合併
    const name = f.inDataRow ? f.name.replace(/\d+/g, "N") : f.name;
    const key = `${name}|${f.accept}|${f.multiple}|${f.form}|${f.inDataRow}`;
    fileGroups.set(key, { f, name, count: (fileGroups.get(key)?.count || 0) + 1 });
  }
  for (const { f, name, count } of fileGroups.values()) {
    const bits = [
      name && `name=${m(name)}`,
      f.id && !f.inDataRow && `id=${m(f.id)}`,
      `accept=${f.accept ? m(f.accept) : "（不限）"}`,
      f.multiple ? "可多選" : "一次一個檔",
      f.form && `在表單 #${m(f.form)}`,
      !f.visible && "看不到（可能由按鈕觸發）",
      f.visible && f.transparent && "透明（可能疊在畫面上的按鈕上面）",
      f.disabled && "停用",
      f.inDataRow && `資料列裡，共 ${count} 個`,
      f.onchange && `onchange：${m(f.onchange)}`,
    ].filter(Boolean);
    out.push(`${pad}  - ${bits.join("；")}`);
  }

  out.push(`${pad}可點的東西（只列出來，沒有按）：`);
  const groups = groupClickables(detail.clickables);
  if (!groups.length) out.push(`${pad}  （沒有）`);
  for (const { item: c, count } of groups.slice(0, 40)) {
    const kind =
      c.tag === "a" ? "連結" : c.tag === "button" || ["button", "submit", "image", "reset"].includes(c.type) ? "按鈕" : c.type ? `${c.tag}[${c.type}]` : c.tag;
    const bits = [];
    if (c.submits) bits.push(`送出表單 #${m(c.submits)}`);
    if (c.click) bits.push(`點擊：${m(c.click)}`);
    if (c.href) bits.push(`→ ${m(stripUrl(c.href))}`);
    const flags = [c.inDataRow && `資料列裡，共 ${count} 個`, !c.inDataRow && count > 1 && `×${count}`, !c.visible && "看不到", c.disabled && "停用"]
      .filter(Boolean)
      .join("、");
    out.push(`${pad}  - ${kind}「${m(c.text) || "（沒有文字）"}」${flags ? `（${flags}）` : ""}${bits.length ? `：${bits.join("；")}` : ""}`);
  }
  if (groups.length > 40) out.push(`${pad}  …（還有 ${groups.length - 40} 種）`);

  const handlers = traceHandlers(detail);
  out.push(`${pad}按鈕背後的函式（從 script 原始碼找到的）：${handlers.length ? "" : "（找不到）"}`);
  for (const h of handlers) {
    out.push(`${pad}  ▸ ${h.name}()（在 ${m(h.where)}）`);
    for (const line of sourceLines(h.source, user, 60)) out.push(`${pad}    | ${line}`);
  }

  const urls = new Set(detail.htmlActions.map((u) => stripUrl(u)).filter((u) => u && u !== ".action"));
  for (const s of detail.scripts) for (const u of actionUrls(s.text)) urls.add(u);
  out.push(`${pad}頁面和 script 裡出現的 .action 網址：${urls.size ? "" : "（沒有）"}`);
  for (const u of [...urls].sort()) out.push(`${pad}  - ${m(u)}`);

  // 頁面內 script 裡其他會送資料的函式：按鈕在查詢結果才出現（例如每列的「上傳附件」）時，
  // 按鈕還沒在畫面上也先把程式列出來，不用按查詢就知道會送去哪裡
  const others = pageSendFunctions(detail, new Set(handlers.map((h) => h.name)));
  if (others.length) {
    out.push(`${pad}頁面內其他會送資料的函式（按鈕可能要查詢後才出現，這裡先列程式）：`);
    for (const h of others) {
      out.push(`${pad}  ▸ ${h.name}()（在 ${m(h.where)}）`);
      // 送資料的函式整段列出來（送去哪個網址、帶哪些參數常在最後面）
      for (const line of sourceLines(h.source, user, 150, 400)) out.push(`${pad}    | ${line}`);
    }

    // 送資料的函式用到的網址變數、回呼物件、計時器呼叫的函式（例如上傳進度查詢）
    const extras = globalsUsed(
      detail,
      others.map((h) => h.source),
      { skip: new Set([...handlers, ...others].map((h) => h.name)) },
    );
    if (extras.length) {
      out.push(`${pad}這些函式用到的變數和回呼（網址、上傳完成後做什麼）：`);
      for (const x of extras) {
        out.push(`${pad}  ▸ ${x.kind === "var" ? `變數 ${x.name}` : `${x.name}()`}（在 ${m(x.where)}）`);
        for (const line of sourceLines(x.source, user, 60, 400)) out.push(`${pad}    | ${line}`);
      }
    }

    // 這些函式是誰呼叫的：沒有按鈕直接呼叫的（例如選檔後由計時器上傳），要往上追才知道怎麼觸發
    const printed = new Set([...handlers, ...others].map((h) => h.name));
    const { calls, functions } = findCallers(detail, others.map((h) => h.name));
    const shown = calls.filter((c) => c.sites.length);
    if (shown.length) {
      out.push(`${pad}誰會呼叫這些送資料的函式（找出怎麼觸發）：`);
      for (const c of shown) {
        out.push(`${pad}  ▸ ${c.target}() 被呼叫的地方：`);
        for (const site of c.sites) {
          if (site.caller) out.push(`${pad}    - 函式 ${site.caller}()（在 ${m(site.where)}）`);
          else out.push(`${pad}    - ${m(site.where)}：${m(site.line).slice(0, 160)}`);
        }
      }
      for (const f of functions.filter((x) => !printed.has(x.name))) {
        out.push(`${pad}  ▸ ${f.name}()（在 ${m(f.where)}）`);
        for (const line of sourceLines(f.source, user, 60)) out.push(`${pad}    | ${line}`);
      }
    }
  }

  // 處理函式沒找到的話，列出 script 裡會送資料的程式行，至少知道送去哪裡
  const handled = new Set([...handlers, ...others].map((h) => h.where));
  const fallback = detail.scripts
    .filter((s) => s.text && !handled.has(s.src))
    .map((s) => ({ src: s.src, lines: sendLines(s.text) }))
    .filter((s) => s.lines.length);
  if (fallback.length) {
    out.push(`${pad}其他 script 裡會送資料的程式行：`);
    for (const s of fallback.slice(0, 8)) {
      out.push(`${pad}  ▸ ${m(s.src)}`);
      for (const line of s.lines) out.push(`${pad}    | ${m(line).slice(0, 160)}`);
    }
  }

  const external = detail.scripts.filter((s) => !s.inline);
  if (external.length) {
    out.push(`${pad}外部 script：${external.map((s) => `${m(s.src)}${s.note ? `（${s.note}）` : ""}`).join("、")}`);
  }

  out.push(`${pad}說明文字：${detail.hints.length ? "" : "（沒有）"}`);
  for (const h of detail.hints) out.push(`${pad}  - ${m(h)}`);

  const dataRows = detail.dataRows || [];
  if (dataRows.length) out.push(`${pad}有表頭的表格：資料列 ${dataRows.join("、")} 列（只數列數，不讀內容）`);
  if (detail.notices?.length) out.push(`${pad}頁面提示：${detail.notices.map((t) => m(t)).join(" / ")}`);
  if (detail.prefilledDates?.length) {
    out.push(`${pad}欄位裡的預設日期：${detail.prefilledDates.map((d) => `${m(d.name) || "（沒有名稱）"} = ${d.value}`).join("、")}`);
  }
  // 大小限制是設定值不是資料，不套 8 位數遮蔽。單位要看上傳程式的註解（bytes 或 KB 都有）
  for (const l of detail.sizeLimits || []) {
    out.push(`${pad}上傳大小限制欄位：${m(l.name)} = ${l.value}（單位看上傳程式的註解，KB 或 bytes）`);
  }
  if (detail.onload) out.push(`${pad}頁面載入時執行（body onload）：${m(detail.onload)}`);

  out.push(`${pad}載入這頁時的網路請求（頁面、AJAX；不含圖片和 CSS）：${requests.length ? "" : "（沒有）"}`);
  for (const r of [...new Set(requests)].slice(0, 30)) out.push(`${pad}  - ${m(r)}`);
  return out;
}
