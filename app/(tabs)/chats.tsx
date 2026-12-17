import { Ionicons } from "@expo/vector-icons";
import { useRouter } from "expo-router";
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { noteDayOfUse } from "../../src/lib/rating";
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { ActionSheet } from "../../src/components/ActionSheet";
import { Avatar } from "../../src/components/Avatar";
import { useAuth } from "../../src/hooks/useAuth";
import { useChats, type ChatSummary } from "../../src/hooks/useChats";
import { useMessageSearch } from "../../src/hooks/useMessageSearch";
import { useTheme } from "../../src/hooks/useTheme";
import { radius, spacing } from "../../src/theme";
import { supabase } from "../../src/lib/supabase";
import { useWideWeb } from "../../src/hooks/useWideWeb";
import { dateLocale, t, useLanguage } from "../../src/lib/i18n";

/** The Chats tab. On a wide browser window the list already sits in the
 * left sidebar (app/_layout.tsx), so the tab itself shows a prompt instead. */
export default function ChatsRoute() {
  const wide = useWideWeb();
  if (wide) return <SelectChatPlaceholder />;
  return <ChatsList />;
}

function SelectChatPlaceholder() {
  useLanguage();
  const { theme } = useTheme();
  return (
    <View style={{ flex: 1, alignItems: "center", justifyContent: "center", backgroundColor: theme.background, gap: 10 }}>
      <Ionicons name="chatbubbles-outline" size={48} color={theme.textSecondary} />
      <Text style={{ color: theme.text, fontSize: 18, fontWeight: "600" }}>{t("Select a chat")}</Text>
      <Text style={{ color: theme.textSecondary, fontSize: 14 }}>{t("Pick a conversation on the left to start messaging.")}</Text>
    </View>
  );
}

export function ChatsList() {
  useLanguage();
  const { theme } = useTheme();
  const { user } = useAuth();
  const router = useRouter();
  const { chats, loading, error, refresh, setPinned } = useChats(user?.id);
  const [sheetChat, setSheetChat] = useState<ChatSummary | null>(null);
  const [pinNotice, setPinNotice] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    void noteDayOfUse().catch(() => {});
  }, []);

  // Stable identities: an inline arrow here is a new prop every render,
  // which makes FlatList re-render every row and defeats ChatRow's memo.
  const renderChatRow = useCallback(
    ({ item, index }: { item: ChatSummary; index: number }) => (
      <ChatRow chat={item} index={index} onLongPress={setSheetChat} />
    ),
    []
  );

  const filtered = useMemo(() => {
    const term = query.trim().toLowerCase();
    if (!term) return chats;
    return chats.filter(
      (chat) =>
        chat.title.toLowerCase().includes(term) ||
        (chat.lastMessage ?? "").toLowerCase().includes(term)
    );
  }, [chats, query]);

  const { hits, searching } = useMessageSearch(query);
  const titleById = useMemo(() => new Map(chats.map((chat) => [chat.id, chat.title])), [chats]);

  async function handleRefresh() {
    setRefreshing(true);
    await refresh();
    setRefreshing(false);
  }

  return (
    <SafeAreaView style={[styles.container, { backgroundColor: theme.background }]} edges={["top"]}>
      <View style={[styles.header, { borderBottomColor: theme.border }]}>
        <Text style={[styles.headerTitle, { color: theme.text }]}>{t("Chats")}</Text>
        <View style={styles.headerActions}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("Saved messages")}
            onPress={async () => {
              const { data: savedId } = await supabase.rpc("get_saved_chat");
              if (savedId) router.push(`/chat/${savedId}`);
            }}
            hitSlop={10}
          >
            <Ionicons name="bookmark-outline" size={24} color={theme.accent} />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("New group")}
            onPress={() => router.push("/new-group")}
            hitSlop={10}
          >
            <Ionicons name="people-outline" size={25} color={theme.accent} />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("New chat")}
            onPress={() => router.push("/(tabs)/contacts")}
            hitSlop={10}
          >
            <Ionicons name="create-outline" size={26} color={theme.accent} />
          </Pressable>
        </View>
      </View>

      <View style={styles.searchWrapper}>
        <View style={[styles.search, { backgroundColor: theme.surfaceElevated }]}>
          <Ionicons name="search" size={18} color={theme.textSecondary} />
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder={t("Search")}
            placeholderTextColor={theme.textSecondary}
            style={[styles.searchInput, { color: theme.text }]}
            accessibilityLabel={t("Search chats")}
            returnKeyType="search"
          />
          {query.length > 0 ? (
            <Pressable
              onPress={() => setQuery("")}
              accessibilityRole="button"
              accessibilityLabel={t("Clear search")}
              hitSlop={10}
            >
              <Ionicons name="close-circle" size={18} color={theme.textSecondary} />
            </Pressable>
          ) : null}
        </View>
      </View>

      {loading ? (
        <View style={styles.center}>
          <ActivityIndicator size="large" color={theme.accent} />
        </View>
      ) : error ? (
        <View style={styles.center}>
          <Text style={[styles.emptyTitle, { color: theme.text }]}>{t("Couldn't load chats")}</Text>
          <Text style={[styles.emptyBody, { color: theme.textSecondary }]}>{error}</Text>
        </View>
      ) : (
        <FlatList
          data={filtered}
          keyExtractor={(item) => item.id}
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={handleRefresh}
              tintColor={theme.accent}
            />
          }
          ItemSeparatorComponent={() => (
            <View style={[styles.separator, { backgroundColor: theme.border }]} />
          )}
          ListEmptyComponent={
            // Messages found below must not be pushed off by "No matches".
            searching || (query.trim().length >= 2 && hits.length > 0) ? null : <View style={styles.center}>
              <Ionicons name="chatbubbles-outline" size={56} color={theme.textSecondary} />
              <Text style={[styles.emptyTitle, { color: theme.text }]}>
                {query ? t("No matches") : t("No chats yet")}
              </Text>
              <Text style={[styles.emptyBody, { color: theme.textSecondary }]}>
                {query
                  ? t("Try a different search term.")
                  : t("Start a conversation from the Contacts tab.")}
              </Text>
            </View>
          }
          renderItem={renderChatRow}
          ListFooterComponent={
            query.trim().length >= 2 ? (
              <View>
                <Text style={[styles.sectionTitle, { color: theme.textSecondary }]}>
                  {searching ? t("Searching messages…") : hits.length > 0 ? t("Messages") : ""}
                </Text>
                {hits.map((hit) => (
                  <Pressable
                    key={hit.id}
                    accessibilityRole="button"
                    onPress={() => router.push(`/chat/${hit.conversationId}`)}
                    style={({ pressed }) => [
                      styles.hit,
                      { backgroundColor: pressed ? theme.surfaceElevated : "transparent" },
                    ]}
                  >
                    <View style={styles.rowTop}>
                      <Text style={[styles.rowTitle, { color: theme.text }]} numberOfLines={1}>
                        {titleById.get(hit.conversationId) ?? t("Chat")}
                      </Text>
                      <Text style={[styles.rowTime, { color: theme.textSecondary }]}>
                        {formatTimestamp(hit.createdAt)}
                      </Text>
                    </View>
                    <Text style={[styles.rowPreview, { color: theme.textSecondary }]} numberOfLines={2}>
                      {hit.body}
                    </Text>
                  </Pressable>
                ))}
              </View>
            ) : null
          }
          // Same reasoning as the message list: default virtualization keeps
          // every row ever scrolled past mounted, and each row subscribes to
          // theme context and holds an avatar.
          windowSize={9}
          maxToRenderPerBatch={10}
          initialNumToRender={12}
          removeClippedSubviews
        />
      )}
      {pinNotice ? (
        <Text style={[styles.pinNotice, { color: theme.textSecondary }]}>{pinNotice}</Text>
      ) : null}
      <ActionSheet
        visible={!!sheetChat}
        onClose={() => setSheetChat(null)}
        title={sheetChat?.title}
        options={
          sheetChat
            ? [
                {
                  key: "pin",
                  label: sheetChat.pinnedAt ? t("Unpin") : t("Pin to top"),
                  icon: sheetChat.pinnedAt ? "pin-outline" : "pin",
                  onPress: async () => {
                    const target = sheetChat;
                    setSheetChat(null);
                    const failure = await setPinned(target.id, !target.pinnedAt);
                    if (failure === "pin_limit") {
                      setPinNotice(t("You can pin up to 5 chats."));
                      setTimeout(() => setPinNotice(null), 3000);
                    }
                  },
                },
              ]
            : []
        }
      />
    </SafeAreaView>
  );
}

function ChatRowComponent({
  chat,
  index,
  onLongPress,
}: {
  chat: ChatSummary;
  index: number;
  onLongPress: (chat: ChatSummary) => void;
}) {
  useLanguage();
  const { theme } = useTheme();
  const router = useRouter();

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t("Chat with {title}{v}", { title: chat.title, v: chat.unreadCount > 0 ? `, ${chat.unreadCount} unread` : "" })}
      onPress={() => router.push(`/chat/${chat.id}`)}
      onLongPress={() => onLongPress(chat)}
      style={({ pressed }) => [
        styles.row,
        { backgroundColor: pressed ? theme.surfaceElevated : "transparent" },
      ]}
    >
      <Avatar name={chat.title} uri={chat.avatarUrl} />
      <View style={styles.rowBody}>
        <View style={styles.rowTop}>
          <View style={styles.rowTitleWrap}>
            {chat.isEncrypted ? (
              // Secret Chat indicator, shown here rather than only inside a
              // failed-decrypt message bubble — that was the ONLY place a
              // Secret Chat was visually distinct from a regular one before,
              // and only when something had already gone wrong. This marks
              // the chat's TYPE at a glance in the list itself, matching
              // Telegram's own placement.
              <Ionicons
                name="lock-closed"
                size={13}
                color={theme.accent}
                style={styles.encryptedIcon}
              />
            ) : null}
            <Text style={[styles.rowTitle, { color: theme.text }]} numberOfLines={1}>
              {chat.title}
            </Text>
          </View>
          {chat.lastMessageAt ? (
            <Text style={[styles.rowTime, { color: theme.textSecondary }]}>
              {formatTimestamp(chat.lastMessageAt)}
            </Text>
          ) : null}
        </View>
        <View style={styles.rowBottom}>
          {chat.lastMessageIsOwn && chat.lastMessageRead !== null ? (
            <Ionicons
              name={chat.lastMessageRead ? "checkmark-done" : "checkmark"}
              size={16}
              color={chat.lastMessageRead ? theme.accent : theme.textSecondary}
              style={styles.readIcon}
            />
          ) : null}
          <Text style={[styles.rowPreview, { color: theme.textSecondary }]} numberOfLines={1}>
            {chat.lastMessage ?? t("No messages yet")}
          </Text>
          {chat.pinnedAt && chat.unreadCount === 0 ? (
            <Ionicons name="pin" size={15} color={theme.textSecondary} style={styles.pinIcon} />
          ) : null}
          {chat.unreadCount > 0 ? (
            <View style={[styles.badge, { backgroundColor: theme.unreadBadge }]}>
              <Text style={styles.badgeText}>
                {chat.unreadCount > 99 ? "99+" : chat.unreadCount}
              </Text>
            </View>
          ) : null}
        </View>
      </View>
    </Pressable>
  );
}

/** Memoized: useChats replaces the whole array on every realtime event, so
 * an untouched row would otherwise re-render on every message in any chat.
 * Compared on the fields the row actually draws. */
const ChatRow = memo(
  ChatRowComponent,
  (prev, next) =>
    prev.index === next.index &&
    prev.chat.id === next.chat.id &&
    prev.chat.title === next.chat.title &&
    prev.chat.avatarUrl === next.chat.avatarUrl &&
    prev.chat.lastMessage === next.chat.lastMessage &&
    prev.chat.lastMessageAt === next.chat.lastMessageAt &&
    prev.chat.lastMessageIsOwn === next.chat.lastMessageIsOwn &&
    prev.chat.lastMessageRead === next.chat.lastMessageRead &&
    prev.chat.unreadCount === next.chat.unreadCount &&
    prev.chat.pinnedAt === next.chat.pinnedAt &&
    prev.onLongPress === next.onLongPress
);

function formatTimestamp(iso: string) {
  const date = new Date(iso);
  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  if (sameDay) {
    return date.toLocaleTimeString(dateLocale(), { hour: "2-digit", minute: "2-digit" });
  }
  const dayMs = 24 * 60 * 60 * 1000;
  if (now.getTime() - date.getTime() < 7 * dayMs) {
    return date.toLocaleDateString(dateLocale(), { weekday: "short" });
  }
  return date.toLocaleDateString(dateLocale(), { month: "numeric", day: "numeric" });
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerTitle: { fontSize: 24, fontWeight: "700" },
  headerActions: { flexDirection: "row", alignItems: "center", gap: spacing.lg },
  searchWrapper: { paddingHorizontal: spacing.lg, paddingVertical: spacing.sm },
  search: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    borderRadius: radius.sm,
    paddingHorizontal: spacing.md,
    height: 38,
  },
  searchInput: { flex: 1, fontSize: 16, paddingVertical: 0 },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  rowBody: { flex: 1, gap: 2 },
  rowTop: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  // flex: 1 moved here from rowTitle (below) — this wrapper now holds both
  // the optional lock icon and the title text, and needs to be the thing
  // that stretches to push the timestamp to the right edge, not the Text
  // alone, or a chat without the icon would size differently from one with
  // it.
  rowTitleWrap: { flex: 1, flexDirection: "row", alignItems: "center" },
  encryptedIcon: { marginRight: 4 },
  rowTitle: { fontSize: 16, fontWeight: "600" },
  rowTime: { fontSize: 12, marginLeft: spacing.sm },
  rowBottom: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  rowPreview: { flex: 1, fontSize: 14 },
  readIcon: { marginRight: 4 },
  sectionTitle: { fontSize: 13, fontWeight: "600", paddingHorizontal: spacing.lg, paddingTop: spacing.md, paddingBottom: spacing.xs },
  hit: { paddingHorizontal: spacing.lg, paddingVertical: spacing.md, gap: 2 },
  pinIcon: { marginLeft: spacing.sm, transform: [{ rotate: "45deg" }] },
  pinNotice: { textAlign: "center", fontSize: 13, paddingVertical: spacing.sm },
  badge: {
    minWidth: 22,
    height: 22,
    borderRadius: 11,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 6,
    marginLeft: spacing.sm,
  },
  badgeText: { color: "#FFFFFF", fontSize: 12, fontWeight: "700" },
  separator: { height: StyleSheet.hairlineWidth, marginLeft: 80 },
  center: { alignItems: "center", justifyContent: "center", padding: spacing.xxl, gap: spacing.sm },
  emptyTitle: { fontSize: 18, fontWeight: "600", marginTop: spacing.sm },
  emptyBody: { fontSize: 14, textAlign: "center" },
});
