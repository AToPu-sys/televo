import { useCallback, useEffect, useRef, useState } from "react";

import { applyReaction, type ReactionMap } from "../lib/reactions";
import { supabase } from "../lib/supabase";
import { onUserChannelResync, subscribeUserEvents } from "../lib/userChannel";

const db = supabase as unknown as {
  from(table: string): {
    select(cols: string): { eq(col: string, v: string): Promise<{ data: unknown; error: { message: string } | null }> };
  };
  rpc(fn: string, args: object): Promise<{ error: { message: string } | null }>;
};

/** Reactions of one chat: loaded once, then kept current by the live channel.
 * `enabled` is false in Secret Chats, which have none. */
export function useReactions(conversationId: string | undefined, userId: string | undefined, enabled: boolean) {
  const [reactions, setReactions] = useState<ReactionMap>(new Map());
  const loadRef = useRef<() => Promise<void>>(async () => {});

  useEffect(() => {
    setReactions(new Map());
    if (!conversationId || !userId || !enabled) return;
    let active = true;
    const load = async () => {
      const { data } = await db
        .from("message_reactions")
        .select("message_id, user_id, emoji, messages!inner(conversation_id)")
        .eq("messages.conversation_id", conversationId);
      if (!active || !Array.isArray(data)) return;
      let next: ReactionMap = new Map();
      for (const row of data as { message_id: string; user_id: string; emoji: string }[]) {
        next = applyReaction(next, row.message_id, row.user_id, row.emoji);
      }
      setReactions(next);
    };
    loadRef.current = load;
    void load();
    const offEvents = subscribeUserEvents(userId, (event) => {
      if (event.type !== "reaction" || event.conversation_id !== conversationId) return;
      setReactions((current) => applyReaction(current, event.message_id, event.user_id, event.emoji));
    });
    // The channel has no replay: after a drop, read it all again.
    const offResync = onUserChannelResync(userId, () => void loadRef.current());
    return () => {
      active = false;
      offEvents();
      offResync();
    };
  }, [conversationId, userId, enabled]);

  /** React to a message; the same emoji again takes it back. Shown at once,
   * put right if the server refuses. */
  const react = useCallback(
    async (messageId: string, emoji: string | null) => {
      if (!userId) return;
      let previous: string | null = null;
      setReactions((current) => {
        previous = current.get(messageId)?.get(userId) ?? null;
        return applyReaction(current, messageId, userId, emoji);
      });
      const { error } = await db.rpc("react_to_message", { p_message: messageId, p_emoji: emoji });
      if (error) setReactions((current) => applyReaction(current, messageId, userId, previous));
    },
    [userId]
  );

  return { reactions, react };
}
