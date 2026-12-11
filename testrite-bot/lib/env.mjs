// 讀取 testrite-bot/.env 並組成設定。不依賴 dotenv，避免多一個套件。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeSecret } from "./totp.mjs";

export const BOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const DEFAULT_BASE_URL = "https://tpp.testritegroup.com";

/** 解析 KEY=VALUE 格式；忽略空行和 # 開頭的註解，值的前後引號會被去掉 */
export function parseEnv(text) {
  const out = {};
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const i = line.indexOf("=");
    if (i <= 0) continue;
    const key = line.slice(0, i).trim();
    let value = line.slice(i + 1).trim();
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

/** 讀 .env；權限不是 600 時只警告不中斷，讓排程不會因此整個停掉 */
export function loadEnvFile(file = process.env.TESTRITE_ENV_FILE || path.join(BOT_DIR, ".env")) {
  if (!fs.existsSync(file)) {
    throw new Error(`找不到設定檔 ${file}（請參考 env.example 建立，並 chmod 600）`);
  }
  const mode = fs.statSync(file).mode & 0o777;
  if (mode & 0o077) {
    console.warn(`⚠️ ${file} 的權限是 ${mode.toString(8)}，裡面有登入金鑰，請執行：chmod 600 ${file}`);
  }
  return parseEnv(fs.readFileSync(file, "utf8"));
}

/** 特力後台的登入設定。TESTRITE_BASE_URL 只給測試用（指向本機模擬站） */
export function getTestriteConfig(env = loadEnvFile()) {
  const user = (env.TLW_USER || "").trim();
  const secret = normalizeSecret(env.TLW_TOTP_SECRET);
  if (!user) throw new Error(".env 缺少 TLW_USER");
  if (!secret) throw new Error(".env 缺少 TLW_TOTP_SECRET（自動登入需要 TOTP 金鑰）");
  const baseUrl = (process.env.TESTRITE_BASE_URL || env.TESTRITE_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, "");
  return { user, secret, baseUrl };
}

/** ERP（Supabase）連線設定：service role key 只放在 fore-bot 主機的 .env */
export function getErpConfig(env = loadEnvFile()) {
  const url = (env.SUPABASE_URL || "").trim();
  const key = (env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
  if (!url) throw new Error(".env 缺少 SUPABASE_URL（Supabase 專案網址）");
  if (!key) throw new Error(".env 缺少 SUPABASE_SERVICE_ROLE_KEY（每日檢查要讀寫 ERP）");
  return { url, key };
}

/**
 * Telegram 推播設定。沒設定時回傳 null（每日檢查照跑，只是不推播）。
 * TELEGRAM_CHAT_ID 可以填多個，用逗號分開。TELEGRAM_API_BASE 只給測試用。
 */
export function getTelegramConfig(env = loadEnvFile()) {
  const token = (env.TELEGRAM_BOT_TOKEN || "").trim();
  const chatIds = (env.TELEGRAM_CHAT_ID || "").split(/[,\s]+/).filter(Boolean);
  if (!token && !chatIds.length) return null;
  if (!token) throw new Error(".env 有 TELEGRAM_CHAT_ID，但缺少 TELEGRAM_BOT_TOKEN");
  if (!chatIds.length) throw new Error(".env 有 TELEGRAM_BOT_TOKEN，但缺少 TELEGRAM_CHAT_ID");
  const apiBase = process.env.TELEGRAM_API_BASE || env.TELEGRAM_API_BASE || undefined;
  return { token, chatIds, apiBase };
}
