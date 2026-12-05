import {
  acceptSession,
  bundleFor,
  createIdentity,
  createLinkRequest,
  createOneTimePrekeys,
  createPqPrekey,
  createSenderKey,
  createSignedPrekey,
  decrypt,
  decryptAttachment,
  deviceAddress,
  distributionOf,
  encrypt,
  encryptAttachment,
  entryFor,
  groupDecrypt,
  groupEncrypt,
  importSenderKey,
  jsKem,
  linkCode,
  multiDeviceBody,
  openLink,
  sealLink,
  sealedLinkCode,
  senderKeyNeedsRotation,
  startSession,
  verifyBundle,
  type IdentityKeys,
  type PrekeyLookup,
  type RatchetState,
  type SenderKeyState,
  type WireMessage,
} from "..";
import { unb64, utf8 } from "../primitives";

jest.setTimeout(120_000);
const CHAT = "1b2c3d4e-0000-4000-8000-00000000c0de";

async function deviceOf(keys: IdentityKeys, deviceId: number) {
  const spk = createSignedPrekey(keys, 1, deviceId);
  const pqpk = await createPqPrekey(keys, jsKem, 2, true, deviceId);
  const [opk] = createOneTimePrekeys(3, 1);
  const lookup: PrekeyLookup = {
    signedPrekey: (id) => (id === 1 ? spk.keyPair : null),
    pqPrekey: (id) => (id === 2 ? pqpk.keyPair : null),
    oneTimePrekey: (id) => (id === 3 ? opk.keyPair : null),
  };
  return { deviceId, bundle: bundleFor(keys, spk, pqpk, opk, deviceId), lookup };
}

describe("linking a device", () => {
  it("hands the account identity to the new device only", async () => {
    const account = createIdentity();
    const { request, secrets } = await createLinkRequest(jsKem);
    const sealed = await sealLink(request, account, 2, "acct-1", jsKem);
    const linked = await openLink(sealed, secrets, jsKem);
    expect(linked.deviceId).toBe(2);
    expect(linked.accountId).toBe("acct-1");
    expect(linked.keys.identity.publicKey).toEqual(account.identity.publicKey);
    expect(linked.keys.signing.secretKey).toEqual(account.signing.secretKey);
    expect(linkCode(request)).toMatch(/^\d{6}$/);

    const other = await createLinkRequest(jsKem);
    await expect(openLink(sealed, other.secrets, jsKem)).rejects.toThrow();

    // Someone who saw the QR seals their own identity to it: it opens, but the
    // codes on the two screens differ, so the person stops.
    const attacker = createIdentity();
    const swapped = await sealLink(request, attacker, 2, "acct-1", jsKem);
    expect(sealedLinkCode(swapped)).not.toBe(sealedLinkCode(sealed));
    expect(sealedLinkCode(JSON.parse(JSON.stringify(sealed)))).toBe(sealedLinkCode(sealed));
  });

  it("binds prekeys to their device, so one device's key cannot pass as another's", async () => {
    const account = createIdentity();
    const d2 = await deviceOf(account, 2);
    expect(() => verifyBundle(d2.bundle)).not.toThrow();
    expect(() => verifyBundle({ ...d2.bundle, deviceId: 3 })).toThrow();
    // A key signed by some other account cannot join this one.
    const stranger = createIdentity();
    const forged = await deviceOf(stranger, 2);
    expect(() => verifyBundle({ ...forged.bundle, identityKey: account.identity.publicKey, signingKey: account.signing.publicKey })).toThrow();
  });
});

describe("several devices", () => {
  it("delivers one message to every device of both people", async () => {
    const alice = createIdentity();
    const bob = createIdentity();
    const aliceDevices = [await deviceOf(alice, 1), await deviceOf(alice, 2)];
    const bobDevices = [await deviceOf(bob, 1), await deviceOf(bob, 2)];

    // Alice's device 1 opens a session to Bob's two devices and to her own device 2.
    const targets = [
      { address: deviceAddress("bob", 1), dev: bobDevices[0], keys: bob },
      { address: deviceAddress("bob", 2), dev: bobDevices[1], keys: bob },
      { address: deviceAddress("alice", 2), dev: aliceDevices[1], keys: alice },
    ];
    const outgoing: Record<string, WireMessage> = {};
    for (const t of targets) {
      const s: RatchetState = await startSession(alice, t.dev.bundle, jsKem, CHAT);
      outgoing[t.address] = encrypt(s, "hi everyone").message;
    }
    const body = JSON.parse(JSON.stringify(multiDeviceBody(outgoing)));

    for (const t of targets) {
      const [account, device] = t.address.split(".");
      const entry = entryFor<WireMessage>(body, account, Number(device))!;
      const opened = await acceptSession(t.keys, t.dev.lookup, entry, jsKem, CHAT, alice.identity.publicKey, new Set());
      expect(opened.plaintext).toBe("hi everyone");
    }
    expect(entryFor(body, "bob", 9)).toBeNull();
    expect(() => multiDeviceBody({})).toThrow();
  });
});

describe("Secret Groups", () => {
  const GROUP = "group-42";

  function members() {
    const alice = createSenderKey(GROUP, "alice.1");
    const bobSees = importSenderKey(alice.distribution, "alice.1");
    const carolSees = importSenderKey(alice.distribution, "alice.1");
    return { alice: alice.state, bobSees, carolSees };
  }

  it("lets every member read a member's messages, in any order", () => {
    let { alice, bobSees, carolSees } = members();
    const sent = [];
    for (let i = 0; i < 5; i++) {
      const out = groupEncrypt(alice, `msg ${i}`);
      alice = out.state;
      sent.push(out.message);
    }
    for (const i of [0, 1, 2, 3, 4]) {
      const r = groupDecrypt(bobSees, sent[i]);
      bobSees = r.state;
      expect(r.plaintext).toBe(`msg ${i}`);
    }
    for (const i of [4, 1, 3, 0, 2]) {
      const r = groupDecrypt(carolSees, sent[i]);
      carolSees = r.state;
      expect(r.plaintext).toBe(`msg ${i}`);
    }
  });

  it("rejects replays, forged signatures and changed ciphertexts", () => {
    let { alice, bobSees } = members();
    const out = groupEncrypt(alice, "once");
    alice = out.state;
    bobSees = groupDecrypt(bobSees, out.message).state;
    expect(() => groupDecrypt(bobSees, out.message)).toThrow();

    const next = groupEncrypt(alice, "real").message;
    // Bob (who has the chain key) tries to send as Alice: he cannot sign as her.
    const forged = { ...next, s: Buffer.from(new Uint8Array(64)).toString("base64") };
    expect(() => groupDecrypt(bobSees, forged)).toThrow();
    const flipped = unb64(next.c);
    flipped[3] ^= 1;
    expect(() => groupDecrypt(bobSees, { ...next, c: Buffer.from(flipped).toString("base64") })).toThrow();
    expect(groupDecrypt(bobSees, next).plaintext).toBe("real");
  });

  it("does not let a newcomer read earlier messages, nor a removed member later ones", () => {
    let { alice, bobSees } = members();
    const early = groupEncrypt(alice, "before Dave joined");
    alice = early.state;

    const daveSees = importSenderKey(distributionOf(alice), "alice.1");
    expect(() => groupDecrypt(daveSees, early.message)).toThrow();
    const late = groupEncrypt(alice, "welcome Dave");
    alice = late.state;
    expect(groupDecrypt(daveSees, late.message).plaintext).toBe("welcome Dave");

    // Bob leaves: Alice makes a new sender key and gives it only to Dave.
    const rotated = createSenderKey(GROUP, "alice.1");
    const daveNew = importSenderKey(rotated.distribution, "alice.1");
    const after = groupEncrypt(rotated.state, "Bob is gone").message;
    expect(groupDecrypt(daveNew, after).plaintext).toBe("Bob is gone");
    expect(() => groupDecrypt(bobSees, after)).toThrow();
  });

  it("asks for rotation after many messages or a week", () => {
    const { state } = createSenderKey(GROUP, "alice.1", 0);
    expect(senderKeyNeedsRotation(state, 1000)).toBe(false);
    expect(senderKeyNeedsRotation({ ...state, iteration: 1000 }, 1000)).toBe(true);
    expect(senderKeyNeedsRotation(state, 8 * 24 * 60 * 60 * 1000)).toBe(true);
    const receiving: SenderKeyState = importSenderKey(distributionOf(state), "alice.1");
    expect(() => groupEncrypt(receiving, "not mine")).toThrow();
  });
});

describe("attachments", () => {
  it("encrypts each file with its own key and detects a swapped file", () => {
    const photo = utf8("pretend this is a photo ".repeat(100));
    const { blob, attachmentKey } = encryptAttachment(photo);
    expect(decryptAttachment(blob, attachmentKey)).toEqual(photo);

    const other = encryptAttachment(utf8("another file"));
    expect(other.attachmentKey.key).not.toBe(attachmentKey.key);
    expect(() => decryptAttachment(other.blob, attachmentKey)).toThrow();
    const changed = blob.slice();
    changed[40] ^= 1;
    expect(() => decryptAttachment(changed, attachmentKey)).toThrow();
  });
});
