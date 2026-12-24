// 測試用：模擬 Supabase PostgREST（每日檢查、每月對帳、簽收單上傳、訂單 PDF 用到的那幾種查詢）、Storage 下載／上傳／刪除和 Telegram Bot API。
// 資料都在記憶體裡，測試可以直接看 tables 和 telegram.messages。
import http from "node:http";
import { randomUUID } from "node:crypto";

/** 解析 in.("a","b") */
function parseIn(text) {
  const inner = text.slice(1, -1);
  const out = [];
  const re = /"((?:[^"\\]|\\.)*)"|([^,]+)/g;
  for (const m of inner.matchAll(re)) out.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, "$1") : m[2]);
  return out;
}

function matches(row, column, expr) {
  const value = row[column];
  const dot = expr.indexOf(".");
  const op = expr.slice(0, dot);
  const arg = expr.slice(dot + 1);
  const str = value === null || value === undefined ? null : String(value);
  switch (op) {
    case "eq":
      return str === arg;
    case "is":
      return arg === "null" ? value === null || value === undefined : String(value) === arg;
    case "in":
      return str !== null && parseIn(arg).includes(str);
    case "gte":
      return str !== null && str >= arg;
    case "like": {
      const re = new RegExp(`^${arg.split("*").map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
      return str !== null && re.test(str);
    }
    default:
      throw new Error(`模擬 ERP 不支援的條件：${expr}`);
  }
}

const RESERVED = new Set(["select", "order", "limit", "offset"]);

function pick(row, select) {
  if (!select || select === "*") return { ...row };
  return Object.fromEntries(select.split(",").map((c) => [c, row[c] ?? null]));
}

/**
 * storage：{ "bucket/路徑": Buffer }，GET /storage/v1/object/<bucket>/<路徑> 會回傳這些檔案；
 * POST 同一個網址會放檔（存回 storage），DELETE /storage/v1/object/<bucket>（{ prefixes }）會刪檔。
 * failStorage：['upload'、'delete'] 模擬 Storage 失敗。
 */
export async function startMockErp({ tables = {}, storage = {}, key = "test-service-key", token = "123:TEST", failTables = [], failStorage = [] } = {}) {
  const db = {
    channels: [],
    customers: [],
    orders: [],
    order_items: [],
    product_variants: [],
    product_series: [],
    testrite_alerts: [],
    channel_statements: [],
    channel_statement_lines: [],
    order_delivery_receipts: [],
    testrite_order_pdfs: [],
    ...structuredClone(tables),
  };
  const telegram = { messages: [], fail: false };
  const requests = [];

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const body = raw.toString("utf8");
    const url = new URL(req.url, "http://localhost");
    const send = (status, data) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(data === undefined ? "" : JSON.stringify(data));
    };

    // Telegram
    const tg = url.pathname.match(/^\/bot([^/]+)\/sendMessage$/);
    if (tg) {
      if (tg[1] !== token) return send(401, { ok: false, description: "Unauthorized" });
      if (telegram.fail) return send(500, { ok: false, description: "Internal Server Error" });
      const msg = JSON.parse(body);
      telegram.messages.push({ chat_id: String(msg.chat_id), text: msg.text });
      return send(200, { ok: true, result: { message_id: telegram.messages.length } });
    }

    // Storage：放檔、刪檔
    const object = url.pathname.match(/^\/storage\/v1\/object\/([^/]+)\/(.+)$/);
    if (object && req.method === "POST") {
      if (req.headers.apikey !== key) return send(401, { message: "Invalid API key" });
      const objectKey = `${decodeURIComponent(object[1])}/${object[2].split("/").map(decodeURIComponent).join("/")}`;
      requests.push({ method: "POST", table: `storage:${object[1]}`, query: object[2], auth: req.headers.authorization || null, contentType: req.headers["content-type"], upsert: req.headers["x-upsert"] || null });
      if (failStorage.includes("upload")) return send(500, { statusCode: "500", error: "internal", message: "模擬的上傳錯誤" });
      if (storage[objectKey] && req.headers["x-upsert"] !== "true") return send(409, { statusCode: "409", error: "Duplicate", message: "The resource already exists" });
      storage[objectKey] = raw;
      return send(200, { Key: objectKey });
    }
    const bucketOnly = url.pathname.match(/^\/storage\/v1\/object\/([^/]+)$/);
    if (bucketOnly && req.method === "DELETE") {
      if (req.headers.apikey !== key) return send(401, { message: "Invalid API key" });
      const bucket = decodeURIComponent(bucketOnly[1]);
      const prefixes = JSON.parse(body || "{}").prefixes || [];
      requests.push({ method: "DELETE", table: `storage:${bucket}`, query: prefixes.join(","), auth: req.headers.authorization || null });
      if (failStorage.includes("delete")) return send(500, { statusCode: "500", error: "internal", message: "模擬的刪除錯誤" });
      const removed = prefixes.filter((p) => storage[`${bucket}/${p}`]);
      for (const p of removed) delete storage[`${bucket}/${p}`];
      return send(200, removed.map((name) => ({ name, bucket_id: bucket })));
    }

    // Storage 下載
    if (object && req.method === "GET") {
      if (req.headers.apikey !== key) return send(401, { message: "Invalid API key" });
      const file = storage[`${decodeURIComponent(object[1])}/${object[2].split("/").map(decodeURIComponent).join("/")}`];
      requests.push({ method: "GET", table: `storage:${object[1]}`, query: object[2], auth: req.headers.authorization || null });
      if (!file) return send(404, { statusCode: "404", error: "not_found", message: "Object not found" });
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      return res.end(file);
    }

    // PostgREST
    const m = url.pathname.match(/^\/rest\/v1\/([a-z_]+)$/);
    if (!m || !db[m[1]]) return send(404, { message: `沒有這張表：${url.pathname}` });
    if (req.headers.apikey !== key) return send(401, { message: "Invalid API key" });
    const table = m[1];
    requests.push({ method: req.method, table, query: url.search, auth: req.headers.authorization || null });
    if (failTables.includes(table)) return send(500, { message: "模擬的資料庫錯誤" });

    const filters = [...url.searchParams].filter(([k]) => !RESERVED.has(k));
    const select = url.searchParams.get("select");
    const filtered = () => db[table].filter((row) => filters.every(([col, expr]) => matches(row, col, expr)));

    if (req.method === "GET") {
      let rows = filtered();
      const order = url.searchParams.get("order");
      if (order) rows = [...rows].sort((a, b) => String(a[order]).localeCompare(String(b[order])));
      const offset = Number(url.searchParams.get("offset") || 0);
      const limit = Number(url.searchParams.get("limit") || rows.length);
      return send(200, rows.slice(offset, offset + limit).map((r) => pick(r, select)));
    }
    if (req.method === "PATCH") {
      const patch = JSON.parse(body);
      const rows = filtered();
      for (const row of rows) Object.assign(row, patch);
      return send(200, rows.map((r) => pick(r, select)));
    }
    if (req.method === "POST") {
      const inserted = [];
      for (const input of JSON.parse(body)) {
        const row = { id: randomUUID(), created_at: new Date().toISOString(), ...input };
        if (table === "testrite_alerts") {
          Object.assign(row, {
            detail: row.detail ?? {},
            last_notified: row.last_notified ?? null,
            resolved_at: row.resolved_at ?? null,
            resolved_by: null,
            resolution: row.resolution ?? null,
          });
          // 和資料庫一樣：同一個 kind＋external_ref 只能有一筆未解決
          const dup = db.testrite_alerts.some(
            (a) => a.kind === row.kind && a.external_ref === row.external_ref && !a.resolved_at,
          );
          if (dup) return send(409, { message: "duplicate key value violates unique constraint" });
        }
        if (table === "channel_statements") {
          // 和資料庫一樣：同一個通路的 external_ref 不能重複
          const dup = row.external_ref && db.channel_statements.some((x) => x.channel_id === row.channel_id && x.external_ref === row.external_ref);
          if (dup) return send(409, { message: "duplicate key value violates unique constraint \"channel_statements_external_ref_uniq\"" });
        }
        if (table === "testrite_order_pdfs" && db.testrite_order_pdfs.some((x) => x.po_number === row.po_number)) {
          // 和資料庫一樣：一張 PO 只有一筆
          return send(409, { message: "duplicate key value violates unique constraint \"testrite_order_pdfs_po_number_key\"" });
        }
        if (table === "channel_statement_lines" && !db.channel_statements.some((x) => x.id === row.statement_id)) {
          return send(409, { message: "insert or update on table violates foreign key constraint" });
        }
        db[table].push(row);
        inserted.push(row);
      }
      return send(201, inserted);
    }
    if (req.method === "DELETE") {
      const rows = filtered();
      db[table] = db[table].filter((row) => !rows.includes(row));
      if (table === "channel_statements") db.channel_statement_lines = db.channel_statement_lines.filter((l) => !rows.some((r) => r.id === l.statement_id));
      return send(200, rows.map((r) => pick(r, select)));
    }
    return send(405, { message: "不支援的方法" });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    url,
    key,
    token,
    db,
    telegram,
    storage,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
