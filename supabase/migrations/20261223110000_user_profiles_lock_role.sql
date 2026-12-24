-- 修補提權漏洞：原 user_profiles_authenticated_all 讓任何登入者可把自己的 role 改成 admin。
-- 讀取維持所有登入者可讀；新增／刪除僅 admin；非 admin 只能改自己那列的 theme
-- （role、employee_id、extra_pages、email 等皆影響權限或身分對應，一律鎖住）。

create or replace function public.user_profiles_guard_update()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if current_user in ('authenticated', 'anon')
     and not public.is_leave_admin()
     and (to_jsonb(new) - 'theme') is distinct from (to_jsonb(old) - 'theme') then
    raise exception '只有管理員可以修改帳號角色與權限' using errcode = '42501';
  end if;
  return new;
end;
$$;

drop trigger if exists user_profiles_guard_update on public.user_profiles;
create trigger user_profiles_guard_update
  before update on public.user_profiles
  for each row execute function public.user_profiles_guard_update();

drop policy if exists user_profiles_authenticated_all on public.user_profiles;

create policy user_profiles_select on public.user_profiles
  for select to authenticated using (true);
create policy user_profiles_admin_insert on public.user_profiles
  for insert to authenticated with check ((select public.is_leave_admin()));
create policy user_profiles_update_own_or_admin on public.user_profiles
  for update to authenticated
  using (user_id = (select auth.uid()) or (select public.is_leave_admin()))
  with check (user_id = (select auth.uid()) or (select public.is_leave_admin()));
create policy user_profiles_admin_delete on public.user_profiles
  for delete to authenticated using ((select public.is_leave_admin()));

revoke truncate on public.user_profiles from anon, authenticated;
