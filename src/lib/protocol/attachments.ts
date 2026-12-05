// Televo Protocol 1.0: files, photos and voice messages (specification,
// part 5). Each file gets its own random key. The file is encrypted with it
// and uploaded; the key and the file's SHA-256 travel inside the (already
// end-to-end encrypted) message. The server stores a blob it cannot read and
// cannot swap: a changed file fails the hash check.

import { xchacha20poly1305 } from "@noble/ciphers/chacha";

import { b64, bytesEqual, randomBytes, sha256Bytes, unb64 } from "./primitives";
import { ProtocolError } from "./pqxdh";

/** Goes inside the encrypted message, next to the file's storage path. */
export type AttachmentKey = { key: string; sha256: string; size: number };

export function encryptAttachment(plain: Uint8Array): { blob: Uint8Array; attachmentKey: AttachmentKey } {
  const key = randomBytes(32);
  const nonce = randomBytes(24);
  const sealed = xchacha20poly1305(key, nonce).encrypt(plain);
  const blob = new Uint8Array(24 + sealed.length);
  blob.set(nonce);
  blob.set(sealed, 24);
  return { blob, attachmentKey: { key: b64(key), sha256: b64(sha256Bytes(blob)), size: plain.length } };
}

export function decryptAttachment(blob: Uint8Array, attachmentKey: AttachmentKey): Uint8Array {
  if (!bytesEqual(sha256Bytes(blob), unb64(attachmentKey.sha256))) throw new ProtocolError("file was changed");
  try {
    const plain = xchacha20poly1305(unb64(attachmentKey.key), blob.slice(0, 24)).decrypt(blob.slice(24));
    if (plain.length !== attachmentKey.size) throw new Error("size");
    return plain;
  } catch {
    throw new ProtocolError("file failed to decrypt");
  }
}
