// 輸出前的遮蔽工具：log 和偵察結果都不能出現帳號、金額、token 或網址參數。

/** 只留網址的來源、路徑和 hash 路由，去掉 query string 和 jsessionid（可能帶 session 或 token） */
export function stripUrl(raw) {
  if (!raw) return "";
  const value = String(raw);
  // 相對網址（例如選單的 "#/portal/tlwhome/X.action?a=1"）
  if (!/^[a-z][a-z0-9+.-]*:/i.test(value)) {
    return value.split("?")[0].replace(/;jsessionid=[^/#?]*/gi, "");
  }
  try {
    const url = new URL(value);
    if (url.protocol === "about:" || url.protocol === "data:" || url.protocol === "blob:") return url.protocol;
    const pathname = url.pathname.replace(/;jsessionid=[^/]*/gi, "");
    const hash = url.hash.split("?")[0];
    return `${url.origin}${pathname}${hash}`;
  } catch {
    return "(無法解析的網址)";
  }
}

/** 壓縮空白，並遮掉帳號、金額（有千分位的數字）、像 token 的長字串 */
export function redactText(raw, { user } = {}) {
  let text = String(raw ?? "").replace(/\s+/g, " ").trim();
  if (user) text = text.split(user).join("<帳號>");
  text = text.replace(/[A-Za-z0-9_-]{32,}/g, "<token>");
  text = text.replace(/[-−]?\d{1,3}(?:,\d{3})+(?:\.\d+)?/g, "<金額>");
  return text;
}
