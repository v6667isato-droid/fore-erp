-- 收回 employees 敏感欄位讀取權（20261224130000）的前置：先提供替代的讀取函式。純新增。
-- employees_admin()：admin 讀完整 employees，其他人得到 0 列。前端用 supabase.rpc("employees_admin").select(...)。
-- my_employee_payroll()：本人的月薪與勞健保自付。只認 user_profiles.employee_id。

create or replace function public.employees_admin()
returns setof public.employees
language sql stable security definer
set search_path = public
as $$
  select e.* from public.employees e where (select public.is_leave_admin());
$$;

create or replace function public.my_employee_payroll()
returns table (
  employee_id uuid,
  monthly_wage numeric,
  labor_employee_burden numeric,
  health_employee_burden numeric,
  health_employee_burden_number integer
)
language sql stable security definer
set search_path = public
as $$
  select e.id, e.monthly_wage, e.labor_employee_burden, e.health_employee_burden, e.health_employee_burden_number
  from public.user_profiles up
  join public.employees e on e.id = up.employee_id
  where up.user_id = auth.uid();
$$;

revoke all on function public.employees_admin() from public, anon;
revoke all on function public.my_employee_payroll() from public, anon;
grant execute on function public.employees_admin() to authenticated, service_role;
grant execute on function public.my_employee_payroll() to authenticated, service_role;
