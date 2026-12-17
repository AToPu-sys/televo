import { useRouter } from "expo-router";
import { useState } from "react";
import { KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Text } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { Button } from "../src/components/Button";
import { TextField } from "../src/components/TextField";
import { useAuth } from "../src/hooks/useAuth";
import { useTheme } from "../src/hooks/useTheme";
import { t, useLanguage } from "../src/lib/i18n";
import { storedPhone } from "../src/lib/phone";
import { supabase } from "../src/lib/supabase";
import { spacing } from "../src/theme";

/** Accounts without a number are asked for one before anything else: it is
 * how friends find them from their address book. */
export default function AddPhoneScreen() {
  useLanguage();
  const { theme } = useTheme();
  const router = useRouter();
  const { signOut } = useAuth();
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    const phone = storedPhone(draft);
    if (!phone) {
      setError(t("Use international format, e.g. +14155552671."));
      return;
    }
    setSaving(true);
    setError(null);
    const { error: failed } = await supabase.rpc("set_my_phone", { new_phone: phone });
    setSaving(false);
    if (failed) {
      setError(
        failed.message.includes("duplicate")
          ? t("That number is already linked to another account.")
          : t("Couldn't save your number. Try again.")
      );
      return;
    }
    router.replace("/(tabs)/chats");
  }

  return (
    <SafeAreaView style={[styles.container, { backgroundColor: theme.background }]}>
      <KeyboardAvoidingView style={styles.fill} behavior={Platform.OS === "ios" ? "padding" : undefined}>
        <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
          <Text style={[styles.title, { color: theme.text }]}>{t("Add your phone number")}</Text>
          <Text style={[styles.body, { color: theme.textSecondary }]}>
            {t("Friends who have your number will find you on Televo. It isn't shown on your profile.")}
          </Text>
          <TextField
            label={t("Phone number")}
            value={draft}
            onChangeText={setDraft}
            keyboardType="phone-pad"
            autoComplete="tel"
            placeholder="+1 415 555 2671"
            error={error}
          />
          <Button title={t("Continue")} onPress={save} loading={saving} disabled={!draft.trim()} />
          <Button title={t("Sign out")} variant="ghost" onPress={() => void signOut()} />
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  fill: { flex: 1 },
  content: { flexGrow: 1, justifyContent: "center", padding: spacing.xl, gap: spacing.lg },
  title: { fontSize: 26, fontWeight: "700", textAlign: "center" },
  body: { fontSize: 15, lineHeight: 21, textAlign: "center" },
});
