// Group calls (scripts/sql/099-100, server/sfu): who is in the call, the
// invitation ringing on this phone, and this phone's connection to the
// router. A 1:1 call becomes a group call when someone is added: both people
// already in it are members from that moment, and their phones move from the
// 1:1 connection to the router.

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Alert } from "react-native";

import { SfuConnection, groupCallsAvailable, type RemoteParticipant } from "../lib/groupCall/sfu";
import { supabase } from "../lib/supabase";
import { subscribeUserEvents, onUserChannelResync, type GroupCallState } from "../lib/userChannel";
import { useAuth } from "./useAuth";
import { useCallManager } from "./useCallManager";

export const GROUP_CALL_MAX = 5;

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
};

const GroupCallContext = createContext<GroupCallValue | undefined>(undefined);

const db = supabase as unknown as { rpc(fn: string, args: object): Promise<{ data: unknown; error: { message: string } | null }> };

async function rpc<T = unknown>(fn: string, args: object): Promise<T> {
  const { data, error } = await db.rpc(fn, args);
  if (error) throw new Error(error.message);
  return data as T;
}

export function GroupCallProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const userId = user?.id;
  const oneToOne = useCallManager();
  const [call, setCall] = useState<GroupCallState | null>(null);
  const [remotes, setRemotes] = useState<RemoteParticipant[]>([]);
  const [connected, setConnected] = useState(false);
  const [muted, setMuted] = useState(false);
  const [cameraOn, setCameraOn] = useState(false);
  const connectionRef = useRef<SfuConnection | null>(null);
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

  // Connect to the router whenever this phone is "joined" in a live call it
  // has not left; disconnect when that stops being true.
  useEffect(() => {
    if (!call || !userId) return;
    const joined = me?.status === "joined" && !call.ended_at && !leftRef.current.has(call.id);
    if (!joined) {
      if (connectionRef.current) disconnect("left");
      return;
    }
    if (connectionRef.current) return;

    // Our 1:1 call just became this group call: drop the 1:1 connection.
    if (call.origin_call_id && oneToOne.state.phase !== "idle" && oneToOne.state.phase !== "ended") {
      void oneToOne.hangup();
    }
    const video = call.kind === "video";
    setCameraOn(video);
    setMuted(false);
    void (async () => {
      const { data } = await supabase.auth.getSession();
      const token = data.session?.access_token;
      if (!token) return;
      const connection = new SfuConnection(call.id, token, video, {
        onParticipants: (list) => setRemotes(list),
        onConnected: () => setConnected(true),
        onClosed: (reason) => {
          if (connectionRef.current === connection) {
            connectionRef.current = null;
            setConnected(false);
            setRemotes([]);
            if (reason !== "left" && reason !== "the call ended") {
              Alert.alert("Group call", "Lost the connection to the call.");
            }
          }
        },
      });
      connectionRef.current = connection;
      setTick((t) => t + 1);
      try {
        await connection.start();
        setTick((t) => t + 1);
      } catch (error) {
        if (connectionRef.current === connection) disconnect("failed");
        Alert.alert("Group call", error instanceof Error ? error.message : "Could not join the call.");
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [call?.id, call?.ended_at, me?.status, userId]);

  // The call ended for everyone: forget it.
  useEffect(() => {
    if (call?.ended_at) {
      disconnect("the call ended");
      const t = setTimeout(() => setCall((c) => (c?.ended_at ? null : c)), 1500);
      return () => clearTimeout(t);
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
    if (!callIdRef.current) return;
    leftRef.current.delete(callIdRef.current);
    await rpc("join_group_call", { p_group: callIdRef.current });
  }, []);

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
      return !m;
    });
  }, []);

  const toggleCamera = useCallback(() => {
    setCameraOn((on) => {
      connectionRef.current?.setCameraOn(!on);
      return !on;
    });
  }, []);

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
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [available, phase, call, remotes, muted, cameraOn, userId, connected]
  );

  return <GroupCallContext.Provider value={value}>{children}</GroupCallContext.Provider>;
}

export function useGroupCall(): GroupCallValue {
  const v = useContext(GroupCallContext);
  if (!v) throw new Error("useGroupCall must be used inside GroupCallProvider");
  return v;
}
