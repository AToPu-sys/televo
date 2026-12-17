import { Ionicons } from "@expo/vector-icons";
import { useRouter } from "expo-router";
import { useEffect, useState } from "react";
import { Alert, Linking, Pressable, Share, ScrollView, StyleSheet, Switch, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { Avatar } from "../../src/components/Avatar";
import { Button } from "../../src/components/Button";
import { PhoneVerification } from "../../src/components/PhoneVerification";
import { TelevoIdRow } from "../../src/components/TelevoIdRow";
import { TextField } from "../../src/components/TextField";
import { useAuth } from "../../src/hooks/useAuth";
import { useTheme } from "../../src/hooks/useTheme";
import { PRIVACY_URL, SUPPORT_URL, TERMS_URL } from "../../src/lib/legal";
import { storedPhone } from "../../src/lib/phone";
import { supabase } from "../../src/lib/supabase";
import { radius, spacing } from "../../src/theme";
import { setLanguage, t, useLanguage } from "../../src/lib/i18n";

type Profile = {
  display_name: string;
  username: string;
  bio: string | null;
  avatar_url: string | null;
  phone: string | null;
  notify_messages: boolean;
  notify_calls: boolean;
};

export default function SettingsScreen() {
  const language = useLanguage();
  const { theme, preference, setPreference } = useTheme();
  const { user, signOut } = useAuth();
  const router = useRouter();
  const [profile, setProfile] = useState<Profile | null>(null);
  const [phoneDraft, setPhoneDraft] = useState("");
  const [savingPhone, setSavingPhone] = useState(false);
  const [phoneError, setPhoneError] = useState<string | null>(null);

  useEffect(() => {
    if (!user?.id) return;
    let active = true;

    // `phone` is not directly selectable — the column-level grant was
    // removed so nobody can enumerate other users' numbers (see
    // scripts/sql/013). Your own number comes from a scoped RPC instead.
    (async () => {
      const [{ data }, { data: ownPhone }] = await Promise.all([
        supabase
          .from("profiles")
          .select("display_name, username, bio, avatar_url, notify_messages, notify_calls")
          .eq("id", user.id)
          .single(),
        supabase.rpc("get_my_phone"),
      ]);

      if (!active || !data) return;

      setProfile({
        display_name: data.display_name,
        username: String(data.username),
        bio: data.bio,
        avatar_url: data.avatar_url,
        phone: ownPhone ?? null,
        notify_messages: data.notify_messages,
        notify_calls: data.notify_calls,
      });
      // Only seed the draft if the user hasn't started typing — otherwise a
      // slow profile fetch overwrites what they've already entered.
      setPhoneDraft((current) => (current === "" ? (ownPhone ?? "") : current));
    })();

    return () => {
      active = false;
    };
  }, [user?.id]);

  async function handleSavePhone() {
    if (!user?.id) return;
    setPhoneError(null);

    const next = storedPhone(phoneDraft);
    if (!next) {
      setPhoneError(t("Use international format, e.g. +14155552671."));
      return;
    }

    const save = async () => {
      setSavingPhone(true);
      try {
        const { error } = await supabase.rpc("set_my_phone", { new_phone: next });
        if (error) throw new Error(error.message);
        setProfile((current) => (current ? { ...current, phone: next } : current));
        setPhoneDraft(next);
      } catch (caught) {
        const message = caught instanceof Error ? caught.message : "";
        setPhoneError(
          message.includes("duplicate")
            ? t("That number is already linked to another account.")
            : message.includes("phone_change_too_soon")
              ? t("You can change your number once in 30 days.")
              : t("Couldn't save your number. Try again.")
        );
      } finally {
        setSavingPhone(false);
      }
    };

    // A change starts the 30-day wait (109), so confirm the digits first.
    if (profile?.phone && profile.phone !== next) {
      Alert.alert(
        t("Change number to {v}?", { v: next }),
        t("Check it carefully. You can't change it again for 30 days."),
        [
          { text: t("Cancel"), style: "cancel" },
          { text: t("Change"), onPress: () => void save() },
        ]
      );
      return;
    }
    await save();
  }

  async function handleToggleNotifyMessages(next: boolean) {
    if (!user?.id) return;
    setProfile((current) => (current ? { ...current, notify_messages: next } : current));
    const { error } = await supabase.from("profiles").update({ notify_messages: next }).eq("id", user.id);
    if (error) {
      // Revert on failure — otherwise the switch shows a state the server
      // never actually saved, and the preference silently doesn't take.
      setProfile((current) => (current ? { ...current, notify_messages: !next } : current));
    }
  }

  async function handleToggleNotifyCalls(next: boolean) {
    if (!user?.id) return;
    setProfile((current) => (current ? { ...current, notify_calls: next } : current));
    const { error } = await supabase.from("profiles").update({ notify_calls: next }).eq("id", user.id);
    if (error) {
      setProfile((current) => (current ? { ...current, notify_calls: !next } : current));
    }
  }

  // App Store Guideline 5.1.1(v): an app that supports account creation must
  // let the user delete their account from within the app — not just
  // deactivate, and not by emailing support.
  function handleDeleteAccount() {
    Alert.alert(
      t("Delete account?"),
      t("Your profile becomes \"Deleted Account\" and you can never sign in again. People you've chatted with keep their existing conversation history, but can no longer message or call you. This cannot be undone."),
      [
        { text: t("Cancel"), style: "cancel" },
        {
          text: t("Delete"),
          style: "destructive",
          onPress: () => {
            Alert.alert(t("Are you sure?"), t("This is permanent and cannot be reversed."), [
              { text: t("Cancel"), style: "cancel" },
              {
                text: t("Delete forever"),
                style: "destructive",
                onPress: async () => {
                  const { error } = await supabase.rpc("delete_own_account");
                  if (error) {
                    Alert.alert(t("Couldn't delete account"), error.message);
                    return;
                  }
                  // The account is gone; drop the now-orphaned local session.
                  await signOut().catch(() => {});
                },
              },
            ]);
          },
        },
      ]
    );
  }

  function handleSignOut() {
    Alert.alert(t("Sign out"), t("You'll need to sign in again to read your messages."), [
      { text: t("Cancel"), style: "cancel" },
      {
        text: t("Sign out"),
        style: "destructive",
        onPress: () => {
          void signOut();
        },
      },
    ]);
  }

  const isDark = theme.name === "dark";

  return (
    <SafeAreaView style={[styles.container, { backgroundColor: theme.background }]} edges={["top"]}>
      <View style={[styles.header, { borderBottomColor: theme.border }]}>
        <Text style={[styles.headerTitle, { color: theme.text }]}>{t("Settings")}</Text>
      </View>

      <ScrollView contentContainerStyle={styles.content}>
        <Pressable
          onPress={() => router.push("/edit-profile" as never)}
          accessibilityRole="button"
          accessibilityLabel={t("Edit profile")}
          style={[styles.profileCard, { backgroundColor: theme.surfaceElevated }]}
        >
          <Avatar
            name={profile?.display_name ?? "You"}
            uri={profile?.avatar_url}
            size={72}
            online
          />
          <View style={styles.profileText}>
            <Text style={[styles.profileName, { color: theme.text }]} numberOfLines={1}>
              {profile?.display_name ?? t("Loading…")}
            </Text>
            {profile?.username ? (
              <Text style={[styles.profileHandle, { color: theme.textSecondary }]}>
                @{profile.username}
              </Text>
            ) : null}
            <Text style={[styles.profileEmail, { color: theme.textSecondary }]} numberOfLines={1}>
              {user?.email ?? user?.phone ?? ""}
            </Text>
          </View>
          <Ionicons name="chevron-forward" size={18} color={theme.textSecondary} />
        </Pressable>

        {profile?.username ? (
          <Pressable
            onPress={() => void Share.share({ message: `https://gettelevo.space/u/${profile.username}` })}
            accessibilityRole="button"
            accessibilityLabel={t("Share my Televo link")}
            style={[styles.profileCard, { backgroundColor: theme.surfaceElevated, marginTop: -8 }]}
          >
            <Ionicons name="link-outline" size={22} color={theme.accent} />
            <View style={styles.profileText}>
              <Text style={[styles.profileName, { color: theme.text, fontSize: 16 }]}>{t("Share my Televo link")}</Text>
              <Text style={[styles.profileEmail, { color: theme.textSecondary }]} numberOfLines={1}>
                gettelevo.space/u/{profile.username}
              </Text>
            </View>
            <Ionicons name="share-outline" size={20} color={theme.textSecondary} />
          </Pressable>
        ) : null}

        <Text style={[styles.groupLabel, { color: theme.textSecondary }]}>{t("PROFILE")}</Text>
        <Pressable
          onPress={() => router.push("/edit-profile" as never)}
          accessibilityRole="button"
          accessibilityLabel={profile?.bio ? t("Edit bio") : t("Add a bio")}
          style={[styles.section, { backgroundColor: theme.surfaceElevated }]}
        >
          <Text style={[styles.sectionLabel, { color: theme.textSecondary }]}>{t("Bio")}</Text>
          <Text
            style={[
              styles.sectionValue,
              { color: profile?.bio ? theme.text : theme.textSecondary },
            ]}
          >
            {profile?.bio || t("Add a few words about yourself")}
          </Text>
        </Pressable>

        {user?.id ? <TelevoIdRow userId={user.id} /> : null}

        <View style={[styles.section, { backgroundColor: theme.surfaceElevated, paddingVertical: spacing.md }]}>
          <TextField
            label={t("Phone number")}
            value={phoneDraft}
            onChangeText={setPhoneDraft}
            keyboardType="phone-pad"
            autoComplete="tel"
            placeholder="+1 415 555 2671"
            hint={t("Required. Friends find you by it from their contacts.")}
            error={phoneError}
          />
          {phoneDraft.trim() && phoneDraft.trim() !== (profile?.phone ?? "") ? (
            <Button
              title={t("Save number")}
              onPress={handleSavePhone}
              loading={savingPhone}
              style={styles.savePhoneButton}
            />
          ) : null}
          {/* Remounted when the number changes: a new number is unconfirmed. */}
          <PhoneVerification
            key={profile?.phone ?? ""}
            onVerified={() =>
              void supabase.rpc("get_my_phone").then(({ data }) => {
                setProfile((current) => (current ? { ...current, phone: data ?? null } : current));
                setPhoneDraft(data ?? "");
              })
            }
          />
        </View>

        <Text style={[styles.groupLabel, { color: theme.textSecondary }]}>{t("PREFERENCES")}</Text>
        <View style={[styles.section, { backgroundColor: theme.surfaceElevated }]}>
          <View style={styles.settingRow}>
            <View style={styles.settingLabel}>
              <Ionicons name="moon" size={20} color={theme.accent} />
              <Text style={[styles.settingText, { color: theme.text }]}>{t("Dark mode")}</Text>
            </View>
            <Switch
              value={isDark}
              onValueChange={(next) => setPreference(next ? "dark" : "light")}
              trackColor={{ true: theme.accent, false: theme.border }}
              accessibilityLabel={t("Dark mode")}
            />
          </View>

          <View style={[styles.divider, { backgroundColor: theme.border }]} />

          <Pressable
            onPress={() => setPreference("system")}
            accessibilityRole="button"
            accessibilityLabel={t("Match system theme")}
            style={styles.settingRow}
          >
            <View style={styles.settingLabel}>
              <Ionicons name="phone-portrait-outline" size={20} color={theme.accent} />
              <Text style={[styles.settingText, { color: theme.text }]}>{t("Match system")}</Text>
            </View>
            {preference === "system" ? (
              <Ionicons name="checkmark" size={20} color={theme.accent} />
            ) : null}
          </Pressable>

          <View style={[styles.divider, { backgroundColor: theme.border }]} />

          <Pressable
            onPress={() => setLanguage(language === "ru" ? "en" : "ru")}
            accessibilityRole="button"
            accessibilityLabel={t("Language")}
            style={styles.settingRow}
          >
            <View style={styles.settingLabel}>
              <Ionicons name="language-outline" size={20} color={theme.accent} />
              <Text style={[styles.settingText, { color: theme.text }]}>{t("Language")}</Text>
            </View>
            <Text style={[styles.settingText, { color: theme.textSecondary }]}>
              {language === "ru" ? "Русский" : "English"}
            </Text>
          </Pressable>
        </View>

        <Text style={[styles.groupLabel, { color: theme.textSecondary }]}>{t("NOTIFICATIONS")}</Text>
        <View style={[styles.section, { backgroundColor: theme.surfaceElevated }]}>
          <View style={styles.settingRow}>
            <View style={styles.settingLabel}>
              <Ionicons name="chatbubble-outline" size={20} color={theme.accent} />
              <Text style={[styles.settingText, { color: theme.text }]}>{t("Messages")}</Text>
            </View>
            <Switch
              value={profile?.notify_messages ?? true}
              onValueChange={handleToggleNotifyMessages}
              trackColor={{ true: theme.accent, false: theme.border }}
              accessibilityLabel={t("Message notifications")}
            />
          </View>

          <View style={[styles.divider, { backgroundColor: theme.border }]} />

          <View style={styles.settingRow}>
            <View style={styles.settingLabel}>
              <Ionicons name="call-outline" size={20} color={theme.accent} />
              <Text style={[styles.settingText, { color: theme.text }]}>{t("Calls")}</Text>
            </View>
            <Switch
              value={profile?.notify_calls ?? true}
              onValueChange={handleToggleNotifyCalls}
              trackColor={{ true: theme.accent, false: theme.border }}
              accessibilityLabel={t("Call notifications")}
            />
          </View>
        </View>

        <Text style={[styles.groupLabel, { color: theme.textSecondary }]}>{t("PRIVACY & SOCIAL")}</Text>
        <Pressable
          onPress={() => router.push("/find-friends")}
          accessibilityRole="button"
          accessibilityLabel={t("Find friends from your contacts")}
          style={[styles.section, styles.settingRow, { backgroundColor: theme.surfaceElevated }]}
        >
          <View style={styles.settingLabel}>
            <Ionicons name="person-add-outline" size={20} color={theme.accent} />
            <Text style={[styles.settingText, { color: theme.text }]}>{t("Find friends")}</Text>
          </View>
          <Ionicons name="chevron-forward" size={18} color={theme.textSecondary} />
        </Pressable>

        <Pressable
          onPress={() => router.push("/privacy-security")}
          accessibilityRole="button"
          accessibilityLabel={t("Privacy and Security")}
          style={[styles.section, styles.settingRow, { backgroundColor: theme.surfaceElevated }]}
        >
          <View style={styles.settingLabel}>
            <Ionicons name="lock-closed-outline" size={20} color={theme.accent} />
            <Text style={[styles.settingText, { color: theme.text }]}>{t("Privacy & Security")}</Text>
          </View>
          <Ionicons name="chevron-forward" size={18} color={theme.textSecondary} />
        </Pressable>

        <Pressable
          onPress={() => router.push("/storage")}
          accessibilityRole="button"
          accessibilityLabel={t("Storage")}
          style={[styles.section, styles.settingRow, { backgroundColor: theme.surfaceElevated }]}
        >
          <View style={styles.settingLabel}>
            <Ionicons name="folder-outline" size={20} color={theme.accent} />
            <Text style={[styles.settingText, { color: theme.text }]}>{t("Storage")}</Text>
          </View>
          <Ionicons name="chevron-forward" size={18} color={theme.textSecondary} />
        </Pressable>

        <Text style={[styles.groupLabel, { color: theme.textSecondary }]}>{t("ABOUT & SUPPORT")}</Text>
        {/* App Review checks that the privacy policy and terms are reachable
            from inside the app, not only from the store listing. */}
        <Pressable
          onPress={() => Linking.openURL(TERMS_URL)}
          accessibilityRole="link"
          accessibilityLabel={t("Terms of Service")}
          style={[styles.section, styles.settingRow, { backgroundColor: theme.surfaceElevated }]}
        >
          <View style={styles.settingLabel}>
            <Ionicons name="document-text-outline" size={20} color={theme.accent} />
            <Text style={[styles.settingText, { color: theme.text }]}>{t("Terms of Service")}</Text>
          </View>
          <Ionicons name="open-outline" size={18} color={theme.textSecondary} />
        </Pressable>

        <Pressable
          onPress={() => Linking.openURL(PRIVACY_URL)}
          accessibilityRole="link"
          accessibilityLabel={t("Privacy Policy")}
          style={[styles.section, styles.settingRow, { backgroundColor: theme.surfaceElevated }]}
        >
          <View style={styles.settingLabel}>
            <Ionicons name="shield-checkmark-outline" size={20} color={theme.accent} />
            <Text style={[styles.settingText, { color: theme.text }]}>{t("Privacy Policy")}</Text>
          </View>
          <Ionicons name="open-outline" size={18} color={theme.textSecondary} />
        </Pressable>

        {/* Guideline 1.2 requires an app with user-generated content to give
            users a way to reach the developer — this row is that route.
            Opens the FAQ (gettelevo.space/support) rather than a mailto:
            composer directly: most support questions (a lost sign-in code,
            a reinstalled device losing Secret Chat history, a call with no
            audio) already have a written answer there, and the page itself
            links to SUPPORT_EMAIL at the bottom for anything the FAQ
            doesn't cover — so this saves the common case a round trip
            through Mail while still reaching a human for the rest. */}
        <Pressable
          onPress={() => Linking.openURL(SUPPORT_URL)}
          accessibilityRole="link"
          accessibilityLabel={t("Contact support")}
          style={[styles.section, styles.settingRow, { backgroundColor: theme.surfaceElevated }]}
        >
          <View style={styles.settingLabel}>
            <Ionicons name="mail-outline" size={20} color={theme.accent} />
            <Text style={[styles.settingText, { color: theme.text }]}>{t("Contact support")}</Text>
          </View>
          <Ionicons name="open-outline" size={18} color={theme.textSecondary} />
        </Pressable>

        <Text style={[styles.groupLabel, { color: theme.textSecondary }]}>{t("ACCOUNT")}</Text>
        <Button title={t("Sign out")} variant="secondary" onPress={handleSignOut} />

        <Pressable
          onPress={handleDeleteAccount}
          accessibilityRole="button"
          accessibilityLabel={t("Delete account")}
          style={styles.deleteAccountRow}
        >
          <Text style={[styles.deleteAccountText, { color: theme.danger }]}>{t("Delete account")}</Text>
        </Pressable>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  header: {
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerTitle: { fontSize: 24, fontWeight: "700" },
  content: { padding: spacing.lg, gap: spacing.lg },
  profileCard: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.lg,
    padding: spacing.lg,
    borderRadius: radius.md,
  },
  profileText: { flex: 1, gap: 2 },
  profileName: { fontSize: 20, fontWeight: "700" },
  profileHandle: { fontSize: 14 },
  profileEmail: { fontSize: 13 },
  groupLabel: { fontSize: 12, fontWeight: "600", marginTop: spacing.md, marginLeft: spacing.xs },
  section: { borderRadius: radius.md, paddingHorizontal: spacing.lg },
  sectionLabel: { fontSize: 12, fontWeight: "600", paddingTop: spacing.md },
  sectionValue: { fontSize: 15, paddingBottom: spacing.md, paddingTop: spacing.xs },
  settingRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingVertical: spacing.md,
    minHeight: 52,
  },
  settingLabel: { flexDirection: "row", alignItems: "center", gap: spacing.md },
  settingText: { fontSize: 16 },
  divider: { height: StyleSheet.hairlineWidth },
  savePhoneButton: { marginTop: spacing.sm },
  deleteAccountRow: { alignItems: "center", paddingVertical: spacing.md },
  deleteAccountText: { fontSize: 15, fontWeight: "600" },
});
