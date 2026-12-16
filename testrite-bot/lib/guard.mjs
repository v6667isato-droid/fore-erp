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
 * @param {{ denyRules?: Array<{ path: RegExp, body: RegExp }> }} options
 *   denyRules：放行的請求裡，路徑符合 path、送出內容符合 body 的照樣擋下（例如報表頁擋「刪除」）
 * @returns {Promise<{ violations: string[], allowed: Map<string, string[]> }>}
 *   allowed：放行的非登入 POST（路徑 → 送出的欄位名稱）
 */
export async function installReadOnlyGuard(context, allowPosts = [], { denyRules = [] } = {}) {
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
        const key = `${method} ${stripUrl(request.url())}`;
        const names = postFieldNames(request.postData());
        guard.allowed.set(key, [...new Set([...(guard.allowed.get(key) || []), ...names])]);
      }
      return route.continue();
    }
    if (verdict === "block") guard.violations.push(`${request.method()} ${stripUrl(request.url())}`);
    return route.abort("blockedbyclient");
  });
  return guard;
}
