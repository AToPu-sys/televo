// One phone's connection to the group-call router (server/sfu): a single
// RTCPeerConnection carrying this phone's microphone (and camera) up, and
// every other participant's audio and video down. The router renegotiates
// over the WebSocket whenever someone's tracks appear or go; each stream's id
// is the sender's router client id, and "participant" messages say which
// Televo user that is.

import type { MediaStream, MediaStreamTrack, RTCPeerConnection } from "react-native-webrtc";
import { Platform } from "react-native";
import { configureForVoiceCall } from "expo-speaker-toggle";

import { getWebRtc } from "../webrtcModule";

/** Group-call router address, e.g. wss://sfu.gettelevo.space. Without one,
 * group calls go phone to phone. */
export const SFU_URL: string | null = process.env.EXPO_PUBLIC_SFU_URL || null;
/** Group calls work in every build with WebRTC: through the router when one
 * is configured, otherwise phone to phone (mesh.ts, for small calls). */
export const groupCallsAvailable = (): boolean => !!getWebRtc();

export type RemoteParticipant = { userId: string; stream: MediaStream | null; hasVideo: boolean };

export type SfuEvents = {
  onParticipants(list: RemoteParticipant[]): void;
  onConnected(): void;
  onClosed(reason: string): void;
};

export class SfuConnection {
  private ws: WebSocket | null = null;
  private pc: RTCPeerConnection | null = null;
  private local: MediaStream | null = null;
  private userByClient = new Map<string, string>();
  private streamByClient = new Map<string, MediaStream>();
  private closed = false;

  constructor(
    private groupId: string,
    private token: string,
    private video: boolean,
    private events: SfuEvents
  ) {}

  get localStream(): MediaStream | null {
    return this.local;
  }

  async start(): Promise<void> {
    const webrtc = getWebRtc();
    if (!webrtc || !SFU_URL) throw new Error("Group calls are not available in this build.");

    // One capture for the whole call. Group video is kept modest: several
    // people's video arrives at once, and phones and mobile data must cope.
    this.local = (await webrtc.mediaDevices.getUserMedia({
      audio: true,
      video: this.video
        ? { facingMode: "user", width: { ideal: 640, max: 960 }, height: { ideal: 360, max: 540 }, frameRate: { ideal: 20, max: 24 } }
        : false,
    })) as MediaStream;
    if (Platform.OS === "android") configureForVoiceCall();
    if (this.closed) return this.release();

    const pc = new webrtc.RTCPeerConnection({ iceServers: [], bundlePolicy: "max-bundle" } as never) as RTCPeerConnection;
    this.pc = pc;
    for (const track of this.local.getTracks()) pc.addTrack(track as MediaStreamTrack, this.local);

    (pc as unknown as { addEventListener(t: string, f: (e: unknown) => void): void }).addEventListener("track", (event) => {
      const e = event as { streams: MediaStream[] };
      const stream = e.streams[0];
      if (!stream) return;
      this.streamByClient.set(stream.id, stream);
      this.publish();
    });
    (pc as unknown as { addEventListener(t: string, f: () => void): void }).addEventListener("connectionstatechange", () => {
      const state = (pc as unknown as { connectionState: string }).connectionState;
      if (state === "connected") this.events.onConnected();
      if (state === "failed") this.close("connection failed");
    });

    const offer = await pc.createOffer({});
    await pc.setLocalDescription(offer);

    const ws = new WebSocket(SFU_URL);
    this.ws = ws;
    ws.onopen = () => {
      ws.send(JSON.stringify({ type: "join", token: this.token, group: this.groupId, offer: { type: "offer", sdp: offer.sdp } }));
    };
    ws.onmessage = (msg) => void this.onMessage(String(msg.data));
    ws.onclose = () => this.close("disconnected");
    ws.onerror = () => this.close("could not reach the call server");
  }

  private async onMessage(raw: string) {
    let m: { type: string; [k: string]: unknown };
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    const webrtc = getWebRtc();
    const pc = this.pc;
    if (!webrtc || !pc) return;
    switch (m.type) {
      case "joined": {
        const answer = m.answer as { sdp: string };
        await pc.setRemoteDescription(new webrtc.RTCSessionDescription({ type: "answer", sdp: answer.sdp }));
        break;
      }
      case "offer": {
        const offer = m.sdp as { sdp: string };
        await pc.setRemoteDescription(new webrtc.RTCSessionDescription({ type: "offer", sdp: offer.sdp }));
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        this.ws?.send(JSON.stringify({ type: "answer", sdp: { type: "answer", sdp: answer.sdp } }));
        break;
      }
      case "answer": {
        const answer = m.sdp as { sdp: string };
        await pc.setRemoteDescription(new webrtc.RTCSessionDescription({ type: "answer", sdp: answer.sdp }));
        break;
      }
      case "participant":
        this.userByClient.set(String(m.client), String(m.user));
        this.publish();
        break;
      case "closed":
      case "error":
        this.close(String(m.reason ?? m.message ?? "closed"));
        break;
    }
  }

  private publish() {
    const list: RemoteParticipant[] = [];
    for (const [client, userId] of this.userByClient) {
      const stream = this.streamByClient.get(client) ?? null;
      const hasVideo = !!stream && stream.getVideoTracks().some((t) => (t as unknown as { readyState?: string }).readyState !== "ended");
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
    try {
      this.ws?.readyState === 1 && this.ws.send(JSON.stringify({ type: "leave" }));
      this.ws?.close();
    } catch {
      // already gone
    }
    try {
      (this.pc as unknown as { close(): void } | null)?.close();
    } catch {
      // already closed
    }
    this.release();
    this.events.onClosed(reason);
  }
}
