-- 薪資單：admin 可讀寫全部；其他人（含 manager）只能讀自己的，不可寫。
-- 「自己」只認 user_profiles.employee_id（已限 admin 修改）。不要改用 is_own_employee()／
-- current_employee_id()：它們會用 employees.email／name 比對，而 employees 目前所有登入者可改，可冒充。

drop policy if exists payslips_authenticated_all on public.payslips;

create policy payslips_select_own_or_admin on public.payslips
  for select to authenticated
  using (
    (select public.is_leave_admin())
    or employee_id = (
      select up.employee_id from public.user_profiles up where up.user_id = (select auth.uid())
    )
  );
create policy payslips_admin_insert on public.payslips
  for insert to authenticated with check ((select public.is_leave_admin()));
create policy payslips_admin_update on public.payslips
  for update to authenticated
  using ((select public.is_leave_admin())) with check ((select public.is_leave_admin()));
create policy payslips_admin_delete on public.payslips
  for delete to authenticated using ((select public.is_leave_admin()));

revoke truncate on public.payslips from anon, authenticated;
