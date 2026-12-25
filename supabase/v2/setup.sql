-- declan 2.0: production details and deck links on posts, and the decks declan has read.
alter table public.posts add column if not exists production jsonb;
alter table public.posts add column if not exists deck_ref jsonb;

create table if not exists public.decks (
  id text primary key,            -- the Google Slides file id
  client_id text,
  platform text,
  title text,
  month text,
  snapshot jsonb,                 -- { skipped: [slide ids] }
  pulled_at timestamptz default now()
);
alter table public.decks enable row level security;
drop policy if exists "team reads decks" on public.decks;
create policy "team reads decks" on public.decks for select to authenticated using (public.is_staff());
drop policy if exists "team writes decks" on public.decks;
create policy "team writes decks" on public.decks for all to authenticated using (public.is_staff()) with check (public.is_staff());
grant select, insert, update, delete on public.decks to authenticated;
