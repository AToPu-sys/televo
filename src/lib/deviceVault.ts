// The device vault key: 32 random bytes kept in the Keychain / Keystore with
// device-only access, used to seal data this device stores on disk (the local
// copy of chats, the outbox, the chat list cache, Televo Protocol keys and
// history). A copy of the files without this phone's Keychain is unreadable,
// including from a backup or a stolen, unlocked-once device's file dump.

import { xchacha20poly1305 } from "@noble/ciphers/chacha";
import * as SecureStore from "expo-secure-store";
import nacl from "tweetnacl";
import naclUtil from "tweetnacl-util";

const VAULT_KEY_ID = "televo.protocol.vault-key"; // name kept: existing installs already have it
const SEALED_PREFIX = "tv1:";

let cached: Promise<Uint8Array> | null = null;

export function vaultKey(): Promise<Uint8Array> {
  if (!cached) {
    cached = (async () => {
      const stored = await SecureStore.getItemAsync(VAULT_KEY_ID);
      if (stored) return naclUtil.decodeBase64(stored);
      const key = nacl.randomBytes(32);
      await SecureStore.setItemAsync(VAULT_KEY_ID, naclUtil.encodeBase64(key), {
        keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
      });
      return key;
    })().catch((error) => {
      cached = null;
      throw error;
    });
  }
  return cached;
}

export async function sealBytes(plain: Uint8Array): Promise<Uint8Array> {
  const nonce = nacl.randomBytes(24);
  const box = xchacha20poly1305(await vaultKey(), nonce).encrypt(plain);
  const out = new Uint8Array(24 + box.length);
  out.set(nonce);
  out.set(box, 24);
  return out;
}

export async function openBytes(sealed: Uint8Array): Promise<Uint8Array> {
  return xchacha20poly1305(await vaultKey(), sealed.slice(0, 24)).decrypt(sealed.slice(24));
}

/** Text sealed for storage on this device. */
export async function sealText(text: string): Promise<string> {
  return SEALED_PREFIX + naclUtil.encodeBase64(await sealBytes(naclUtil.decodeUTF8(text)));
}

/** Opens text from sealText. Anything without the prefix was written before
 * sealing existed and is returned as is (it is re-sealed on its next write). */
export async function openText(stored: string): Promise<string> {
  if (!stored.startsWith(SEALED_PREFIX)) return stored;
  return naclUtil.encodeUTF8(await openBytes(naclUtil.decodeBase64(stored.slice(SEALED_PREFIX.length))));
}
