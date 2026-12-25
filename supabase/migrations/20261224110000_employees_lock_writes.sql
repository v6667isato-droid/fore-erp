-- employees：寫入僅 admin；讀取維持所有登入者（多處頁面需顯示同事姓名）。
-- 擋掉竄改匯款帳號／月薪，以及改 email／name 冒充他人（is_own_employee 等會用來比對身分）。
-- 請假、加班、調薪等 RPC 為 security definer，LINE 綁定走 service_role，均不受影響。

drop policy if exists employees_authenticated_all on public.employees;

create policy employees_select on public.employees
  for select to authenticated using (true);
create policy employees_admin_insert on public.employees
  for insert to authenticated with check ((select public.is_leave_admin()));
create policy employees_admin_update on public.employees
  for update to authenticated
  using ((select public.is_leave_admin())) with check ((select public.is_leave_admin()));
create policy employees_admin_delete on public.employees
  for delete to authenticated using ((select public.is_leave_admin()));

revoke truncate on public.employees from anon, authenticated;
