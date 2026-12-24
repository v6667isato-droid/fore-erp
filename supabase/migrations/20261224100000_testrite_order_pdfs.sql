-- 特力訂單 PDF（店內訂貨單、廠送PO）：fore-bot 從特力抓下來存進 ERP，每張 PO 只留最新版。
-- 只新增，不動既有的表或欄位。
--
-- 不綁 orders.id：用 PO 號對 orders.external_po_number，ERP 之後才建的訂單填上 PO 就看得到。
-- 檔案放 private bucket「testrite-order-pdfs」，路徑約定：<PO 號>/<SHA-256 前 16 碼>.pdf
--   （換新版就換路徑，避免瀏覽器或 CDN 拿到舊檔；舊版檔案由 fore-bot 刪掉）
-- 權限：
--   - 登入的員工只能讀（看 PDF）
--   - 寫入、換版、刪檔只有 fore-bot（service role，不受 RLS 限制）

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'testrite-order-pdfs',
  'testrite-order-pdfs',
  false,
  20971520,
  array['application/pdf']
)
on conflict (id) do nothing;

create table if not exists public.testrite_order_pdfs (
  id uuid primary key default gen_random_uuid(),
  po_number text not null unique check (po_number ~ '^[0-9]{10}$'),
  kind text not null check (kind in ('訂貨單', '廠送PO單')),
  storage_path text not null unique,
  file_size bigint not null check (file_size > 0 and file_size <= 20971520),
  page_count integer check (page_count is null or page_count >= 0),
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  testrite_order_date date,
  testrite_printed_at timestamptz,
  testrite_view_status text,
  version_count integer not null default 1 check (version_count >= 1),
  first_fetched_at timestamptz not null default now(),
  fetched_at timestamptz not null default now(),
  checked_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint testrite_order_pdfs_path_matches_po
    check (split_part(storage_path, '/', 1) = po_number)
);

comment on table public.testrite_order_pdfs is
  '特力訂單 PDF（店內訂貨單、廠送PO），fore-bot 從特力抓下來，每張 PO 只留最新版。用 po_number 對 orders.external_po_number。檔案在 storage bucket testrite-order-pdfs。';
comment on column public.testrite_order_pdfs.po_number is '特力 PO 號（10 位數），對 orders.external_po_number';
comment on column public.testrite_order_pdfs.kind is '訂貨單（店內訂貨，特力「訂貨單」頁）或 廠送PO單（直送客人，特力「廠送PO單」頁）';
comment on column public.testrite_order_pdfs.storage_path is 'testrite-order-pdfs bucket 內的物件路徑：<PO 號>/<SHA-256 前 16 碼>.pdf';
comment on column public.testrite_order_pdfs.sha256 is 'PDF 的 SHA-256；特力 PDF 裡的產生時間固定是範本時間，判斷有沒有新版只能比這個';
comment on column public.testrite_order_pdfs.testrite_order_date is '特力的下單日期';
comment on column public.testrite_order_pdfs.testrite_printed_at is '抓取時特力顯示的列印時間';
comment on column public.testrite_order_pdfs.testrite_view_status is '抓取時特力的瀏覽狀態（Y＝已開過；fore-bot 只抓已開過的單）';
comment on column public.testrite_order_pdfs.version_count is '抓到過幾個不同版本（內容不同才算）';
comment on column public.testrite_order_pdfs.first_fetched_at is '第一次抓到這張 PO 的時間';
comment on column public.testrite_order_pdfs.fetched_at is '現在這一版抓下來的時間';
comment on column public.testrite_order_pdfs.checked_at is '最後一次到特力確認（內容一樣也會更新）';

alter table public.testrite_order_pdfs enable row level security;

-- 員工只能讀；寫入只有 service role
revoke all on table public.testrite_order_pdfs from anon, authenticated;
grant select on table public.testrite_order_pdfs to authenticated;

drop policy if exists testrite_order_pdfs_select on public.testrite_order_pdfs;
create policy testrite_order_pdfs_select
  on public.testrite_order_pdfs for select to authenticated
  using (true);

-- Storage：登入的員工可以讀；沒有 insert／update／delete（只有 fore-bot 能放檔、換版）
drop policy if exists testrite_order_pdfs_read on storage.objects;
create policy testrite_order_pdfs_read
  on storage.objects for select to authenticated
  using (bucket_id = 'testrite-order-pdfs');
