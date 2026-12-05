// Televo Protocol v1: the two calls the app makes to open a Secret Chat.

import type { Kem } from "./kem";
import {
  initiateHandshake,
  respondToHandshake,
  ProtocolError,
  type IdentityKeys,
  type PrekeyBundle,
  type PrekeyLookup,
} from "./pqxdh";
import { decrypt, initAsInitiator, initAsResponder, type RatchetState, type WireMessage } from "./ratchet";
import { b64, bytesEqual, concat, hex, sha256Bytes, unb64, wipe } from "./primitives";
import type { InitialHeader } from "./pqxdh";

/** Identifies a first message, so a replay of it can be refused. */
export function initialId(init: InitialHeader): string {
  return hex(sha256Bytes(concat(unb64(init.identityKey), unb64(init.ephemeralKey), unb64(init.kemCiphertext))));
}

/** Alice opens a chat from Bob's prekey bundle. She can send right away. */
export async function startSession(
  mine: IdentityKeys,
  theirs: PrekeyBundle,
  kem: Kem,
  conversationId: string
): Promise<RatchetState> {
  const hs = await initiateHandshake(mine, theirs, kem, conversationId);
  const state = await initAsInitiator(hs.sharedSecret, hs.associatedData, hs.responderRatchetKey, hs.initial, kem);
  wipe(hs.sharedSecret);
  return state;
}

export class IdentityMismatchError extends ProtocolError {}

/** Bob opens the chat from Alice's first message. The ids in `usedPrekeys`
 * must be deleted from the device once the new state is saved, and the
 * returned `initialId` remembered, so a replay of this message is refused.
 *
 * `expectedIdentity` is Alice's identity key as Bob's device knows it (from
 * her profile, or the key he verified). A first message from any other key
 * is refused: otherwise whoever controls the server could open a session in
 * Alice's name. */
export async function acceptSession(
  mine: IdentityKeys,
  lookup: PrekeyLookup,
  first: WireMessage,
  kem: Kem,
  conversationId: string,
  expectedIdentity: Uint8Array,
  seenInitialIds: { has(id: string): boolean },
  now: number = Date.now()
): Promise<{ state: RatchetState; plaintext: string; initialId: string; usedPrekeys: { oneTimePrekeyId: number | null; pqPrekeyId: number } }> {
  if (!first.init) throw new ProtocolError("the first message of a chat must carry the handshake");
  if (!bytesEqual(unb64(first.init.identityKey), expectedIdentity)) {
    throw new IdentityMismatchError(`first message is from an unexpected identity key ${b64(unb64(first.init.identityKey)).slice(0, 8)}…`);
  }
  const id = initialId(first.init);
  if (seenInitialIds.has(id)) throw new ProtocolError("this first message was already accepted");
  const hs = await respondToHandshake(mine, first.init, lookup, kem, conversationId);
  const fresh = await initAsResponder(hs.sharedSecret, hs.associatedData, hs.responderRatchetKeyPair, kem);
  wipe(hs.sharedSecret);
  const { state, plaintext } = await decrypt(fresh, first, kem, now);
  return {
    state,
    plaintext,
    initialId: id,
    usedPrekeys: { oneTimePrekeyId: first.init.oneTimePrekeyId, pqPrekeyId: first.init.pqPrekeyId },
  };
}
