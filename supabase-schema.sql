-- ==============================================================================
-- 🕯️ CANDLEMATE STOREFRONT: HARDENED SUPABASE SCHEMA & RLS
-- ==============================================================================
-- Run this script in your Supabase SQL Editor (https://supabase.com/dashboard).
-- Server routes use SUPABASE_SERVICE_ROLE_KEY (server-only) so anon/public users
-- cannot read customer PII, tamper with orders, or overwrite catalog/settings.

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

-- Remove legacy screenshot payment columns
alter table public.orders drop column if exists screenshot;
alter table public.orders drop column if exists screenshot_expired;
alter table public.orders drop column if exists screenshot_expires_at;

create index if not exists idx_orders_created_at on public.orders (created_at desc);
create index if not exists idx_orders_customer_phone on public.orders (customer_phone);
create index if not exists idx_orders_phonepe_txn on public.orders (phonepe_transaction_id);

-- 2. Dedicated Products Table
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

-- 3. Dedicated Store Settings Table (categories, upi_id, admin_password_hash, session_version)
create table if not exists public.store_settings (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now()
);

-- 4. Lock Down Row Level Security (RLS)
alter table public.orders enable row level security;
alter table public.products enable row level security;
alter table public.store_settings enable row level security;

drop policy if exists "Allow public order creation" on public.orders;
drop policy if exists "Allow studio dashboard order reading" on public.orders;
drop policy if exists "Allow studio dashboard order updates" on public.orders;
drop policy if exists "Allow studio dashboard order deletion" on public.orders;

-- Products may be read publicly for catalog browsing; mutations are service-role only
drop policy if exists "Allow public product catalog reading" on public.products;
create policy "Allow public product catalog reading"
  on public.products
  for select
  to anon, authenticated
  using (true);

-- Clean up any legacy payment-proofs storage policies
drop policy if exists "Allow public uploads of payment screenshots" on storage.objects;
drop policy if exists "Allow public viewing of payment screenshots" on storage.objects;
drop policy if exists "Allow studio deletion of payment screenshots" on storage.objects;

-- 5. Scheduled PII & Stale Pending-Order Retention Helper
drop function if exists public.purge_expired_payment_proofs();
drop function if exists public.purge_expired_orders();

create or replace function public.purge_expired_orders()
returns table(deleted_pending_count bigint, anonymized_count bigint)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_deleted bigint := 0;
  v_anonymized bigint := 0;
begin
  -- Remove stale abandoned "Payment Pending" checkout rows older than 24 hours
  delete from public.orders
  where status = 'Payment Pending'
    and payment_status = 'PENDING'
    and created_at <= now() - interval '24 hours';
  get diagnostics v_deleted = row_count;

  -- Anonymize customer PII on orders older than 180 days
  update public.orders
  set customer_name = 'Archived Customer',
      customer_phone = '0000000000',
      customer_address = '[Purged per retention policy]',
      tracking_token = null
  where created_at <= now() - interval '180 days'
    and customer_address <> '[Purged per retention policy]';
  get diagnostics v_anonymized = row_count;

  return query select v_deleted, v_anonymized;
end;
$$;

revoke all on function public.purge_expired_orders() from public, anon, authenticated;
grant execute on function public.purge_expired_orders() to service_role;
