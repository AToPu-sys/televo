import { Ionicons } from "@expo/vector-icons";
import * as DocumentPicker from "expo-document-picker";
import * as ImagePicker from "expo-image-picker";
import { useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  FlatList,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { ActionSheet, type ActionSheetOption } from "../../src/components/ActionSheet";
import { ReactionPickerRow } from "../../src/components/Reactions";
import { useReactions } from "../../src/hooks/useReactions";
import { summarize } from "../../src/lib/reactions";
import { canTranslate, translateText } from "../../src/lib/translate";
import { Avatar } from "../../src/components/Avatar";
import { ChatSearch } from "../../src/components/ChatSearch";
import { MediaViewer, type MediaViewerItem } from "../../src/components/MediaViewer";
import { MessageBubble } from "../../src/components/MessageBubble";
import { useAuth } from "../../src/hooks/useAuth";
import { blockUser, isUserBlocked } from "../../src/hooks/useBlockedUsers";
import { MINIMIZED_BAR_BOTTOM } from "../../src/components/CallOverlay";
import { useCallManager } from "../../src/hooks/useCallManager";
import { useGroupCall } from "../../src/hooks/useGroupCall";
import { useConversation } from "../../src/hooks/useConversation";
import { MissingSessionKeyError, useE2ee } from "../../src/hooks/useE2ee";
import { useLastSeen } from "../../src/hooks/useLastSeen";
import { useMessages, type ChatMessage } from "../../src/hooks/useMessages";
import { useParticipantNames } from "../../src/hooks/useParticipantNames";
import { ASSISTANT_USER_ID } from "../../src/lib/assistant";
import { setCurrentConversationId } from "../../src/lib/currentChat";
import { isPeerKeyVerified } from "../../src/lib/e2e";
import { supabase } from "../../src/lib/supabase";
import { REPORT_REASONS, reportErrorMessage } from "../../src/lib/reports";
import { useTheme } from "../../src/hooks/useTheme";
import { useToast } from "../../src/hooks/useToast";
import { useTyping } from "../../src/hooks/useTyping";
import { useVoiceRecorder, VOICE_MAX_MS } from "../../src/hooks/useVoiceRecorder";
import { radius, spacing } from "../../src/theme";
import { dateLocale, t, useLanguage } from "../../src/lib/i18n";

const SELF_DESTRUCT_OPTIONS: { label: string; seconds: number | null }[] = [
  { label: t("Off"), seconds: null },
  { label: t("30 seconds"), seconds: 30 },
  { label: t("1 minute"), seconds: 60 },
  { label: t("1 hour"), seconds: 3600 },
  { label: t("1 day"), seconds: 86400 },
  { label: t("1 week"), seconds: 604800 },
];

/** A call in this conversation, shown inline in the history like a message. */
type CallItem = {
  id: string;
  callerId: string;
  kind: "audio" | "video";
  status: "ringing" | "active" | "ended" | "missed" | "declined";
  startedAt: string;
  answeredAt: string | null;
  endedAt: string | null;
  /** A group call: how many people took part (joined at some point). */
  group?: { people: number; myStatus: string };
};

type ChatRow =
  | { type: "message"; message: ChatMessage }
  | { type: "call"; call: CallItem }
  | { type: "separator"; dateKey: string; label: string };

/** "Outgoing video call", "Missed call", "Cancelled call" — what happened,
 * from the viewer's side — plus the talk time when the call connected. */
function describeCall(call: CallItem, viewerId: string | undefined): { title: string; detail: string | null; failed: boolean } {
  if (call.group) {
    const noun = call.kind === "video" ? "Group video call" : "Group call";
    const missed = call.group.myStatus === "missed" || call.group.myStatus === "declined";
    let detail: string | null = `${call.group.people} ${call.group.people === 1 ? "person" : "people"}`;
    if (call.endedAt && !missed) {
      const secs = Math.max(0, Math.round((new Date(call.endedAt).getTime() - new Date(call.startedAt).getTime()) / 1000));
      detail += `, ${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
    }
    return { title: missed ? t("Missed {v}", { v: noun.toLowerCase() }) : noun, detail, failed: missed };
  }
  const outgoing = call.callerId === viewerId;
  const video = call.kind === "video";
  const noun = video ? "video call" : "call";
  const connected = !!call.answeredAt;
  let title: string;
  let failed = false;
  if (call.status === "ringing" || call.status === "active") {
    title = outgoing ? `Outgoing ${noun}` : `Incoming ${noun}`;
  } else if (connected) {
    title = outgoing ? `Outgoing ${noun}` : `Incoming ${noun}`;
  } else if (call.status === "declined") {
    title = `Declined ${noun}`;
    failed = true;
  } else if (outgoing) {
    title = `Cancelled ${noun}`;
    failed = true;
  } else {
    title = `Missed ${noun}`;
    failed = true;
  }
  title = title.charAt(0).toUpperCase() + title.slice(1);
  let detail: string | null = null;
  if (connected && call.endedAt) {
    const secs = Math.max(0, Math.round((new Date(call.endedAt).getTime() - new Date(call.answeredAt!).getTime()) / 1000));
    detail = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
  }
  return { title, detail, failed };
}

function dayKey(iso: string): string {
  const d = new Date(iso);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

function dateSeparatorLabel(iso: string): string {
  const date = new Date(iso);
  const now = new Date();
  const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diffDays = Math.round((startOfDay(now) - startOfDay(date)) / 86400000);
  if (diffDays === 0) return t("Today");
  if (diffDays === 1) return t("Yesterday");
  return date.toLocaleDateString(dateLocale(), {
    day: "numeric",
    month: "long",
    year: date.getFullYear() === now.getFullYear() ? undefined : "numeric",
  });
}

/** Interleaves a date-separator row wherever two adjacent messages (in this
 * newest-first array) fall on different calendar days. `messages` is
 * newest-first because the FlatList that consumes this is `inverted`, so a
 * separator placed right after (in array order) the OLDEST message of a day
 * ends up rendered visually ABOVE that message — exactly where a "September
 * 14" divider belongs. */
function dateSeparatedRows(messages: ChatMessage[], calls: CallItem[] = []): ChatRow[] {
  // Messages and calls merged newest-first (the list is inverted).
  const items: { at: string; row: ChatRow }[] = [
    ...messages.map((message) => ({ at: message.created_at, row: { type: "message", message } as ChatRow })),
    ...calls.map((call) => ({ at: call.startedAt, row: { type: "call", call } as ChatRow })),
  ];
  if (calls.length) items.sort((x, y) => (x.at < y.at ? 1 : x.at > y.at ? -1 : 0));
  const rows: ChatRow[] = [];
  for (let i = 0; i < items.length; i++) {
    const { at, row } = items[i];
    rows.push(row);
    const next = items[i + 1];
    if (!next || dayKey(next.at) !== dayKey(at)) {
      rows.push({ type: "separator", dateKey: dayKey(at), label: dateSeparatorLabel(at) });
    }
  }
  return rows;
}

export default function ConversationScreen() {
  useLanguage();
  const { id } = useLocalSearchParams<{ id: string }>();
  const { theme } = useTheme();
  const { user } = useAuth();
  const router = useRouter();
  const { show: showToast } = useToast();

  // Lets useMessageNotifications (app/_layout.tsx) tell "a message arrived
  // for the chat you're already looking at" apart from "a message arrived
  // somewhere else" — the former should just play a sound, the latter should
  // show a mini banner. Updated on every render (not just mount) so
  // navigating from one chat straight to another (id changes, component
  // stays mounted) still points at the right conversation; cleared on
  // unmount so leaving chat screens entirely doesn't leave a stale "current
  // chat" that suppresses every future banner.
  useEffect(() => {
    setCurrentConversationId(id ?? null);
    return () => setCurrentConversationId(null);
  }, [id]);

  const { conversation, loading: loadingConversation, refresh: refreshConversation } =
    useConversation(id, user?.id);
  // Coming back from group info: the name, photo or member count may have
  // just been changed there.
  const isGroupRef = useRef(false);
  isGroupRef.current = conversation?.kind === "group";
  useFocusEffect(
    useCallback(() => {
      if (isGroupRef.current) void refreshConversation();
    }, [refreshConversation])
  );
  // Stays undefined (rather than defaulting to false) until the conversation
  // row has actually loaded. useMessages will not fetch on an undefined
  // value, since guessing "false" for what turns out to be an encrypted chat
  // would flash the raw {"ciphertext":...} envelope for a frame before
  // re-fetching with the real value.
  const isEncrypted = loadingConversation ? undefined : (conversation?.isEncrypted ?? false);
  const {
    messages,
    loading: loadingMessages,
    peerLastReadAt,
    hasMore,
    loadOlder,
    sendMessage,
    editMessage,
    sendImage,
    sendDocument,
    sendVoice,
    deleteMessage,
    markRead,
    retryDecryption,
    retrySend,
  } = useMessages(id, user?.id, isEncrypted, conversation?.selfDestructSeconds ?? null);
  const loading = loadingConversation || loadingMessages;
  // renderItem looked up `messages.find(...)` per row to resolve a reply
  // quote, making it O(n) per row and effectively O(n²) over the list —
  // visibly janky scrolling once a chat has a few hundred messages.
  const messagesById = useMemo(() => {
    const map = new Map<string, ChatMessage>();
    for (const message of messages) map.set(message.id, message);
    return map;
  }, [messages]);
  // One synthetic row per calendar day boundary, interleaved with the
  // messages so the inverted list renders a "September 14" divider above the
  // first message of each day (visually — since the list is inverted, that
  // divider actually sits right AFTER that day's oldest message in `messages`,
  // which is itself newest-first).
  // This conversation's calls, shown inline. Re-read every 10 s while the
  // chat is open so a call that just ended appears without a reload.
  const [calls, setCalls] = useState<CallItem[]>([]);
  useEffect(() => {
    if (!id) return;
    let active = true;
    const load = async () => {
      const { data } = await supabase
        .from("calls")
        .select("id, caller_id, kind, status, started_at, answered_at, ended_at")
        .eq("conversation_id", id)
        .order("started_at", { ascending: false })
        .limit(200);
      if (!active || !data) return;
      // Calls that grew into group calls show once, as the group call.
      const { data: groups } = await (supabase as unknown as {
        from(t: string): { select(c: string): { eq(c: string, v: string): { order(c: string, o: object): Promise<{ data: unknown }> } } };
      })
        .from("group_calls")
        .select("id, kind, created_by, started_at, ended_at, origin_call_id, group_call_members(user_id, status, joined_at)")
        .eq("origin_conversation_id", id)
        .order("started_at", { ascending: false });
      if (!active) return;
      type GroupRow = {
        id: string; kind: string; created_by: string; started_at: string; ended_at: string | null; origin_call_id: string | null;
        group_call_members: { user_id: string; status: string; joined_at: string | null }[];
      };
      const groupRows = Array.isArray(groups) ? (groups as GroupRow[]) : [];
      const absorbed = new Set(groupRows.map((g) => g.origin_call_id).filter(Boolean));
      const plain: CallItem[] = data
        .filter((c) => !absorbed.has(c.id))
        .map((c) => ({
          id: c.id,
          callerId: c.caller_id,
          kind: c.kind as CallItem["kind"],
          status: c.status as CallItem["status"],
          startedAt: c.started_at,
          answeredAt: c.answered_at,
          endedAt: c.ended_at,
        }));
      const grouped: CallItem[] = groupRows.map((g) => ({
        id: g.id,
        callerId: g.created_by,
        kind: g.kind as CallItem["kind"],
        status: g.ended_at ? "ended" : "active",
        startedAt: g.started_at,
        answeredAt: g.started_at,
        endedAt: g.ended_at,
        group: {
          people: g.group_call_members.filter((m) => m.joined_at).length || g.group_call_members.length,
          myStatus: g.group_call_members.find((m) => m.user_id === user?.id)?.status ?? "left",
        },
      }));
      setCalls([...plain, ...grouped]);
    };
    void load();
    const timer = setInterval(() => void load(), 10_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [id, user?.id]);
  const rows = useMemo(() => dateSeparatedRows(messages, calls), [messages, calls]);
  const [searchOpen, setSearchOpen] = useState(false);
  // A message picked in search may be older than what is loaded: page back
  // until it appears, then scroll to it.
  const listRef = useRef<FlatList<ChatRow>>(null);
  const [jumpTo, setJumpTo] = useState<string | null>(null);
  useEffect(() => {
    if (!jumpTo) return;
    const index = rows.findIndex((row) => row.type === "message" && row.message.id === jumpTo);
    if (index >= 0) {
      setJumpTo(null);
      listRef.current?.scrollToIndex({ index, viewPosition: 0.5, animated: false });
    } else if (hasMore) {
      void loadOlder();
    } else {
      setJumpTo(null);
    }
  }, [jumpTo, rows, hasMore, loadOlder]);
  // The inline separators in `rows` mark day boundaries in the scrollback,
  // but on a chat spanning only one day (the common case) that leaves
  // exactly one separator, sitting above the very oldest message — nothing
  // shows without scrolling all the way up. This mirrors it as a floating
  // header pinned to the top of the viewport, always showing the date of
  // whatever message is currently topmost on screen (the newest-of-the-
  // visible-set in this inverted list, i.e. the FIRST entry FlatList reports
  // as viewable), same as Telegram/WhatsApp.
  const [pinnedDateLabel, setPinnedDateLabel] = useState<string | null>(null);
  const onViewableItemsChanged = useRef(
    ({ viewableItems }: { viewableItems: { item: ChatRow }[] }) => {
      const topMessage = viewableItems.find((v) => v.item.type === "message")?.item;
      if (topMessage?.type === "message") {
        setPinnedDateLabel(dateSeparatorLabel(topMessage.message.created_at));
      }
    }
  ).current;
  const viewabilityConfig = useRef({ itemVisiblePercentThreshold: 0 }).current;
  const messageSenderIds = useMemo(
    () => messages.flatMap((m) => [m.sender_id, m.forwarded_from_sender_id ?? ""]).filter(Boolean),
    [messages]
  );
  const participantNames = useParticipantNames(id, user?.id, messageSenderIds);
  const { label: presenceLabel } = useLastSeen(user?.id, conversation?.otherUserId);
  const { typingLabel, notifyTyping, notifyStoppedTyping } = useTyping(
    id,
    user?.id,
    user?.user_metadata?.display_name as string | undefined
  );
  const { placeCall, state: callState, minimized: callMinimized } = useCallManager();
  const callInProgress = callState.phase !== "idle" && callState.phase !== "ended";
  const voice = useVoiceRecorder(callInProgress);
  const cancelVoice = voice.cancel;
  const [voiceSending, setVoiceSending] = useState(false);

  async function startVoice() {
    if (callInProgress) {
      showToast({ kind: "error", message: t("Voice messages can't be recorded during a call.") });
      return;
    }
    const started = await voice.start();
    if (!started) {
      showToast({
        kind: "error",
        message: t("Microphone access is needed for voice messages. Allow it in iOS Settings → Televo."),
      });
    }
  }

  // finishVoice is memoised above the key-change state; it reads the current check through this.
  const confirmSendRef = useRef<() => Promise<boolean>>(() => Promise.resolve(true));
  const finishVoice = useCallback(async () => {
    if (voiceSending) return;
    setVoiceSending(true);
    try {
      const recording = await voice.finish();
      if (recording && (await confirmSendRef.current())) {
        await sendVoice(recording.uri, recording.durationMs, recording.waveform);
      }
    } catch {
      showToast({ kind: "error", message: t("Voice message couldn't be sent. Tap it to see details.") });
    } finally {
      setVoiceSending(false);
    }
  }, [voice, voiceSending, sendVoice, showToast]);

  useEffect(() => {
    if (voice.isRecording && voice.durationMs >= VOICE_MAX_MS) void finishVoice();
  }, [voice.isRecording, voice.durationMs, finishVoice]);

  // A call starting mid-recording discards the recording (without touching
  // the audio mode — see useVoiceRecorder) so it can't fight the call's audio.
  useEffect(() => {
    if (callInProgress && voice.isRecording) void cancelVoice();
  }, [callInProgress, voice.isRecording, cancelVoice]);
  const {
    startEncryptedChat,
    peerKeyChanged,
    acknowledgeKeyChange,
    repairMissingSessionKeys,
    anySessionKeyExists,
    ready: e2eeReady,
  } = useE2ee();
  const keyChanged = isEncrypted && peerKeyChanged.has(id);

  // A changed key in a Secret Chat can be a reinstall or someone in the middle;
  // nothing leaves until the user verifies or knowingly sends anyway.
  function confirmSendDespiteKeyChange(): Promise<boolean> {
    if (!keyChanged) return Promise.resolve(true);
    return new Promise((resolve) => {
      Alert.alert(
        t("{title}'s encryption key changed", { title }),
        t("Compare safety numbers before sending. Send anyway only if you know why it changed, for example they reinstalled Televo."),
        [
          { text: t("Cancel"), style: "cancel", onPress: () => resolve(false) },
          {
            text: t("Verify"),
            onPress: () => {
              resolve(false);
              if (conversation?.otherUserId) {
                router.push({
                  pathname: "/verify-safety-number" as never,
                  params: { peerId: conversation.otherUserId, peerName: title, conversationId: id },
                });
              }
            },
          },
          {
            text: t("Send anyway"),
            style: "destructive",
            onPress: () => {
              acknowledgeKeyChange(id);
              resolve(true);
            },
          },
        ],
        { cancelable: true, onDismiss: () => resolve(false) }
      );
    });
  }
  confirmSendRef.current = confirmSendDespiteKeyChange;
  // Two encryption tiers, deliberately not both shown the same way: every
  // chat is end-to-end encrypted the moment it can be (see the auto-encrypt
  // effect below) with no icon at all, because it's the invisible baseline
  // now, not a feature to advertise. A shield only appears once the safety
  // number has been explicitly compared and confirmed out of band — that's
  // the tier that actually rules out a man-in-the-middle, so it's the one
  // worth signaling.
  const [maxSecure, setMaxSecure] = useState(false);
  useEffect(() => {
    if (!isEncrypted || !conversation?.otherUserId) {
      setMaxSecure(false);
      return;
    }
    let active = true;
    (async () => {
      const { data } = await supabase
        .from("profiles")
        .select("e2e_public_key")
        .eq("id", conversation.otherUserId!)
        .single();
      if (!active) return;
      if (!data?.e2e_public_key) {
        setMaxSecure(false);
        return;
      }
      setMaxSecure(await isPeerKeyVerified(id, data.e2e_public_key));
    })();
    return () => {
      active = false;
    };
    // keyChanged forces a re-check: acknowledging a key change should drop
    // the shield until the NEW key is verified, not silently keep it lit.
  }, [isEncrypted, conversation?.otherUserId, id, keyChanged]);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [attaching, setAttaching] = useState(false);
  const [replyTarget, setReplyTarget] = useState<ChatMessage | null>(null);
  const [isBlocked, setIsBlocked] = useState(false);
  const [editTarget, setEditTarget] = useState<ChatMessage | null>(null);
  const [messageSheetTarget, setMessageSheetTarget] = useState<ChatMessage | null>(null);
  // Reactions exist in cloud chats only (a Secret Chat's server learns nothing it needn't).
  const { reactions: reactionMap, react } = useReactions(id, user?.id, isEncrypted === false);
  const [attachSheetOpen, setAttachSheetOpen] = useState(false);
  // Set synchronously the instant a picker is requested, so a rapid second
  // tap can't open a second picker before the first one resolves.
  const pickerBusyRef = useRef(false);
  const [headerSheetOpen, setHeaderSheetOpen] = useState(false);
  const [selfDestructSheetOpen, setSelfDestructSheetOpen] = useState(false);
  const isAssistantChat = conversation?.otherUserId === ASSISTANT_USER_ID;
  // Group calls ring every member but only the first to answer connects and
  // the rest keep ringing, so the call buttons are hidden for groups until
  // that's fixed properly.
  const groupCall = useGroupCall();
  // Group chats call through the group-call server, so only in builds that have one.
  const canCall =
    !isAssistantChat &&
    !conversation?.isSaved &&
    !conversation?.otherIsDeleted &&
    (conversation?.kind !== "group" || groupCall.available);

  // Secret Chat is opt-in, turned on only by an explicit user action (the
  // lock toggle in the chat header), never automatically. This used to
  // auto-encrypt every chat silently the moment it opened — no button to
  // press — which meant nobody actually knew which of their chats were
  // Secret Chats versus regular ones, since the answer was "eventually all
  // of them, silently." Removed 2026-09-19: regular chats are still
  // protected in transit and at rest (TLS + Supabase RLS), same as before —
  // this only removes the automatic, invisible upgrade to CLIENT-SIDE E2EE.
  // See handleEnableEncryption below for the explicit path that replaces it.

  // Companion to the (removed) auto-encrypt effect above: if the chat is
  // ALREADY encrypted (because the user explicitly turned it on) and this
  // device can decrypt in it, opportunistically top up any participant who's
  // missing their wrapped copy of the key (see repairMissingSessionKeys —
  // it only ever adds a row for someone who has none, never touches an
  // existing one, so it can't create the key mismatch a naive "just
  // re-encrypt" fix would). This is what actually recovers a chat where a
  // send previously failed with "No encryption key available": the NEXT
  // device to open it (whichever one still holds the real key) fixes it for
  // whoever is missing a copy.
  //
  useEffect(() => {
    if (!id || !isEncrypted || !e2eeReady) return;
    void repairMissingSessionKeys(id).catch((caught) => {
      // eslint-disable-next-line no-console
      console.error("[repairMissingSessionKeys] unexpected failure:", caught);
    });
  }, [id, isEncrypted, e2eeReady, repairMissingSessionKeys]);

  // If NO PARTICIPANT holds a working key at all — is_encrypted=true but
  // every encrypted_session_keys row for this conversation is gone (e.g.
  // every participant's local keypair changed since the rows were wrapped),
  // repairMissingSessionKeys can't help either: it also starts from
  // loadSessionKey, which fails the same way for everyone. That state can
  // only be recovered by starting encryption over from zero.
  //
  // Real incident (2026-09-19): this used to gate on hasWorkingSessionKey,
  // which only answers "can THIS device decrypt" — not "does anyone have a
  // working key." A device that lost its own keypair (a reinstall) but
  // whose PEER still had a perfectly good session key would see
  // hasWorkingSessionKey resolve false, conclude (per this effect's own,
  // now-corrected-below assumption) that no key existed anywhere, and mint
  // a brand new one via startEncryptedChat. The peer's existing row is never
  // touched by that (deposit only ever ADDS a missing row), so the two
  // devices ended up on two different, mutually undecryptable keys —
  // exactly the "Unable to decrypt for everyone, not just me" report, and it
  // reproduced identically after a manual database repair, because this
  // effect re-triggered the same mistake the next time the affected device
  // opened the chat. anySessionKeyExists checks the table directly — does
  // ANY row exist for this conversation, from ANY participant — which is
  // the question that's actually safe to act on: only truly zero rows
  // anywhere justifies minting a replacement.
  const reinitAttempted = useRef<string | null>(null);
  useEffect(() => {
    if (!id || !conversation || isAssistantChat || !isEncrypted || !e2eeReady) return;
    if (reinitAttempted.current === id) return;

    void anySessionKeyExists(id).then((exists) => {
      if (exists || reinitAttempted.current === id) return;
      reinitAttempted.current = id;
      void startEncryptedChat(id, conversation.otherUserId ?? undefined).catch(() => {
        // Same as the not-yet-encrypted path: expected if a participant
        // hasn't published a key, not a user-facing failure.
      });
    });
  }, [id, conversation, isAssistantChat, isEncrypted, e2eeReady, anySessionKeyExists, startEncryptedChat]);

  const [enablingEncryption, setEnablingEncryption] = useState(false);

  // The explicit, user-initiated replacement for the auto-encrypt effect
  // removed above. Only reachable from buildHeaderSheetOptions, and only
  // shown for a direct chat that isn't encrypted yet — so this is always a
  // deliberate "turn this chat into a Secret Chat" decision, never a side
  // effect of merely opening the chat.
  async function handleEnableEncryption() {
    if (!id || !conversation || enablingEncryption) return;
    setEnablingEncryption(true);
    try {
      await startEncryptedChat(id, conversation.otherUserId ?? undefined);
      await refreshConversation();
      showToast({ kind: "success", message: t("Secret Chat turned on for this conversation.") });
    } catch (caught) {
      // Most commonly: the other person hasn't opened a version of the app
      // that publishes an encryption key yet. Named plainly rather than
      // swallowed, since this is now a direct response to a button tap, not
      // a background retry loop that gets another chance next time.
      showToast({
        kind: "error",
        message:
          caught instanceof Error
            ? caught.message
            : t("Couldn't turn on Secret Chat. Try again in a moment."),
      });
    } finally {
      setEnablingEncryption(false);
    }
  }

  function handleDisableEncryptionBlocked() {
    // A Secret Chat is deliberately one-way (scripts/sql/016_harden_encryption
    // _and_edit.sql, "AUDIT FIX 1"): a server trigger rejects flipping
    // is_encrypted back to false. That fix exists because without it, a peer
    // could silently downgrade the OTHER person's chat to plaintext — the
    // victim's next message would go out unencrypted with no warning beyond
    // a lock icon quietly disappearing. Turning that off on request would
    // reopen exactly that hole, so this explains the trade-off instead of
    // trying (and failing at the database) to disable it.
    Alert.alert(
      t("Secret Chats can't be turned off"),
      t("Once end-to-end encryption is on for a chat, it stays on — for both of you. This is intentional: without it, either person could silently downgrade the other's chat back to plaintext with no warning. To go back to a regular chat, start a new conversation instead.")
    );
  }

  function handleCall(kind: "audio" | "video") {
    if (!id || callState.phase !== "idle" || groupCall.phase !== "idle") return;
    if (conversation?.kind === "group") {
      void groupCall.startInGroup(id, kind === "video").catch((error) =>
        Alert.alert(t("Group call"), error instanceof Error ? error.message : t("Couldn't start the call."))
      );
      return;
    }
    void placeCall(id, kind);
  }

  // Clear the unread badge once the thread is on screen.
  useEffect(() => {
    if (!loading) {
      void markRead();
    }
  }, [loading, markRead, messages.length]);

  useEffect(() => {
    if (!user?.id || conversation?.kind !== "direct" || !conversation.otherUserId) return;
    isUserBlocked(user.id, conversation.otherUserId).then(setIsBlocked).catch(() => setIsBlocked(false));
  }, [user?.id, conversation?.kind, conversation?.otherUserId]);

  // Blocking is bidirectional server-side, so once either side blocks, every
  // send fails at RLS. Previously the composer stayed fully enabled and the
  // message just turned into a red "failed" bubble with no explanation.
  // A deleted account (conversation.otherIsDeleted — 063_soft_delete_account.sql)
  // is the same shape of dead end, enforced server-side by
  // enforce_ban_on_message: the old conversation history stays visible, new
  // messages just fail, so this disables the composer the same way blocking
  // does rather than letting the user hit that error.
  // Secret Chat keys live on the phone that made them; Televo Web neither
  // holds nor publishes them, so on the web a Secret Chat is read-only and
  // explains where to open it.
  const webSecretChat = Platform.OS === "web" && isEncrypted === true;
  const composerDisabled = isBlocked || !!conversation?.otherIsDeleted || webSecretChat;

  function handleBlockToggle() {
    if (!user?.id || !conversation?.otherUserId) return;
    const name = conversation.title || "this person";

    if (isBlocked) {
      Alert.alert(t("Unblock {name}?", { name }), undefined, [
        { text: t("Cancel"), style: "cancel" },
        {
          text: t("Unblock"),
          onPress: async () => {
            await supabase
              .from("blocked_users")
              .delete()
              .eq("blocker_id", user.id)
              .eq("blocked_id", conversation.otherUserId!);
            setIsBlocked(false);
          },
        },
      ]);
    } else {
      Alert.alert(
        t("Block {name}?", { name }),
        t("They won't be able to send you messages or call you."),
        [
          { text: t("Cancel"), style: "cancel" },
          {
            text: t("Block"),
            style: "destructive",
            onPress: async () => {
              try {
                await blockUser(user.id, conversation.otherUserId!);
                setIsBlocked(true);
              } catch (caught) {
                Alert.alert(
                  t("Couldn't block"),
                  caught instanceof Error ? caught.message : t("Please try again.")
                );
              }
            },
          },
        ]
      );
    }
  }

  // "Delete for me": hides the chat from THIS account's list only (sets
  // deleted_at on this device's own conversation_participants row — see
  // 048_delete_chat.sql). Every message and the other participant's own
  // view of the chat are untouched; it un-hides itself the next time either
  // side sends a message (useChats.ts's realtime handler clears deleted_at
  // on receipt).
  function handleDeleteForMe() {
    if (!id || !user?.id) return;
    Alert.alert(
      t("Delete this chat?"),
      t("It will be removed from your chat list. The other person keeps their copy, and it comes back if either of you sends a new message."),
      [
        { text: t("Cancel"), style: "cancel" },
        {
          text: t("Delete for me"),
          style: "destructive",
          onPress: async () => {
            const { error } = await supabase
              .from("conversation_participants")
              .update({ deleted_at: new Date().toISOString() })
              .eq("conversation_id", id)
              .eq("user_id", user.id);
            if (error) {
              Alert.alert(t("Couldn't delete chat"), error.message);
              return;
            }
            router.back();
          },
        },
      ]
    );
  }

  // "Delete for both": permanently removes the conversation row, which
  // cascades (existing FKs, not new) to every message, session key, and
  // call record tied to it — for EVERY participant, not just this device.
  // Irreversible, unlike delete-for-me, so the confirmation says so plainly
  // rather than using the same wording as the softer option above.
  function handleDeleteForBoth() {
    if (!id || !conversation) return;
    const name = conversation.title || "this person";
    Alert.alert(
      t("Delete for everyone?"),
      t("This permanently deletes the entire conversation with {name} — every message, for both of you. This can't be undone.", { name }),
      [
        { text: t("Cancel"), style: "cancel" },
        {
          text: t("Delete for everyone"),
          style: "destructive",
          onPress: async () => {
            const { error } = await supabase.from("conversations").delete().eq("id", id);
            if (error) {
              Alert.alert(t("Couldn't delete chat"), error.message);
              return;
            }
            router.back();
          },
        },
      ]
    );
  }

  function handleOpenSelfDestructMenu() {
    setSelfDestructSheetOpen(true);
  }

  function buildSelfDestructOptions(): ActionSheetOption[] {
    if (!id) return [];
    return SELF_DESTRUCT_OPTIONS.map((option) => ({
      key: option.label,
      label: option.label,
      icon: option.seconds === null ? "close-circle-outline" : "timer-outline",
      onPress: () => {
        void supabase
          .from("conversations")
          .update({ self_destruct_seconds: option.seconds })
          .eq("id", id)
          .then(() => refreshConversation());
      },
    }));
  }

  function handleHeaderMenu() {
    setHeaderSheetOpen(true);
  }

  function buildHeaderSheetOptions(): ActionSheetOption[] {
    const options: ActionSheetOption[] = [];

    // Secret Chats cannot be searched: the server cannot read them.
    if (isEncrypted === false) {
      options.push({ key: "search", label: t("Search in chat"), icon: "search-outline", onPress: () => setSearchOpen(true) });
    }

    if (isEncrypted && conversation?.otherUserId) {
      options.push({
        key: "verify",
        label: t("Verify encryption"),
        icon: "shield-checkmark-outline",
        onPress: () => {
          router.push({
            pathname: "/verify-safety-number" as never,
            params: {
              peerId: conversation.otherUserId!,
              peerName: conversation.title || "this person",
              conversationId: id,
            },
          });
        },
      });
    }

    if (isEncrypted) {
      options.push({
        key: "self-destruct",
        label: t("Self-Destruct Timer"),
        icon: "timer-outline",
        onPress: handleOpenSelfDestructMenu,
      });
      options.push({
        key: "disable-encryption",
        label: t("Turn off Secret Chat"),
        icon: "lock-open-outline",
        onPress: handleDisableEncryptionBlocked,
      });
    } else if (conversation?.kind === "direct" && !isAssistantChat && Platform.OS !== "web") {
      // The explicit opt-in that replaces the old silent auto-encrypt
      // effect — Secret Chat only ever turns on because someone tapped
      // this. Not offered for groups: startEncryptedChat supports it, but
      // there's no group management UI yet for what happens when a member
      // without a published key joins later.
      options.push({
        key: "enable-encryption",
        label: enablingEncryption ? t("Turning on Secret Chat…") : t("Enable Secret Chat"),
        icon: "lock-closed-outline",
        onPress: handleEnableEncryption,
      });
    }
    if (conversation?.kind === "direct") {
      options.push({
        key: "block",
        label: isBlocked ? t("Unblock") : t("Block"),
        icon: isBlocked ? "checkmark-circle-outline" : "ban-outline",
        destructive: !isBlocked,
        onPress: handleBlockToggle,
      });
    }
    if (!isAssistantChat) {
      options.push({
        key: "delete-for-me",
        label: t("Delete for me"),
        icon: "trash-outline",
        destructive: true,
        onPress: handleDeleteForMe,
      });
      if (conversation?.kind === "direct") {
        options.push({
          key: "delete-for-both",
          label: t("Delete for everyone"),
          icon: "trash-outline",
          destructive: true,
          onPress: handleDeleteForBoth,
        });
      }
    }
    return options;
  }

  async function handleSend() {
    const body = draft.trim();
    if (!body || sending) return;
    if (!editTarget && !(await confirmSendDespiteKeyChange())) return;
    setDraft("");
    setSending(true);
    try {
      if (editTarget) {
        await editMessage(editTarget.id, body);
        setEditTarget(null);
      } else {
        try {
          await sendMessage(body, replyTarget?.id ?? null);
        } catch (caught) {
          // This device has no wrapped copy of the conversation's session
          // key, so it cannot encrypt (some other device holds the real
          // key). Minting a NEW key here would desync everyone who already
          // has the real one — the repairMissingSessionKeys effect above is
          // the actual fix, and it runs the moment any device that DOES hold
          // the key opens this chat. Nothing safe to retry from this side
          // right now, so surface a specific reason instead of a generic
          // failed bubble with no explanation.
          if (caught instanceof MissingSessionKeyError) {
            showToast({
              kind: "error",
              message: t("Can't send yet"),
              detail:
                "This device is still catching up on this chat's encryption. Ask the other person to open this chat once.",
            });
          }
          throw caught;
        }
        setReplyTarget(null);
        notifyStoppedTyping();
      }
    } catch {
      // useMessages marks the bubble as failed; restore the text so the user
      // can retry without retyping.
      setDraft(body);
    } finally {
      setSending(false);
    }
  }

  async function handleAttachImage() {
    if (!(await confirmSendDespiteKeyChange())) return;
    // pickerBusyRef, not `attaching`: `attaching` is only set once the
    // picker RESOLVES, so a second tap in the meantime slipped through and
    // launched a second picker ("Different document picking in progress").
    if (pickerBusyRef.current) return;
    pickerBusyRef.current = true;
    try {

    const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!permission.granted) {
      Alert.alert(
        t("Photo access needed"),
        t("Allow photo library access to send images, or enable it in Settings.")
      );
      return;
    }

    const picked = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ["images", "videos"],
        // Photos are shrunk when they are uploaded (src/lib/compress.ts), so
        // the picker hands over the original; videos are re-encoded to 720p H.264.
        quality: 1,
        videoExportPreset: ImagePicker.VideoExportPreset.H264_1280x720,
      });
    if (picked.canceled || !picked.assets?.[0]) return;

      const asset = picked.assets[0];
      setAttaching(true);
      try {
        await sendImage(asset.uri, asset.type === "video" ? "video" : "image");
      } catch (caught) {
        // Toast rather than Alert: an upload failure is transient and
        // recoverable, and a modal here blocks the conversation to deliver
        // news the user can act on without leaving the screen.
        if (caught instanceof MissingSessionKeyError) {
          showToast({
            kind: "error",
            message: t("Can't send yet"),
            detail:
              "This device is still catching up on this chat's encryption. Ask the other person to open this chat once.",
          });
        } else {
          showToast({
            kind: "error",
            message: t("Upload failed"),
            detail: caught instanceof Error ? caught.message : "Please try again.",
          });
        }
      } finally {
        setAttaching(false);
      }
    } finally {
      pickerBusyRef.current = false;
    }
  }

  async function handleAttachDocument() {
    if (!(await confirmSendDespiteKeyChange())) return;
    if (pickerBusyRef.current) return;
    pickerBusyRef.current = true;
    try {

    const picked = await DocumentPicker.getDocumentAsync({ type: "*/*", copyToCacheDirectory: true });
    if (picked.canceled || !picked.assets?.[0]) return;

      const asset = picked.assets[0];
      setAttaching(true);
      try {
        await sendDocument(asset.uri, asset.name, asset.size ?? 0);
      } catch (caught) {
        // Toast rather than Alert: an upload failure is transient and
        // recoverable, and a modal here blocks the conversation to deliver
        // news the user can act on without leaving the screen.
        if (caught instanceof MissingSessionKeyError) {
          showToast({
            kind: "error",
            message: t("Can't send yet"),
            detail:
              "This device is still catching up on this chat's encryption. Ask the other person to open this chat once.",
          });
        } else {
          showToast({
            kind: "error",
            message: t("Upload failed"),
            detail: caught instanceof Error ? caught.message : "Please try again.",
          });
        }
      } finally {
        setAttaching(false);
      }
    } finally {
      pickerBusyRef.current = false;
    }
  }

  // useCallback, not a plain function: this is passed to every MessageBubble,
  // and a new identity each render defeats the bubble's memo comparator —
  // which would re-render the whole visible list on every keystroke.
  const handleMessageLongPress = useCallback((message: ChatMessage) => {
    setMessageSheetTarget(message);
  }, []);

  // Chat-wide list of photos/videos, newest-first (matches `messages`),
  // so the full-screen viewer can page between every visual message in
  // this conversation, not just the one that was tapped.
  const mediaItems = useMemo<MediaViewerItem[]>(
    () =>
      messages
        .filter(
          (m): m is ChatMessage & { media_url: string } =>
          (m.kind === "image" || m.kind === "video") && !!m.media_url
        )
        .map((m) => ({ id: m.id, path: m.media_url, kind: m.kind as "image" | "video" })),
    [messages]
  );
  const [viewerMessageId, setViewerMessageId] = useState<string | null>(null);
  const handleOpenMedia = useCallback((messageId: string) => {
    setViewerMessageId(messageId);
  }, []);

  // App Store Guideline 1.2 requires a way to report offensive content in
  // any app with user-generated content. Snapshots the body because the
  // message may be deleted before the report is reviewed.
  function handleReportMessage(message: ChatMessage) {
    if (!user?.id) return;
    Alert.alert(
      t("Report message"),
      t("Choose what's wrong. Sending a report shares this message and the recent messages around it with our moderation, which uses an AI model run by Groq to check it. Secret Chats are never shared."),
      [
        ...REPORT_REASONS.map((reason) => ({
          text: reason.label,
          onPress: () => {
            void supabase
              .from("content_reports")
              .insert({
                reporter_id: user.id,
                reported_user_id: message.sender_id,
                message_id: message.id,
                conversation_id: message.conversation_id,
                reason: reason.key,
                // Only ever the PLAINTEXT the reporter actually saw. Gating on
                // `isEncrypted` (the conversation), not on
                // `decryptedBody === undefined`: undefined also means "this
                // IS an encrypted chat, but the async decorateWithDecryption
                // pass over a just-arrived realtime row hasn't resolved yet"
                // — a narrow but real window where `body` is still the raw
                // ciphertext envelope. Falling through to it there reintroduced
                // the exact leak this fallback exists to prevent. See the
                // identical reply-quote / edit-target rule elsewhere in this
                // file for the same distinction.
                reported_content: isEncrypted ? (message.decryptedBody ?? null) : message.body,
              })
              .then(({ error }) => {
                Alert.alert(
                  error ? t("Couldn't send report") : t("Report sent"),
                  error
                    ? reportErrorMessage(error.message)
                    : t("Thanks — this has been sent to us for review. You can also block this person.")
                );
              });
          },
        })),
        { text: t("Cancel"), style: "cancel" as const },
      ]
    );
  }

  function buildMessageSheetOptions(message: ChatMessage): ActionSheetOption[] {
    const isOwn = message.sender_id === user?.id;
    const canEdit = isOwn && message.kind === "text";

    const options: ActionSheetOption[] = [
      {
        key: "reply",
        label: t("Reply"),
        icon: "arrow-undo-outline",
        onPress: () => {
          setEditTarget(null);
          setReplyTarget(message);
        },
      },
      {
        key: "forward",
        label: t("Forward"),
        icon: "arrow-redo-outline",
        onPress: () => {
          // Cast: Expo Router's typed-routes generation doesn't pick up
          // this route (see forward-message.tsx) — file exists, exports
          // correctly, and bundles/navigates fine at runtime; only the
          // static type inference misses it.
          router.push({
            pathname: "/forward-message" as never,
            params: { messageId: message.id },
          });
        },
      },
    ];

    // Not in Secret Chats: their text stays inside Televo.
    if (canTranslate && isEncrypted === false && message.body?.trim() && (message.kind === "text" || message.kind === "image")) {
      options.push({
        key: "translate",
        label: t("Translate"),
        icon: "language-outline",
        onPress: () => {
          void translateText(message.body as string).then((ok) => {
            if (!ok) Alert.alert(t("Translation isn't available"), t("Install a translator app and try again."));
          });
        },
      });
    }

    if (!isOwn) {
      options.push({
        key: "report",
        label: t("Report"),
        icon: "flag-outline",
        destructive: true,
        onPress: () => handleReportMessage(message),
      });
    }

    if (canEdit) {
      options.push({
        key: "edit",
        label: t("Edit"),
        icon: "pencil-outline",
        onPress: () => {
          setReplyTarget(null);
          setEditTarget(message);
          setDraft(message.decryptedBody ?? message.body ?? "");
        },
      });
    }

    // Deleting is only offered for your own messages — the RLS policy allows
    // exactly that, so showing it for others' would just produce an error.
    if (isOwn) {
      options.push({
        key: "delete",
        label: t("Delete"),
        icon: "trash-outline",
        destructive: true,
        onPress: () => {
          deleteMessage(message.id).catch((caught: unknown) => {
            Alert.alert(
              t("Couldn't delete"),
              caught instanceof Error ? caught.message : t("Please try again.")
            );
          });
        },
      });
    }

    return options;
  }

  // || not ??: useConversation briefly publishes an empty-string title for a
  // direct chat (profile name/avatar arrive in a later, non-blocking
  // follow-up — see its own comment) — an empty string is falsy but not
  // nullish, so `?? "Chat"` would have let it straight through blank instead
  // of falling back for that one render.
  const title = conversation?.title || "Chat";

  return (
    <SafeAreaView style={[styles.container, { backgroundColor: theme.chatBackground }]}>
      <View
        style={[
          styles.header,
          { backgroundColor: theme.surface, borderBottomColor: theme.border },
        ]}
      >
        <Pressable
          onPress={() => router.back()}
          accessibilityRole="button"
          accessibilityLabel={t("Back to chats")}
          hitSlop={12}
        >
          <Ionicons name="chevron-back" size={28} color={theme.accent} />
        </Pressable>
        <Pressable
          style={styles.headerIdentity}
          disabled={(conversation?.kind !== "group" && !conversation?.otherUserId) || isAssistantChat || !!conversation?.isSaved}
          onPress={() => {
            if (conversation?.kind === "group") {
              router.push({ pathname: "/group-info" as never, params: { conversationId: id } });
            } else if (conversation?.otherUserId) {
              router.push({
                pathname: "/user-profile" as never,
                params: { userId: conversation.otherUserId, conversationId: id },
              });
            }
          }}
          accessibilityRole="button"
          accessibilityLabel={conversation?.kind === "group" ? t("{title} group info", { title }) : t("View {title}'s profile", { title })}
        >
          <Avatar name={title} uri={conversation?.avatarUrl ?? null} size={38} />
          <View style={styles.headerText}>
            <View style={styles.headerTitleRow}>
              {maxSecure ? (
                <Ionicons
                  name="shield-checkmark"
                  size={13}
                  color={theme.online}
                  style={styles.lockIcon}
                />
              ) : null}
              <Text style={[styles.headerTitle, { color: theme.text }]} numberOfLines={1}>
                {loadingConversation ? "…" : title}
              </Text>
            </View>
            {typingLabel ? (
              <Text style={[styles.headerSubtitle, { color: theme.accent }]} numberOfLines={1}>
                {typingLabel}
              </Text>
            ) : presenceLabel ? (
              <Text
                style={[
                  styles.headerSubtitle,
                  { color: presenceLabel === "online" ? theme.online : theme.textSecondary },
                ]}
                numberOfLines={1}
              >
                {presenceLabel}
              </Text>
            ) : conversation?.subtitle ? (
              <Text style={[styles.headerSubtitle, { color: theme.textSecondary }]} numberOfLines={1}>
                {conversation.subtitle}
              </Text>
            ) : null}
          </View>
        </Pressable>
        {/* A bot has no voice/video, nothing to block, and no self-destruct
            menu worth showing — only calling/block/encryption are hidden.
            Group calls are hidden too (see canCall above). */}
        {canCall ? (
          <>
            <Pressable
              onPress={() => handleCall("audio")}
              accessibilityRole="button"
              accessibilityLabel={t("Voice call")}
              hitSlop={10}
              style={styles.headerAction}
            >
              <Ionicons name="call-outline" size={23} color={theme.accent} />
            </Pressable>
            {Platform.OS !== "web" ? (
            <Pressable
              onPress={() => handleCall("video")}
              accessibilityRole="button"
              accessibilityLabel={t("Video call")}
              hitSlop={10}
              style={styles.headerAction}
            >
              <Ionicons name="videocam-outline" size={25} color={theme.accent} />
            </Pressable>
            ) : null}
          </>
        ) : null}
        {!isAssistantChat ? (
          <Pressable
            onPress={handleHeaderMenu}
            accessibilityRole="button"
            accessibilityLabel={t("Chat options")}
            hitSlop={10}
            style={styles.headerAction}
          >
            <Ionicons name="ellipsis-vertical" size={20} color={theme.accent} />
          </Pressable>
        ) : null}
      </View>

      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        // While a call is minimized the whole app is pushed down by the call
        // bar (app/_layout.tsx), and KeyboardAvoidingView measures itself
        // relative to its parent, so it would under-count the overlap by
        // exactly that height and leave the composer under the keyboard.
        keyboardVerticalOffset={Platform.OS === "ios" && callMinimized ? MINIMIZED_BAR_BOTTOM : 0}
      >
        {keyChanged ? (
          <View style={[styles.keyChangedBanner, { backgroundColor: theme.danger }]}>
            <Ionicons name="warning-outline" size={16} color="#FFFFFF" />
            <Text style={styles.keyChangedText}>{t("{title}'s encryption key changed. This can happen after a reinstall — or it can mean someone intercepted this chat.", { title })}</Text>
            <Pressable
              onPress={() => {
                if (conversation?.otherUserId) {
                  router.push({
                    pathname: "/verify-safety-number" as never,
                    params: { peerId: conversation.otherUserId, peerName: title, conversationId: id },
                  });
                }
              }}
              hitSlop={8}
            >
              <Text style={styles.keyChangedAction}>{t("Verify")}</Text>
            </Pressable>
            <Pressable onPress={() => acknowledgeKeyChange(id)} hitSlop={8}>
              <Ionicons name="close" size={18} color="#FFFFFF" />
            </Pressable>
          </View>
        ) : null}

        {loading ? (
          <View style={styles.center}>
            <ActivityIndicator size="large" color={theme.accent} />
          </View>
        ) : webSecretChat ? (
          <View style={[styles.center, { paddingHorizontal: 32, gap: 12 }]}>
            <Ionicons name="lock-closed" size={40} color={theme.accent} />
            <Text style={{ color: theme.text, fontSize: 18, fontWeight: "700", textAlign: "center" }}>{t("This Secret Chat lives on your phone")}</Text>
            <Text style={{ color: theme.textSecondary, fontSize: 15, textAlign: "center", lineHeight: 21, maxWidth: 420 }}>{t("Its keys never leave the phone it was started on, so it can't be opened in a browser. Open Televo on your phone to read and reply.")}</Text>
          </View>
        ) : (
          <View style={styles.flex}>
            {pinnedDateLabel ? (
              <View style={styles.pinnedDateWrap} pointerEvents="none">
                <View style={[styles.dateSeparatorPill, { backgroundColor: theme.surfaceElevated }]}>
                  <Text style={[styles.dateSeparatorText, { color: theme.textSecondary }]}>
                    {pinnedDateLabel}
                  </Text>
                </View>
              </View>
            ) : null}
            <FlatList
            ref={listRef}
            // Rows have no fixed height: get close, then settle on the row.
            onScrollToIndexFailed={({ index, averageItemLength }) => {
              listRef.current?.scrollToOffset({ offset: index * averageItemLength, animated: false });
              setTimeout(() => listRef.current?.scrollToIndex({ index, viewPosition: 0.5, animated: false }), 250);
            }}
            // Newest-first data rendered bottom-up, so new messages appear at
            // the bottom without manual scrolling.
            inverted
            data={rows}
            keyExtractor={(row) => (row.type === "separator" ? `sep-${row.dateKey}` : row.type === "call" ? `call-${row.call.id}` : row.message.id)}
            contentContainerStyle={styles.list}
            onViewableItemsChanged={onViewableItemsChanged}
            viewabilityConfig={viewabilityConfig}
            // The list is inverted, so "end" is the OLDEST message — this is
            // what loads older history instead of hitting a wall at 50.
            onEndReached={() => void loadOlder()}
            onEndReachedThreshold={0.4}
            ListFooterComponent={
              hasMore ? (
                <ActivityIndicator color={theme.accent} style={styles.olderLoader} />
              ) : null
            }
            ListEmptyComponent={
              <View style={[styles.center, styles.emptyInverted]}>
                <Text style={[styles.emptyText, { color: theme.textSecondary }]}>{t("No messages yet. Say hello.")}</Text>
              </View>
            }
            // Virtualization tuning. The defaults render a large window and
            // never release offscreen rows, which on a long history means
            // hundreds of live bubbles — each holding image/video state.
            windowSize={9}
            maxToRenderPerBatch={10}
            initialNumToRender={14}
            updateCellsBatchingPeriod={40}
            removeClippedSubviews
            renderItem={({ item: row, index }) => {
              if (row.type === "separator") {
                return (
                  <View style={styles.dateSeparator} pointerEvents="none">
                    <View style={[styles.dateSeparatorPill, { backgroundColor: theme.surfaceElevated }]}>
                      <Text style={[styles.dateSeparatorText, { color: theme.textSecondary }]}>
                        {row.label}
                      </Text>
                    </View>
                  </View>
                );
              }
              if (row.type === "call") {
                const call = row.call;
                const own = call.callerId === user?.id;
                const { title, detail, failed } = describeCall(call, user?.id);
                const time = new Date(call.startedAt).toLocaleTimeString(dateLocale(), { hour: "2-digit", minute: "2-digit" });
                return (
                  <Pressable
                    onPress={() => (canCall && !call.group ? handleCall(Platform.OS === "web" ? "audio" : call.kind) : undefined)}
                    accessibilityRole="button"
                    accessibilityLabel={`${title}${detail ? `, ${detail}` : ""}, ${time}.${call.group ? "" : " Call back"}`}
                    style={[styles.callRow, own ? styles.callRowOwn : styles.callRowPeer]}
                  >
                    <View style={[styles.callBubble, { backgroundColor: own ? theme.accent : theme.surfaceElevated }]}>
                      <View style={{ flexShrink: 1 }}>
                        <Text style={[styles.callTitle, { color: own ? "#FFFFFF" : theme.text }]}>{title}</Text>
                        <View style={styles.callMeta}>
                          <Ionicons
                            name={own ? "arrow-up" : "arrow-down"}
                            size={13}
                            color={failed ? theme.danger : theme.online}
                            style={{ transform: [{ rotate: "45deg" }] }}
                          />
                          <Text style={[styles.callTime, { color: own ? "rgba(255,255,255,0.8)" : theme.textSecondary }]}>
                            {detail ? `${time}, ${detail}` : time}
                          </Text>
                        </View>
                      </View>
                      <Ionicons name={call.group ? "people-outline" : call.kind === "video" ? "videocam-outline" : "call-outline"} size={24} color={own ? "#FFFFFF" : theme.accent} />
                    </View>
                  </Pressable>
                );
              }
              const item = row.message;
              const repliedTo = item.reply_to_id ? messagesById.get(item.reply_to_id) : null;
              const replyPreview = repliedTo
                ? {
                    senderName: participantNames[repliedTo.sender_id] ?? "Someone",
                    text:
                      // decryptedBody is undefined for a plaintext message (use
                      // body), null when this device couldn't decrypt it — in
                      // that case `body` is still the raw ciphertext envelope,
                      // so it must never be shown as if it were text.
                      repliedTo.decryptedBody !== undefined
                        ? (repliedTo.decryptedBody ?? "🔒 Unable to decrypt")
                        : (repliedTo.body ??
                          (repliedTo.kind === "image"
                            ? "Photo"
                            : repliedTo.kind === "document"
                              ? (repliedTo.document_name ?? "Document")
                              : "Message")),
                  }
                : null;

              const forwardedFrom = item.forwarded_from_sender_id
                ? { senderName: participantNames[item.forwarded_from_sender_id] ?? "Someone" }
                : null;

              // The list is inverted, so rows[index + 1] is the message just
              // above this one. Name the sender on the first message of each
              // run, the way Telegram does, rather than on every bubble.
              const isOwn = item.sender_id === user?.id;
              const above = rows[index + 1];
              const startsRun =
                !above ||
                above.type !== "message" ||
                above.message.kind === "system" ||
                above.message.sender_id !== item.sender_id;
              const senderName =
                conversation?.kind === "group" && !isOwn && item.kind !== "system" && startsRun
                  ? (participantNames[item.sender_id] ?? "Former member")
                  : null;

              return (
                <MessageBubble
                  message={item}
                  isOwn={isOwn}
                  senderName={senderName}
                  onLongPress={item.kind === "system" ? undefined : handleMessageLongPress}
                  replyPreview={replyPreview}
                  forwardedFrom={forwardedFrom}
                  peerLastReadAt={peerLastReadAt}
                  onRetryDecryption={retryDecryption}
                  onRetrySend={retrySend}
                  onOpenMedia={handleOpenMedia}
                  reactions={isEncrypted === false ? summarize(reactionMap.get(item.id), user?.id) : undefined}
                  onReact={isEncrypted === false ? react : undefined}
                />
              );
            }}
            />
          </View>
        )}

        {replyTarget || editTarget ? (
          <View style={[styles.replyBar, { backgroundColor: theme.surfaceElevated, borderTopColor: theme.border }]}>
            <View style={[styles.replyAccent, { backgroundColor: theme.accent }]} />
            <View style={styles.replyTextBlock}>
              <Text style={[styles.replyLabel, { color: theme.accent }]}>
                {editTarget ? t("Editing message") : t("Reply")}
              </Text>
              <Text style={[styles.replyPreview, { color: theme.textSecondary }]} numberOfLines={1}>
                {(() => {
                  const target = editTarget ?? replyTarget;
                  // Same rule as the reply-quote above: never fall through to
                  // the raw ciphertext envelope in `body` for an encrypted
                  // message that failed to decrypt.
                  if (target?.decryptedBody !== undefined) {
                    return target?.decryptedBody ?? "🔒 Unable to decrypt";
                  }
                  return (
                    target?.body ??
                    ((target?.kind === "image" && "Photo") ||
                      (target?.kind === "document" && target?.document_name) ||
                      "Message")
                  );
                })()}
              </Text>
            </View>
            <Pressable
              onPress={() => {
                setReplyTarget(null);
                setEditTarget(null);
                if (editTarget) setDraft("");
              }}
              accessibilityRole="button"
              accessibilityLabel={t("Cancel")}
              hitSlop={10}
            >
              <Ionicons name="close" size={20} color={theme.textSecondary} />
            </Pressable>
          </View>
        ) : null}

        <View
          style={[
            styles.composer,
            { backgroundColor: theme.surface, borderTopColor: theme.border },
          ]}
        >
          {voice.isRecording || voiceSending ? (
            <>
              <Pressable
                onPress={() => void voice.cancel()}
                disabled={voiceSending}
                accessibilityRole="button"
                accessibilityLabel={t("Discard voice message")}
                hitSlop={8}
                style={styles.attach}
              >
                <Ionicons name="trash-outline" size={24} color={theme.danger} />
              </Pressable>
              <View style={[styles.recordingBar, { backgroundColor: theme.surfaceElevated }]}>
                <View style={[styles.recordingDot, { backgroundColor: theme.danger }]} />
                <Text style={[styles.recordingTime, { color: theme.text }]}>
                  {`${Math.floor(voice.durationMs / 60000)}:${String(Math.floor(voice.durationMs / 1000) % 60).padStart(2, "0")}`}
                </Text>
                <View style={[styles.recordingTrack, { backgroundColor: theme.border }]}>
                  <View
                    style={[
                      styles.recordingLevel,
                      { width: `${Math.round(8 + voice.level * 92)}%`, backgroundColor: theme.accent },
                    ]}
                  />
                </View>
              </View>
              <Pressable
                onPress={() => void finishVoice()}
                disabled={voiceSending}
                accessibilityRole="button"
                accessibilityLabel={t("Send voice message")}
                style={({ pressed }) => [styles.send, { backgroundColor: theme.accent, opacity: pressed ? 0.8 : 1 }]}
              >
                {voiceSending ? (
                  <ActivityIndicator color="#FFFFFF" />
                ) : (
                  <Ionicons name="arrow-up" size={20} color="#FFFFFF" />
                )}
              </Pressable>
            </>
          ) : (
            <>
          <Pressable
            onPress={() => setAttachSheetOpen(true)}
            disabled={attaching || composerDisabled}
            accessibilityRole="button"
            accessibilityLabel={t("Attach")}
            accessibilityState={{ disabled: attaching }}
            hitSlop={8}
            style={styles.attach}
          >
            {attaching ? (
              <ActivityIndicator color={theme.accent} />
            ) : (
              <Ionicons name="add-circle-outline" size={26} color={theme.accent} />
            )}
          </Pressable>
          <TextInput
            value={draft}
            editable={!composerDisabled}
            onChangeText={(text) => {
              setDraft(text);
              notifyTyping();
            }}
            placeholder={
              conversation?.otherIsDeleted
                ? t("This account has been deleted")
                : composerDisabled
                  ? t("You blocked this person")
                  : t("Message")
            }
            placeholderTextColor={theme.textSecondary}
            style={[
              styles.input,
              { backgroundColor: theme.surfaceElevated, color: theme.text },
            ]}
            multiline
            accessibilityLabel={t("Message text")}
          />
          {!draft.trim() && !composerDisabled && !isAssistantChat ? (
            <Pressable
              onPress={() => void startVoice()}
              accessibilityRole="button"
              accessibilityLabel={t("Record voice message")}
              style={({ pressed }) => [
                styles.send,
                { backgroundColor: theme.surfaceElevated, opacity: pressed ? 0.8 : 1 },
              ]}
            >
              <Ionicons name="mic-outline" size={22} color={theme.accent} />
            </Pressable>
          ) : (
          <Pressable
            onPress={handleSend}
            disabled={!draft.trim() || sending || composerDisabled}
            accessibilityRole="button"
            accessibilityLabel={t("Send message")}
            accessibilityState={{ disabled: !draft.trim() || sending }}
            style={({ pressed }) => [
              styles.send,
              {
                backgroundColor: draft.trim() ? theme.accent : theme.surfaceElevated,
                opacity: pressed ? 0.8 : 1,
              },
            ]}
          >
            <Ionicons
              name="arrow-up"
              size={20}
              color={draft.trim() ? "#FFFFFF" : theme.textSecondary}
            />
          </Pressable>
          )}
            </>
          )}
        </View>
      </KeyboardAvoidingView>

      {viewerMessageId ? (
        <MediaViewer
          items={mediaItems}
          initialIndex={Math.max(
            0,
            mediaItems.findIndex((m) => m.id === viewerMessageId)
          )}
          conversationId={id ?? ""}
          onClose={() => setViewerMessageId(null)}
        />
      ) : null}

      <ActionSheet
        visible={!!messageSheetTarget}
        onClose={() => setMessageSheetTarget(null)}
        options={messageSheetTarget ? buildMessageSheetOptions(messageSheetTarget) : []}
        header={
          messageSheetTarget && isEncrypted === false && !messageSheetTarget.pending && !messageSheetTarget.failed
            ? (close) => (
                <ReactionPickerRow
                  current={reactionMap.get(messageSheetTarget.id)?.get(user?.id ?? "") ?? null}
                  onPick={(emoji) => {
                    close();
                    void react(messageSheetTarget.id, emoji);
                  }}
                />
              )
            : undefined
        }
      />

      <ActionSheet
        visible={attachSheetOpen}
        onClose={() => setAttachSheetOpen(false)}
        options={[
          {
            key: "photo",
            label: t("Photo or video"),
            icon: "image-outline",
            onPress: () => void handleAttachImage(),
          },
          {
            key: "document",
            label: t("Document"),
            icon: "document-text-outline",
            onPress: () => void handleAttachDocument(),
          },
        ]}
      />

      {searchOpen && id ? (
        <ChatSearch
          conversationId={id}
          onClose={() => setSearchOpen(false)}
          onPick={(messageId) => {
            setSearchOpen(false);
            setJumpTo(messageId);
          }}
        />
      ) : null}

      <ActionSheet
        visible={headerSheetOpen}
        onClose={() => setHeaderSheetOpen(false)}
        title={conversation?.title}
        options={buildHeaderSheetOptions()}
      />

      <ActionSheet
        visible={selfDestructSheetOpen}
        onClose={() => setSelfDestructSheetOpen(false)}
        title={t("Messages you send will disappear for both people after this long")}
        options={buildSelfDestructOptions()}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  callRow: { paddingHorizontal: 12, paddingVertical: 3, flexDirection: "row" },
  callRowOwn: { justifyContent: "flex-end" },
  callRowPeer: { justifyContent: "flex-start" },
  callBubble: { flexDirection: "row", alignItems: "center", gap: 14, borderRadius: 18, paddingHorizontal: 14, paddingVertical: 10, maxWidth: "80%" },
  callTitle: { fontSize: 16, fontWeight: "500" },
  callMeta: { flexDirection: "row", alignItems: "center", gap: 4, marginTop: 2 },
  callTime: { fontSize: 12 },
  container: { flex: 1 },
  flex: { flex: 1 },
  keyChangedBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  keyChangedText: { flex: 1, color: "#FFFFFF", fontSize: 12.5, lineHeight: 16 },
  keyChangedAction: { color: "#FFFFFF", fontWeight: "700", fontSize: 13 },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerIdentity: { flex: 1, flexDirection: "row", alignItems: "center", gap: spacing.sm },
  headerText: { flex: 1 },
  headerTitleRow: { flexDirection: "row", alignItems: "center" },
  headerTitle: { fontSize: 17, fontWeight: "600" },
  lockIcon: { marginRight: 4 },
  headerSubtitle: { fontSize: 12 },
  list: { paddingHorizontal: spacing.md, paddingVertical: spacing.md, gap: 2 },
  center: { flex: 1, alignItems: "center", justifyContent: "center", padding: spacing.xl },
  emptyInverted: { transform: [{ scaleY: -1 }] },
  emptyText: { fontSize: 15 },
  composer: {
    flexDirection: "row",
    alignItems: "flex-end",
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  input: {
    flex: 1,
    minHeight: 40,
    maxHeight: 120,
    borderRadius: radius.lg,
    paddingHorizontal: spacing.lg,
    paddingTop: 10,
    paddingBottom: 10,
    fontSize: 16,
  },
  send: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: "center",
    justifyContent: "center",
  },
  attach: { width: 40, height: 40, alignItems: "center", justifyContent: "center" },
  recordingBar: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    minHeight: 40,
    borderRadius: radius.lg,
    paddingHorizontal: spacing.md,
  },
  recordingDot: { width: 10, height: 10, borderRadius: 5 },
  recordingTime: { fontSize: 15, fontWeight: "600", fontVariant: ["tabular-nums"], minWidth: 42 },
  recordingTrack: { flex: 1, height: 4, borderRadius: 2, overflow: "hidden" },
  recordingLevel: { height: 4, borderRadius: 2 },
  headerAction: { marginLeft: spacing.md },
  replyBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  replyAccent: { width: 3, alignSelf: "stretch", borderRadius: 2 },
  replyTextBlock: { flex: 1 },
  replyLabel: { fontSize: 13, fontWeight: "600" },
  replyPreview: { fontSize: 13 },
  olderLoader: { paddingVertical: spacing.md },
  dateSeparator: {
    alignItems: "center",
    paddingVertical: spacing.sm,
  },
  dateSeparatorPill: {
    paddingHorizontal: spacing.md,
    paddingVertical: 4,
    borderRadius: radius.pill,
  },
  dateSeparatorText: {
    fontSize: 12,
    fontWeight: "600",
  },
  pinnedDateWrap: {
    position: "absolute",
    top: spacing.sm,
    left: 0,
    right: 0,
    alignItems: "center",
    zIndex: 1,
  },
});
