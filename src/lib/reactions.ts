// Reactions to messages (scripts/sql/102): one emoji per person per message,
// cloud chats only.

export const REACTIONS = ["❤️", "👍", "😂", "😮", "😢", "🔥", "🙏", "👎"] as const;

export type ReactionSummary = {
  emoji: string;
  count: number;
  /** I reacted with this one. */
  mine: boolean;
  /** Who, newest first — for a tooltip or a list later. */
  userIds: string[];
};

/** message id → user id → emoji. */
export type ReactionMap = Map<string, Map<string, string>>;

/** The chips under a message: one per emoji, most used first. */
export function summarize(byUser: Map<string, string> | undefined, me: string | undefined): ReactionSummary[] {
  if (!byUser || byUser.size === 0) return [];
  const groups = new Map<string, ReactionSummary>();
  for (const [userId, emoji] of byUser) {
    const g = groups.get(emoji) ?? { emoji, count: 0, mine: false, userIds: [] };
    g.count += 1;
    g.userIds.push(userId);
    if (userId === me) g.mine = true;
    groups.set(emoji, g);
  }
  return [...groups.values()].sort((a, b) => b.count - a.count || REACTIONS.indexOf(a.emoji as never) - REACTIONS.indexOf(b.emoji as never));
}

/** Applies one change, returning a new map (so React sees it). */
export function applyReaction(map: ReactionMap, messageId: string, userId: string, emoji: string | null): ReactionMap {
  const next = new Map(map);
  const inner = new Map(next.get(messageId) ?? []);
  if (emoji) inner.set(userId, emoji);
  else inner.delete(userId);
  if (inner.size) next.set(messageId, inner);
  else next.delete(messageId);
  return next;
}
