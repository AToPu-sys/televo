// Televo Protocol 1.0 in a chat: turns a plaintext into a message body for
// every device of every participant, and a body back into plaintext, exactly
// once (specification, sections 9 and 13).
//
// Nothing may be lost:
// - a message's plaintext is saved before the ratchet state that consumed its
//   key, so a crash in between costs nothing (the next read finds the text);
// - one's own messages are saved at send time (the sender cannot decrypt them);
// - every chat is processed one message at a time, so two screens reading the
//   same chat cannot advance the same ratchet twice.
//
// Pure logic: storage, the server and the clock are passed in.

import type { Kem } from "./kem";
import { deviceAddress, type MultiDeviceBody } from "./devices";
import { prekeyLookup, type StoredDeviceKeys } from "./deviceKeys";
import { ProtocolError, type IdentityKeys, type PrekeyBundle } from "./pqxdh";
import { decrypt, encrypt, parseMessage, type RatchetState, type WireMessage } from "./ratchet";
import { bytesEqual, hex, sha256Bytes, utf8 } from "./primitives";
import { acceptSession, initialId, startSession } from "./session";

/** Device-local storage, encrypted at rest by the caller. */
export interface ConversationStore {
  /** Sessions with one peer device, the one used for sending first. */
  getSessions(conversationId: string, peer: string): Promise<RatchetState[]>;
  putSessions(conversationId: string, peer: string, sessions: RatchetState[]): Promise<void>;
  deleteSessions(conversationId: string, peer: string): Promise<void>;
  listSessions(conversationId: string): Promise<string[]>;
  getPlaintext(bodyId: string): Promise<string | null>;
  putPlaintext(bodyId: string, conversationId: string, plaintext: string): Promise<void>;
  hasInitial(id: string): Promise<boolean>;
  addInitial(id: string): Promise<void>;
  getDeviceKeys(): Promise<StoredDeviceKeys>;
  /** Deletes used one-time prekeys. Must re-read the key store under the same
   * lock its other writers use, so keys published meanwhile are not lost. */
  consumePrekeys(used: { oneTimePrekeyId: number | null; pqPrekeyId: number }): Promise<void>;
}

/** What the server offers (scripts/sql/096-098). */
export interface KeyDirectory {
  /** Device numbers that currently have keys; spends nothing. */
  deviceIds(accountId: string): Promise<number[]>;
  /** One bundle per device; spends one-time keys. */
  claimBundles(accountId: string): Promise<PrekeyBundle[]>;
}

export type Participant = { accountId: string; identityKey: Uint8Array };

/** A 1.0 message body as stored in messages.body. */
export type ChatBody = MultiDeviceBody<WireMessage> & { from: string };

export function parseChatBody(body: string): ChatBody | null {
  try {
    const parsed = JSON.parse(body);
    if (parsed?.v !== 1 || typeof parsed.from !== "string" || typeof parsed.to !== "object" || parsed.to === null) return null;
    return parsed as ChatBody;
  } catch {
    return null;
  }
}

/** Stable id of a stored body: the plaintext cache key. */
/** Sessions kept per peer device: the current one and a few older ones, so a
 * message sent on any of them still opens (simultaneous first messages, a
 * peer that started over). */
export const MAX_SESSIONS_PER_PEER = 5;

export const bodyId = (conversationId: string, body: string) => hex(sha256Bytes(utf8(`${conversationId}\n${body}`)));

export class ConversationCrypto {
  private queues = new Map<string, Promise<unknown>>();

  constructor(
    private me: { accountId: string; deviceId: number; keys: IdentityKeys },
    private store: ConversationStore,
    private directory: KeyDirectory,
    private kem: Kem,
    private clock: () => number = () => Date.now()
  ) {}

  get address(): string {
    return deviceAddress(this.me.accountId, this.me.deviceId);
  }

  /** The saved plaintext of a body, without touching any session. */
  cachedPlaintext(conversationId: string, body: string): Promise<string | null> {
    return this.store.getPlaintext(bodyId(conversationId, body));
  }

  /** Runs one task per chat at a time, in order. */
  private serial<T>(conversationId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(conversationId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(task);
    this.queues.set(conversationId, next);
    return next;
  }

  /**
   * Encrypts for every device of every participant (the sender's own other
   * devices included). `participants` must include the sender. A device that
   * shows up for the first time gets a new session; a device that is gone
   * loses its session. Throws IdentityMismatch-style errors instead of
   * sending to a key that does not match what this device knows.
   */
  encrypt(conversationId: string, participants: Participant[], plaintext: string): Promise<string> {
    return this.serial(conversationId, async () => {
      const targets: Record<string, WireMessage> = {};
      const keep = new Set<string>();
      for (const person of participants) {
        const ids = await this.directory.deviceIds(person.accountId);
        const addresses = ids
          .map((id) => ({ id, address: deviceAddress(person.accountId, id) }))
          .filter((d) => d.address !== this.address);
        const missing = [];
        for (const d of addresses) {
          keep.add(d.address);
          if ((await this.store.getSessions(conversationId, d.address)).length === 0) missing.push(d.id);
        }
        if (missing.length) {
          const bundles = await this.directory.claimBundles(person.accountId);
          for (const bundle of bundles) {
            if (!missing.includes(bundle.deviceId)) continue;
            if (!bytesEqual(bundle.identityKey, person.identityKey)) {
              throw new ProtocolError(`the keys offered for ${person.accountId} do not match their known identity`);
            }
            const state = await startSession(this.me.keys, bundle, this.kem, conversationId);
            await this.store.putSessions(conversationId, deviceAddress(person.accountId, bundle.deviceId), [state]);
          }
        }
      }
      for (const peer of await this.store.listSessions(conversationId)) {
        if (!keep.has(peer)) await this.store.deleteSessions(conversationId, peer);
      }

      const sessions: [string, RatchetState[]][] = [];
      for (const address of keep) {
        const list = await this.store.getSessions(conversationId, address);
        if (list.length === 0) continue; // a device without usable keys right now; it will read later messages
        const out = encrypt(list[0], plaintext);
        targets[address] = out.message;
        sessions.push([address, [out.state, ...list.slice(1)]]);
      }
      if (Object.keys(targets).length === 0) throw new ProtocolError("no device of the other people can receive this yet");

      const body = JSON.stringify({ v: 1, from: this.address, to: targets } satisfies ChatBody);
      // Own plaintext first: the sender can never decrypt its own message.
      await this.store.putPlaintext(bodyId(conversationId, body), conversationId, plaintext);
      for (const [address, list] of sessions) await this.store.putSessions(conversationId, address, list);
      return body;
    });
  }

  /**
   * The plaintext of a stored body, or null if it was not addressed to this
   * device (sent before the device existed). `participants` are the chat's
   * members with the identity keys this device knows for them. Throws when a
   * message cannot be authenticated; the caller shows it as unreadable.
   */
  decrypt(conversationId: string, participants: Participant[], body: string): Promise<string | null> {
    const id = bodyId(conversationId, body);
    return this.serial(conversationId, async () => {
      const cached = await this.store.getPlaintext(id);
      if (cached !== null) return cached;

      const parsed = parseChatBody(body);
      if (!parsed) throw new ProtocolError("not a Televo Protocol 1.0 message");
      const entry = parsed.to[this.address];
      if (!entry || parseMessage(JSON.stringify(entry)) === null) return null;

      const senderAccount = parsed.from.slice(0, parsed.from.lastIndexOf("."));
      const sender = participants.find((p) => p.accountId === senderAccount);
      if (!sender) throw new ProtocolError("message from someone who is not in this chat");

      const sessions = await this.store.getSessions(conversationId, parsed.from);
      const isNewHandshake = !!entry.init && !(await this.store.hasInitial(initialId(entry.init)));
      if (isNewHandshake) {
        // A first message: the chat's start, a simultaneous start by both
        // sides, or the other device starting over after a reinstall.
        const keys = await this.store.getDeviceKeys();
        const opened = await acceptSession(
          this.me.keys,
          prekeyLookup(keys),
          entry,
          this.kem,
          conversationId,
          sender.identityKey,
          { has: () => false },
          this.clock()
        );
        await this.store.putPlaintext(id, conversationId, opened.plaintext);
        await this.store.addInitial(opened.initialId);
        await this.store.consumePrekeys(opened.usedPrekeys);
        // Which session to send on: theirs, unless ours is an unanswered start
        // and our address sorts first (both sides apply the same rule, so they
        // settle on one session). Ours stays, to read what it already carried.
        const ourUnanswered = sessions[0]?.initial != null;
        const keepOursFirst = ourUnanswered && this.address < parsed.from;
        const next = keepOursFirst ? [sessions[0], opened.state, ...sessions.slice(1)] : [opened.state, ...sessions];
        await this.store.putSessions(conversationId, parsed.from, next.slice(0, MAX_SESSIONS_PER_PEER));
        return opened.plaintext;
      }

      // Any of the sessions with that device may have carried this message.
      let lastError: unknown = new ProtocolError("no session with the sending device");
      for (let i = 0; i < sessions.length; i++) {
        try {
          const opened = await decrypt(sessions[i], entry, this.kem, this.clock());
          await this.store.putPlaintext(id, conversationId, opened.plaintext);
          const next = sessions.slice();
          next[i] = opened.state;
          await this.store.putSessions(conversationId, parsed.from, next);
          return opened.plaintext;
        } catch (error) {
          lastError = error;
        }
      }
      throw lastError;
    });
  }
}
