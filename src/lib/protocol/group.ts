// Televo Protocol 1.0: Secret Groups with sender keys (specification, part 4).
//
// The design Signal and WhatsApp use for groups. Each member device has its
// own sending chain for the group: a chain key that moves forward with every
// message (so an old message key cannot be recomputed from a later state) and
// an Ed25519 key that signs every message (the chain key is shared with the
// whole group, so without a signature any member could pretend to be another).
//
// A sender key reaches the other members as a "distribution" sent over the
// pairwise 1:1 sessions, which are post-quantum. When someone leaves or is
// removed, every remaining member makes a new sender key, so the person who
// left cannot read anything sent afterwards. A newcomer gets each chain at
// its current position and cannot read anything sent before they joined.

import {
  aeadOpen,
  aeadSeal,
  b64,
  concat,
  fromUtf8,
  generateSigningKeyPair,
  kdfChain,
  padPlaintext,
  randomBytes,
  sign,
  unb64,
  unpadPlaintext,
  utf8,
  verify,
  wipe,
} from "./primitives";
import { ProtocolError } from "./pqxdh";

const GROUP_CONTEXT = "TelevoProtocol_1.0_Group";
export const GROUP_MAX_SKIP = 2000;
export const SENDER_KEY_ROTATE_MESSAGES = 1000;
export const SENDER_KEY_ROTATE_MS = 7 * 24 * 60 * 60 * 1000;

export type SenderKeyState = {
  groupId: string;
  sender: string; // device address of the chain's owner
  keyId: number;
  chainKey: string;
  iteration: number; // the next message number
  signingPublicKey: string;
  signingSecretKey: string | null; // only on the owner's device
  createdAt: number;
  skipped: Record<string, string>; // message number -> message key, for late messages
};

/** Sent to each member over a 1:1 session. */
export type SenderKeyDistribution = {
  v: 1;
  groupId: string;
  keyId: number;
  iteration: number;
  chainKey: string;
  signingKey: string;
};

export type GroupMessage = { v: 1; g: string; k: number; n: number; c: string; s: string };

export function createSenderKey(groupId: string, sender: string, now: number = Date.now()): { state: SenderKeyState; distribution: SenderKeyDistribution } {
  const signing = generateSigningKeyPair();
  const keyIdBytes = randomBytes(4);
  const keyId = new DataView(keyIdBytes.buffer).getUint32(0) >>> 1;
  const state: SenderKeyState = {
    groupId,
    sender,
    keyId,
    chainKey: b64(randomBytes(32)),
    iteration: 0,
    signingPublicKey: b64(signing.publicKey),
    signingSecretKey: b64(signing.secretKey),
    createdAt: now,
    skipped: {},
  };
  return { state, distribution: distributionOf(state) };
}

/** The current position of one's own chain, for a member who just joined. */
export function distributionOf(state: SenderKeyState): SenderKeyDistribution {
  return {
    v: 1,
    groupId: state.groupId,
    keyId: state.keyId,
    iteration: state.iteration,
    chainKey: state.chainKey,
    signingKey: state.signingPublicKey,
  };
}

/** On a receiving device. `sender` is the address of the 1:1 session the
 * distribution arrived through, never a field of the distribution itself. */
export function importSenderKey(distribution: SenderKeyDistribution, sender: string, now: number = Date.now()): SenderKeyState {
  if (distribution.v !== 1) throw new ProtocolError("unknown sender key version");
  return {
    groupId: distribution.groupId,
    sender,
    keyId: distribution.keyId,
    chainKey: distribution.chainKey,
    iteration: distribution.iteration,
    signingPublicKey: distribution.signingKey,
    signingSecretKey: null,
    createdAt: now,
    skipped: {},
  };
}

/** Time to replace one's own sender key (members must also do it whenever
 * someone leaves or is removed). */
export function senderKeyNeedsRotation(state: SenderKeyState, now: number = Date.now()): boolean {
  return state.iteration >= SENDER_KEY_ROTATE_MESSAGES || now - state.createdAt >= SENDER_KEY_ROTATE_MS;
}

function groupAd(groupId: string, sender: string, keyId: number, n: number): Uint8Array {
  return utf8(JSON.stringify([GROUP_CONTEXT, groupId, sender, keyId, n]));
}

export function groupEncrypt(current: SenderKeyState, plaintext: string): { state: SenderKeyState; message: GroupMessage } {
  if (!current.signingSecretKey) throw new ProtocolError("only the owner of a sender key can send with it");
  const state: SenderKeyState = { ...current, skipped: { ...current.skipped } };
  const { messageKey, chainKey } = kdfChain(unb64(state.chainKey));
  const n = state.iteration;
  const ad = groupAd(state.groupId, state.sender, state.keyId, n);
  const ciphertext = aeadSeal(messageKey, padPlaintext(utf8(plaintext)), ad);
  wipe(messageKey);
  const signature = sign(unb64(state.signingSecretKey!), GROUP_CONTEXT, concat(ad, ciphertext));
  state.chainKey = b64(chainKey);
  state.iteration = n + 1;
  return { state, message: { v: 1, g: state.groupId, k: state.keyId, n, c: b64(ciphertext), s: b64(signature) } };
}

export function groupDecrypt(current: SenderKeyState, message: GroupMessage): { state: SenderKeyState; plaintext: string } {
  if (message.v !== 1 || message.g !== current.groupId || message.k !== current.keyId) {
    throw new ProtocolError("message is not for this sender key");
  }
  const ad = groupAd(current.groupId, current.sender, current.keyId, message.n);
  const ciphertext = unb64(message.c);
  if (!verify(unb64(current.signingPublicKey), GROUP_CONTEXT, concat(ad, ciphertext), unb64(message.s))) {
    throw new ProtocolError("group message signature is invalid");
  }

  const state: SenderKeyState = { ...current, skipped: { ...current.skipped } };
  let messageKey: Uint8Array;
  const late = state.skipped[String(message.n)];
  if (late) {
    messageKey = unb64(late);
    delete state.skipped[String(message.n)];
  } else {
    if (message.n < state.iteration) throw new ProtocolError("message key already used");
    if (message.n - state.iteration > GROUP_MAX_SKIP) throw new ProtocolError("too many skipped group messages");
    let chain = unb64(state.chainKey);
    while (state.iteration < message.n) {
      const step = kdfChain(chain);
      state.skipped[String(state.iteration)] = b64(step.messageKey);
      chain = step.chainKey;
      state.iteration += 1;
    }
    const step = kdfChain(chain);
    messageKey = step.messageKey;
    state.chainKey = b64(step.chainKey);
    state.iteration += 1;
    // Keep the newest late keys only.
    const keys = Object.keys(state.skipped).map(Number).sort((a, b) => a - b);
    for (const k of keys.slice(0, Math.max(0, keys.length - GROUP_MAX_SKIP))) delete state.skipped[String(k)];
  }

  const opened = aeadOpen(messageKey, ciphertext, ad);
  wipe(messageKey);
  const plain = opened ? unpadPlaintext(opened) : null;
  if (!plain) throw new ProtocolError("group message failed to decrypt");
  return { state, plaintext: fromUtf8(plain) };
}
