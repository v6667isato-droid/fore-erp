#!/usr/bin/env bash
# 第 8 步：安裝特力排程（systemd timer）
#   每天 08:00（台北）每日異常檢查；每月 5 日 09:00（台北）月結。
#   排程時間直接寫 Asia/Taipei，主機時區維持 UTC 就好，不用改。
#   沒跑完（逾時、被停掉、唯讀保護擋下請求等）會推 Telegram；程式自己推過失敗通知的不重複推。
#
# 在 fore-bot 上用平常登入的帳號執行（不要加 sudo，需要時腳本自己會用 sudo）：
#   bash deploy/install-schedule.sh                安裝或更新（改了排程檔、node 換了路徑後重跑一次）
#   bash deploy/install-schedule.sh --print        只印出會安裝的設定檔，不安裝
#   bash deploy/install-schedule.sh --test-notify  推一則「測試」Telegram，確認失敗通知送得出去
#   bash deploy/install-schedule.sh --uninstall    移除排程
set -euo pipefail

BOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TEMPLATE_DIR="$BOT_DIR/deploy/systemd"
UNIT_DIR="/etc/systemd/system"
RUN_USER="${RUN_USER:-$(id -un)}"
NODE_BIN="${NODE_BIN:-$(command -v node || true)}"
UNITS=(testrite-daily.service testrite-daily.timer testrite-monthly.service testrite-monthly.timer "testrite-failure@.service")
TIMERS=(testrite-daily.timer testrite-monthly.timer)

die() {
  echo "❌ $*" >&2
  exit 1
}

render() {
  sed -e "s|@BOT_DIR@|$BOT_DIR|g" -e "s|@RUN_USER@|$RUN_USER|g" -e "s|@NODE@|$NODE_BIN|g" "$TEMPLATE_DIR/$1.in"
}

check_node() {
  [ -n "$NODE_BIN" ] && [ -x "$NODE_BIN" ] || die "找不到 node（排程要用絕對路徑，請先安裝 Node.js 22）"
  local major
  major="$("$NODE_BIN" -p 'process.versions.node.split(".")[0]')"
  [ "$major" -ge 22 ] || die "node 版本是 $("$NODE_BIN" -v)，需要 22 以上"
}

check_install() {
  [ "$(id -u)" -ne 0 ] || die "請用平常登入的帳號執行，不要加 sudo（排程會用這個帳號跑）"
  check_node
  [ -f "$BOT_DIR/.env" ] || die "找不到 $BOT_DIR/.env（請參考 env.example 建立）"
  local mode
  mode="$(stat -c %a "$BOT_DIR/.env")"
  [ "$mode" = "600" ] || die "$BOT_DIR/.env 的權限是 $mode，裡面有登入金鑰，請先執行：chmod 600 $BOT_DIR/.env"
  [ -d "$BOT_DIR/node_modules/playwright" ] || die "還沒安裝套件，請先在 $BOT_DIR 執行 npm ci"
  [ -x /usr/bin/flock ] || die "找不到 /usr/bin/flock（sudo apt-get install -y util-linux）"
  command -v systemctl >/dev/null || die "這台主機沒有 systemd"
}

case "${1:-}" in
  --print)
    check_node
    for unit in "${UNITS[@]}"; do
      echo "# ===== $UNIT_DIR/$unit ====="
      render "$unit"
      echo
    done
    ;;

  --uninstall)
    sudo systemctl disable --now "${TIMERS[@]}" 2>/dev/null || true
    for unit in "${UNITS[@]}"; do sudo rm -f "$UNIT_DIR/$unit"; done
    sudo systemctl daemon-reload
    sudo systemctl reset-failed 'testrite-*' 2>/dev/null || true
    echo "已移除特力排程 ✅（output/ 裡的執行結果沒有動）"
    ;;

  --test-notify)
    [ -f "$UNIT_DIR/testrite-failure@.service" ] || die "排程還沒安裝，請先執行 bash deploy/install-schedule.sh"
    echo "推一則測試 Telegram（用排程同一個帳號、同一個 node、同一份 .env）…"
    if sudo systemctl start testrite-failure@testrite-failtest.service; then
      echo "已推播 ✅ 群組應該收到「🔔 測試：特力排程的失敗通知送得出來」"
    else
      journalctl -u testrite-failure@testrite-failtest.service -n 20 --no-pager || true
      die "失敗通知送不出去，看上面的紀錄"
    fi
    ;;

  "")
    check_install
    tmp="$(mktemp -d)"
    trap 'rm -rf "$tmp"' EXIT
    for unit in "${UNITS[@]}"; do render "$unit" >"$tmp/$unit"; done
    if command -v systemd-analyze >/dev/null; then
      systemd-analyze verify "$tmp"/*.service "$tmp"/*.timer || die "排程設定檔有問題，沒有安裝"
    fi
    sudo install -m 0644 -o root -g root "$tmp"/* "$UNIT_DIR"/
    sudo systemctl daemon-reload
    sudo systemctl enable --now "${TIMERS[@]}"
    echo
    echo "已安裝特力排程 ✅（帳號 $RUN_USER，node $NODE_BIN）"
    systemctl list-timers "${TIMERS[@]}" --all --no-pager
    ;;

  *)
    die "不認得的參數：$1（可用 --print、--test-notify、--uninstall）"
    ;;
esac
