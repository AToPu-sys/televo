import { useEffect, useState } from "react";

import { supabase } from "../lib/supabase";

export type MessageHit = {
  id: string;
  conversationId: string;
  senderId: string;
  body: string;
  createdAt: string;
};

/**
 * Searches the text of the person's cloud-chat messages on the server
 * (scripts/sql/105_search_messages.sql). Waits 350 ms after the last
 * keystroke, ignores answers that arrive after the query changed, and does
 * nothing under 2 characters. Secret Chats are never part of the results.
 */
export function useMessageSearch(query: string, conversationId?: string) {
  const [hits, setHits] = useState<MessageHit[]>([]);
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    const term = query.trim();
    if (term.length < 2) {
      setHits([]);
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const timer = setTimeout(async () => {
      const { data, error } = await supabase.rpc("search_messages", {
        p_query: term,
        p_conversation: conversationId ?? null,
        p_limit: 40,
      });
      if (cancelled) return;
      setHits(
        error
          ? []
          : (data ?? []).map((row) => ({
              id: row.id,
              conversationId: row.conversation_id,
              senderId: row.sender_id,
              body: row.body,
              createdAt: row.created_at,
            }))
      );
      setSearching(false);
    }, 350);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query, conversationId]);

  return { hits, searching };
}
