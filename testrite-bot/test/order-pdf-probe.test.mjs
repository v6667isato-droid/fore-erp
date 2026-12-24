// 特力訂單 PDF 第 2 步：點開已經開過的單（模擬特力站，不會連到真的特力）
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startMockSite } from "./mock-site.mjs";
import { withTestriteSession } from "../lib/session.mjs";
import { OPENER_REFRESH_DENY, OPENER_REFRESH_POST, OPEN_REPORT_POST, REPORT_SERVICE_DENY, REPORT_SERVICE_MAX, REPORT_SERVICE_POST, openReportChecks, pdfInfo, queryOrderPage } from "../lib/order-pdf.mjs";
import { formatProbeReport, parseOpenSpecs, runOrderPdfProbe } from "../order-pdf-probe.mjs";

const USER = "TLW000000";
const SECRET = "JBSWY3DPEHPK3PXPJBSWY3DP";
const skip = process.env.SKIP_BROWSER_TESTS === "1";

test("parseOpenSpecs：一定要給頁面、PO、下單日期，最多 3 張、不能重複", () => {
  assert.deepEqual(parseOpenSpecs(["PoReport.action:1105707574:2026/10/24"]), [{ action: "PoReport.action", po: "1105707574", date: "2026/10/24" }]);
  assert.throws(() => parseOpenSpecs([]), /要用 --open 指定/);
  assert.throws(() => parseOpenSpecs(["PoReport.action:1105707574"]), /--open 要寫下單日期/);
  assert.throws(() => parseOpenSpecs(["PoEdi.action:1105707574:2026/10/24"]), /--open 只能查/);
  assert.throws(() => parseOpenSpecs(["PoReport.action:123:2026/10/24"]), /--open 的 PO 號要是 10 碼/);
  assert.throws(() => parseOpenSpecs(["PoReport.action:1105707574:2026/10/24", "DeliveryPoReport.action:1105707574:2026/10/24"]), /同一張 PO 只能點開一次/);
  const four = ["1105707571", "1105707572", "1105707573", "1105707574"].map((po) => `PoReport.action:${po}:2026/10/24`);
  assert.throws(() => parseOpenSpecs(four), /一次最多點開 3 張/);
});

test("openReportChecks：只准打開現在這一頁、這張 PO，只送 poNo，每張一次", () => {
  let target = null;
  const opened = new Map();
  const [rule] = openReportChecks(() => target, opened);
  const req = (pathname, body) => rule.check({ method: "POST", url: new URL(`https://x${pathname}`), body });
  assert.ok(rule.path.test("/TLW/PoReport!openOnlineReport.action"));
  assert.match(req("/TLW/PoReport!openOnlineReport.action", "poNo=1105707574"), /現在沒有要打開的單/);
  target = { action: "PoReport.action", po: "1105707574" };
  assert.match(req("/TLW/DeliveryPoReport!openOnlineReport.action", "poNo=1105707574"), /打開的是「DeliveryPoReport」的 PDF/);
  assert.match(req("/TLW/PoReport!openOnlineReport.action", "poNo=1105712675"), /不是現在處理的這張 PO/);
  assert.match(req("/TLW/PoReport!openOnlineReport.action", "poNo=1105707574&rptFormat=pdf"), /送出的欄位不對/);
  assert.match(req("/TLW/PoReport!openOnlineReport.action", ""), /送出的欄位不對（空白）/);
  assert.equal(req("/TLW/PoReport!openOnlineReport.action", "poNo=1105707574"), null);
  assert.match(req("/TLW/PoReport!openOnlineReport.action", "poNo=1105707574"), /已經打開過一次/);
  assert.equal(opened.get("1105707574"), 1);
  // 列印、其他方法不在放行清單裡
  assert.ok(!OPEN_REPORT_POST.test("/TLW/PoReport!print.action"));
  assert.ok(!OPEN_REPORT_POST.test("/TLW/InvPoDetail!poInfoMultiPo.action"));
});

test("openReportChecks：報表服務只在打開這張單的 PDF 之後放行，每張最多 3 次", () => {
  let target = null;
  const opened = new Map();
  const reports = new Map();
  const [open, service] = openReportChecks(() => target, opened, reports);
  const send = () => service.check({ method: "POST", url: new URL("https://x/TLW/OnLineReportService.do"), body: "poNo=1105707574&format=pdf" });
  assert.ok(service.path.test("/TLW/OnLineReportService.do"));
  assert.ok(service.path.test("/TLW/jsp/common/OnLineReportService.do"));
  assert.ok(service.path.test("/TLW/OnlineReportServlet"));
  assert.ok(!service.path.test("/TLW/OnlineReportServlet/delete"));
  assert.ok(!service.path.test("/TLW/ReportServlet"));
  assert.ok(!service.path.test("/TLW/OnLineReportService.do/delete"));
  assert.ok(!service.path.test("/TLW/ReportQueue.action"));
  assert.equal(REPORT_SERVICE_POST, service.path);
  assert.match(send(), /現在沒有要打開的單，卻送到報表服務/);
  target = { action: "PoReport.action", po: "1105707574" };
  assert.match(send(), /還沒打開這張 PO 的 PDF/);
  assert.equal(open.check({ method: "POST", url: new URL("https://x/TLW/PoReport!openOnlineReport.action"), body: "poNo=1105707574" }), null);
  for (let i = 0; i < REPORT_SERVICE_MAX; i++) assert.equal(send(), null);
  assert.match(send(), /送到報表服務超過 3 次/);
  assert.equal(reports.get("1105707574"), 3);
  target = null;
  assert.match(send(), /現在沒有要打開的單/);
  // 送出內容像刪除、取消的照樣擋下
  assert.ok(REPORT_SERVICE_DENY.test("cmd=deleteReport"));
  assert.ok(REPORT_SERVICE_DENY.test("action=取消"));
  assert.ok(!REPORT_SERVICE_DENY.test("reportName=PO_REPORT&poNo=1105707574&format=pdf"));
  // 新視窗叫結果頁重新整理：只放行 showList（重新查一次），像列印、更新的照樣擋下
  assert.ok(OPENER_REFRESH_POST.test("/TLW/PoReport!showList.action"));
  assert.ok(OPENER_REFRESH_POST.test("/TLW/DeliveryPoReport!showList.action"));
  assert.ok(!OPENER_REFRESH_POST.test("/TLW/DeliveryPoReport!doPoUpdateDate.action"));
  assert.ok(!OPENER_REFRESH_POST.test("/TLW/DeliveryPoReport!doDelete.action"));
  assert.ok(OPENER_REFRESH_DENY.test("method:print=列印"));
  assert.ok(!OPENER_REFRESH_DENY.test("isNewForm=N&startPoNo=1053334890&endPoNo=1053334890&dateType=orderDate"));
});

test("pdfInfo：頁數、產生工具、產生時間、SHA-256，不讀內文", () => {
  const pdf = Buffer.from(
    [
      "%PDF-1.4",
      "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
      "3 0 obj << /Type /Page /Parent 2 0 R >> endobj",
      "5 0 obj << /Producer (iText 2.1.7 by 1T3XT) /CreationDate (D:20261024141357+08'00') >> endobj",
    ].join("\n"),
    "latin1",
  );
  const info = pdfInfo(pdf);
  assert.equal(info.pages, 1);
  assert.equal(info.producer, "iText 2.1.7 by 1T3XT");
  assert.equal(info.createdAt, "2026/10/24 14:13:57");
  assert.match(info.sha256, /^[0-9a-f]{64}$/);
  const empty = pdfInfo(Buffer.from("%PDF-1.4\n"));
  assert.deepEqual([empty.size, empty.pages, empty.producer, empty.createdAt], [9, 0, "", ""]);
});

async function withSite(options, fn) {
  const site = await startMockSite({ user: USER, secret: SECRET, ...options });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "order-pdf-"));
  try {
    return await fn(site, dir);
  } finally {
    await site.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("點開兩張已經開過的單：照真實網站的中間網頁跑完拿到 PDF、存成 600、列出列印時間前後", { skip, timeout: 180_000 }, async () => {
  await withSite({}, async (site, dir) => {
    const specs = parseOpenSpecs(["PoReport.action:1105707574:2026/10/24", "DeliveryPoReport.action:1053334890:2026/12/01"]);
    const postsBefore = site.posts.length;
    const report = await runOrderPdfProbe({ config: { user: USER, secret: SECRET, baseUrl: site.url }, specs, outputDir: dir, log: () => {}, wait: { idle: 3_000 } });
    const out = formatProbeReport(report);

    // 送出的請求：登入、每張查詢 → 打開 PDF → 中間網頁自己送報表服務 → 新視窗叫結果頁重新整理 → 再查一次
    assert.deepEqual(site.posts.slice(postsBefore), [
      "POST /auth/realms/partner/login-actions/authenticate",
      "POST /TLW/KeyClockLogin.action",
      "POST /TLW/PoReport.action",
      "POST /TLW/PoReport!openOnlineReport.action",
      "POST /TLW/OnlineReportServlet",
      "POST /TLW/PoReport!showList.action",
      "POST /TLW/PoReport.action",
      "POST /TLW/DeliveryPoReport.action",
      "POST /TLW/DeliveryPoReport!openOnlineReport.action",
      "POST /TLW/OnlineReportServlet",
      "POST /TLW/DeliveryPoReport!showList.action",
      "POST /TLW/DeliveryPoReport.action",
    ]);
    assert.deepEqual(site.openedReports, [
      { action: "PoReport!openOnlineReport.action", poNo: "1105707574", fields: ["poNo"] },
      { action: "DeliveryPoReport!openOnlineReport.action", poNo: "1053334890", fields: ["poNo"] },
    ]);
    // 報表服務收到的是中間網頁自己的參數（程式沒有改內容）
    assert.deepEqual(
      site.reportServicePosts.map((f) => [f.service, f.init, f.userid, f.promptpdfName]),
      [
        ["OnlineReportServlet", "pdf", USER, "PO_1105707574_王小明.pdf"],
        ["OnlineReportServlet", "pdf", USER, "PO_1053334890_王小明.pdf"],
      ],
    );
    assert.deepEqual(
      site.refreshes.map((r) => r.action),
      ["PoReport!showList.action", "DeliveryPoReport!showList.action"],
    );
    assert.ok(site.poReportQueries.every((q) => q.isNewForm === "N" && q["method:print"] === undefined));

    assert.match(out, /▸ 1105707574（訂貨單）\n +特力查詢：「訂貨單」下單日期 2026\/10\/09 ～ 2026\/11\/08\n +點開前：下單日期 2026\/10\/24、列印時間 2026\/10\/24 16:40:03、瀏覽狀態 Y\n +新視窗：1 個（看完已關閉）/);
    assert.match(out, /請求：POST http:\/\/127\.0\.0\.1:\d+\/TLW\/PoReport!openOnlineReport\.action → 200 text\/html，1K\n/);
    assert.match(out, /　框架：head → \.\/jsp\/common\/OLRHead\.jsp、content → \.\/jsp\/common\/Redirect\.jsp/);
    assert.match(
      out,
      /　表單 mainForm：POST OnLineReportService\.do；欄位 promptcurrentUser（hidden，文字 9 字）、init（hidden，pdf）、doAfterrun（hidden，Y）、report（hidden，文字 30 字）、userid（hidden，文字 9 字）、promptpdfName（hidden，文字 21 字）、saveAs（hidden，空白）/,
    );
    assert.match(out, /請求：GET http:\/\/127\.0\.0\.1:\d+\/TLW\/jsp\/common\/Redirect\.jsp → 200 text\/html，1K\n +　網頁標題「（沒有）」\n +　表單 pdfForm：POST \/TLW\/OnlineReportServlet，送到視窗 _top；欄位 （沒有）\n +　程式：onload: openPDF\(\)\n +　程式：pdfForm\.submit\(\);/);
    assert.match(out, /請求：POST http:\/\/127\.0\.0\.1:\d+\/TLW\/OnlineReportServlet → 200 application\/pdf，1K，是 PDF ✅/);
    assert.match(out, /PDF（從回應拿到）：2 頁，1K，產生工具 JasperReports Library version 6\.20\.0，產生時間 2026\/12\/21 15:00:00，SHA-256 [0-9a-f]{12}/);
    assert.match(out, /點開後：列印時間 2026\/10\/24 16:40:03 → 2026\/12\/22 09:01:00（變了）、瀏覽狀態 Y（沒變）/);
    assert.match(out, /▸ 1053334890（廠送PO單）(?:\n.*)*?\n +點開後：列印時間 2026\/12\/01 15:02:11 → 2026\/12\/22 09:02:00（變了）、瀏覽狀態 Y（沒變）、驗收狀態 待出貨（沒變）/);
    assert.equal((out.match(/結果：✅ 拿到 PDF/g) || []).length, 2);

    // PDF 存在輸出資料夾，權限 600，內容就是特力回的 PDF
    const files = fs.readdirSync(dir).sort();
    assert.equal(files.length, 2);
    assert.match(files[0], /^1053334890-\d{8}-\d{6}\.pdf$/);
    for (const name of files) {
      const file = path.join(dir, name);
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      assert.equal(fs.readFileSync(file, "latin1").slice(0, 5), "%PDF-");
    }

    assert.match(out, /== 唯讀保護 ==\n沒有擋下任何請求 ✅/);
    assert.match(out, /放行的請求：POST http:\/\/127\.0\.0\.1:\d+\/TLW\/PoReport!openOnlineReport\.action（送出欄位：poNo）/);
    assert.match(out, /放行的請求：POST http:\/\/127\.0\.0\.1:\d+\/TLW\/OnlineReportServlet（送出欄位：promptcurrentUser, init, doAfterrun, report, userid, promptpdfName, saveAs）/);
    assert.match(out, /放行的請求：POST http:\/\/127\.0\.0\.1:\d+\/TLW\/DeliveryPoReport!showList\.action（送出欄位：isNewForm, startPoNo/);
    // 網頁文字（客人資料）、欄位值（帳號、檔名）、下載的檔名都不印
    assert.doesNotMatch(out, /王小明|0912345678|報表產生中|嘉義店|台北內湖店|TLW000000|PoReport\.jasper|poNo=|report\.pdf/);
    assert.doesNotMatch(out, /其他狀況/);
  });
});

test("報表服務沒有回 PDF：列出新視窗的請求，照樣再查一次比對列印時間", { skip, timeout: 180_000 }, async () => {
  await withSite({ onlineReportMode: "olr-nopdf" }, async (site, dir) => {
    const specs = parseOpenSpecs(["PoReport.action:1105707574:2026/10/24"]);
    const report = await runOrderPdfProbe({ config: { user: USER, secret: SECRET, baseUrl: site.url }, specs, outputDir: dir, log: () => {}, wait: { idle: 2_000 } });
    const out = formatProbeReport(report);
    assert.match(out, /請求：POST http:\/\/127\.0\.0\.1:\d+\/TLW\/OnlineReportServlet → 200 text\/html，1K\n +　網頁標題「報表」/);
    assert.match(out, /　表單 mainForm：.*init（hidden，空白）/);
    // 真實網站：打開 PDF 這一步不改列印時間（2026/12/22 實測）
    assert.match(out, /點開後：列印時間 2026\/10\/24 16:40:03（沒變）、瀏覽狀態 Y（沒變）\n +結果：❌ 沒有拿到 PDF/);
    assert.deepEqual(fs.readdirSync(dir), []);
    assert.equal(site.openedReports.length, 1);
    assert.deepEqual(site.reportServicePosts.map((f) => f.service), ["OnlineReportServlet"]);
    assert.match(out, /沒有擋下任何請求 ✅/);
  });
});

test("打開 PDF 直接回 PDF（沒有中間網頁）也拿得到", { skip, timeout: 180_000 }, async () => {
  await withSite({ onlineReportMode: "pdf" }, async (site, dir) => {
    const specs = parseOpenSpecs(["DeliveryPoReport.action:1053334890:2026/12/01"]);
    const report = await runOrderPdfProbe({ config: { user: USER, secret: SECRET, baseUrl: site.url }, specs, outputDir: dir, log: () => {}, wait: { idle: 3_000 } });
    const out = formatProbeReport(report);
    assert.match(out, /請求：POST http:\/\/127\.0\.0\.1:\d+\/TLW\/DeliveryPoReport!openOnlineReport\.action → 200 application\/pdf，1K，是 PDF ✅/);
    assert.match(out, /結果：✅ 拿到 PDF/);
    assert.equal(fs.readdirSync(dir).length, 1);
    assert.deepEqual(site.reportServicePosts, []);
    assert.match(out, /沒有擋下任何請求 ✅/);
  });
});

test("還沒開過的單（瀏覽狀態 N）不點開，查不到的單算失敗", { skip, timeout: 180_000 }, async () => {
  await withSite({}, async (site, dir) => {
    const specs = parseOpenSpecs(["PoReport.action:1105712675:2026/12/10", "PoReport.action:1105707574:2026/06/01"]);
    const report = await runOrderPdfProbe({ config: { user: USER, secret: SECRET, baseUrl: site.url }, specs, outputDir: dir, log: () => {} });
    const out = formatProbeReport(report);
    assert.match(out, /點開前：下單日期 2026\/12\/10、列印時間 （空白）、瀏覽狀態 N\n +結果：⏭️ 瀏覽狀態不是 Y，沒有點開（不能動到「未開啟訂單」）/);
    assert.match(out, /▸ 1105707574（訂貨單）(?:\n.*)*?\n +結果：❌ 查詢結果找不到這張 PO/);
    assert.deepEqual(site.openedReports, []);
    assert.equal(site.storePos.find((r) => r.po === "1105712675").viewed, "N");
    assert.deepEqual(fs.readdirSync(dir), []);
    assert.match(out, /沒有擋下任何請求 ✅/);
  });
});

test("PDF 包在網頁的 iframe 裡：新視窗自己 GET，拿到 PDF，網頁內容（客人資料）不印出來", { skip, timeout: 180_000 }, async () => {
  await withSite({ onlineReportMode: "html" }, async (site, dir) => {
    const specs = parseOpenSpecs(["PoReport.action:1105707574:2026/10/24"]);
    const report = await runOrderPdfProbe({ config: { user: USER, secret: SECRET, baseUrl: site.url }, specs, outputDir: dir, log: () => {}, wait: { idle: 3_000 } });
    const out = formatProbeReport(report);
    assert.match(out, /請求：POST http:\/\/127\.0\.0\.1:\d+\/TLW\/PoReport!openOnlineReport\.action → 200 text\/html，1K\n +　網頁標題「訂單列印」\n +　框架：（沒名稱） → \/TLW\/report\/viewPdf\.action\n/);
    assert.match(out, /請求：GET http:\/\/127\.0\.0\.1:\d+\/TLW\/report\/viewPdf\.action → 200 application\/pdf，1K，是 PDF ✅/);
    assert.match(out, /結果：✅ 拿到 PDF/);
    assert.doesNotMatch(out, /王小明|0912345678|SECRETTOKENVALUE|poNo=/);
    assert.equal(fs.readdirSync(dir).length, 1);
  });
});

test("唯讀保護：打開的 PDF 不是現在處理的那張 PO、或沒有在處理的單，就擋下；報表服務也一樣", { skip, timeout: 120_000 }, async () => {
  await withSite({}, async (site) => {
    let target = null;
    const config = { user: USER, secret: SECRET, baseUrl: site.url };
    const violations = await withTestriteSession(
      config,
      async ({ page, guard }) => {
        const { frame } = await queryOrderPage(page, config, "PoReport.action", { po: "1105707574", startDate: "2026/10/09", endDate: "2026/11/08" });
        // 新視窗開了以後，等表單送出被擋下（違規多一筆）再關掉
        const tryOpen = async (po) => {
          const count = guard.violations.length;
          const popup = page.context().waitForEvent("page");
          await frame.evaluate((p) => window.openOnlineReport(p), po);
          const opened = await popup;
          for (let i = 0; i < 50 && guard.violations.length === count; i++) await new Promise((r) => setTimeout(r, 100));
          await opened.close();
        };
        target = { action: "PoReport.action", po: "1105707574" };
        await tryOpen("1105712675");
        target = null;
        await tryOpen("1105707574");
        // 沒有打開過，直接送報表服務
        target = { action: "PoReport.action", po: "1105707574" };
        await frame.evaluate(() => fetch("OnLineReportService.do", { method: "POST", body: new URLSearchParams({ poNo: "1105707574", format: "pdf" }) }).catch(() => null));
        target = null;
        return guard.violations;
      },
      { allowPosts: [/^\/TLW\/PoReport\.action$/, OPEN_REPORT_POST, REPORT_SERVICE_POST], checks: openReportChecks(() => target) },
    );
    assert.equal(violations.length, 3);
    assert.match(violations[0], /PoReport!openOnlineReport\.action（打開的 PDF 不是現在處理的這張 PO）/);
    assert.match(violations[1], /（現在沒有要打開的單，卻要打開 PDF）/);
    assert.match(violations[2], /OnLineReportService\.do（還沒打開這張 PO 的 PDF，卻送到報表服務）/);
    assert.deepEqual(site.openedReports, []);
    assert.deepEqual(site.reportServicePosts, []);
    assert.equal(site.storePos.find((r) => r.po === "1105712675").viewed, "N");
  });
});

test("唯讀保護的 inspect：放行的請求由 Playwright 代送，回應先給檢查看過，頁面拿到一樣的內容；擋下的不會送出", { skip, timeout: 120_000 }, async () => {
  await withSite({}, async (site) => {
    const seen = [];
    const config = { user: USER, secret: SECRET, baseUrl: site.url };
    const result = await withTestriteSession(
      config,
      async ({ page, guard }) => {
        await page.goto(`${site.url}/TLW/PoReport.action`);
        const pageGot = await page.evaluate(async () => {
          const r = await fetch("/TLW/report/viewPdf.action?poNo=1105707574");
          return { status: r.status, type: r.headers.get("content-type"), head: (await r.text()).slice(0, 8) };
        });
        const blocked = await page.evaluate(() => fetch("/TLW/report/viewPdf.action?poNo=1", { method: "POST" }).then(() => "sent", () => "blocked"));
        return { pageGot, blocked, violations: guard.violations };
      },
      {
        inspect: [
          {
            path: /\/viewPdf\.action$/,
            when: (request) => request.method() === "GET",
            inspect: ({ request, url, status, headers, body }) => seen.push({ method: request.method(), path: url.pathname, status, type: headers["content-type"], head: body.subarray(0, 5).toString("latin1") }),
          },
        ],
      },
    );
    assert.deepEqual(seen, [{ method: "GET", path: "/TLW/report/viewPdf.action", status: 200, type: "application/pdf", head: "%PDF-" }]);
    assert.deepEqual(result.pageGot, { status: 200, type: "application/pdf", head: "%PDF-1.4" });
    assert.equal(result.blocked, "blocked");
    assert.equal(result.violations.length, 1);
    assert.ok(!site.posts.includes("POST /TLW/report/viewPdf.action"));
  });
});
