# testrite-bot：特力（HOLA）後台自動化

在 Google Cloud 主機 **fore-bot** 上執行，登入特力 B2B 後台（tpp.testritegroup.com），
做每日異常檢查和每月 5 日對帳，結果寫回 fore-erp 的 Supabase。

這個資料夾是獨立的 Node 專案（ESM `.mjs`），不參與 ERP 的 Next.js 建置。

## 規則

- **只讀不寫：** 這個模組絕不能對特力後台做任何寫入。不按送出、申請、修改發票之類的按鈕。
  程式有兩道保護：`clickButton` 拒絕按列印、送出、修改等按鈕；`lib/guard.mjs` 在瀏覽器層攔下所有
  非 GET 請求，只放行登入和該工作需要的查詢，擋下的請求會印在輸出最後（結束碼 2）。
- **金鑰只在主機上：** `TLW_TOTP_SECRET` 等同登入權限，只放在 fore-bot 的 `testrite-bot/.env`
  （權限 600，已被 .gitignore 排除）。不貼到聊天、LINE 或雲端文件。
- **log 不印機密：** 不印 OTP、密碼、cookie、token。偵察輸出會遮掉帳號、金額和網址參數。
- **登入最多試 2 次：** 失敗就停，避免帳號被鎖。
- **報表例外（Patrick 2026/12/12 同意）：** 只有「銀行電匯對帳單」、「應付帳款對帳單」、
  「每週到貨率暨延誤交貨扣款明細表」三頁可以按「列印」、到「我的報表」下載。列印只產生報表，
  不改特力的資料；其他頁面的列印和所有送出類按鈕照樣擋掉。
  「我的報表」的「刪除」勾選框和按鈕程式不碰；就算有請求送出內容像刪除（例如 `delIds`、`method=delete`），
  唯讀保護也會擋下並回報。
- **唯一的寫入例外：上傳簽收單（Patrick 2026/12/20 同意開始做）：** 只有 `upload-receipts.mjs` 會寫入特力，
  而且只在「廠送PO單」把簽收單傳到指定那張 PO 的那一列（`fileUpload.action` 存檔、`doPoProcess.action`「上傳附件」）。
  預設是演練（不寫入）；真的上傳要加 `--upload`，而且總開關 `TESTRITE_UPLOAD_ENABLED=1`。
  `.env` 寫 `TESTRITE_UPLOAD_ENABLED=0` 是緊急停止。「更新日期」、「刪除」、「列印」、PO 連結一律不碰。
- **訂單 PDF：未開啟的單也直接抓（Patrick 2026/12/24 決定，之後只用 ERP 看新單和改過的單）：**
  以前特力上的「未開啟」是 Patrick 他們發現新單和改過的單的方法，所以程式不點還沒開過的單。現在改由
  `order-pdf-sync.mjs` 查「未開啟訂單（含修改之訂單）」清單、點開抓 PDF 放進 ERP，**點開後特力會標成已開啟**。
  只有加 `--fetch` 才點開，一次最多 `--max` 張（預設 3）；唯讀保護只放行正在處理的那一張 PO 的打開 PDF（每張一次）、
  打開後中間網頁送到報表服務（`OnLineReportService.do`、`OnlineReportServlet`，每張最多 3 次）和新視窗叫結果頁重新查一次
  （`XXX!showList.action`），送出內容像列印、更新、刪除的照樣擋。演練（沒有 `--fetch`）連打開 PDF 都不放行。
  第 2 步的 `order-pdf-probe.mjs` 照舊只點 `--open` 指定、已經開過的單。
- **ERP 金鑰也只在主機上：** `SUPABASE_SERVICE_ROLE_KEY`（可以讀寫整個 ERP）和 `TELEGRAM_BOT_TOKEN`
  一樣只放在 fore-bot 的 `.env`，錯誤訊息和 log 都不會印出來。

## 檔案

| 檔案 | 用途 |
|---|---|
| `lib/session.mjs` | 共用登入模組：`withTestriteSession(config, fn)`、`portalUrl(config, action)` |
| `lib/totp.mjs` | TOTP 產生（快過期會等下一組） |
| `lib/env.mjs` | 讀 `.env`、組設定 |
| `lib/redact.mjs` | 輸出遮蔽：帳號、金額、token、網址參數 |
| `lib/guard.mjs` | 唯讀保護：攔下送往特力的非 GET 請求 |
| `lib/legacy.mjs` | 舊系統頁面（iframe 裡的 `/TLW/*.action`）共用工具：開頁面、按按鈕、設日期 |
| `lib/po-status.mjs` | 訂單狀態查詢（InvPoStatusQuery）：查詢、翻頁、解析表格 |
| `lib/daily-check.mjs` | 每日檢查的判斷邏輯：PO 號擷取、異常判斷（A／C／D／E／F）、防重複通知、訊息格式 |
| `lib/erp.mjs` | ERP（Supabase PostgREST）讀寫：Hola 訂單、PO 號回填、`testrite_alerts` |
| `lib/telegram.mjs` | Telegram 推播（Bot API sendMessage） |
| `lib/report.mjs` | 非同步報表：按列印（只限三個報表頁）→ 我的報表排隊 → 下載；週別下拉選單 |
| `lib/xls.mjs` | 讀 Excel（xls／xlsx／HTML）、結構傾印、金額和日期轉換 |
| `lib/pay-bank.mjs` | 銀行電匯對帳單解析（依匯款日期分組）、和規格測試資料比對 |
| `lib/pay-report.mjs` | 應付帳款對帳單解析：找未達交貨率扣款和它的營業稅 |
| `lib/weekly-rate.mjs` | 每週到貨率暨延誤交貨扣款明細表解析、扣款對 PO、特力週別換算 |
| `lib/monthly.mjs` | 每月對帳的判斷邏輯：一筆匯款 → 對帳單＋明細、驗算、要標記收款的訂單、月結摘要 |
| `recon.mjs` | 第 1 步：選單偵察（`npm run recon`） |
| `lib/delivery-po.mjs` | 「廠送PO單」共用：查一張 PO（訂單進階查詢＋下單日期）、讀每列的驗收狀態和上傳欄位 |
| `lib/order-pdf.mjs` | 特力訂單 PDF：兩頁的查詢、讀結果頁那一列的瀏覽狀態和列印時間、讀中間網頁的結構（不讀文字）、唯讀保護的檢查 |
| `order-pdf-probe.mjs` | 特力訂單 PDF 第 2 步：點開指定的已開過的單（和點連結一樣，讓新視窗自己跑完），PDF 存在主機、比對列印時間和瀏覽狀態（`npm run order-pdf-probe`） |
| `order-pdf-upload.mjs` | 特力訂單 PDF 第 3 步：把主機上抓下來的 PDF 放進 ERP（`testrite_order_pdfs`＋不公開的 bucket），每張 PO 只留最新版；不連特力、不印 PDF 內容，預設演練（`npm run order-pdf-upload`） |
| `lib/order-pdf-store.mjs` | 特力訂單 PDF 放進 ERP：檢查檔案、用 SHA-256 比對 ERP 現有的版本、放檔／換版／刪舊檔 |
| `order-pdf-sync.mjs` | 特力訂單 PDF 第 4 步：查兩頁的「未開啟訂單（含修改之訂單）」，點開抓 PDF 放進 ERP（新單、改過的單），點開後特力會標成已開啟；預設演練，`--fetch` 才點開（`npm run order-pdf-sync`） |
| `lib/order-pdf-sync.mjs` | 特力訂單 PDF 第 4 步：未開啟清單和 ERP 比對、決定順序（舊的先）、日期格式轉換 |
| `upload-receipts.mjs` | 簽收單第 4 步：ERP 簽收單上傳到特力（`npm run upload-receipts`，預設演練） |
| `lib/receipts.mjs` | 簽收單：ERP 找要上傳的、判斷要不要傳、結果寫回 `order_delivery_receipts` |
| `lib/receipt-image.mjs` | 簽收單圖片整理成 1000K 以內的 jpg（用 Chromium 壓縮，不另外裝套件） |
| `lib/upload-receipt.mjs` | 在特力結果頁選檔、等特力收檔、按「上傳附件」 |
| `lib/recon-detail.mjs` | 偵察細節（`--detail`）：表單送出網址、檔案欄位、按鈕背後的 JavaScript，用來找出哪個請求會寫入特力 |
| `po-status.mjs` | 第 2 步：訂單狀態查詢爬蟲（`npm run po-status`） |
| `daily-check.mjs` | 第 4 步：每日異常檢查（`npm run daily-check`） |
| `reports.mjs` | 第 5 步：下載並解析電匯對帳單、應付帳款對帳單、到貨率明細表（`npm run reports`） |
| `monthly.mjs` | 第 6 步：每月對帳，寫入 `channel_statements`、標記收款、推月結摘要（`npm run monthly`） |
| `deploy/install-schedule.sh`、`deploy/systemd/` | 第 8 步：systemd 排程（每日 08:00、每月 5 日 09:00，台北時間） |
| `scheduled-failure.mjs`、`lib/schedule.mjs` | 第 8 步：排程沒跑完時推 Telegram（逾時、被停掉、唯讀保護擋下請求等） |
| `test/` | 單元測試＋模擬特力站、模擬 ERP／Telegram 的整合測試（`npm test`） |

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
更新後排程會自動用新版程式。只有 `deploy/systemd/` 的排程檔有改、或 node 換了路徑時，要再跑一次
`bash deploy/install-schedule.sh`。

## 指令

| 指令 | 說明 |
|---|---|
| `npm run recon` | 登入後列出「財務管理」選單和對帳相關頁面的欄位，只有文字，結果也存到 `output/` |
| `npm run recon -- --pages A.action,B.action` | 跳過選單，只看指定頁面的欄位 |
| `npm run recon -- --pages DeliveryPoReportAttachImport.action,PoAttachmentQuery.action --detail` | 簽收單附件頁面的細節：表單送去哪裡、檔案欄位限制、按鈕背後的程式、載入時的請求。只讀原始碼，**不按任何按鈕** |
| `npm run recon -- --pages 廠送PO單查詢 --detail` | 不知道網址時寫選單上的名稱，登入後從選單找出對應的頁面 |
| `npm run recon -- --pages DeliveryPoReport.action --detail --query-po 1053334890` | 「廠送PO單」用「訂單進階查詢」查**一張指定的 PO**，按一次「查詢」，列出結果頁的上傳欄位和背後的程式。防護只多放行這一個查詢（送出內容帶「列印／上傳／刪除／更新」等字樣一律擋下），結果頁的按鈕、PO 連結都不按（Patrick 2026/12/16 同意） |
| `npm run recon -- --pages DeliveryPoReport.action --detail --query-po 1053334965 --query-date 2026/10/08` | 同上，但查詢預設只查最近兩個月下的單；較早的單加上 `--query-date` 指定下單日期（起訖都填這一天） |
| `npm run recon -- --pages PoReport.action,DeliveryPoReport.action --detail --query PoReport.action:1105707574:2026/10/24 --query DeliveryPoReport.action:1053334890:2026/08/30` | 特力訂單 PDF 第 1 步：「訂貨單」和「廠送PO單」各查**一張已經開過的 PO**（下單日期前後 15 天），各按一次「查詢」，列出那一列的下單日期、列印時間、瀏覽狀態，和「訂單編號」連結背後的程式。**連結不點**（打開 PDF 可能把單標成已開啟），還沒開過的單會提醒（Patrick 2026/12/21 同意） |
| `npm run order-pdf-probe -- --open PoReport.action:1105707574:2026/10/24 --open DeliveryPoReport.action:1053334890:2026/08/30` | 特力訂單 PDF 第 2 步：**點開**這幾張單的 PDF（最多 3 張，每張一次）。先查一次記下列印時間和瀏覽狀態，瀏覽狀態不是 Y 就不點；呼叫結果頁自己的 `openOnlineReport`（和點「訂單編號」連結一樣，開新視窗），讓新視窗自己跑完，列出每個請求和中間網頁的結構（不印文字和欄位值），PDF 存在 `output/order-pdfs/`（權限 600）；不管有沒有拿到 PDF 都再查一次比對。不寫 ERP、不推 Telegram（Patrick 2026/12/21 同意點開這兩張） |
| `npm run order-pdf-upload -- --file PoReport.action:1105707574:output/order-pdfs/1105707574-20261223-230741.pdf --file DeliveryPoReport.action:1053334890:output/order-pdfs/1053334890-20261223-230926.pdf` | 特力訂單 PDF 第 3 步：把第 2 步抓下來的兩張 PDF 放進 ERP。**預設演練**：讀檔、查 ERP 有沒有這張 PO 的訂單、和 ERP 現有的版本比，印出會做什麼（頁數、大小、SHA-256 前 12 碼，不印內容）；加 `--save` 才真的寫。不連特力 |
| `npm run order-pdf-sync` | 特力訂單 PDF 第 4 步**演練**：兩頁各查一次「未開啟訂單（含修改之訂單）」，列出每張的店別、下單日期、列印時間、瀏覽狀態，ERP 有沒有這張訂單和 PDF，和真的抓會點開哪幾張。**不點開、不寫 ERP** |
| `npm run order-pdf-sync -- --fetch --max 1` | 特力訂單 PDF 第 4 步：**真的點開**未開啟清單裡最舊的 N 張（點開後特力會標成已開啟），PDF 放進 ERP，再查一次清單比對（Patrick 2026/12/24 決定未開啟的單也直接抓） |
| `npm run upload-receipts` | 簽收單上傳**演練**：讀 ERP 要上傳的簽收單、下載並整理成 jpg、在特力查那張 PO 的那一列、判斷要不要傳。不選檔、不按「上傳附件」，不寫 ERP、不推 Telegram |
| `npm run upload-receipts -- --po 1053334890` | 只演練這張 PO（不管 ERP 記錄的狀態） |
| `TESTRITE_UPLOAD_ENABLED=1 npm run upload-receipts -- --upload --po 1053334890 --replace` | **真的上傳**這一張（`--replace`：特力上已有簽收單也重傳取代）。結果寫回 ERP、推 Telegram |
| `npm run po-status` | 查下單日期 12 個月內、所有狀態的訂單（未取消＋已取消）。畫面只印筆數、各狀態筆數、欄位對應；含金額的完整資料存成 `output/po-status-*.json`（權限 600） |
| `npm run po-status -- --po 1105712675,1053334924` | 另外列出這幾張 PO 的狀態和發票號（不含金額） |
| `npm run po-status -- --months 6` | 改查 6 個月（1～24） |
| `npm test` | 跑測試（整合測試用本機模擬站，不會連到特力） |
| `npm run daily-check -- --dry-run` | 每日檢查試跑：登入特力、讀 ERP、判斷異常，印出結果和「會送出」的 Telegram 訊息，**不寫 ERP、不推播** |
| `npm run daily-check` | 每日檢查正式跑：回填新訂單的 PO 號、寫入 `testrite_alerts`、推播新的異常 |
| `npm run daily-check -- --skip-e` | 不下載應付帳款對帳單和到貨率明細表（E 到貨率扣款這次不判斷） |
| `npm run reports -- --verify` | 下載規格測試資料那段期間的電匯對帳單和應付帳款對帳單，和 8/3、10/1、12/1 三筆匯款比對 |
| `npm run reports` | 下載電匯對帳單（預計匯款日期上個月 1 日～本月 5 日）和應付帳款對帳單（入帳年月 3 個月前～2 個月後） |
| `npm run reports -- --verify --local` | 不登入特力，重新解析 `output/reports/` 裡最新下載的檔案（改了解析程式、或斷線沒看到結果時用） |
| `npm run reports -- --only bank` | 只下載其中一份（`bank` 電匯對帳單、`pay` 應付帳款對帳單） |
| `npm run reports -- --only weekly --verify` | 只下載每週到貨率暨延誤交貨扣款明細表（第 38～48 週），並用應付帳款對帳單的扣款對 PO |
| `npm run reports -- --only weekly --weeks 2026-38~2026-48` | 指定週別；不加 `--weeks` 是最近 10 週 |
| `npm run monthly -- --dry-run` | 每月對帳試跑：下載電匯對帳單（預計匯款日期上個月 1 日～本月 5 日）、驗算，印出會建立的對帳單和 Telegram，**不寫 ERP、不推播** |
| `npm run monthly` | 每月對帳正式跑：建立對帳單、標記收款、推月結摘要 |
| `npm run monthly -- --from 2026-08-01 --to 2026-12-05` | 指定預計匯款日期（補建以前的匯款）；建立過的匯款會略過 |
| `npm run monthly -- --po-months 24` | 訂單狀態查 24 個月（預設 18）；要驗算比較舊的交易費時用 |

## 每日檢查（第 4 步）

需要在 `.env` 加上 `SUPABASE_URL`、`SUPABASE_SERVICE_ROLE_KEY`、`TELEGRAM_BOT_TOKEN`、`TELEGRAM_CHAT_ID`（見 `env.example`）。
沒設定 Telegram 也能跑，只是不推播；之後設定好，下次執行會補送還沒通知過的異常。

| 異常 | 判斷 |
|---|---|
| 已出貨未驗收（A） | ERP 出貨日超過 7 天，特力仍是「訂單未驗收」 |
| 特力已取消（F） | 特力已取消，ERP 訂單還沒出貨（已刪除的訂單不算） |
| ERP 沒有這張訂單（D） | 特力上未取消的 PO，ERP 的 Hola 訂單找不到，或只有已刪除的訂單 |
| 已驗收未開票（C） | 特力驗收超過 3 天，發票欄位空白 |
| 到貨率扣款（E） | 「應付帳款對帳單」（入帳年月 3 個月前～2 個月後）出現「未達交貨率扣款」：通知含稅金額、入帳年月、哪天匯款時扣，對得到的話附上店、PO、商品 |
| 交期快到（B） | 特力的訂單狀態查詢沒有預計交貨日，先不做（TODO） |

- 查的是下單日期過去 8 個月、所有狀態的訂單。
- **防重複通知：** 同一個異常（種類＋PO）只記一筆。第一次出現時通知，之後每 7 天提醒一次，直到解決。
  異常消失（例如店家補驗收了）會自動解除；在 ERP 標記「已處理」後，只要異常一直都在就不再通知，
  消失超過 3 天後又出現才當成新的異常。
- **E 只通知一次：** 扣款是已經發生的事，不會自己消失，所以不做 7 天提醒，之後在 ERP「通路管理 → Hola → 對帳」的「待處理異常」看；
  扣款離開報表的入帳年月範圍後自動解除。金額是正的（扣款後又退回）不通知，月對帳時處理。
- **E 對 PO：** 應付帳款對帳單的扣款只有週別（`202638W P02`），沒有 PO。有還沒對到 PO 的扣款時，
  每日檢查會多下載那幾週的「每週到貨率暨延誤交貨扣款明細表」，找同一週、扣款金額相同的 PO
  （先比未稅、再比含稅；同金額有好幾張再比實際扣款日期；金額都對不上但那週只有一張被扣款，也算對到）。對到的連到 ERP 訂單；
  對不到的列出候選 PO，明天再查。已經通知過的扣款之後才對到 PO，只更新 ERP 的訊息，不會再推播。
  對到過的扣款記在 `testrite_alerts.detail.po`，之後不再下載明細表。
- **應付帳款對帳單下載失敗：** 其他檢查照做，E 這次不判斷（舊的 E 不會被誤解除），Telegram 附一行警告。
  到貨率明細表下載失敗時，E 照樣通知（不附 PO），Telegram 附一行「沒查到是哪張 PO」的警告。
  每天會在特力「我的報表」多一份應付帳款對帳單（特力 7 天後自動清除），檔案存在 `output/reports/`。
- **通路訂貨單號：** 特力 PO 號存在 ERP 訂單的「通路訂貨單號」欄位（`orders.external_po_number`），
  建單時直接填。舊習慣在備註寫「訂單編號：XXXXXXXXXX」也可以，每日檢查會自動搬進欄位；
  欄位空白、備註也抓不到或有多個號碼的，會列在輸出的「通路訂貨單號待補」。
- **失敗也會通知：** 登入或查詢失敗時推一則「❌ 特力每日檢查失敗」，避免檢查默默停掉。
- 完整結果存成 `output/daily-check-*.json`（權限 600）。

## 報表下載（第 5 步）

- 按列印後，報表會進特力的「我的報表」排隊，程式每 10 秒看一次，最多等 6 分鐘，完成後下載。
  實測報表 10～40 秒就完成。按了列印 2 分鐘「我的報表」都沒出現新的報表，就當作列印沒送出、提早結束。
  整個程式超過 25 分鐘會強制結束。「我的報表」的報表 7 天後特力會自動清除。
- 兩份報表的實際版面（2026/12/12 下載確認）寫在 `lib/pay-bank.mjs`、`lib/pay-report.mjs` 開頭。
  電匯對帳單每筆匯款一段，明細有貨款（`PO#…`）和平台交易費代扣，結尾「總計金額」；
  應付帳款對帳單每個入帳年月一段，有貨款、到貨率扣款（`202638W P02 未達交貨率扣款`＋`營業稅(扣款)`）、
  預計匯款日期和總計金額（不含平台交易費代扣）。
- 「每週到貨率暨延誤交貨扣款明細表」的條件是起訖週別（年＋週兩個下拉選單，換年份後週別選單會重填）。
  特力的第 1 週從當年第一個星期日開始（2026 年第 1 週是 1/4～1/10，第 52 週是 2026/12/27～2027/1/2）。
  Excel 版面（2026/12/12 下載確認）寫在 `lib/weekly-rate.mjs` 開頭：兩列表頭，訂貨單就是 PO，
  有預計／實際扣款金額、扣款狀態（如「已扣款(FI過帳)」）、實際扣款日期、不扣款原因；只列有扣款的 PO，
  每週明細後面接「第N週驗收總計」小計列（週別只寫在這裡）。
- 「我的報表」的欄位：刪除｜報表名稱（如「HOLA-銀行電匯對帳單」）｜列印日期時間｜報表說明（查詢條件）｜
  報表格式（圖示）｜報表內容（「未點選／已點選」連結，點它下載）｜報表狀態｜完成時間。
  程式用「報表名稱＋列印日期時間＋報表說明」分辨哪一份是這次產生的。
- 執行時每一步的進度印在畫面上（前面有台北時間），最後才印出解析結果。
- SSH 可能斷線，手動跑時建議放背景、輸出寫進檔案（`output/` 不進 git）：
  `umask 077 && nohup npm run reports -- --verify > output/reports-run.log 2>&1 &`，再用 `tail -f output/reports-run.log` 看。
- 下載的檔案、結構傾印（`*.dump.txt`，給人對照版面）存在 `output/reports/`，權限 600，含金額，只留在主機上。
- 讀 Excel 用 `xlsx` 0.18.5（npm 上最後一版）。這版有兩個已知問題，都要讀「刻意做壞的檔案」才會發生；
  我們只讀特力網站下載的報表，所以先用這版。`npm audit` 會顯示警告。

## 每月對帳（第 6 步）

每月 5 日跑（排程在第 8 步）。特力的匯款在月底或月初入帳，到 5 日上個月的匯款都到帳了，所以直接記成已收款。

1. 下載銀行電匯對帳單（預計匯款日期上個月 1 日～本月 5 日），依匯款日期分組，一筆匯款建立一筆對帳單。
2. **不重複：** 對帳單的 `external_ref` 是「`testrite:匯款日期:電匯單總計`」（資料庫有唯一鍵）。
   ERP 已經有的匯款直接略過；全部都建立過就不查訂單狀態、不推播。
3. `channel_statements`（通路 Hola）：`statement_month` 貨款的入帳年月、`total_amount` 應付（貨款合計）、
   `paid_amount` 實收（電匯單總計 − 匯費 10）、`paid_date` 匯款日期、`status`「已收款」或「異常」、
   `notes` 驗算結果。
4. `channel_statement_lines`：
   | line_type | 內容 | external_ref |
   |---|---|---|
   | `goods` | 貨款，用 PO 對 `orders.external_po_number` 填 `order_id` | PO 號 |
   | `platform_fee` | 平台交易費代扣，說明保留原文 | `平台交易費:2026-09` |
   | `setup_fee` | 設定費（電匯單看不出來，用規格核對過的 2026/01 3,150、2025/11 263 從交易費拆出來） | 同上 |
   | `delivery_penalty` | 未達交貨率扣款和它的營業稅；每日檢查對到 PO 的會填 `order_id` | `折讓單號:202638W P02`（和 `testrite_alerts` 一樣） |
   | `penalty_refund` | 扣款後又以折讓退回（金額是正的） | 同上 |
   | `adjustment` | 看不懂的行（照列，輸出會提醒） | 折讓單號 |
   | `remit_fee` | 匯費 −10（電匯單上沒有，銀行從匯款扣） | — |
5. **驗算**，任何一項沒過就標「異常」，Telegram 逐項列出：
   - 應付 − 扣款 − 匯費 ＝ 實收（明細加總要等於電匯單總計）
   - 每月交易費 ＝ 那一期**驗收**的淨進貨（未稅，從訂單狀態查詢加總）× 1.5% × 1.05，整期加總後四捨五入，誤差 ±1。
     一期是**上個月 25 日之後 ～ 這個月 25 日**（照驗收日期），**12 月結到 12/31**，所以 1 月從 1/1 開始。
     這是用 2026/08～12/01 三筆匯款、2025/12～2026/10 的交易費反推的：
     2/27、6/29、7/27、10/28、10/29 驗收的都算到下個月，5/18 算當月 → 結帳日在 18～26 日之間，先用 25 日；
     2025/12/25～12/29 驗收的算在 12 月 → 12 月看起來是年底結帳（2026/12 的交易費出來再確認）。
     發票日期分月對不上（12 月驗收的發票開在 3/23，交易費還是算 12 月）。
     對不上時，主機的執行報表會列出前後兩個月的驗收（✓ 算進這期），並試算每月 1～31 日結帳哪幾個對得上，
     結帳日要改只改 `lib/monthly.mjs` 的 `FEE_CUTOFF_DAY`。
     訂單狀態查下單日期 18 個月內，起點 6 個月以後的月份才驗算（更早的驗收可能沒查到），更早的列「沒有驗算」。
   - 貨款 ＝ ERP 訂單的 `channel_unit_price × 數量`（含稅）；ERP 找不到訂單也算沒過（第 7 步的頁面可以手動配對）。
     例外：ERP 上線（2026/03/16，第一張訂單）前驗收的 PO，ERP 本來就沒有訂單，列「不核對」，不算異常。
6. **標記收款：** 對到的訂單 `payment_status` 改成「已結清」（和謝木木的登錄收款一樣，只改這個欄位）。
   已經是已結清的不動；收到的貨款（含之前的匯款）不到 ERP 金額的 98%，當作分批驗收，先不標。
   驗算沒過也照樣標記（錢已經收到了），異常的地方在對帳單和 Telegram 看。
7. **Telegram 月結摘要**（一筆匯款一段）：
   ```
   📊 特力月結（12/01 匯款）
   應付 51,481 ｜實收 50,124
   扣款：交易費 −1,347、匯費 −10
   2 張訂單已標記收款 ✅
   ```
   整段期間電匯單沒有任何匯款也會推一則，提醒確認特力是否延後付款；失敗時推「❌ 特力月結失敗」。
- 和謝木木共用同一組表，但邏輯都在 `monthly.mjs`／`lib/monthly.mjs`。特力的明細是 `goods` 等類型，
  謝木木產生對帳單時找的是 `order` 類型的明細，互不影響。
- 完整結果存成 `output/monthly-*.json`（權限 600），下載的電匯對帳單存在 `output/reports/`。

## 排程（第 8 步）

用 systemd timer，排程時間直接寫台北時間（`Asia/Taipei`），主機時區維持 UTC，不用改。

| 排程 | 時間（台北） | 執行 | 時間上限 |
|---|---|---|---|
| `testrite-daily.timer` | 每天 08:00 | `daily-check.mjs`（正式跑） | 45 分鐘 |
| `testrite-monthly.timer` | 每月 5 日 09:00 | `monthly.mjs`（正式跑） | 60 分鐘 |

- **錯過會補跑：** 主機剛好關機錯過的話，開機後補跑一次（`Persistent=true`）。月結不會重複建立已經有的匯款。
- **不會同時登入特力：** 兩個排程共用一把鎖（`/run/lock/testrite-bot.lock`），後到的等前一個跑完；
  等 30 分鐘還拿不到就放棄（結束碼 75）。手動跑 `npm run …` 不經過這把鎖，避開 08:00 和 5 日 09:00 就好。
- **沒跑完會通知：** 每日檢查、月結自己抓到的錯誤會推「❌ 特力每日檢查失敗」「❌ 特力月結失敗」，
  並用結束碼 3 結束。其他情況由 `testrite-failure@.service` 補推「❌ … 沒有跑完」：
  超過時間上限被停掉、記憶體不足、唯讀保護擋下請求（結束碼 2）、等不到鎖、程式在 Telegram 設定好之前就失敗。
  每日檢查沒有新的異常時本來就不推播，所以「沒收到訊息」是正常的。
- **用平常登入的帳號跑**（不是 root），讀同一份 `.env`；執行紀錄在 systemd 的 journal，
  結果檔照樣存在 `output/`（權限 600）。

**安裝或更新**（用平常登入的帳號，不要加 sudo；需要時腳本自己會用 sudo）
```bash
cd ~/fore-erp/testrite-bot && bash deploy/install-schedule.sh
```
裝之前想先看設定檔：`bash deploy/install-schedule.sh --print`。

**確認失敗通知送得出去**（會推一則「🔔 測試」到 Telegram）
```bash
bash deploy/install-schedule.sh --test-notify
```

**常用指令**

| 指令 | 說明 |
|---|---|
| `systemctl list-timers 'testrite-*'` | 看下次、上次什麼時候跑 |
| `journalctl -u testrite-daily -n 200 --no-pager` | 看每日檢查最近的執行紀錄（月結把 `daily` 換成 `monthly`） |
| `systemctl status testrite-daily` | 看上次跑完的狀態、結束碼 |
| `sudo systemctl start testrite-daily` | 現在立刻跑一次每日檢查（正式跑，和排程一樣；跑完才回到提示字元） |
| `sudo systemctl disable --now testrite-daily.timer` | 暫停每日檢查排程（恢復：`enable --now`） |
| `bash deploy/install-schedule.sh --uninstall` | 移除排程 |

## 簽收單上傳到特力（簽收單第 4 步）

ERP 訂單上傳的簽收單（`order_delivery_receipts`），由 fore-bot 傳到特力「廠送PO單」。
只處理 Hola 通路、通路訂貨單號是 10 碼 PO、訂單沒刪除的；每張訂單取最新一份簽收單。

每一張的流程：
1. 從 ERP 下載簽收單。jpg 而且 1000K 以內就用原檔；太大或是 png／webp 就壓成 jpg（長邊最多 2000px）。
   HEIC、PDF 沒辦法轉，記「失敗」請人改傳 jpg。檔名一律用 `PO號.jpg`。
2. 在特力用「訂單進階查詢」查這張 PO，結果要剛好一列。一次查 12 個月特力會回空的，所以從今天往回
   每 2 個月查一次（最多往回 `--months` 個月，預設 12），找到就停；知道下單日期可以用 `--order-date` 只查那一天。
3. 判斷：
   | 特力那一列 | 做什麼 | ERP 記錄 |
   |---|---|---|
   | 還沒有簽收單（例如待出貨） | 上傳 | 成功「已上傳」＋上傳時間；失敗「失敗」 |
   | 已經有簽收單 | 不重傳（`--po` 加 `--replace` 才重傳取代） | 「已上傳」，不記上傳時間，原因寫在 `testrite_last_error` |
   | 已驗收 | 不用傳 | 同上 |
   | 退件、取消、沒有上傳按鈕 | 不傳，要人工確認 | 「失敗」 |
   | 查不到（店內訂貨單、或下單超過查詢區間） | 不傳 | 「失敗」 |
4. 上傳：選檔 → 等頁面顯示特力收到的檔名 → 按這列的「上傳附件」→ 特力回應 `doPoProcessStatus=Y` →
   重新查一次，確認變「待驗收」、有簽收單。過程中跳出任何對話框都算失敗（一律按取消）。
5. 結果寫回 ERP，有處理任何一張就推 Telegram。

「失敗」的會再試，最多 3 次（`testrite_attempts`），之後要人工看。正式上傳時只要有一張上傳失敗，
這次後面的就先不處理。唯讀保護在上傳時只放行那兩個請求，而且檢查只送到現在處理的那一列、那張 PO；
沒在上傳時送出任何檔案都會被擋下（結束碼 2）。

上線順序：演練 → 監督上傳一次（1053334890，先在特力按「下載」備份原本的簽收單）→ 確認沒問題才排程。

## 特力訂單 PDF 存進 ERP（規劃中）

Patrick 2026/12 決定：店內訂貨單和廠送PO兩種都存、每張只留最新版、舊訂單也補存，用 PO 號對到 ERP 訂單的
「通路訂貨單號」。兩種單的 PDF 都是點結果頁的「訂單編號」連結打開：店內訂貨單在「訂貨單」（`PoReport.action`），
廠送PO在「廠送PO單」（`DeliveryPoReport.action`）。

已知（2026/12 簽收單偵察）：廠送PO的連結呼叫 `openOnlineReport(PO)`，開一個 `onLineReport` 新視窗，
再把 `#rptForm`（POST `DeliveryPoReport!openOnlineReport.action`，欄位 `poNo`）送過去。

步驟（每一步都先給 Patrick 看結果）：
1. **唯讀偵察**（2026/12/21 完成）：兩頁的「訂單編號」連結都是 `openOnlineReport(PO)`，「訂貨單」送到
   `PoReport!openOnlineReport.action`。1105707574（訂貨單）和 1053334890（廠送PO）的瀏覽狀態都是 Y，
   ERP 的訂單日期和特力的下單日期一樣。
2. **點開一張已經開過的單**（2026/12/24 完成）：確認 PDF 怎麼來、點開後瀏覽狀態和列印時間會不會變。
   2026/12/21 第一次：`openOnlineReport.action` 回的是一個中間網頁（框架 `jsp/common/OLRHead.jsp`、
   `jsp/common/Redirect.jsp`，兩個表單 POST 到 `OnLineReportService.do`），PDF 由報表服務產生，直接送請求拿不到。
   改成和真人點連結一樣讓新視窗自己跑完；新視窗的請求由唯讀保護代送（`inspect`），PDF 才不會被瀏覽器內建的檢視器接走。
   2026/12/22 第二次（1105707574）：中間網頁的 `Redirect.jsp` 載入後把 `pdfForm` POST 到 `/TLW/OnlineReportServlet`
   （整個新視窗換成 PDF），再叫開它的結果頁重新整理（`refreshForm`、`vlRefreshForm`）；這個網址還沒放行，被唯讀保護擋下，
   沒有拿到 PDF。**只呼叫 `openOnlineReport.action` 不會改列印時間**（前後都是 2026/10/24 14:13:57）。
   2026/12/24 第三次（放行 `OnlineReportServlet` 後）：兩張都拿到 PDF，唯讀保護沒有擋下任何請求。
   - PDF 是 `POST /TLW/OnlineReportServlet` 直接回 `application/pdf`，欄位就是中間網頁 `mainForm` 的參數
     （`report`、`init=pdf`、`userid`、`promptpdfName`…）；`OnLineReportService.do` 從來沒有被送過。
   - 1105707574（訂貨單）1 頁 113K；1053334890（廠送PO）2 頁 125K。產生工具 i-net Crystal-Clear 6.5.49，
     PDF 裡的產生時間固定是 2008/08/20（報表範本的時間），**不能用來判斷版本**，要用 SHA-256 比對。
   - **已經開過的單再點開，列印時間、瀏覽狀態、驗收狀態都不會變**，所以 fore-bot 可以重複抓已開過的單。
     還沒開過的單點開會不會變成 Y 沒有測（也不會測：程式不點還沒開過的單）。
   - 新視窗拿到 PDF 就換頁了，`Redirect.jsp` 後面叫結果頁重新整理的兩行沒有執行。
3. **ERP 存檔**（2026/12/24 完成：PR #52 上線，兩張測試 PDF 由 `order-pdf-upload --save` 放進 ERP，Patrick 在訂單畫面確認沒問題）：
   - migration `20261224100000_testrite_order_pdfs.sql`（只新增，2026/12/24 已套用）：表 `testrite_order_pdfs`
     （一張 PO 一筆，只留最新版；記種類、檔案路徑、頁數、大小、SHA-256、抓取和最後確認時間、第幾版）和
     不公開的 bucket `testrite-order-pdfs`（只收 PDF、20 MB）。員工登入後只能讀；放檔、換版、刪檔只有 fore-bot（service role）。
   - 檔案路徑 `<PO>/<SHA-256 前 16 碼>.pdf`：換版就換路徑。內容一樣只更新「最後確認」；內容不同先放新檔、改記錄、再刪舊檔。
   - 不綁 ERP 訂單 id：訂單視窗用已存檔的「通路訂貨單號」去查，Hola 的訂單才顯示「特力訂單 PDF」區塊（打開、下載，連結 1 小時）。
   - `order-pdf-upload.mjs`（`npm run order-pdf-upload`）：把主機上的 PDF 放進 ERP，不連特力。預設演練，加 `--save` 才寫。
4. **fore-bot 抓 PDF**（2026/12/24 開始做）：Patrick 決定未開啟的單也直接抓。兩頁都有「未開啟訂單（含修改之訂單）」查詢，
   新單和特力改過的單都在裡面，所以不用自己追蹤瀏覽狀態的變化。`order-pdf-sync.mjs`：查兩頁的未開啟清單 → 和 ERP 比對
   （有沒有這張訂單、有沒有 PDF；ERP 已有 PDF 的算「改過的單」）→ 舊的先點開，PDF 用 SHA-256 比：新單放第 1 版、
   改過的單換新版、內容一樣只更新確認時間 → 再查一次清單，看點開的單是不是已經不在未開啟清單。預設演練（只查詢）。
   之後要排程，並用 Telegram 通知新單和改過的單（取代特力上的「未開啟」提醒），排程和通知另外經過 Patrick 同意。
   - 2026/12/25 fore-bot 第一次演練：兩頁都沒有未開啟的單（特力頁面寫總數 0），沒有點開、唯讀保護沒擋任何請求。
     同時發現真實網站的結果表格包在一個大的版面表格裡，讀清單時抓到外面那個表格（有單也會讀成 0 張）；已改成從「訂單編號」表頭往上找，
     並比對特力頁面寫的「總數」和頁數，對不上就警告（EXIT=1）。模擬站也改成同樣的版面。
5. **補存舊訂單**：先列清單和數量，同意後分批跑。之後接在每日檢查後面每天更新。

## 之後要做（8 個步驟完成後）

**簽收單：存在 ERP，並自動上傳到特力**（Patrick 2026/12/12 決定）
- ERP 訂單可以上傳簽收單（照片或 PDF），檔案存在 ERP（Supabase Storage，不公開）。
- 現在用的是店家簽的簽收單；之後會有我們自己的簽收單格式，ERP 要能產生可列印的簽收單
  （訂單編號、特力 PO、店別、品項、數量、簽收欄）。
- fore-bot 自動把簽收單上傳到特力：程式已完成（見「簽收單上傳到特力」），監督上傳一次沒問題後再排程。
- 每日檢查的「已出貨未驗收」可以順便提示「ERP 已有簽收單」，方便請店家補驗收或申請不扣款。
