// Televo Protocol 1.0 in Secret Chats, on this device (specification,
// sections 9, 12 and 13). Glue between the pure engine (src/lib/protocol)
// and the app: an encrypted local store, the server's key directory, and
// who is in a chat.
//
// Reading 1.0 messages is always on. Sending them is behind
// PROTOCOL_SEND_ENABLED, except in a chat that is already on 1.0, which never
// goes back (098). So builds that can read 1.0 reach people before anyone
// sends it.

import { xchacha20poly1305 } from "@noble/ciphers/chacha";
import type { SupabaseClient } from "@supabase/supabase-js";
import * as SQLite from "expo-sqlite";
import { Platform } from "react-native";
import nacl from "tweetnacl";
import naclUtil from "tweetnacl-util";

import { getTrustedPeerKey } from "./e2e";
import {
  consumePrekeys,
  ConversationCrypto,
  identityKeysOf,
  jsKem,
  parseChatBody,
  type ConversationStore,
  type KeyDirectory,
  type Participant,
  type PrekeyBundle,
  type RatchetState,
} from "./protocol";
import { loadDeviceKeys, saveDeviceKeys, vaultKey, withDeviceKeysLock } from "./protocolKeys";
import { supabase } from "./supabase";

/** On since app version 1.2.0. A new Secret Chat starts on 1.0 only when every
 * device of every other person has said it can read 1.0
 * (scripts/sql/107_protocol_readers.sql); a chat already on 1.0 stays there. */
export const PROTOCOL_SEND_ENABLED = true;

const db = supabase as unknown as SupabaseClient;
const { decodeBase64, encodeBase64, decodeUTF8, encodeUTF8 } = naclUtil;

export const isProtocolBody = (body: string | null | undefined) => !!body && parseChatBody(body) !== null;

// ------------------------------------------------------------ local store

let dbPromise: Promise<SQLite.SQLiteDatabase> | null = null;
function localDb(): Promise<SQLite.SQLiteDatabase> {
  if (!dbPromise) {
    dbPromise = (async () => {
      const handle = await SQLite.openDatabaseAsync("televo-protocol.db");
      await handle.execAsync(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS sessions (conversation_id TEXT NOT NULL, peer TEXT NOT NULL, sealed TEXT NOT NULL, PRIMARY KEY (conversation_id, peer));
        CREATE TABLE IF NOT EXISTS plaintexts (body_id TEXT PRIMARY KEY NOT NULL, conversation_id TEXT NOT NULL, sealed TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS initials (id TEXT PRIMARY KEY NOT NULL);
      `);
      return handle;
    })();
  }
  return dbPromise;
}

async function seal(value: unknown): Promise<string> {
  const nonce = nacl.randomBytes(24);
  const box = xchacha20poly1305(await vaultKey(), nonce).encrypt(decodeUTF8(JSON.stringify(value)));
  const out = new Uint8Array(24 + box.length);
  out.set(nonce);
  out.set(box, 24);
  return encodeBase64(out);
}

async function unseal<T>(sealed: string): Promise<T> {
  const data = decodeBase64(sealed);
  const plain = xchacha20poly1305(await vaultKey(), data.slice(0, 24)).decrypt(data.slice(24));
  return JSON.parse(encodeUTF8(plain)) as T;
}

function nativeStore(userId: string): ConversationStore {
  return {
    async getSessions(conversationId, peer) {
      const row = await (await localDb()).getFirstAsync<{ sealed: string }>(
        "SELECT sealed FROM sessions WHERE conversation_id = ? AND peer = ?", [conversationId, peer]);
      return row ? unseal<RatchetState[]>(row.sealed) : [];
    },
    async putSessions(conversationId, peer, sessions) {
      await (await localDb()).runAsync(
        "INSERT OR REPLACE INTO sessions (conversation_id, peer, sealed) VALUES (?, ?, ?)", [conversationId, peer, await seal(sessions)]);
    },
    async deleteSessions(conversationId, peer) {
      await (await localDb()).runAsync("DELETE FROM sessions WHERE conversation_id = ? AND peer = ?", [conversationId, peer]);
    },
    async listSessions(conversationId) {
      const rows = await (await localDb()).getAllAsync<{ peer: string }>("SELECT peer FROM sessions WHERE conversation_id = ?", [conversationId]);
      return rows.map((r) => r.peer);
    },
    async getPlaintext(bodyId) {
      const row = await (await localDb()).getFirstAsync<{ sealed: string }>("SELECT sealed FROM plaintexts WHERE body_id = ?", [bodyId]);
      return row ? unseal<string>(row.sealed) : null;
    },
    async putPlaintext(bodyId, conversationId, plaintext) {
      await (await localDb()).runAsync(
        "INSERT OR REPLACE INTO plaintexts (body_id, conversation_id, sealed) VALUES (?, ?, ?)", [bodyId, conversationId, await seal(plaintext)]);
    },
    async hasInitial(id) {
      return !!(await (await localDb()).getFirstAsync("SELECT id FROM initials WHERE id = ?", [id]));
    },
    async addInitial(id) {
      await (await localDb()).runAsync("INSERT OR IGNORE INTO initials (id) VALUES (?)", [id]);
    },
    async getDeviceKeys() {
      const keys = await loadDeviceKeys(userId);
      if (!keys) throw new Error("this device has no Televo Protocol keys yet");
      return keys;
    },
    async consumePrekeys(used) {
      await withDeviceKeysLock(async () => {
        const keys = await loadDeviceKeys(userId);
        if (keys) await saveDeviceKeys(userId, consumePrekeys(keys, used));
      });
    },
  };
}

/** Signing out. Secret Chat history on 1.0 exists only on this device (its
 * message keys are gone), so it is kept, sealed under the device vault key,
 * the same way version 0 keeps Secret Chat keys across sign-out. Another
 * account on this phone cannot reach it: the server never gives it those
 * chats' messages. Only the in-memory engine is dropped. */
export function resetProtocolEngine(): void {
  engine = null;
  participantCache.clear();
}

// ------------------------------------------------------------ server

const b64 = (s: string) => decodeBase64(s);

const directory: KeyDirectory = {
  async deviceIds(accountId) {
    const { data, error } = await db.rpc("protocol_device_ids", { p_target: accountId });
    if (error) throw new Error(error.message);
    return (data as number[] | null) ?? [];
  },
  async claimBundles(accountId) {
    const { data, error } = await db.rpc("claim_prekey_bundles", { p_target: accountId });
    if (error) throw new Error(error.message);
    return ((data as any[]) ?? []).map(
      (x): PrekeyBundle => ({
        deviceId: x.deviceId,
        identityKey: b64(x.identityKey),
        signingKey: b64(x.signingKey),
        identitySignature: b64(x.identitySignature),
        signedPrekey: { id: x.signedPrekey.id, publicKey: b64(x.signedPrekey.publicKey), signature: b64(x.signedPrekey.signature) },
        pqPrekey: { id: x.pqPrekey.id, publicKey: b64(x.pqPrekey.publicKey), signature: b64(x.pqPrekey.signature), oneTime: x.pqPrekey.oneTime },
        oneTimePrekey: x.oneTimePrekey ? { id: x.oneTimePrekey.id, publicKey: b64(x.oneTimePrekey.publicKey) } : undefined,
      })
    );
  },
};

// ------------------------------------------------------------ engine

let engine: { userId: string; crypto: ConversationCrypto } | null = null;
const participantCache = new Map<string, { at: number; list: Participant[] }>();

async function engineFor(userId: string, identity: { publicKey: string; secretKey: string }): Promise<ConversationCrypto> {
  if (engine?.userId === userId) return engine.crypto;
  const keys = await loadDeviceKeys(userId);
  if (!keys) throw new Error("this device has no Televo Protocol keys yet");
  const ik = { publicKey: decodeBase64(identity.publicKey), secretKey: decodeBase64(identity.secretKey) };
  const crypto = new ConversationCrypto(
    { accountId: userId, deviceId: keys.deviceId, keys: identityKeysOf(keys, ik) },
    nativeStore(userId),
    directory,
    jsKem
  );
  engine = { userId, crypto };
  return crypto;
}

/** Everyone in the chat with the identity key this device trusts for them:
 * the one verified or first seen on this device, else the profile's. */
async function participantsOf(conversationId: string, userId: string, ownIdentity: string): Promise<Participant[]> {
  const hit = participantCache.get(conversationId);
  if (hit && Date.now() - hit.at < 60_000) return hit.list;
  const list = await loadParticipants(conversationId, userId, ownIdentity);
  participantCache.set(conversationId, { at: Date.now(), list });
  return list;
}

async function loadParticipants(conversationId: string, userId: string, ownIdentity: string): Promise<Participant[]> {
  const { data: members, error } = await supabase
    .from("conversation_participants")
    .select("user_id")
    .eq("conversation_id", conversationId);
  if (error || !members) throw new Error(error?.message ?? "no participants");
  const others = members.map((m) => m.user_id).filter((id) => id !== userId);
  const { data: profiles } = await supabase.from("profiles").select("id, e2e_public_key").in("id", others);
  const trusted = await getTrustedPeerKey(conversationId);
  const out: Participant[] = [{ accountId: userId, identityKey: decodeBase64(ownIdentity) }];
  for (const id of others) {
    const profileKey = profiles?.find((p) => p.id === id)?.e2e_public_key;
    // A 1:1 Secret Chat pins one peer key; a mismatch with the profile is the
    // "security code changed" case, which the chat screen already handles.
    const key = others.length === 1 && trusted ? trusted : profileKey;
    if (key) out.push({ accountId: id, identityKey: decodeBase64(key) });
  }
  return out;
}

export async function protocolVersionOf(conversationId: string): Promise<number> {
  const { data } = await db.from("conversations").select("protocol_version").eq("id", conversationId).maybeSingle();
  return (data?.protocol_version as number | undefined) ?? 0;
}

/** Whether every other person in the chat can receive 1.0 now. */
export async function everyoneCanReceive(conversationId: string, userId: string): Promise<boolean> {
  const { data: members } = await supabase.from("conversation_participants").select("user_id").eq("conversation_id", conversationId);
  const others = (members ?? []).map((m) => m.user_id).filter((id) => id !== userId);
  if (!others.length) return false;
  for (const id of others) {
    if ((await directory.deviceIds(id)).length === 0) return false;
    // Every device must also be able to READ 1.0, not just hold keys.
    const { data: allRead } = await db.rpc("protocol_all_read", { p_target: id });
    if (allRead !== true) return false;
  }
  return true;
}

export async function encryptProtocolMessage(
  conversationId: string,
  userId: string,
  identity: { publicKey: string; secretKey: string },
  plaintext: string
): Promise<string> {
  if (Platform.OS === "web") throw new Error("Secret Chats are not available on the web yet");
  const crypto = await engineFor(userId, identity);
  const body = await crypto.encrypt(conversationId, await participantsOf(conversationId, userId, identity.publicKey), plaintext);
  await db.rpc("set_conversation_protocol", { p_conversation: conversationId, p_version: 1 });
  return body;
}

/** Null when the message was not addressed to this device or cannot be
 * authenticated; never throws, so one bad message cannot break a chat. */
export async function decryptProtocolMessage(
  conversationId: string,
  userId: string,
  identity: { publicKey: string; secretKey: string },
  body: string
): Promise<string | null> {
  if (Platform.OS === "web") return null;
  try {
    const crypto = await engineFor(userId, identity);
    const cached = await crypto.cachedPlaintext(conversationId, body);
    if (cached !== null) return cached;
    return await crypto.decrypt(conversationId, await participantsOf(conversationId, userId, identity.publicKey), body);
  } catch (error) {
    console.warn("[protocolChat] message could not be opened:", String(error));
    return null;
  }
}
