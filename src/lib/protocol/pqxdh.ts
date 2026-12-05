// Televo Protocol v1: keys and the PQXDH handshake (specification, sections
// 4 and 5). Pure functions over bytes; storage and the server live elsewhere.

import type { Kem } from "./kem";
import {
  INFO,
  PROTOCOL_NAME,
  ZERO_SALT,
  b64,
  concat,
  dh,
  generateDhKeyPair,
  generateSigningKeyPair,
  hkdfSha256,
  sign,
  unb64,
  utf8,
  verify,
  wipe,
  type DhKeyPair,
  type SigningKeyPair,
} from "./primitives";

// ---------------------------------------------------------------- keys

/** Everything about this account's identity that stays on the device. */
export type IdentityKeys = {
  identity: DhKeyPair; // IK
  signing: SigningKeyPair; // IKsig
};

export type SignedPrekey = { id: number; keyPair: DhKeyPair; signature: Uint8Array };
export type PqPrekey = { id: number; keyPair: { publicKey: Uint8Array; secretKey: Uint8Array }; signature: Uint8Array; oneTime: boolean };
export type OneTimePrekey = { id: number; keyPair: DhKeyPair };

/** An existing v0 X25519 key pair becomes IK, so safety numbers survive the
 * upgrade (specification, section 4). */
export function createIdentity(existingIdentity?: DhKeyPair): IdentityKeys {
  return { identity: existingIdentity ?? generateDhKeyPair(), signing: generateSigningKeyPair() };
}

export function signIdentity(keys: IdentityKeys): Uint8Array {
  return sign(keys.signing.secretKey, INFO.identitySignature, keys.identity.publicKey);
}

/** What a signed prekey's signature covers: the key and the device it
 * belongs to, so the server cannot present one device's key as another's. */
const signedPrekeyMessage = (publicKey: Uint8Array, id: number, deviceId: number) => concat(publicKey, idBytes(id), idBytes(deviceId));

/** The id and the one-time flag are signed too, so the server cannot pass a
 * last-resort key off as a one-time one or swap ids between keys. */
const pqPrekeyMessage = (publicKey: Uint8Array, id: number, oneTime: boolean, deviceId: number) =>
  concat(publicKey, idBytes(id), new Uint8Array([oneTime ? 1 : 0]), idBytes(deviceId));

export function createSignedPrekey(keys: IdentityKeys, id: number, deviceId = 1): SignedPrekey {
  const keyPair = generateDhKeyPair();
  return { id, keyPair, signature: sign(keys.signing.secretKey, INFO.signedPrekeySignature, signedPrekeyMessage(keyPair.publicKey, id, deviceId)) };
}

export async function createPqPrekey(keys: IdentityKeys, kem: Kem, id: number, oneTime: boolean, deviceId = 1): Promise<PqPrekey> {
  const keyPair = await kem.generateKeyPair();
  const signature = sign(keys.signing.secretKey, INFO.pqPrekeySignature, pqPrekeyMessage(keyPair.publicKey, id, oneTime, deviceId));
  return { id, keyPair, signature, oneTime };
}

export function createOneTimePrekeys(firstId: number, count: number): OneTimePrekey[] {
  return Array.from({ length: count }, (_, i) => ({ id: firstId + i, keyPair: generateDhKeyPair() }));
}

function idBytes(id: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, id >>> 0, false);
  return out;
}

// ---------------------------------------------------------------- bundle

/** What `claim_prekey_bundle` returns for one person: public keys only. */
export type PrekeyBundle = {
  /** Which of the person's devices these prekeys belong to (1 = the first). */
  deviceId: number;
  identityKey: Uint8Array;
  signingKey: Uint8Array;
  identitySignature: Uint8Array;
  signedPrekey: { id: number; publicKey: Uint8Array; signature: Uint8Array };
  pqPrekey: { id: number; publicKey: Uint8Array; signature: Uint8Array; oneTime: boolean };
  oneTimePrekey?: { id: number; publicKey: Uint8Array };
};

export function bundleFor(
  keys: IdentityKeys,
  spk: SignedPrekey,
  pqpk: PqPrekey,
  opk?: OneTimePrekey,
  deviceId = 1
): PrekeyBundle {
  return {
    deviceId,
    identityKey: keys.identity.publicKey,
    signingKey: keys.signing.publicKey,
    identitySignature: signIdentity(keys),
    signedPrekey: { id: spk.id, publicKey: spk.keyPair.publicKey, signature: spk.signature },
    pqPrekey: { id: pqpk.id, publicKey: pqpk.keyPair.publicKey, signature: pqpk.signature, oneTime: pqpk.oneTime },
    oneTimePrekey: opk ? { id: opk.id, publicKey: opk.keyPair.publicKey } : undefined,
  };
}

export class ProtocolError extends Error {}

/** Every signature in a bundle must check out before any key in it is used. */
export function verifyBundle(bundle: PrekeyBundle): void {
  const { signingKey } = bundle;
  if (!verify(signingKey, INFO.identitySignature, bundle.identityKey, bundle.identitySignature)) {
    throw new ProtocolError("identity key is not signed by the signing key");
  }
  if (!verify(signingKey, INFO.signedPrekeySignature, signedPrekeyMessage(bundle.signedPrekey.publicKey, bundle.signedPrekey.id, bundle.deviceId), bundle.signedPrekey.signature)) {
    throw new ProtocolError("signed prekey signature is invalid");
  }
  const pq = bundle.pqPrekey;
  if (!verify(signingKey, INFO.pqPrekeySignature, pqPrekeyMessage(pq.publicKey, pq.id, pq.oneTime, bundle.deviceId), pq.signature)) {
    throw new ProtocolError("post-quantum prekey signature is invalid");
  }
}

// ---------------------------------------------------------------- handshake

/** Carried by the first messages of a chat, until the sender gets a reply. */
export type InitialHeader = {
  identityKey: string; // IKa
  ephemeralKey: string; // EKa
  kemCiphertext: string; // CT
  signedPrekeyId: number;
  pqPrekeyId: number;
  oneTimePrekeyId: number | null;
};

export type HandshakeResult = {
  sharedSecret: Uint8Array; // SK, the first root key
  associatedData: Uint8Array; // AD = name ‖ IKa ‖ IKb
};

const F = new Uint8Array(32).fill(0xff);

function deriveSharedSecret(parts: Uint8Array[]): Uint8Array {
  const ikm = concat(F, ...parts);
  const sk = hkdfSha256(ikm, ZERO_SALT, INFO.pqxdh, 32);
  wipe(ikm, ...parts);
  return sk;
}

/** AD = name ‖ IKa ‖ IKb ‖ conversation id. The conversation id binds every
 * message to its chat: the server cannot move a handshake or a message into
 * another chat between the same two people (specification, section 5). */
export function associatedData(initiatorIdentity: Uint8Array, responderIdentity: Uint8Array, conversationId: string): Uint8Array {
  if (!conversationId) throw new ProtocolError("a conversation id is required");
  return concat(utf8(PROTOCOL_NAME), initiatorIdentity, responderIdentity, utf8(conversationId));
}

/** Alice's side (specification, section 5). */
export async function initiateHandshake(
  mine: IdentityKeys,
  theirs: PrekeyBundle,
  kem: Kem,
  conversationId: string
): Promise<HandshakeResult & { initial: InitialHeader; responderRatchetKey: Uint8Array }> {
  verifyBundle(theirs);
  const ephemeral = generateDhKeyPair();
  const parts = [
    dh(mine.identity.secretKey, theirs.signedPrekey.publicKey),
    dh(ephemeral.secretKey, theirs.identityKey),
    dh(ephemeral.secretKey, theirs.signedPrekey.publicKey),
  ];
  if (theirs.oneTimePrekey) parts.push(dh(ephemeral.secretKey, theirs.oneTimePrekey.publicKey));
  const { ciphertext, sharedSecret: kemSecret } = await kem.encapsulate(theirs.pqPrekey.publicKey);
  parts.push(kemSecret);

  const sharedSecret = deriveSharedSecret(parts);
  const initial: InitialHeader = {
    identityKey: b64(mine.identity.publicKey),
    ephemeralKey: b64(ephemeral.publicKey),
    kemCiphertext: b64(ciphertext),
    signedPrekeyId: theirs.signedPrekey.id,
    pqPrekeyId: theirs.pqPrekey.id,
    oneTimePrekeyId: theirs.oneTimePrekey?.id ?? null,
  };
  wipe(ephemeral.secretKey);
  return {
    sharedSecret,
    associatedData: associatedData(mine.identity.publicKey, theirs.identityKey, conversationId),
    initial,
    responderRatchetKey: theirs.signedPrekey.publicKey,
  };
}

/** The private halves Bob looks up by the ids in an initial header. Returning
 * null for an id means that key is gone, and the message is rejected. */
export type PrekeyLookup = {
  signedPrekey(id: number): DhKeyPair | null;
  pqPrekey(id: number): { secretKey: Uint8Array } | null;
  oneTimePrekey(id: number): DhKeyPair | null;
};

/** Bob's side. The caller must delete the one-time prekeys it used (both the
 * X25519 and, if one-time, the ML-KEM one) once this succeeds. */
export async function respondToHandshake(
  mine: IdentityKeys,
  initial: InitialHeader,
  lookup: PrekeyLookup,
  kem: Kem,
  conversationId: string
): Promise<HandshakeResult & { responderRatchetKeyPair: DhKeyPair }> {
  const spk = lookup.signedPrekey(initial.signedPrekeyId);
  const pqpk = lookup.pqPrekey(initial.pqPrekeyId);
  const opk = initial.oneTimePrekeyId === null ? null : lookup.oneTimePrekey(initial.oneTimePrekeyId);
  if (!spk || !pqpk || (initial.oneTimePrekeyId !== null && !opk)) {
    throw new ProtocolError("a prekey named by the message no longer exists");
  }
  const initiatorIdentity = unb64(initial.identityKey);
  const ephemeral = unb64(initial.ephemeralKey);
  const parts = [
    dh(spk.secretKey, initiatorIdentity),
    dh(mine.identity.secretKey, ephemeral),
    dh(spk.secretKey, ephemeral),
  ];
  if (opk) parts.push(dh(opk.secretKey, ephemeral));
  parts.push(await kem.decapsulate(unb64(initial.kemCiphertext), pqpk.secretKey));

  return {
    sharedSecret: deriveSharedSecret(parts),
    associatedData: associatedData(initiatorIdentity, mine.identity.publicKey, conversationId),
    responderRatchetKeyPair: spk,
  };
}
