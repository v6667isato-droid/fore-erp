-- RLS 效能：auth.uid() 改成 (select auth.uid())，並合併同一動作的多條 permissive policy。
-- 只改寫法，不改權限：每條 policy 的判斷條件與原本逐字相同（含有無 trim、::text 轉型），
-- 合併的 policy 是把原本 OR 在一起的條件寫進同一條。
--
-- 為什麼：
--   - auth.uid() 直接寫在 policy 裡，Postgres 會對每一列重算一次（advisor: auth_rls_initplan，共 10 條）；
--     包成 (select auth.uid()) 後整個查詢只算一次。
--   - 同一張表、同一個動作有兩條以上 permissive policy 時，每一列都要把每一條都跑過
--     （advisor: multiple_permissive_policies，共 4 組）。
--
-- 權限對照（套用前後要一致）：
--   attendance_logs        看：admin 全部、其他人只看自己（user_profiles.employee_id）；寫：僅 admin
--   audit_logs             看：僅 admin
--   overtime_requests      看：admin／manager 全部、其他人只看自己；新增：自己的 pending 申請
--   makeup_punch_requests  看：admin／manager 全部、其他人只看自己；新增：自己的 pending 申請
--   order_delivery_receipts 新增：uploaded_by 必須是自己；軟刪除：上傳者本人或 admin／manager
--   intake_learning_rules  修改：僅 admin
--   work_orders            登入者全開（work_orders_authenticated_all 不動）

-- ---------------------------------------------------------------------------
-- attendance_logs
-- 原本：attendance_logs_admin_all（ALL，admin）＋ attendance_logs_select_own（SELECT，本人）
-- SELECT 同時命中兩條 → 拆成「一條 SELECT（admin OR 本人）」＋「admin 的 INSERT／UPDATE／DELETE」。
-- ---------------------------------------------------------------------------
drop policy if exists attendance_logs_admin_all on public.attendance_logs;
drop policy if exists attendance_logs_select_own on public.attendance_logs;

create policy attendance_logs_select on public.attendance_logs
  for select to authenticated
  using (
    exists (
      select 1 from public.user_profiles up
      where up.user_id = (select auth.uid())
        and lower(trim(coalesce(up.role, ''))) = 'admin'
    )
    or exists (
      select 1 from public.user_profiles up
      where up.user_id = (select auth.uid())
        and up.employee_id is not null
        and up.employee_id::text = attendance_logs.employee_id::text
    )
  );

create policy attendance_logs_admin_insert on public.attendance_logs
  for insert to authenticated
  with check (
    exists (
      select 1 from public.user_profiles up
      where up.user_id = (select auth.uid())
        and lower(trim(coalesce(up.role, ''))) = 'admin'
    )
  );

create policy attendance_logs_admin_update on public.attendance_logs
  for update to authenticated
  using (
    exists (
      select 1 from public.user_profiles up
      where up.user_id = (select auth.uid())
        and lower(trim(coalesce(up.role, ''))) = 'admin'
    )
  )
  with check (
    exists (
      select 1 from public.user_profiles up
      where up.user_id = (select auth.uid())
        and lower(trim(coalesce(up.role, ''))) = 'admin'
    )
  );

create policy attendance_logs_admin_delete on public.attendance_logs
  for delete to authenticated
  using (
    exists (
      select 1 from public.user_profiles up
      where up.user_id = (select auth.uid())
        and lower(trim(coalesce(up.role, ''))) = 'admin'
    )
  );

-- ---------------------------------------------------------------------------
-- audit_logs：只換寫法（原本就沒有 trim，照舊）
-- ---------------------------------------------------------------------------
alter policy audit_logs_admin_select on public.audit_logs
  using (
    exists (
      select 1 from public.user_profiles p
      where p.user_id = (select auth.uid())
        and lower(coalesce(p.role, '')) = 'admin'
    )
  );

-- ---------------------------------------------------------------------------
-- overtime_requests：兩條 SELECT 合併成一條（admin／manager OR 本人）
-- is_own_employee() 是 security definer、本身不吃列以外的參數，維持原樣
-- ---------------------------------------------------------------------------
drop policy if exists overtime_requests_select_admin_manager on public.overtime_requests;
drop policy if exists overtime_requests_select_own on public.overtime_requests;

create policy overtime_requests_select on public.overtime_requests
  for select to authenticated
  using (
    exists (
      select 1 from public.user_profiles up
      where up.user_id = (select auth.uid())
        and lower(trim(coalesce(up.role, ''))) = any (array['admin', 'manager'])
    )
    or public.is_own_employee(employee_id)
  );

-- ---------------------------------------------------------------------------
-- makeup_punch_requests：新增 policy 換寫法；兩條 SELECT 合併成一條
-- ---------------------------------------------------------------------------
alter policy makeup_punch_requests_insert_own on public.makeup_punch_requests
  with check (
    status = 'pending'
    and exists (
      select 1 from public.user_profiles up
      where up.user_id = (select auth.uid())
        and up.employee_id = makeup_punch_requests.employee_id
    )
  );

drop policy if exists makeup_punch_requests_select_admin_manager on public.makeup_punch_requests;
drop policy if exists makeup_punch_requests_select_own on public.makeup_punch_requests;

create policy makeup_punch_requests_select on public.makeup_punch_requests
  for select to authenticated
  using (
    exists (
      select 1 from public.user_profiles up
      where up.user_id = (select auth.uid())
        and lower(trim(coalesce(up.role, ''))) = any (array['admin', 'manager'])
    )
    or exists (
      select 1 from public.user_profiles up
      where up.user_id = (select auth.uid())
        and up.employee_id = makeup_punch_requests.employee_id
    )
  );

-- ---------------------------------------------------------------------------
-- order_delivery_receipts：只換寫法
-- ---------------------------------------------------------------------------
alter policy order_delivery_receipts_insert on public.order_delivery_receipts
  with check (uploaded_by = (select auth.uid()));

alter policy order_delivery_receipts_soft_delete on public.order_delivery_receipts
  using (
    deleted_at is null
    and (
      uploaded_by = (select auth.uid())
      or exists (
        select 1 from public.user_profiles up
        where up.user_id = (select auth.uid())
          and lower(trim(coalesce(up.role, ''))) = any (array['admin', 'manager'])
      )
    )
  )
  with check (
    deleted_at is not null
    and deleted_by = (select auth.uid())
  );

-- ---------------------------------------------------------------------------
-- intake_learning_rules：只換寫法（原本就沒有 trim，照舊）
-- ---------------------------------------------------------------------------
alter policy intake_rules_update_admin on public.intake_learning_rules
  using (
    exists (
      select 1 from public.user_profiles p
      where p.user_id = (select auth.uid())
        and lower(coalesce(p.role, '')) = 'admin'
    )
  )
  with check (
    exists (
      select 1 from public.user_profiles p
      where p.user_id = (select auth.uid())
        and lower(coalesce(p.role, '')) = 'admin'
    )
  );

-- ---------------------------------------------------------------------------
-- work_orders：移除冗餘的 work_orders_update_own_assignee
-- work_orders_authenticated_all（ALL，using true / check true）已讓所有登入者可改任何工單，
-- policy 之間是 OR，這條指派人 policy 不會多放行或少擋任何一列（見 20260718110000 的註解）。
-- 之後若要改成 docs/RLS_POLICY_PLAN.md 的「較嚴格替代」（寫入僅 admin／manager、員工只能改自己的工單），
-- 再依 20260430100000_work_orders_update_own_assignee.sql 重建這條即可。
-- ---------------------------------------------------------------------------
drop policy if exists work_orders_update_own_assignee on public.work_orders;
