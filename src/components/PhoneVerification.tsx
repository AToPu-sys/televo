import { Ionicons } from "@expo/vector-icons";
import { useCallback, useEffect, useState } from "react";
import { Alert, Linking, Platform, StyleSheet, Text, TextInput, View } from "react-native";

import { useTheme } from "../hooks/useTheme";
import { t } from "../lib/i18n";
import { supabase } from "../lib/supabase";
import { spacing } from "../theme";
import { Button } from "./Button";

/** Proves the number by iMessage: the person sends a ready-made code from
 * their iPhone, Televo's Mac answers that number with a second code, and it is
 * typed in here (110, 111). Apple has already checked the number, so no SMS
 * provider is needed. */
export function PhoneVerification({ onVerified }: { onVerified?: () => void }) {
  const { theme } = useTheme();
  const [state, setState] = useState<{ available: boolean; verified: boolean } | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [starting, setStarting] = useState(false);
  const [code, setCode] = useState("");
  const [checking, setChecking] = useState(false);

  const check = useCallback(async () => {
    const { data } = await supabase.rpc("my_phone_verification");
    setState(data?.[0] ?? null);
  }, []);

  useEffect(() => {
    if (Platform.OS === "ios") void check();
  }, [check]);

  if (!state || (!state.available && !state.verified)) return null;

  if (state.verified) {
    return (
      <View style={styles.row}>
        <Ionicons name="checkmark-circle" size={18} color={theme.online} />
        <Text style={[styles.text, { color: theme.textSecondary }]}>{t("Number confirmed")}</Text>
      </View>
    );
  }

  async function start() {
    setStarting(true);
    const { data, error } = await supabase.rpc("start_phone_verification");
    setStarting(false);
    const request = data?.[0];
    if (error || !request) {
      Alert.alert(
        t("Couldn't start confirmation"),
        error?.message.includes("too_many_attempts") ? t("Try again tomorrow.") : t("Please try again.")
      );
      return;
    }
    try {
      await Linking.openURL(`sms:${request.address}&body=${encodeURIComponent(`Televo ${request.code}`)}`);
      setCode("");
      setWaiting(true);
    } catch {
      Alert.alert(t("Couldn't start confirmation"), t("Please try again."));
    }
  }

  async function finish() {
    setChecking(true);
    const { data, error } = await supabase.rpc("finish_phone_verification", { p_code: code });
    setChecking(false);
    if (!error && data === "verified") {
      setWaiting(false);
      await check();
      onVerified?.();
      return;
    }
    Alert.alert(
      t("Couldn't confirm the number"),
      data === "wrong_code"
        ? t("That code isn't correct.")
        : data === "not_received"
          ? t("Your message hasn't arrived yet. Wait a moment and try again.")
          : data === "too_many"
            ? t("Too many wrong codes. Start again.")
            : t("Please try again.")
    );
  }

  return (
    <View style={styles.box}>
      {waiting && (
        <>
          <TextInput
            value={code}
            onChangeText={(value) => setCode(value.replace(/\D/g, "").slice(0, 6))}
            placeholder={t("6-digit code")}
            placeholderTextColor={theme.textSecondary}
            keyboardType="number-pad"
            textContentType="oneTimeCode"
            style={[styles.input, { color: theme.text, borderColor: theme.border }]}
          />
          <Button title={t("Check the code")} onPress={finish} loading={checking} disabled={code.length !== 6} />
        </>
      )}
      <Button
        title={waiting ? t("Send the message again") : t("Confirm my number")}
        variant="secondary"
        onPress={start}
        loading={starting}
      />
      <Text style={[styles.hint, { color: theme.textSecondary }]}>
        {waiting
          ? t("We'll reply to your iMessage with a code. Type it here.")
          : t("Sends one iMessage with a code. Send it from your phone number, not an email address.")}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  input: { borderWidth: 1, borderRadius: 10, padding: spacing.sm, fontSize: 18, textAlign: "center", letterSpacing: 4 },
  box: { marginTop: spacing.sm, gap: spacing.xs },
  row: { flexDirection: "row", alignItems: "center", gap: spacing.xs, marginTop: spacing.sm },
  text: { fontSize: 13 },
  hint: { fontSize: 12, lineHeight: 17, textAlign: "center" },
});
