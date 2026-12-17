-- Phone verification without an SMS provider: the person sends a code by
-- iMessage from their iPhone to Televo's address; a Mac reads it and reports
-- the sender's number, which Apple has already verified.

alter table public.profiles add column if not exists phone_verified_at timestamptz;

-- One row: where to send the code, and the hash of the Mac's secret.
create table if not exists public.phone_gateway (
  id boolean primary key default true check (id),
  address text,
  secret_hash text not null
);
create table if not exists public.phone_verifications (
  id bigint generated always as identity primary key,
  user_id uuid not null references public.profiles(id) on delete cascade,
  code text not null unique,
  created_at timestamptz not null default now(),
  done_at timestamptz
);
alter table public.phone_gateway enable row level security;
alter table public.phone_verifications enable row level security;
revoke all on public.phone_gateway, public.phone_verifications from anon, authenticated;

-- The app: is verification available, is my number verified.
create or replace function public.my_phone_verification()
returns table (available boolean, verified boolean)
language sql stable security definer set search_path = public
as $$
  select exists (select 1 from public.phone_gateway where address is not null),
         coalesce((select phone_verified_at is not null from public.profiles
                    where id = (select auth.uid())), false);
$$;

create or replace function public.start_phone_verification()
returns table (code text, address text)
language plpgsql security definer set search_path = public, extensions
as $$
declare
  me uuid := (select auth.uid());
  target text;
  fresh text;
begin
  if me is null then raise exception 'not authenticated'; end if;
  select g.address into target from public.phone_gateway g;
  if target is null then raise exception 'verification_unavailable'; end if;
  if (select count(*) from public.phone_verifications v
       where v.user_id = me and v.created_at > now() - interval '1 day') >= 5 then
    raise exception 'too_many_attempts';
  end if;
  fresh := upper(encode(gen_random_bytes(4), 'hex'));
  insert into public.phone_verifications (user_id, code) values (me, fresh);
  return query select fresh, target;
end;
$$;

-- The Mac. It holds its own narrow secret, not the service key: all it can do
-- is match a code a signed-in person asked for in the last 15 minutes.
create or replace function public.confirm_phone_verification(secret text, p_code text, sender text)
returns text
language plpgsql security definer set search_path = public, extensions
as $$
declare
  req public.phone_verifications%rowtype;
begin
  if not exists (select 1 from public.phone_gateway g
                  where g.secret_hash = encode(digest(secret, 'sha256'), 'hex')) then
    raise exception 'forbidden';
  end if;
  if sender !~ '^\+[1-9][0-9]{6,14}$' then return 'bad_sender'; end if;

  select * into req from public.phone_verifications v
   where v.code = upper(p_code) and v.done_at is null
     and v.created_at > now() - interval '15 minutes'
   for update;
  if not found then return 'unknown_code'; end if;

  -- Whoever proves the number gets it, over anyone who only typed it in.
  update public.profiles set phone = null, phone_verified_at = null
   where phone = sender and id <> req.user_id;
  update public.profiles
     set phone = sender, phone_verified_at = now(), phone_changed_at = now()
   where id = req.user_id;
  update public.phone_verifications set done_at = now() where id = req.id;
  return 'verified';
end;
$$;

-- A number typed by hand is never verified.
create or replace function public.clear_phone_verification()
returns trigger language plpgsql as $$
begin
  if new.phone is distinct from old.phone and new.phone_verified_at is not distinct from old.phone_verified_at then
    new.phone_verified_at := null;
  end if;
  return new;
end;
$$;
drop trigger if exists profiles_clear_phone_verification on public.profiles;
create trigger profiles_clear_phone_verification before update of phone on public.profiles
  for each row execute function public.clear_phone_verification();

revoke execute on function public.my_phone_verification() from public, anon;
revoke execute on function public.start_phone_verification() from public, anon;
revoke execute on function public.confirm_phone_verification(text, text, text) from public;
grant execute on function public.my_phone_verification() to authenticated;
grant execute on function public.start_phone_verification() to authenticated;
grant execute on function public.confirm_phone_verification(text, text, text) to anon;
