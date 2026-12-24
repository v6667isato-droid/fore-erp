// ERP（Supabase）存取：直接呼叫 PostgREST（/rest/v1），不另外裝 supabase-js。
// 用 service role key（只放在 fore-bot 主機的 .env，不會出現在前端），錯誤訊息不印 key。

export class ErpError extends Error {
  /** @param {boolean} retryable 連不上、逾時、5xx、429：等一下再試可能就好了 */
  constructor(message, retryable = false) {
    super(message);
    this.name = "ErpError";
    this.retryable = retryable;
  }
}

/** 讀取（GET）失敗時重試的等待時間：連不上或逾時就等 3 秒、10 秒各再試一次 */
const RETRY_WAITS = [3_000, 10_000];

const PAGE_SIZE = 1000; // Supabase 預設一次最多回 1000 筆
const IN_CHUNK = 50; // in.(...) 一次最多帶幾個值，避免網址太長

const chunks = (values, size = IN_CHUNK) =>
  Array.from({ length: Math.ceil(values.length / size) }, (_, i) => values.slice(i * size, (i + 1) * size));

/** PostgREST in.(...) 的值：一律加雙引號，裡面的引號和反斜線跳脫 */
export function inList(values) {
  return `in.(${values.map((v) => `"${String(v).replace(/(["\\])/g, "\\$1")}"`).join(",")})`;
}

/**
 * @param {object} p
 * @param {string} p.url  Supabase 專案網址，例如 https://xxxx.supabase.co
 * @param {string} p.key  service role key（舊的 JWT 格式或新的 sb_secret_ 格式都可以）
 * @param {number[]} [p.retryWaits]  GET 重試前等幾毫秒（測試用 [0, 0]）
 * @param {(message: string) => void} [p.onRetry]  重試時的訊息（預設印到 stderr）
 */
export function createErpClient({ url, key, fetchImpl = fetch, retryWaits = RETRY_WAITS, onRetry = (m) => console.error(m) }) {
  if (!url || !key) throw new ErpError("ERP 連線沒有設定 SUPABASE_URL 或 SUPABASE_SERVICE_ROLE_KEY");
  const base = `${url.replace(/\/+$/, "")}/rest/v1`;
  const headers = { apikey: key, "Content-Type": "application/json" };
  // 舊格式的 key 是 JWT，要放 Authorization；新格式（sb_secret_）只放 apikey
  if (key.startsWith("eyJ")) headers.Authorization = `Bearer ${key}`;
  const hide = (text) => String(text ?? "").split(key).join("<key>");

  /**
   * 讀取（GET）遇到連不上、逾時、5xx、429 會自動重試（Supabase 偶爾會卡一下）；
   * 寫入不重試，避免第一次其實寫進去了又寫一次。
   */
  async function request(method, table, options = {}) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await requestOnce(method, table, options);
      } catch (error) {
        if (method !== "GET" || !error.retryable || attempt >= retryWaits.length) throw error;
        const wait = retryWaits[attempt];
        onRetry(`${error.message}，${Math.round(wait / 1000)} 秒後重試（第 ${attempt + 1} 次）`);
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    }
  }

  async function requestOnce(method, table, { query = {}, body, prefer } = {}) {
    const qs = new URLSearchParams(query).toString();
    let res;
    try {
      res = await fetchImpl(`${base}/${table}${qs ? `?${qs}` : ""}`, {
        method,
        headers: prefer ? { ...headers, Prefer: prefer } : headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      throw new ErpError(`ERP 連不上（${method} ${table}）：${hide(error.cause?.code || error.message)}`, true);
    }
    let text;
    try {
      text = await res.text();
    } catch (error) {
      // 讀回應讀到一半逾時或斷線
      throw new ErpError(`ERP 連不上（${method} ${table}）：${hide(error.cause?.code || error.message)}`, true);
    }
    if (!res.ok) {
      let detail = text;
      try {
        const json = JSON.parse(text);
        detail = [json.message, json.details, json.hint].filter(Boolean).join("；");
      } catch {
        // 不是 JSON 就用原文
      }
      throw new ErpError(`ERP ${method} ${table} 失敗（HTTP ${res.status}）：${hide(detail).slice(0, 300)}`, res.status >= 500 || res.status === 429);
    }
    return text ? JSON.parse(text) : null;
  }

  /** 讀全部（自動分頁）。query 要帶 order，分頁才穩定 */
  async function selectAll(table, query) {
    const out = [];
    for (let offset = 0; ; offset += PAGE_SIZE) {
      const rows = await request("GET", table, { query: { ...query, limit: String(PAGE_SIZE), offset: String(offset) } });
      out.push(...rows);
      if (rows.length < PAGE_SIZE) return out;
    }
  }

  /** column in (values) 的查詢，值太多時分批 */
  async function selectIn(table, column, values, query = {}) {
    const unique = [...new Set(values.filter((v) => v !== null && v !== undefined))];
    const out = [];
    for (const part of chunks(unique)) out.push(...(await selectAll(table, { ...query, [column]: inList(part) })));
    return out;
  }

  /** 從 Storage 下載檔案（private bucket 也可以，service role 有權限），回傳 Buffer */
  async function download(bucket, objectPath) {
    const encoded = String(objectPath).split("/").map(encodeURIComponent).join("/");
    const target = `${url.replace(/\/+$/, "")}/storage/v1/object/${encodeURIComponent(bucket)}/${encoded}`;
    let res;
    let body;
    try {
      res = await fetchImpl(target, { headers: { apikey: key, ...(headers.Authorization ? { Authorization: headers.Authorization } : {}) }, signal: AbortSignal.timeout(60_000) });
      body = Buffer.from(await res.arrayBuffer());
    } catch (error) {
      throw new ErpError(`ERP 檔案下載連不上（${bucket}）：${hide(error.cause?.code || error.message)}`, true);
    }
    if (!res.ok) {
      let detail = body.toString("utf8");
      try {
        const json = JSON.parse(detail);
        detail = [json.message, json.error].filter(Boolean).join("；");
      } catch {
        // 不是 JSON 就用原文
      }
      throw new ErpError(`ERP 檔案下載失敗（${bucket}，HTTP ${res.status}）：${hide(detail).slice(0, 200)}`, res.status >= 500 || res.status === 429);
    }
    return body;
  }

  const storageHeaders = () => ({ apikey: key, ...(headers.Authorization ? { Authorization: headers.Authorization } : {}) });

  async function storageError(res, what, bucket) {
    let detail = "";
    try {
      detail = await res.text();
      const json = JSON.parse(detail);
      detail = [json.message, json.error].filter(Boolean).join("；");
    } catch {
      // 不是 JSON 就用原文
    }
    return new ErpError(`ERP 檔案${what}失敗（${bucket}，HTTP ${res.status}）：${hide(detail).slice(0, 200)}`, res.status >= 500 || res.status === 429);
  }

  /**
   * 上傳檔案到 Storage（service role 不受 bucket 的 RLS 限制）。同一路徑已有檔案時覆蓋（x-upsert）。
   * 寫入不重試，失敗就丟錯，由呼叫端決定要不要清掉。
   */
  async function upload(bucket, objectPath, body, { contentType = "application/octet-stream" } = {}) {
    const encoded = String(objectPath).split("/").map(encodeURIComponent).join("/");
    const target = `${url.replace(/\/+$/, "")}/storage/v1/object/${encodeURIComponent(bucket)}/${encoded}`;
    let res;
    try {
      res = await fetchImpl(target, {
        method: "POST",
        headers: { ...storageHeaders(), "Content-Type": contentType, "x-upsert": "true", "cache-control": "3600" },
        body,
        signal: AbortSignal.timeout(120_000),
      });
    } catch (error) {
      throw new ErpError(`ERP 檔案上傳連不上（${bucket}）：${hide(error.cause?.code || error.message)}`, true);
    }
    if (!res.ok) throw await storageError(res, "上傳", bucket);
    await res.text().catch(() => "");
  }

  /** 刪掉 Storage 裡的檔案；回傳真的刪掉的路徑 */
  async function removeObjects(bucket, objectPaths) {
    if (!objectPaths.length) return [];
    const target = `${url.replace(/\/+$/, "")}/storage/v1/object/${encodeURIComponent(bucket)}`;
    let res;
    try {
      res = await fetchImpl(target, {
        method: "DELETE",
        headers: { ...storageHeaders(), "Content-Type": "application/json" },
        body: JSON.stringify({ prefixes: objectPaths }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      throw new ErpError(`ERP 檔案刪除連不上（${bucket}）：${hide(error.cause?.code || error.message)}`, true);
    }
    if (!res.ok) throw await storageError(res, "刪除", bucket);
    const text = await res.text().catch(() => "");
    try {
      const rows = JSON.parse(text);
      return Array.isArray(rows) ? rows.map((r) => r.name).filter(Boolean) : [];
    } catch {
      return [];
    }
  }

  return {
    selectAll,
    selectIn,
    download,
    upload,
    removeObjects,
    insert: (table, rows) => request("POST", table, { body: rows, prefer: "return=representation" }),
    update: (table, query, patch) => request("PATCH", table, { query, body: patch, prefer: "return=representation" }),
    remove: (table, query) => request("DELETE", table, { query, prefer: "return=representation" }),
  };
}

export const HOLA_CHANNEL_NAME = "Hola";

/** Hola 通路的 id（channels.name = 'Hola'） */
export async function loadHolaChannelId(erp) {
  const channels = await erp.selectAll("channels", { select: "id", name: `eq.${HOLA_CHANNEL_NAME}`, order: "id" });
  if (!channels.length) throw new ErpError(`ERP 找不到名稱是「${HOLA_CHANNEL_NAME}」的通路`);
  if (channels.length > 1) throw new ErpError(`ERP 有 ${channels.length} 個名稱是「${HOLA_CHANNEL_NAME}」的通路，不知道用哪一個`);
  return channels[0].id;
}

/**
 * 讀 ERP 的 Hola 訂單（含已刪除的，比對特力資料用得到）和每張訂單的商品名稱。
 * 回傳 [{ id, order_number, status, payment_status, shipped_date, deleted_at, internal_notes, external_po_number,
 *        items: [名稱], channel_total }]
 * channel_total：給 HOLA 的含稅金額（channel_unit_price × 數量 加總）；有商品沒填通路價就是 null
 */
export async function loadHolaOrders(erp) {
  const channelId = await loadHolaChannelId(erp);
  const customers = await erp.selectIn("customers", "channel_id", [channelId], { select: "id", order: "id" });
  if (!customers.length) return [];
  const orders = await erp.selectIn("orders", "customer_id", customers.map((c) => c.id), {
    select: "id,order_number,status,payment_status,shipped_date,deleted_at,internal_notes,external_po_number",
    order: "id",
  });
  const items = await erp.selectIn("order_items", "order_id", orders.map((o) => o.id), {
    select: "order_id,custom_name,variant_id,line_order,quantity,channel_unit_price",
    order: "id",
  });
  const variants = await erp.selectIn("product_variants", "id", items.map((i) => i.variant_id), {
    select: "id,series_id",
    order: "id",
  });
  const series = await erp.selectIn("product_series", "id", variants.map((v) => v.series_id), {
    select: "id,series_name",
    order: "id",
  });
  const seriesName = new Map(series.map((s) => [s.id, s.series_name]));
  const variantName = new Map(variants.map((v) => [v.id, seriesName.get(v.series_id) || ""]));
  const itemsByOrder = new Map();
  const totalByOrder = new Map();
  for (const item of [...items].sort((a, b) => (a.line_order ?? 0) - (b.line_order ?? 0))) {
    const name = item.custom_name || variantName.get(item.variant_id) || "";
    if (!itemsByOrder.has(item.order_id)) itemsByOrder.set(item.order_id, []);
    if (name) itemsByOrder.get(item.order_id).push(name);
    const price = item.channel_unit_price === null || item.channel_unit_price === undefined ? null : Number(item.channel_unit_price);
    const prev = totalByOrder.has(item.order_id) ? totalByOrder.get(item.order_id) : 0;
    totalByOrder.set(item.order_id, prev === null || price === null ? null : prev + Math.round(price * Number(item.quantity ?? 1)));
  }
  return orders
    .map((o) => ({ ...o, items: itemsByOrder.get(o.id) || [], channel_total: totalByOrder.has(o.id) ? totalByOrder.get(o.id) : null }))
    .sort((a, b) => a.order_number.localeCompare(b.order_number));
}

/**
 * 之前建立過的特力對帳單（external_ref 是「testrite:…」）和裡面的貨款：
 * { statements: [{ id, external_ref, statement_month, paid_date, status, created_at }], goodsByPo: Map<PO, 已收金額> }
 */
export async function loadTestriteStatements(erp, channelId) {
  const statements = await erp.selectAll("channel_statements", {
    select: "id,external_ref,statement_month,paid_date,status,created_at",
    channel_id: `eq.${channelId}`,
    external_ref: "like.testrite:*",
    order: "id",
  });
  const lines = await erp.selectIn("channel_statement_lines", "statement_id", statements.map((s) => s.id), {
    select: "statement_id,external_ref,amount",
    line_type: "eq.goods",
    order: "id",
  });
  const goodsByPo = new Map();
  for (const l of lines) if (l.external_ref) goodsByPo.set(l.external_ref, (goodsByPo.get(l.external_ref) || 0) + Number(l.amount));
  return { statements, goodsByPo };
}

/**
 * 寫入一筆特力對帳單和明細。明細寫失敗就把剛建立的對帳單刪掉（和謝木木的產生對帳單一樣），不留半套資料。
 * 同一筆匯款已經有了（external_ref 唯一鍵衝突）回傳 { existed: true }。
 */
export async function saveStatement(erp, channelId, built, notes) {
  let statement;
  try {
    [statement] = await erp.insert("channel_statements", [
      {
        channel_id: channelId,
        statement_month: built.statement_month,
        status: built.status,
        total_amount: built.total_amount,
        paid_amount: built.paid_amount,
        paid_date: built.remit_date,
        notes,
        external_ref: built.external_ref,
      },
    ]);
  } catch (error) {
    if (/HTTP 409|duplicate key/.test(error.message)) return { existed: true };
    throw error;
  }
  try {
    await erp.insert(
      "channel_statement_lines",
      built.lines.map((l) => ({ statement_id: statement.id, ...l })),
    );
  } catch (error) {
    await erp.remove("channel_statements", { id: `eq.${statement.id}`, select: "id" }).catch(() => {});
    throw error;
  }
  return { id: statement.id, existed: false };
}

/** 訂單標記「已結清」（只改 payment_status，和謝木木的登錄收款一樣）。呼叫端已經排除已結清的訂單 */
export async function markOrdersPaid(erp, orderIds) {
  const done = [];
  for (const part of chunks(orderIds)) {
    const rows = await erp.update("orders", { id: inList(part), select: "id" }, { payment_status: "已結清" });
    done.push(...rows.map((r) => r.id));
  }
  return done;
}

/** 回填一張訂單的 PO 號；只在欄位還是空的時候寫，回傳是否真的寫入 */
export async function saveOrderPo(erp, orderId, po) {
  const rows = await erp.update(
    "orders",
    { id: `eq.${orderId}`, external_po_number: "is.null", select: "id" },
    { external_po_number: po },
  );
  return rows.length === 1;
}

/** 未解決的異常＋最近手動標記已處理的異常（判斷「已處理後異常仍在」要用） */
export async function loadAlerts(erp, { manualSince }) {
  const select = "id,kind,external_ref,order_id,first_seen,last_seen,last_notified,resolved_at,resolution";
  const open = await erp.selectAll("testrite_alerts", { select, resolved_at: "is.null", order: "id" });
  const manual = await erp.selectAll("testrite_alerts", {
    select,
    resolution: "eq.manual",
    last_seen: `gte.${manualSince}`,
    order: "id",
  });
  return [...open, ...manual];
}

/** 已經對到 PO 的到貨率扣款（E）：external_ref → PO。這些不用再下載到貨率明細表查 */
export async function loadPenaltyPos(erp) {
  const rows = await erp.selectAll("testrite_alerts", { select: "external_ref,detail", kind: "eq.delivery_penalty", order: "id" });
  return new Map(rows.filter((r) => r.detail?.po).map((r) => [r.external_ref, r.detail.po]));
}

/**
 * 把 planAlerts 的結果寫回 testrite_alerts。
 * 回傳新增後的 id 對照（kind|external_ref → id），通知成功後用來更新 last_notified。
 */
export async function applyAlertPlan(erp, plan, { now }) {
  const nowIso = now.toISOString();
  const newIds = new Map();
  if (plan.inserts.length) {
    const rows = await erp.insert(
      "testrite_alerts",
      plan.inserts.map((f) => ({
        kind: f.kind,
        external_ref: f.external_ref,
        order_id: f.order_id,
        message: f.message,
        detail: f.detail,
        first_seen: nowIso,
        last_seen: nowIso,
      })),
    );
    for (const r of rows) newIds.set(`${r.kind}|${r.external_ref}`, r.id);
  }
  for (const t of plan.touches) await erp.update("testrite_alerts", { id: `eq.${t.id}`, select: "id" }, t.patch);
  for (const ids of chunks(plan.resolves)) {
    await erp.update(
      "testrite_alerts",
      { id: inList(ids), resolved_at: "is.null", select: "id" },
      { resolved_at: nowIso, resolution: "auto" },
    );
  }
  return newIds;
}

/** 通知送出後，記下通知時間 */
export async function markNotified(erp, ids, { now }) {
  for (const part of chunks(ids)) {
    await erp.update("testrite_alerts", { id: inList(part), select: "id" }, { last_notified: now.toISOString() });
  }
}
