-- 外鍵索引：只補「程式真的會用這個欄位查詢／關聯，或刪除父表時要靠它找子列」的外鍵。
-- advisor（unindexed_foreign_keys）列了 43 條，其餘多是幾頁大小的小表或幾乎不刪的父表，
-- 加索引只會增加寫入成本，先不加（清單與理由見交接說明）。
--
-- 表都很小（最大幾千列），一般 create index 只鎖一下子；套用 migration 時本來就在交易內，
-- 不能用 concurrently。

-- 訂單 ↔ 客戶：客戶頁、通路入口（/api/portal）都用 customer_id = $1 查訂單，
-- 也是刪除客戶時檢查外鍵的路徑
create index if not exists orders_customer_id_idx
  on public.orders (customer_id);

-- 訂單品項 ↔ 規格：刪除 product_variants 時檢查外鍵（NO ACTION）要靠它，否則每刪一筆掃一次 order_items
create index if not exists order_items_variant_id_idx
  on public.order_items (variant_id);

-- 生產任務：員工端以 work_order_id／employee_id 查（.eq／.in）；
-- 刪除工單時 ON DELETE SET NULL 也要靠 work_order_id 找子列（儲存訂單會重建工單）
create index if not exists production_tasks_work_order_id_idx
  on public.production_tasks (work_order_id);
create index if not exists production_tasks_employee_id_idx
  on public.production_tasks (employee_id);

-- 請假：員工端、行事曆、薪資都以 employee_id = $1 或 = any($1) 查
create index if not exists leave_requests_employee_id_idx
  on public.leave_requests (employee_id);

-- BOM：零件頁、訂單表單以 part_id .in／.eq 查用到某零件的 BOM
create index if not exists bom_lines_part_id_idx
  on public.bom_lines (part_id);

-- 退貨品項 ↔ 訂單品項：儲存訂單會刪掉重建 order_items，每刪一筆都要靠它做 ON DELETE SET NULL
create index if not exists order_return_items_order_item_id_idx
  on public.order_return_items (order_item_id);

-- 採購 ↔ 廠商名稱：廠商詳情以 vendor_name 查採購紀錄，廠商改名時 ON UPDATE 也要靠它找子列
create index if not exists purchases_vendor_name_idx
  on public.purchases (vendor_name);

-- 下面兩條在程式裡找不到查詢路徑，先不加；Telegram bot 若有用到再打開：
--   employee_tasks.employee_id：表目前 0 列，ERP 程式與 pg_stat_statements 都沒有用到
--   production_tasks.assigned_to：只在看板頁當 to-one 關聯（employees!assigned_to）帶名字，不以它篩選
-- create index if not exists employee_tasks_employee_id_idx on public.employee_tasks (employee_id);
-- create index if not exists production_tasks_assigned_to_idx on public.production_tasks (assigned_to);
