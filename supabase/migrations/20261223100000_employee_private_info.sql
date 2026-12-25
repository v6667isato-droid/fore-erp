-- 員工個資（生日、身分證字號），僅 admin 可讀寫。
-- 不放 employees：該表所有登入者皆可讀寫，且 audit_employees 會把整列複製進 audit_logs。
-- 實際個資不可寫進 migration／git。

create table if not exists public.employee_private_info (
  employee_id uuid primary key references public.employees(id) on delete cascade,
  birth_date date,
  national_id text unique check (national_id ~ '^[A-Z][0-9A-Z][0-9]{8}$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.employee_private_info enable row level security;

revoke all on public.employee_private_info from anon, authenticated;
grant select, insert, update, delete on public.employee_private_info to authenticated;
grant all on public.employee_private_info to service_role;

create policy employee_private_info_admin_all on public.employee_private_info
  for all to authenticated
  using ((select public.is_leave_admin()))
  with check ((select public.is_leave_admin()));
