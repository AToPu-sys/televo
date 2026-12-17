-- The phone number decides who finds you from their address book, and it is
-- not verified by SMS. Until it is, make it hard to abuse:
--   * it can only change through set_my_phone (the column grant let any
--     signed-in client write it directly);
--   * it cannot be removed;
--   * once set, it can change once in 30 days.

alter table public.profiles add column if not exists phone_changed_at timestamptz;

revoke update (phone), insert (phone) on public.profiles from authenticated, anon;

create or replace function public.set_my_phone(new_phone text default null)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  old_phone text;
  changed_at timestamptz;
begin
  if (select auth.uid()) is null then
    raise exception 'not authenticated';
  end if;
  if new_phone is null or new_phone !~ '^\+[1-9][0-9]{6,14}$' then
    raise exception 'Phone must be in international format, e.g. +14155552671';
  end if;

  select phone, phone_changed_at into old_phone, changed_at
    from public.profiles where id = (select auth.uid()) for update;

  if old_phone = new_phone then
    return;
  end if;
  if old_phone is not null and changed_at > now() - interval '30 days' then
    raise exception 'phone_change_too_soon';
  end if;

  update public.profiles
     set phone = new_phone,
         -- adding a first number does not start the waiting period
         phone_changed_at = case when old_phone is null then null else now() end
   where id = (select auth.uid());
end;
$$;

revoke execute on function public.set_my_phone(text) from anon, public;
grant execute on function public.set_my_phone(text) to authenticated;
