-- ⚠ 必須等改用 employees_admin()／my_employee_payroll() 的前端部署上線後才能套用，否則薪資相關頁面會壞。
-- 登入者只能直接讀 employees 的非敏感欄位；薪資、勞健保、匯款、股份、電話、緊急聯絡人、LINE 綁定、
-- 薪資通知信箱一律走上述函式。之後 employees 新增欄位時，預設讀不到；要開放需在此類 grant 補上。

revoke select on public.employees from anon, authenticated;
grant select (
  id, name, english_name, email, primary_role, secondary_role, employment_status, hire_date,
  created_at, deleted_at, profile_id, timeclock_uid, unpaid_leave_months,
  annual_leave_remaining, comp_leave_remaining, personal_leave_days, sick_leave_days
) on public.employees to authenticated;
