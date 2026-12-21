-- PharmaMart Neon PostgreSQL schema (dedicated project only)
create extension if not exists pgcrypto;
create table if not exists public.organisations (
  id uuid primary key default gen_random_uuid(), name text not null, slug text not null unique,
  country_code text not null default 'GH', currency_code text not null default 'GHS', created_at timestamptz not null default now()
);
create table if not exists public.branches (
  id uuid primary key default gen_random_uuid(), organisation_id uuid not null references public.organisations(id) on delete cascade,
  code text not null, name text not null, address text, phone text, active boolean not null default true,
  created_at timestamptz not null default now(), unique (organisation_id, id), unique (organisation_id, code)
);
create table if not exists public.app_users (
  id uuid primary key default gen_random_uuid(), organisation_id uuid not null references public.organisations(id) on delete cascade,
  username text not null, full_name text not null, password_salt text not null, password_hash text not null,
  role text not null default 'owner' check (role in ('owner','manager','pharmacist','technician','cashier','storekeeper','accountant','mart_attendant')),
  active boolean not null default true, force_password_change boolean not null default false, last_login_at timestamptz,
  created_at timestamptz not null default now(), unique (organisation_id, id)
);
create unique index if not exists app_users_org_username_lower_uq on public.app_users (organisation_id, lower(username));
create table if not exists public.branch_access (
  organisation_id uuid not null, branch_id uuid not null, user_id uuid not null, primary key (branch_id, user_id),
  foreign key (organisation_id, branch_id) references public.branches(organisation_id, id) on delete cascade,
  foreign key (organisation_id, user_id) references public.app_users(organisation_id, id) on delete cascade
);
create table if not exists public.sync_records (
  organisation_id uuid not null references public.organisations(id) on delete cascade, branch_id uuid not null,
  store_name text not null check (store_name in ('products','sales','customers','expenses','suppliers','batches','purchases','journals','journalEntries','prescriptions','controlled','adr','branches','customerPayments','supplierPayments','claims','returns','stockMovements')),
  record_key text not null, payload jsonb not null default '{}'::jsonb, updated_at timestamptz not null default now(), deleted_at timestamptz,
  primary key (organisation_id, branch_id, store_name, record_key),
  foreign key (organisation_id, branch_id) references public.branches(organisation_id, id) on delete cascade
);
create index if not exists sync_records_branch_store_updated_idx on public.sync_records (organisation_id, branch_id, store_name, updated_at);
create table if not exists public.audit_events (
  id uuid primary key default gen_random_uuid(), organisation_id uuid not null references public.organisations(id) on delete cascade,
  branch_id uuid, actor_id uuid, event_type text not null, entity_type text, entity_id text, details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists audit_events_org_created_idx on public.audit_events (organisation_id, created_at desc);
