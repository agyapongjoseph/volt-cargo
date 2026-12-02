alter table public.invoices
  add column if not exists deposit_paid boolean not null default false,
  add column if not exists deposit_paid_at timestamptz;
