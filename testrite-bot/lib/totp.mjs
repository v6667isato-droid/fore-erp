// TOTP 產生器。特力 B2B 廠商登入時，密碼欄位要填 6 位數 OTP。
import { generateSync, createGuardrails } from "otplib";

// otplib 13 預設拒收 16 bytes 以下的金鑰，但常見的 16 字元金鑰只有 10 bytes，所以放寬下限
const guardrails = createGuardrails({ MIN_SECRET_BYTES: 10 });

export const PERIOD_SECONDS = 30;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 驗證 App 顯示的金鑰常有空格、小寫或連字號，整理成標準 Base32 */
export function normalizeSecret(secret) {
  return String(secret ?? "").replace(/[\s=-]/g, "").toUpperCase();
}

/** 目前這組 OTP 還剩幾秒 */
export function secondsLeft(nowMs = Date.now()) {
  return PERIOD_SECONDS - (Math.floor(nowMs / 1000) % PERIOD_SECONDS);
}

/** 產生指定時間（秒）的 OTP；不給時間就用現在 */
export function generateOtp(secret, epochSeconds) {
  const options = { secret: normalizeSecret(secret), guardrails };
  if (epochSeconds !== undefined) options.epoch = epochSeconds;
  return generateSync(options);
}

/** 取一組還夠用的 OTP：剩不到 minSecondsLeft 秒就等下一組，免得送出時已過期 */
export async function freshOtp(secret, { minSecondsLeft = 5, now = Date.now, wait = sleep } = {}) {
  const left = secondsLeft(now());
  if (left < minSecondsLeft) await wait(left * 1000 + 500);
  return generateOtp(secret);
}

/** 等到下一組 OTP。同一組碼通常不能用兩次，登入失敗要重試時用 */
export async function waitForNextOtpWindow({ now = Date.now, wait = sleep } = {}) {
  await wait(secondsLeft(now()) * 1000 + 500);
}
