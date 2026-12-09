// Rings one person invited to a group call (scripts/sql/101): a VoIP push
// that makes iOS show the system incoming-call screen even when Televo is
// not running. The app's PushKit handler (modules/expo-callkit) recognises
// the `groupCallId` key and hands the call to useGroupCall, never to the
// 1:1 call manager.
//
// Separate from send-voip-push on purpose, so the group-call path can change
// without touching the 1:1 path that is known to work. The APNs sending code
// is the same; see send-voip-push for why both gateways are always tried.
import "@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

type Invite = {
  group_call_id: string;
  user_id: string;
  invited_by: string | null;
  kind: "audio" | "video";
};

let cachedHttpClient: Deno.HttpClient | null = null;

function getApnsHttpClient(): Deno.HttpClient {
  if (cachedHttpClient) return cachedHttpClient;
  const certB64 = Deno.env.get("APNS_VOIP_CERT_B64");
  const keyB64 = Deno.env.get("APNS_VOIP_KEY_B64");
  if (!certB64 || !keyB64) throw new Error("APNS_VOIP_CERT_B64 / APNS_VOIP_KEY_B64 are not configured");
  cachedHttpClient = Deno.createHttpClient({ cert: atob(certB64), key: atob(keyB64) });
  return cachedHttpClient;
}

async function sendVoipPush(deviceToken: string, payload: Record<string, unknown>) {
  const configuredTopic = Deno.env.get("APNS_TOPIC") ?? "com.televo.app";
  const topic = configuredTopic.endsWith(".voip") ? configuredTopic : `${configuredTopic}.voip`;
  const hosts = ["https://api.push.apple.com", "https://api.sandbox.push.apple.com"];
  const attempts = await Promise.all(
    hosts.map(async (host) => {
      try {
        const response = await fetch(`${host}/3/device/${deviceToken}`, {
          method: "POST",
          client: getApnsHttpClient(),
          headers: {
            "apns-topic": topic,
            "apns-push-type": "voip",
            "apns-priority": "10",
            "apns-expiration": "0",
          },
          body: JSON.stringify(payload),
        });
        if (response.ok) return { ok: true as const, error: "" };
        return { ok: false as const, error: `${host}: ${response.status} ${await response.text()}` };
      } catch (error) {
        return { ok: false as const, error: `${host}: ${String(error)}` };
      }
    })
  );
  if (attempts.some((a) => a.ok)) return { ok: true as const, error: "" };
  return { ok: false as const, error: attempts.map((a) => a.error).join(" | ") };
}

Deno.serve(async (req) => {
  // Fail closed: a forged call could show a fake incoming-call screen.
  const webhookSecret = Deno.env.get("WEBHOOK_SHARED_SECRET");
  if (!webhookSecret) return new Response("server not configured", { status: 500 });
  if (req.headers.get("x-webhook-secret") !== webhookSecret) return new Response("unauthorized", { status: 401 });

  let invite: Invite;
  try {
    invite = (await req.json()).invite;
  } catch {
    return new Response("bad request", { status: 400 });
  }
  if (!invite?.group_call_id || !invite.user_id) return new Response("ignored", { status: 200 });

  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

  // Still ringing in a call that is still going? (The trigger fires on the
  // write; by the time this runs the person may have answered elsewhere.)
  const [{ data: member }, { data: call }, { data: profile }] = await Promise.all([
    admin.from("group_call_members").select("status").eq("group_call_id", invite.group_call_id).eq("user_id", invite.user_id).maybeSingle(),
    admin.from("group_calls").select("id, kind, ended_at, origin_conversation_id").eq("id", invite.group_call_id).maybeSingle(),
    admin.from("profiles").select("notify_calls").eq("id", invite.user_id).maybeSingle(),
  ]);
  if (!member || member.status !== "ringing" || !call || call.ended_at) return new Response("not ringing", { status: 200 });
  if (profile && profile.notify_calls === false) return new Response("calls muted", { status: 200 });

  // What the system screen shows: a group chat's name, otherwise the people
  // already in the call ("Alice, Bob +1").
  let title = "Group call";
  if (call.origin_conversation_id) {
    const { data: conv } = await admin.from("conversations").select("kind, title").eq("id", call.origin_conversation_id).maybeSingle();
    if (conv?.kind === "group" && conv.title) title = conv.title;
  }
  if (title === "Group call") {
    const { data: joined } = await admin
      .from("group_call_members")
      .select("user_id")
      .eq("group_call_id", call.id)
      .eq("status", "joined")
      .neq("user_id", invite.user_id);
    const ids = (joined ?? []).map((r) => r.user_id);
    if (ids.length) {
      const { data: people } = await admin.from("profiles").select("display_name").in("id", ids.slice(0, 3));
      const names = (people ?? []).map((p) => String(p.display_name ?? "").split(" ")[0]).filter(Boolean);
      if (names.length) title = ids.length > names.length ? `${names.join(", ")} +${ids.length - names.length}` : names.join(", ");
    }
  }

  const { data: tokenRows } = await admin.from("voip_push_tokens").select("apns_token").eq("user_id", invite.user_id);
  const tokens = (tokenRows ?? []).map((r) => r.apns_token as string);
  if (tokens.length === 0) return new Response("no voip tokens registered", { status: 200 });

  // Only what the system screen needs; nothing about the call's content.
  const apnsPayload = { aps: { alert: "" }, groupCallId: call.id, callerName: title, kind: call.kind };
  const results = await Promise.all(tokens.map((t) => sendVoipPush(t, apnsPayload)));
  const failures = results.filter((r) => !r.ok);
  if (failures.length) console.error("group call VoIP push failures:", failures.map((f) => f.error));

  // Same pruning rule as send-voip-push: only a token APNs itself calls dead.
  const dead = results
    .map((r, i) => ({ r, token: tokens[i] }))
    .filter(({ r }) => !r.ok && /BadDeviceToken|Unregistered|:\s*410\s/i.test(r.error))
    .map(({ token }) => token);
  if (dead.length) await admin.from("voip_push_tokens").delete().in("apns_token", dead);

  return failures.length === results.length ? new Response("all voip pushes failed", { status: 502 }) : new Response("ok");
});
