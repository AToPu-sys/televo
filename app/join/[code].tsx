import { useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useState } from "react";
import { ActivityIndicator, StyleSheet, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { Avatar } from "../../src/components/Avatar";
import { Button } from "../../src/components/Button";
import { useAuth } from "../../src/hooks/useAuth";
import { useTheme } from "../../src/hooks/useTheme";
import { plural, t, useLanguage } from "../../src/lib/i18n";
import { supabase } from "../../src/lib/supabase";
import { spacing } from "../../src/theme";

type Preview = {
  conversationId: string;
  title: string;
  avatarUrl: string | null;
  memberCount: number;
  isMember: boolean;
};

/** Opened from https://gettelevo.space/join/<code>: shows the group and lets
 * the person join it. */
export default function JoinGroupScreen() {
  useLanguage();
  const { theme } = useTheme();
  const router = useRouter();
  const { session } = useAuth();
  const { code } = useLocalSearchParams<{ code: string }>();
  const [preview, setPreview] = useState<Preview | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "invalid">("loading");
  const [joining, setJoining] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    if (!code || !session) return;
    let cancelled = false;
    (async () => {
      const { data, error } = await supabase.rpc("preview_group_invite", { p_code: String(code) });
      if (cancelled) return;
      const row = data?.[0];
      if (error || !row) {
        setState("invalid");
        return;
      }
      setPreview({
        conversationId: row.conversation_id,
        title: row.title ?? t("Group"),
        avatarUrl: row.avatar_url,
        memberCount: row.member_count,
        isMember: row.is_member,
      });
      setState("ready");
    })();
    return () => {
      cancelled = true;
    };
  }, [code, session]);

  async function join() {
    if (!code || !preview) return;
    if (preview.isMember) {
      router.replace(`/chat/${preview.conversationId}`);
      return;
    }
    setJoining(true);
    setMessage(null);
    const { data, error } = await supabase.rpc("join_group_by_code", { p_code: String(code) });
    setJoining(false);
    if (error || !data) {
      setMessage(error?.message.includes("group_full") ? t("This group is full.") : t("This invite link no longer works."));
      return;
    }
    router.replace(`/chat/${data}`);
  }

  return (
    <SafeAreaView style={[styles.container, { backgroundColor: theme.background }]}>
      {state === "loading" ? (
        <ActivityIndicator color={theme.accent} />
      ) : state === "invalid" || !preview ? (
        <>
          <Text style={[styles.title, { color: theme.text }]}>{t("This invite link no longer works.")}</Text>
          <Text style={[styles.sub, { color: theme.textSecondary }]}>
            {t("Ask a group admin for a new link.")}
          </Text>
          <Button title={t("Close")} variant="secondary" onPress={() => router.replace("/(tabs)/chats")} />
        </>
      ) : (
        <>
          <Avatar name={preview.title} uri={preview.avatarUrl} size={96} />
          <Text style={[styles.title, { color: theme.text }]}>{preview.title}</Text>
          <Text style={[styles.sub, { color: theme.textSecondary }]}>
            {plural(preview.memberCount, "member", "members", ["участник", "участника", "участников"])}
          </Text>
          {message ? <Text style={[styles.sub, { color: theme.danger }]}>{message}</Text> : null}
          <Button
            title={preview.isMember ? t("Open group") : t("Join group")}
            onPress={join}
            loading={joining}
          />
          <Button title={t("Not now")} variant="ghost" onPress={() => router.replace("/(tabs)/chats")} />
        </>
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, alignItems: "center", justifyContent: "center", padding: spacing.xl, gap: spacing.md },
  title: { fontSize: 22, fontWeight: "700", textAlign: "center" },
  sub: { fontSize: 15, textAlign: "center" },
});
