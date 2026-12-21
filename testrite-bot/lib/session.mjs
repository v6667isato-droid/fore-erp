// 特力後台共用登入模組。之後的爬蟲、開發票、同步訂單、上傳簽收單都從這裡登入。
//
// 登入流程：tppweb/ → 轉到 Keycloak（authgtw03…/realms/partner）→ 填帳號＋TOTP → 回到入口網站。
// 安全規則：不印出 OTP、cookie、token；登入最多試 2 次，避免帳號被鎖。
import { chromium } from "playwright";
import { freshOtp, waitForNextOtpWindow } from "./totp.mjs";
import { redactText, stripUrl } from "./redact.mjs";
import { installReadOnlyGuard } from "./guard.mjs";

/** 登入完成的判斷：入口網站的選單出現「財務管理」 */
export const PORTAL_READY_TEXT = "財務管理";

export class LoginError extends Error {
  constructor(message) {
    super(message);
    this.name = "LoginError";
  }
}

/** 入口網站內頁的網址，例如 portalUrl(cfg, "InvPoStatusQuery.action") */
export function portalUrl({ baseUrl }, action) {
  return `${baseUrl}/tppweb/#/portal/tlwhome/${action}`;
}

async function isPortalReady(page, timeout) {
  try {
    await page.getByText(PORTAL_READY_TEXT, { exact: true }).first().waitFor({ state: "visible", timeout });
  } catch {
    return false;
  }
  // 選單出現後，入口網站還會在背景登入舊系統（POST /TLW/KeyClockLogin.action）。
  // 等網路安靜下來再繼續，太早開舊系統頁面會拿不到 session。最多等 20 秒（有輪詢的話不會完全安靜）。
  await page.waitForLoadState("networkidle", { timeout: 20_000 }).catch(() => {});
  return true;
}

/** Keycloak 登入失敗時頁面上的訊息（只取文字，經過遮蔽） */
async function readLoginError(page, user) {
  try {
    const texts = await page
      .locator('#input-error, .kc-feedback-text, [class*="alert"], [class*="error"]')
      .allInnerTexts();
    const message = [...new Set(texts.map((t) => redactText(t, { user })).filter(Boolean))].join(" / ");
    return message.slice(0, 200);
  } catch {
    return "";
  }
}

/**
 * 在已開好的 page 上登入。已經是登入狀態就直接返回。
 * @param {import('playwright').Page} page
 * @param {{ user: string, secret: string, baseUrl: string }} config
 */
export async function login(page, config, { maxAttempts = 2, readyTimeout = 30_000 } = {}) {
  const { user, secret, baseUrl } = config;
  let lastMessage = "";
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    await page.goto(`${baseUrl}/tppweb/`, { waitUntil: "networkidle", timeout: 60_000 });
    if (await isPortalReady(page, 3_000)) return;

    const password = page.locator('input[type="password"]').first();
    try {
      await password.waitFor({ state: "visible", timeout: 30_000 });
    } catch {
      throw new LoginError(`找不到登入頁的密碼欄位，目前停在 ${stripUrl(page.url())}`);
    }
    let username = page.locator("#username");
    if (!(await username.count())) username = page.locator('input[type="text"]:visible').first();

    try {
      await username.fill(user);
      await password.fill(await freshOtp(secret));
      // 按 Enter 送出，不管登入鈕是 <button> 還是 <input type="submit"> 都適用
      await password.press("Enter");
    } catch {
      // 不把原始錯誤往外丟，避免錯誤訊息帶出欄位內容
      throw new LoginError("填寫登入表單失敗（登入頁的欄位可能改版了）");
    }

    if (await isPortalReady(page, readyTimeout)) return;

    lastMessage = await readLoginError(page, user);
    // 同一組 OTP 通常不能重用，等下一組再試
    if (attempt < maxAttempts) await waitForNextOtpWindow();
  }
  throw new LoginError(
    `登入特力後台失敗${lastMessage ? `：${lastMessage}` : ""}（已試 ${maxAttempts} 次，為避免帳號被鎖不再重試）`,
  );
}

/**
 * 開瀏覽器並登入，回傳 { browser, context, page, guard }。用完要自己 browser.close()；
 * 一般情況請用 withTestriteSession，會自動關閉。
 * - allowPosts：這個工作額外允許的非 GET 路徑（RegExp，比對 pathname）。其餘一律被唯讀保護擋下，
 *   記在 guard.violations。
 * - denyRules：放行的請求裡，路徑和送出內容符合的照樣擋下（[{ path, body }]，例如報表頁擋「刪除」）。
 * - checks：放行的請求裡，路徑符合的再交給 check({ method, url, body }) 判斷，回傳原因就擋下（見 guard.mjs）。
 * - inspect：放行的請求裡，由 Playwright 代送、回應先給 inspect 看過的（見 guard.mjs）。
 * - setupContext(context)：登入前呼叫，可用來掛網路監聽。
 */
export async function openTestriteSession(config, { headless = true, setupContext, allowPosts = [], denyRules = [], checks = [], inspect = [] } = {}) {
  const browser = await chromium.launch({
    headless,
    // 只有本機測試會設定：指向已安裝好的 Chromium
    executablePath: process.env.CHROMIUM_EXECUTABLE || undefined,
  });
  try {
    const context = await browser.newContext({
      locale: "zh-TW",
      timezoneId: "Asia/Taipei",
      acceptDownloads: true,
      viewport: { width: 1440, height: 900 },
    });
    const guard = await installReadOnlyGuard(context, allowPosts, { denyRules, checks, inspect });
    // 讓呼叫端在登入前掛上監聽（例如記錄網路請求）
    if (setupContext) await setupContext(context);
    const page = await context.newPage();
    await login(page, config);
    return { browser, context, page, guard };
  } catch (error) {
    await browser.close();
    throw error;
  }
}

/** 登入後執行 fn({ browser, context, page, guard })，結束（含出錯）一定關閉瀏覽器 */
export async function withTestriteSession(config, fn, options) {
  const session = await openTestriteSession(config, options);
  try {
    return await fn(session);
  } finally {
    await session.browser.close();
  }
}
