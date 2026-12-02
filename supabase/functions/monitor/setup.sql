-- The bug tracker's table. Only declan's server functions (service role) can read or write it.
create table if not exists public.error_events (
  id bigserial primary key,
  fingerprint text unique not null,
  kind text not null,
  message text not null,
  place text,
  status text not null default 'open',   -- open, fixed, ignored
  count integer not null default 1,
  users text[] not null default '{}',
  first_seen timestamptz not null default now(),
  last_seen timestamptz not null default now(),
  reopened_at timestamptz,
  resolved_at timestamptz,
  latest jsonb
);
alter table public.error_events enable row level security;
revoke all on public.error_events from anon, authenticated;
grant all on public.error_events to service_role;
grant usage, select on sequence public.error_events_id_seq to service_role;

-- Group a report into its bug: 'new' the first time, 'reopened' if it was marked fixed, otherwise 'repeat'.
create or replace function public.report_error(p_fp text, p_kind text, p_message text, p_place text, p_user text, p_latest jsonb)
returns text language plpgsql security definer set search_path = public as $$
declare r public.error_events%rowtype;
begin
  select * into r from public.error_events where fingerprint = p_fp for update;
  if not found then
    insert into public.error_events (fingerprint, kind, message, place, users, latest)
    values (p_fp, p_kind, left(p_message, 500), left(coalesce(p_place, ''), 200),
            case when coalesce(p_user, '') = '' then '{}'::text[] else array[p_user] end, p_latest)
    on conflict (fingerprint) do update set count = public.error_events.count + 1, last_seen = now();
    return 'new';
  end if;
  update public.error_events set
    count = r.count + 1,
    last_seen = now(),
    latest = p_latest,
    status = case when r.status = 'fixed' then 'open' else r.status end,
    reopened_at = case when r.status = 'fixed' then now() else r.reopened_at end,
    users = case when coalesce(p_user, '') <> '' and not (p_user = any(r.users)) and coalesce(array_length(r.users, 1), 0) < 25
                 then array_append(r.users, p_user) else r.users end
  where id = r.id;
  return case when r.status = 'fixed' then 'reopened' else 'repeat' end;
end $$;
revoke execute on function public.report_error(text, text, text, text, text, jsonb) from public, anon, authenticated;
grant execute on function public.report_error(text, text, text, text, text, jsonb) to service_role;
