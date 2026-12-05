// Televo Protocol 1.0: linking a new device to an account (specification,
// part 3).
//
// One account has one identity (IK + IKsig) on all of its devices; each
// device has its own prekeys, signed with IKsig together with its device id.
// So the server cannot add a device of its own to someone's account: it would
// need IKsig to sign that device's prekeys, and IKsig never leaves the
// person's devices except through this hand-over.
//
// Hand-over: the new device shows a QR code with fresh one-use X25519 and
// ML-KEM-768 public keys. An existing device scans it (the camera is the
// trusted channel, so these keys are authentic), seals the account keys to
// them with a hybrid key agreement, and sends the sealed box through the
// server. Only the new device can open it.

import type { Kem } from "./kem";
import {
  aeadOpen,
  aeadSeal,
  b64,
  concat,
  dh,
  fromUtf8,
  generateDhKeyPair,
  hkdfSha256,
  sha256Bytes,
  unb64,
  utf8,
  wipe,
  ZERO_SALT,
  type DhKeyPair,
} from "./primitives";
import { ProtocolError, type IdentityKeys } from "./pqxdh";

const LINK_INFO = "TelevoProtocol_1.0_DeviceLink";

/** Kept only on the new device until the hand-over arrives. */
export type LinkRequestSecrets = { dh: DhKeyPair; kem: { publicKey: Uint8Array; secretKey: Uint8Array } };

/** What the QR code carries (base64 fields). */
export type LinkRequest = { v: 1; dh: string; kem: string };

export type SealedLink = { v: 1; ek: string; ct: string; box: string };

/** What the new device receives: the account identity and its device id. */
export type LinkPayload = {
  identity: { publicKey: string; secretKey: string };
  signing: { publicKey: string; secretKey: string };
  deviceId: number;
  accountId: string;
};

export async function createLinkRequest(kem: Kem): Promise<{ request: LinkRequest; secrets: LinkRequestSecrets }> {
  const dhPair = generateDhKeyPair();
  const kemPair = await kem.generateKeyPair();
  return { request: { v: 1, dh: b64(dhPair.publicKey), kem: b64(kemPair.publicKey) }, secrets: { dh: dhPair, kem: kemPair } };
}

function linkKey(dhOut: Uint8Array, kemOut: Uint8Array): Uint8Array {
  const ikm = concat(dhOut, kemOut);
  const key = hkdfSha256(ikm, ZERO_SALT, LINK_INFO, 32);
  wipe(ikm, dhOut, kemOut);
  return key;
}

/** A six-digit code both screens show, so the person can see they link the
 * device they are holding (the QR scan already authenticates; this is for
 * the person, not for the cryptography). */
export function linkCode(request: LinkRequest): string {
  const digest = sha256Bytes(concat(unb64(request.dh), unb64(request.kem)));
  const n = ((digest[0] << 16) | (digest[1] << 8) | digest[2]) % 1_000_000;
  return n.toString().padStart(6, "0");
}

/** A second six-digit code computed from the sealed hand-over itself. The
 * old device shows the code of the box it sent; the new device shows the
 * code of the box it received. They match only if nobody swapped the box in
 * transit, so someone who saw the QR code (a screen recording, say) cannot
 * slip their own identity to the new device unnoticed. The new device must
 * not use the keys until the person confirms the codes match. */
export function sealedLinkCode(sealed: SealedLink): string {
  const digest = sha256Bytes(concat(utf8(LINK_INFO), unb64(sealed.ek), unb64(sealed.ct), unb64(sealed.box)));
  const n = ((digest[0] << 16) | (digest[1] << 8) | digest[2]) % 1_000_000;
  return n.toString().padStart(6, "0");
}

/** On the existing device, after scanning the new device's QR code. */
export async function sealLink(request: LinkRequest, keys: IdentityKeys, deviceId: number, accountId: string, kem: Kem): Promise<SealedLink> {
  if (request.v !== 1) throw new ProtocolError("unknown link request version");
  const ephemeral = generateDhKeyPair();
  const { ciphertext, sharedSecret } = await kem.encapsulate(unb64(request.kem));
  const key = linkKey(dh(ephemeral.secretKey, unb64(request.dh)), sharedSecret);
  const payload: LinkPayload = {
    identity: { publicKey: b64(keys.identity.publicKey), secretKey: b64(keys.identity.secretKey) },
    signing: { publicKey: b64(keys.signing.publicKey), secretKey: b64(keys.signing.secretKey) },
    deviceId,
    accountId,
  };
  const ad = concat(utf8(LINK_INFO), unb64(request.dh), unb64(request.kem));
  const box = aeadSeal(key, utf8(JSON.stringify(payload)), ad);
  wipe(key, ephemeral.secretKey);
  return { v: 1, ek: b64(ephemeral.publicKey), ct: b64(ciphertext), box: b64(box) };
}

/** On the new device. Throws if the box was not made for this request. */
export async function openLink(sealed: SealedLink, secrets: LinkRequestSecrets, kem: Kem): Promise<{ keys: IdentityKeys; deviceId: number; accountId: string }> {
  const kemOut = await kem.decapsulate(unb64(sealed.ct), secrets.kem.secretKey);
  const key = linkKey(dh(secrets.dh.secretKey, unb64(sealed.ek)), kemOut);
  const ad = concat(utf8(LINK_INFO), secrets.dh.publicKey, secrets.kem.publicKey);
  const opened = aeadOpen(key, unb64(sealed.box), ad);
  wipe(key);
  if (!opened) throw new ProtocolError("this link was not made for this device");
  const payload = JSON.parse(fromUtf8(opened)) as LinkPayload;
  wipe(opened);
  return {
    keys: {
      identity: { publicKey: unb64(payload.identity.publicKey), secretKey: unb64(payload.identity.secretKey) },
      signing: { publicKey: unb64(payload.signing.publicKey), secretKey: unb64(payload.signing.secretKey) },
    },
    deviceId: payload.deviceId,
    accountId: payload.accountId,
  };
}

// ------------------------------------------------------------ fan-out

/** Address of one device: "<account id>.<device id>". */
export const deviceAddress = (accountId: string, deviceId: number) => `${accountId}.${deviceId}`;

/**
 * messages.body for a 1.0 Secret Chat: one ratchet message per device,
 * including the sender's own other devices (specification, part 3). Each
 * device reads only its own entry.
 */
export type MultiDeviceBody<T> = { v: 1; to: Record<string, T> };

export function multiDeviceBody<T>(perDevice: Record<string, T>): MultiDeviceBody<T> {
  if (Object.keys(perDevice).length === 0) throw new ProtocolError("a message needs at least one recipient device");
  return { v: 1, to: perDevice };
}

export function entryFor<T>(body: MultiDeviceBody<T>, accountId: string, deviceId: number): T | null {
  return body.to[deviceAddress(accountId, deviceId)] ?? null;
}
