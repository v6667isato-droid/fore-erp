-- 特力 PO 號回填報表（唯讀，可隨時重跑）。
-- 列出需要人工處理的 Hola 訂單：
--   no_po        還沒有 external_po_number，備註裡也找不到「訂單編號」＋10 位數
--   multiple_po  備註裡有多個不同的 PO 號，回填時略過
--   duplicate_po 同一個 PO 號出現在不只一張訂單上（含已刪除的訂單）
--   mismatch     欄位已有值，但和備註裡唯一的 PO 號不同（多半是人工改過，確認一下）
-- 處理方式：到 ERP 訂單直接填「通路訂貨單號」（＝external_po_number）；或在備註補上「訂單編號：XXXXXXXXXX」，每日檢查會自動搬進欄位。

WITH hola_orders AS (
  SELECT o.id, o.order_number, o.status, o.deleted_at, o.internal_notes, o.external_po_number
  FROM orders o
  JOIN customers c ON c.id = o.customer_id
  JOIN channels ch ON ch.id = c.channel_id
  WHERE ch.name = 'Hola'
),
found AS (
  SELECT h.id, array_agg(DISTINCT m[1] ORDER BY m[1]) AS pos
  FROM hola_orders h
  CROSS JOIN LATERAL regexp_matches(
    coalesce(h.internal_notes, ''),
    '訂單編號\s*[:：]?\s*(\d{10})(?!\d)',
    'g'
  ) AS m
  GROUP BY h.id
),
issues AS (
  SELECT
    CASE
      WHEN h.external_po_number IS NULL AND f.pos IS NULL THEN 'no_po'
      WHEN h.external_po_number IS NULL AND cardinality(f.pos) > 1 THEN 'multiple_po'
      WHEN h.external_po_number IS NOT NULL AND cardinality(f.pos) = 1
           AND f.pos[1] <> h.external_po_number THEN 'mismatch'
    END AS issue,
    h.*, f.pos
  FROM hola_orders h
  LEFT JOIN found f ON f.id = h.id
)
SELECT issue, order_number, status, deleted_at IS NOT NULL AS deleted,
       external_po_number, pos AS po_in_notes, left(internal_notes, 120) AS notes
FROM issues
WHERE issue IS NOT NULL
UNION ALL
SELECT 'duplicate_po', h.order_number, h.status, h.deleted_at IS NOT NULL,
       h.external_po_number, NULL, left(h.internal_notes, 120)
FROM hola_orders h
WHERE h.external_po_number IN (
  SELECT external_po_number FROM orders
  WHERE external_po_number IS NOT NULL
  GROUP BY external_po_number HAVING count(*) > 1
)
ORDER BY 1, 2;
