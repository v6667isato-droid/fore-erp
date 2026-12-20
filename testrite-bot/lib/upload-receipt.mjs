// 在「廠送PO單」結果頁把簽收單傳到某一列（簽收單第 4 步唯一會寫入特力的地方）。
//
// 真實網站的流程（2026/12 偵察）：
// 1. 選檔（#inputfileN 的 onchange → addRequestQueue(N)）→ 頁面每秒檢查佇列，自動把檔案送到
//    fileUpload.action?attachmentType=specstatusfile&seq=N&savePrefixName=<attachIdN>…（存到特力的暫存區）
// 2. 特力回傳 XML（ORIGINNAME、RENAMETO…），頁面填好 #fileLabelN、#attach_sourceName_N，
//    再呼叫 setUploadFileId(N, 存好的檔名)
// 3. 按這列的「上傳附件」→ doPoProcess('PO','N') → POST DeliveryPoReport!doPoProcess.action
//    { poNo, attachDesc, attachId } → 回傳 JSON，doPoProcessStatus 是 Y 就變「待驗收」並重新載入頁面，
//    不是 Y 會跳「驗收狀態已變動，請重新確認!」
// 過程中跳出任何對話框都當成失敗（一律按取消／關閉，不按確定）。
import { redactText } from "./redact.mjs";
import { waitForStable } from "./legacy.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PROCESS = /doPoProcess\(\s*'([^']*)'\s*,\s*'?(\d+)'?\s*\)/;

/** （在頁面裡執行）上傳欄位附近的狀態 */
function readSlot(index) {
  const value = (id) => {
    const el = document.getElementById(id);
    return el && "value" in el ? String(el.value || "").trim() : null;
  };
  return {
    sourceName: value(`attach_sourceName_${index}`),
    targetName: value(`attach_targetName_${index}`),
    fileLabel: value(`fileLabel${index}`),
    attachId: value(`attachId${index}`),
  };
}

/** 特力上傳回應（XML）裡的訊息，失敗時用來說明原因 */
export function parseUploadResponse(text) {
  const tag = (name) => {
    const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, "i").exec(String(text || ""));
    return m ? m[1].replace(/<!\[CDATA\[|\]\]>/g, "").trim() : "";
  };
  return { msg: tag("MSG"), error: tag("ERROR"), originName: tag("ORIGINNAME"), renameTo: tag("RENAMETO") };
}

/**
 * 把 file 傳到結果頁第 index 列，再按這列的「上傳附件」。
 * @param {import('playwright').Page} page
 * @param {import('playwright').Frame} frame 「廠送PO單」結果頁的框架
 * @param {{ po: string, index: number, file: { buffer: Buffer, name: string, mimeType: string }, user?: string,
 *           uploadTimeout?: number, onStep?: (text: string) => void }} options
 * @returns {Promise<{ processStatus: string, statusDate: string, savedAs: string, before: object, after: object }>}
 *   statusDate：特力回應的狀態更新時間；savedAs：特力收檔後存成的檔名。失敗時丟出錯誤
 */
export async function uploadReceiptToRow(page, frame, { po, index, file, user, uploadTimeout = 90_000, onStep = () => {} }) {
  const dialogs = [];
  const uploadReplies = [];
  const onDialog = async (dialog) => {
    dialogs.push(redactText(dialog.message(), { user }).slice(0, 120));
    await dialog.dismiss().catch(() => {});
  };
  const onResponse = async (response) => {
    const url = new URL(response.url());
    if (!/\/TLW\/fileUpload\.action$/.test(url.pathname) || response.request().method() !== "POST") return;
    if (/GetUploadedPercentage/.test(url.search + (response.request().postData() || ""))) return;
    uploadReplies.push(await response.text().catch(() => ""));
  };
  const failIfDialog = (when) => {
    if (dialogs.length) throw new Error(`${when}跳出訊息：「${dialogs.join("」「")}」`);
  };
  page.on("dialog", onDialog);
  page.on("response", onResponse);
  try {
    const before = await frame.evaluate(readSlot, index);
    // 用 attach_sourceName_N 判斷特力收到檔案了沒（上傳成功頁面才會填）；沒有這個欄位就沒辦法確認，不傳
    if (before.sourceName === null) throw new Error(`找不到第 ${index} 列的 #attach_sourceName_${index}，頁面可能改版了，沒有上傳`);
    if (before.sourceName === file.name) {
      // 同一頁之前試過：先清掉，才分得出這次有沒有傳成功
      await frame.evaluate((i) => {
        document.getElementById(`attach_sourceName_${i}`).value = "";
      }, index);
    }
    const input = frame.locator(`#inputfile${index}`);
    if ((await input.count()) !== 1) throw new Error(`找不到第 ${index} 列的上傳欄位 #inputfile${index}`);

    // 「上傳附件」按鈕：這列、這張 PO，剛好一個
    const buttons = frame.locator(`[onclick*="doPoProcess"]`);
    let button = null;
    for (let i = 0; i < (await buttons.count()); i += 1) {
      const m = PROCESS.exec((await buttons.nth(i).getAttribute("onclick")) || "");
      if (m && m[1] === po && Number(m[2]) === index) {
        if (button) throw new Error(`第 ${index} 列有不只一個「上傳附件」按鈕，不知道按哪個`);
        button = buttons.nth(i);
      }
    }
    if (!button) throw new Error(`找不到 PO ${po} 第 ${index} 列的「上傳附件」按鈕`);

    // 1. 選檔：頁面會自動把檔案送到特力的暫存區
    onStep(`選檔 ${file.name}（${Math.round(file.buffer.length / 1024)}K），等特力收檔`);
    await input.setInputFiles({ name: file.name, mimeType: file.mimeType, buffer: file.buffer });

    // 2. 等頁面填好檔名（代表特力收到了）
    const deadline = Date.now() + uploadTimeout;
    let slot = before;
    for (;;) {
      failIfDialog("上傳檔案時");
      slot = await frame.evaluate(readSlot, index);
      if (slot.sourceName === file.name && slot.targetName !== "") break;
      if (Date.now() > deadline) {
        const reply = uploadReplies.length ? parseUploadResponse(uploadReplies.at(-1)) : null;
        const detail = reply ? `（特力回應：${redactText(reply.error || reply.msg || "看不懂的回應", { user }).slice(0, 120)}）` : "（特力沒有回應）";
        throw new Error(`等了 ${Math.round(uploadTimeout / 1000)} 秒，頁面還沒顯示上傳好的檔名${detail}`);
      }
      await sleep(500);
    }
    if (!slot.attachId) throw new Error("檔案傳上去了，但這列的檔案編號（attachId）是空的，沒有按「上傳附件」");
    onStep("特力收到檔案了，按「上傳附件」");

    // 3. 按「上傳附件」，等 doPoProcess 的回應
    const [response] = await Promise.all([
      page.waitForResponse((r) => /\/TLW\/DeliveryPoReport!doPoProcess\.action$/.test(new URL(r.url()).pathname), { timeout: 60_000 }),
      button.click({ timeout: 10_000 }),
    ]);
    let processStatus = "";
    let statusDate = "";
    try {
      const data = (await response.json())?.dataObj;
      processStatus = String(data?.doPoProcessStatus ?? "");
      statusDate = String(data?.statusDate ?? "").trim().slice(0, 30);
    } catch {
      processStatus = `看不懂的回應（HTTP ${response.status()}）`;
    }
    // 成功時頁面會重新載入；等它安靜下來
    await sleep(1_000);
    await waitForStable(page, 20_000);
    failIfDialog("按「上傳附件」後");
    if (processStatus !== "Y") throw new Error(`按「上傳附件」後特力回應 doPoProcessStatus=${processStatus || "（空白）"}，沒有成功`);
    const reply = uploadReplies.length ? parseUploadResponse(uploadReplies.at(-1)) : null;
    return { processStatus, statusDate, savedAs: slot.targetName || reply?.renameTo || "", before, after: slot };
  } finally {
    page.off("dialog", onDialog);
    page.off("response", onResponse);
  }
}
