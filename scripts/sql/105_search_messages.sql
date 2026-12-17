-- Message search for cloud chats. Cloud-chat bodies are stored encrypted with
-- the server key and read through decrypt_message_for, which only answers for
-- a chat the caller is in. This looks through the caller's 3000 newest text
-- messages (optionally in one chat) and returns the ones that contain the
-- words. Secret Chats are not searched here: the server cannot read them.
create or replace function public.search_messages(
  p_query text,
  p_conversation uuid default null,
  p_limit int default 40
)
returns table (
  id uuid,
  conversation_id uuid,
  sender_id uuid,
  body text,
  created_at timestamptz
)
language plpgsql
stable
set search_path = public
as $$
declare
  v_user uuid := (select auth.uid());
  v_q text := trim(coalesce(p_query, ''));
begin
  if v_user is null then
    raise exception 'not signed in' using errcode = '28000';
  end if;
  if char_length(v_q) < 2 or char_length(v_q) > 100 then
    return;
  end if;
  v_q := replace(replace(replace(v_q, '\', '\\'), '%', '\%'), '_', '\_');

  return query
  with recent as (
    select m.id, m.conversation_id, m.sender_id, m.created_at
    from public.messages m
    join public.conversation_participants p
      on p.conversation_id = m.conversation_id and p.user_id = v_user and p.deleted_at is null
    join public.conversations c on c.id = m.conversation_id and not c.is_encrypted
    where m.kind = 'text'
      and (m.expires_at is null or m.expires_at > now())
      and (p_conversation is null or m.conversation_id = p_conversation)
    order by m.created_at desc
    limit 3000
  ), decrypted as (
    select r.id, r.conversation_id, r.sender_id, public.decrypt_message_for(r.id) as body, r.created_at
    from recent r
  )
  select d.id, d.conversation_id, d.sender_id, d.body, d.created_at
  from decrypted d
  where d.body ilike '%' || v_q || '%' escape '\'
  order by d.created_at desc
  limit least(greatest(p_limit, 1), 100);
end;
$$;

revoke all on function public.search_messages(text, uuid, int) from public, anon;
grant execute on function public.search_messages(text, uuid, int) to authenticated;
