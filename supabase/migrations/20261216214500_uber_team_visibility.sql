-- Match the existing entries policy: imported trips are visible to the same team.
alter table public.uber_trips add column team_id text;

create function public.uber_set_trip_team() returns trigger
language plpgsql security invoker set search_path = '' as $$
begin
  select p.team_id into new.team_id from public.profiles p where p.id = new.user_id;
  return new;
end;
$$;

create trigger uber_trip_team before insert or update of user_id on public.uber_trips
for each row execute function public.uber_set_trip_team();
revoke all on function public.uber_set_trip_team() from public, anon, authenticated;
grant execute on function public.uber_set_trip_team() to service_role;
update public.uber_trips t set team_id = p.team_id from public.profiles p where p.id = t.user_id;

drop policy uber_trips_read_own on public.uber_trips;
create policy uber_trips_read_team on public.uber_trips for select to authenticated using (
  user_id = (select auth.uid()) or
  team_id = (select p.team_id from public.profiles p where p.id = (select auth.uid()))
);
create index uber_trips_team_date on public.uber_trips(team_id, completed_at);
