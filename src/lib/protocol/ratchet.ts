// Televo Protocol v1: the Double Ratchet with the post-quantum step
// (specification, sections 6 to 8).
//
// RatchetState is plain JSON (base64 strings and numbers) so it can be stored
// as is. Every operation takes a state and returns a new one; the caller saves
// the new state only when the operation succeeded, so a forged or corrupted
// message can never move the ratchet.

import type { Kem } from "./kem";
import type { InitialHeader } from "./pqxdh";
import {
  aeadOpen,
  aeadSeal,
  b64,
  concat,
  dh,
  fromUtf8,
  generateDhKeyPair,
  hex,
  kdfChain,
  kdfRoot,
  padPlaintext,
  sha256Bytes,
  unpadPlaintext,
  unb64,
  utf8,
  wipe,
  type DhKeyPair,
} from "./primitives";
import { ProtocolError } from "./pqxdh";

export const MAX_SKIP = 1000; // messages one header may jump ahead
export const MAX_STORED_SKIPPED = 1000; // skipped keys kept per chat
export const SKIPPED_KEY_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
export const PQ_STEP_EVERY_MESSAGES = 50;
export const PQ_STEP_EVERY_MS = 24 * 60 * 60 * 1000;

type KeyPairB64 = { publicKey: string; secretKey: string };

export type RatchetState = {
  version: 1;
  associatedData: string;
  rootKey: string;
  dhSelf: KeyPairB64;
  dhRemote: string | null;
  sendChain: string | null;
  recvChain: string | null;
  sendCount: number; // Ns
  recvCount: number; // Nr
  previousSendCount: number; // PN
  skipped: Record<string, { messageKey: string; storedAt: number }>;
  kemSelf: KeyPairB64 & { kid: string };
  /** Announce kemSelf in the next sending chain. */
  kemSelfPending: boolean;
  /** The current sending chain carries kemSelf in every header. */
  announceKemInChain: boolean;
  kemRemote: { publicKey: string; kid: string } | null;
  /** The current sending chain is a post-quantum step: this goes in every header. */
  chainPq: { ciphertext: string; kid: string } | null;
  sentSincePq: number;
  lastPqAt: number | null;
  /** PQXDH data, sent until the first reply proves the other side has it. */
  initial: InitialHeader | null;
};

export type MessageHeader = {
  dh: string;
  pn: number;
  n: number;
  kem?: string;
  pq?: string;
  pqk?: string;
};

/** messages.body of a v1 Secret Chat (specification, section 8). */
export type WireMessage = { v: 1; h: MessageHeader; init?: InitialHeader; c: string };

// ---------------------------------------------------------------- helpers

const toB64Pair = (pair: DhKeyPair | { publicKey: Uint8Array; secretKey: Uint8Array }): KeyPairB64 => ({
  publicKey: b64(pair.publicKey),
  secretKey: b64(pair.secretKey),
});

export const kemKeyId = (publicKey: Uint8Array): string => hex(sha256Bytes(publicKey).slice(0, 8));

/** The header bytes both sides authenticate: a fixed-order JSON array. */
export function encodeHeader(h: MessageHeader): Uint8Array {
  return utf8(JSON.stringify([h.dh, h.pn, h.n, h.kem ?? null, h.pq ?? null, h.pqk ?? null]));
}

const clone = (state: RatchetState): RatchetState => JSON.parse(JSON.stringify(state));

async function newKemSelf(kem: Kem): Promise<RatchetState["kemSelf"]> {
  const pair = await kem.generateKeyPair();
  return { ...toB64Pair(pair), kid: kemKeyId(pair.publicKey) };
}

function pqStepDue(state: RatchetState, now: number): boolean {
  if (!state.kemRemote) return false;
  if (state.lastPqAt === null) return true;
  return state.sentSincePq >= PQ_STEP_EVERY_MESSAGES || now - state.lastPqAt >= PQ_STEP_EVERY_MS;
}

// ---------------------------------------------------------------- setup

/** Alice, right after initiateHandshake. */
export async function initAsInitiator(
  sharedSecret: Uint8Array,
  ad: Uint8Array,
  responderRatchetKey: Uint8Array,
  initial: InitialHeader,
  kem: Kem
): Promise<RatchetState> {
  const dhSelf = generateDhKeyPair();
  const { rootKey, chainKey } = kdfRoot(sharedSecret, dh(dhSelf.secretKey, responderRatchetKey));
  return {
    version: 1,
    associatedData: b64(ad),
    rootKey: b64(rootKey),
    dhSelf: toB64Pair(dhSelf),
    dhRemote: b64(responderRatchetKey),
    sendChain: b64(chainKey),
    recvChain: null,
    sendCount: 0,
    recvCount: 0,
    previousSendCount: 0,
    skipped: {},
    kemSelf: await newKemSelf(kem),
    kemSelfPending: false,
    announceKemInChain: true,
    kemRemote: null,
    chainPq: null,
    sentSincePq: 0,
    lastPqAt: null,
    initial,
  };
}

/** Bob, right after respondToHandshake, before decrypting the first message. */
export async function initAsResponder(
  sharedSecret: Uint8Array,
  ad: Uint8Array,
  responderRatchetKeyPair: DhKeyPair,
  kem: Kem
): Promise<RatchetState> {
  return {
    version: 1,
    associatedData: b64(ad),
    rootKey: b64(sharedSecret),
    dhSelf: toB64Pair(responderRatchetKeyPair),
    dhRemote: null,
    sendChain: null,
    recvChain: null,
    sendCount: 0,
    recvCount: 0,
    previousSendCount: 0,
    skipped: {},
    kemSelf: await newKemSelf(kem),
    kemSelfPending: true,
    announceKemInChain: false,
    kemRemote: null,
    chainPq: null,
    sentSincePq: 0,
    lastPqAt: null,
    initial: null,
  };
}

// ---------------------------------------------------------------- encrypt

export function encrypt(current: RatchetState, plaintext: string): { state: RatchetState; message: WireMessage } {
  const state = clone(current);
  if (!state.sendChain) {
    throw new ProtocolError("cannot send before the first message from the other side has arrived");
  }
  const { messageKey, chainKey } = kdfChain(unb64(state.sendChain));
  state.sendChain = b64(chainKey);

  const header: MessageHeader = { dh: state.dhSelf.publicKey, pn: state.previousSendCount, n: state.sendCount };
  if (state.announceKemInChain) header.kem = state.kemSelf.publicKey;
  if (state.chainPq) {
    header.pq = state.chainPq.ciphertext;
    header.pqk = state.chainPq.kid;
  }
  state.sendCount += 1;
  state.sentSincePq += 1;

  const ad = concat(unb64(state.associatedData), encodeHeader(header));
  const ciphertext = aeadSeal(messageKey, padPlaintext(utf8(plaintext)), ad);
  wipe(messageKey);

  const message: WireMessage = { v: 1, h: header, c: b64(ciphertext) };
  if (state.initial) message.init = state.initial;
  return { state, message };
}

// ---------------------------------------------------------------- decrypt

function skipMessageKeys(state: RatchetState, until: number, now: number): void {
  if (!state.recvChain || !state.dhRemote) return;
  if (until - state.recvCount > MAX_SKIP) throw new ProtocolError("too many skipped messages");
  let chain = unb64(state.recvChain);
  while (state.recvCount < until) {
    const { messageKey, chainKey } = kdfChain(chain);
    state.skipped[`${state.dhRemote}:${state.recvCount}`] = { messageKey: b64(messageKey), storedAt: now };
    chain = chainKey;
    state.recvCount += 1;
  }
  state.recvChain = b64(chain);
}

function pruneSkipped(state: RatchetState, now: number): void {
  const entries = Object.entries(state.skipped).filter(([, v]) => now - v.storedAt < SKIPPED_KEY_LIFETIME_MS);
  entries.sort((a, b) => a[1].storedAt - b[1].storedAt);
  state.skipped = Object.fromEntries(entries.slice(Math.max(0, entries.length - MAX_STORED_SKIPPED)));
}

async function dhRatchet(state: RatchetState, header: MessageHeader, kem: Kem, now: number): Promise<void> {
  state.previousSendCount = state.sendCount;
  state.sendCount = 0;
  state.recvCount = 0;
  state.dhRemote = header.dh;
  if (header.kem) {
    const publicKey = unb64(header.kem);
    state.kemRemote = { publicKey: header.kem, kid: kemKeyId(publicKey) };
  }

  // Receiving half, with the peer's post-quantum step if this chain has one.
  let incoming: Uint8Array = new Uint8Array(0);
  if (header.pq) {
    if (header.pqk !== state.kemSelf.kid) throw new ProtocolError("post-quantum step names an unknown key");
    incoming = await kem.decapsulate(unb64(header.pq), unb64(state.kemSelf.secretKey));
  }
  const dhSelf = { publicKey: unb64(state.dhSelf.publicKey), secretKey: unb64(state.dhSelf.secretKey) };
  const received = kdfRoot(unb64(state.rootKey), concat(dh(dhSelf.secretKey, unb64(header.dh)), incoming));
  state.recvChain = b64(received.chainKey);
  if (header.pq) {
    wipe(incoming);
    state.kemSelf = await newKemSelf(kem); // the used one is gone with the old state
    state.kemSelfPending = true;
  }

  // Sending half, with our own post-quantum step when one is due.
  const next = generateDhKeyPair();
  let outgoing: Uint8Array = new Uint8Array(0);
  state.chainPq = null;
  if (pqStepDue(state, now) && state.kemRemote) {
    const { ciphertext, sharedSecret } = await kem.encapsulate(unb64(state.kemRemote.publicKey));
    outgoing = sharedSecret;
    state.chainPq = { ciphertext: b64(ciphertext), kid: state.kemRemote.kid };
    state.sentSincePq = 0;
    state.lastPqAt = now;
  }
  const sent = kdfRoot(received.rootKey, concat(dh(next.secretKey, unb64(header.dh)), outgoing));
  wipe(outgoing, dhSelf.secretKey);
  state.dhSelf = toB64Pair(next);
  state.rootKey = b64(sent.rootKey);
  state.sendChain = b64(sent.chainKey);
  state.announceKemInChain = state.kemSelfPending;
  state.kemSelfPending = false;
}

export async function decrypt(
  current: RatchetState,
  message: WireMessage,
  kem: Kem,
  now: number = Date.now()
): Promise<{ state: RatchetState; plaintext: string }> {
  if (message.v !== 1) throw new ProtocolError("not a v1 message");
  const state = clone(current);
  const h = message.h;
  pruneSkipped(state, now);

  let messageKey: Uint8Array;
  const skippedId = `${h.dh}:${h.n}`;
  const stored = state.skipped[skippedId];
  if (stored) {
    messageKey = unb64(stored.messageKey);
    delete state.skipped[skippedId];
  } else {
    if (h.dh !== state.dhRemote) {
      skipMessageKeys(state, h.pn, now);
      await dhRatchet(state, h, kem, now);
    }
    skipMessageKeys(state, h.n, now);
    if (!state.recvChain) throw new ProtocolError("no receiving chain");
    const step = kdfChain(unb64(state.recvChain));
    messageKey = step.messageKey;
    state.recvChain = b64(step.chainKey);
    state.recvCount += 1;
  }

  const ad = concat(unb64(state.associatedData), encodeHeader(h));
  const decrypted = aeadOpen(messageKey, unb64(message.c), ad);
  wipe(messageKey);
  const opened = decrypted ? unpadPlaintext(decrypted) : null;
  if (!opened) throw new ProtocolError("message failed to decrypt");

  state.initial = null; // a reply arrived, so the other side has the handshake
  pruneSkipped(state, now);
  return { state, plaintext: fromUtf8(opened) };
}

// ---------------------------------------------------------------- wire format

export function serializeMessage(message: WireMessage): string {
  return JSON.stringify(message);
}

/** Null for anything that is not a v1 message (a v0 body has no "v"). */
export function parseMessage(body: string): WireMessage | null {
  try {
    const parsed = JSON.parse(body);
    if (parsed?.v !== 1 || typeof parsed.c !== "string" || typeof parsed.h?.dh !== "string") return null;
    if (!Number.isInteger(parsed.h.n) || !Number.isInteger(parsed.h.pn) || parsed.h.n < 0 || parsed.h.pn < 0) return null;
    return parsed as WireMessage;
  } catch {
    return null;
  }
}
