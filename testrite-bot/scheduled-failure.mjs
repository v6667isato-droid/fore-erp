#!/usr/bin/env node
// 第 8 步：systemd 排程沒跑完時推 Telegram。由 testrite-failure@<排程>.service 呼叫，參數是排程名稱。
//
// 每日檢查、月結自己抓得到的錯誤已經推過了（結束碼 3），這裡補的是它們推不出來的情況：
// 跑太久被停掉、記憶體不足、唯讀保護擋下請求、程式在 Telegram 設定好之前就失敗等。
//
// 手動測試（會真的推一則「測試」訊息）：bash deploy/install-schedule.sh --test-notify
import { pathToFileURL } from "node:url";
import { getTelegramConfig, loadEnvFile } from "./lib/env.mjs";
import { createTelegram } from "./lib/telegram.mjs";
import { redactText } from "./lib/redact.mjs";
import { scheduledFailureMessage } from "./lib/schedule.mjs";

async function main() {
  const unit = (process.argv[2] || process.env.MONITOR_UNIT || "").replace(/\.service$/, "");
  const message = scheduledFailureMessage({
    unit,
    result: process.env.MONITOR_SERVICE_RESULT,
    exitStatus: process.env.MONITOR_EXIT_STATUS,
  });
  if (!message) {
    console.log("程式自己已經推過失敗通知，不重複推");
    return;
  }
  console.log(message);
  const config = getTelegramConfig(loadEnvFile());
  if (!config) {
    console.error("⚠️ .env 沒有設定 Telegram，失敗通知送不出去");
    process.exitCode = 1;
    return;
  }
  await createTelegram(config).send(message);
  console.log("已推播 ✅");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`❌ 失敗通知送不出去：${redactText(error.message.split("\n")[0])}`);
    process.exit(1);
  });
}
