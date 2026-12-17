// A group call with no server in the middle: every phone holds a direct
// connection to every other phone, the same kind the 1:1 call uses (relayed
// through TURN only when a direct path is impossible). It costs nothing to
// run, and each pair of phones is encrypted end to end by DTLS-SRTP. The price
// is bandwidth: a phone sends its audio and video once per other person, so
// this is meant for small calls (MESH_MAX people).
//
// Signalling (offers, answers, ICE) goes over the private Realtime channel
// groupcall:<id>, which only joined members of the call can read or write
// (scripts/sql/099). Of two phones, the one with the smaller user id makes the
// offer, so both never offer at once.
//
// Same surface as SfuConnection (sfu.ts), so the call screen doesn't care
// which one it is talking to.

import type { RealtimeChannel } from "@supabase/supabase-js";
import { Platform } from "react-native";
import { configureForVoiceCall } from "expo-speaker-toggle";
import type { MediaStream, MediaStreamTrack, RTCPeerConnection } from "react-native-webrtc";

import { getIceServers } from "../iceServers";
import { supabase } from "../supabase";
import { getWebRtc } from "../webrtcModule";
import type { RemoteParticipant, SfuEvents } from "./sfu";

/** Most people in one call without a router: n people means n-1 uploads each. */
export const MESH_MAX = 4;

type Signal =
  | { t: "hello" | "here" | "bye"; from: string; to?: string }
  | { t: "offer" | "answer"; from: string; to: string; sdp: string }
  | { t: "ice"; from: string; to: string; cand: Record<string, unknown> };

type Peer = {
  pc: RTCPeerConnection;
  stream: MediaStream | null;
  pendingIce: Record<string, unknown>[];
  remoteSet: boolean;
  offered: boolean;
  restarts: number;
};

type Listener = (type: string, fn: (e: unknown) => void) => void;
const listen = (pc: RTCPeerConnection, type: string, fn: (e: unknown) => void) =>
  (pc as unknown as { addEventListener: Listener }).addEventListener(type, fn);

// removeChannel is asynchronous and the same topic can't be rejoined until it
// is done (see userChannel.ts), so a quick leave and rejoin waits for it.
let removal: Promise<unknown> = Promise.resolve();

export class MeshConnection {
  private channel: RealtimeChannel | null = null;
  private local: MediaStream | null = null;
  private peers = new Map<string, Peer>();
  private iceServers: { urls: string | string[]; username?: string; credential?: string }[] = [];
  private closed = false;
  /** Resolves a still-pending subscribe quietly when the call is left while connecting. */
  private abortSubscribe: (() => void) | null = null;
  private subscribedOnce = false;
  /** Signals from one person are handled one at a time, in order. */
  private queues = new Map<string, Promise<void>>();
  private recoveries = new Map<string, number>();
  private downTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private groupId: string,
    private me: string,
    private video: boolean,
    private events: SfuEvents
  ) {}

  get localStream(): MediaStream | null {
    return this.local;
  }

  async start(): Promise<void> {
    const webrtc = getWebRtc();
    if (!webrtc) throw new Error("Group calls are not available in this build.");

    // One capture for the whole call. Video is kept modest: it is sent once
    // to each other person.
    this.local = (await webrtc.mediaDevices.getUserMedia({
      audio: true,
      video: this.video
        ? { facingMode: "user", width: { ideal: 480, max: 640 }, height: { ideal: 270, max: 360 }, frameRate: { ideal: 18, max: 20 } }
        : false,
    })) as MediaStream;
    if (Platform.OS === "android") configureForVoiceCall();
    if (this.closed) return this.release();

    this.iceServers = (await getIceServers()).servers as typeof this.iceServers;
    if (this.closed) return this.release();

    await removal;
    const channel = supabase.channel(`groupcall:${this.groupId}`, {
      config: { private: true, broadcast: { self: false } },
    });
    this.channel = channel;
    channel.on("broadcast", { event: "sig" }, (message) => void this.onSignal(message.payload as Signal));
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Could not reach the call.")), 12000);
      this.abortSubscribe = () => {
        clearTimeout(timer);
        resolve();
      };
      channel.subscribe((status) => {
        if (status === "SUBSCRIBED") {
          clearTimeout(timer);
          if (this.subscribedOnce) this.onResubscribed();
          this.subscribedOnce = true;
          resolve();
        } else if (this.subscribedOnce) {
          // Dropped mid-call: the client rejoins by itself, and the pairs that
          // are not connected are repaired once it is back (onResubscribed).
          return;
        } else if (this.closed && status === "CLOSED") {
          clearTimeout(timer);
          resolve();
        } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
          clearTimeout(timer);
          reject(new Error("Could not reach the call."));
        }
      });
    });
    this.abortSubscribe = null;
    if (this.closed) return;

    // In the call; others appear as they come in.
    this.events.onConnected();
    this.send({ t: "hello", from: this.me });
  }

  private send(signal: Signal) {
    const channel = this.channel;
    if (!channel) return;
    const message = { type: "broadcast" as const, event: "sig", payload: signal };
    void channel
      .send(message)
      .then((result) => {
        if (result === "ok" || this.closed) return;
        // Dropped on the way (the connection was reconnecting): once more.
        setTimeout(() => {
          if (!this.closed && this.channel === channel) void channel.send(message).catch(() => undefined);
        }, 600);
      })
      .catch(() => undefined);
  }

  /** The signalling channel came back after a drop: repair every pair that is not connected. */
  private onResubscribed() {
    for (const [userId, peer] of this.peers) {
      const state = (peer.pc as unknown as { connectionState: string }).connectionState;
      if (state !== "connected") this.recover(userId, peer);
    }
  }

  private onSignal(s: Signal): Promise<void> {
    if (this.closed || !s || s.from === this.me) return Promise.resolve();
    if ("to" in s && s.to && s.to !== this.me) return Promise.resolve();
    const previous = this.queues.get(s.from) ?? Promise.resolve();
    const next = previous.then(() => this.handle(s));
    this.queues.set(s.from, next);
    return next;
  }

  private async handle(s: Signal) {
    if (this.closed) return;
    try {
      switch (s.t) {
        case "hello": {
          // Keep a connection that is still being set up (two people joining at
          // the same moment); replace one that is up, down or closed, because
          // the other person has started over.
          const existing = this.peers.get(s.from);
          const state = existing ? (existing.pc as unknown as { connectionState: string }).connectionState : "";
          const negotiating = !!existing && (state === "new" || state === "connecting");
          const peer = negotiating && existing ? existing : this.freshPeer(s.from);
          this.send({ t: "here", from: this.me, to: s.from });
          if (this.me < s.from && !peer.offered) await this.offer(s.from);
          break;
        }
        case "here": {
          const peer = this.peers.get(s.from) ?? this.freshPeer(s.from);
          if (this.me < s.from && !peer.offered) await this.offer(s.from);
          break;
        }
        case "offer": {
          let peer = this.peers.get(s.from);
          const state = peer ? (peer.pc as unknown as { connectionState: string }).connectionState : "";
          if (!peer || (peer.remoteSet && (state === "failed" || state === "closed"))) peer = this.freshPeer(s.from);
          const webrtc = getWebRtc();
          if (!webrtc) return;
          await peer.pc.setRemoteDescription(new webrtc.RTCSessionDescription({ type: "offer", sdp: s.sdp }));
          peer.remoteSet = true;
          await this.flushIce(peer);
          const answer = await peer.pc.createAnswer();
          await peer.pc.setLocalDescription(answer);
          this.send({ t: "answer", from: this.me, to: s.from, sdp: answer.sdp ?? "" });
          break;
        }
        case "answer": {
          const peer = this.peers.get(s.from);
          const webrtc = getWebRtc();
          if (!peer || !webrtc) return;
          await peer.pc.setRemoteDescription(new webrtc.RTCSessionDescription({ type: "answer", sdp: s.sdp }));
          peer.remoteSet = true;
          await this.flushIce(peer);
          break;
        }
        case "ice": {
          const peer = this.peers.get(s.from);
          if (!peer) return;
          if (peer.remoteSet) await this.addIce(peer, s.cand);
          else peer.pendingIce.push(s.cand);
          break;
        }
        case "bye":
          this.removePeer(s.from);
          break;
      }
    } catch {
      // A bad or late message from one person must not end the call.
    }
  }

  private async addIce(peer: Peer, cand: Record<string, unknown>) {
    const webrtc = getWebRtc();
    if (!webrtc) return;
    try {
      await peer.pc.addIceCandidate(new webrtc.RTCIceCandidate(cand as never));
    } catch {
      // a candidate that no longer fits is harmless
    }
  }

  private async flushIce(peer: Peer) {
    const queued = peer.pendingIce.splice(0);
    for (const cand of queued) await this.addIce(peer, cand);
  }

  /** A new connection to `userId`, replacing a stale one. */
  private freshPeer(userId: string): Peer {
    const webrtc = getWebRtc();
    if (!webrtc || !this.local) throw new Error("not ready");
    const old = this.peers.get(userId);
    if (old) this.dropPeer(old);

    const pc = new webrtc.RTCPeerConnection({
      iceServers: this.iceServers,
      bundlePolicy: "max-bundle",
    } as never) as RTCPeerConnection;
    const peer: Peer = { pc, stream: null, pendingIce: [], remoteSet: false, offered: false, restarts: 0 };
    this.peers.set(userId, peer);
    for (const track of this.local.getTracks()) pc.addTrack(track as MediaStreamTrack, this.local);

    listen(pc, "icecandidate", (event) => {
      const c = (event as { candidate?: { toJSON?: () => Record<string, unknown> } }).candidate;
      if (!c || this.peers.get(userId) !== peer) return;
      this.send({ t: "ice", from: this.me, to: userId, cand: c.toJSON ? c.toJSON() : (c as Record<string, unknown>) });
    });
    listen(pc, "track", (event) => {
      const stream = (event as { streams: MediaStream[] }).streams[0];
      if (!stream) return;
      peer.stream = stream;
      this.publish();
    });
    listen(pc, "connectionstatechange", () => {
      if (this.peers.get(userId) !== peer) return;
      const state = (pc as unknown as { connectionState: string }).connectionState;
      const timer = this.downTimers.get(userId);
      if (timer) {
        clearTimeout(timer);
        this.downTimers.delete(userId);
      }
      if (state === "connected") {
        peer.restarts = 0;
        this.recoveries.set(userId, 0);
      } else if (state === "disconnected") {
        // Often a blip (Wi-Fi to mobile data): wait a moment before acting.
        this.downTimers.set(
          userId,
          setTimeout(() => {
            this.downTimers.delete(userId);
            if (this.peers.get(userId) === peer) this.recover(userId, peer);
          }, 6000)
        );
      } else if (state === "failed") {
        this.recover(userId, peer);
      }
    });
    return peer;
  }

  /** Brings a pair back after the connection dropped. The smaller id offers
   * again (a restart first, then a whole new connection); the other asks it to.
   * A pair that cannot be repaired after a few tries is let go. */
  private recover(userId: string, peer: Peer) {
    if (this.closed || this.peers.get(userId) !== peer) return;
    const tries = (this.recoveries.get(userId) ?? 0) + 1;
    this.recoveries.set(userId, tries);
    if (tries > 4) {
      this.removePeer(userId);
      return;
    }
    if (this.me < userId) {
      if (peer.restarts < 2) {
        peer.restarts++;
        void this.offer(userId, true);
      } else {
        this.freshPeer(userId);
        void this.offer(userId);
      }
    } else {
      this.send({ t: "hello", from: this.me, to: userId });
    }
  }

  private async offer(userId: string, iceRestart = false) {
    const peer = this.peers.get(userId);
    if (!peer || this.closed) return;
    peer.offered = true;
    const offer = await peer.pc.createOffer(iceRestart ? ({ iceRestart: true } as never) : {});
    await peer.pc.setLocalDescription(offer);
    this.send({ t: "offer", from: this.me, to: userId, sdp: offer.sdp ?? "" });
  }

  private dropPeer(peer: Peer) {
    try {
      (peer.pc as unknown as { close(): void }).close();
    } catch {
      // already closed
    }
  }

  private removePeer(userId: string) {
    const peer = this.peers.get(userId);
    if (!peer) return;
    this.peers.delete(userId);
    const timer = this.downTimers.get(userId);
    if (timer) clearTimeout(timer);
    this.downTimers.delete(userId);
    this.dropPeer(peer);
    this.publish();
  }

  private publish() {
    const list: RemoteParticipant[] = [];
    for (const [userId, peer] of this.peers) {
      const stream = peer.stream;
      const hasVideo =
        !!stream && stream.getVideoTracks().some((t) => (t as unknown as { readyState?: string }).readyState !== "ended");
      list.push({ userId, stream, hasVideo });
    }
    this.events.onParticipants(list);
  }

  setMuted(muted: boolean) {
    this.local?.getAudioTracks().forEach((t) => ((t as unknown as { enabled: boolean }).enabled = !muted));
  }

  setCameraOn(on: boolean) {
    this.local?.getVideoTracks().forEach((t) => ((t as unknown as { enabled: boolean }).enabled = on));
  }

  private release() {
    this.local?.getTracks().forEach((t) => (t as unknown as { stop(): void }).stop());
    this.local = null;
  }

  close(reason = "left") {
    if (this.closed) return;
    this.closed = true;
    this.abortSubscribe?.();
    for (const timer of this.downTimers.values()) clearTimeout(timer);
    this.downTimers.clear();
    const channel = this.channel;
    this.channel = null;
    if (channel) {
      const left = (async () => {
        try {
          await channel.send({ type: "broadcast", event: "sig", payload: { t: "bye", from: this.me } satisfies Signal });
        } catch {
          // already gone
        }
        await supabase.removeChannel(channel).catch(() => undefined);
      })();
      removal = Promise.all([removal, left]);
    }
    for (const peer of this.peers.values()) this.dropPeer(peer);
    this.peers.clear();
    this.release();
    this.events.onClosed(reason);
  }
}
