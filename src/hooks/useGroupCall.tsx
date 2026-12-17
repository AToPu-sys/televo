// Group calls (scripts/sql/099-100, server/sfu): who is in the call, the
// invitation ringing on this phone, and this phone's connection to the
// router. A 1:1 call becomes a group call when someone is added: both people
// already in it are members from that moment, and their phones move from the
// 1:1 connection to the router.

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Alert, AppState, Platform } from "react-native";
import {
  consumeAnsweredGroupCall,
  consumePendingGroupCall,
  endCallKitCall,
  onCallKitAnswerGroupCall,
  onCallKitEndGroupCall,
  onCallKitMuteChanged,
  onCallKitProviderReset,
  reportIncomingCallAnswered,
  reportIncomingGroupCall,
  reportMuteState,
  reportOutgoingGroupCall,
} from "expo-callkit";

import { MESH_MAX, MeshConnection } from "../lib/groupCall/mesh";
import { SFU_URL, SfuConnection, groupCallsAvailable, type RemoteParticipant, type SfuEvents } from "../lib/groupCall/sfu";
import { supabase } from "../lib/supabase";
import { subscribeUserEvents, onUserChannelResync, type GroupCallState } from "../lib/userChannel";
import { resetAudioRoute, setSpeakerphoneOn } from "expo-speaker-toggle";
import { useAuth } from "./useAuth";
import { useCallManager } from "./useCallManager";
import { t, useLanguage } from "../lib/i18n";

export const GROUP_CALL_MAX = SFU_URL ? 5 : MESH_MAX;

export type GroupCallPhase = "idle" | "incoming" | "connecting" | "active";

type GroupCallValue = {
  available: boolean;
  phase: GroupCallPhase;
  call: GroupCallState | null;
  remotes: RemoteParticipant[];
  localStream: SfuConnection["localStream"];
  muted: boolean;
  cameraOn: boolean;
  isCreator: boolean;
  /** Turn the ongoing 1:1 call into a group call by adding someone. */
  addToOneToOne: (callId: string, userId: string) => Promise<void>;
  add: (userId: string) => Promise<void>;
  startInGroup: (conversationId: string, video: boolean) => Promise<void>;
  accept: () => Promise<void>;
  decline: () => Promise<void>;
  leave: () => Promise<void>;
  endForEveryone: () => Promise<void>;
  toggleMute: () => void;
  toggleCamera: () => void;
  /** Sound through the loudspeaker (on by default in a group call) or the earpiece. */
  speakerOn: boolean;
  toggleSpeaker: () => void;
};

const GroupCallContext = createContext<GroupCallValue | undefined>(undefined);

const db = supabase as unknown as { rpc(fn: string, args: object): Promise<{ data: unknown; error: { message: string } | null }> };

async function rpc<T = unknown>(fn: string, args: object): Promise<T> {
  const { data, error } = await db.rpc(fn, args);
  if (error) throw new Error(error.message);
  return data as T;
}

/** An invitation rings for a minute (group_call_expire_ringing in 099). */
const RING_MS = 60_000;

/** What the system call screen shows: the people already in the call. */
async function callTitle(state: GroupCallState, me: string): Promise<string> {
  const ids = state.members.filter((m) => m.user_id !== me && m.status === "joined").map((m) => m.user_id);
  if (ids.length === 0) return t("Group call");
  const { data } = await supabase.from("profiles").select("id, display_name").in("id", ids.slice(0, 3));
  const names = ((data ?? []) as { display_name: string }[]).map((p) => p.display_name.split(" ")[0]).filter(Boolean);
  if (names.length === 0) return t("Group call");
  const more = ids.length - names.length;
  return more > 0 ? `${names.join(", ")} +${more}` : names.join(", ");
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function GroupCallProvider({ children }: { children: ReactNode }) {
  useLanguage();
  const { user } = useAuth();
  const userId = user?.id;
  const oneToOne = useCallManager();
  const [call, setCall] = useState<GroupCallState | null>(null);
  const [remotes, setRemotes] = useState<RemoteParticipant[]>([]);
  const [connected, setConnected] = useState(false);
  const [muted, setMuted] = useState(false);
  const [cameraOn, setCameraOn] = useState(false);
  const connectionRef = useRef<SfuConnection | MeshConnection | null>(null);
  /** The call a connection is being opened for (the hand-off can take a moment). */
  const startingRef = useRef<string | null>(null);
  const [, setTick] = useState(0);
  /** Calls this phone left: a later event must not pull it back in. */
  const leftRef = useRef(new Set<string>());
  const available = groupCallsAvailable();

  const me = call?.members.find((m) => m.user_id === userId) ?? null;
  const phase: GroupCallPhase = !call || call.ended_at
    ? "idle"
    : me?.status === "ringing"
      ? "incoming"
      : me?.status === "joined"
        ? connected ? "active" : "connecting"
        : "idle";

  const disconnect = useCallback((reason?: string) => {
    const c = connectionRef.current;
    connectionRef.current = null;
    c?.close(reason);
    setConnected(false);
    setRemotes([]);
  }, []);

  // Sound route. A group call is held out in the open, not at the ear, so it
  // starts on the loudspeaker; before this the phone stayed on the earpiece,
  // which at arm's length sounds like no audio at all. The system and the
  // microphone reset the route a few times while a call starts, so it is set
  // again shortly after the call connects.
  const [speakerOn, setSpeakerOn] = useState(true);
  const speakerRef = useRef(true);
  speakerRef.current = speakerOn;
  useEffect(() => {
    if (!connected) return;
    setSpeakerphoneOn(speakerRef.current);
    // Automatic requests only: while the system call screen owns the audio
    // session the native side acts on one only if the sound is still on the
    // earpiece, so this cannot rebuild a route that is already right.
    const timer = setTimeout(() => setSpeakerphoneOn(speakerRef.current), 2000);
    return () => clearTimeout(timer);
  }, [connected]);
  // Reset the route only when a group call has just ended, and never while a
  // 1:1 call is using it.
  const previousPhaseRef = useRef(phase);
  useEffect(() => {
    const was = previousPhaseRef.current;
    previousPhaseRef.current = phase;
    if (phase !== "idle" || was === "idle") return;
    setSpeakerOn(true);
    const oneToOnePhase = oneToOnePhaseRef.current;
    if (oneToOnePhase === "idle" || oneToOnePhase === "ended") resetAudioRoute();
  }, [phase]);
  const toggleSpeaker = useCallback(() => {
    const next = !speakerRef.current;
    speakerRef.current = next;
    setSpeakerphoneOn(next, true);
    setSpeakerOn(next);
  }, []);

  // Every change arrives as the whole state of the call.
  useEffect(() => {
    if (!userId || !available) return;
    const offEvents = subscribeUserEvents(userId, (event) => {
      if (event.type !== "group_call") return;
      const state = event.state;
      setCall((current) => {
        // A new invitation does not replace a call this phone is in.
        if (current && current.id !== state.id && !current.ended_at) {
          const inCurrent = current.members.some((m) => m.user_id === userId && m.status === "joined");
          if (inCurrent) {
            const invited = state.members.find((m) => m.user_id === userId)?.status === "ringing";
            if (invited) void rpc("decline_group_call", { p_group: state.id }).catch(() => {});
            return current;
          }
        }
        return state;
      });
    });
    const offResync = onUserChannelResync(userId, () => {
      const id = connectionRef.current ? callIdRef.current : null;
      if (id) void rpc<GroupCallState | null>("my_group_call_state", { p_group: id }).then((s) => s && setCall(s)).catch(() => {});
    });
    return () => {
      offEvents();
      offResync();
    };
  }, [userId, available]);

  const callIdRef = useRef<string | null>(null);
  callIdRef.current = call?.id ?? null;
  const phaseRef = useRef<GroupCallPhase>("idle");
  phaseRef.current = phase;
  const oneToOnePhaseRef = useRef(oneToOne.state.phase);
  oneToOnePhaseRef.current = oneToOne.state.phase;
  /** The group call the system call screen (CallKit) knows about, if any. */
  const callKitRef = useRef<{ id: string; answered: boolean } | null>(null);
  const ios = Platform.OS === "ios";

  // Connect to the router whenever this phone is "joined" in a live call it
  // has not left; disconnect when that stops being true.
  useEffect(() => {
    if (!call || !userId) return;
    const joined = me?.status === "joined" && !call.ended_at && !leftRef.current.has(call.id);
    if (!joined) {
      if (connectionRef.current) disconnect("left");
      return;
    }
    if (connectionRef.current || startingRef.current === call.id) return;
    startingRef.current = call.id;

    const handOff = !!call.origin_call_id && oneToOne.state.phase !== "idle" && oneToOne.state.phase !== "ended";
    const video = call.kind === "video";
    setCameraOn(video);
    setMuted(false);
    const state = call;
    const myId = userId;
    void (async () => {
      // Our 1:1 call just became this group call: end it first. Its system
      // call ends with it, and iOS lets go of the audio session; the group
      // call is reported to the system only after that, so the microphone is
      // opened inside the group call's own session rather than one being
      // torn down.
      if (handOff) {
        void oneToOne.hangup();
        for (let i = 0; i < 30 && oneToOnePhaseRef.current !== "idle" && oneToOnePhaseRef.current !== "ended"; i++) {
          await sleep(100);
        }
      }
      if (ios && callKitRef.current?.id !== state.id) {
        callKitRef.current = { id: state.id, answered: true };
        reportOutgoingGroupCall(state.id, await callTitle(state, myId));
        await sleep(300);
      }
      const { data } = await supabase.auth.getSession();
      const token = data.session?.access_token;
      if (startingRef.current === state.id) startingRef.current = null;
      // Left (or the call ended) while the hand-off was under way.
      if (!token || leftRef.current.has(state.id) || callIdRef.current !== state.id || connectionRef.current) return;
      // Through the router when one is configured, otherwise phone to phone.
      let connection: SfuConnection | MeshConnection;
      const events: SfuEvents = {
        onParticipants: (list) => setRemotes(list),
        onConnected: () => setConnected(true),
        onClosed: (reason) => {
          if (connectionRef.current === connection) {
            connectionRef.current = null;
            setConnected(false);
            setRemotes([]);
            if (reason !== "left" && reason !== "the call ended") {
              Alert.alert(t("Group call"), t("Lost the connection to the call."));
            }
          }
        },
      };
      connection = SFU_URL ? new SfuConnection(call.id, token, video, events) : new MeshConnection(call.id, userId, video, events);
      connectionRef.current = connection;
      setTick((n) => n + 1);
      try {
        await connection.start();
        setTick((n) => n + 1);
      } catch (error) {
        // Only if this connection is still the live one: leaving while it was
        // still connecting has already closed it, and needs no error.
        if (connectionRef.current === connection) {
          disconnect("failed");
          Alert.alert(t("Group call"), error instanceof Error ? error.message : t("Could not join the call."));
        }
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [call?.id, call?.ended_at, me?.status, userId]);

  // The call ended for everyone: forget it.
  useEffect(() => {
    if (call?.ended_at) {
      disconnect("the call ended");
      const timer = setTimeout(() => setCall((c) => (c?.ended_at ? null : c)), 1500);
      return () => clearTimeout(timer);
    }
  }, [call?.ended_at, disconnect]);

  const addToOneToOne = useCallback(async (callId: string, target: string) => {
    const groupId = await rpc<string>("add_to_call", { p_user: target, p_call: callId });
    const state = await rpc<GroupCallState | null>("my_group_call_state", { p_group: groupId });
    if (state) setCall(state);
  }, []);

  const add = useCallback(async (target: string) => {
    if (!callIdRef.current) return;
    await rpc("add_to_call", { p_user: target, p_group: callIdRef.current });
  }, []);

  const startInGroup = useCallback(async (conversationId: string, video: boolean) => {
    const groupId = await rpc<string>("start_group_call", { p_conversation: conversationId, p_kind: video ? "video" : "audio" });
    const state = await rpc<GroupCallState | null>("my_group_call_state", { p_group: groupId });
    if (state) {
      leftRef.current.delete(state.id);
      setCall(state);
    }
  }, []);

  const accept = useCallback(async () => {
    const id = callIdRef.current;
    if (!id) return;
    leftRef.current.delete(id);
    if (ios && callKitRef.current?.id === id && !callKitRef.current.answered) {
      callKitRef.current.answered = true;
      reportIncomingCallAnswered(id);
    }
    try {
      await rpc("join_group_call", { p_group: id });
    } catch (error) {
      setCall(null);
      Alert.alert(t("Group call"), error instanceof Error ? error.message : t("Could not join the call."));
    }
  }, [ios]);

  const decline = useCallback(async () => {
    const id = callIdRef.current;
    if (!id) return;
    setCall(null);
    await rpc("decline_group_call", { p_group: id }).catch(() => {});
  }, []);

  const leave = useCallback(async () => {
    const id = callIdRef.current;
    if (!id) return;
    leftRef.current.add(id);
    disconnect("left");
    setCall(null);
    await rpc("leave_group_call", { p_group: id }).catch(() => {});
  }, [disconnect]);

  const endForEveryone = useCallback(async () => {
    const id = callIdRef.current;
    if (!id) return;
    leftRef.current.add(id);
    disconnect("left");
    setCall(null);
    await rpc("end_group_call", { p_group: id }).catch(() => {});
  }, [disconnect]);

  const toggleMute = useCallback(() => {
    setMuted((m) => {
      connectionRef.current?.setMuted(!m);
      const id = callIdRef.current;
      if (ios && id && callKitRef.current?.id === id) reportMuteState(id, !m);
      return !m;
    });
  }, [ios]);

  const toggleCamera = useCallback(() => {
    setCameraOn((on) => {
      connectionRef.current?.setCameraOn(!on);
      return !on;
    });
  }, []);

  // ---- The system call screen (iOS CallKit) ----

  // An invitation that reached the app over Realtime rings on the system
  // screen as well (lock screen, another app open). A VoIP push for the same
  // call reports the same id, so whichever comes second is refused.
  useEffect(() => {
    if (!ios || phase !== "incoming" || !call || !userId) return;
    if (callKitRef.current?.id === call.id) return;
    callKitRef.current = { id: call.id, answered: false };
    const state = call;
    void callTitle(state, userId).then((title) => reportIncomingGroupCall(state.id, title, state.kind === "video"));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ios, phase, call?.id, userId]);

  // Nobody answered within the minute: stop ringing here too.
  useEffect(() => {
    if (phase !== "incoming" || !call) return;
    const me = call.members.find((m) => m.user_id === userId);
    const left = RING_MS - (Date.now() - new Date(me?.invited_at ?? Date.now()).getTime());
    const id = call.id;
    const timer = setTimeout(() => {
      if (callIdRef.current === id && phaseRef.current === "incoming") setCall(null);
    }, Math.max(0, left));
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, call?.id]);

  // Whenever this phone is no longer ringing or in the call, the system
  // call ends too: declined, left, ended for everyone, or the invitation ran out.
  useEffect(() => {
    if (phase !== "idle") return;
    const reported = callKitRef.current;
    if (!reported) return;
    callKitRef.current = null;
    endCallKitCall(reported.id, reported.answered ? "hangup" : "missed");
  }, [phase]);

  /** A group call the system screen knows about, opened before or after JS
   * was listening: load its state, answer it if the person already did. */
  const resumeFromCallKit = useCallback(
    async (id: string, answered: boolean) => {
      if (!userId) return;
      const state = await rpc<GroupCallState | null>("my_group_call_state", { p_group: id }).catch(() => null);
      const mine = state?.members.find((m) => m.user_id === userId)?.status;
      if (!state || state.ended_at || (mine !== "ringing" && mine !== "joined")) {
        endCallKitCall(id, "missed");
        if (callKitRef.current?.id === id) callKitRef.current = null;
        return;
      }
      callKitRef.current = { id, answered: answered || callKitRef.current?.answered === true };
      leftRef.current.delete(id);
      setCall(state);
      if (answered && mine === "ringing") {
        await rpc("join_group_call", { p_group: id }).catch(() => {
          endCallKitCall(id, "failed");
          setCall(null);
        });
      }
    },
    [userId]
  );

  // Launched or woken by a VoIP push, or answered on the lock screen while
  // JS was not running: the native side left a record.
  useEffect(() => {
    if (!ios || !userId || !available) return;
    const check = () => {
      const pending = consumePendingGroupCall();
      const answered = consumeAnsweredGroupCall();
      const id = answered ?? pending;
      if (id) void resumeFromCallKit(id, !!answered);
    };
    check();
    const sub = AppState.addEventListener("change", (s) => s === "active" && check());
    return () => sub.remove();
  }, [ios, userId, available, resumeFromCallKit]);

  // Answer / hang up / mute on the system screen.
  useEffect(() => {
    if (!ios) return;
    const answerSub = onCallKitAnswerGroupCall(({ uuid }) => {
      consumeAnsweredGroupCall();
      if (callIdRef.current === uuid && phaseRef.current === "incoming") {
        callKitRef.current = { id: uuid, answered: true };
        leftRef.current.delete(uuid);
        void rpc("join_group_call", { p_group: uuid }).catch(() => setCall(null));
      } else {
        void resumeFromCallKit(uuid, true);
      }
    });
    const endSub = onCallKitEndGroupCall(({ uuid }) => {
      if (callKitRef.current?.id === uuid) callKitRef.current = null;
      if (callIdRef.current !== uuid) {
        void rpc("decline_group_call", { p_group: uuid }).catch(() => {});
        return;
      }
      if (phaseRef.current === "incoming") void decline();
      else void leave();
    });
    const muteSub = onCallKitMuteChanged(({ uuid, muted: next }) => {
      if (callIdRef.current !== uuid) return;
      connectionRef.current?.setMuted(next);
      setMuted(next);
    });
    const resetSub = onCallKitProviderReset(() => {
      callKitRef.current = null;
      if (phaseRef.current === "active" || phaseRef.current === "connecting") void leave();
    });
    return () => {
      answerSub.remove();
      endSub.remove();
      muteSub.remove();
      resetSub.remove();
    };
  }, [ios, decline, leave, resumeFromCallKit]);

  const value = useMemo<GroupCallValue>(
    () => ({
      available,
      phase,
      call,
      remotes,
      localStream: connectionRef.current?.localStream ?? null,
      muted,
      cameraOn,
      isCreator: !!call && call.created_by === userId,
      addToOneToOne,
      add,
      startInGroup,
      accept,
      decline,
      leave,
      endForEveryone,
      toggleMute,
      toggleCamera,
      speakerOn,
      toggleSpeaker,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [available, phase, call, remotes, muted, cameraOn, userId, connected, speakerOn]
  );

  return <GroupCallContext.Provider value={value}>{children}</GroupCallContext.Provider>;
}

export function useGroupCall(): GroupCallValue {
  const v = useContext(GroupCallContext);
  if (!v) throw new Error("useGroupCall must be used inside GroupCallProvider");
  return v;
}
