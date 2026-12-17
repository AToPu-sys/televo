-- Saved messages ("Favorites"): a private chat with only yourself, for notes,
-- links and files you want to keep. It is an ordinary group-kind conversation
-- with a single member, flagged so the app can show its own name and icon and
-- hide the call and member controls.
alter table public.conversations
  add column if not exists is_saved boolean not null default false;

create unique index if not exists conversations_one_saved_per_user
  on public.conversations (created_by) where is_saved;

create or replace function public.get_saved_chat()
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid := (select auth.uid());
  v_id uuid;
begin
  if v_user is null then
    raise exception 'not signed in' using errcode = '28000';
  end if;

  select c.id into v_id
  from public.conversations c
  where c.is_saved and c.created_by = v_user;

  if v_id is null then
    insert into public.conversations (id, kind, title, created_by, is_saved)
    values (gen_random_uuid(), 'group', 'Saved', v_user, true)
    returning id into v_id;
    insert into public.conversation_participants (conversation_id, user_id, is_admin)
    values (v_id, v_user, true);
  else
    -- Un-hide it if the person deleted it from their list.
    update public.conversation_participants
       set deleted_at = null
     where conversation_id = v_id and user_id = v_user and deleted_at is not null;
  end if;

  return v_id;
end;
$$;

revoke all on function public.get_saved_chat() from public, anon;
grant execute on function public.get_saved_chat() to authenticated;
