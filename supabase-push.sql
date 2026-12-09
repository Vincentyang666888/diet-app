-- 飲控 App：聊天推播通知設定（第 23 版）
-- 在 Supabase → SQL Editor 貼上整份執行即可。可以重複執行。
-- 這份也包含聊天室的設定（如果之前還沒跑 supabase-chat.sql，這次一起完成）。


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

-- ===== 推播通知 =====
create extension if not exists pg_net with schema extensions;

-- 每支手機的推播訂閱
create table if not exists public.push_subs (
  endpoint text primary key,
  user_id uuid not null references auth.users on delete cascade,
  p256dh text not null,
  auth text not null,
  created_at timestamptz not null default now()
);
create index if not exists push_subs_user_idx on public.push_subs (user_id);
alter table public.push_subs enable row level security;
drop policy if exists "own push subs" on public.push_subs;
create policy "own push subs" on public.push_subs for select to authenticated using (user_id = (select auth.uid()));

-- 推播金鑰與內部密碼（只有雲端程式讀得到，App 讀不到）
create table if not exists public.push_config (
  id int primary key default 1 check (id = 1),
  secret text not null,
  vapid jsonb,
  public_key text
);
alter table public.push_config enable row level security;
revoke all on public.push_config from anon, authenticated;
insert into public.push_config (id, secret)
values (1, md5(random()::text || clock_timestamp()::text) || md5(random()::text || clock_timestamp()::text))
on conflict (id) do nothing;

-- App 用：儲存／刪除這支手機的訂閱（同一支手機換帳號時會改到新帳號）
create or replace function public.save_push_sub(p_endpoint text, p_p256dh text, p_auth text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  if p_endpoint !~ '^https://' or length(p_endpoint) > 1000 then raise exception 'bad endpoint'; end if;
  insert into push_subs (endpoint, user_id, p256dh, auth) values (p_endpoint, auth.uid(), p_p256dh, p_auth)
  on conflict (endpoint) do update set user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth, created_at = now();
end $$;
create or replace function public.delete_push_sub(p_endpoint text)
returns void language sql security definer set search_path = public as $$
  delete from push_subs where endpoint = p_endpoint and user_id = auth.uid();
$$;
revoke execute on function public.save_push_sub(text, text, text) from public, anon;
revoke execute on function public.delete_push_sub(text) from public, anon;
grant execute on function public.save_push_sub(text, text, text) to authenticated;
grant execute on function public.delete_push_sub(text) to authenticated;

-- 有新訊息時，呼叫雲端程式 push 送通知
create or replace function public.notify_push() returns trigger
language plpgsql security definer set search_path = public, extensions as $$
declare s text;
begin
  if exists (select 1 from push_subs where user_id = new.recipient) then
    select secret into s from push_config where id = 1;
    perform net.http_post(
      url := 'https://mrzukrlhnrtzkhvnrxbd.supabase.co/functions/v1/push',
      body := jsonb_build_object('message_id', new.id),
      headers := jsonb_build_object('Content-Type', 'application/json', 'x-push-secret', s)
    );
  end if;
  return new;
exception when others then
  return new; -- 推播失敗也不能影響傳訊息
end $$;
revoke execute on function public.notify_push() from public, anon, authenticated;
drop trigger if exists messages_push on public.messages;
create trigger messages_push after insert on public.messages for each row execute function public.notify_push();
