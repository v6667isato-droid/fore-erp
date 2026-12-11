-- 一次性回填：從 internal_notes 擷取特力 PO 號，寫入 orders.external_po_number。
-- 範圍：通路名稱為 Hola 的客戶的訂單（含已刪除的訂單，保留對應關係，之後比對特力資料用得到）。
-- 規則：
--   - 只認「訂單編號」後面接的 10 位數，冒號可有可無、全形半形都可、前後可有空白，
--     例如「訂單編號：1053334905」「訂單編號 : 1053334574」「訂單編號:1105679726」。
--   - 同一張訂單只擷取到「一個」PO 號才回填；擷取不到或有多個不同號碼的不動，
--     列在 supabase/sql/testrite_po_backfill_report.sql 的報表裡給 Patrick 人工處理。
--   - 只填目前是空的欄位，重跑不會覆蓋人工改過的值。
-- 注意：orders 的 audit_orders 觸發器會為每張回填的訂單留一筆異動紀錄（正常）；
--       Telegram 通知只在新增訂單時觸發，回填不會推播。

WITH hola_orders AS (
  SELECT o.id, o.internal_notes
  FROM orders o
  JOIN customers c ON c.id = o.customer_id
  JOIN channels ch ON ch.id = c.channel_id
  WHERE ch.name = 'Hola'
    AND o.external_po_number IS NULL
),
found AS (
  SELECT h.id, m[1] AS po
  FROM hola_orders h
  CROSS JOIN LATERAL regexp_matches(
    coalesce(h.internal_notes, ''),
    '訂單編號\s*[:：]?\s*(\d{10})(?!\d)',
    'g'
  ) AS m
),
single AS (
  SELECT id, min(po) AS po
  FROM found
  GROUP BY id
  HAVING count(DISTINCT po) = 1
)
UPDATE orders o
SET external_po_number = s.po
FROM single s
WHERE o.id = s.id
  AND o.external_po_number IS NULL;
