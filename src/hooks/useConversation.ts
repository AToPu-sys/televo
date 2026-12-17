import { useCallback, useEffect, useState } from "react";

import { supabase } from "../lib/supabase";
import { plural, t } from "../lib/i18n";

export type ConversationHeader = {
  id: string;
  kind: "direct" | "group";
  title: string;
  subtitle: string | null;
  avatarUrl: string | null;
  otherUserId: string | null;
  isEncrypted: boolean;
  selfDestructSeconds: number | null;
  /** True once the other participant has deleted their account
   * (profiles.is_deleted — see 063_soft_delete_account.sql). Their old
   * messages stay in this conversation; the server already rejects new
   * ones from either side via enforce_ban_on_message/enforce_ban_on_call,
   * this just lets the UI stop offering the call/send controls proactively
   * instead of letting the user hit that error. Always false for a group
   * (no single "other participant" to check). */
  otherIsDeleted: boolean;
  /** The person's private notes-to-self chat ("Saved messages"). */
  isSaved: boolean;
};

/** Loads the header details for one conversation (title, avatar, member count). */
export function useConversation(conversationId: string | undefined, userId: string | undefined) {
  const [conversation, setConversation] = useState<ConversationHeader | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    if (!conversationId) {
      setConversation(null);
      setLoading(false);
      return;
    }

    // participants.user_id references auth.users rather than public.profiles,
    // so the profile is fetched in a follow-up query rather than embedded.
    const { data, error } = await supabase
      .from("conversations")
      .select(
        `
        id,
        kind,
        title,
        avatar_url,
        is_encrypted,
        is_saved,
        self_destruct_seconds,
        conversation_participants ( user_id )
      `
      )
      .eq("id", conversationId)
      .single();

    if (error || !data) {
      // Previously silent — a query failure here (session not fully
      // established yet, RLS denying the row, a network blip) left
      // `conversation` null with zero trace anywhere, which looked
      // identical to "this chat genuinely doesn't exist" from every call
      // site downstream. Logged so a report like "every chat shows Unable
      // to decrypt" can actually be diagnosed instead of guessed at.
      if (error) {
        console.error("[useConversation] load failed:", error.message, { conversationId });
      }
      setLoading(false);
      return;
    }

    const participants = data.conversation_participants ?? [];

    if (data.kind === "group") {
      setConversation({
        id: data.id,
        kind: "group",
        title: data.is_saved ? t("Saved messages") : data.title ?? "Group",
        isSaved: !!data.is_saved,
        subtitle: data.is_saved ? null : plural(participants.length, "member", "members", ["участник", "участника", "участников"]),
        avatarUrl: data.avatar_url ?? null,
        otherUserId: null,
        // Was hardcoded false regardless of the server's actual value —
        // startEncryptedChat supports groups (wraps the session key to every
        // member), but the client could never see that a group was already
        // encrypted. That made the chat screen's auto-encrypt effect try to
        // re-encrypt an already-encrypted group on every open (generating a
        // new session key each time, never actually used for sending since
        // useMessages was ALSO never told the group was encrypted), and it
        // silently sent every group message in plaintext regardless of the
        // server-side flag.
        isEncrypted: data.is_encrypted,
        selfDestructSeconds: data.self_destruct_seconds,
        otherIsDeleted: false,
      });
      setLoading(false);
      return;
    }

    const other = participants.find((participant) => participant.user_id !== userId);

    if (!other) {
      setConversation({
        id: data.id,
        kind: "direct",
        title: "Unknown",
        subtitle: null,
        avatarUrl: null,
        otherUserId: null,
        isEncrypted: data.is_encrypted,
        selfDestructSeconds: data.self_destruct_seconds,
        otherIsDeleted: false,
        isSaved: false,
      });
      setLoading(false);
      return;
    }

    // Published immediately with a placeholder title, BEFORE the profile
    // round trip below — otherUserId and isEncrypted (everything
    // app/chat/[id].tsx actually gates message loading and encryption on)
    // are already known at this point. Waiting for the profile query first
    // used to hold `loading` true for two SEQUENTIAL round trips
    // (conversations, then profiles) before useMessages was even allowed to
    // start fetching — the profile is display-only (name/avatar in the
    // header) and has no bearing on whether messages can load, so gating on
    // it here was pure added latency on every single chat open, felt as
    // "chats take a while to open" even on a fast connection.
    // Empty title, not a placeholder string: app/chat/[id].tsx's header
    // already falls back to "Chat" for a falsy title (`conversation?.title
    // ?? "Chat"`) and separately checks its OWN `loadingConversation` flag
    // for a "…" spinner state — a literal "…" here would have raced that
    // and briefly shown as the actual conversation title once `loading`
    // flips false one line down, instead of either intended state.
    setConversation({
      id: data.id,
      kind: "direct",
      title: "",
      subtitle: null,
      avatarUrl: null,
      otherUserId: other.user_id,
      isEncrypted: data.is_encrypted,
      selfDestructSeconds: data.self_destruct_seconds,
      otherIsDeleted: false,
        isSaved: false,
    });
    setLoading(false);

    const { data: profile, error: profileError } = await supabase
      .from("profiles")
      .select("display_name, username, avatar_url, is_deleted")
      .eq("id", other.user_id)
      .single();

    // This used to fail silently into the "Unknown" fallback below with zero
    // trace — found live 2026-10-03 when a missing column-level GRANT (see
    // 066_grant_is_deleted_select.sql) made this query reject outright
    // ("permission denied for table profiles") and every direct chat's
    // header read "Unknown" with no way to tell a permissions error apart
    // from a profile that genuinely doesn't exist.
    if (profileError) {
      console.error("[useConversation] profile fetch failed:", profileError.message, {
        otherUserId: other.user_id,
      });
    }

    // Fills in the real name/avatar once it arrives — a second, later render,
    // not a second thing the screen has to wait on before showing anything.
    setConversation((current) =>
      current && current.id === data.id
        ? {
            ...current,
            title: profile?.display_name ?? "Unknown",
            subtitle: profile?.username ? `@${String(profile.username)}` : null,
            avatarUrl: profile?.avatar_url ?? null,
            otherIsDeleted: profile?.is_deleted ?? false,
          }
        : current
    );
  }, [conversationId, userId]);

  useEffect(() => {
    setLoading(true);
    void load();
  }, [load]);

  return { conversation, loading, refresh: load };
}
