-- Televo Protocol 1.0 sending is switched on in app version 1.2.0. A device
-- that published its keys in an older build may not be able to READ 1.0 yet,
-- and a chat that moves to 1.0 never moves back. So a device now says so
-- itself, once it runs a build that reads 1.0, and a new chat starts on 1.0
-- only when every device of every other person has said it.
alter table public.protocol_devices add column if not exists reads_v1 boolean not null default false;

create or replace function public.mark_protocol_reader(p_device integer)
returns void language plpgsql security definer set search_path to 'public' as $$
declare v_caller uuid := auth.uid();
begin
  if v_caller is null then raise exception 'not signed in'; end if;
  update public.protocol_devices set reads_v1 = true where user_id = v_caller and device_id = p_device;
end;
$$;
revoke all on function public.mark_protocol_reader(integer) from public, anon;
grant execute on function public.mark_protocol_reader(integer) to authenticated;

create or replace function public.protocol_all_read(p_target uuid)
returns boolean language plpgsql stable security definer set search_path to 'public' as $$
declare v_caller uuid := auth.uid();
begin
  if v_caller is null then raise exception 'not signed in'; end if;
  if p_target is null or public.is_system_account(p_target) then return false; end if;
  if p_target <> v_caller and public.is_blocked_between(v_caller, p_target) then return false; end if;
  return exists (select 1 from public.protocol_devices where user_id = p_target)
     and not exists (select 1 from public.protocol_devices where user_id = p_target and not reads_v1);
end;
$$;
revoke all on function public.protocol_all_read(uuid) from public, anon;
grant execute on function public.protocol_all_read(uuid) to authenticated;
