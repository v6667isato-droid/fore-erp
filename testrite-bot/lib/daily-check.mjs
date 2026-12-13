// 第 4 步：每日異常檢查的判斷邏輯（純函式，不碰網路，方便測試）。
//
// 輸入：特力「訂單狀態查詢」的資料列（fetchPoStatus 的 rows）＋ ERP 的 Hola 訂單；
//       E 另外用「應付帳款對帳單」解析出的到貨率扣款（parsePayReport 的 penalties）。
// 輸出：異常清單（findings），再和 testrite_alerts 現有紀錄比對，決定要新增、更新、自動解除、通知哪些。
//
// 異常種類（testrite_alerts.kind）：
//   A shipped_not_received    ERP 出貨超過 7 天，特力仍是「訂單未驗收」
//   C received_no_invoice     特力驗收超過 3 天，發票欄位空白
//   D missing_in_erp          特力上有（未取消）的 PO，ERP 找不到（或只有已刪除的訂單）
//   F cancelled_in_production 特力已取消，ERP 訂單還沒出貨（仍在繪圖／排程／生產／完工待出貨）
//   E delivery_penalty        應付帳款對帳單出現「未達交貨率扣款」：只在第一次出現時通知（扣款已經發生，不會自己消失），
//                             之後在 ERP 通路管理 → Hola → 對帳的「待處理異常」看；離開報表的入帳年月範圍後自動解除
//   B due_not_shipped         交期快到：特力表格沒有預計交貨日，先不做（TODO）

export const KIND = {
  A: "shipped_not_received",
  C: "received_no_invoice",
  D: "missing_in_erp",
  E: "delivery_penalty",
  F: "cancelled_in_production",
};

/** Telegram 訊息裡的順序：最重要的放前面 */
export const KIND_ORDER = [KIND.A, KIND.E, KIND.F, KIND.D, KIND.C];

export const KIND_LABEL = {
  [KIND.A]: "已出貨未驗收",
  [KIND.C]: "已驗收未開票",
  [KIND.D]: "ERP 沒有這張訂單",
  [KIND.E]: "到貨率扣款",
  [KIND.F]: "特力已取消",
};

/** 只通知一次、不做 7 天提醒的種類 */
export const NOTIFY_ONCE_KINDS = new Set([KIND.E]);

export const DEFAULTS = {
  months: 8, // 下單日期查過去 8 個月
  shippedDays: 7, // A：出貨超過 7 天
  invoiceDays: 3, // C：驗收超過 3 天
  remindDays: 7, // 同一個異常每 7 天提醒一次
  // 手動標記「已處理」後，只要異常一直都在（最近一次看到在 3 天內）就不再通知；
  // 消失超過 3 天後又出現，才當成新的異常
  continuityDays: 3,
};

/** ERP 訂單還沒出貨的狀態以外，出貨後的狀態（F 不檢查這些） */
const SHIPPED_STATUSES = new Set(["已出貨", "結案"]);

// 和 migration 回填用的規則一樣：「訂單編號」後面接 10 位數，冒號可有可無、全形半形都可
const PO_IN_NOTES = /訂單編號\s*[:：]?\s*(\d{10})(?!\d)/g;

/** 從訂單備註擷取特力 PO 號（去重複、照出現順序） */
export function extractPoNumbers(notes) {
  const found = [];
  for (const m of String(notes ?? "").matchAll(PO_IN_NOTES)) {
    if (!found.includes(m[1])) found.push(m[1]);
  }
  return found;
}

const MS_PER_DAY = 86_400_000;
const isoToUtc = (iso) => Date.UTC(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)) - 1, Number(iso.slice(8, 10)));

/** 兩個 YYYY-MM-DD 相差幾天（to − from） */
export function daysBetweenIso(from, to) {
  return Math.round((isoToUtc(to) - isoToUtc(from)) / MS_PER_DAY);
}

/** 9/2 這種短日期 */
export function shortDate(iso) {
  return iso ? `${Number(iso.slice(5, 7))}/${Number(iso.slice(8, 10))}` : "—";
}

/** 商品名稱精簡成訊息用的樣子：「CH04 搖椅」→「搖椅」、「SF01 層架 One Half Shelf」→「層架」 */
export function shortItemName(name) {
  let text = String(name ?? "").trim();
  if (!text) return "";
  text = text.replace(/^[A-Z]{1,4}\d{1,4}[A-Z]?\s+/, "");
  const cjk = text.match(/^(.*?[㐀-鿿][^\sA-Za-z]*)\s+[A-Za-z].*$/);
  if (cjk) text = cjk[1];
  return text.trim();
}

/** 一張訂單的商品摘要：最多列 3 項，其他寫「等 N 項」 */
export function describeItems(names) {
  const unique = [...new Set(names.map(shortItemName).filter(Boolean))];
  if (unique.length <= 3) return unique.join("、");
  return `${unique.slice(0, 3).join("、")}等 ${unique.length} 項`;
}

/**
 * 每日 PO 號回填：備註裡剛好只有一個 PO、欄位還是空的、而且這個 PO 沒有被其他 Hola 訂單用掉，才回填。
 * 回傳 { updates: [{ order, po }], skipped: [{ order, reason, pos }] }，不改傳進來的資料。
 */
export function planPoBackfill(orders) {
  const used = new Map();
  for (const o of orders) if (o.external_po_number) used.set(o.external_po_number, o);
  const updates = [];
  const skipped = [];
  for (const order of orders) {
    if (order.external_po_number) continue;
    const pos = extractPoNumbers(order.internal_notes);
    if (pos.length === 0) {
      skipped.push({ order, reason: "no_po", pos });
    } else if (pos.length > 1) {
      skipped.push({ order, reason: "multiple_po", pos });
    } else if (used.has(pos[0])) {
      skipped.push({ order, reason: "duplicate_po", pos, other: used.get(pos[0]) });
    } else {
      used.set(pos[0], order);
      updates.push({ order, po: pos[0] });
    }
  }
  return { updates, skipped };
}

/** 店名精簡：特力的店名都帶「HOLA」（例如「HOLA嘉義店」），報表裡前面還有店號（「1B23 HOLA嘉義店」），訊息裡都拿掉 */
export function shortStore(store) {
  return String(store ?? "").replace(/^\s*\d[0-9A-Z]{2,4}\s+/, "").replace(/^\s*HOLA\s*/i, "").trim();
}

/** 把特力資料列依 PO 分組，區分未取消／已取消 */
export function groupTestriteRows(rows) {
  const byPo = new Map();
  for (const row of rows) {
    if (!row.po_number) continue;
    if (!byPo.has(row.po_number)) byPo.set(row.po_number, { po: row.po_number, active: [], cancelled: [] });
    byPo.get(row.po_number)[row.is_cancelled ? "cancelled" : "active"].push(row);
  }
  for (const g of byPo.values()) {
    const first = g.active[0] || g.cancelled[0];
    g.store = shortStore(first.store);
    g.orderDate = [...g.active, ...g.cancelled].map((r) => r.order_date).filter(Boolean).sort()[0] || null;
    g.isCancelled = g.active.length === 0;
  }
  return byPo;
}

const isNotReceived = (row) => !row.receipt_date && /未驗收/.test(row.status || "");

/**
 * 判斷所有異常。
 * @param {object} p
 * @param {Array} p.rows        特力訂單狀態查詢的資料列
 * @param {Array} p.orders      ERP Hola 訂單（含已刪除）：{ id, order_number, status, shipped_date, deleted_at, external_po_number, items: [名稱] }
 * @param {string} p.today      台北今天 YYYY-MM-DD
 * @returns {{ findings: Array, evaluatedKinds: string[], notes: string[] }}
 */
export function evaluate({ rows, orders, today, options = {} }) {
  const opt = { ...DEFAULTS, ...options };
  const groups = groupTestriteRows(rows);
  const findings = [];
  const notes = [];

  const ordersByPo = new Map();
  for (const o of orders) {
    if (!o.external_po_number) continue;
    if (!ordersByPo.has(o.external_po_number)) ordersByPo.set(o.external_po_number, []);
    ordersByPo.get(o.external_po_number).push(o);
  }
  const liveOrder = (po) => (ordersByPo.get(po) || []).find((o) => !o.deleted_at) || null;

  // A：ERP 出貨超過 7 天，特力仍是「訂單未驗收」
  for (const order of orders) {
    if (order.deleted_at || !order.external_po_number || !order.shipped_date) continue;
    const days = daysBetweenIso(order.shipped_date, today);
    if (days <= opt.shippedDays) continue;
    const g = groups.get(order.external_po_number);
    if (!g || g.isCancelled) continue; // 查詢範圍外，或已取消（F 會處理）
    const pending = g.active.filter(isNotReceived);
    if (!pending.length) continue;
    const partial = pending.length < g.active.length;
    const items = describeItems(order.items || []);
    findings.push({
      kind: KIND.A,
      external_ref: g.po,
      order_id: order.id,
      message:
        `${g.store} PO ${g.po}${items ? ` ${items}` : ""}，ERP ${shortDate(order.shipped_date)} 出貨，` +
        `已 ${days} 天${partial ? "，還有部分" : ""}未驗收 → 聯絡店家補驗收`,
      detail: {
        store: g.store,
        order_number: order.order_number,
        shipped_date: order.shipped_date,
        days_since_shipped: days,
        testrite_status: pending[0].status,
        partial,
      },
      sortKey: -days,
    });
  }

  // C：特力驗收超過 3 天，發票欄位空白（同一張 PO 多次驗收時合併成一筆）
  for (const g of groups.values()) {
    const late = g.active.filter(
      (r) => r.receipt_date && !r.invoice_no && daysBetweenIso(r.receipt_date, today) > opt.invoiceDays,
    );
    if (!late.length) continue;
    const dates = [...new Set(late.map((r) => r.receipt_date))].sort();
    const order = liveOrder(g.po);
    findings.push({
      kind: KIND.C,
      external_ref: g.po,
      order_id: order?.id ?? null,
      message: `${g.store} PO ${g.po}，${dates.map(shortDate).join("、")} 驗收 → 開發票`,
      detail: {
        store: g.store,
        order_number: order?.order_number ?? null,
        receipts: late.map((r) => ({ receipt_no: r.receipt_no, receipt_date: r.receipt_date, status: r.status })),
        days_since_received: daysBetweenIso(dates[0], today),
      },
      sortKey: -daysBetweenIso(dates[0], today),
    });
  }

  // D：特力上有（未取消）的 PO，ERP 找不到
  for (const g of groups.values()) {
    if (g.isCancelled) continue;
    const all = ordersByPo.get(g.po) || [];
    if (all.some((o) => !o.deleted_at)) continue;
    const deleted = all[0];
    const status = g.active[0].status || "";
    findings.push({
      kind: KIND.D,
      external_ref: g.po,
      order_id: deleted?.id ?? null,
      message: deleted
        ? `${g.store} PO ${g.po}，ERP 的 ${deleted.order_number} 已刪除，特力仍是「${status}」→ 確認要復原 ERP 訂單，還是請特力取消`
        : `${g.store} PO ${g.po}，${shortDate(g.orderDate)} 下單，ERP 找不到 → 到 ERP 建立訂單，備註寫「訂單編號：${g.po}」`,
      detail: {
        store: g.store,
        order_date: g.orderDate,
        testrite_status: status,
        deleted_order_number: deleted?.order_number ?? null,
      },
      sortKey: g.orderDate ? -daysBetweenIso(g.orderDate, today) : 0,
    });
  }

  // F：特力已取消，ERP 訂單還沒出貨
  for (const g of groups.values()) {
    if (!g.isCancelled) continue;
    for (const order of ordersByPo.get(g.po) || []) {
      if (order.deleted_at || SHIPPED_STATUSES.has(order.status)) continue;
      findings.push({
        kind: KIND.F,
        external_ref: g.po,
        order_id: order.id,
        message: `${g.store} PO ${g.po}（${order.order_number}），ERP 仍是「${order.status || "—"}」→ 確認是否停工`,
        detail: {
          store: g.store,
          order_number: order.order_number,
          erp_status: order.status,
          testrite_status: g.cancelled[0].status,
        },
        sortKey: 0,
      });
    }
  }

  // 同一種異常、同一張 PO 只留一筆（例如兩張 ERP 訂單寫了同一個 PO）
  const seen = new Set();
  const unique = [];
  for (const f of findings) {
    const key = `${f.kind}|${f.external_ref}`;
    if (seen.has(key)) {
      notes.push(`${KIND_LABEL[f.kind]} PO ${f.external_ref} 對到不只一張 ERP 訂單，只通知一次`);
      continue;
    }
    seen.add(key);
    unique.push(f);
  }

  return { findings: unique, evaluatedKinds: [KIND.A, KIND.C, KIND.D, KIND.F], notes };
}

const fmtAmount = (n) => n.toLocaleString("en-US");
const ymSlash = (ym) => (ym ? ym.replace("-", "/") : "？");

/**
 * E：應付帳款對帳單裡的到貨率扣款。金額是正的（扣款後又退回）不通知，記在 notes，月對帳時處理。
 * @param {Array} penalties  parsePayReport 的 penalties
 * @param {object} p.links   penalty.key → { po, exact, candidates, row }（到貨率明細表對到的 PO）
 * @param {Array} p.orders   ERP Hola 訂單（用 PO 找訂單，連到 order_id、列出商品）
 * @returns {{ findings: Array, notes: string[] }}
 */
export function evaluatePenalties(penalties, { links = {}, orders = [] } = {}) {
  const findings = [];
  const notes = [];
  for (const p of penalties) {
    const name = p.refFull || (p.description || "").slice(0, 30);
    if (p.amount >= 0) {
      notes.push(`到貨率扣款退回：${name} ${fmtAmount(p.amount)}（入帳 ${ymSlash(p.ym)}），月對帳時處理`);
      continue;
    }
    const total = p.amount + (p.tax ?? 0);
    const link = links[p.key] || null;
    const po = link?.po || p.po || null;
    const order = po ? orders.find((o) => o.external_po_number === po && !o.deleted_at) || null : null;
    const when = `入帳 ${ymSlash(p.ym)}，${p.expected_remit_date ? `${shortDate(p.expected_remit_date)} 匯款時扣` : "預計匯款日未定"}`;
    let message;
    if (po) {
      const store = link?.row?.store ? `${shortStore(link.row.store)} ` : "";
      const items = order ? describeItems(order.items || []) : "";
      message =
        `${name}：${store}PO ${po}${items ? ` ${items}` : ""}${order ? "" : "（ERP 找不到這張訂單）"}` +
        ` ${fmtAmount(total)}${p.tax !== null ? "（含稅）" : ""}，${when} → 8 週內的訂單可申請不扣款`;
    } else {
      const maybe = link?.candidates?.length ? `，可能是 PO ${link.candidates.join("、")}` : "";
      message =
        `${name} ${fmtAmount(total)}${p.tax !== null ? "（含稅）" : ""}，${when}${maybe}` +
        ` → 到「每週到貨率暨延誤交貨扣款明細表」看是哪張 PO，8 週內的訂單可申請不扣款`;
    }
    findings.push({
      kind: KIND.E,
      external_ref: p.key,
      order_id: order?.id ?? null,
      message,
      detail: {
        ref: p.refFull,
        doc_no: p.doc_no,
        doc_date: p.doc_date,
        description: p.description,
        amount: p.amount,
        tax: p.tax,
        ym: p.ym,
        expected_remit_date: p.expected_remit_date,
        po,
        po_exact: po ? (link ? link.exact !== false : true) : null,
        po_candidates: !po && link?.candidates?.length ? link.candidates : undefined,
        // 到貨率明細表那一行（店別、交貨日、驗收、交貨率、扣款狀態），給 ERP 頁面和申請不扣款用
        weekly: link?.row
          ? Object.fromEntries(
              ["week", "store", "due_date", "receipt_date", "order_amount", "receipt_amount", "rate", "penalty", "status", "penalty_date", "reason"].map(
                (k) => [k, link.row[k] ?? null],
              ),
            )
          : undefined,
      },
      sortKey: p.doc_date ? -Date.parse(p.doc_date) : 0,
    });
  }
  return { findings, notes };
}

const daysAgoIso = (now, days) => new Date(now.getTime() - days * MS_PER_DAY).toISOString();

/**
 * 和 testrite_alerts 的現有紀錄比對。
 * @param {Array} p.findings        這次找到的異常
 * @param {string[]} p.evaluatedKinds 這次完整檢查過的種類（只有這些種類會自動解除）
 * @param {Array} p.alerts          未解決的紀錄＋最近手動標記已處理的紀錄
 * @param {Date} p.now
 * @returns {{ inserts, touches, resolves, notify, suppressed, waiting }}
 *   inserts：新異常；touches：仍存在的異常（更新 last_seen 等）；resolves：已消失、自動解除；
 *   notify：這次要通知的（新的＋到了提醒時間的；E 只通知一次）；suppressed：手動標記已處理、異常仍在，不通知；
 *   waiting：之前通知過、還沒到提醒時間（或不再提醒的 E）
 */
export function planAlerts({ findings, evaluatedKinds, alerts, now = new Date(), options = {} }) {
  const opt = { ...DEFAULTS, ...options };
  const key = (a) => `${a.kind}|${a.external_ref}`;
  const open = new Map();
  const manual = new Map();
  for (const a of alerts) {
    if (!a.resolved_at) open.set(key(a), a);
    else if (a.resolution === "manual") {
      const prev = manual.get(key(a));
      if (!prev || a.resolved_at > prev.resolved_at) manual.set(key(a), a);
    }
  }

  const nowIso = now.toISOString();
  const remindBefore = daysAgoIso(now, opt.remindDays);
  const continuousAfter = daysAgoIso(now, opt.continuityDays);
  const inserts = [];
  const touches = [];
  const notify = [];
  const suppressed = [];
  const waiting = [];
  const found = new Set();

  for (const f of findings) {
    const k = key(f);
    found.add(k);
    const fields = { message: f.message, detail: f.detail, order_id: f.order_id, last_seen: nowIso };
    const existing = open.get(k);
    if (existing) {
      touches.push({ id: existing.id, patch: fields });
      const remind = !NOTIFY_ONCE_KINDS.has(existing.kind) && existing.last_notified <= remindBefore;
      if (!existing.last_notified || remind) {
        notify.push({ finding: f, alertId: existing.id, reminder: Boolean(existing.last_notified), firstSeen: existing.first_seen });
      } else {
        waiting.push({ finding: f, alertId: existing.id });
      }
      continue;
    }
    const handled = manual.get(k);
    if (handled && handled.last_seen >= continuousAfter) {
      // 手動標記已處理、異常一直都在 → 只更新「最近一次看到」，不重新開啟、不通知
      touches.push({ id: handled.id, patch: { last_seen: nowIso } });
      suppressed.push({ finding: f, alertId: handled.id });
      continue;
    }
    inserts.push(f);
    notify.push({ finding: f, alertId: null, reminder: false, firstSeen: nowIso });
  }

  const kinds = new Set(evaluatedKinds);
  const resolves = [...open.values()].filter((a) => kinds.has(a.kind) && !found.has(key(a))).map((a) => a.id);
  return { inserts, touches, resolves, notify, suppressed, waiting };
}

const TELEGRAM_TITLE = "⚠️ 特力每日檢查";

/** 一筆異常在 Telegram 裡的那一行 */
export function formatAlertLine({ finding, reminder, firstSeen }, { today } = {}) {
  let line = `【${KIND_LABEL[finding.kind]}】${finding.message}`;
  if (reminder && firstSeen) {
    const since = today ? `，已持續 ${daysBetweenIso(firstSeen.slice(0, 10), today)} 天` : "";
    line += `（提醒：${shortDate(firstSeen.slice(0, 10))} 第一次通知${since}）`;
  }
  return line;
}

/**
 * 組 Telegram 訊息。沒有要通知的、也沒有警告就回傳 null（正常就不推播）。
 * waitingCount：之前通知過、還沒解決、這次不重複列出的筆數。
 * warnings：這次有部分沒檢查到（例如應付帳款對帳單下載失敗），放在最後。
 */
export function formatTelegram(notify, { today, waitingCount = 0, warnings = [] } = {}) {
  if (!notify.length && !warnings.length) return null;
  const rank = (f) => KIND_ORDER.indexOf(f.kind);
  const sorted = [...notify].sort(
    (a, b) => rank(a.finding) - rank(b.finding) || (a.finding.sortKey ?? 0) - (b.finding.sortKey ?? 0) ||
      a.finding.external_ref.localeCompare(b.finding.external_ref),
  );
  const lines = [TELEGRAM_TITLE, ...sorted.map((n) => formatAlertLine(n, { today }))];
  if (waitingCount && notify.length) lines.push(`（另有 ${waitingCount} 筆之前通知過、還沒解決，到提醒時間會再列出）`);
  lines.push(...warnings.map((w) => `⚠️ ${w}`));
  return lines.join("\n");
}
