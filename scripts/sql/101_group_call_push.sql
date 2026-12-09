-- 101: ring people invited to a group call with a VoIP push
-- (supabase/functions/send-group-call-push), so the system incoming-call
-- screen appears even when Televo is closed. Fires when someone becomes
-- "ringing": a new invitation, or being added again after leaving/declining.

create or replace function private.notify_group_call_invite()
returns trigger language plpgsql security definer set search_path = '' as $$
declare secret text; v_kind text;
begin
  if new.status <> 'ringing' then return new; end if;
  if tg_op = 'UPDATE' and old.status = 'ringing' and old.invited_at = new.invited_at then return new; end if;
  select value into secret from private.app_secrets where key = 'webhook_shared_secret';
  select kind::text into v_kind from public.group_calls where id = new.group_call_id;
  perform net.http_post(
    url := 'https://dzoemidyjeeqzifucvpt.supabase.co/functions/v1/send-group-call-push',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-webhook-secret', secret),
    body := jsonb_build_object('invite', jsonb_build_object(
      'group_call_id', new.group_call_id, 'user_id', new.user_id,
      'invited_by', new.invited_by, 'kind', v_kind))
  );
  return new;
end;
$$;
revoke all on function private.notify_group_call_invite() from public, anon, authenticated;

drop trigger if exists on_group_call_invite_push on public.group_call_members;
create trigger on_group_call_invite_push
  after insert or update of status, invited_at on public.group_call_members
  for each row execute function private.notify_group_call_invite();
