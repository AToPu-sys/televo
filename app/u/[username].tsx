import { useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useState } from "react";
import { ActivityIndicator, StyleSheet, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { Button } from "../../src/components/Button";
import { useAuth } from "../../src/hooks/useAuth";
import { useTheme } from "../../src/hooks/useTheme";
import { t, useLanguage } from "../../src/lib/i18n";
import { supabase } from "../../src/lib/supabase";
import { spacing } from "../../src/theme";

/** Opened from https://gettelevo.space/u/<username>: finds the person and
 * shows their profile, where the chat starts. */
export default function OpenProfileLink() {
  useLanguage();
  const { theme } = useTheme();
  const router = useRouter();
  const { session } = useAuth();
  const { username } = useLocalSearchParams<{ username: string }>();
  const [missing, setMissing] = useState(false);

  useEffect(() => {
    if (!username || !session) return;
    let cancelled = false;
    (async () => {
      const wanted = String(username).replace(/^@/, "").toLowerCase();
      const { data } = await supabase.rpc("find_user", { term: wanted });
      if (cancelled) return;
      const match = (data ?? []).find((row) => String(row.username).toLowerCase() === wanted);
      if (!match) {
        setMissing(true);
        return;
      }
      router.replace({ pathname: "/user-profile" as never, params: { userId: match.id } });
    })();
    return () => {
      cancelled = true;
    };
  }, [username, session, router]);

  return (
    <SafeAreaView style={[styles.container, { backgroundColor: theme.background }]}>
      {missing ? (
        <View style={styles.box}>
          <Text style={[styles.title, { color: theme.text }]}>{t("We couldn't find this person.")}</Text>
          <Button title={t("Close")} variant="secondary" onPress={() => router.replace("/(tabs)/chats")} />
        </View>
      ) : (
        <ActivityIndicator color={theme.accent} />
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, alignItems: "center", justifyContent: "center", padding: spacing.xl },
  box: { gap: spacing.md, alignItems: "center" },
  title: { fontSize: 20, fontWeight: "700", textAlign: "center" },
});
