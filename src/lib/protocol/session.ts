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
import { wipe } from "./primitives";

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

/** Bob opens the chat from Alice's first message. The ids in `usedPrekeys`
 * must be deleted from the device once the new state is saved. */
export async function acceptSession(
  mine: IdentityKeys,
  lookup: PrekeyLookup,
  first: WireMessage,
  kem: Kem,
  conversationId: string,
  now: number = Date.now()
): Promise<{ state: RatchetState; plaintext: string; usedPrekeys: { oneTimePrekeyId: number | null; pqPrekeyId: number } }> {
  if (!first.init) throw new ProtocolError("the first message of a chat must carry the handshake");
  const hs = await respondToHandshake(mine, first.init, lookup, kem, conversationId);
  const fresh = await initAsResponder(hs.sharedSecret, hs.associatedData, hs.responderRatchetKeyPair, kem);
  wipe(hs.sharedSecret);
  const { state, plaintext } = await decrypt(fresh, first, kem, now);
  return {
    state,
    plaintext,
    usedPrekeys: { oneTimePrekeyId: first.init.oneTimePrekeyId, pqPrekeyId: first.init.pqPrekeyId },
  };
}
