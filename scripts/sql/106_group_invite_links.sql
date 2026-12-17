-- Invite links for groups: https://gettelevo.space/join/<code>.
-- Only for regular (cloud) groups: a Secret Group's key is handed to each new
-- member by someone who already has it, so the server cannot add people to it.
create table if not exists public.group_invite_links (
  code text primary key,
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  created_by uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  revoked_at timestamptz
);
create unique index if not exists group_invite_one_active
  on public.group_invite_links (conversation_id) where revoked_at is null;
alter table public.group_invite_links enable row level security;
-- No policies: the table is reached only through the functions below.

create or replace function public.create_group_invite(p_conversation uuid)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := (select auth.uid());
  v_code text;
begin
  if v_uid is null then raise exception 'not authenticated'; end if;
  if not public.is_group_admin(p_conversation, v_uid) then
    raise exception 'group_admin_required' using errcode = 'insufficient_privilege';
  end if;
  if exists (select 1 from public.conversations where id = p_conversation and (is_encrypted or is_saved or kind <> 'group')) then
    raise exception 'invite_not_available' using errcode = 'check_violation';
  end if;

  select code into v_code from public.group_invite_links
   where conversation_id = p_conversation and revoked_at is null;
  if v_code is not null then return v_code; end if;

  v_code := translate(encode(extensions.gen_random_bytes(12), 'base64'), '+/=', 'abc');
  insert into public.group_invite_links (code, conversation_id, created_by)
  values (v_code, p_conversation, v_uid);
  return v_code;
end;
$$;

create or replace function public.revoke_group_invite(p_conversation uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare v_uid uuid := (select auth.uid());
begin
  if v_uid is null then raise exception 'not authenticated'; end if;
  if not public.is_group_admin(p_conversation, v_uid) then
    raise exception 'group_admin_required' using errcode = 'insufficient_privilege';
  end if;
  update public.group_invite_links set revoked_at = now()
   where conversation_id = p_conversation and revoked_at is null;
end;
$$;

create or replace function public.preview_group_invite(p_code text)
returns table (conversation_id uuid, title text, avatar_url text, member_count int, is_member boolean)
language plpgsql
stable
security definer
set search_path = public
as $$
declare v_uid uuid := (select auth.uid());
begin
  if v_uid is null then raise exception 'not authenticated'; end if;
  return query
  select c.id, c.title, c.avatar_url,
         (select count(*)::int from public.conversation_participants p where p.conversation_id = c.id),
         exists (select 1 from public.conversation_participants p where p.conversation_id = c.id and p.user_id = v_uid)
  from public.group_invite_links l
  join public.conversations c on c.id = l.conversation_id
  where l.code = p_code and l.revoked_at is null and not c.is_encrypted;
end;
$$;

create or replace function public.join_group_by_code(p_code text)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := (select auth.uid());
  v_conv uuid;
  v_creator uuid;
  v_members int;
begin
  if v_uid is null then raise exception 'not authenticated'; end if;

  select l.conversation_id, c.created_by into v_conv, v_creator
  from public.group_invite_links l
  join public.conversations c on c.id = l.conversation_id
  where l.code = p_code and l.revoked_at is null and not c.is_encrypted;
  if v_conv is null then raise exception 'invite_invalid' using errcode = 'check_violation'; end if;

  if public.is_blocked_between(v_uid, v_creator) then
    raise exception 'invite_invalid' using errcode = 'check_violation';
  end if;
  if not exists (select 1 from public.profiles where id = v_uid and not is_deleted) then
    raise exception 'invite_invalid' using errcode = 'check_violation';
  end if;

  select count(*) into v_members from public.conversation_participants where conversation_id = v_conv;
  if v_members >= 200 then raise exception 'group_full' using errcode = 'check_violation'; end if;

  insert into public.conversation_participants (conversation_id, user_id, is_admin)
  values (v_conv, v_uid, false)
  on conflict (conversation_id, user_id) do update set deleted_at = null
  returning conversation_id into v_conv;

  perform public.post_group_event(v_conv, v_uid, jsonb_build_object(
    'event', 'members_added',
    'targets', jsonb_build_array(v_uid),
    'target_names', jsonb_build_array(public.display_name_of(v_uid))
  ));
  return v_conv;
end;
$$;

revoke all on function public.create_group_invite(uuid) from public, anon;
revoke all on function public.revoke_group_invite(uuid) from public, anon;
revoke all on function public.preview_group_invite(text) from public, anon;
revoke all on function public.join_group_by_code(text) from public, anon;
grant execute on function public.create_group_invite(uuid) to authenticated;
grant execute on function public.revoke_group_invite(uuid) to authenticated;
grant execute on function public.preview_group_invite(text) to authenticated;
grant execute on function public.join_group_by_code(text) to authenticated;
