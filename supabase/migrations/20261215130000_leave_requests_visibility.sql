-- 請假紀錄可見範圍
--
-- 之前：leave_requests_authenticated_all（ALL，true）——每個登入者都看得到、改得到所有人的所有假單，
--       包含假別、事由、附件。
-- 之後：
--   - 假單本身（leave_requests）：admin 看全部；其他人只看自己的（public.is_own_employee，與加班單相同的「本人」判斷）
--   - 行事曆：同仁「已核准」的休假只公開上個月、這個月、下個月（台北時間），
--     透過 public.calendar_approved_leaves() 取得，只給姓名與日期、天數，不給假別、事由、附件。
--     本人的假與 admin 看到的照舊有假別、不限月份。
--   - 新增：自己的待審假單（status = 'pending'），或 admin
--   - 修改／刪除：僅 admin（核准、撤銷走 approve_leave_request／revoke_leave_request，
--     這兩個是 security definer，不受影響；Telegram bot 用 service role，也不受影響）
--
-- manager 與一般員工相同（照需求：只有 admin 看得到全部假單與假別）。

-- ---------------------------------------------------------------------------
-- 行事曆用：與 p_start..p_end 有重疊的已核准假單
-- ---------------------------------------------------------------------------
create or replace function public.calendar_approved_leaves(p_start date, p_end date)
returns table (
  id uuid,
  employee_id uuid,
  employee_name text,
  leave_type text,
  total_days numeric,
  start_date date,
  end_date date
)
language sql
stable
security definer
set search_path = ''
as $$
  with me as (
    select
      (select auth.uid()) as uid,
      exists (
        select 1 from public.user_profiles up
        where up.user_id = (select auth.uid())
          and lower(trim(coalesce(up.role, ''))) = 'admin'
      ) as is_admin
  ),
  -- 公開範圍：上個月 1 號 ～ 下個月最後一天（台北時間）
  win as (
    select
      (date_trunc('month', now() at time zone 'Asia/Taipei') - interval '1 month')::date as ws,
      (date_trunc('month', now() at time zone 'Asia/Taipei') + interval '2 months' - interval '1 day')::date as we
  ),
  approved as (
    select
      lr.id,
      lr.employee_id,
      lr.leave_type,
      lr.total_days,
      lr.start_date,
      lr.end_date,
      (me.is_admin or public.is_own_employee(lr.employee_id)) as full_access,
      win.ws,
      win.we
    from public.leave_requests lr
    cross join me
    cross join win
    where me.uid is not null
      and lower(trim(coalesce(lr.status, ''))) in ('approved', '已核准', '核准')
      and lr.start_date <= p_end
      and lr.end_date >= p_start
  )
  select
    a.id,
    a.employee_id,
    e.name::text,
    case when a.full_access then a.leave_type::text end,
    a.total_days,
    case when a.full_access then a.start_date else greatest(a.start_date, a.ws) end,
    case when a.full_access then a.end_date else least(a.end_date, a.we) end
  from approved a
  left join public.employees e on e.id = a.employee_id
  where a.full_access
     -- 同仁的假：只露出落在公開範圍內、而且在查詢區間裡的那幾天
     or greatest(a.start_date, a.ws, p_start) <= least(a.end_date, a.we, p_end);
$$;

comment on function public.calendar_approved_leaves(date, date) is
  '行事曆用已核准假單：本人與 admin 有假別、不限月份；同仁只公開上個月～下個月，且不含假別、事由';

revoke all on function public.calendar_approved_leaves(date, date) from public, anon;
grant execute on function public.calendar_approved_leaves(date, date) to authenticated;

-- ---------------------------------------------------------------------------
-- leave_requests 本表
-- ---------------------------------------------------------------------------
drop policy if exists leave_requests_authenticated_all on public.leave_requests;

create policy leave_requests_select on public.leave_requests
  for select to authenticated
  using (
    exists (
      select 1 from public.user_profiles up
      where up.user_id = (select auth.uid())
        and lower(trim(coalesce(up.role, ''))) = 'admin'
    )
    or public.is_own_employee(employee_id)
  );

create policy leave_requests_insert on public.leave_requests
  for insert to authenticated
  with check (
    exists (
      select 1 from public.user_profiles up
      where up.user_id = (select auth.uid())
        and lower(trim(coalesce(up.role, ''))) = 'admin'
    )
    or (status = 'pending' and public.is_own_employee(employee_id))
  );

create policy leave_requests_admin_update on public.leave_requests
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

create policy leave_requests_admin_delete on public.leave_requests
  for delete to authenticated
  using (
    exists (
      select 1 from public.user_profiles up
      where up.user_id = (select auth.uid())
        and lower(trim(coalesce(up.role, ''))) = 'admin'
    )
  );
