# testrite-bot：特力（HOLA）後台自動化

在 Google Cloud 主機 **fore-bot** 上執行，登入特力 B2B 後台（tpp.testritegroup.com），
做每日異常檢查和每月 5 日對帳，結果寫回 fore-erp 的 Supabase。

這個資料夾是獨立的 Node 專案（ESM `.mjs`），不參與 ERP 的 Next.js 建置。

## 規則

- **只讀不寫：** 這個模組絕不能對特力後台做任何寫入。不按送出、申請、修改發票之類的按鈕。
- **金鑰只在主機上：** `TLW_TOTP_SECRET` 等同登入權限，只放在 fore-bot 的 `testrite-bot/.env`
  （權限 600，已被 .gitignore 排除）。不貼到聊天、LINE 或雲端文件。
- **log 不印機密：** 不印 OTP、密碼、cookie、token。偵察輸出會遮掉帳號、金額和網址參數。
- **登入最多試 2 次：** 失敗就停，避免帳號被鎖。

## 檔案

| 檔案 | 用途 |
|---|---|
| `lib/session.mjs` | 共用登入模組：`withTestriteSession(config, fn)`、`portalUrl(config, action)` |
| `lib/totp.mjs` | TOTP 產生（快過期會等下一組） |
| `lib/env.mjs` | 讀 `.env`、組設定 |
| `lib/redact.mjs` | 輸出遮蔽：帳號、金額、token、網址參數 |
| `recon.mjs` | 第 1 步：選單偵察（`npm run recon`） |
| `test/` | 單元測試＋模擬特力站的整合測試（`npm test`） |

## 在 fore-bot 主機上安裝（第一次）

以下都在 Google Cloud 主控台的 SSH 視窗裡執行。

**1. 產生部署金鑰（只能讀這個 repo）**
```bash
ssh-keygen -t ed25519 -N "" -C fore-bot -f ~/.ssh/fore_erp_deploy && cat ~/.ssh/fore_erp_deploy.pub
```
把印出來的那一行（`ssh-ed25519 …` 開頭，是公開金鑰，可以分享）加到 GitHub：
repo → Settings → Deploy keys → Add deploy key，標題填 `fore-bot`，**不要**勾 Allow write access。

**2. 設定 SSH 並下載程式**
```bash
printf 'Host github-fore-erp\n  HostName github.com\n  User git\n  IdentityFile ~/.ssh/fore_erp_deploy\n  IdentitiesOnly yes\n  StrictHostKeyChecking accept-new\n' >> ~/.ssh/config && chmod 600 ~/.ssh/config
```
```bash
git clone -b claude/upbeat-allen-qvzdrf git@github-fore-erp:v6667isato-droid/fore-erp.git ~/fore-erp
```
（開發完成、合併到 main 之後，改用 `git checkout main`。）

**3. 安裝套件和瀏覽器**
```bash
cd ~/fore-erp/testrite-bot && npm ci && npx playwright install chromium
```

**4. 搬移設定檔**（之前測試用的 `~/fore-bot/.env`）
```bash
mv ~/fore-bot/.env ~/fore-erp/testrite-bot/.env && chmod 600 ~/fore-erp/testrite-bot/.env
```
沒有舊檔的話，照 `env.example` 建立 `.env`。

## 更新程式

```bash
cd ~/fore-erp && git pull && cd testrite-bot && npm ci
```

## 指令

| 指令 | 說明 |
|---|---|
| `npm run recon` | 登入後列出「財務管理」選單和對帳相關頁面的欄位，只有文字，結果也存到 `output/` |
| `npm test` | 跑測試（整合測試用本機模擬站，不會連到特力） |
