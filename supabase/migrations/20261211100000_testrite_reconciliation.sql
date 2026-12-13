-- 特力（HOLA）對帳模組（第 3 步）：只新增，不刪改既有欄位。
-- 謝木木的通路對帳流程（order／return／adjustment、草稿→已請款→已收款）完全不變，
-- 這裡只是讓同一組表多容納特力需要的值。
--
-- 1) orders.external_po_number：通路平台的外部訂單編號（各平台共用；特力為 10 位數 PO 號）。原本只寫在 internal_notes 的自由文字裡，
--    回填見 20261211100100_backfill_orders_external_po_number.sql。
-- 2) channel_statement_lines.external_ref：明細來源（PO 號或扣款單號），對不到 ERP 訂單的行也能保留來源。
-- 3) channel_statement_lines.line_type 放寬：新增特力電匯單的五種行。
-- 4) channel_statements：status 放寬加「異常」（月結驗算不過時標記）；external_ref 當匯款的唯一鍵（冪等）。
-- 5) testrite_alerts：每日檢查的異常紀錄，避免同一個異常天天重複推播。

-- 1) orders.external_po_number
ALTER TABLE orders ADD COLUMN IF NOT EXISTS external_po_number text;
COMMENT ON COLUMN orders.external_po_number IS
  '通路平台的外部訂單編號，各平台共用（例如特力 HOLA 的 PO 號為 10 位數，其他平台如試試也可存自己的訂單編號）。不設唯一，不同平台的號碼可能重複；比對時請一併看客戶所屬通路。特力訂單由 internal_notes「訂單編號：…」回填，每日檢查與月結對帳用它對應特力資料';
CREATE INDEX IF NOT EXISTS orders_external_po_number_idx
  ON orders (external_po_number) WHERE external_po_number IS NOT NULL;

-- 2) channel_statement_lines.external_ref
ALTER TABLE channel_statement_lines ADD COLUMN IF NOT EXISTS external_ref text;
COMMENT ON COLUMN channel_statement_lines.external_ref IS
  '明細的外部來源編號：特力貨款行存 PO 號，扣款行存扣款單號或期別；對不到 ERP 訂單時仍可追溯';
CREATE INDEX IF NOT EXISTS channel_statement_lines_external_ref_idx
  ON channel_statement_lines (external_ref) WHERE external_ref IS NOT NULL;

-- 3) line_type：保留 order／return／adjustment，新增特力用的類型
--    goods 貨款（一張 PO 可能多次驗收，不受 order 的「一張訂單只能請款一次」唯一索引限制）
--    platform_fee 平台交易費代扣、setup_fee 設定費、delivery_penalty 未達交貨率扣款（含其營業稅）、
--    penalty_refund 扣款後又以折讓退回、remit_fee 匯費（固定 -10）
ALTER TABLE channel_statement_lines DROP CONSTRAINT IF EXISTS channel_statement_lines_line_type_check;
ALTER TABLE channel_statement_lines ADD CONSTRAINT channel_statement_lines_line_type_check
  CHECK (line_type IN (
    'order', 'return', 'adjustment',
    'goods', 'platform_fee', 'setup_fee', 'delivery_penalty', 'penalty_refund', 'remit_fee'
  ));

-- 4) channel_statements：status 加「異常」；external_ref 唯一鍵
ALTER TABLE channel_statements DROP CONSTRAINT IF EXISTS channel_statements_status_check;
ALTER TABLE channel_statements ADD CONSTRAINT channel_statements_status_check
  CHECK (status IN ('草稿', '已請款', '已收款', '異常'));

ALTER TABLE channel_statements ADD COLUMN IF NOT EXISTS external_ref text;
COMMENT ON COLUMN channel_statements.external_ref IS
  '外部來源的唯一鍵：特力每筆匯款存「testrite:匯款日期:電匯單總計」，同一筆匯款重跑也不會重複建立';
CREATE UNIQUE INDEX IF NOT EXISTS channel_statements_external_ref_uniq
  ON channel_statements (channel_id, external_ref) WHERE external_ref IS NOT NULL;

-- 5) testrite_alerts
CREATE TABLE IF NOT EXISTS testrite_alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN (
    'shipped_not_received',     -- A 已出貨未驗收
    'due_not_shipped',          -- B 交期快到但還沒出貨
    'received_no_invoice',      -- C 已驗收未開發票
    'missing_in_erp',           -- D 特力有、ERP 沒有
    'delivery_penalty',         -- E 新的到貨率扣款
    'cancelled_in_production'   -- F 特力已取消、ERP 仍在生產
  )),
  external_ref text NOT NULL,
  order_id uuid REFERENCES orders(id) ON DELETE SET NULL,
  message text,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  first_seen timestamptz NOT NULL DEFAULT now(),
  last_seen timestamptz NOT NULL DEFAULT now(),
  last_notified timestamptz,
  resolved_at timestamptz,
  resolved_by uuid,
  resolution text CHECK (resolution IN ('auto', 'manual')),
  created_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE testrite_alerts IS
  '特力每日檢查的異常：同一個異常（kind＋external_ref）只會有一筆未解決的紀錄。第一次出現時推播，之後每 7 天提醒一次，直到解決';
COMMENT ON COLUMN testrite_alerts.external_ref IS 'PO 號或扣款單號';
COMMENT ON COLUMN testrite_alerts.message IS '最近一次的通知文字（Telegram 那一行）';
COMMENT ON COLUMN testrite_alerts.detail IS '最近一次檢查看到的資料：店別、日期、特力狀態等';
COMMENT ON COLUMN testrite_alerts.last_seen IS '最近一次檢查仍看到這個異常的時間';
COMMENT ON COLUMN testrite_alerts.resolved_by IS '在 ERP「特力對帳」頁標記已處理的使用者（auth.users.id）；程式自動解除時為空';
COMMENT ON COLUMN testrite_alerts.resolution IS 'auto：每日檢查發現異常已消失；manual：在 ERP 頁面標記已處理';

CREATE UNIQUE INDEX IF NOT EXISTS testrite_alerts_open_uniq
  ON testrite_alerts (kind, external_ref) WHERE resolved_at IS NULL;
CREATE INDEX IF NOT EXISTS testrite_alerts_order_idx
  ON testrite_alerts (order_id) WHERE order_id IS NOT NULL;

-- 每日檢查用 service role 寫入（不受 RLS 限制）；ERP 頁面以登入使用者讀取、標記已處理
ALTER TABLE testrite_alerts ENABLE ROW LEVEL SECURITY;
CREATE POLICY testrite_alerts_authenticated_all ON testrite_alerts
  FOR ALL TO authenticated USING (true) WITH CHECK (true);
