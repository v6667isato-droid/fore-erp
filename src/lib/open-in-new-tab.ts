/**
 * 用真正的連結（<a target="_blank">）開新分頁。
 *
 * 不要用 window.open：被瀏覽器或擴充功能擋掉時按鈕會完全沒反應，也沒有任何提示。
 * 網址在畫面上就已知時，直接寫 <a href target="_blank" rel="noopener noreferrer">；
 * 只有網址要等按下後才算得出來（簽名網址、依勾選組網址、先存檔再開）才用這個函式。
 */
export function openInNewTab(url: string): void {
  const a = document.createElement("a");
  a.href = url;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  a.remove();
}
