// The group call screen: a tile per person (video or avatar), controls, the
// "Add to call" list and the invitation ringing on this phone. Drawn in the
// same full-window layer as 1:1 calls (CallLayer), so it sits above every
// screen without a Modal.

import { Ionicons } from "@expo/vector-icons";
import { useEffect, useMemo, useState } from "react";
import { Alert, Dimensions, FlatList, Pressable, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Avatar } from "./Avatar";
import { CallLayer } from "./CallOverlay";
import { GROUP_CALL_MAX, useGroupCall } from "../hooks/useGroupCall";
import { useAuth } from "../hooks/useAuth";
import { supabase } from "../lib/supabase";
import { getWebRtc } from "../lib/webrtcModule";
import { t, useLanguage } from "../lib/i18n";

type Profile = { id: string; display_name: string; avatar_url: string | null };

function useProfiles(ids: string[]): Map<string, Profile> {
  const [map, setMap] = useState(new Map<string, Profile>());
  const key = [...ids].sort().join(",");
  useEffect(() => {
    if (!ids.length) return;
    void supabase
      .from("profiles")
      .select("id, display_name, avatar_url")
      .in("id", ids)
      .then(({ data }) => setMap(new Map((data ?? []).map((p) => [p.id, p as Profile]))));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return map;
}

function Tile({ name, label, avatar, streamUrl, mirror, muted, width, height }: {
  name: string;
  label: string;
  avatar: string | null;
  streamUrl: string | null;
  mirror?: boolean;
  muted?: boolean;
  width: number;
  height: number;
}) {
  const RTCView = getWebRtc()?.RTCView;
  return (
    <View style={[styles.tile, { width, height }]}>
      {streamUrl && RTCView ? (
        <RTCView streamURL={streamUrl} style={StyleSheet.absoluteFill} objectFit="cover" mirror={mirror} zOrder={0} />
      ) : (
        <View style={styles.tileCenter}>
          <Avatar name={name} uri={avatar} size={Math.min(96, width * 0.4)} />
        </View>
      )}
      <View style={styles.tileLabel}>
        {muted ? <Ionicons name="mic-off" size={13} color="#fff" /> : null}
        <Text style={styles.tileName} numberOfLines={1}>{label}</Text>
      </View>
    </View>
  );
}

/** People who can be added: group members for a call from a group chat,
 * otherwise the people this account has 1:1 chats with. */
function useAddCandidates(originConversationId: string | null, exclude: Set<string>, enabled: boolean) {
  const { user } = useAuth();
  const [list, setList] = useState<Profile[]>([]);
  useEffect(() => {
    if (!enabled || !user) return;
    void (async () => {
      let ids: string[] = [];
      const { data: origin } = originConversationId
        ? await supabase.from("conversations").select("id, kind").eq("id", originConversationId).maybeSingle()
        : { data: null };
      if (origin?.kind === "group") {
        const { data } = await supabase.from("conversation_participants").select("user_id").eq("conversation_id", origin.id);
        ids = (data ?? []).map((r) => r.user_id);
      } else {
        const { data: mine } = await supabase.from("conversation_participants").select("conversation_id").eq("user_id", user.id);
        const convIds = (mine ?? []).map((r) => r.conversation_id);
        const { data: direct } = await supabase.from("conversations").select("id").in("id", convIds).eq("kind", "direct");
        const directIds = (direct ?? []).map((c) => c.id);
        const { data: others } = await supabase.from("conversation_participants").select("user_id").in("conversation_id", directIds);
        ids = (others ?? []).map((r) => r.user_id);
      }
      const unique = [...new Set(ids)].filter((id) => id !== user.id && !exclude.has(id));
      const { data: profiles } = await supabase.from("profiles").select("id, display_name, avatar_url").in("id", unique);
      setList(((profiles ?? []) as Profile[]).sort((a, b) => a.display_name.localeCompare(b.display_name)));
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, originConversationId, user?.id, [...exclude].join(",")]);
  return list;
}

export function GroupCallOverlay() {
  useLanguage();
  const g = useGroupCall();
  const insets = useSafeAreaInsets();
  const { user } = useAuth();
  const [adding, setAdding] = useState(false);
  const call = g.call;
  const memberIds = useMemo(() => (call ? call.members.map((m) => m.user_id) : []), [call]);
  const profiles = useProfiles(memberIds);
  const active = useMemo(
    () => new Set((call?.members ?? []).filter((m) => m.status === "joined" || m.status === "ringing").map((m) => m.user_id)),
    [call]
  );
  const candidates = useAddCandidates(call?.origin_conversation_id ?? null, active, adding);

  if (!call || g.phase === "idle") return null;
  const name = (id: string) => profiles.get(id)?.display_name ?? "…";
  const avatar = (id: string) => profiles.get(id)?.avatar_url ?? null;

  if (g.phase === "incoming") {
    const me = call.members.find((m) => m.user_id === user?.id);
    const inviter = me?.invited_by ?? call.created_by;
    const others = call.members.filter((m) => m.status === "joined" && m.user_id !== user?.id).map((m) => name(m.user_id));
    return (
      <CallLayer>
        <View style={[StyleSheet.absoluteFill, styles.screen, { paddingTop: insets.top, paddingBottom: insets.bottom }]}>
          <View style={styles.incoming}>
            <Avatar name={name(inviter)} uri={avatar(inviter)} size={96} />
            <Text style={styles.title}>{name(inviter)}</Text>
            <Text style={styles.subtitle}>{call.kind === "video" ? t("invites you to a group video call") : t("invites you to a group call")}</Text>
            {others.length ? <Text style={styles.subtitle}>{t("with {others}", { others: others.join(", ") })}</Text> : null}
          </View>
          <View style={styles.incomingButtons}>
            <Round icon="close" color="#E5484D" label={t("Decline")} onPress={() => void g.decline()} />
            <Round icon="call" color="#30A46C" label={t("Join")} onPress={() => void g.accept()} />
          </View>
        </View>
      </CallLayer>
    );
  }

  const tiles = [
    { id: user?.id ?? "me", url: g.cameraOn && g.localStream ? (g.localStream as unknown as { toURL(): string }).toURL() : null, mirror: true, muted: g.muted, self: true },
    ...g.remotes.map((r) => ({ id: r.userId, url: r.hasVideo && r.stream ? (r.stream as unknown as { toURL(): string }).toURL() : null, mirror: false, muted: false, self: false })),
  ];
  const ringing = call.members.filter((m) => m.status === "ringing").map((m) => name(m.user_id));
  const { width: W, height: H } = Dimensions.get("window");
  const cols = tiles.length <= 1 ? 1 : 2;
  const rows = Math.ceil(tiles.length / cols);
  const tileW = (W - 16 - (cols - 1) * 8) / cols;
  const tileH = Math.min(tileW * 1.35, (H - 260 - (rows - 1) * 8) / rows);
  const full = active.size >= GROUP_CALL_MAX;

  const hangUp = () => {
    if (!g.isCreator) return void g.leave();
    Alert.alert(t("Leave the call?"), undefined, [
      { text: t("Leave"), onPress: () => void g.leave() },
      { text: t("End for everyone"), style: "destructive", onPress: () => void g.endForEveryone() },
      { text: t("Cancel"), style: "cancel" },
    ]);
  };

  return (
    <CallLayer>
      <View style={[StyleSheet.absoluteFill, styles.screen, { paddingTop: insets.top, paddingBottom: insets.bottom }]}>
        <View style={styles.header}>
          <Text style={styles.headerTitle}>{t("Group call")}</Text>
          <Text style={styles.headerSub}>
            {g.phase === "connecting" ? t("Connecting…") : t("{length} in the call", { length: tiles.length })}
            {ringing.length ? t(" · ringing {v}", { v: ringing.join(", ") }) : ""}
          </Text>
        </View>
        <View style={styles.grid}>
          {tiles.map((tile) => (
            <Tile
              key={tile.id}
              name={name(tile.id)}
              label={tile.self ? t("You") : name(tile.id)}
              avatar={avatar(tile.id)}
              streamUrl={tile.url}
              mirror={tile.mirror}
              muted={tile.muted}
              width={tileW}
              height={tileH}
            />
          ))}
        </View>
        <View style={styles.controls}>
          <Round icon={g.muted ? "mic-off" : "mic"} color="#3A3A3C" label={g.muted ? t("Unmute") : t("Mute")} onPress={g.toggleMute} />
          <Round icon={g.speakerOn ? "volume-high" : "volume-low"} color={g.speakerOn ? "#5E5CE6" : "#3A3A3C"} label={t("Speaker")} onPress={g.toggleSpeaker} />
          <Round icon={g.cameraOn ? "videocam" : "videocam-off"} color="#3A3A3C" label={t("Camera")} onPress={g.toggleCamera} />
          <Round icon="person-add" color={full ? "#2A2A2C" : "#3A3A3C"} label={full ? t("Full") : t("Add")} onPress={() => (full ? Alert.alert(t("Group call"), t("A call can have at most {GROUP_CALL_MAX} people.", { GROUP_CALL_MAX })) : setAdding(true))} />
          <Round icon="call" color="#E5484D" label={t("Leave")} rotate onPress={hangUp} />
        </View>

        {adding ? (
          <AddPeopleSheet
            candidates={candidates}
            onClose={() => setAdding(false)}
            onPick={async (id) => {
              setAdding(false);
              try {
                await g.add(id);
              } catch (error) {
                Alert.alert(t("Couldn't add"), error instanceof Error ? error.message : t("Please try again."));
              }
            }}
          />
        ) : null}
      </View>
    </CallLayer>
  );
}

export function AddPeopleSheet({ candidates, onPick, onClose }: { candidates: Profile[]; onPick: (id: string) => void; onClose: () => void }) {
  useLanguage();
  const insets = useSafeAreaInsets();
  return (
    <View style={[StyleSheet.absoluteFill, styles.sheet, { paddingTop: insets.top + 12, paddingBottom: insets.bottom }]}>
      <View style={{ flex: 1 }}>
        <View style={styles.sheetHeader}>
          <Text style={styles.headerTitle}>{t("Add to call")}</Text>
          <Pressable onPress={onClose} hitSlop={12} accessibilityRole="button" accessibilityLabel={t("Close")}>
            <Ionicons name="close" size={26} color="#fff" />
          </Pressable>
        </View>
        <FlatList
          data={candidates}
          keyExtractor={(p) => p.id}
          ListEmptyComponent={<Text style={styles.empty}>{t("No one else to add.")}</Text>}
          renderItem={({ item }) => (
            <Pressable style={styles.row} onPress={() => onPick(item.id)} accessibilityRole="button">
              <Avatar name={item.display_name} uri={item.avatar_url} size={40} />
              <Text style={styles.rowName}>{item.display_name}</Text>
            </Pressable>
          )}
        />
      </View>
    </View>
  );
}

/** "Add to call" during an ordinary 1:1 call: adding someone turns it into a group call. */
export function OneToOneAddButton({ callId, conversationId }: { callId: string; conversationId: string }) {
  useLanguage();
  const g = useGroupCall();
  const insets = useSafeAreaInsets();
  const [open, setOpen] = useState(false);
  // Everyone already in this chat (the two people on the call).
  const [inChat, setInChat] = useState<string[]>([]);
  useEffect(() => {
    void supabase
      .from("conversation_participants")
      .select("user_id")
      .eq("conversation_id", conversationId)
      .then(({ data }) => setInChat((data ?? []).map((r) => r.user_id)));
  }, [conversationId]);
  const exclude = useMemo(() => new Set(inChat), [inChat]);
  const candidates = useAddCandidates(conversationId, exclude, open);
  return (
    <CallLayer>
      <View style={StyleSheet.absoluteFill} pointerEvents="box-none">
        <View style={[styles.addCorner, { top: insets.top + 8 }]} pointerEvents="box-none">
          <Pressable onPress={() => setOpen(true)} style={styles.addButton} accessibilityRole="button" accessibilityLabel={t("Add to call")} hitSlop={8}>
            <Ionicons name="person-add" size={20} color="#fff" />
          </Pressable>
        </View>
        {open ? (
          <AddPeopleSheet
            candidates={candidates}
            onClose={() => setOpen(false)}
            onPick={async (id) => {
              setOpen(false);
              try {
                await g.addToOneToOne(callId, id);
              } catch (error) {
                Alert.alert(t("Couldn't add"), error instanceof Error ? error.message : t("Please try again."));
              }
            }}
          />
        ) : null}
      </View>
    </CallLayer>
  );
}

function Round({ icon, color, label, onPress, rotate }: { icon: keyof typeof Ionicons.glyphMap; color: string; label: string; onPress: () => void; rotate?: boolean }) {
  return (
    <View style={styles.roundWrap}>
      <Pressable onPress={onPress} style={[styles.round, { backgroundColor: color }]} accessibilityRole="button" accessibilityLabel={label}>
        <Ionicons name={icon} size={26} color="#fff" style={rotate ? { transform: [{ rotate: "135deg" }] } : undefined} />
      </Pressable>
      <Text style={styles.roundLabel}>{label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { backgroundColor: "#0E0E10", justifyContent: "space-between" },
  header: { alignItems: "center", paddingTop: 12, gap: 2 },
  headerTitle: { color: "#fff", fontSize: 17, fontWeight: "700" },
  headerSub: { color: "#A1A1AA", fontSize: 13 },
  grid: { flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: 8, paddingHorizontal: 8 },
  tile: { borderRadius: 16, overflow: "hidden", backgroundColor: "#1C1C1F" },
  tileCenter: { flex: 1, alignItems: "center", justifyContent: "center" },
  tileLabel: { position: "absolute", left: 8, bottom: 8, flexDirection: "row", alignItems: "center", gap: 4, backgroundColor: "rgba(0,0,0,0.45)", paddingHorizontal: 8, paddingVertical: 3, borderRadius: 10, maxWidth: "90%" },
  tileName: { color: "#fff", fontSize: 13, fontWeight: "600" },
  controls: { flexDirection: "row", justifyContent: "space-evenly", paddingBottom: 16 },
  roundWrap: { alignItems: "center", gap: 6 },
  round: { width: 60, height: 60, borderRadius: 30, alignItems: "center", justifyContent: "center" },
  roundLabel: { color: "#D4D4D8", fontSize: 12 },
  incoming: { alignItems: "center", gap: 8, marginTop: 80 },
  title: { color: "#fff", fontSize: 26, fontWeight: "700", marginTop: 12 },
  subtitle: { color: "#A1A1AA", fontSize: 15 },
  incomingButtons: { flexDirection: "row", justifyContent: "space-evenly", paddingBottom: 40 },
  sheet: { backgroundColor: "#0E0E10", paddingTop: 12 },
  sheetHeader: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", paddingHorizontal: 16, paddingBottom: 12 },
  row: { flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 16, paddingVertical: 10 },
  rowName: { color: "#fff", fontSize: 16 },
  empty: { color: "#A1A1AA", textAlign: "center", marginTop: 40 },
  addCorner: { position: "absolute", top: 56, right: 16 },
  addButton: { width: 40, height: 40, borderRadius: 20, backgroundColor: "rgba(255,255,255,0.18)", alignItems: "center", justifyContent: "center" },
});
