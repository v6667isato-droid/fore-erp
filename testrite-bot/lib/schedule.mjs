// 第 8 步：systemd 排程的結束碼約定，和排程沒跑完時要推的 Telegram 訊息。
//
// 排程（deploy/systemd/）失敗時，systemd 會啟動 testrite-failure@<排程>.service，
// 並用 MONITOR_SERVICE_RESULT／MONITOR_EXIT_STATUS 告訴我們結束原因。
// 每日檢查、月結自己抓到錯誤時已經推過「❌ … 失敗」，會用結束碼 3 結束，這裡就不重複推。

/** 唯讀保護擋下了送往特力的請求（結果照算，但一定要有人看） */
export const EXIT_GUARD_BLOCKED = 2;
/** 程式自己已經推過失敗通知 */
export const EXIT_ALREADY_NOTIFIED = 3;
/** flock 等不到另一個特力排程跑完（deploy/systemd 的 --conflict-exit-code） */
export const EXIT_LOCK_TIMEOUT = 75;

/** 測試失敗通知用的排程名稱（install-schedule.sh --test-notify） */
export const TEST_UNIT = "testrite-failtest";

export const JOB_LABEL = {
  "testrite-daily": "特力每日檢查",
  "testrite-monthly": "特力月結",
};

/**
 * 排程沒跑完時要推的訊息；不用推（程式自己推過了）回傳 null。
 * @param {{ unit: string, result?: string, exitStatus?: string }} info unit 是排程名稱（不含 .service）
 */
export function scheduledFailureMessage({ unit, result, exitStatus }) {
  if (unit === TEST_UNIT) return "🔔 測試：特力排程的失敗通知送得出來（這則可以忽略）";
  const status = String(exitStatus ?? "");
  const code = /^\d+$/.test(status) ? Number(status) : null;
  if (result === "exit-code" && code === EXIT_ALREADY_NOTIFIED) return null;

  let reason;
  if (result === "exit-code") {
    if (code === EXIT_GUARD_BLOCKED) reason = "唯讀保護擋下了送往特力的請求。結果有算完，但要確認程式沒有想寫入特力。";
    else if (code === EXIT_LOCK_TIMEOUT) reason = "等了 30 分鐘，另一個特力排程還沒跑完，這次沒有執行。";
    else reason = `程式沒有正常結束（結束碼 ${status || "不明"}），也沒推出失敗原因。`;
  } else if (result === "timeout") {
    reason = "跑太久，超過時間上限，被系統停掉。";
  } else if (result === "oom-kill") {
    reason = "記憶體不夠，被系統停掉。";
  } else if (result === "signal" || result === "core-dump") {
    reason = `程式被中止（${status || result}）。`;
  } else {
    reason = `排程沒有正常結束（${result || "原因不明"}）。`;
  }
  const label = JOB_LABEL[unit] ?? (unit || "特力排程");
  const logUnit = unit || "testrite-*";
  return `❌ ${label}沒有跑完\n${reason}\n看紀錄：journalctl -u ${logUnit} -n 200 --no-pager`;
}
