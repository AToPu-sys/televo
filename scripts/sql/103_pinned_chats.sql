-- Pinned chats: a per-person flag on the participant row, so one person's pins
-- never show up for the other side. At most 5 pins per person.
alter table public.conversation_participants
  add column if not exists pinned_at timestamptz;

create or replace function public.set_chat_pinned(p_conversation uuid, p_pinned boolean)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid := (select auth.uid());
  v_count int;
begin
  if v_user is null then
    raise exception 'not signed in' using errcode = '28000';
  end if;

  if p_pinned then
    select count(*) into v_count
    from public.conversation_participants
    where user_id = v_user and pinned_at is not null and deleted_at is null
      and conversation_id <> p_conversation;
    if v_count >= 5 then
      raise exception 'pin_limit' using errcode = 'P0001';
    end if;
  end if;

  update public.conversation_participants
     set pinned_at = case when p_pinned then now() else null end
   where conversation_id = p_conversation and user_id = v_user;
end;
$$;

revoke all on function public.set_chat_pinned(uuid, boolean) from public, anon;
grant execute on function public.set_chat_pinned(uuid, boolean) to authenticated;
