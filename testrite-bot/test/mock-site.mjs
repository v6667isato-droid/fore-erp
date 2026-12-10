// 測試用的特力後台模擬站：Keycloak 登入 → Angular 風格入口網站 → iframe 裡的舊系統頁面。
// 會記錄所有非 GET 請求，讓測試確認偵察沒有按到任何會送出的按鈕。
import http from "node:http";
import { verifySync, createGuardrails } from "otplib";

const guardrails = createGuardrails({ MIN_SECRET_BYTES: 10 });

const LEGACY_PAGES = {
  "InvPoStatusQuery.action": {
    title: "訂單狀態查詢",
    form: `
      <table class="query">
        <tr><td>下單日期</td><td><input type="text" name="poDateStart" id="poDateStart" readonly> ~ <input type="text" name="poDateEnd" id="poDateEnd" readonly></td></tr>
        <tr><td>訂單狀態</td><td><select name="poStatus" id="poStatus"><option>全部</option><option>訂單未驗收</option><option>已驗收</option></select></td></tr>
        <tr><td>廠商編號</td><td><input type="text" name="vendorNo"><input type="button" value="選擇"></td></tr>
      </table>
      <input type="hidden" name="struts.token" value="SECRETTOKENVALUE1234567890ABCDEFGHIJ">
      <input type="button" value="查詢" onclick="fetch('/tppweb/legacy/query',{method:'POST'})">
      <input type="button" value="列印" onclick="fetch('/tppweb/legacy/print',{method:'POST'})">`,
    headers: ["PO", "店別", "下單日", "驗收單號", "驗收日", "訂單狀態", "驗收金額(未稅)", "發票號", "含稅金額"],
  },
  "PayBankReport.action": {
    title: "銀行電匯對帳單",
    form: `預計匯款日期 <input type="text" name="payDateStart" readonly> 報表格式 <select name="fmt"><option>PDF</option><option>Excel</option></select>
      <button onclick="fetch('/tppweb/legacy/print',{method:'POST'})">列印</button>`,
    headers: [],
  },
  "PayReport.action": {
    title: "應付帳款對帳單",
    form: `入帳年月 <select name="ym"><option>202612</option><option>202611</option></select><button>列印</button>`,
    headers: [],
  },
  "SupplierFeeSummaryReport.action": { title: "平台交易費彙總表", form: `<button>列印</button>`, headers: [] },
  "WeeklyRateReport.action": {
    title: "每週到貨率暨延誤交貨扣款明細表",
    form: `週次 <select name="week"><option>第 38 週</option></select><button>列印</button>`,
    headers: [],
  },
  "ReportQueue.action": { title: "我的報表", form: "", headers: ["報表名稱", "狀態", "下載"] },
};

function loginPage(error) {
  return `<!doctype html><html><head><title>Log in to 特力集團 - 夥伴登入</title></head><body>
<form id="kc-form-login" action="/auth/realms/partner/login-actions/authenticate?session_code=abc&tab_id=xyz" method="post">
<input id="username" name="username" type="text"><input id="password" name="password" type="password">
${error ? '<span id="input-error" class="kc-feedback-text">Invalid username or password.</span>' : ""}
<input id="kc-login" type="submit" value="Sign In"></form></body></html>`;
}

function portalPage(user) {
  const links = Object.entries(LEGACY_PAGES)
    .map(([action, p]) => `<li><a href="#/portal/tlwhome/${action}?menuId=9">${p.title}</a></li>`)
    .join("");
  return `<!doctype html><html><head><title>特力夥伴入口網站</title></head><body>
<header>歡迎 ${user}｜本月應收 12,345</header>
<ul class="nav">
  <li><a href="#/portal/tlwhome/Home.action">首頁</a></li>
  <li class="menu"><span id="fin">財務管理</span><ul id="finsub" style="display:none">${links}</ul></li>
  <li><a href="#/portal/tlwhome/Invoice.action">發票管理</a></li>
</ul>
<iframe id="content" style="width:1200px;height:600px"></iframe>
<script>
  document.getElementById('fin').onclick = () => { const s = document.getElementById('finsub'); s.style.display = s.style.display === 'none' ? 'block' : 'none'; };
  function route() {
    const m = location.hash.match(/tlwhome\\/([^?]+)/);
    if (m) setTimeout(() => { document.getElementById('content').src = '/tppweb/legacy/' + m[1]; }, 300);
  }
  window.addEventListener('hashchange', route); route();
</script></body></html>`;
}

function legacyPage(action) {
  const p = LEGACY_PAGES[action];
  if (!p) return `<html><head><title>找不到</title></head><body>系統錯誤</body></html>`;
  const head = p.headers.length ? `<tr>${p.headers.map((h) => `<th>${h}</th>`).join("")}</tr>` : "";
  const rows = p.headers.length
    ? `<tr><td>1105679726</td><td>嘉義店</td><td>2026/08/20</td><td></td><td></td><td>訂單未驗收</td><td>13,884</td><td></td><td>14,578</td></tr>`
    : "";
  return `<!doctype html><html><head><title>${p.title}</title></head><body><h3>${p.title}</h3>${p.form}
<table class="grid">${head}${rows}</table></body></html>`;
}

/** 啟動模擬站，回傳 { url, posts, close } */
export async function startMockSite({ user, secret }) {
  const posts = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    const loggedIn = (req.headers.cookie || "").includes("SESSION=ok");
    const html = (status, body, headers = {}) => {
      res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", ...headers });
      res.end(body);
    };
    if (req.method !== "GET") posts.push(`${req.method} ${url.pathname}`);

    if (url.pathname === "/tppweb/" && req.method === "GET") {
      if (loggedIn) return html(200, portalPage(user));
      return html(302, "", { Location: "/auth/realms/partner/protocol/openid-connect/auth?client_id=csis&state=s1" });
    }
    if (url.pathname === "/auth/realms/partner/protocol/openid-connect/auth") return html(200, loginPage(false));
    if (url.pathname === "/auth/realms/partner/login-actions/authenticate" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const form = new URLSearchParams(body);
        const token = form.get("password") || "";
        const ok =
          form.get("username") === user &&
          /^\d{6}$/.test(token) &&
          verifySync({ secret, token, guardrails, epochTolerance: 30 }).valid;
        if (ok) return html(302, "", { Location: "/tppweb/", "Set-Cookie": "SESSION=ok; Path=/" });
        return html(200, loginPage(true));
      });
      return;
    }
    if (url.pathname.startsWith("/tppweb/legacy/") && req.method === "GET") {
      if (!loggedIn) return html(403, "forbidden");
      return html(200, legacyPage(url.pathname.split("/").pop()));
    }
    html(404, "not found");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    posts,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
