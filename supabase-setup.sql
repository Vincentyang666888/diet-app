-- 飲控日記：朋友功能的資料庫設定
-- 在 Supabase 的 SQL Editor 貼上全部內容並按 Run，執行一次即可（重複執行也安全）。

-- ===== 資料表 =====
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  nickname text not null default '',
  friend_code text unique not null,
  share_level text not null default 'all' check (share_level in ('all','meals','kcal')),
  created_at timestamptz not null default now()
);

create table if not exists public.days (
  user_id uuid not null references auth.users(id) on delete cascade,
  day date not null,
  items jsonb not null default '[]',
  ex jsonb not null default '[]',
  goal int not null default 0,
  kcal int not null default 0,
  ex_kcal int not null default 0,
  updated_at bigint not null default 0,
  primary key (user_id, day)
);

create table if not exists public.private_state (
  user_id uuid primary key references auth.users(id) on delete cascade,
  data jsonb not null default '{}',
  updated_at bigint not null default 0
);

create table if not exists public.friendships (
  id bigint generated always as identity primary key,
  requester uuid not null references auth.users(id) on delete cascade,
  addressee uuid not null references auth.users(id) on delete cascade,
  status text not null default 'pending' check (status in ('pending','accepted')),
  created_at timestamptz not null default now(),
  unique (requester, addressee),
  check (requester <> addressee)
);

-- ===== 權限（RLS）：每個人只能讀寫自己的資料，朋友的資料只能透過下面的函式讀 =====
alter table public.profiles enable row level security;
alter table public.days enable row level security;
alter table public.private_state enable row level security;
alter table public.friendships enable row level security;

drop policy if exists "own profile" on public.profiles;
create policy "own profile" on public.profiles for all to authenticated
  using (id = (select auth.uid())) with check (id = (select auth.uid()));

drop policy if exists "own days" on public.days;
create policy "own days" on public.days for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

drop policy if exists "own private" on public.private_state;
create policy "own private" on public.private_state for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

drop policy if exists "see own friendships" on public.friendships;
create policy "see own friendships" on public.friendships for select to authenticated
  using ((select auth.uid()) in (requester, addressee));
drop policy if exists "remove own friendships" on public.friendships;
create policy "remove own friendships" on public.friendships for delete to authenticated
  using ((select auth.uid()) in (requester, addressee));
-- 新增與接受邀請都走下面的函式，不開放直接寫入

-- ===== 函式 =====
create or replace function public.is_friend(a uuid, b uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from friendships
    where status = 'accepted' and ((requester = a and addressee = b) or (requester = b and addressee = a)));
$$;

create or replace function public.ensure_profile(p_nickname text default null) returns public.profiles
language plpgsql security definer set search_path = public as $$
declare me uuid := auth.uid(); r profiles; code text;
begin
  if me is null then raise exception 'not signed in'; end if;
  select * into r from profiles where id = me;
  if found then
    if p_nickname is not null and length(trim(p_nickname)) > 0 then
      update profiles set nickname = left(trim(p_nickname), 30) where id = me returning * into r;
    end if;
    return r;
  end if;
  loop
    code := upper(substr(translate(md5(random()::text || clock_timestamp()::text), '01', ''), 1, 6));
    exit when length(code) = 6 and not exists (select 1 from profiles where friend_code = code);
  end loop;
  insert into profiles (id, nickname, friend_code) values (me, left(coalesce(trim(p_nickname), ''), 30), code) returning * into r;
  return r;
end $$;

create or replace function public.send_friend_request(p_code text) returns text
language plpgsql security definer set search_path = public as $$
declare me uuid := auth.uid(); other uuid;
begin
  if me is null then raise exception 'not signed in'; end if;
  select id into other from profiles where friend_code = upper(trim(p_code));
  if other is null then return 'not_found'; end if;
  if other = me then return 'self'; end if;
  if exists (select 1 from friendships where requester = me and addressee = other) then return 'already'; end if;
  -- 對方已經邀請過我：直接成為朋友
  update friendships set status = 'accepted' where requester = other and addressee = me;
  if found then return 'accepted'; end if;
  insert into friendships (requester, addressee) values (me, other);
  return 'sent';
end $$;

create or replace function public.respond_friend_request(p_id bigint, p_accept boolean) returns void
language plpgsql security definer set search_path = public as $$
begin
  if p_accept then
    update friendships set status = 'accepted' where id = p_id and addressee = auth.uid() and status = 'pending';
  else
    delete from friendships where id = p_id and addressee = auth.uid();
  end if;
end $$;

create or replace function public.friends_overview(p_day date)
returns table (fid uuid, nickname text, status text, incoming boolean, req_id bigint, kcal int, goal int, ex_kcal int)
language sql stable security definer set search_path = public as $$
  select o.other, p.nickname, f.status, (f.addressee = auth.uid()), f.id,
         coalesce(d.kcal, 0), coalesce(d.goal, 0), coalesce(d.ex_kcal, 0)
  from friendships f
  cross join lateral (select case when f.requester = auth.uid() then f.addressee else f.requester end as other) o
  join profiles p on p.id = o.other
  left join days d on d.user_id = o.other and d.day = p_day and f.status = 'accepted'
  where auth.uid() in (f.requester, f.addressee)
  order by f.status desc, p.nickname;
$$;

create or replace function public.friend_day(p_fid uuid, p_day date) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare pr profiles; d days; its jsonb;
begin
  if not is_friend(auth.uid(), p_fid) then raise exception 'not friends'; end if;
  select * into pr from profiles where id = p_fid;
  select * into d from days where user_id = p_fid and day = p_day;
  its := coalesce(d.items, '[]'::jsonb);
  if pr.share_level = 'meals' then
    select coalesce(jsonb_agg(x - 'photo'), '[]'::jsonb) into its from jsonb_array_elements(its) x;
  end if;
  return jsonb_build_object(
    'nickname', pr.nickname, 'share', pr.share_level,
    'kcal', coalesce(d.kcal, 0), 'goal', coalesce(d.goal, 0), 'ex_kcal', coalesce(d.ex_kcal, 0),
    'items', case when pr.share_level = 'kcal' then '[]'::jsonb else its end,
    'ex', case when pr.share_level = 'kcal' then '[]'::jsonb else coalesce(d.ex, '[]'::jsonb) end);
end $$;

revoke execute on function public.is_friend(uuid, uuid) from public, anon;
revoke execute on function public.ensure_profile(text) from public, anon;
revoke execute on function public.send_friend_request(text) from public, anon;
revoke execute on function public.respond_friend_request(bigint, boolean) from public, anon;
revoke execute on function public.friends_overview(date) from public, anon;
revoke execute on function public.friend_day(uuid, date) from public, anon;
grant execute on function public.is_friend(uuid, uuid) to authenticated;
grant execute on function public.ensure_profile(text) to authenticated;
grant execute on function public.send_friend_request(text) to authenticated;
grant execute on function public.respond_friend_request(bigint, boolean) to authenticated;
grant execute on function public.friends_overview(date) to authenticated;
grant execute on function public.friend_day(uuid, date) to authenticated;

-- ===== 照片（私人儲存空間，只有本人和分享等級為「全部」時的朋友看得到）=====
insert into storage.buckets (id, name, public) values ('meal-photos', 'meal-photos', false)
  on conflict (id) do nothing;

drop policy if exists "meal photos own write" on storage.objects;
create policy "meal photos own write" on storage.objects for insert to authenticated
  with check (bucket_id = 'meal-photos' and (storage.foldername(name))[1] = (select auth.uid())::text);
drop policy if exists "meal photos own delete" on storage.objects;
create policy "meal photos own delete" on storage.objects for delete to authenticated
  using (bucket_id = 'meal-photos' and (storage.foldername(name))[1] = (select auth.uid())::text);
drop policy if exists "meal photos read" on storage.objects;
create or replace function public.can_see_photos(p_owner text) returns boolean
language sql stable security definer set search_path = public as $$
  select p_owner = auth.uid()::text or exists (select 1 from profiles p
    where p.id::text = p_owner and p.share_level = 'all' and is_friend(auth.uid(), p.id));
$$;
revoke execute on function public.can_see_photos(text) from public, anon;
grant execute on function public.can_see_photos(text) to authenticated;
create policy "meal photos read" on storage.objects for select to authenticated
  using (bucket_id = 'meal-photos' and public.can_see_photos((storage.foldername(name))[1]));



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
