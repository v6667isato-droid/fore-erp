// 唯讀保護：攔下所有送往特力的非 GET 請求，只放行白名單（登入，加上這個工作需要的查詢）。
// 被擋下的請求會記在 violations，工作結束後由呼叫端回報。這是「不准寫入特力」的最後一道防線。
import { stripUrl } from "./redact.mjs";

/** 登入流程一定會用到的 POST（Keycloak 驗證、換 token、舊系統建立 session） */
export const LOGIN_POST_RULES = [
  /\/auth\/realms\/partner\/login-actions\/authenticate$/,
  /\/auth\/realms\/partner\/protocol\/openid-connect\/token$/,
  /\/TLW\/KeyClockLogin\.action$/,
];

/** 追蹤碼：任何方法都直接擋掉，不算違規 */
const TRACKING_HOSTS = /(^|\.)(google-analytics\.com|analytics\.google\.com|googletagmanager\.com|doubleclick\.net)$/;

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** 純判斷：這個請求要放行（allow）、默默擋掉（drop）還是當成違規擋下（block） */
export function decide(method, rawUrl, rules) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return "allow"; // data:、blob: 之類不會送到伺服器
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return "allow";
  if (TRACKING_HOSTS.test(url.hostname)) return "drop";
  if (SAFE_METHODS.has(method.toUpperCase())) return "allow";
  return rules.some((rule) => rule.test(url.pathname)) ? "allow" : "block";
}

/** 表單送出的欄位名稱（只要名稱，不要值），方便確認查詢到底送了什麼 */
export function postFieldNames(body) {
  if (!body || body.length > 100_000) return [];
  try {
    // Struts 的送出鈕名稱會帶冒號（例如 method:query），也要列出來才分得出按了哪個鈕
    return [...new Set(new URLSearchParams(body).keys())].filter((k) => /^[\w.:\-[\]]{1,60}$/.test(k));
  } catch {
    return [];
  }
}

/** 表單內容解碼成文字（看欄位名稱和值），解不開就用原文 */
export function decodeBody(body) {
  if (!body) return "";
  try {
    return decodeURIComponent(body.replace(/\+/g, " "));
  } catch {
    return body;
  }
}

/**
 * 在 BrowserContext 上掛唯讀保護。
 * @param {import('playwright').BrowserContext} context
 * @param {RegExp[]} allowPosts 這個工作額外允許的路徑（比對 pathname）
 * @param {{ denyRules?: Array<{ path: RegExp, body: RegExp }>, checks?: Array<{ path: RegExp, check: Function }> }} options
 *   denyRules：放行的請求裡，路徑符合 path、送出內容符合 body 的照樣擋下（例如報表頁擋「刪除」）
 *   checks：放行的請求裡，路徑符合 path 的再交給 check({ method, url, body }) 判斷；
 *     回傳字串（擋下的原因）就擋下，回傳 null 才放行。url 是 URL 物件，body 是原始送出內容（可能是 null）。
 *     上傳簽收單用這個確認「只送到現在要上傳的那一列、那一張 PO」。
 *   inspect：放行的請求裡（已經通過上面的檢查），路徑符合 path、when(request) 回傳 true 的，改由 Playwright
 *     代送（route.fetch），把回應交給 inspect({ request, url, status, headers, body }) 看過再原封不動交給頁面。
 *     用來拿到瀏覽器自己會吃掉的內容（例如新視窗裡的 PDF 會被內建檢視器接走，頁面拿不到原始檔）。
 * @returns {Promise<{ violations: string[], allowed: Map<string, string[]> }>}
 *   allowed：放行的非登入 POST（路徑 → 送出的欄位名稱）
 */
/** 代送後交還頁面時不帶的標頭：內容已經解壓縮、長度會重算；cookie 代送時已經存進瀏覽器 */
const DROP_ON_FULFILL = new Set(["content-encoding", "content-length", "transfer-encoding", "set-cookie"]);

/** 由 Playwright 代送這個請求，回應交給 rule.inspect 看過，再交還頁面 */
async function fetchAndInspect(route, rule) {
  let response;
  try {
    response = await route.fetch();
  } catch {
    // 不重送（可能已經送出），直接當成連線失敗
    return route.abort("failed").catch(() => {});
  }
  const body = await response.body().catch(() => Buffer.alloc(0));
  try {
    rule.inspect({ request: route.request(), url: new URL(route.request().url()), status: response.status(), headers: response.headers(), body });
  } catch {
    // 檢查的程式出錯不影響頁面
  }
  const headers = {};
  for (const { name, value } of response.headersArray()) {
    const key = name.toLowerCase();
    if (DROP_ON_FULFILL.has(key)) continue;
    headers[key] = key in headers ? `${headers[key]}, ${value}` : value;
  }
  // 新視窗可能已經關掉了，交不回去就算了
  return route.fulfill({ status: response.status(), headers, body }).catch(() => {});
}

export async function installReadOnlyGuard(context, allowPosts = [], { denyRules = [], checks = [], inspect = [] } = {}) {
  const rules = [...LOGIN_POST_RULES, ...allowPosts];
  const guard = { violations: [], allowed: new Map() };
  await context.route("**/*", async (route) => {
    const request = route.request();
    const verdict = decide(request.method(), request.url(), rules);
    if (verdict === "allow") {
      const method = request.method().toUpperCase();
      if (!SAFE_METHODS.has(method) && decide(method, request.url(), LOGIN_POST_RULES) !== "allow") {
        const pathname = new URL(request.url()).pathname;
        const body = decodeBody(request.postData());
        if (denyRules.some((rule) => rule.path.test(pathname) && rule.body.test(body))) {
          guard.violations.push(`${method} ${stripUrl(request.url())}（送出內容像刪除／取消：${postFieldNames(request.postData()).join(", ") || "—"}）`);
          return route.abort("blockedbyclient");
        }
        for (const rule of checks.filter((c) => c.path.test(pathname))) {
          let reason;
          try {
            reason = rule.check({ method, url: new URL(request.url()), body: request.postData() });
          } catch (error) {
            reason = `檢查失敗：${error.message}`;
          }
          if (reason) {
            guard.violations.push(`${method} ${stripUrl(request.url())}（${reason}）`);
            return route.abort("blockedbyclient");
          }
        }
        const key = `${method} ${stripUrl(request.url())}`;
        const names = postFieldNames(request.postData());
        guard.allowed.set(key, [...new Set([...(guard.allowed.get(key) || []), ...names])]);
      }
      if (inspect.length && /^https?:$/.test(new URL(request.url()).protocol)) {
        const pathname = new URL(request.url()).pathname;
        const rule = inspect.find((r) => r.path.test(pathname) && (!r.when || r.when(request)));
        if (rule) return fetchAndInspect(route, rule);
      }
      return route.continue();
    }
    if (verdict === "block") guard.violations.push(`${request.method()} ${stripUrl(request.url())}`);
    return route.abort("blockedbyclient");
  });
  return guard;
}
