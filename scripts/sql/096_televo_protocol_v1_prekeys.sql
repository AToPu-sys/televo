-- 096: Televo Protocol v1 key directory (docs/televo-protocol/v1.md, section 4.1).
--
-- Holds PUBLIC keys only: each device's identity key, signing key, signed
-- prekeys and one-time prekeys (X25519 and ML-KEM-768). Private keys never
-- leave the device. A user writes and reads only their own rows; nobody reads
-- anyone else's directly. The one way to get another person's keys is
-- claim_prekey_bundle(), which hands out one bundle, consumes the one-time
-- keys in it so they are never given out twice, and is rate limited, because
-- every claim spends one of that person's one-time keys.
--
-- Nothing in the app uses these keys for messages yet: Secret Chats stay on
-- v0 until v1 is switched on.

create table if not exists public.protocol_identity (
  user_id uuid primary key references auth.users(id) on delete cascade,
  identity_key text not null check (length(identity_key) = 44),          -- X25519, base64
  signing_key text not null check (length(signing_key) = 44),            -- Ed25519, base64
  identity_signature text not null check (length(identity_signature) = 88),
  updated_at timestamptz not null default now()
);

create table if not exists public.protocol_signed_prekeys (
  user_id uuid not null references auth.users(id) on delete cascade,
  key_id integer not null check (key_id >= 0),
  public_key text not null check (length(public_key) = 44),
  signature text not null check (length(signature) = 88),
  created_at timestamptz not null default now(),
  primary key (user_id, key_id)
);

create table if not exists public.protocol_pq_prekeys (
  user_id uuid not null references auth.users(id) on delete cascade,
  key_id integer not null check (key_id >= 0),
  public_key text not null check (length(public_key) = 1580),            -- ML-KEM-768, 1184 bytes
  signature text not null check (length(signature) = 88),
  one_time boolean not null,
  created_at timestamptz not null default now(),
  primary key (user_id, key_id)
);

create table if not exists public.protocol_one_time_prekeys (
  user_id uuid not null references auth.users(id) on delete cascade,
  key_id integer not null check (key_id >= 0),
  public_key text not null check (length(public_key) = 44),
  created_at timestamptz not null default now(),
  primary key (user_id, key_id)
);

create table if not exists public.protocol_prekey_claims (
  id bigint generated always as identity primary key,
  claimer_id uuid not null references auth.users(id) on delete cascade,
  target_id uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);
create index if not exists protocol_prekey_claims_claimer on public.protocol_prekey_claims (claimer_id, created_at);
create index if not exists protocol_prekey_claims_target on public.protocol_prekey_claims (target_id, created_at);

alter table public.protocol_identity enable row level security;
alter table public.protocol_signed_prekeys enable row level security;
alter table public.protocol_pq_prekeys enable row level security;
alter table public.protocol_one_time_prekeys enable row level security;
alter table public.protocol_prekey_claims enable row level security;

-- Own rows only. No policy on protocol_prekey_claims: only the function below touches it.
do $$
declare t text;
begin
  foreach t in array array['protocol_identity','protocol_signed_prekeys','protocol_pq_prekeys','protocol_one_time_prekeys'] loop
    execute format('drop policy if exists "own rows" on public.%I', t);
    execute format('create policy "own rows" on public.%I for all to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()))', t);
  end loop;
end $$;

revoke all on public.protocol_identity, public.protocol_signed_prekeys, public.protocol_pq_prekeys,
  public.protocol_one_time_prekeys, public.protocol_prekey_claims from anon;
revoke all on public.protocol_prekey_claims from authenticated;

-- A device keeps at most this many keys on the server, so one account cannot
-- fill the database.
create or replace function public.protocol_limit_prekeys()
returns trigger language plpgsql security definer set search_path to 'public' as $$
declare v_count integer; v_max integer;
begin
  if tg_table_name = 'protocol_one_time_prekeys' then
    select count(*) into v_count from public.protocol_one_time_prekeys where user_id = new.user_id; v_max := 200;
  elsif tg_table_name = 'protocol_pq_prekeys' then
    select count(*) into v_count from public.protocol_pq_prekeys where user_id = new.user_id; v_max := 120;
  else
    select count(*) into v_count from public.protocol_signed_prekeys where user_id = new.user_id; v_max := 10;
  end if;
  if v_count >= v_max then
    raise exception 'too many prekeys' using errcode = 'check_violation';
  end if;
  return new;
end;
$$;
revoke all on function public.protocol_limit_prekeys() from public, anon, authenticated;

drop trigger if exists protocol_limit_one_time on public.protocol_one_time_prekeys;
create trigger protocol_limit_one_time before insert on public.protocol_one_time_prekeys
  for each row execute function public.protocol_limit_prekeys();
drop trigger if exists protocol_limit_pq on public.protocol_pq_prekeys;
create trigger protocol_limit_pq before insert on public.protocol_pq_prekeys
  for each row execute function public.protocol_limit_prekeys();
drop trigger if exists protocol_limit_signed on public.protocol_signed_prekeys;
create trigger protocol_limit_signed before insert on public.protocol_signed_prekeys
  for each row execute function public.protocol_limit_prekeys();

-- One bundle for one person, for starting a v1 Secret Chat with them.
create or replace function public.claim_prekey_bundle(p_target uuid)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare
  v_caller uuid := auth.uid();
  v_identity public.protocol_identity;
  v_spk public.protocol_signed_prekeys;
  v_pq public.protocol_pq_prekeys;
  v_opk public.protocol_one_time_prekeys;
begin
  if v_caller is null then raise exception 'not signed in'; end if;
  if p_target is null or p_target = v_caller then raise exception 'invalid target'; end if;
  if public.is_system_account(p_target) then raise exception 'invalid target'; end if;
  if public.is_blocked_between(v_caller, p_target) then raise exception 'not allowed'; end if;
  if exists (select 1 from public.user_moderation where user_id = v_caller and banned_until > now()) then
    raise exception 'account suspended';
  end if;

  -- Rate limits: spending someone's one-time keys must stay expensive.
  if (select count(*) from public.protocol_prekey_claims
       where claimer_id = v_caller and created_at > now() - interval '1 hour') >= 30 then
    raise exception 'too many key requests' using hint = 'Try again later.';
  end if;
  if (select count(*) from public.protocol_prekey_claims
       where claimer_id = v_caller and target_id = p_target and created_at > now() - interval '1 hour') >= 5 then
    raise exception 'too many key requests' using hint = 'Try again later.';
  end if;

  select * into v_identity from public.protocol_identity where user_id = p_target;
  if not found then return null; end if; -- the other person has no v1 keys yet: use v0

  select * into v_spk from public.protocol_signed_prekeys
   where user_id = p_target order by created_at desc, key_id desc limit 1;
  if not found then return null; end if;

  -- A one-time post-quantum prekey if one is left, otherwise the newest last-resort one.
  select * into v_pq from public.protocol_pq_prekeys
   where user_id = p_target and one_time order by key_id limit 1 for update skip locked;
  if found then
    delete from public.protocol_pq_prekeys where user_id = p_target and key_id = v_pq.key_id;
  else
    select * into v_pq from public.protocol_pq_prekeys
     where user_id = p_target and not one_time order by created_at desc, key_id desc limit 1;
    if not found then return null; end if;
  end if;

  select * into v_opk from public.protocol_one_time_prekeys
   where user_id = p_target order by key_id limit 1 for update skip locked;
  if found then
    delete from public.protocol_one_time_prekeys where user_id = p_target and key_id = v_opk.key_id;
  end if;

  insert into public.protocol_prekey_claims (claimer_id, target_id) values (v_caller, p_target);
  delete from public.protocol_prekey_claims where created_at < now() - interval '2 days';

  return jsonb_build_object(
    'identityKey', v_identity.identity_key,
    'signingKey', v_identity.signing_key,
    'identitySignature', v_identity.identity_signature,
    'signedPrekey', jsonb_build_object('id', v_spk.key_id, 'publicKey', v_spk.public_key, 'signature', v_spk.signature),
    'pqPrekey', jsonb_build_object('id', v_pq.key_id, 'publicKey', v_pq.public_key, 'signature', v_pq.signature, 'oneTime', v_pq.one_time),
    'oneTimePrekey', case when v_opk.key_id is null then null
                          else jsonb_build_object('id', v_opk.key_id, 'publicKey', v_opk.public_key) end
  );
end;
$$;
revoke all on function public.claim_prekey_bundle(uuid) from public, anon;
grant execute on function public.claim_prekey_bundle(uuid) to authenticated;

-- How many of my one-time keys are left, so the app knows when to refill.
create or replace function public.my_prekey_counts()
returns jsonb language sql stable security definer set search_path to 'public' as $$
  select jsonb_build_object(
    'oneTime', (select count(*) from public.protocol_one_time_prekeys where user_id = auth.uid()),
    'pqOneTime', (select count(*) from public.protocol_pq_prekeys where user_id = auth.uid() and one_time),
    'hasIdentity', exists (select 1 from public.protocol_identity where user_id = auth.uid())
  );
$$;
revoke all on function public.my_prekey_counts() from public, anon;
grant execute on function public.my_prekey_counts() to authenticated;
