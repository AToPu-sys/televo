import { useCallback, useEffect, useState } from "react";

import { supabase } from "../lib/supabase";
import { onUserChannelResync, subscribeUserEvents } from "../lib/userChannel";
import type { Database } from "../types/database";

type CallRow = Database["public"]["Tables"]["calls"]["Row"];

export type CallLogEntry = {
  id: string;
  conversationId: string;
  peerId: string;
  peerName: string;
  peerAvatarUrl: string | null;
  kind: "audio" | "video";
  direction: "outgoing" | "incoming";
  status: CallRow["status"];
  startedAt: string;
  durationSeconds: number | null;
  /** A group call: who else was in it (first names), not the one peer. */
  group?: { names: string[]; people: number };
};

const PAGE_SIZE = 100;

/** Every call the signed-in user was party to, across every conversation —
 * Telegram's "Calls" tab. RLS on `calls` already scopes this to conversations
 * the user participates in, same as messages. */
export function useCallLog(userId: string | undefined) {
  const [entries, setEntries] = useState<CallLogEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!userId) {
      setEntries([]);
      setLoading(false);
      return;
    }

    setError(null);

    const { data: calls, error: callsError } = await supabase
      .from("calls")
      .select("*")
      .order("started_at", { ascending: false })
      .limit(PAGE_SIZE);

    if (callsError) {
      setError(callsError.message);
      setLoading(false);
      return;
    }

    const relevant = calls ?? [];
    const conversationIds = Array.from(new Set(relevant.map((call) => call.conversation_id)));

    // Resolve the "other participant" for each conversation the calls
    // belong to, same pattern as useChats — conversation_participants.user_id
    // references auth.users, so profiles need a follow-up query.
    const { data: participantRows } = conversationIds.length
      ? await supabase
          .from("conversation_participants")
          .select("conversation_id, user_id")
          .in("conversation_id", conversationIds)
      : { data: [] };

    const otherUserByConversation = new Map<string, string>();
    for (const row of participantRows ?? []) {
      if (row.user_id !== userId) {
        otherUserByConversation.set(row.conversation_id, row.user_id);
      }
    }

    const otherUserIds = Array.from(new Set(Array.from(otherUserByConversation.values())));
    const { data: profiles } = otherUserIds.length
      ? await supabase.from("profiles").select("id, display_name, avatar_url").in("id", otherUserIds)
      : { data: [] };

    const profileById = new Map((profiles ?? []).map((profile) => [profile.id, profile]));

    // Group calls this user was in (RLS shows only those), newest first. A 1:1
    // call that grew into one shows once, as the group call.
    const { data: groupData } = await (supabase as unknown as {
      from(t: string): { select(c: string): { order(c: string, o: object): { limit(n: number): Promise<{ data: unknown }> } } };
    })
      .from("group_calls")
      .select("id, origin_conversation_id, origin_call_id, created_by, kind, started_at, ended_at, group_call_members(user_id, status, joined_at)")
      .order("started_at", { ascending: false })
      .limit(PAGE_SIZE);
    type GroupRow = {
      id: string; origin_conversation_id: string | null; origin_call_id: string | null; created_by: string;
      kind: "audio" | "video"; started_at: string; ended_at: string | null;
      group_call_members: { user_id: string; status: string; joined_at: string | null }[];
    };
    const groups = Array.isArray(groupData) ? (groupData as GroupRow[]) : [];
    const absorbed = new Set(groups.map((g) => g.origin_call_id).filter(Boolean));
    const memberIds = Array.from(new Set(groups.flatMap((g) => g.group_call_members.map((m) => m.user_id)))).filter((u) => u !== userId);
    const { data: memberProfiles } = memberIds.length
      ? await supabase.from("profiles").select("id, display_name").in("id", memberIds)
      : { data: [] };
    const nameById = new Map((memberProfiles ?? []).map((p) => [p.id, p.display_name as string]));
    const groupEntries: CallLogEntry[] = groups.map((g) => {
      const others = g.group_call_members.filter((m) => m.user_id !== userId && (m.joined_at || g.created_by === m.user_id));
      const mine = g.group_call_members.find((m) => m.user_id === userId)?.status ?? "left";
      const names = others.map((m) => (nameById.get(m.user_id) ?? "").split(" ")[0]).filter(Boolean);
      return {
        id: g.id,
        conversationId: g.origin_conversation_id ?? "",
        peerId: "",
        peerName: "Group call",
        peerAvatarUrl: null,
        kind: g.kind,
        direction: g.created_by === userId ? "outgoing" : "incoming",
        status: mine === "missed" ? "missed" : mine === "declined" ? "declined" : "ended",
        startedAt: g.started_at,
        durationSeconds:
          g.ended_at && mine !== "missed" && mine !== "declined"
            ? Math.max(0, Math.round((new Date(g.ended_at).getTime() - new Date(g.started_at).getTime()) / 1000))
            : null,
        group: { names, people: g.group_call_members.filter((m) => m.joined_at).length || g.group_call_members.length },
      };
    });

    const oneToOne = relevant.filter((call) => !absorbed.has(call.id)).map((call) => {
        const peerId = otherUserByConversation.get(call.conversation_id) ?? "";
        const profile = profileById.get(peerId);
        const durationSeconds =
          call.answered_at && call.ended_at
            ? Math.max(
                0,
                Math.round(
                  (new Date(call.ended_at).getTime() - new Date(call.answered_at).getTime()) / 1000
                )
              )
            : null;

        return {
          id: call.id,
          conversationId: call.conversation_id,
          peerId,
          peerName: profile?.display_name ?? "Unknown",
          peerAvatarUrl: profile?.avatar_url ?? null,
          kind: call.kind,
          direction: call.caller_id === userId ? "outgoing" : "incoming",
          status: call.status,
          startedAt: call.started_at,
          durationSeconds,
        } as CallLogEntry;
      });
    setEntries([...oneToOne, ...groupEntries].sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1)));
    setLoading(false);
  }, [userId]);

  useEffect(() => {
    setLoading(true);
    void load();
  }, [load]);

  useEffect(() => {
    if (!userId) return;

    // Only this user's calls arrive on their channel (src/lib/userChannel.ts);
    // after a reconnect, re-read in case one was missed.
    const offEvents = subscribeUserEvents(userId, (event) => {
      if (event.type === "call_insert" || event.type === "call_update" || event.type === "group_call") void load();
    });
    const offResync = onUserChannelResync(userId, () => void load());
    return () => {
      offEvents();
      offResync();
    };
  }, [userId, load]);

  return { entries, loading, error, refresh: load };
}
