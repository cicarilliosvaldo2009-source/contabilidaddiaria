-- Additive integration. Existing daily entries are never changed.
create table public.uber_connections (
  user_id uuid primary key references auth.users(id) on delete cascade,
  driver text not null check (driver in ('martin', 'osvaldo')),
  tokens_enc text not null,
  initial_from timestamptz not null,
  synced_through timestamptz,
  sync_cursor jsonb,
  lease_id uuid,
  lease_until timestamptz,
  last_sync_at timestamptz,
  last_error text,
  created_at timestamptz not null default now()
);

create table public.uber_trips (
  user_id uuid not null references auth.users(id) on delete cascade,
  trip_id text not null check (length(trip_id) between 1 and 200),
  driver text not null check (driver in ('martin', 'osvaldo')),
  completed_at timestamptz not null,
  amount numeric(14,2),
  fare_amount numeric(14,2),
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  duration_seconds integer check (duration_seconds >= 0),
  updated_at timestamptz not null default now(),
  primary key (user_id, trip_id)
);
create index uber_trips_user_date on public.uber_trips(user_id, completed_at);

create table public.uber_payments (
  user_id uuid not null references auth.users(id) on delete cascade,
  payment_id text not null,
  trip_id text,
  category text not null,
  amount numeric(14,2) not null,
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  event_at timestamptz not null,
  cash_collected numeric(14,2),
  primary key (user_id, payment_id)
);
create index uber_payments_user_trip on public.uber_payments(user_id, trip_id);

create table public.uber_pair_codes (
  user_id uuid primary key references public.uber_connections(user_id) on delete cascade,
  code_hash text not null unique,
  expires_at timestamptz not null
);
create table public.uber_devices (
  token_hash text primary key,
  user_id uuid not null references public.uber_connections(user_id) on delete cascade,
  last_trigger_at timestamptz,
  expires_at timestamptz not null
);
create index uber_devices_user on public.uber_devices(user_id);

alter table public.uber_connections enable row level security;
alter table public.uber_trips enable row level security;
alter table public.uber_payments enable row level security;
alter table public.uber_pair_codes enable row level security;
alter table public.uber_devices enable row level security;
revoke all on public.uber_connections, public.uber_trips, public.uber_payments,
  public.uber_pair_codes, public.uber_devices from public, anon, authenticated;
grant all on public.uber_connections, public.uber_trips, public.uber_payments,
  public.uber_pair_codes, public.uber_devices to service_role;
grant select on public.uber_trips to authenticated;
create policy uber_trips_read_own on public.uber_trips for select to authenticated
  using ((select auth.uid()) = user_id);

create function public.uber_claim_sync(p_user_id uuid, p_lease_id uuid)
returns setof public.uber_connections language sql security invoker
set search_path = public as $$
  update public.uber_connections set lease_id = p_lease_id, lease_until = now() + interval '2 minutes'
  where user_id = p_user_id and (lease_until is null or lease_until < now())
  returning *;
$$;

create function public.uber_recalculate(p_user_id uuid)
returns void language sql security invoker set search_path = public as $$
  update public.uber_trips t set amount = (
    select sum(p.amount) from public.uber_payments p
    where p.user_id = t.user_id and p.trip_id = t.trip_id
      and p.category = 'fare' and p.currency = t.currency
  ), updated_at = now()
  where t.user_id = p_user_id;
$$;

create function public.uber_redeem_pair(p_code_hash text, p_token_hash text)
returns boolean language plpgsql security invoker set search_path = public as $$
declare owner_id uuid;
begin
  delete from public.uber_pair_codes where code_hash = p_code_hash and expires_at > now()
    returning user_id into owner_id;
  if owner_id is null then return false; end if;
  insert into public.uber_devices(token_hash, user_id, expires_at)
    values (p_token_hash, owner_id, now() + interval '90 days');
  return true;
end;
$$;

revoke all on function public.uber_claim_sync(uuid, uuid) from public, anon, authenticated;
revoke all on function public.uber_recalculate(uuid) from public, anon, authenticated;
revoke all on function public.uber_redeem_pair(text, text) from public, anon, authenticated;
grant execute on function public.uber_claim_sync(uuid, uuid),
  public.uber_recalculate(uuid), public.uber_redeem_pair(text, text) to service_role;
