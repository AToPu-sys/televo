import { Ionicons } from "@expo/vector-icons";
import { useRouter } from "expo-router";
import { ActivityIndicator, FlatList, Pressable, StyleSheet, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { Avatar } from "../../src/components/Avatar";
import { useAuth } from "../../src/hooks/useAuth";
import { useCallLog, type CallLogEntry } from "../../src/hooks/useCallLog";
import { useCallManager } from "../../src/hooks/useCallManager";
import { useTheme } from "../../src/hooks/useTheme";
import { spacing } from "../../src/theme";
import { dateLocale, t, useLanguage } from "../../src/lib/i18n";

export default function CallsScreen() {
  useLanguage();
  const { theme } = useTheme();
  const { user } = useAuth();
  const router = useRouter();
  const { entries, loading } = useCallLog(user?.id);
  const { placeCall, state: callState } = useCallManager();

  function handleCallBack(entry: CallLogEntry) {
    if (callState.phase !== "idle" || !entry.peerId || entry.group) return;
    void placeCall(entry.conversationId, entry.kind);
  }

  return (
    <SafeAreaView style={[styles.container, { backgroundColor: theme.background }]} edges={["top"]}>
      <View style={[styles.header, { borderBottomColor: theme.border }]}>
        <Text style={[styles.headerTitle, { color: theme.text }]}>{t("Calls")}</Text>
      </View>

      {loading ? (
        <View style={styles.center}>
          <ActivityIndicator size="large" color={theme.accent} />
        </View>
      ) : (
        <FlatList
          data={entries}
          keyExtractor={(item) => item.id}
          ItemSeparatorComponent={() => (
            <View style={[styles.separator, { backgroundColor: theme.border }]} />
          )}
          ListEmptyComponent={
            <View style={styles.center}>
              <Ionicons name="call-outline" size={56} color={theme.textSecondary} />
              <Text style={[styles.emptyTitle, { color: theme.text }]}>{t("No calls yet")}</Text>
              <Text style={[styles.emptyBody, { color: theme.textSecondary }]}>{t("Voice and video calls you make or receive show up here.")}</Text>
            </View>
          }
          renderItem={({ item }) => (
            <Pressable
              onPress={() => (item.conversationId ? router.push(`/chat/${item.conversationId}`) : undefined)}
              accessibilityRole="button"
              accessibilityLabel={t("Chat with {peerName}", { peerName: item.peerName })}
              style={({ pressed }) => [
                styles.row,
                { backgroundColor: pressed ? theme.surfaceElevated : "transparent" },
              ]}
            >
              {item.group ? (
                <View style={[styles.groupAvatar, { backgroundColor: theme.accent }]}>
                  <Ionicons name="people" size={24} color="#FFFFFF" />
                </View>
              ) : (
                <Avatar name={item.peerName} uri={item.peerAvatarUrl} size={46} />
              )}
              <View style={styles.rowBody}>
                <Text style={[styles.rowTitle, { color: theme.text }]} numberOfLines={1}>
                  {item.group ? (item.kind === "video" ? t("Group video call") : t("Group call")) : item.peerName}
                </Text>
                <View style={styles.rowMeta}>
                  <Ionicons
                    name={item.direction === "outgoing" ? "arrow-up-outline" : "arrow-down-outline"}
                    size={13}
                    color={statusColor(item, theme)}
                  />
                  <Text style={[styles.rowSubtitle, { color: statusColor(item, theme) }]}>
                    {statusLabel(item)}
                  </Text>
                  <Text style={[styles.rowTime, { color: theme.textSecondary }]}>
                    {formatTimestamp(item.startedAt)}
                  </Text>
                </View>
                {item.group && item.group.names.length ? (
                  <Text style={[styles.rowSubtitle, { color: theme.textSecondary }]} numberOfLines={1}>
                    {item.group.names.slice(0, 3).join(", ")}
                    {item.group.people - 1 > Math.min(3, item.group.names.length) ? ` +${item.group.people - 1 - Math.min(3, item.group.names.length)}` : ""}
                  </Text>
                ) : null}
              </View>
              {item.group ? null : (
              <Pressable
                onPress={() => handleCallBack(item)}
                accessibilityRole="button"
                accessibilityLabel={t("Call {peerName} back", { peerName: item.peerName })}
                hitSlop={10}
              >
                <Ionicons
                  name={item.kind === "video" ? "videocam" : "call"}
                  size={22}
                  color={theme.accent}
                />
              </Pressable>
              )}
            </Pressable>
          )}
        />
      )}
    </SafeAreaView>
  );
}

function statusLabel(entry: CallLogEntry) {
  if (entry.status === "missed") return "Missed";
  if (entry.status === "declined") return "Declined";
  if (entry.durationSeconds !== null) {
    const minutes = Math.floor(entry.durationSeconds / 60);
    const seconds = entry.durationSeconds % 60;
    return `${minutes}:${String(seconds).padStart(2, "0")}`;
  }
  return entry.direction === "outgoing" ? "Outgoing" : "Incoming";
}

function statusColor(entry: CallLogEntry, theme: { danger: string; textSecondary: string }) {
  if (entry.status === "missed" || entry.status === "declined") return theme.danger;
  return theme.textSecondary;
}

function formatTimestamp(iso: string) {
  const date = new Date(iso);
  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  if (sameDay) {
    return date.toLocaleTimeString(dateLocale(), { hour: "2-digit", minute: "2-digit" });
  }
  return date.toLocaleDateString(dateLocale(), { month: "short", day: "numeric" });
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  header: {
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerTitle: { fontSize: 24, fontWeight: "700" },
  center: { flex: 1, alignItems: "center", justifyContent: "center", padding: spacing.xxl, gap: spacing.sm },
  emptyTitle: { fontSize: 18, fontWeight: "600", marginTop: spacing.sm },
  emptyBody: { fontSize: 14, textAlign: "center" },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  rowBody: { flex: 1, gap: 2 },
  rowTitle: { fontSize: 16, fontWeight: "600" },
  rowMeta: { flexDirection: "row", alignItems: "center", gap: 4 },
  rowSubtitle: { fontSize: 13 },
  rowTime: { fontSize: 13, marginLeft: spacing.xs },
  groupAvatar: { width: 46, height: 46, borderRadius: 23, alignItems: "center", justifyContent: "center" },
  separator: { height: StyleSheet.hairlineWidth, marginLeft: 72 },
});
