-- 097: Televo Protocol 1.0, several devices per account (specification, part 3).
--
-- Prekeys now belong to a device of an account. Additive: rows from builds
-- 110 and 111, which know nothing about devices, get device 1.
-- claim_prekey_bundles() returns one bundle per device, consuming one-time
-- keys on each, under the same rate limits as before.

alter table public.protocol_signed_prekeys add column if not exists device_id integer not null default 1 check (device_id between 1 and 64);
alter table public.protocol_pq_prekeys add column if not exists device_id integer not null default 1 check (device_id between 1 and 64);
alter table public.protocol_one_time_prekeys add column if not exists device_id integer not null default 1 check (device_id between 1 and 64);

alter table public.protocol_signed_prekeys drop constraint if exists protocol_signed_prekeys_pkey;
alter table public.protocol_signed_prekeys add primary key (user_id, device_id, key_id);
alter table public.protocol_pq_prekeys drop constraint if exists protocol_pq_prekeys_pkey;
alter table public.protocol_pq_prekeys add primary key (user_id, device_id, key_id);
alter table public.protocol_one_time_prekeys drop constraint if exists protocol_one_time_prekeys_pkey;
alter table public.protocol_one_time_prekeys add primary key (user_id, device_id, key_id);

-- The devices of an account. Device 1 is the first phone; a linked device
-- gets its number from register_protocol_device().
create table if not exists public.protocol_devices (
  user_id uuid not null references auth.users(id) on delete cascade,
  device_id integer not null check (device_id between 1 and 64),
  created_at timestamptz not null default now(),
  primary key (user_id, device_id)
);
alter table public.protocol_devices enable row level security;
drop policy if exists "own devices: read" on public.protocol_devices;
create policy "own devices: read" on public.protocol_devices for select to authenticated using (user_id = (select auth.uid()));
drop policy if exists "own devices: remove" on public.protocol_devices;
create policy "own devices: remove" on public.protocol_devices for delete to authenticated using (user_id = (select auth.uid()));
revoke all on public.protocol_devices from anon;

insert into public.protocol_devices (user_id, device_id)
select distinct user_id, device_id from public.protocol_signed_prekeys
on conflict do nothing;

-- Removing a device removes its keys, so nobody can start a chat with it.
create or replace function public.protocol_device_removed()
returns trigger language plpgsql security definer set search_path to 'public' as $$
begin
  delete from public.protocol_signed_prekeys where user_id = old.user_id and device_id = old.device_id;
  delete from public.protocol_pq_prekeys where user_id = old.user_id and device_id = old.device_id;
  delete from public.protocol_one_time_prekeys where user_id = old.user_id and device_id = old.device_id;
  return old;
end;
$$;
revoke all on function public.protocol_device_removed() from public, anon, authenticated;
drop trigger if exists protocol_device_removed on public.protocol_devices;
create trigger protocol_device_removed after delete on public.protocol_devices
  for each row execute function public.protocol_device_removed();

-- A device may publish prekeys only under a device number its account has.
create or replace function public.protocol_known_device()
returns trigger language plpgsql security definer set search_path to 'public' as $$
begin
  if new.device_id = 1 then
    insert into public.protocol_devices (user_id, device_id) values (new.user_id, 1) on conflict do nothing;
  elsif not exists (select 1 from public.protocol_devices where user_id = new.user_id and device_id = new.device_id) then
    raise exception 'unknown device' using errcode = 'check_violation';
  end if;
  return new;
end;
$$;
revoke all on function public.protocol_known_device() from public, anon, authenticated;
drop trigger if exists protocol_known_device_spk on public.protocol_signed_prekeys;
create trigger protocol_known_device_spk before insert on public.protocol_signed_prekeys for each row execute function public.protocol_known_device();
drop trigger if exists protocol_known_device_pq on public.protocol_pq_prekeys;
create trigger protocol_known_device_pq before insert on public.protocol_pq_prekeys for each row execute function public.protocol_known_device();
drop trigger if exists protocol_known_device_opk on public.protocol_one_time_prekeys;
create trigger protocol_known_device_opk before insert on public.protocol_one_time_prekeys for each row execute function public.protocol_known_device();

-- Per-device limits instead of per-account ones.
create or replace function public.protocol_limit_prekeys()
returns trigger language plpgsql security definer set search_path to 'public' as $$
declare v_count integer; v_max integer;
begin
  if tg_table_name = 'protocol_one_time_prekeys' then
    select count(*) into v_count from public.protocol_one_time_prekeys where user_id = new.user_id and device_id = new.device_id; v_max := 200;
  elsif tg_table_name = 'protocol_pq_prekeys' then
    select count(*) into v_count from public.protocol_pq_prekeys where user_id = new.user_id and device_id = new.device_id; v_max := 120;
  else
    select count(*) into v_count from public.protocol_signed_prekeys where user_id = new.user_id and device_id = new.device_id; v_max := 10;
  end if;
  if v_count >= v_max then
    raise exception 'too many prekeys' using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

-- A new device number for linking (at most 5 devices per account).
create or replace function public.register_protocol_device()
returns integer language plpgsql security definer set search_path to 'public' as $$
declare v_caller uuid := auth.uid(); v_next integer;
begin
  if v_caller is null then raise exception 'not signed in'; end if;
  insert into public.protocol_devices (user_id, device_id) values (v_caller, 1) on conflict do nothing;
  if (select count(*) from public.protocol_devices where user_id = v_caller) >= 5 then
    raise exception 'too many devices' using hint = 'Remove a device first.';
  end if;
  select coalesce(max(device_id), 1) + 1 into v_next from public.protocol_devices where user_id = v_caller;
  if v_next > 64 then raise exception 'too many devices'; end if;
  insert into public.protocol_devices (user_id, device_id) values (v_caller, v_next);
  return v_next;
end;
$$;
revoke all on function public.register_protocol_device() from public, anon;
grant execute on function public.register_protocol_device() to authenticated;

-- One bundle per device of the target, for starting or extending a chat.
create or replace function public.claim_prekey_bundles(p_target uuid)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare
  v_caller uuid := auth.uid();
  v_identity public.protocol_identity;
  v_device integer;
  v_spk public.protocol_signed_prekeys;
  v_pq public.protocol_pq_prekeys;
  v_opk public.protocol_one_time_prekeys;
  v_out jsonb := '[]'::jsonb;
begin
  if v_caller is null then raise exception 'not signed in'; end if;
  -- One's own other devices are a valid target (a message goes to them too).
  if p_target is null or public.is_system_account(p_target) then raise exception 'invalid target'; end if;
  if p_target <> v_caller and public.is_blocked_between(v_caller, p_target) then raise exception 'not allowed'; end if;
  if exists (select 1 from public.user_moderation where user_id = v_caller and banned_until > now()) then
    raise exception 'account suspended';
  end if;
  if (select count(*) from public.protocol_prekey_claims
       where claimer_id = v_caller and created_at > now() - interval '1 hour') >= 30 then
    raise exception 'too many key requests' using hint = 'Try again later.';
  end if;
  if (select count(*) from public.protocol_prekey_claims
       where claimer_id = v_caller and target_id = p_target and created_at > now() - interval '1 hour') >= 5 then
    raise exception 'too many key requests' using hint = 'Try again later.';
  end if;

  select * into v_identity from public.protocol_identity where user_id = p_target;
  if not found then return '[]'::jsonb; end if;

  for v_device in select device_id from public.protocol_devices where user_id = p_target order by device_id loop
    v_spk := null; v_pq := null; v_opk := null;
    select * into v_spk from public.protocol_signed_prekeys
     where user_id = p_target and device_id = v_device order by created_at desc, key_id desc limit 1;
    continue when v_spk.key_id is null;

    select * into v_pq from public.protocol_pq_prekeys
     where user_id = p_target and device_id = v_device and one_time order by key_id limit 1 for update skip locked;
    if v_pq.key_id is not null then
      delete from public.protocol_pq_prekeys where user_id = p_target and device_id = v_device and key_id = v_pq.key_id;
    else
      select * into v_pq from public.protocol_pq_prekeys
       where user_id = p_target and device_id = v_device and not one_time order by created_at desc, key_id desc limit 1;
      continue when v_pq.key_id is null;
    end if;

    select * into v_opk from public.protocol_one_time_prekeys
     where user_id = p_target and device_id = v_device order by key_id limit 1 for update skip locked;
    if v_opk.key_id is not null then
      delete from public.protocol_one_time_prekeys where user_id = p_target and device_id = v_device and key_id = v_opk.key_id;
    end if;

    v_out := v_out || jsonb_build_array(jsonb_build_object(
      'deviceId', v_device,
      'identityKey', v_identity.identity_key,
      'signingKey', v_identity.signing_key,
      'identitySignature', v_identity.identity_signature,
      'signedPrekey', jsonb_build_object('id', v_spk.key_id, 'publicKey', v_spk.public_key, 'signature', v_spk.signature),
      'pqPrekey', jsonb_build_object('id', v_pq.key_id, 'publicKey', v_pq.public_key, 'signature', v_pq.signature, 'oneTime', v_pq.one_time),
      'oneTimePrekey', case when v_opk.key_id is null then null
                            else jsonb_build_object('id', v_opk.key_id, 'publicKey', v_opk.public_key) end
    ));
  end loop;

  insert into public.protocol_prekey_claims (claimer_id, target_id) values (v_caller, p_target);
  delete from public.protocol_prekey_claims where created_at < now() - interval '2 days';
  return v_out;
end;
$$;
revoke all on function public.claim_prekey_bundles(uuid) from public, anon;
grant execute on function public.claim_prekey_bundles(uuid) to authenticated;

-- Replaced by claim_prekey_bundles(). No build ever called the 096 version
-- (builds 110-111 only publish keys), so it can go.
drop function if exists public.claim_prekey_bundle(uuid);

create or replace function public.my_prekey_counts(p_device integer default 1)
returns jsonb language sql stable security definer set search_path to 'public' as $$
  select jsonb_build_object(
    'oneTime', (select count(*) from public.protocol_one_time_prekeys where user_id = auth.uid() and device_id = p_device),
    'pqOneTime', (select count(*) from public.protocol_pq_prekeys where user_id = auth.uid() and device_id = p_device and one_time),
    'hasIdentity', exists (select 1 from public.protocol_identity where user_id = auth.uid())
                   and exists (select 1 from public.protocol_signed_prekeys where user_id = auth.uid() and device_id = p_device)
  );
$$;
drop function if exists public.my_prekey_counts();
revoke all on function public.my_prekey_counts(integer) from public, anon;
grant execute on function public.my_prekey_counts(integer) to authenticated;
