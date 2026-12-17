-- Fixes from the security review of 104, 109 and 110.

-- 1. Only get_saved_chat may mark a chat as Saved: any participant could flag a
-- shared group and receive its creator's private notes. (get_saved_chat is
-- security definer, so current_user there is the function's owner.)
create or replace function public.guard_saved_flag()
returns trigger language plpgsql as $$
begin
  if current_user in ('authenticated', 'anon')
     and new.is_saved is distinct from (case when tg_op = 'UPDATE' then old.is_saved else false end) then
    raise exception 'conversation_immutable_field' using errcode = 'insufficient_privilege';
  end if;
  return new;
end;
$$;
drop trigger if exists guard_saved_flag on public.conversations;
create trigger guard_saved_flag before insert or update on public.conversations
  for each row execute function public.guard_saved_flag();

create or replace function public.get_saved_chat()
returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_user uuid := (select auth.uid());
  v_id uuid;
begin
  if v_user is null then
    raise exception 'not signed in' using errcode = '28000';
  end if;

  select c.id into v_id from public.conversations c
   where c.is_saved and c.created_by = v_user and c.kind = 'group' and not c.is_encrypted
     and not exists (select 1 from public.conversation_participants p
                      where p.conversation_id = c.id and p.user_id <> v_user);

  if v_id is null then
    update public.conversations set is_saved = false where is_saved and created_by = v_user;
    insert into public.conversations (id, kind, title, created_by, is_saved)
    values (gen_random_uuid(), 'group', 'Saved', v_user, true)
    returning id into v_id;
    insert into public.conversation_participants (conversation_id, user_id, is_admin)
    values (v_id, v_user, true);
  else
    update public.conversation_participants set deleted_at = null
     where conversation_id = v_id and user_id = v_user and deleted_at is not null;
  end if;
  return v_id;
end;
$$;

-- 2. Profiles are created by handle_new_user and removed with the account.
-- Deleting and re-inserting one's own row skipped the number rules.
revoke insert, delete on public.profiles from authenticated, anon;

-- 3. The number is not confirmed by the incoming message alone: the Mac answers
-- the sender with a second code, which has to be typed into the account that
-- asked. Someone talked into sending a stranger's code keeps their number.
alter table public.phone_verifications
  add column if not exists sender text,
  add column if not exists reply_code text,
  add column if not exists attempts int not null default 0;

create or replace function public.confirm_phone_verification(secret text, p_code text, sender text)
returns text language plpgsql security definer set search_path = public, extensions as $$
declare
  req public.phone_verifications%rowtype;
  answer text;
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
  -- The first sender of a code is the only one answered.
  if not found or (req.sender is not null and req.sender <> confirm_phone_verification.sender) then
    return 'unknown_code';
  end if;

  answer := coalesce(req.reply_code,
    lpad(((('x' || encode(gen_random_bytes(4), 'hex'))::bit(32)::bigint) % 1000000)::text, 6, '0'));
  update public.phone_verifications v
     set sender = confirm_phone_verification.sender, reply_code = answer
   where v.id = req.id;
  return 'reply:' || answer;
end;
$$;

create or replace function public.finish_phone_verification(p_code text)
returns text language plpgsql security definer set search_path = public as $$
declare
  me uuid := (select auth.uid());
  req public.phone_verifications%rowtype;
begin
  if me is null then raise exception 'not authenticated'; end if;
  select * into req from public.phone_verifications v
   where v.user_id = me and v.done_at is null and v.sender is not null
     and v.created_at > now() - interval '15 minutes'
   order by v.id desc limit 1 for update;
  if not found then return 'not_received'; end if;
  if req.attempts >= 5 then return 'too_many'; end if;
  if req.reply_code is distinct from p_code then
    update public.phone_verifications set attempts = attempts + 1 where id = req.id;
    return 'wrong_code';
  end if;

  -- Whoever proves the number gets it, over anyone who only typed it in.
  update public.profiles set phone = null, phone_verified_at = null
   where phone = req.sender and id <> me;
  update public.profiles
     set phone = req.sender, phone_verified_at = now(), phone_changed_at = now()
   where id = me;
  update public.phone_verifications set done_at = now() where id = req.id;
  return 'verified';
end;
$$;
revoke execute on function public.finish_phone_verification(text) from public, anon;
grant execute on function public.finish_phone_verification(text) to authenticated;
