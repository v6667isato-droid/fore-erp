-- 簽收單：客戶簽收後的照片或 PDF，每張訂單可以有好幾份。
-- 只新增，不動既有的表或欄位。
--
-- 檔案放 private bucket「delivery-receipts」，路徑約定：<orders.id>/<隨機 uuid>.<副檔名>
-- 權限：
--   - 登入的員工都能上傳、檢視
--   - 只有上傳的人，或 user_profiles.role 為 admin／manager 的人能刪除
--   - 刪除是軟刪除（標記 deleted_at），檔案本身保留，員工沒有刪檔或覆蓋檔案的權限
-- testrite_* 欄位預留給之後 fore-bot 自動上傳到特力；還沒啟用，先全部留空。

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'delivery-receipts',
  'delivery-receipts',
  false,
  10485760,
  array['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif', 'application/pdf']
)
on conflict (id) do nothing;

create table if not exists public.order_delivery_receipts (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders (id) on delete cascade,
  storage_path text not null unique,
  file_name text not null,
  mime_type text not null,
  file_size bigint not null check (file_size > 0 and file_size <= 10485760),
  uploaded_by uuid default auth.uid() references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  deleted_at timestamptz,
  deleted_by uuid references auth.users (id) on delete set null,
  testrite_upload_status text check (testrite_upload_status in ('待上傳', '已上傳', '失敗')),
  testrite_uploaded_at timestamptz,
  testrite_attempts integer not null default 0,
  testrite_last_error text,
  constraint order_delivery_receipts_path_matches_order
    check (split_part(storage_path, '/', 1) = order_id::text)
);

comment on table public.order_delivery_receipts is
  '簽收單（客戶簽收的照片或 PDF）。檔案在 storage bucket delivery-receipts，刪除為軟刪除。';
comment on column public.order_delivery_receipts.storage_path is
  'delivery-receipts bucket 內的物件路徑：<order_id>/<uuid>.<副檔名>';
comment on column public.order_delivery_receipts.file_name is '上傳時的原始檔名（顯示用）';
comment on column public.order_delivery_receipts.uploaded_by is '上傳的人（auth.users.id）';
comment on column public.order_delivery_receipts.deleted_at is '軟刪除時間；有值就不顯示，檔案保留';
comment on column public.order_delivery_receipts.testrite_upload_status is
  '預留：fore-bot 上傳到特力的狀態（待上傳／已上傳／失敗）；null＝不需上傳或尚未啟用';
comment on column public.order_delivery_receipts.testrite_uploaded_at is '預留：上傳到特力並確認成功的時間';
comment on column public.order_delivery_receipts.testrite_attempts is '預留：上傳到特力的嘗試次數';
comment on column public.order_delivery_receipts.testrite_last_error is '預留：最後一次上傳到特力失敗的原因';

create index if not exists order_delivery_receipts_order_id_idx
  on public.order_delivery_receipts (order_id)
  where deleted_at is null;

create index if not exists order_delivery_receipts_testrite_pending_idx
  on public.order_delivery_receipts (created_at)
  where deleted_at is null and testrite_upload_status = '待上傳';

alter table public.order_delivery_receipts enable row level security;

-- 欄位層級權限：員工只能新增基本欄位、只能改「刪除」兩欄；testrite_* 只有 service role 能寫
revoke all on table public.order_delivery_receipts from anon, authenticated;
grant select on table public.order_delivery_receipts to authenticated;
grant insert (order_id, storage_path, file_name, mime_type, file_size, uploaded_by)
  on table public.order_delivery_receipts to authenticated;
grant update (deleted_at, deleted_by)
  on table public.order_delivery_receipts to authenticated;

drop policy if exists order_delivery_receipts_select on public.order_delivery_receipts;
create policy order_delivery_receipts_select
  on public.order_delivery_receipts for select to authenticated
  using (true);

drop policy if exists order_delivery_receipts_insert on public.order_delivery_receipts;
create policy order_delivery_receipts_insert
  on public.order_delivery_receipts for insert to authenticated
  with check (uploaded_by = auth.uid());

drop policy if exists order_delivery_receipts_soft_delete on public.order_delivery_receipts;
create policy order_delivery_receipts_soft_delete
  on public.order_delivery_receipts for update to authenticated
  using (
    deleted_at is null
    and (
      uploaded_by = auth.uid()
      or exists (
        select 1 from public.user_profiles up
        where up.user_id = auth.uid()
          and lower(trim(coalesce(up.role, ''))) in ('admin', 'manager')
      )
    )
  )
  with check (deleted_at is not null and deleted_by = auth.uid());

-- Storage：登入的員工可以上傳到「存在且未刪除的訂單」資料夾、可以讀；沒有 update／delete（不能覆蓋或刪檔）
drop policy if exists delivery_receipts_insert on storage.objects;
create policy delivery_receipts_insert
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'delivery-receipts'
    and exists (
      select 1 from public.orders o
      where o.id::text = (storage.foldername(name))[1]
        and o.deleted_at is null
    )
  );

drop policy if exists delivery_receipts_read on storage.objects;
create policy delivery_receipts_read
  on storage.objects for select to authenticated
  using (bucket_id = 'delivery-receipts');
