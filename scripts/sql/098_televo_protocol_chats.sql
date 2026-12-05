-- 098: Televo Protocol 1.0 in chats (specification, sections 12 and 13).
--
-- 1. protocol_device_ids(person): which of someone's devices can receive
--    1.0 messages right now. Spends no keys, so it is called before every
--    send; claim_prekey_bundles() is called only for a device without a
--    session yet.
-- 2. conversations.protocol_version: 0 = version 0, 1 = Televo Protocol 1.0.
--    It only ever goes up, so nobody (including the server's API) can talk a
--    chat back down to version 0 once 1.0 has been used.

alter table public.conversations add column if not exists protocol_version smallint not null default 0
  check (protocol_version in (0, 1));

create or replace function public.protocol_device_ids(p_target uuid)
returns integer[] language plpgsql stable security definer set search_path to 'public' as $$
declare v_caller uuid := auth.uid();
begin
  if v_caller is null then raise exception 'not signed in'; end if;
  if p_target is null or public.is_system_account(p_target) then return '{}'; end if;
  if p_target <> v_caller and public.is_blocked_between(v_caller, p_target) then return '{}'; end if;
  return coalesce((
    select array_agg(d.device_id order by d.device_id)
      from public.protocol_devices d
     where d.user_id = p_target
       and exists (select 1 from public.protocol_identity i where i.user_id = p_target)
       and exists (select 1 from public.protocol_signed_prekeys s where s.user_id = p_target and s.device_id = d.device_id)
       and exists (select 1 from public.protocol_pq_prekeys q where q.user_id = p_target and q.device_id = d.device_id)
  ), '{}');
end;
$$;
revoke all on function public.protocol_device_ids(uuid) from public, anon;
grant execute on function public.protocol_device_ids(uuid) to authenticated;

-- A participant moves a Secret Chat to 1.0. Never back.
create or replace function public.set_conversation_protocol(p_conversation uuid, p_version smallint)
returns smallint language plpgsql security definer set search_path to 'public' as $$
declare v_caller uuid := auth.uid(); v_current smallint;
begin
  if v_caller is null then raise exception 'not signed in'; end if;
  if p_version not in (0, 1) then raise exception 'unknown protocol version'; end if;
  if not exists (select 1 from public.conversation_participants
                  where conversation_id = p_conversation and user_id = v_caller) then
    raise exception 'not a participant';
  end if;
  select protocol_version into v_current from public.conversations where id = p_conversation and is_encrypted;
  if not found then raise exception 'not a Secret Chat'; end if;
  if p_version > v_current then
    update public.conversations set protocol_version = p_version where id = p_conversation;
    return p_version;
  end if;
  return v_current;
end;
$$;
revoke all on function public.set_conversation_protocol(uuid, smallint) from public, anon;
grant execute on function public.set_conversation_protocol(uuid, smallint) to authenticated;

-- Nobody lowers it with a plain UPDATE either (the RPC above only raises it).
create or replace function public.protocol_version_never_lowers()
returns trigger language plpgsql as $$
begin
  if new.protocol_version < old.protocol_version then
    raise exception 'a chat cannot go back to an older protocol' using errcode = 'check_violation';
  end if;
  return new;
end;
$$;
drop trigger if exists protocol_version_never_lowers on public.conversations;
create trigger protocol_version_never_lowers before update of protocol_version on public.conversations
  for each row execute function public.protocol_version_never_lowers();
