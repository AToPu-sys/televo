import { useState } from "react";
import { ActivityIndicator, FlatList, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { useMessageSearch } from "../hooks/useMessageSearch";
import { useTheme } from "../hooks/useTheme";
import { dateLocale, t } from "../lib/i18n";
import { spacing } from "../theme";

/** Search inside one cloud chat. A layer over the chat rather than a Modal, so
 * it can open straight from the header menu (itself a Modal). */
export function ChatSearch({
  conversationId,
  onPick,
  onClose,
}: {
  conversationId: string;
  onPick: (messageId: string) => void;
  onClose: () => void;
}) {
  const { theme } = useTheme();
  const [query, setQuery] = useState("");
  const { hits, searching } = useMessageSearch(query, conversationId);
  const ready = query.trim().length >= 2;

  return (
    <SafeAreaView style={[styles.layer, { backgroundColor: theme.background }]}>
      <View style={styles.bar}>
        <TextInput
          autoFocus
          value={query}
          onChangeText={setQuery}
          placeholder={t("Search in chat")}
          placeholderTextColor={theme.textSecondary}
          returnKeyType="search"
          style={[styles.input, { color: theme.text, backgroundColor: theme.surfaceElevated }]}
          accessibilityLabel={t("Search in chat")}
        />
        <Pressable onPress={onClose} hitSlop={10} accessibilityRole="button">
          <Text style={[styles.cancel, { color: theme.accent }]}>{t("Cancel")}</Text>
        </Pressable>
      </View>
      {searching ? <ActivityIndicator color={theme.accent} style={styles.status} /> : null}
      <FlatList
        data={hits}
        keyExtractor={(hit) => hit.id}
        keyboardShouldPersistTaps="handled"
        ListEmptyComponent={
          searching ? null : (
            <Text style={[styles.status, { color: theme.textSecondary }]}>
              {ready ? t("No matches") : t("Type at least 2 letters")}
            </Text>
          )
        }
        renderItem={({ item }) => (
          <Pressable
            accessibilityRole="button"
            onPress={() => onPick(item.id)}
            style={({ pressed }) => [
              styles.hit,
              { borderColor: theme.border, backgroundColor: pressed ? theme.surfaceElevated : "transparent" },
            ]}
          >
            <Text style={[styles.date, { color: theme.textSecondary }]}>
              {new Date(item.createdAt).toLocaleString(dateLocale(), {
                day: "numeric",
                month: "short",
                hour: "2-digit",
                minute: "2-digit",
              })}
            </Text>
            <Text style={[styles.body, { color: theme.text }]} numberOfLines={3}>
              {item.body}
            </Text>
          </Pressable>
        )}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  layer: { ...StyleSheet.absoluteFillObject, zIndex: 20 },
  bar: { flexDirection: "row", alignItems: "center", gap: spacing.md, padding: spacing.md },
  input: { flex: 1, fontSize: 16, borderRadius: 10, paddingHorizontal: spacing.md, paddingVertical: spacing.sm },
  cancel: { fontSize: 16 },
  status: { textAlign: "center", padding: spacing.lg },
  hit: { paddingHorizontal: spacing.lg, paddingVertical: spacing.sm, borderBottomWidth: StyleSheet.hairlineWidth, gap: 2 },
  date: { fontSize: 12 },
  body: { fontSize: 15 },
});
