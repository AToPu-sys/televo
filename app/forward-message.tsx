import { Ionicons } from "@expo/vector-icons";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useState } from "react";
import { ActivityIndicator, Alert, FlatList, Pressable, StyleSheet, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { Avatar } from "../src/components/Avatar";
import { useAuth } from "../src/hooks/useAuth";
import { useChats } from "../src/hooks/useChats";
import { supabase } from "../src/lib/supabase";
import { useTheme } from "../src/hooks/useTheme";
import type { Database } from "../src/types/database";
import { spacing } from "../src/theme";
import { t, useLanguage } from "../src/lib/i18n";

type MessageRow = Database["public"]["Tables"]["messages"]["Row"];

export default function ForwardMessageScreen() {
  useLanguage();
  const { theme } = useTheme();
  const router = useRouter();
  const { user } = useAuth();
  const { messageId } = useLocalSearchParams<{ messageId: string }>();
  const { chats, loading } = useChats(user?.id);

  const [source, setSource] = useState<MessageRow | null>(null);
  const [forwardingTo, setForwardingTo] = useState<string | null>(null);

  useEffect(() => {
    if (!messageId) return;
    // messages_decrypted: scripts/sql/076_at_rest_message_encryption.sql —
    // source.body below must be the DB-decrypted value, same reasoning as
    // useMessages.ts's load().
    supabase
      .from("messages_decrypted")
      .select("*")
      .eq("id", messageId)
      .single()
      .then(({ data }) => setSource(data ?? null));
  }, [messageId]);

  async function handleForwardTo(conversationId: string) {
    if (!source || !user?.id || forwardingTo) return;
    setForwardingTo(conversationId);

    try {
      // A message's `body` is ciphertext when its own conversation is
      // encrypted (Secret Chat) — that ciphertext is only decryptable with
      // that specific conversation's session key. Forwarding must therefore
      // drop the text body whenever EITHER side is encrypted: a different
      // (or no) session key at the destination can't decrypt it, so sending
      // it as-is would show the raw ciphertext envelope as plaintext to the
      // recipient. Only media/document fields, which aren't encrypted, carry
      // over either way.
      const [{ data: destination }, { data: origin }] = await Promise.all([
        supabase.from("conversations").select("is_encrypted").eq("id", conversationId).single(),
        supabase.from("conversations").select("is_encrypted").eq("id", source.conversation_id).single(),
      ]);

      const bodyToForward = destination?.is_encrypted || origin?.is_encrypted ? null : source.body;
      const { error } = await supabase.from("messages").insert({
        conversation_id: conversationId,
        sender_id: user.id,
        kind: source.kind,
        body: bodyToForward,
        media_url: source.media_url,
        document_name: source.document_name,
        document_size_bytes: source.document_size_bytes,
        forwarded_from_message_id: source.id,
        forwarded_from_sender_id: source.sender_id,
      });
      if (error) throw error;

      router.replace(`/chat/${conversationId}`);
    } catch (caught) {
      Alert.alert(
        t("Couldn't forward"),
        caught instanceof Error ? caught.message : t("Please try again.")
      );
    } finally {
      setForwardingTo(null);
    }
  }

  return (
    <SafeAreaView style={[styles.container, { backgroundColor: theme.background }]}>
      <View style={[styles.header, { borderBottomColor: theme.border }]}>
        <Pressable
          onPress={() => router.back()}
          accessibilityRole="button"
          accessibilityLabel={t("Cancel")}
          hitSlop={12}
        >
          <Ionicons name="close" size={26} color={theme.accent} />
        </Pressable>
        <Text style={[styles.headerTitle, { color: theme.text }]}>{t("Forward to")}</Text>
        <View style={styles.headerSpacer} />
      </View>

      {loading ? (
        <ActivityIndicator color={theme.accent} style={styles.loader} />
      ) : (
        <FlatList
          data={chats}
          keyExtractor={(item) => item.id}
          ItemSeparatorComponent={() => (
            <View style={[styles.separator, { backgroundColor: theme.border }]} />
          )}
          renderItem={({ item }) => (
            <Pressable
              onPress={() => handleForwardTo(item.id)}
              accessibilityRole="button"
              accessibilityLabel={t("Forward to {title}", { title: item.title })}
              style={({ pressed }) => [
                styles.row,
                { backgroundColor: pressed ? theme.surfaceElevated : "transparent" },
              ]}
            >
              <Avatar name={item.title} uri={item.avatarUrl} size={44} />
              <Text style={[styles.rowTitle, { color: theme.text }]} numberOfLines={1}>
                {item.title}
              </Text>
              {forwardingTo === item.id ? <ActivityIndicator color={theme.accent} /> : null}
            </Pressable>
          )}
        />
      )}
    </SafeAreaView>
  );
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
  headerTitle: { fontSize: 18, fontWeight: "700" },
  headerSpacer: { width: 26 },
  loader: { marginTop: spacing.xxl },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  rowTitle: { flex: 1, fontSize: 16, fontWeight: "600" },
  separator: { height: StyleSheet.hairlineWidth, marginLeft: 72 },
});
