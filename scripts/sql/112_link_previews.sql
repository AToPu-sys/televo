-- Link previews for gettelevo.space/u/<username> and /join/<code>: a Cloudflare
-- Worker asks for the name, @username and photo (or the group's name and size)
-- to put in the card a messenger shows. Only that Worker can ask: it holds a
-- secret whose hash is stored here, so the names cannot be scraped.
create table if not exists public.link_preview_gateway (
  id boolean primary key default true check (id),
  secret_hash text not null
);
alter table public.link_preview_gateway enable row level security;
revoke all on public.link_preview_gateway from anon, authenticated;

create or replace function public.public_link_preview(secret text, p_kind text, p_key text)
returns table (title text, subtitle text, image text)
language plpgsql stable security definer set search_path = public, extensions as $$
begin
  if not exists (select 1 from public.link_preview_gateway g
                  where g.secret_hash = encode(digest(secret, 'sha256'), 'hex')) then
    raise exception 'forbidden';
  end if;
  if p_kind = 'u' then
    return query
    select coalesce(nullif(btrim(p.display_name), ''), p.username), '@' || p.username, p.avatar_url
    from public.profiles p
    where lower(p.username) = lower(p_key) and not p.is_deleted
    limit 1;
  elsif p_kind = 'join' then
    return query
    select c.title, (select count(*)::text from public.conversation_participants m where m.conversation_id = c.id), c.avatar_url
    from public.group_invite_links l
    join public.conversations c on c.id = l.conversation_id
    where l.code = p_key and l.revoked_at is null and not c.is_encrypted
    limit 1;
  end if;
end;
$$;
revoke execute on function public.public_link_preview(text, text, text) from public;
grant execute on function public.public_link_preview(text, text, text) to anon;
