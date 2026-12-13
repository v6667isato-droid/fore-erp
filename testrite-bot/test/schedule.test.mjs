// 第 8 步：排程（systemd timer）的設定檔和失敗通知。執行：npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  EXIT_ALREADY_NOTIFIED,
  EXIT_GUARD_BLOCKED,
  EXIT_LOCK_TIMEOUT,
  TEST_UNIT,
  scheduledFailureMessage,
} from "../lib/schedule.mjs";
import { startMockErp } from "./mock-erp.mjs";

const BOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const INSTALL = path.join(BOT_DIR, "deploy", "install-schedule.sh");

test("失敗通知：程式自己推過的（結束碼 3）不重複推", () => {
  assert.equal(scheduledFailureMessage({ unit: "testrite-daily", result: "exit-code", exitStatus: String(EXIT_ALREADY_NOTIFIED) }), null);
});

test("失敗通知：依結束原因寫出看得懂的訊息，附上看紀錄的指令", () => {
  const msg = (unit, result, exitStatus) => scheduledFailureMessage({ unit, result, exitStatus });

  const guard = msg("testrite-daily", "exit-code", String(EXIT_GUARD_BLOCKED));
  assert.match(guard, /^❌ 特力每日檢查沒有跑完\n唯讀保護擋下了送往特力的請求/);
  assert.match(guard, /\n看紀錄：journalctl -u testrite-daily -n 200 --no-pager$/);

  assert.match(msg("testrite-monthly", "exit-code", String(EXIT_LOCK_TIMEOUT)), /^❌ 特力月結沒有跑完\n等了 30 分鐘，另一個特力排程還沒跑完/);
  assert.match(msg("testrite-monthly", "exit-code", "1"), /程式沒有正常結束（結束碼 1），也沒推出失敗原因/);
  assert.match(msg("testrite-daily", "timeout", "TERM"), /跑太久，超過時間上限，被系統停掉/);
  assert.match(msg("testrite-daily", "oom-kill", "KILL"), /記憶體不夠/);
  assert.match(msg("testrite-daily", "signal", "KILL"), /程式被中止（KILL）/);
  assert.match(msg("testrite-daily", "start-limit-hit", ""), /排程沒有正常結束（start-limit-hit）/);
  // 不認得的排程名稱照原樣顯示
  assert.match(msg("testrite-other", "timeout", "TERM"), /^❌ testrite-other沒有跑完/);
  assert.equal(msg(TEST_UNIT), "🔔 測試：特力排程的失敗通知送得出來（這則可以忽略）");
});

function runNode(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: BOT_DIR, env: { ...process.env, ...env } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

test("scheduled-failure.mjs：照 systemd 給的原因推 Telegram；推過的不重複；送不出去時結束碼 1、不印 token", async () => {
  const erp = await startMockErp({ tables: {} });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "testrite-schedule-"));
  const envFile = path.join(tmp, ".env");
  fs.writeFileSync(envFile, `TELEGRAM_BOT_TOKEN=${erp.token}\nTELEGRAM_CHAT_ID=555\n`, { mode: 0o600 });
  const run = (unit, monitor) =>
    runNode(["scheduled-failure.mjs", unit], {
      TESTRITE_ENV_FILE: envFile,
      TELEGRAM_API_BASE: erp.url,
      MONITOR_SERVICE_RESULT: "",
      MONITOR_EXIT_STATUS: "",
      ...monitor,
    });
  try {
    const timeout = await run("testrite-daily", { MONITOR_SERVICE_RESULT: "timeout", MONITOR_EXIT_STATUS: "TERM" });
    assert.equal(timeout.status, 0, timeout.stderr);
    assert.equal(erp.telegram.messages.length, 1);
    assert.equal(erp.telegram.messages[0].chat_id, "555");
    assert.match(erp.telegram.messages[0].text, /^❌ 特力每日檢查沒有跑完\n跑太久/);

    const notified = await run("testrite-monthly", { MONITOR_SERVICE_RESULT: "exit-code", MONITOR_EXIT_STATUS: "3" });
    assert.equal(notified.status, 0, notified.stderr);
    assert.match(notified.stdout, /不重複推/);
    assert.equal(erp.telegram.messages.length, 1);

    erp.telegram.fail = true;
    const failed = await run("testrite-monthly", { MONITOR_SERVICE_RESULT: "exit-code", MONITOR_EXIT_STATUS: "1" });
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /失敗通知送不出去/);
    assert.ok(!`${failed.stdout}${failed.stderr}`.includes(erp.token), "不能印出 bot token");
  } finally {
    await erp.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("install-schedule.sh --print：每天 08:00、每月 5 日 09:00（台北），佔位字都換掉，指到存在的程式", () => {
  const result = spawnSync("bash", [INSTALL, "--print"], {
    env: { ...process.env, NODE_BIN: process.execPath, RUN_USER: "tester" },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  const out = result.stdout;
  assert.doesNotMatch(out, /@(RUN_USER|BOT_DIR|NODE)@/);
  for (const unit of ["testrite-daily.service", "testrite-daily.timer", "testrite-monthly.service", "testrite-monthly.timer", "testrite-failure@.service"]) {
    assert.ok(out.includes(`# ===== /etc/systemd/system/${unit} =====`), `少了 ${unit}`);
  }
  assert.match(out, /^OnCalendar=\*-\*-\* 08:00:00 Asia\/Taipei$/m);
  assert.match(out, /^OnCalendar=\*-\*-05 09:00:00 Asia\/Taipei$/m);
  assert.equal(out.match(/^Persistent=true$/gm).length, 2);
  assert.equal(out.match(/^User=tester$/gm).length, 3);
  assert.equal(out.match(new RegExp(`^WorkingDirectory=${BOT_DIR.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "gm")).length, 3);
  assert.equal(out.match(/^OnFailure=testrite-failure@%N\.service$/gm).length, 2);
  // 兩個排程共用同一把鎖，不會同時登入特力
  const lock = `/usr/bin/flock --wait 1800 --conflict-exit-code ${EXIT_LOCK_TIMEOUT} /run/lock/testrite-bot.lock ${process.execPath}`;
  assert.ok(out.includes(`ExecStart=${lock} daily-check.mjs`));
  assert.ok(out.includes(`ExecStart=${lock} monthly.mjs`));
  assert.ok(out.includes(`ExecStart=${process.execPath} scheduled-failure.mjs %i`));
  for (const script of ["daily-check.mjs", "monthly.mjs", "scheduled-failure.mjs"]) {
    assert.ok(fs.existsSync(path.join(BOT_DIR, script)), `排程指到的 ${script} 不存在`);
  }
});

test("install-schedule.sh：不認得的參數直接結束", () => {
  const result = spawnSync("bash", [INSTALL, "--nope"], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /不認得的參數/);
});
