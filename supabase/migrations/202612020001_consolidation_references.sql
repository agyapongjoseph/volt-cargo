alter table public.shipments
  add column if not exists consolidation_reference text;

create index if not exists shipments_consolidation_reference_idx
  on public.shipments (consolidation_reference);
