// 特力訂單 PDF：偵察的查詢參數、查詢區間、那一列的輸出（純函式，不開瀏覽器）
import { test } from "node:test";
import assert from "node:assert/strict";
import { PO_REPORT_QUERY_POST, QUERY_PAGES, parseQuerySpec, queryWindow } from "../lib/order-pdf.mjs";
import { formatRowFlags } from "../recon.mjs";

test("queryWindow：下單日期前後 15 天，結束日不超過今天", () => {
  const today = { y: 2026, m: 12, d: 21 };
  assert.deepEqual(queryWindow("2026/10/24", { today }), { startDate: "2026/10/09", endDate: "2026/11/08" });
  assert.deepEqual(queryWindow("2026/12/15", { today }), { startDate: "2026/11/30", endDate: "2026/12/21" });
  // 跨年、跨月
  assert.deepEqual(queryWindow("2026/01/05", { today }), { startDate: "2025/12/21", endDate: "2026/01/20" });
  assert.deepEqual(queryWindow("2026/03/01", { days: 3, today }), { startDate: "2026/02/26", endDate: "2026/03/04" });
});

test("parseQuerySpec：頁面:PO[:下單日期]", () => {
  assert.deepEqual(parseQuerySpec("PoReport.action:1105707574:2026/10/24"), { action: "PoReport.action", po: "1105707574", date: "2026/10/24" });
  assert.deepEqual(parseQuerySpec(" DeliveryPoReport.action:1053334890 "), { action: "DeliveryPoReport.action", po: "1053334890", date: "" });
  assert.throws(() => parseQuerySpec("PoReport.action"), /--query 要寫成/);
  assert.throws(() => parseQuerySpec("PoReport.action:1:2:3"), /--query 要寫成/);
  assert.throws(() => parseQuerySpec("InvPoStatusQuery.action:1105707574"), /--query 只能查/);
  assert.throws(() => parseQuerySpec("PoReport.action:110570757"), /10 碼/);
  assert.throws(() => parseQuerySpec("PoReport.action:1105707574:2026/02/30"), /YYYY\/MM\/DD/);
});

test("唯讀保護：訂貨單只放行查詢，打開 PDF、列印都不放行", () => {
  assert.ok(PO_REPORT_QUERY_POST.test("/TLW/PoReport.action"));
  assert.ok(PO_REPORT_QUERY_POST.test("/TLW/PoReport!showList.action"));
  assert.ok(!PO_REPORT_QUERY_POST.test("/TLW/PoReport!openOnlineReport.action"));
  assert.ok(!PO_REPORT_QUERY_POST.test("/TLW/PoReport!print.action"));
  for (const page of Object.values(QUERY_PAGES)) {
    assert.ok(!page.post.test("/TLW/DeliveryPoReport!openOnlineReport.action"));
    assert.ok(page.deny.test("method:print=列印"));
    assert.ok(!page.deny.test("isNewForm=N&startPoNo=1105707574&method:showList=查詢"));
  }
});

test("formatRowFlags：列出那一列，PO 號遮掉；還沒開過的單要提醒", () => {
  const out = formatRowFlags(
    {
      found: true,
      hasHeader: true,
      cells: [
        { label: "下單日期", value: "2026/10/24" },
        { label: "列印時間", value: "" },
        { label: "瀏覽狀態", value: "N" },
      ],
      click: "openOnlineReport('1105707574')",
      href: "",
      target: "",
    },
    { user: "TLW000000" },
  ).join("\n");
  assert.match(out, /下單日期：2026\/10\/24、列印時間：（空白）、瀏覽狀態：N/);
  assert.match(out, /「訂單編號」連結：點擊：openOnlineReport\('<編號>'\)/);
  assert.match(out, /瀏覽狀態不是 Y/);
  assert.doesNotMatch(out, /1105707574/);

  assert.match(formatRowFlags({ found: false }).join("\n"), /結果頁找不到這張 PO/);
  assert.match(formatRowFlags(null).join("\n"), /結果頁找不到這張 PO/);
  const plain = formatRowFlags({ found: true, hasHeader: true, cells: [{ label: "瀏覽狀態", value: "Y" }], click: "", href: "PoPdf.action?poNo=1105707574", target: "_blank" }).join("\n");
  assert.match(plain, /網址：PoPdf\.action；target=_blank/);
  assert.doesNotMatch(plain, /瀏覽狀態不是 Y|1105707574/);
});
