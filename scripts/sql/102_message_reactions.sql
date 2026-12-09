-- 102: reactions to messages (❤️ 👍 😂 …), one per person per message.
--
-- Cloud chats only. A Secret Chat's server must not learn anything it does
-- not need, and an emoji next to a message id is exactly that, so reactions
-- are refused there rather than stored in the clear.
--
-- Writes go through react_to_message() only; people read reactions of chats
-- they are in. Every change is pushed to the chat's members as a "reaction"
-- event on their private user channel (see 077).

create table if not exists public.message_reactions (
  message_id uuid not null references public.messages(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  emoji text not null,
  created_at timestamptz not null default now(),
  primary key (message_id, user_id)
);
create index if not exists message_reactions_by_message on public.message_reactions (message_id);

alter table public.message_reactions enable row level security;
revoke all on public.message_reactions from anon;
revoke insert, update, delete on public.message_reactions from authenticated;

-- Policies run as the reader, who cannot call into the private schema, so
-- the check lives in public. It answers only about the caller themselves.
create or replace function public.can_see_message(p_message uuid, p_user uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select p_user = auth.uid() and exists (
    select 1 from public.messages m
     where m.id = p_message and public.is_conversation_participant(m.conversation_id, p_user));
$$;
revoke all on function public.can_see_message(uuid, uuid) from public, anon;
grant execute on function public.can_see_message(uuid, uuid) to authenticated;

drop policy if exists "members read reactions" on public.message_reactions;
create policy "members read reactions" on public.message_reactions for select to authenticated
  using (public.can_see_message(message_id, (select auth.uid())));

-- Pass null to take your reaction back.
create or replace function public.react_to_message(p_message uuid, p_emoji text default null)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_user uuid := auth.uid();
  v_conv uuid;
  v_encrypted boolean;
begin
  if v_user is null then raise exception 'not signed in'; end if;
  if exists (select 1 from public.user_moderation where user_id = v_user and banned_until > now()) then
    raise exception 'account suspended';
  end if;
  select m.conversation_id, c.is_encrypted into v_conv, v_encrypted
    from public.messages m join public.conversations c on c.id = m.conversation_id
   where m.id = p_message;
  if v_conv is null or not public.is_conversation_participant(v_conv, v_user) then
    raise exception 'no such message';
  end if;
  if v_encrypted then raise exception 'reactions are not available in secret chats'; end if;

  if p_emoji is null then
    delete from public.message_reactions where message_id = p_message and user_id = v_user;
  else
    if p_emoji not in ('❤️', '👍', '👎', '😂', '😮', '😢', '🔥', '🙏') then
      raise exception 'this reaction is not available';
    end if;
    insert into public.message_reactions (message_id, user_id, emoji) values (p_message, v_user, p_emoji)
    on conflict (message_id, user_id) do update set emoji = excluded.emoji, created_at = now();
  end if;

  perform private.send_to_conversation(v_conv, 'reaction', jsonb_build_object(
    'message_id', p_message, 'conversation_id', v_conv, 'user_id', v_user, 'emoji', p_emoji));
end;
$$;
revoke all on function public.react_to_message(uuid, text) from public, anon;
grant execute on function public.react_to_message(uuid, text) to authenticated;
