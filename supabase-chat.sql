-- 飲控日記：朋友聊天室
-- 在 Supabase 的 SQL Editor 貼上全部內容並按 Run，執行一次即可（重複執行也安全）。
-- 需要先執行過 supabase-setup.sql。

create table if not exists public.messages (
  id bigint generated always as identity primary key,
  sender uuid not null references auth.users(id) on delete cascade,
  recipient uuid not null references auth.users(id) on delete cascade,
  body text not null check (length(body) between 1 and 500),
  created_at timestamptz not null default now(),
  read_at timestamptz,
  check (sender <> recipient)
);
create index if not exists messages_pair_idx on public.messages (least(sender, recipient), greatest(sender, recipient), created_at desc);
create index if not exists messages_unread_idx on public.messages (recipient) where read_at is null;

alter table public.messages enable row level security;

-- 只有聊天的兩個人看得到訊息
drop policy if exists "read own messages" on public.messages;
create policy "read own messages" on public.messages for select to authenticated
  using ((select auth.uid()) in (sender, recipient));

-- 只能用自己的身分、傳給已經是朋友的人
drop policy if exists "send to friends" on public.messages;
create policy "send to friends" on public.messages for insert to authenticated
  with check (sender = (select auth.uid()) and public.is_friend(sender, recipient) and read_at is null);

-- 已讀與未讀數量
create or replace function public.mark_read(p_friend uuid) returns void
language sql security definer set search_path = public as $$
  update messages set read_at = now() where recipient = auth.uid() and sender = p_friend and read_at is null;
$$;

create or replace function public.unread_counts()
returns table (fid uuid, n int)
language sql stable security definer set search_path = public as $$
  select sender, count(*)::int from messages where recipient = auth.uid() and read_at is null group by sender;
$$;

revoke execute on function public.mark_read(uuid) from public, anon;
revoke execute on function public.unread_counts() from public, anon;
grant execute on function public.mark_read(uuid) to authenticated;
grant execute on function public.unread_counts() to authenticated;

-- 即時收到新訊息（Realtime）
do $$ begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'messages') then
    alter publication supabase_realtime add table public.messages;
  end if;
end $$;
