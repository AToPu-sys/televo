-- 099: group calls (up to 5 people), grown out of an ordinary call.
--
-- Rules (from the product owner, 6 December 2026):
-- - Any participant of a call can add someone ("Add to call"); then the call
--   is a group call. At most 5 people (ringing + joined).
-- - A call started in a group chat can add only members of that group. A
--   call started in a 1:1 chat can add anyone the adder may call (not
--   blocked with anyone already in the call).
-- - Whoever started the call can leave or end it for everyone; everyone else
--   can only leave. When someone leaves the others go on; when nobody is
--   left in the call, it ends.
-- - A 1:1 chat whose call became a group call shows it as "Group call"
--   (clients read group_calls by origin_conversation_id); every group call
--   shows in each member's Calls tab.
--
-- Media is a mesh: every participant connects to every other one; signals
-- go over the private Realtime channel groupcall:<id>, each one encrypted
-- to its recipient as in 1:1 calls. All writes go through the functions
-- below; there are no write policies.

create table if not exists public.group_calls (
  id uuid primary key default gen_random_uuid(),
  origin_conversation_id uuid references public.conversations(id) on delete set null,
  origin_call_id uuid references public.calls(id) on delete set null,
  created_by uuid not null references auth.users(id) on delete cascade,
  kind public.call_kind not null default 'audio',
  started_at timestamptz not null default now(),
  ended_at timestamptz,
  ended_by uuid references auth.users(id) on delete set null
);
create unique index if not exists group_calls_origin_call on public.group_calls (origin_call_id) where origin_call_id is not null;
create index if not exists group_calls_origin_conversation on public.group_calls (origin_conversation_id, started_at desc);

create table if not exists public.group_call_members (
  group_call_id uuid not null references public.group_calls(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  invited_by uuid references auth.users(id) on delete set null,
  status text not null check (status in ('ringing', 'joined', 'left', 'declined', 'missed')),
  invited_at timestamptz not null default now(),
  joined_at timestamptz,
  left_at timestamptz,
  primary key (group_call_id, user_id)
);
create index if not exists group_call_members_user on public.group_call_members (user_id, invited_at desc);

alter table public.group_calls enable row level security;
alter table public.group_call_members enable row level security;
revoke all on public.group_calls, public.group_call_members from anon;

create or replace function public.is_group_call_member(p_group uuid, p_user uuid)
returns boolean language sql stable security definer set search_path to 'public' as $$
  select exists (select 1 from public.group_call_members where group_call_id = p_group and user_id = p_user);
$$;
revoke all on function public.is_group_call_member(uuid, uuid) from public, anon;
grant execute on function public.is_group_call_member(uuid, uuid) to authenticated;

drop policy if exists "members read group calls" on public.group_calls;
create policy "members read group calls" on public.group_calls for select to authenticated
  using (public.is_group_call_member(id, (select auth.uid())));
drop policy if exists "members read group call members" on public.group_call_members;
create policy "members read group call members" on public.group_call_members for select to authenticated
  using (public.is_group_call_member(group_call_id, (select auth.uid())));

-- An invitation nobody answered within a minute is a missed one; it frees its place.
create or replace function public.group_call_expire_ringing(p_group uuid)
returns void language sql security definer set search_path to 'public' as $$
  update public.group_call_members set status = 'missed', left_at = now()
   where group_call_id = p_group and status = 'ringing' and invited_at < now() - interval '60 seconds';
$$;
revoke all on function public.group_call_expire_ringing(uuid) from public, anon, authenticated;

create or replace function public.group_call_end_if_empty(p_group uuid)
returns void language plpgsql security definer set search_path to 'public' as $$
declare v_joined integer; v_ringing integer;
begin
  select count(*) filter (where status = 'joined'), count(*) filter (where status = 'ringing')
    into v_joined, v_ringing from public.group_call_members where group_call_id = p_group;
  -- Nobody in the call, or one person alone with nobody on the way.
  if v_joined = 0 or (v_joined = 1 and v_ringing = 0) then
    update public.group_call_members set status = case when status = 'ringing' then 'missed' else 'left' end,
           left_at = coalesce(left_at, now())
     where group_call_id = p_group and status in ('joined', 'ringing');
    update public.group_calls set ended_at = now() where id = p_group and ended_at is null;
  end if;
end;
$$;
revoke all on function public.group_call_end_if_empty(uuid) from public, anon, authenticated;

-- Add someone to a call. Pass the group call, or (to turn a 1:1 call into a
-- group call) the ongoing 1:1 call. Returns the group call id.
create or replace function public.add_to_call(p_user uuid, p_group uuid default null, p_call uuid default null)
returns uuid language plpgsql security definer set search_path to 'public' as $$
declare
  v_caller uuid := auth.uid();
  v_group public.group_calls;
  v_call public.calls;
  v_conv public.conversations;
  v_other uuid;
  v_active integer;
begin
  if v_caller is null then raise exception 'not signed in'; end if;
  if exists (select 1 from public.user_moderation where user_id = v_caller and banned_until > now()) then
    raise exception 'account suspended';
  end if;

  if p_group is null then
    -- Turning an ongoing 1:1 call into a group call.
    select * into v_call from public.calls where id = p_call;
    if not found or v_call.status <> 'active' or v_call.ended_at is not null then
      raise exception 'this call is not in progress';
    end if;
    if not public.is_conversation_participant(v_call.conversation_id, v_caller) then raise exception 'not in this call'; end if;
    select * into v_group from public.group_calls where origin_call_id = v_call.id;
    if not found then
      select user_id into v_other from public.conversation_participants
       where conversation_id = v_call.conversation_id and user_id <> v_call.caller_id limit 1;
      insert into public.group_calls (origin_conversation_id, origin_call_id, created_by, kind)
      values (v_call.conversation_id, v_call.id, v_call.caller_id, v_call.kind)
      returning * into v_group;
      insert into public.group_call_members (group_call_id, user_id, invited_by, status, joined_at)
      values (v_group.id, v_call.caller_id, null, 'joined', coalesce(v_call.answered_at, now())),
             (v_group.id, v_other, v_call.caller_id, 'joined', coalesce(v_call.answered_at, now()))
      on conflict do nothing;
    end if;
  else
    select * into v_group from public.group_calls where id = p_group;
    if not found then raise exception 'no such call'; end if;
  end if;

  if v_group.ended_at is not null then raise exception 'this call has ended'; end if;
  if not exists (select 1 from public.group_call_members
                  where group_call_id = v_group.id and user_id = v_caller and status = 'joined') then
    raise exception 'only someone in the call can add people';
  end if;

  if p_user is null or p_user = v_caller or public.is_system_account(p_user) then raise exception 'cannot add this person'; end if;
  if exists (select 1 from public.group_call_members
              where group_call_id = v_group.id and user_id = p_user and status in ('ringing', 'joined')) then
    raise exception 'already in the call';
  end if;
  if exists (select 1 from public.user_moderation where user_id = p_user and banned_until > now()) then
    raise exception 'cannot add this person';
  end if;
  if exists (select 1 from public.group_call_members m
              where m.group_call_id = v_group.id and m.status in ('ringing', 'joined')
                and public.is_blocked_between(m.user_id, p_user)) then
    raise exception 'cannot add this person';
  end if;
  select * into v_conv from public.conversations where id = v_group.origin_conversation_id;
  if found and v_conv.kind = 'group' and not public.is_conversation_participant(v_conv.id, p_user) then
    raise exception 'only members of this group can be added';
  end if;

  perform public.group_call_expire_ringing(v_group.id);
  select count(*) into v_active from public.group_call_members
   where group_call_id = v_group.id and status in ('ringing', 'joined');
  if v_active >= 5 then raise exception 'a call can have at most 5 people' using errcode = 'check_violation'; end if;

  insert into public.group_call_members (group_call_id, user_id, invited_by, status, invited_at)
  values (v_group.id, p_user, v_caller, 'ringing', now())
  on conflict (group_call_id, user_id) do update
    set status = 'ringing', invited_by = excluded.invited_by, invited_at = now(), joined_at = null, left_at = null;
  return v_group.id;
end;
$$;
revoke all on function public.add_to_call(uuid, uuid, uuid) from public, anon;
grant execute on function public.add_to_call(uuid, uuid, uuid) to authenticated;

-- Answer an invitation, or come back after leaving, while the call goes on.
create or replace function public.join_group_call(p_group uuid)
returns void language plpgsql security definer set search_path to 'public' as $$
declare v_caller uuid := auth.uid();
begin
  perform public.group_call_expire_ringing(p_group);
  if exists (select 1 from public.group_calls where id = p_group and ended_at is not null) then
    raise exception 'this call has ended';
  end if;
  update public.group_call_members set status = 'joined', joined_at = now(), left_at = null
   where group_call_id = p_group and user_id = v_caller and status in ('ringing', 'left');
  if not found then raise exception 'not invited to this call'; end if;
end;
$$;

create or replace function public.decline_group_call(p_group uuid)
returns void language plpgsql security definer set search_path to 'public' as $$
begin
  update public.group_call_members set status = 'declined', left_at = now()
   where group_call_id = p_group and user_id = auth.uid() and status = 'ringing';
  perform public.group_call_end_if_empty(p_group);
end;
$$;

create or replace function public.leave_group_call(p_group uuid)
returns void language plpgsql security definer set search_path to 'public' as $$
begin
  update public.group_call_members set status = 'left', left_at = now()
   where group_call_id = p_group and user_id = auth.uid() and status = 'joined';
  perform public.group_call_end_if_empty(p_group);
end;
$$;

-- Only whoever started the call can end it for everyone.
create or replace function public.end_group_call(p_group uuid)
returns void language plpgsql security definer set search_path to 'public' as $$
declare v_caller uuid := auth.uid();
begin
  if not exists (select 1 from public.group_calls where id = p_group and created_by = v_caller) then
    raise exception 'only whoever started the call can end it for everyone';
  end if;
  update public.group_call_members set status = case when status = 'ringing' then 'missed' else 'left' end,
         left_at = coalesce(left_at, now())
   where group_call_id = p_group and status in ('joined', 'ringing');
  update public.group_calls set ended_at = now(), ended_by = v_caller where id = p_group and ended_at is null;
end;
$$;

do $$
declare f text;
begin
  foreach f in array array['join_group_call(uuid)', 'decline_group_call(uuid)', 'leave_group_call(uuid)', 'end_group_call(uuid)'] loop
    execute format('revoke all on function public.%s from public, anon', f);
    execute format('grant execute on function public.%s to authenticated', f);
  end loop;
end $$;

-- Signalling channel groupcall:<id>: only people invited to or in the call,
-- and only while it goes on.
create or replace function public.group_call_id_from_topic(topic text)
returns uuid language plpgsql immutable security definer set search_path to 'public' as $$
begin
  if topic not like 'groupcall:%' then return null; end if;
  begin
    return substring(topic from 11)::uuid;
  exception when others then
    return null;
  end;
end;
$$;
grant execute on function public.group_call_id_from_topic(text) to authenticated;

drop policy if exists "Group call members can read group call channels" on realtime.messages;
create policy "Group call members can read group call channels" on realtime.messages for select to authenticated
using (
  exists (
    select 1 from public.group_call_members m join public.group_calls g on g.id = m.group_call_id
     where m.group_call_id = public.group_call_id_from_topic(realtime.topic())
       and m.user_id = (select auth.uid()) and m.status in ('ringing', 'joined') and g.ended_at is null
  )
);
drop policy if exists "Group call members can write group call channels" on realtime.messages;
create policy "Group call members can write group call channels" on realtime.messages for insert to authenticated
with check (
  exists (
    select 1 from public.group_call_members m join public.group_calls g on g.id = m.group_call_id
     where m.group_call_id = public.group_call_id_from_topic(realtime.topic())
       and m.user_id = (select auth.uid()) and m.status = 'joined' and g.ended_at is null
  )
);

-- A call started in a group chat: a group call from the start; people are
-- then added (members of that group only, see add_to_call).
create or replace function public.start_group_call(p_conversation uuid, p_kind public.call_kind default 'audio')
returns uuid language plpgsql security definer set search_path to 'public' as $$
declare v_caller uuid := auth.uid(); v_id uuid;
begin
  if v_caller is null then raise exception 'not signed in'; end if;
  if exists (select 1 from public.user_moderation where user_id = v_caller and banned_until > now()) then
    raise exception 'account suspended';
  end if;
  if not exists (select 1 from public.conversations c
                  where c.id = p_conversation and c.kind = 'group'
                    and public.is_conversation_participant(c.id, v_caller)) then
    raise exception 'not a member of this group';
  end if;
  insert into public.group_calls (origin_conversation_id, created_by, kind)
  values (p_conversation, v_caller, p_kind) returning id into v_id;
  insert into public.group_call_members (group_call_id, user_id, status, joined_at)
  values (v_id, v_caller, 'joined', now());
  return v_id;
end;
$$;
revoke all on function public.start_group_call(uuid, public.call_kind) from public, anon;
grant execute on function public.start_group_call(uuid, public.call_kind) to authenticated;
