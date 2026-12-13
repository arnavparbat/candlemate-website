-- ==============================================================================
-- 🕯️ CANDLEMATE STOREFRONT: HARDENED SUPABASE SCHEMA, RLS & PRIVATE STORAGE
-- ==============================================================================
-- Run this script in your Supabase SQL Editor (https://supabase.com/dashboard).
-- Server routes use SUPABASE_SERVICE_ROLE_KEY (server-only) so anon/public users
-- cannot read customer PII, tamper with orders, or overwrite catalog/receipts.

-- 1. Orders Table
create table if not exists public.orders (
  id text primary key,
  customer_name text not null,
  customer_phone text not null,
  customer_address text not null,
  items jsonb not null default '[]'::jsonb,
  total numeric not null default 0,
  status text not null default 'Payment Pending',
  payment_method text,
  payment_status text,
  transaction_id text,
  phonepe_transaction_id text,
  cashfree_order_id text,
  cashfree_payment_id text,
  paid_at timestamptz,
  tracking_token text,
  screenshot text,
  screenshot_expired boolean default false,
  screenshot_expires_at timestamptz,
  created_at timestamptz not null default now()
);

alter table public.orders add column if not exists payment_method text;
alter table public.orders add column if not exists payment_status text;
alter table public.orders add column if not exists transaction_id text;
alter table public.orders add column if not exists phonepe_transaction_id text;
alter table public.orders add column if not exists cashfree_order_id text;
alter table public.orders add column if not exists cashfree_payment_id text;
alter table public.orders add column if not exists paid_at timestamptz;
alter table public.orders add column if not exists tracking_token text;

create index if not exists idx_orders_created_at on public.orders (created_at desc);
create index if not exists idx_orders_customer_phone on public.orders (customer_phone);
create index if not exists idx_orders_phonepe_txn on public.orders (phonepe_transaction_id);

-- 2. Dedicated Products Table (replaces __SYSTEM_STORE_PRODUCTS__ hack in orders)
create table if not exists public.products (
  id text primary key,
  name text not null,
  price numeric not null check (price >= 0),
  description text default '',
  burn_time text default '',
  ingredients text default '',
  wick_size text default '',
  candle_dimensions text default '',
  fragrance text default '',
  category text not null default 'Jar candle',
  images jsonb not null default '[]'::jsonb,
  available boolean not null default true,
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- 3. Dedicated Store Settings Table (categories, upi_id, admin_password_hash)
create table if not exists public.store_settings (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now()
);

-- 4. Lock Down Row Level Security (RLS)
alter table public.orders enable row level security;
alter table public.products enable row level security;
alter table public.store_settings enable row level security;

-- Drop legacy wide-open policies on orders
drop policy if exists "Allow public order creation" on public.orders;
drop policy if exists "Allow studio dashboard order reading" on public.orders;
drop policy if exists "Allow studio dashboard order updates" on public.orders;
drop policy if exists "Allow studio dashboard order deletion" on public.orders;

-- No anon/authenticated policies on public.orders or public.store_settings:
-- All reads/writes go exclusively through authenticated Next.js API routes using SUPABASE_SERVICE_ROLE_KEY.

-- Products may be read publicly for catalog browsing; mutations are service-role only
drop policy if exists "Allow public product catalog reading" on public.products;
create policy "Allow public product catalog reading"
  on public.products
  for select
  to anon, authenticated
  using (true);

-- 5. Private Storage Bucket for Payment Proofs
insert into storage.buckets (id, name, public)
values ('payment-proofs', 'payment-proofs', false)
on conflict (id) do update set public = false;

drop policy if exists "Allow public uploads of payment screenshots" on storage.objects;
drop policy if exists "Allow public viewing of payment screenshots" on storage.objects;
drop policy if exists "Allow studio deletion of payment screenshots" on storage.objects;

-- No anon/authenticated policies on storage.objects for 'payment-proofs':
-- Server routes upload, generate short-lived signed URLs for admin, and delete via service role.

-- 6. Scheduled PII, Pending-Order & Screenshot Retention Helper
drop function if exists public.purge_expired_payment_proofs();

create or replace function public.purge_expired_payment_proofs()
returns table(purged_paths text[])
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  paths text[];
begin
  with expired as (
    update public.orders
    set screenshot = null,
        screenshot_expired = true
    where screenshot is not null
      and screenshot not like 'CASHFREE_%'
      and screenshot not like 'PHONEPE_%'
      and (
        (screenshot_expires_at is not null and screenshot_expires_at <= now())
        or (screenshot_expires_at is null and created_at <= now() - interval '3 days')
      )
    returning screenshot as old_val
  )
  select array_agg(replace(old_val, 'storage:', ''))
  into paths
  from expired
  where old_val like 'storage:%';

  -- Remove stale abandoned "Payment Pending" checkout rows older than 24 hours
  delete from public.orders
  where status = 'Payment Pending'
    and payment_status = 'PENDING'
    and created_at <= now() - interval '24 hours';

  -- Anonymize customer PII on orders older than 180 days
  update public.orders
  set customer_name = 'Archived Customer',
      customer_phone = '0000000000',
      customer_address = '[Purged per retention policy]',
      tracking_token = null
  where created_at <= now() - interval '180 days'
    and customer_address <> '[Purged per retention policy]';

  return query select coalesce(paths, array[]::text[]);
end;
$$;

revoke all on function public.purge_expired_payment_proofs() from public, anon, authenticated;
grant execute on function public.purge_expired_payment_proofs() to service_role;
