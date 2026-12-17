-- 108: a call is limited to 4 people while calls run phone to phone (each phone
-- sends its audio and video once per other person). Raise this together with a media router.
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
  if v_active >= 4 then raise exception 'a call can have at most 4 people' using errcode = 'check_violation'; end if;

  insert into public.group_call_members (group_call_id, user_id, invited_by, status, invited_at)
  values (v_group.id, p_user, v_caller, 'ringing', now())
  on conflict (group_call_id, user_id) do update
    set status = 'ringing', invited_by = excluded.invited_by, invited_at = now(), joined_at = null, left_at = null;
  return v_group.id;
end;
$$;
