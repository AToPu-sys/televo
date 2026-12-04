// ML-KEM-768 behind a small interface, so the protocol does not care whether
// CryptoKit (iOS 26+, through expo-televo-crypto) or crystals-kyber-js does
// the work. The app wires in the native one; tests use the JS one.

import { MlKem768 } from "crystals-kyber-js";

export type KemKeyPair = { publicKey: Uint8Array; secretKey: Uint8Array };

export interface Kem {
  generateKeyPair(): Promise<KemKeyPair>;
  encapsulate(publicKey: Uint8Array): Promise<{ ciphertext: Uint8Array; sharedSecret: Uint8Array }>;
  decapsulate(ciphertext: Uint8Array, secretKey: Uint8Array): Promise<Uint8Array>;
}

export const ML_KEM_768_PUBLIC_KEY_BYTES = 1184;
export const ML_KEM_768_CIPHERTEXT_BYTES = 1088;

/** Pure-JS ML-KEM-768 (FIPS 203), available on every platform. */
export const jsKem: Kem = {
  async generateKeyPair() {
    const [publicKey, secretKey] = await new MlKem768().generateKeyPair();
    return { publicKey, secretKey };
  },
  async encapsulate(publicKey) {
    if (publicKey.length !== ML_KEM_768_PUBLIC_KEY_BYTES) throw new Error("ML-KEM-768 public key has the wrong length");
    const [ciphertext, sharedSecret] = await new MlKem768().encap(publicKey);
    return { ciphertext, sharedSecret };
  },
  async decapsulate(ciphertext, secretKey) {
    if (ciphertext.length !== ML_KEM_768_CIPHERTEXT_BYTES) throw new Error("ML-KEM-768 ciphertext has the wrong length");
    return new MlKem768().decap(ciphertext, secretKey);
  },
};
