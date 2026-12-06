-- 100: live group-call events on each member's private channel user:<id>.
--
-- Any change to a group call (someone invited, joined, left, declined; the
-- call ended) is sent as event "group_call" to everyone who is or was a
-- member, with the call's whole current state, so a phone can rebuild its
-- view from any single event. The invited person's phone rings from it.

create or replace function private.group_call_state(p_group uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'id', g.id,
    'origin_conversation_id', g.origin_conversation_id,
    'origin_call_id', g.origin_call_id,
    'created_by', g.created_by,
    'kind', g.kind,
    'started_at', g.started_at,
    'ended_at', g.ended_at,
    'members', coalesce((
      select jsonb_agg(jsonb_build_object('user_id', m.user_id, 'status', m.status, 'invited_by', m.invited_by,
                                          'invited_at', m.invited_at, 'joined_at', m.joined_at) order by m.invited_at)
        from public.group_call_members m where m.group_call_id = g.id), '[]'::jsonb)
  )
  from public.group_calls g where g.id = p_group;
$$;

create or replace function private.broadcast_group_call(p_group uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare v_state jsonb; v_member uuid;
begin
  v_state := private.group_call_state(p_group);
  if v_state is null then return; end if;
  for v_member in select user_id from public.group_call_members where group_call_id = p_group loop
    perform private.send_to_user(v_member, 'group_call', v_state);
  end loop;
end;
$$;

create or replace function private.group_call_members_changed()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform private.broadcast_group_call(new.group_call_id);
  return new;
end;
$$;

create or replace function private.group_calls_changed()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.ended_at is distinct from old.ended_at then
    perform private.broadcast_group_call(new.id);
  end if;
  return new;
end;
$$;

drop trigger if exists group_call_members_broadcast on public.group_call_members;
create trigger group_call_members_broadcast after insert or update on public.group_call_members
  for each row execute function private.group_call_members_changed();
drop trigger if exists group_calls_broadcast on public.group_calls;
create trigger group_calls_broadcast after update on public.group_calls
  for each row execute function private.group_calls_changed();

revoke all on function private.group_call_state(uuid) from public, anon, authenticated;
revoke all on function private.broadcast_group_call(uuid) from public, anon, authenticated;
revoke all on function private.group_call_members_changed() from public, anon, authenticated;
revoke all on function private.group_calls_changed() from public, anon, authenticated;

-- The same state for a phone that (re)opens the app mid-call.
create or replace function public.my_group_call_state(p_group uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.is_group_call_member(p_group, auth.uid()) then return null; end if;
  return private.group_call_state(p_group);
end;
$$;
revoke all on function public.my_group_call_state(uuid) from public, anon;
grant execute on function public.my_group_call_state(uuid) to authenticated;
