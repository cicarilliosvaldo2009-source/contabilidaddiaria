-- Keep cash reported by Uber separate from its net payout to avoid double counting.
alter table public.uber_trips add column cash_collected numeric(14,2);

create or replace function public.uber_recalculate(p_user_id uuid)
returns void language sql security invoker set search_path = public as $$
  update public.uber_trips t set (amount, cash_collected) = (
    select sum(p.amount), sum(p.cash_collected) from public.uber_payments p
    where p.user_id = t.user_id and p.trip_id = t.trip_id
      and p.category = 'fare' and p.currency = t.currency
  ), updated_at = now()
  where t.user_id = p_user_id;
$$;
