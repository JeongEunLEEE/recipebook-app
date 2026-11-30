-- 우리집 레시피북 (공개용) — Supabase 초기 설정
-- SQL Editor > + > Create a new snippet 에 전부 붙여넣고 Run. 여러 번 실행해도 안전해요.
-- 구조: 가입한 사람마다 레시피북(books)이 하나씩 생기고, 짝꿍은 초대 코드로 같은 레시피북에 들어와요.
--       모든 기록(docs)과 사진(photos/<레시피북id>/...)은 레시피북 단위로 분리돼서 다른 레시피북에서는 절대 안 보여요.

create extension if not exists pgcrypto;

-- 1) 레시피북
create table if not exists public.books (
  id uuid primary key default gen_random_uuid(),
  name text not null default '우리집',
  invite_code text not null unique default upper(substr(encode(gen_random_bytes(6), 'hex'), 1, 8)),
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now()
);
alter table public.books enable row level security;

-- 2) 사람 ↔ 레시피북 (한 사람은 레시피북 하나)
create table if not exists public.profiles (
  user_id uuid primary key references auth.users on delete cascade,
  book_id uuid not null references public.books on delete cascade,
  name text,
  joined_at timestamptz not null default now()
);
alter table public.profiles enable row level security;

create or replace function public.my_book() returns uuid
language sql stable security definer set search_path = public as $$
  select book_id from public.profiles where user_id = auth.uid();
$$;

drop policy if exists "read my book" on public.books;
drop policy if exists "rename my book" on public.books;
create policy "read my book"   on public.books for select to authenticated using (id = public.my_book());
create policy "rename my book" on public.books for update to authenticated using (id = public.my_book()) with check (id = public.my_book());

drop policy if exists "read book members" on public.profiles;
drop policy if exists "update my profile" on public.profiles;
create policy "read book members" on public.profiles for select to authenticated using (user_id = auth.uid() or book_id = public.my_book());
create policy "update my profile" on public.profiles for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid() and book_id = public.my_book());

-- 3) 레시피북 만들기 / 초대 코드로 참여 / 초대 코드 새로 만들기
create or replace function public.create_book(p_book_name text, p_my_name text) returns uuid
language plpgsql security definer set search_path = public as $$
declare b uuid;
begin
  if auth.uid() is null then raise exception 'login required'; end if;
  select book_id into b from public.profiles where user_id = auth.uid();
  if b is not null then return b; end if;
  insert into public.books (name, created_by) values (coalesce(nullif(trim(p_book_name), ''), '우리집'), auth.uid()) returning id into b;
  insert into public.profiles (user_id, book_id, name) values (auth.uid(), b, nullif(trim(p_my_name), ''));
  return b;
end $$;

create or replace function public.join_book(p_code text, p_my_name text) returns uuid
language plpgsql security definer set search_path = public as $$
declare b uuid;
begin
  if auth.uid() is null then raise exception 'login required'; end if;
  select id into b from public.books where invite_code = upper(trim(p_code));
  if b is null then raise exception 'invalid_code'; end if;
  insert into public.profiles (user_id, book_id, name) values (auth.uid(), b, nullif(trim(p_my_name), ''))
  on conflict (user_id) do update set book_id = excluded.book_id, name = coalesce(excluded.name, public.profiles.name), joined_at = now();
  return b;
end $$;

create or replace function public.reset_invite_code() returns text
language plpgsql security definer set search_path = public as $$
declare c text;
begin
  c := upper(substr(encode(gen_random_bytes(6), 'hex'), 1, 8));
  update public.books set invite_code = c where id = public.my_book();
  return c;
end $$;

-- 4) 기록 저장소
create table if not exists public.docs (
  book_id uuid not null references public.books on delete cascade,
  col text not null,
  id text not null,
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  updated_by uuid default auth.uid(),
  primary key (book_id, col, id)
);
alter table public.docs enable row level security;
drop policy if exists "read my docs" on public.docs;
drop policy if exists "insert my docs" on public.docs;
drop policy if exists "update my docs" on public.docs;
drop policy if exists "delete my docs" on public.docs;
create policy "read my docs"   on public.docs for select to authenticated using (book_id = public.my_book());
create policy "insert my docs" on public.docs for insert to authenticated with check (book_id = public.my_book());
create policy "update my docs" on public.docs for update to authenticated using (book_id = public.my_book()) with check (book_id = public.my_book());
create policy "delete my docs" on public.docs for delete to authenticated using (book_id = public.my_book());

alter table public.docs replica identity full;
do $$ begin
  alter publication supabase_realtime add table public.docs;
exception when duplicate_object then null; end $$;

create or replace function public.jsonb_deep_merge(a jsonb, b jsonb) returns jsonb
language sql immutable as $$
  select case
    when jsonb_typeof(a) = 'object' and jsonb_typeof(b) = 'object' then (
      select coalesce(jsonb_object_agg(k,
        case when a ? k and b ? k then public.jsonb_deep_merge(a -> k, b -> k)
             when b ? k then b -> k
             else a -> k end), '{}'::jsonb)
      from (select jsonb_object_keys(a) as k union select jsonb_object_keys(b)) keys)
    else b end;
$$;

create or replace function public.merge_doc(p_col text, p_id text, p_patch jsonb) returns void
language plpgsql security invoker as $$
begin
  update public.docs
     set data = public.jsonb_deep_merge(data, p_patch), updated_at = now(), updated_by = auth.uid()
   where book_id = public.my_book() and col = p_col and id = p_id;
  if not found then raise exception 'document % / % not found', p_col, p_id; end if;
end $$;

-- 5) 사진 저장소: photos/<레시피북id>/<사진id>
insert into storage.buckets (id, name, public)
values ('photos', 'photos', false)
on conflict (id) do nothing;

drop policy if exists "read my photos" on storage.objects;
drop policy if exists "upload my photos" on storage.objects;
drop policy if exists "update my photos" on storage.objects;
drop policy if exists "delete my photos" on storage.objects;
create policy "read my photos"   on storage.objects for select to authenticated using (bucket_id = 'photos' and (storage.foldername(name))[1] = public.my_book()::text);
create policy "upload my photos" on storage.objects for insert to authenticated with check (bucket_id = 'photos' and (storage.foldername(name))[1] = public.my_book()::text);
create policy "update my photos" on storage.objects for update to authenticated using (bucket_id = 'photos' and (storage.foldername(name))[1] = public.my_book()::text);
create policy "delete my photos" on storage.objects for delete to authenticated using (bucket_id = 'photos' and (storage.foldername(name))[1] = public.my_book()::text);

-- ---------- API 접근 권한 (프로젝트 생성 시 "Grant API access" 체크 여부와 상관없이 동작하도록) ----------
-- 실제 접근 범위는 위의 RLS 정책이 제한해요. 로그인한 사용자(authenticated)만 허용하고 비로그인(anon)은 막아요.
grant usage on schema public to authenticated;
grant select, insert, update, delete on public.books, public.profiles, public.docs to authenticated;
revoke all on public.books, public.profiles, public.docs from anon;
grant execute on function public.my_book(), public.create_book(text, text), public.join_book(text, text),
  public.reset_invite_code(), public.jsonb_deep_merge(jsonb, jsonb), public.merge_doc(text, text, jsonb) to authenticated;
