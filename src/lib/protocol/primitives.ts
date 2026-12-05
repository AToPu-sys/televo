// Televo Protocol v1: the building blocks. Every function here is a thin,
// named wrapper over an audited library, so the protocol files read like the
// specification (docs/televo-protocol/README.md, section 3).

import { xchacha20poly1305 } from "@noble/ciphers/chacha";
import { hkdf } from "@noble/hashes/hkdf";
import { hmac } from "@noble/hashes/hmac";
import { sha256, sha512 } from "@noble/hashes/sha2";
import nacl from "tweetnacl";
import naclUtil from "tweetnacl-util";

export const PROTOCOL_NAME = "TelevoProtocol_v1";

export const INFO = {
  pqxdh: "TelevoProtocol_v1_PQXDH_X25519_SHA-256_ML-KEM-768",
  ratchet: "TelevoProtocol_v1_Ratchet",
  message: "TelevoProtocol_v1_Message",
  identitySignature: "TelevoProtocol_v1_IK",
  signedPrekeySignature: "TelevoProtocol_v1_SPK",
  pqPrekeySignature: "TelevoProtocol_v1_PQPK",
} as const;

// ---------------------------------------------------------------- bytes

export const utf8 = (text: string): Uint8Array => naclUtil.decodeUTF8(text);
export const fromUtf8 = (bytes: Uint8Array): string => naclUtil.encodeUTF8(bytes);
export const b64 = (bytes: Uint8Array): string => naclUtil.encodeBase64(bytes);
export const unb64 = (text: string): Uint8Array => naclUtil.decodeBase64(text);

export function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Overwrites secret material in place once it is no longer needed. JS can
 * still have copied it elsewhere; this only shortens how long it lingers. */
export function wipe(...arrays: (Uint8Array | null | undefined)[]): void {
  for (const array of arrays) array?.fill(0);
}

export const randomBytes = (n: number): Uint8Array => nacl.randomBytes(n);

// ---------------------------------------------------------------- padding

/** Message lengths are rounded up so the server cannot tell "ok" from a long
 * letter (specification, section 7.4): to 64, 128, 256, 512 or 1024 bytes,
 * then to the next multiple of 1024. ISO/IEC 7816-4 style: 0x80, then zeros. */
export function padPlaintext(data: Uint8Array): Uint8Array {
  const needed = data.length + 1;
  let size = 64;
  while (size < needed && size < 1024) size *= 2;
  if (size < needed) size = Math.ceil(needed / 1024) * 1024;
  const out = new Uint8Array(size);
  out.set(data);
  out[data.length] = 0x80;
  return out;
}

export function unpadPlaintext(padded: Uint8Array): Uint8Array | null {
  let i = padded.length - 1;
  while (i >= 0 && padded[i] === 0) i--;
  if (i < 0 || padded[i] !== 0x80) return null;
  return padded.slice(0, i);
}

// ---------------------------------------------------------------- X25519

export type DhKeyPair = { publicKey: Uint8Array; secretKey: Uint8Array };

export function generateDhKeyPair(): DhKeyPair {
  const pair = nacl.box.keyPair();
  return { publicKey: pair.publicKey, secretKey: pair.secretKey };
}

/** Raw X25519. Rejects an all-zero result (a low-order public key), which
 * would otherwise make the "shared" secret known to anyone. */
export function dh(secretKey: Uint8Array, publicKey: Uint8Array): Uint8Array {
  if (publicKey.length !== 32) throw new Error("X25519 public key must be 32 bytes");
  const out = nacl.scalarMult(secretKey, publicKey);
  if (out.every((b) => b === 0)) throw new Error("X25519 produced an all-zero shared secret");
  return out;
}

// ---------------------------------------------------------------- Ed25519

export type SigningKeyPair = { publicKey: Uint8Array; secretKey: Uint8Array };

export function generateSigningKeyPair(): SigningKeyPair {
  const pair = nacl.sign.keyPair();
  return { publicKey: pair.publicKey, secretKey: pair.secretKey };
}

export function sign(secretKey: Uint8Array, context: string, message: Uint8Array): Uint8Array {
  return nacl.sign.detached(concat(utf8(context), message), secretKey);
}

export function verify(publicKey: Uint8Array, context: string, message: Uint8Array, signature: Uint8Array): boolean {
  try {
    return nacl.sign.detached.verify(concat(utf8(context), message), signature, publicKey);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- KDFs

export function hkdfSha256(ikm: Uint8Array, salt: Uint8Array, info: string, length: number): Uint8Array {
  return hkdf(sha256, ikm, salt, utf8(info), length);
}

export const ZERO_SALT = new Uint8Array(32);

/** KDF_RK of the Double Ratchet: a new root key and a new chain key. */
export function kdfRoot(rootKey: Uint8Array, input: Uint8Array): { rootKey: Uint8Array; chainKey: Uint8Array } {
  const out = hkdfSha256(input, rootKey, INFO.ratchet, 64);
  return { rootKey: out.slice(0, 32), chainKey: out.slice(32, 64) };
}

/** KDF_CK of the Double Ratchet: this message's key and the next chain key. */
export function kdfChain(chainKey: Uint8Array): { messageKey: Uint8Array; chainKey: Uint8Array } {
  return {
    messageKey: hmac(sha256, chainKey, new Uint8Array([0x01])),
    chainKey: hmac(sha256, chainKey, new Uint8Array([0x02])),
  };
}

export const sha256Bytes = (data: Uint8Array): Uint8Array => sha256(data);
export const sha512Bytes = (data: Uint8Array): Uint8Array => sha512(data);

// ---------------------------------------------------------------- AEAD

/** Each message key encrypts exactly one message, so the key and nonce are
 * both derived from it (specification, section 7.3). */
function messageCipher(messageKey: Uint8Array, associatedData: Uint8Array) {
  const material = hkdfSha256(messageKey, ZERO_SALT, INFO.message, 56);
  const cipher = xchacha20poly1305(material.slice(0, 32), material.slice(32, 56), associatedData);
  return { cipher, material };
}

export function aeadSeal(messageKey: Uint8Array, plaintext: Uint8Array, associatedData: Uint8Array): Uint8Array {
  const { cipher, material } = messageCipher(messageKey, associatedData);
  const out = cipher.encrypt(plaintext);
  wipe(material);
  return out;
}

/** Null when the key is wrong or anything (ciphertext or header) changed. */
export function aeadOpen(messageKey: Uint8Array, ciphertext: Uint8Array, associatedData: Uint8Array): Uint8Array | null {
  const { cipher, material } = messageCipher(messageKey, associatedData);
  try {
    return cipher.decrypt(ciphertext);
  } catch {
    return null;
  } finally {
    wipe(material);
  }
}
