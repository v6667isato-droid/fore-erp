// Telegram 推播：直接呼叫 Bot API 的 sendMessage。
// bot token 只放在主機的 .env；錯誤訊息和 log 都不能出現 token（網址裡就有 token，所以不印網址）。

export const DEFAULT_TELEGRAM_API = "https://api.telegram.org";

/** Telegram 單則訊息上限是 4096 字，留一點餘裕 */
export const MAX_MESSAGE_LENGTH = 4000;

/** 依行切成多則訊息，每則不超過 max 字；單行太長就硬切 */
export function splitMessage(text, max = MAX_MESSAGE_LENGTH) {
  const parts = [];
  let current = "";
  for (const raw of String(text).split("\n")) {
    let line = raw;
    while (line.length > max) {
      if (current) {
        parts.push(current);
        current = "";
      }
      parts.push(line.slice(0, max));
      line = line.slice(max);
    }
    const next = current ? `${current}\n${line}` : line;
    if (next.length > max) {
      parts.push(current);
      current = line;
    } else {
      current = next;
    }
  }
  if (current) parts.push(current);
  return parts;
}

export class TelegramError extends Error {
  constructor(message) {
    super(message);
    this.name = "TelegramError";
  }
}

/**
 * 建立推播工具。chatIds 可以有多個（例如 Patrick 和會計），每個都會收到。
 * @returns {{ send(text): Promise<number> }} send 回傳送出的訊息則數
 */
export function createTelegram({ token, chatIds, apiBase = DEFAULT_TELEGRAM_API, fetchImpl = fetch }) {
  if (!token || !chatIds?.length) throw new TelegramError("Telegram 沒有設定 bot token 或 chat id");
  const hide = (text) => String(text ?? "").split(token).join("<token>");
  const url = `${apiBase.replace(/\/+$/, "")}/bot${token}/sendMessage`;

  async function sendOne(chatId, text) {
    let res;
    try {
      res = await fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (error) {
      throw new TelegramError(`Telegram 連不上：${hide(error.cause?.code || error.message)}`);
    }
    if (res.ok) return;
    let description = "";
    try {
      description = (await res.json()).description || "";
    } catch {
      // 回應不是 JSON 就只報 HTTP 狀態
    }
    throw new TelegramError(`Telegram 傳送失敗（HTTP ${res.status}）${description ? `：${hide(description)}` : ""}`);
  }

  return {
    async send(text) {
      const parts = splitMessage(text);
      const errors = [];
      for (const chatId of chatIds) {
        try {
          for (const part of parts) await sendOne(chatId, part);
        } catch (error) {
          errors.push(`chat ${chatId}：${error.message}`);
        }
      }
      if (errors.length) throw new TelegramError(errors.join("；"));
      return parts.length * chatIds.length;
    },
  };
}
