import {
  acceptSession,
  bundleFor,
  consumePrekeys,
  encrypt,
  identityKeysOf,
  jsKem,
  maintainDeviceKeys,
  ONE_TIME_BATCH,
  PQ_ONE_TIME_BATCH,
  prekeyLookup,
  PREKEY_GRACE_MS,
  PREKEY_ROTATION_MS,
  startSession,
  verifyBundle,
  createIdentity,
  type StoredDeviceKeys,
} from "..";
import { generateDhKeyPair, unb64 } from "../primitives";

jest.setTimeout(120_000);
const CHAT = "c0ffee00-0000-4000-8000-000000000001";
const NONE = { hasIdentity: false, oneTime: 0, pqOneTime: 0 };

/** A bundle as the server would hand it out from what the device uploaded. */
function bundleFrom(store: StoredDeviceKeys, upload: Awaited<ReturnType<typeof maintainDeviceKeys>>["upload"]) {
  const spk = upload.signedPrekeys[0];
  const pq = upload.pqPrekeys.find((k) => k.oneTime)!;
  const opk = upload.oneTimePrekeys[0];
  return {
    deviceId: store.deviceId,
    identityKey: unb64(upload.identity!.identityKey),
    signingKey: unb64(upload.identity!.signingKey),
    identitySignature: unb64(upload.identity!.identitySignature),
    signedPrekey: { id: spk.id, publicKey: unb64(spk.publicKey), signature: unb64(spk.signature) },
    pqPrekey: { id: pq.id, publicKey: unb64(pq.publicKey), signature: unb64(pq.signature), oneTime: true },
    oneTimePrekey: { id: opk.id, publicKey: unb64(opk.publicKey) },
  };
}

it("creates and publishes a full key set, and the published bundle opens a chat", async () => {
  const identity = generateDhKeyPair();
  const now = 1_800_000_000_000;
  const { store, upload } = await maintainDeviceKeys(null, identity, NONE, jsKem, now);
  expect(upload.replaceAll).toBe(true);
  expect(upload.identity).not.toBeNull();
  expect(upload.signedPrekeys).toHaveLength(1);
  expect(upload.oneTimePrekeys).toHaveLength(ONE_TIME_BATCH);
  expect(upload.pqPrekeys.filter((k) => k.oneTime)).toHaveLength(PQ_ONE_TIME_BATCH);
  expect(upload.pqPrekeys.filter((k) => !k.oneTime)).toHaveLength(1);
  // Every id is unique, so the server's primary keys never collide.
  const ids = [...store.signedPrekeys, ...store.pqPrekeys, ...store.oneTimePrekeys].map((k) => k.id);
  expect(new Set(ids).size).toBe(ids.length);

  const bundle = bundleFrom(store, upload);
  expect(() => verifyBundle(bundle)).not.toThrow();

  const alice = createIdentity();
  const a = await startSession(alice, bundle, jsKem, CHAT);
  const first = encrypt(a, "hello bob").message;
  const bobKeys = identityKeysOf(store, identity);
  const opened = await acceptSession(bobKeys, prekeyLookup(store), first, jsKem, CHAT, alice.identity.publicKey, new Set());
  expect(opened.plaintext).toBe("hello bob");

  const after = consumePrekeys(store, opened.usedPrekeys);
  expect(after.oneTimePrekeys.find((k) => k.id === bundle.oneTimePrekey.id)).toBeUndefined();
  expect(after.pqPrekeys.find((k) => k.id === bundle.pqPrekey.id)).toBeUndefined();
});

it("does nothing when everything is fresh and stocked", async () => {
  const identity = generateDhKeyPair();
  const now = 1_800_000_000_000;
  const { store } = await maintainDeviceKeys(null, identity, NONE, jsKem, now);
  const { upload } = await maintainDeviceKeys(store, identity, { hasIdentity: true, oneTime: 80, pqOneTime: 40 }, jsKem, now + 1000);
  expect(upload.replaceAll).toBe(false);
  expect(upload.identity).toBeNull();
  expect(upload.signedPrekeys).toHaveLength(0);
  expect(upload.pqPrekeys).toHaveLength(0);
  expect(upload.oneTimePrekeys).toHaveLength(0);
});

it("refills one-time keys and rotates prekeys weekly, keeping old ones for a grace period", async () => {
  const identity = generateDhKeyPair();
  let now = 1_800_000_000_000;
  let { store } = await maintainDeviceKeys(null, identity, NONE, jsKem, now);
  const firstSpk = store.signedPrekeys[0].id;

  now += PREKEY_ROTATION_MS + 1;
  const rotated = await maintainDeviceKeys(store, identity, { hasIdentity: true, oneTime: 5, pqOneTime: 3 }, jsKem, now);
  expect(rotated.upload.signedPrekeys).toHaveLength(1);
  expect(rotated.upload.deleteSignedPrekeyIds).toContain(firstSpk);
  expect(rotated.upload.oneTimePrekeys).toHaveLength(ONE_TIME_BATCH - 5);
  expect(rotated.upload.pqPrekeys.filter((k) => k.oneTime)).toHaveLength(PQ_ONE_TIME_BATCH - 3);
  store = rotated.store;
  expect(store.signedPrekeys.find((k) => k.id === firstSpk)).toBeDefined(); // still on the device

  now += PREKEY_GRACE_MS + 1;
  store = (await maintainDeviceKeys(store, identity, { hasIdentity: true, oneTime: 80, pqOneTime: 40 }, jsKem, now)).store;
  expect(store.signedPrekeys.find((k) => k.id === firstSpk)).toBeUndefined(); // gone after the grace period
});

it("starts over when the identity key changes or the server lost the identity", async () => {
  const now = 1_800_000_000_000;
  const { store } = await maintainDeviceKeys(null, generateDhKeyPair(), NONE, jsKem, now);
  const otherIdentity = await maintainDeviceKeys(store, generateDhKeyPair(), { hasIdentity: true, oneTime: 90, pqOneTime: 45 }, jsKem, now);
  expect(otherIdentity.upload.replaceAll).toBe(true);
  expect(otherIdentity.store.signing.publicKey).not.toBe(store.signing.publicKey);

  // Same identity, but the server has no identity row (wiped): republish all of it.
  const lost = await maintainDeviceKeys(store, unb64Pair(store), NONE, jsKem, now);
  expect(lost.upload.replaceAll).toBe(true);
  expect(lost.upload.identity?.identityKey).toBe(store.identityPublicKey);
  expect(lost.store.signing.publicKey).toBe(store.signing.publicKey); // same signing key, safety number unchanged
});

// The identity pair is not in the store (it is the v0 key); this helper only
// keeps the last test compact and is not used for anything secret.
function unb64Pair(store: StoredDeviceKeys) {
  return { publicKey: unb64(store.identityPublicKey), secretKey: new Uint8Array(32) };
}
