// Televo Protocol v1: this device's private key material and its upkeep
// (specification, section 4). Pure logic: the caller loads and saves the
// store (see src/lib/protocolKeys.ts) and talks to the server.

import type { Kem } from "./kem";
import {
  createOneTimePrekeys,
  createPqPrekey,
  createSignedPrekey,
  signIdentity,
  type IdentityKeys,
  type PrekeyLookup,
} from "./pqxdh";
import { b64, generateSigningKeyPair, unb64, type DhKeyPair } from "./primitives";

export const PREKEY_ROTATION_MS = 7 * 24 * 60 * 60 * 1000;
export const PREKEY_GRACE_MS = 14 * 24 * 60 * 60 * 1000; // kept after rotation, for late first messages
export const ONE_TIME_BATCH = 100;
export const ONE_TIME_REFILL_BELOW = 20;
export const PQ_ONE_TIME_BATCH = 50;
export const PQ_ONE_TIME_REFILL_BELOW = 10;
const MAX_LOCAL_ONE_TIME = 400;
const MAX_LOCAL_PQ_ONE_TIME = 200;

type Pair = { publicKey: string; secretKey: string };

export type StoredDeviceKeys = {
  version: 3;
  /** This device's number within the account (1 = the first device). */
  deviceId: number;
  identityPublicKey: string; // must match the account identity key this store was made for
  signing: Pair;
  signedPrekeys: (Pair & { id: number; signature: string; createdAt: number })[];
  pqPrekeys: (Pair & { id: number; signature: string; oneTime: boolean; createdAt: number })[];
  oneTimePrekeys: (Pair & { id: number; createdAt: number })[];
  nextId: number;
};

/** Public rows to send to the server, and server rows to delete. */
export type KeyUpload = {
  deviceId: number;
  /** Delete every server row of this account first (new store, or the
   * server lost the identity): ids start over, so old rows would collide. */
  replaceAll: boolean;
  identity: { identityKey: string; signingKey: string; identitySignature: string } | null;
  signedPrekeys: { id: number; publicKey: string; signature: string }[];
  pqPrekeys: { id: number; publicKey: string; signature: string; oneTime: boolean }[];
  oneTimePrekeys: { id: number; publicKey: string }[];
  deleteSignedPrekeyIds: number[];
  deletePqPrekeyIds: number[];
};

export type ServerCounts = { hasIdentity: boolean; oneTime: number; pqOneTime: number };

const pair = (p: { publicKey: Uint8Array; secretKey: Uint8Array }): Pair => ({ publicKey: b64(p.publicKey), secretKey: b64(p.secretKey) });
const raw = (p: Pair) => ({ publicKey: unb64(p.publicKey), secretKey: unb64(p.secretKey) });

export function identityKeysOf(store: StoredDeviceKeys, identity: DhKeyPair): IdentityKeys {
  return { identity, signing: raw(store.signing) };
}

/** Gives the event loop a turn between expensive key generations, so a first
 * launch does not freeze the interface while ML-KEM keys are made. */
const breathe = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

async function addSignedPrekey(store: StoredDeviceKeys, keys: IdentityKeys, now: number) {
  const spk = createSignedPrekey(keys, store.nextId++, store.deviceId);
  const row = { id: spk.id, ...pair(spk.keyPair), signature: b64(spk.signature), createdAt: now };
  store.signedPrekeys.push(row);
  return { id: row.id, publicKey: row.publicKey, signature: row.signature };
}

async function addPqPrekeys(store: StoredDeviceKeys, keys: IdentityKeys, kem: Kem, count: number, oneTime: boolean, now: number) {
  const added: KeyUpload["pqPrekeys"] = [];
  for (let i = 0; i < count; i++) {
    const pq = await createPqPrekey(keys, kem, store.nextId++, oneTime, store.deviceId);
    const row = { id: pq.id, ...pair(pq.keyPair), signature: b64(pq.signature), oneTime, createdAt: now };
    store.pqPrekeys.push(row);
    added.push({ id: row.id, publicKey: row.publicKey, signature: row.signature, oneTime });
    if (i % 5 === 4) await breathe();
  }
  return added;
}

function addOneTimePrekeys(store: StoredDeviceKeys, count: number, now: number) {
  const created = createOneTimePrekeys(store.nextId, count);
  store.nextId += count;
  for (const k of created) store.oneTimePrekeys.push({ id: k.id, ...pair(k.keyPair), createdAt: now });
  return created.map((k) => ({ id: k.id, publicKey: b64(k.keyPair.publicKey) }));
}

const newest = <T extends { createdAt: number; id: number }>(rows: T[]) =>
  rows.reduce<T | null>((best, r) => (!best || r.createdAt > best.createdAt || (r.createdAt === best.createdAt && r.id > best.id) ? r : best), null);

/**
 * Brings the store up to date and says what the server needs. Call it on
 * every app start (and after a bundle was claimed, if the app learns of it).
 * A different identity key (reinstall, new v0 key) starts over.
 */
export async function maintainDeviceKeys(
  existing: StoredDeviceKeys | null,
  identity: DhKeyPair,
  server: ServerCounts,
  kem: Kem,
  now: number = Date.now(),
  options: { deviceId?: number; signing?: { publicKey: Uint8Array; secretKey: Uint8Array } } = {}
): Promise<{ store: StoredDeviceKeys; upload: KeyUpload }> {
  const identityPublicKey = b64(identity.publicKey);
  const deviceId = options.deviceId ?? existing?.deviceId ?? 1;
  // Older stores signed prekeys without the device id and key id: start over.
  const fresh =
    !existing || existing.version !== 3 || existing.identityPublicKey !== identityPublicKey || existing.deviceId !== deviceId;
  const store: StoredDeviceKeys = fresh
    ? {
        version: 3,
        deviceId,
        identityPublicKey,
        // A linked device receives the account's signing key; the first device makes it.
        signing: pair(options.signing ?? (existing?.identityPublicKey === identityPublicKey && existing?.signing ? raw(existing.signing) : generateSigningKeyPair())),
        signedPrekeys: [],
        pqPrekeys: [],
        oneTimePrekeys: [],
        nextId: 1,
      }
    : JSON.parse(JSON.stringify(existing));
  const keys = identityKeysOf(store, identity);
  const upload: KeyUpload = {
    deviceId: store.deviceId,
    replaceAll: false,
    identity: null,
    signedPrekeys: [],
    pqPrekeys: [],
    oneTimePrekeys: [],
    deleteSignedPrekeyIds: [],
    deletePqPrekeyIds: [],
  };

  // Signed prekey and last-resort post-quantum prekey: create, or rotate weekly.
  const spk = newest(store.signedPrekeys);
  if (!spk || now - spk.createdAt >= PREKEY_ROTATION_MS) upload.signedPrekeys.push(await addSignedPrekey(store, keys, now));
  const lastResort = newest(store.pqPrekeys.filter((k) => !k.oneTime));
  if (!lastResort || now - lastResort.createdAt >= PREKEY_ROTATION_MS) {
    upload.pqPrekeys.push(...(await addPqPrekeys(store, keys, kem, 1, false, now)));
  }

  // Old rotated keys: gone from the server, and from the device after the grace period.
  const currentSpk = newest(store.signedPrekeys)!;
  const currentLastResort = newest(store.pqPrekeys.filter((k) => !k.oneTime))!;
  for (const k of store.signedPrekeys) if (k.id !== currentSpk.id) upload.deleteSignedPrekeyIds.push(k.id);
  for (const k of store.pqPrekeys) if (!k.oneTime && k.id !== currentLastResort.id) upload.deletePqPrekeyIds.push(k.id);
  store.signedPrekeys = store.signedPrekeys.filter((k) => k.id === currentSpk.id || now - k.createdAt < PREKEY_ROTATION_MS + PREKEY_GRACE_MS);
  store.pqPrekeys = store.pqPrekeys.filter(
    (k) => k.oneTime || k.id === currentLastResort.id || now - k.createdAt < PREKEY_ROTATION_MS + PREKEY_GRACE_MS
  );

  if (fresh || !server.hasIdentity) {
    // Publish everything current: a new store, or a server that lost our rows.
    upload.replaceAll = true;
    upload.identity = {
      identityKey: identityPublicKey,
      signingKey: store.signing.publicKey,
      identitySignature: b64(signIdentity(keys)),
    };
    upload.signedPrekeys = [{ id: currentSpk.id, publicKey: currentSpk.publicKey, signature: currentSpk.signature }];
    const pqLast = { id: currentLastResort.id, publicKey: currentLastResort.publicKey, signature: currentLastResort.signature, oneTime: false };
    store.oneTimePrekeys = [];
    store.pqPrekeys = store.pqPrekeys.filter((k) => !k.oneTime);
    upload.oneTimePrekeys = addOneTimePrekeys(store, ONE_TIME_BATCH, now);
    upload.pqPrekeys = [pqLast, ...(await addPqPrekeys(store, keys, kem, PQ_ONE_TIME_BATCH, true, now))];
    upload.deleteSignedPrekeyIds = [];
    upload.deletePqPrekeyIds = [];
  } else {
    if (server.oneTime < ONE_TIME_REFILL_BELOW) upload.oneTimePrekeys = addOneTimePrekeys(store, ONE_TIME_BATCH - server.oneTime, now);
    if (server.pqOneTime < PQ_ONE_TIME_REFILL_BELOW) {
      upload.pqPrekeys.push(...(await addPqPrekeys(store, keys, kem, PQ_ONE_TIME_BATCH - server.pqOneTime, true, now)));
    }
  }

  // One-time keys someone claimed but never used pile up on the device: keep the newest.
  store.oneTimePrekeys = store.oneTimePrekeys.slice(-MAX_LOCAL_ONE_TIME);
  const pqOneTime = store.pqPrekeys.filter((k) => k.oneTime).slice(-MAX_LOCAL_PQ_ONE_TIME);
  store.pqPrekeys = [...store.pqPrekeys.filter((k) => !k.oneTime), ...pqOneTime];
  return { store, upload };
}

/** Where respondToHandshake looks up the private halves. */
export function prekeyLookup(store: StoredDeviceKeys): PrekeyLookup {
  return {
    signedPrekey: (id) => {
      const k = store.signedPrekeys.find((x) => x.id === id);
      return k ? raw(k) : null;
    },
    pqPrekey: (id) => {
      const k = store.pqPrekeys.find((x) => x.id === id);
      return k ? { secretKey: unb64(k.secretKey) } : null;
    },
    oneTimePrekey: (id) => {
      const k = store.oneTimePrekeys.find((x) => x.id === id);
      return k ? raw(k) : null;
    },
  };
}

/** One-time keys are deleted the moment a chat that used them is opened. */
export function consumePrekeys(
  store: StoredDeviceKeys,
  used: { oneTimePrekeyId: number | null; pqPrekeyId: number }
): StoredDeviceKeys {
  return {
    ...store,
    oneTimePrekeys: store.oneTimePrekeys.filter((k) => k.id !== used.oneTimePrekeyId),
    pqPrekeys: store.pqPrekeys.filter((k) => !(k.oneTime && k.id === used.pqPrekeyId)),
  };
}
