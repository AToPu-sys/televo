// Televo Protocol v1 on this device: keeps the private key store in an
// encrypted file and keeps the server's key directory (scripts/sql/096)
// stocked. Secret Chats do not use these keys yet; publishing them changes
// nothing for the person using the app.
//
// Storage: the private keys are too large for the Keychain/Keystore one by
// one (each ML-KEM key is about 2.4 KB), so one random 32-byte vault key lives
// there, device-only, and the key store is a file encrypted with it
// (XChaCha20-Poly1305). A copy of the file without the Keychain entry is
// useless, so it does not matter that the file sits in a backed-up folder.

import { xchacha20poly1305 } from "@noble/ciphers/chacha";
import type { SupabaseClient } from "@supabase/supabase-js";
import { File, Paths } from "expo-file-system";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";
import nacl from "tweetnacl";
import naclUtil from "tweetnacl-util";

import { jsKem, maintainDeviceKeys, type KeyUpload, type StoredDeviceKeys } from "./protocol";
import { supabase } from "./supabase";

// The protocol tables (096) are not in the generated database types yet.
const db = supabase as unknown as SupabaseClient;

const VAULT_KEY_ID = "televo.protocol.vault-key";
const vaultFile = (userId: string) => new File(Paths.document, `televo-protocol-${userId}.bin`);

export async function vaultKey(): Promise<Uint8Array> {
  const stored = await SecureStore.getItemAsync(VAULT_KEY_ID);
  if (stored) return naclUtil.decodeBase64(stored);
  const key = nacl.randomBytes(32);
  await SecureStore.setItemAsync(VAULT_KEY_ID, naclUtil.encodeBase64(key), {
    keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
  });
  return key;
}

export async function loadDeviceKeys(userId: string): Promise<StoredDeviceKeys | null> {
  const file = vaultFile(userId);
  if (!file.exists) return null;
  try {
    const data = file.bytesSync();
    const nonce = data.slice(0, 24);
    const plain = xchacha20poly1305(await vaultKey(), nonce).decrypt(data.slice(24));
    return JSON.parse(naclUtil.encodeUTF8(plain)) as StoredDeviceKeys;
  } catch (error) {
    // Unreadable (vault key gone after a restore to a new phone, or a damaged
    // file): start over. Other people will see a new safety number.
    console.warn("[protocolKeys] key store unreadable, starting over", String(error));
    return null;
  }
}

export async function saveDeviceKeys(userId: string, store: StoredDeviceKeys): Promise<void> {
  const nonce = nacl.randomBytes(24);
  const sealed = xchacha20poly1305(await vaultKey(), nonce).encrypt(naclUtil.decodeUTF8(JSON.stringify(store)));
  const out = new Uint8Array(24 + sealed.length);
  out.set(nonce);
  out.set(sealed, 24);
  vaultFile(userId).write(out);
}

async function upload(userId: string, up: KeyUpload): Promise<void> {
  const tables = ["protocol_one_time_prekeys", "protocol_pq_prekeys", "protocol_signed_prekeys", "protocol_identity"] as const;
  const device = up.deviceId;
  if (up.replaceAll) {
    // Only this device's keys. The account identity is shared by all of the
    // account's devices; only the first device ever replaces it.
    for (const table of tables) {
      if (table === "protocol_identity") {
        if (device !== 1) continue;
        const { error } = await db.from(table).delete().eq("user_id", userId);
        if (error) throw new Error(`${table}: ${error.message}`);
      } else {
        const { error } = await db.from(table).delete().eq("user_id", userId).eq("device_id", device);
        if (error) throw new Error(`${table}: ${error.message}`);
      }
    }
  }
  if (up.identity && device === 1) {
    const { error } = await db.from("protocol_identity").upsert({
      user_id: userId,
      identity_key: up.identity.identityKey,
      signing_key: up.identity.signingKey,
      identity_signature: up.identity.identitySignature,
      updated_at: new Date().toISOString(),
    });
    if (error) throw new Error(`protocol_identity: ${error.message}`);
  }
  // Delete rotated keys before inserting, so the per-account limits never trip.
  if (up.deleteSignedPrekeyIds.length) {
    await db.from("protocol_signed_prekeys").delete().eq("user_id", userId).eq("device_id", device).in("key_id", up.deleteSignedPrekeyIds);
  }
  if (up.deletePqPrekeyIds.length) {
    await db.from("protocol_pq_prekeys").delete().eq("user_id", userId).eq("device_id", device).in("key_id", up.deletePqPrekeyIds);
  }
  const inserts: [string, Record<string, unknown>[]][] = [
    ["protocol_signed_prekeys", up.signedPrekeys.map((k) => ({ user_id: userId, device_id: device, key_id: k.id, public_key: k.publicKey, signature: k.signature }))],
    ["protocol_pq_prekeys", up.pqPrekeys.map((k) => ({ user_id: userId, device_id: device, key_id: k.id, public_key: k.publicKey, signature: k.signature, one_time: k.oneTime }))],
    ["protocol_one_time_prekeys", up.oneTimePrekeys.map((k) => ({ user_id: userId, device_id: device, key_id: k.id, public_key: k.publicKey }))],
  ];
  for (const [table, rows] of inserts) {
    for (let i = 0; i < rows.length; i += 25) {
      const { error } = await db.from(table).insert(rows.slice(i, i + 25));
      if (error) throw new Error(`${table}: ${error.message}`);
    }
  }
}

/** Every change to the device key file goes through here, one at a time:
 * the background refill and the consumption of used prekeys must never
 * overwrite each other's work. */
let keyFileLock: Promise<unknown> = Promise.resolve();
export function withDeviceKeysLock<T>(task: () => Promise<T>): Promise<T> {
  const next = keyFileLock.catch(() => undefined).then(task);
  keyFileLock = next;
  return next;
}

let syncing: Promise<void> | null = null;

/**
 * Called once per app start after the v0 key pair is ready. Never throws:
 * a failure is logged and retried on the next start. Not on the web, which
 * has no Secret Chats.
 */
export function syncProtocolKeys(userId: string, identity: { publicKey: string; secretKey: string }): Promise<void> {
  if (Platform.OS === "web") return Promise.resolve();
  if (syncing) return syncing;
  syncing = withDeviceKeysLock(async () => {
    try {
      const existingStore = await loadDeviceKeys(userId);
      const deviceId = existingStore?.deviceId ?? 1;
      const { data: counts, error } = await db.rpc("my_prekey_counts", { p_device: deviceId });
      if (error || !counts) throw new Error(error?.message ?? "no counts");
      const server = counts as { hasIdentity: boolean; oneTime: number; pqOneTime: number };
      const { store, upload: up } = await maintainDeviceKeys(
        existingStore,
        { publicKey: naclUtil.decodeBase64(identity.publicKey), secretKey: naclUtil.decodeBase64(identity.secretKey) },
        server,
        jsKem
      );
      // Private halves first: a key the server hands out must already exist here.
      await saveDeviceKeys(userId, store);
      await upload(userId, up);
    } catch (error) {
      console.warn("[protocolKeys] sync failed, will retry next start:", String(error));
    } finally {
      syncing = null;
    }
  });
  return syncing;
}
