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
  // 資料列：在有表頭（th）的表格裡、自己沒有 th 的列。這裡的文字是資料，不能當標籤印出來
  const inDataRow = (el) => {
    const tr = el.closest("tr");
    if (!tr || tr.querySelector("th")) return false;
    const table = tr.closest("table");
    return Boolean(table && table.querySelector("th"));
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

  return {
    url: location.pathname,
    forms,
    files,
    clickables,
    scripts,
    htmlActions,
    hints: [...new Set(hints)].slice(0, 20),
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
    const close = matchBrace(text, open);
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
  /\.submit\s*\(|\$\.(?:ajax|post|get)\s*\(|\.ajax(?:Submit|Form)?\s*\(|FormData|XMLHttpRequest|fetch\s*\(|\.action\b|\.upload\b|uploadify|plupload|fileupload|ajaxFileUpload|\.send\s*\(|location\.href\s*=|window\.open\s*\(/i;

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
function sourceLines(source, user, maxLines = 40) {
  const lines = source.split("\n").filter((l) => l.trim());
  const shown = lines.slice(0, maxLines).map((l) => {
    const indent = Math.min(8, l.match(/^\s*/)[0].replace(/\t/g, "  ").length);
    const body = maskDetail(l, { user });
    return `${" ".repeat(indent)}${body.length > 160 ? `${body.slice(0, 160)}…` : body}`;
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
    for (const line of sourceLines(h.source, user)) out.push(`${pad}    | ${line}`);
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
      for (const line of sourceLines(h.source, user)) out.push(`${pad}    | ${line}`);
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

  out.push(`${pad}載入這頁時的網路請求（頁面、AJAX；不含圖片和 CSS）：${requests.length ? "" : "（沒有）"}`);
  for (const r of [...new Set(requests)].slice(0, 30)) out.push(`${pad}  - ${m(r)}`);
  return out;
}
